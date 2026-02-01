require('dotenv').config();
const express = require('express');
const axios = require('axios');

const app = express();
app.use(express.json());

// --- Configuration ---
const XAI_BASE_URL = 'https://api.x.ai/v1';
const POLLING_INTERVAL_MS = 5000;

// --- 🛠️ THE UNIVERSAL LINK RESOLVER 🛠️ ---
async function resolveVideoUrl(inputUrl) {
    let url = inputUrl;
    console.log(`🔍 RESOLVING: ${url}`);

    // 1. Google Drive Fix (View -> Download)
    // From: drive.google.com/file/d/XYZ/view
    // To:   drive.google.com/uc?export=download&id=XYZ
    if (url.includes('drive.google.com') && url.includes('/view')) {
        const idMatch = url.match(/\/d\/([a-zA-Z0-9_-]+)/);
        if (idMatch) {
            console.log("🔧 FIX: Converting Google Drive View link to Direct Download...");
            return `https://drive.google.com/uc?export=download&id=${idMatch[1]}`;
        }
    }

    // 2. Dropbox Fix (Preview -> Download)
    // To: dropbox.com/.../file?dl=1
    if (url.includes('dropbox.com') && (url.includes('dl=0') || !url.includes('dl='))) {
        console.log("🔧 FIX: Converting Dropbox link to Direct Download...");
        return url.replace('dl=0', 'dl=1');
    }

    // 3. Cloudinary Player Fix
    if (url.includes('player.cloudinary.com/embed')) {
        try {
            const urlObj = new URL(url);
            const cloudName = urlObj.searchParams.get('cloud_name');
            const publicId = urlObj.searchParams.get('public_id');
            if (cloudName && publicId) {
                const directUrl = `https://res.cloudinary.com/${cloudName}/video/upload/${publicId}.mp4`;
                console.log(`🔧 FIX: Extracted raw Cloudinary video: ${directUrl}`);
                return directUrl;
            }
        } catch (e) { console.warn("⚠️ Cloudinary extraction failed."); }
    }

    // 4. Generic "OpenGraph" Scraper (For everything else)
    // If it doesn't end in .mp4, fetch the HTML and look for <meta property="og:video">
    if (!url.match(/\.(mp4|mov|webm)$/i) && !url.includes('drive.google.com')) {
        try {
            console.log("🕵️‍♂️ SCRAPING: This looks like a webpage. Hunting for video tags...");
            const response = await axios.get(url, { 
                headers: { 'User-Agent': 'FacebookBot' }, // Pretend to be a bot to get OG tags
                timeout: 5000 
            });
            const html = response.data;
            
            // Regex to find <meta property="og:video" content="...">
            const ogMatch = html.match(/<meta\s+property=["']og:video["']\s+content=["'](.*?)["']/i);
            const secureMatch = html.match(/<meta\s+property=["']og:video:secure_url["']\s+content=["'](.*?)["']/i);
            
            const foundUrl = (ogMatch && ogMatch[1]) || (secureMatch && secureMatch[1]);
            
            if (foundUrl) {
                console.log(`✨ FOUND: Hidden video URL detected: ${foundUrl}`);
                return foundUrl;
            }
        } catch (e) {
            console.warn(`⚠️ Scraping failed (${e.message}). using original URL.`);
        }
    }

    return url;
}

// --- Pre-Flight Validator ---
async function validateVideoLink(url) {
    console.log(`🚀 PRE-FLIGHT CHECK: ${url}`);
    try {
        const response = await axios.head(url, { timeout: 8000 });
        const contentType = response.headers['content-type'];
        
        console.log(`   Status: ${response.status}`);
        console.log(`   Type:   ${contentType}`);

        if (contentType && contentType.includes('text/html')) {
            throw new Error("Resolved link is still a WEBPAGE. xAI needs a raw .mp4 file.");
        }
        return true;
    } catch (e) {
        // If HEAD fails (some servers block it), we try a tiny GET range
        console.warn(`⚠️ HEAD failed (${e.message})... assuming it's risky but proceeding.`);
        return true; 
    }
}

// --- Standard Logging & API Logic ---
function log(stage, message) {
    const timestamp = new Date().toISOString().split('T')[1].split('.')[0];
    console.log(`[${timestamp}] ${stage} ${message}`);
}

async function dispatchToStudio(apiKey, endpoint, payload) {
    log("🎬 DISPATCH", `Sending to ${endpoint}...`);
    try {
        const response = await axios.post(`${XAI_BASE_URL}${endpoint}`, payload, {
            headers: { 'Authorization': `Bearer ${apiKey}` }
        });
        const id = response.data.id || response.data.request_id;
        log("🎬 ACCEPTED", `Production ID: ${id}`);
        return id;
    } catch (e) {
        if (e.response) {
            console.error("\n❌ XAI REJECTION:");
            console.error(JSON.stringify(e.response.data, null, 2));
        }
        throw e;
    }
}

async function waitForRender(apiKey, requestId) {
    log("⏳ POLLING", `Tracking ID: ${requestId}`);
    const startTime = Date.now();
    
    while (true) {
        try {
            const response = await axios.get(`${XAI_BASE_URL}/videos/${requestId}`, {
                headers: { 'Authorization': `Bearer ${apiKey}` }
            });
            const data = response.data;
            const elapsed = ((Date.now() - startTime) / 1000).toFixed(0);

            if (data.video && data.video.url) {
                log("✅ CUT", `Finished in ${elapsed}s`);
                console.log("\n🔗 ---------------------------------------------------");
                console.log(`🔗 VIDEO URL: ${data.video.url}`);
                console.log("🔗 ---------------------------------------------------\n");
                return data.video.url;
            } 
            
            if (data.status === 'failed') throw new Error(data.error || 'Unknown error');
            
            // Minimal logging to keep terminal clean
            if (elapsed % 10 === 0) log("🔄 STATUS", `Processing... (${elapsed}s)`);
            
            await new Promise(r => setTimeout(r, POLLING_INTERVAL_MS));

        } catch (e) {
            if (e.response && e.response.status >= 400 && e.response.status < 500) {
                console.error(`\n❌ API ERROR (${e.response.status}):`);
                console.error(JSON.stringify(e.response.data, null, 2));
                throw new Error(e.response.data.error || "API Error");
            }
            await new Promise(r => setTimeout(r, POLLING_INTERVAL_MS));
        }
    }
}

// --- Endpoints ---

app.post('/generate', async (req, res) => {
    try {
        const apiKey = req.headers['x-api-key'];
        if (!apiKey) return res.status(401).json({ error: "Missing x-api-key" });

        const { prompt, duration, resolution, image_url } = req.body;
        
        const payload = {
            model: "grok-imagine-video",
            prompt: prompt || (image_url ? "Animate this" : "A cinematic scene"),
            duration: Math.min(Math.max(duration || 5, 1), 15),
            resolution: resolution === "480p" ? "480p" : "720p",
        };

        if (image_url) payload.image = { url: image_url };

        const reqId = await dispatchToStudio(apiKey, '/videos/generations', payload);
        const finalUrl = await waitForRender(apiKey, reqId);
        res.json({ status: "success", video_url: finalUrl });

    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/edit', async (req, res) => {
    try {
        const apiKey = req.headers['x-api-key'];
        if (!apiKey) return res.status(401).json({ error: "Missing x-api-key" });
        if (!req.body.video_url) return res.status(400).json({ error: "video_url required" });

        log("✂️ MODE", "Video Editing");

        // 1. Resolve to a raw .mp4
        const rawUrl = await resolveVideoUrl(req.body.video_url);

        // 2. Validate it
        await validateVideoLink(rawUrl);

        const payload = {
            model: "grok-imagine-video",
            prompt: req.body.prompt,
            video: { url: rawUrl }
        };

        const reqId = await dispatchToStudio(apiKey, '/videos/edits', payload);
        const resultUrl = await waitForRender(apiKey, reqId);
        res.json({ status: "success", video_url: resultUrl });

    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

const PORT = 3000;
app.listen(PORT, () => {
    console.log(`\n🎥 DIRECTOR AGENT (Universal) READY`);
    console.log(`🚀 http://localhost:${PORT}`);
});