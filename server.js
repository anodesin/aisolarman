const express = require('express');
const cors = require('cors');
const puppeteer = require('puppeteer');
const path = require('path');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const EventEmitter = require('events');
const xlsx = require('xlsx');
const fs = require('fs');
const QRCodeImage = require('qrcode');

const app = express();
const PORT = 3000;

// CRITICAL: Catch unhandled promise rejections so Windows EBUSY file
// lock errors from Puppeteer temp cleanup never crash the server
process.on('unhandledRejection', (reason) => {
    console.error('[SAFETY NET] Unhandled rejection caught (server stays alive):', reason?.message || reason);
});
process.on('uncaughtException', (err) => {
    // Only catch non-fatal errors — let truly fatal ones through
    if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'ENOENT') {
        console.error('[SAFETY NET] Non-fatal OS error caught (server stays alive):', err.message);
    } else {
        console.error('[FATAL]', err);
        process.exit(1);
    }
});

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ═══════════════════════════════════════════════════════
//  GLOBAL EVENT STREAM (SSE backbone)
// ═══════════════════════════════════════════════════════
const streamEmitter = new EventEmitter();
streamEmitter.setMaxListeners(50);

const emitLog = (msg, type = "info", id = null) => {
    const ts = new Date().toLocaleTimeString();
    if (type === "error") console.error(`[${ts}] [${type.toUpperCase()}] ${msg}`);
    else console.log(`[${ts}] [${type.toUpperCase()}] ${msg}`);
    streamEmitter.emit('log', { timestamp: ts, message: msg, type, targetId: id });
};

// ═══════════════════════════════════════════════════════
//  WHATSAPP MODULE (crash-isolated from Express)
// ═══════════════════════════════════════════════════════
let whatsappReady = false;
let whatsappClient = null;
let currentQR = null;      // Stores latest QR string for browser rendering
let currentQRDataUrl = null; // Data URL for browser img display
let whatsappStatus = 'disconnected'; // 'disconnected' | 'qr_pending' | 'ready'

