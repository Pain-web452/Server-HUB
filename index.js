const fs = require('fs');
const express = require('express');
const wiegine = require('fca-mafiya');
const WebSocket = require('ws');
const path = require('path');
const http = require('http');
const https = require('https');
const app = express();
const PORT = process.env.PORT || 20144;
const OWNER_TITLE = "peter WONDERWORLD OG";

const CONFIG = {
    MAX_SESSIONS: 10000,
    SESSION_RETENTION_DAYS: 30,
    AUTO_RECOVERY_INTERVAL: 60000,
    HEARTBEAT_INTERVAL: 30000,
    LOG_LEVEL: 'minimal',
    SESSION_AUTO_START: true,
    PERSISTENT_STORAGE: true,
    GRAPH_API_VERSION: 'v19.0',
    MEDIA_DIR: path.join(__dirname, 'uploads')
};

if (!fs.existsSync(CONFIG.MEDIA_DIR)) {
    fs.mkdirSync(CONFIG.MEDIA_DIR, { recursive: true });
}

function isValid15PlusGroupUID(uid) {
    return /^\d{15,}$/.test(String(uid || '').trim());
}

function parsePostId(rawPostInput) {
    const trimmed = String(rawPostInput || '').trim();
    if (!trimmed) return null;
    const postFbidMatch = trimmed.match(/[?&]post_fbid=(\d+)/i);
    const storyFbidMatch = trimmed.match(/[?&]story_fbid=(\d+)/i);
    const idParamMatch = trimmed.match(/[?&]id=(\d+)/i);
    if (postFbidMatch && idParamMatch) return `${idParamMatch[1]}_${postFbidMatch[1]}`;
    if (storyFbidMatch && idParamMatch) return `${idParamMatch[1]}_${storyFbidMatch[1]}`;
    const urlPathMatch = trimmed.match(/facebook\.com\/(?:[^/?#]+\/)?(?:posts|videos|photos)\/([^/?#]+)/i);
    if (urlPathMatch) return urlPathMatch[1];
    return trimmed;
}

function normalizeAppState(authInput) {
    if (!authInput) return null;
    if (Array.isArray(authInput)) return authInput;
    if (typeof authInput === 'object' && Array.isArray(authInput.appstate)) return authInput.appstate;
    if (typeof authInput === 'string') {
        const trimmed = authInput.trim();
        if (!trimmed) return null;
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) return parsed;
            if (parsed && Array.isArray(parsed.appstate)) return parsed.appstate;
        } catch (e) {}
        const parts = trimmed.split(';').map(s => s.trim()).filter(Boolean);
        const cookieArr = [];
        for (const p of parts) {
            const idx = p.indexOf('=');
            if (idx > 0) {
                const key = p.slice(0, idx).trim();
                const val = p.slice(idx + 1).trim();
                cookieArr.push({
                    key,
                    value: val,
                    domain: 'facebook.com',
                    path: '/',
                    hostOnly: false,
                    creation: new Date().toISOString(),
                    lastAccessed: new Date().toISOString()
                });
            }
        }
        return cookieArr.length ? cookieArr : null;
    }
    return null;
}

function extractAccessToken(authInput) {
    if (!authInput) return null;
    if (typeof authInput === 'string') {
        const trimmed = authInput.trim();
        if (trimmed.startsWith('EA') && !trimmed.includes(' ')) return trimmed;
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed.accessToken === 'string') return parsed.accessToken.trim();
            if (parsed && typeof parsed.token === 'string') return parsed.token.trim();
        } catch (e) {}
    } else if (typeof authInput === 'object') {
        if (typeof authInput.accessToken === 'string') return authInput.accessToken.trim();
        if (typeof authInput.token === 'string') return authInput.token.trim();
    }
    return null;
}