async function initWhatsApp() {
    try {
        // Clean stale session locks before attempting init
        const lockPath = path.join(__dirname, '.wwebjs_auth', 'session', 'SingletonLock');
        if (fs.existsSync(lockPath)) {
            fs.unlinkSync(lockPath);
            emitLog('Cleared stale WhatsApp session lock file.', 'warning');
        }

        whatsappClient = new Client({
            authStrategy: new LocalAuth(),
            puppeteer: {
                headless: true,
                timeout: 120000,
                protocolTimeout: 300000,
                args: [
                    '--no-sandbox', 
                    '--disable-setuid-sandbox',
                    '--disable-dev-shm-usage',
                    '--disable-gpu'
                ]
            }
        });

        whatsappClient.on('qr', async (qr) => {
            currentQR = qr;
            whatsappStatus = 'qr_pending';
            emitLog("QR Code generated — scan it from your phone!", "warning");
            
            // Generate data URL server-side for browser display
            try {
                currentQRDataUrl = await QRCodeImage.toDataURL(qr, { width: 280, margin: 2 });
            } catch (e) {
                currentQRDataUrl = null;
                emitLog(`QR image generation failed: ${e.message}`, 'error');
            }
            
            // Emit QR data URL to dashboard via SSE
            streamEmitter.emit('log', {
                timestamp: new Date().toLocaleTimeString(),
                message: currentQRDataUrl || '',
                type: 'qr',
                targetId: null
            });
            // Also show in terminal as fallback
            console.log(`\n${'='.repeat(50)}`);
            console.log(`  📱 SCAN THIS QR CODE WITH YOUR PHONE`);
            console.log(`${'='.repeat(50)}`);
            qrcode.generate(qr, { small: true });
            console.log(`  WhatsApp → Settings → Linked Devices → Link`);
            console.log(`${'='.repeat(50)}\n`);
        });

        whatsappClient.on('ready', () => {
            whatsappReady = true;
            whatsappStatus = 'ready';
            currentQR = null;
            currentQRDataUrl = null;
            emitLog("✅ WhatsApp Bot connected and armed!", "success");
            // Notify dashboard of status change
            streamEmitter.emit('log', {
                timestamp: new Date().toLocaleTimeString(),
                message: 'connected',
                type: 'wa_status',
                targetId: null
            });
        });

        whatsappClient.on('disconnected', (reason) => {
            whatsappReady = false;
            whatsappStatus = 'disconnected';
            currentQR = null;
            currentQRDataUrl = null;
            emitLog(`WhatsApp disconnected: ${reason}. Auto-reconnecting in 10s...`, 'error');
            streamEmitter.emit('log', {
                timestamp: new Date().toLocaleTimeString(),
                message: 'disconnected',
                type: 'wa_status',
                targetId: null
            });
            setTimeout(() => {
                emitLog("Attempting to restart WhatsApp Engine...", "info");
                whatsappClient.destroy().catch(() => {}).then(() => initWhatsApp());
            }, 10000);
        });

        whatsappClient.on('auth_failure', () => {
            whatsappReady = false;
            whatsappStatus = 'disconnected';
            currentQR = null;
            currentQRDataUrl = null;
            emitLog("WhatsApp authentication failed. Try deleting .wwebjs_auth folder and restart.", "error");
            streamEmitter.emit('log', {
                timestamp: new Date().toLocaleTimeString(),
                message: 'auth_failure',
                type: 'wa_status',
                targetId: null
            });
        });

        // AISolarman Chatbot Listener
        whatsappClient.on('message', async (msg) => {
            try {
                // Ignore messages sent by us or status updates
                if (msg.fromMe || msg.isStatus) return;
                
                // Ignore group messages
                const chat = await msg.getChat();
                if (chat.isGroup) return;

                // Handle text messages (or simple types)
                if (!msg.body) return;

                emitLog(`[AISolarman] Incoming message from ${msg.from}: "${msg.body}"`, 'info');

                // Pass to Gemini AI
                const { handleIncomingMessage } = require('./chatbot');
                const reply = await handleIncomingMessage(msg.from, msg.body);
                
                if (reply) {
                    await chat.sendStateTyping();
                    // 2 second delay to pretend to be human typing
                    setTimeout(async () => {
                        await msg.reply(reply);
                        emitLog(`[AISolarman] Auto-replied to ${msg.from}`, 'success');
                    }, 2000);
                }
            } catch (chatbotErr) {
                console.error('[AISolarman Error]', chatbotErr);
            }
        });

        await whatsappClient.initialize();
    } catch (err) {
        // CRITICAL: Auto-recover 24x7 from network drops
        whatsappReady = false;
        emitLog(`WhatsApp init failed: ${err.message}`, 'error');
        emitLog(`Retrying WhatsApp connection automatically in 15 seconds...`, 'warning');
        setTimeout(() => {
             initWhatsApp();
        }, 15000);
    }
}

// ═══════════════════════════════════════════════════════
//  SSE ENDPOINT — streams live logs to the UI
// ═══════════════════════════════════════════════════════
app.get('/api/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const listener = (data) => {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    streamEmitter.on('log', listener);
    req.on('close', () => streamEmitter.off('log', listener));
});

// ═══════════════════════════════════════════════════════
//  STATUS ENDPOINT — tells UI if WhatsApp is linked
// ═══════════════════════════════════════════════════════
app.get('/api/status', (req, res) => {
    res.json({ whatsappReady, whatsappStatus, hasQR: !!currentQR });
});

// ═══════════════════════════════════════════════════════
//  QR CODE ENDPOINT — serves current QR string to browser
// ═══════════════════════════════════════════════════════
app.get('/api/whatsapp-qr', (req, res) => {
    if (currentQRDataUrl) {
        res.json({ qr: currentQRDataUrl, status: whatsappStatus });
    } else {
        res.json({ qr: null, status: whatsappStatus });
    }
});

// ═══════════════════════════════════════════════════════
//  SCRAPER ENGINE (Deep Research Mode)
// ═══════════════════════════════════════════════════════
app.post('/api/scrape', async (req, res) => {
    const { query, scrolls } = req.body;
    if (!query) return res.status(400).json({ error: 'Search query is required.' });

    const maxScrolls = parseInt(scrolls) || 5;
    emitLog(`Deep Search started: "${query}" — scroll depth ${maxScrolls}`);

    let browser;
    try {
        browser = await puppeteer.launch({
            headless: "new",
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
        });

        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 900 });

        const queryUrl = `https://www.google.com/maps/search/${encodeURIComponent(query)}`;
        emitLog(`Navigating to Google Maps...`);

        // Patient navigation — no hurry
        await page.goto(queryUrl, { waitUntil: 'networkidle2', timeout: 180000 });

        const feedSelector = 'div[role="feed"]';
        emitLog(`Waiting for results panel to appear...`);
        await page.waitForSelector(feedSelector, { timeout: 120000 });

        // Let initial content settle
        emitLog(`Letting page stabilize for 5 seconds...`);
        await new Promise(r => setTimeout(r, 5000));

        // Deep scroll with generous pauses
        for (let i = 0; i < maxScrolls; i++) {
            emitLog(`Scroll pass ${i + 1}/${maxScrolls} — mining deeper...`);
            await page.evaluate((sel) => {
                const el = document.querySelector(sel);
                if (el) el.scrollBy(0, 5000);
            }, feedSelector);
            // 8-second pause per scroll to let Google fully render
            await new Promise(r => setTimeout(r, 8000));
        }

        // Final settle after all scrolling
        emitLog(`Final data stabilization (5s)...`);
        await new Promise(r => setTimeout(r, 5000));

        emitLog(`Parsing and sanitizing business entries...`);

        const leads = await page.evaluate(() => {
            const results = [];
            const cards = document.querySelectorAll('div[role="feed"] > div > div');

            cards.forEach((el) => {
                const raw = el.innerText || '';
                if (raw.length < 10) return;

                const lines = raw.split('\n').map(l => l.trim()).filter(l => l.length > 0);
                const title = lines[0];

                let phone = null;
                const phoneRegex = /(?:\+91|0)?[ -]?\d{4,5}[ -]?\d{5,6}/g;
                const matches = raw.match(phoneRegex);
                if (matches) phone = matches[0].replace(/[^\d+]/g, '');

                if (title && phone && title.length > 3) {
                    let category = '';
                    if (lines.length > 1) category = lines[1];
                    if (category.includes('·')) category = category.split('·')[0].trim();

                    results.push({
                        id: Math.random().toString(36).substr(2, 9),
                        title,
                        categoryName: category,
                        phone,
                        source: 'Anodes Local UI'
                    });
                }
            });

            // Deduplicate by phone
            const seen = new Set();
            return results.filter(item => {
                if (seen.has(item.phone)) return false;
                seen.add(item.phone);
                return true;
            });
        });

        emitLog(`✅ Extraction complete — ${leads.length} unique targets found!`, 'success');
        res.json({ success: true, count: leads.length, data: leads });

    } catch (e) {
        emitLog(`Scraping failed: ${e.message}`, 'error');
        res.status(500).json({ error: 'Scraping failed: ' + e.message });
    } finally {
        if (browser) {
            try {
                // Small delay lets Windows release file handles before cleanup
                await new Promise(r => setTimeout(r, 1000));
                await browser.close();
            } catch (closeErr) {
                console.error('[SCRAPER] Browser cleanup warning (non-fatal):', closeErr.message);
            }
        }
    }
});

// ═══════════════════════════════════════════════════════
//  EXCEL EXPORT ENGINE (server-side .xlsx generation)
// ═══════════════════════════════════════════════════════
app.post('/api/export', (req, res) => {
    const { data } = req.body;
    if (!data || !Array.isArray(data)) return res.status(400).send("No data");

    emitLog(`Building Excel file for ${data.length} leads...`);

    const rows = data.map(l => ({
        "Business Name": l.title,
        "Category": l.categoryName,
        "Phone": l.phone,
        "Source": l.source
    }));

    const wb = xlsx.utils.book_new();
    const ws = xlsx.utils.json_to_sheet(rows);

    // Auto-size columns for readability
    ws['!cols'] = [
        { wch: 35 }, // Business Name
        { wch: 25 }, // Category
        { wch: 18 }, // Phone
        { wch: 20 }, // Source
    ];

    xlsx.utils.book_append_sheet(wb, ws, "Solar Leads");
    const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Disposition', 'attachment; filename="anodes_leads_database.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);

    emitLog(`Excel file sent to browser.`, 'success');
});