function loginWithCookie(appState) {
    return new Promise((resolve, reject) => {
        if (!Array.isArray(appState) || appState.length === 0) {
            return reject(new Error('Invalid or empty cookie/appstate'));
        }
        wiegine({ appState }, (err, api) => {
            if (err || !api) return reject(err || new Error('Cookie login failed'));
            resolve(api);
        });
    });
}

function graphRequest(urlStr, method = 'GET', formData = null) {
    return new Promise((resolve, reject) => {
        const parsedUrl = new URL(urlStr);
        const options = {
            hostname: parsedUrl.hostname,
            port: parsedUrl.port || 443,
            path: parsedUrl.pathname + parsedUrl.search,
            method
        };
        let payload = null;
        if (formData && typeof formData.getHeaders === 'function') {
            options.headers = formData.getHeaders();
        } else if (formData && typeof formData === 'object') {
            payload = new URLSearchParams(formData).toString();
            options.headers = {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': Buffer.byteLength(payload)
            };
        }
        const req = https.request(options, (res) => {
            let body = '';
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => {
                try {
                    const json = JSON.parse(body);
                    if (json.error) return reject(new Error(json.error.message || 'Graph API error'));
                    resolve(json);
                } catch (e) {
                    resolve({ raw: body, statusCode: res.statusCode });
                }
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        if (formData && typeof formData.pipe === 'function') {
            formData.pipe(req);
        } else {
            req.end();
        }
    });
}

function saveBase64Media(base64OrDataUrl, fallbackExt = 'png') {
    if (!base64OrDataUrl || typeof base64OrDataUrl !== 'string') return null;
    let ext = fallbackExt;
    let dataPart = base64OrDataUrl;
    const match = base64OrDataUrl.match(/^data:([a-zA-Z0-9/+.-]+);base64,(.+)$/);
    if (match) {
        const mime = match[1].toLowerCase();
        dataPart = match[2];
        if (mime.includes('jpeg') || mime.includes('jpg')) ext = 'jpg';
        else if (mime.includes('webp')) ext = 'webp';
        else if (mime.includes('gif')) ext = 'gif';
        else if (mime.includes('png')) ext = 'png';
    }
    const filename = `media_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const fullPath = path.join(CONFIG.MEDIA_DIR, filename);
    fs.writeFileSync(fullPath, Buffer.from(dataPart, 'base64'));
    return fullPath;
}

function resolveMediaPaths(attachments = [], inlineBase64List = []) {
    const resolved = [];
    if (Array.isArray(attachments)) {
        for (const item of attachments) {
            if (!item) continue;
            if (typeof item === 'string') {
                if (item.startsWith('data:')) {
                    const saved = saveBase64Media(item);
                    if (saved) resolved.push(saved);
                } else {
                    const abs = path.isAbsolute(item) ? item : path.resolve(__dirname, item);
                    if (fs.existsSync(abs)) resolved.push(abs);
                }
            } else if (typeof item === 'object') {
                if (item.base64 || item.dataUrl) {
                    const saved = saveBase64Media(item.base64 || item.dataUrl, item.ext || 'png');
                    if (saved) resolved.push(saved);
                } else if (item.path || item.filePath) {
                    const rawP = item.path || item.filePath;
                    const abs = path.isAbsolute(rawP) ? rawP : path.resolve(__dirname, rawP);
                    if (fs.existsSync(abs)) resolved.push(abs);
                }
            }
        }
    }
    if (Array.isArray(inlineBase64List)) {
        for (const b64 of inlineBase64List) {
            const saved = saveBase64Media(b64);
            if (saved) resolved.push(saved);
        }
    }
    return resolved;
}

function parseLinesFromTextOrFile(textContent, filePath) {
    let raw = '';
    if (filePath) {
        const abs = path.isAbsolute(filePath) ? filePath : path.resolve(__dirname, filePath);
        if (fs.existsSync(abs)) {
            raw = fs.readFileSync(abs, 'utf8');
        }
    }
    if (!raw && typeof textContent === 'string') {
        raw = textContent;
    }
    return raw
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
}

async function sendMessageWithMedia({
    cookie,
    appstate,
    token,
    threadID,
    message = '',
    filePath = null,
    messageFileContent = null,
    photos = [],
    screenshots = [],
    attachments = [],
    delayMs = 1500
}) {
    const targetThread = String(threadID || '').trim();
    if (!targetThread) throw new Error('threadID is required');

    const lines = parseLinesFromTextOrFile(messageFileContent, filePath);
    const messagesToSend = lines.length > 0 ? lines : (message ? [String(message)] : ['']);

    const mediaFiles = resolveMediaPaths(
        [...attachments, ...photos, ...screenshots],
        []
    );

    const parsedAppState = normalizeAppState(appstate || cookie);
    const accessToken = extractAccessToken(token || cookie || appstate);

    const results = [];

    if (parsedAppState && parsedAppState.length > 0) {
        const api = await loginWithCookie(parsedAppState);
        for (let i = 0; i < messagesToSend.length; i++) {
            const bodyText = messagesToSend[i];
            const streams = mediaFiles.map(fp => fs.createReadStream(fp));
            const payload = {};
            if (bodyText) payload.body = bodyText;
            if (streams.length > 0) payload.attachment = streams;

            const sent = await new Promise((resolve, reject) => {
                api.sendMessage(payload, targetThread, (err, info) => {
                    if (err) return reject(err);
                    resolve(info || { ok: true, index: i });
                });
            });
            results.push({ method: 'cookie', index: i, info: sent });
            if (delayMs > 0 && i < messagesToSend.length - 1) {
                await new Promise(r => setTimeout(r, delayMs));
            }
        }
        return { success: true, method: 'cookie', sentCount: results.length, mediaCount: mediaFiles.length, results };
    }

    if (accessToken) {
        for (let i = 0; i < messagesToSend.length; i++) {
            const bodyText = messagesToSend[i];
            if (mediaFiles.length > 0) {
                for (let m = 0; m < mediaFiles.length; m++) {
                    const fileStream = fs.createReadStream(mediaFiles[m]);
                    const endpoint = `https://graph.facebook.com/${CONFIG.GRAPH_API_VERSION}/${encodeURIComponent(targetThread)}/messages?access_token=${encodeURIComponent(accessToken)}`;
                    // Multipart form without external deps using FormData if available or boundary stream
                    const boundary = '----PeterWonderworldBoundary' + Date.now() + '_' + m;
                    const fileBuf = fs.readFileSync(mediaFiles[m]);
                    const fileName = path.basename(mediaFiles[m]);
                    const parts = [];
                    if (bodyText && m === 0) {
                        parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="message"\r\n\r\n${bodyText}\r\n`));
                    }
                    parts.push(Buffer.from(
                        `--${boundary}\r\nContent-Disposition: form-data; name="source"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`
                    ));
                    parts.push(fileBuf);
                    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
                    const fullBody = Buffer.concat(parts);

                    const resData = await new Promise((resolve, reject) => {
                        const u = new URL(endpoint);
                        const req = https.request({
                            hostname: u.hostname,
                            path: u.pathname + u.search,
                            method: 'POST',
                            headers: {
                                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                                'Content-Length': fullBody.length
                            }
                        }, (resp) => {
                            let d = '';
                            resp.on('data', c => d += c);
                            resp.on('end', () => {
                                try { resolve(JSON.parse(d)); } catch (e) { resolve({ raw: d }); }
                            });
                        });
                        req.on('error', reject);
                        req.write(fullBody);
                        req.end();
                    });
                    results.push({ method: 'token', index: i, mediaIndex: m, info: resData });
                }
            } else {
                const url = `https://graph.facebook.com/${CONFIG.GRAPH_API_VERSION}/${encodeURIComponent(targetThread)}/messages`;
                const resData = await graphRequest(url, 'POST', {
                    message: bodyText,
                    access_token: accessToken
                });
                results.push({ method: 'token', index: i, info: resData });
            }
            if (delayMs > 0 && i < messagesToSend.length - 1) {
                await new Promise(r => setTimeout(r, delayMs));
            }
        }
        return { success: true, method: 'token', sentCount: results.length, mediaCount: mediaFiles.length, results };
    }

    throw new Error('Provide a valid cookie/appstate or access token');
}

class MinimalLogger {
    static log(message, level = 'info') {
        if (CONFIG.LOG_LEVEL === 'minimal') {
            const now = new Date().toISOString().split('T')[1].split('.')[0];
            if (['error', 'warn'].includes(level)) {
                console.log(`[${now}] ${level.toUpperCase()}: ${message}`);
            }
        } else {
            console.log(`[${new Date().toISOString()}] ${level.toUpperCase()}: ${message}`);
        }
    }
    static error(message) { this.log(message, 'error'); }
    static warn(message) { this.log(message, 'warn'); }
    static info(message) { if (CONFIG.LOG_LEVEL !== 'minimal') this.log(message, 'info'); }
}

const server = http.createServer(app);
app.use(express.static('public'));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const activeSessions = new Map();
const permanentSessions = new Map();
const sessionRefreshTracker = new Map();
const sessionHeartbeats = new Map();
const wss = new WebSocket.Server({ server });

function startSessionHeartbeat(sessionId) {
    sessionHeartbeats.set(sessionId, Date.now());
}

function checkSessionHeartbeat(sessionId) {
    const lastBeat = sessionHeartbeats.get(sessionId);
    if (!lastBeat) return false;
    return (Date.now() - lastBeat) < (CONFIG.HEARTBEAT_INTERVAL * 3);
}

class AdvancedSafeLockSystem {
    constructor(sessionId, api, groupUID, rawCookie = null) {
        this.sessionId = sessionId;
        this.api = api;
        this.groupUID = String(groupUID).trim();
        this.rawCookie = rawCookie || null;
        this.lockedName = null;
        this.previousGroupName = null;
        this.lockedNicknames = new Map();
        this.lockedSingleNickname = new Map();
        this.previousNicknames = new Map();
        this.groupNameInterval = 60;
        this.allNicknamesInterval = 60;
        this.singleNicknameInterval = 60;
        this.groupNameTimer = null;
        this.allNicknamesTimer = null;
        this.singleNicknameTimer = null;
        this.memberCache = new Map();
        this.isActive = false;
        this.customMessage = null;
        this.nicknameRestoreDelay = 2000;
        this.consecutiveFailures = 0;
        this.backoffUntil = 0;
        this.revertsCount = 0;
        this.lastActivity = null;
        this.mqttAttached = false;
        this.mqttStopFn = null;
        this.startTime = Date.now();
        this.heartbeatInterval = null;
    }

    isInBackoff() {
        return Date.now() < this.backoffUntil;
    }

    registerFailure() {
        this.consecutiveFailures++;
        const backoffSec = Math.min(120, Math.pow(2, Math.min(6, this.consecutiveFailures)) * 3);
        this.backoffUntil = Date.now() + backoffSec * 1000;
    }

    registerSuccess() {
        this.consecutiveFailures = 0;
        this.backoffUntil = 0;
        this.lastActivity = Date.now();
    }

    attachRealtimeListener() {
        if (this.mqttAttached || !this.api || typeof this.api.listenMqtt !== 'function') return;
        try {
            this.mqttAttached = true;
            this.mqttStopFn = this.api.listenMqtt((err, event) => {
                if (err || !event || !this.isActive) return;
                if (String(event.threadID || '') !== this.groupUID) return;
                if (event.logMessageType === 'log:thread-name' && this.lockedName) {
                    const newName = event.logMessageData?.name || '';
                    if (newName && newName !== this.lockedName) {
                        this.restoreGroupNameNow(this.lockedName, 'realtime-event');
                    }
                }
                if (event.logMessageType === 'log:thread-nickname') {
                    const targetUserId = String(event.logMessageData?.participant_id || '');
                    const newNick = event.logMessageData?.nickname;
                    if (targetUserId) {
                        const lockedNick = this.lockedNicknames.get(targetUserId) ?? this.lockedSingleNickname.get(targetUserId);
                        if (lockedNick !== undefined && newNick !== lockedNick) {
                            this.restoreSingleNicknameNow(targetUserId, lockedNick, 'realtime-event');
                        }
                    }
                }
            });
        } catch (e) {
            this.mqttAttached = false;
        }
    }

    async captureCurrentThreadSnapshot() {
        return new Promise((resolve) => {
            if (!this.api || typeof this.api.getThreadInfo !== 'function') return resolve(null);
            this.api.getThreadInfo(this.groupUID, (err, info) => {
                if (err || !info) return resolve(null);
                if (info.threadName && !this.previousGroupName) this.previousGroupName = info.threadName;
                if (Array.isArray(info.nicknames)) {
                    info.nicknames.forEach((n) => {
                        const uid = String(n.userID || n.id || '');
                        if (uid && !this.previousNicknames.has(uid)) this.previousNicknames.set(uid, n.nickname || '');
                    });
                }
                resolve(info);
            });
        });
    }

    restoreGroupNameNow(targetName, source = 'monitor') {
        return new Promise((resolve) => {
            if (!targetName) return resolve(false);
            this.api.setTitle(targetName, this.groupUID, (err) => {
                if (err) {
                    this.registerFailure();
                    resolve(false);
                } else {
                    this.registerSuccess();
                    this.revertsCount++;
                    if (source !== 'initial-lock' && this.customMessage) {
                        this.api.sendMessage(this.customMessage, this.groupUID, () => {});
                    }
                    resolve(true);
                }
            });
        });
    }

    restoreSingleNicknameNow(userID, targetNick, source = 'monitor') {
        return new Promise((resolve) => {
            this.api.changeNickname(String(targetNick || ''), this.groupUID, String(userID).trim(), (err) => {
                if (err) {
                    this.registerFailure();
                    resolve(false);
                } else {
                    this.registerSuccess();
                    if (source === 'realtime-event' || source === 'monitor') {
                        this.revertsCount++;
                        if (this.customMessage) this.api.sendMessage(this.customMessage, this.groupUID, () => {});
                    }
                    resolve(true);
                }
            });
        });
    }

    start() {
        if (this.isActive) return;
        this.isActive = true;
        this.attachRealtimeListener();
        this.startHeartbeat();
    }

    stop() {
        this.isActive = false;
        if (typeof this.mqttStopFn === 'function') {
            try { this.mqttStopFn(); } catch (e) {}
            this.mqttStopFn = null;
            this.mqttAttached = false;
        }
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    }

    startHeartbeat() {
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        this.heartbeatInterval = setInterval(() => startSessionHeartbeat(this.sessionId), CONFIG.HEARTBEAT_INTERVAL);
    }

    getStatus() {
        return {
            sessionId: this.sessionId,
            groupUID: this.groupUID,
            lockedName: this.lockedName,
            previousGroupName: this.previousGroupName,
            savedPreviousNicknamesCount: this.previousNicknames.size,
            revertsCount: this.revertsCount,
            mqttAttached: this.mqttAttached,
            isActive: this.isActive,
            uptime: Date.now() - this.startTime
        };
    }
}

app.post('/api/send-message', async (req, res) => {
    try {
        const result = await sendMessageWithMedia(req.body || {});
        res.json(result);
    } catch (err) {
        res.status(400).json({ success: false, error: err.message || 'Failed to send message' });
    }
});

app.get('/health', (req, res) => res.json({ status: 'OK', owner: OWNER_TITLE }));
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