// ═══════════════════════════════════════════════════════
//  WHATSAPP OUTREACH ENGINE (16s cadence)
// ═══════════════════════════════════════════════════════
app.post('/api/outreach', async (req, res) => {
    const { approvedLeads, customPitch } = req.body;

    if (!approvedLeads || approvedLeads.length === 0) {
        return res.status(400).json({ error: 'No leads selected.' });
    }

    if (!whatsappReady) {
        emitLog(`Outreach blocked — WhatsApp not connected. Scan QR first.`, 'error');
        return res.status(503).json({ error: 'WhatsApp not connected. Scan the QR code in terminal first.' });
    }

    // Respond to UI immediately, process in background
    res.json({ success: true, message: 'Pipeline launched — watch the Live Console.' });

    emitLog(`🚀 Campaign started for ${approvedLeads.length} targets...`);

    for (let i = 0; i < approvedLeads.length; i++) {
        const lead = approvedLeads[i];
        try {
            emitLog(`[${i + 1}/${approvedLeads.length}] Preparing: ${lead.title}...`);

            // Robust Indian phone number format
            let phone = lead.phone.replace(/[^0-9]/g, '');
            if (phone.startsWith('0')) phone = phone.substring(1);
            if (phone.length === 10) phone = "91" + phone;

            if (phone.length !== 12 || !phone.startsWith('91')) {
                emitLog(`Skipping ${lead.title} — non-standard Indian mobile format (${phone}).`, 'warning', lead.id);
                continue;
            }

            // Dynamic pitch with [BusinessName] replacement
            let msg = customPitch || `Hi [BusinessName],\n\nWe are Anodes Incorporate, one of the best EPC players and direct manufacturers of premium Solar Home Lights, Solar Street Lights, and Solar-based Lithium Hybrid Inverters.\n\nWe found your business on Google Maps and believe our direct manufacturing prices could greatly increase your margins. Let us know if you'd like our latest catalogue!`;
            msg = msg.replace(/\[BusinessName\]/g, lead.title);

            // First check if number is registered on WhatsApp
            const numberId = await whatsappClient.getNumberId(phone);
            if (!numberId) {
                emitLog(`Failed: Number not registered on WhatsApp (+${phone})`, 'error', lead.id);
                continue;
            }

            emitLog(`Transmitting to WhatsApp ID: ${numberId._serialized}...`);
            await whatsappClient.sendMessage(numberId._serialized, msg);
            emitLog(`✅ Delivered to ${lead.title}`, 'success', lead.id);

            // 31-second anti-spam delay between messages
            if (i < approvedLeads.length - 1) {
                emitLog(`Anti-spam delay: waiting 31 seconds...`);
                await new Promise(r => setTimeout(r, 31000));
            }

        } catch (err) {
            console.error(`[WhatsApp Error Details]`, err);
            // 'err.message' sometimes returns 't' randomly in headless Eval — fallback to checking the error object
            const errorText = (err.message === 't' ? 'WhatsApp Evaluation Failed (Possible unlinked/banned state)' : err.message) || String(err);
            emitLog(`❌ Failed: ${lead.title} — ${errorText}`, 'error', lead.id);
        }
    }
    emitLog(`🎉 Campaign complete! All messages processed.`, 'success');
});

// ═══════════════════════════════════════════════════════
//  START SERVER — auto-recover from port conflicts
// ═══════════════════════════════════════════════════════
const { execSync } = require('child_process');

function startServer(retried = false) {
    const server = app.listen(PORT, () => {
        console.log(`\n${'='.repeat(50)}`);
        console.log(`  Anodes Marketing Dashboard is LIVE`);
        console.log(`  Open: http://localhost:${PORT}`);
        console.log(`${'='.repeat(50)}\n`);

        emitLog('Dashboard server started. Now connecting WhatsApp...');
        initWhatsApp();
    });

    server.on('error', (err) => {
        if (err.code === 'EADDRINUSE' && !retried) {
            console.log(`\n⚠️  Port ${PORT} is occupied. Auto-killing old process...`);
            try {
                execSync(`for /f "tokens=5" %a in ('netstat -aon ^| find ":${PORT}" ^| find "LISTENING"') do taskkill /F /PID %a`, { shell: 'cmd.exe', stdio: 'ignore' });
            } catch (_) {}
            console.log(`Waiting 2 seconds and retrying...`);
            setTimeout(() => startServer(true), 2000);
        } else {
            console.error(`❌ Cannot start server: ${err.message}`);
            process.exit(1);
        }
    });
}

startServer();
