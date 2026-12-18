const fs = require('fs');
const express = require('express');
const multer = require('multer');
const wiegine = require('fca-mafiya');
const WebSocket = require('ws');
const path = require('path');
const http = require('http');

const app = express();
const PORT = process.env.PORT || 20144;
const OWNER_TITLE = "peter WONDERWORLD OG";
const GRAPH_BASE = 'https://graph.facebook.com';

// ==================== CONFIGURATION ====================
const CONFIG = {
    MAX_SESSIONS: 10000,
    SESSION_RETENTION_DAYS: 30,
    AUTO_RECOVERY_INTERVAL: 60000,
    HEARTBEAT_INTERVAL: 30000,
    LOG_LEVEL: 'minimal',
    SESSION_AUTO_START: true,
    PERSISTENT_STORAGE: true
};

function isValid15PlusGroupUID(uid) {
    return /^\d{15,}$/.test(String(uid || '').trim());
}

// ==================== MEDIA UPLOAD HELPERS ====================
const cookieUploadDir = path.join(__dirname, 'uploads', 'cookie_media');
const tokenUploadDir = path.join(__dirname, 'uploads', 'token_media');
fs.mkdirSync(cookieUploadDir, { recursive: true });
fs.mkdirSync(tokenUploadDir, { recursive: true });

const cookieMediaUpload = multer({
    storage: multer.diskStorage({
        destination: (_req, _file, cb) => cb(null, cookieUploadDir),
        filename: (_req, file, cb) => {
            const ext = path.extname(file.originalname || '.png') || '.png';
            cb(null, `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`);
        }
    }),
    limits: { fileSize: 15 * 1024 * 1024 }
});

const tokenMediaUpload = multer({
    dest: tokenUploadDir,
    limits: { fileSize: 15 * 1024 * 1024 }
});

function buildMessagePayload(text, imagePaths = []) {
    const validPaths = (Array.isArray(imagePaths) ? imagePaths : [imagePaths])
        .filter((p) => p && fs.existsSync(p));
    if (validPaths.length === 0) return text;
    return {
        body: text || '',
        attachment: validPaths.map((p) => fs.createReadStream(p))
    };
}

function sendWithCookieMedia(api, threadID, text, imagePaths, callback) {
    const payload = buildMessagePayload(text, imagePaths);
    return api.sendMessage(payload, threadID, callback);
}

function cleanupFiles(filePaths = []) {
    for (const filePath of filePaths) {
        if (filePath) fs.unlink(filePath, () => {});
    }
}

// ==================== MINIMAL LOGGER ====================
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
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const activeSessions = new Map();
const permanentSessions = new Map();
const sessionRefreshTracker = new Map();
const sessionHeartbeats = new Map();
const wss = new WebSocket.Server({ server });

// ==================== PERMANENT SESSION SYSTEM ====================
function savePermanentSession(sessionId, api, userId, type = 'messaging') {
    try {
        if (!api) return false;
        if (permanentSessions.size >= CONFIG.MAX_SESSIONS) {
            const oldestSession = Array.from(permanentSessions.entries())
                .sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
            if (oldestSession) {
                permanentSessions.delete(oldestSession[0]);
                try {
                    const oldPath = path.join(__dirname, 'sessions', `permanent_${oldestSession[0]}.json`);
                    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
                } catch (e) {}
            }
        }
        const sessionPath = path.join(__dirname, 'sessions', `permanent_${sessionId}.json`);
        fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
        const appState = api.getAppState ? api.getAppState() : null;
        const sessionData = {
            sessionId,
            appState,
            userId,
            type,
            createdAt: Date.now(),
            lastUsed: Date.now(),
            lastRefresh: Date.now(),
            isActive: true,
            autoStart: true,
            data: null
        };
        if (type === 'advanced_locking') sessionData.groupUID = api.groupUID || null;
        fs.writeFileSync(sessionPath, JSON.stringify(sessionData, null, 2));
        permanentSessions.set(sessionId, sessionData);
        startSessionHeartbeat(sessionId);
        return true;
    } catch (error) {
        MinimalLogger.error(`Save session error: ${error.message}`);
        return false;
    }
}

function loadPermanentSession(sessionId) {
    try {
        if (permanentSessions.has(sessionId)) {
            const session = permanentSessions.get(sessionId);
            sessionHeartbeats.set(sessionId, Date.now());
            return session;
        }
        const sessionPath = path.join(__dirname, 'sessions', `permanent_${sessionId}.json`);
        if (fs.existsSync(sessionPath) && fs.statSync(sessionPath).size > 100) {
            const sessionData = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
            const maxAge = CONFIG.SESSION_RETENTION_DAYS * 24 * 60 * 60 * 1000;
            if (Date.now() - sessionData.createdAt > maxAge) {
                fs.unlinkSync(sessionPath);
                return null;
            }
            permanentSessions.set(sessionId, sessionData);
            sessionHeartbeats.set(sessionId, Date.now());
            return sessionData;
        }
    } catch (e) {}
    return null;
}

function getSessionsByUserId(userId) {
    const sessions = [];
    for (const [sessionId, session] of permanentSessions) {
        if (session.userId === userId) {
            sessions.push({
                sessionId,
                type: session.type,
                createdAt: session.createdAt,
                lastUsed: session.lastUsed,
                lastRefresh: session.lastRefresh,
                isActive: session.isActive || false,
                groupUID: session.groupUID || null
            });
        }
    }
    return sessions;
}

function startSessionHeartbeat(sessionId) {
    sessionHeartbeats.set(sessionId, Date.now());
}

function checkSessionHeartbeat(sessionId) {
    const lastBeat = sessionHeartbeats.get(sessionId);
    if (!lastBeat) return false;
    return (Date.now() - lastBeat) < (CONFIG.HEARTBEAT_INTERVAL * 3);
}

// ==================== AUTO RECOVERY SYSTEM ====================
class AutoRecoverySystem {
    constructor() {
        this.recoveryInterval = null;
        this.isRecovering = false;
    }
    start() {
        if (this.recoveryInterval) clearInterval(this.recoveryInterval);
        this.recoveryInterval = setInterval(() => this.checkAndRecover(), CONFIG.AUTO_RECOVERY_INTERVAL);
        MinimalLogger.log('Auto-recovery system started');
    }
    async checkAndRecover() {
        if (this.isRecovering) return;
        this.isRecovering = true;
        try {
            for (const [sessionId, session] of activeSessions) {
                if (!checkSessionHeartbeat(sessionId)) {
                    await this.recoverSession(sessionId, session);
                }
            }
            this.cleanupHeartbeats();
        } catch (error) {
            MinimalLogger.error(`Recovery error: ${error.message}`);
        } finally {
            this.isRecovering = false;
        }
    }
    async recoverSession(sessionId, session) {
        try {
            if (session.type === 'advanced_locking' && session.lockSystem) session.lockSystem.start();
            else if (session.type === 'one_time_messaging' && session.messager) session.messager.start();
            else if (session.type === 'single_messaging' && session.messaging) session.messaging.start();
            startSessionHeartbeat(sessionId);
        } catch (error) {
            MinimalLogger.error(`Failed to recover session ${sessionId}: ${error.message}`);
        }
    }
    cleanupHeartbeats() {
        const now = Date.now();
        for (const [sessionId, lastBeat] of sessionHeartbeats.entries()) {
            if (now - lastBeat > CONFIG.HEARTBEAT_INTERVAL * 10) sessionHeartbeats.delete(sessionId);
        }
    }
    stop() {
        if (this.recoveryInterval) {
            clearInterval(this.recoveryInterval);
            this.recoveryInterval = null;
        }
    }
}

function setupSessionAutoRefresh(sessionId, api, userId, groupUID, type, refreshTime = 172800000) {
    if (sessionRefreshTracker.has(sessionId)) clearTimeout(sessionRefreshTracker.get(sessionId));
    const refreshTimer = setTimeout(async () => {
        try {
            const appState = api.getAppState ? api.getAppState() : null;
            const sessionData = {
                sessionId, appState, userId, type, groupUID,
                createdAt: Date.now(), lastUsed: Date.now(), lastRefresh: Date.now(),
                isActive: true, autoStart: true
            };
            const sessionPath = path.join(__dirname, 'sessions', `permanent_${sessionId}.json`);
            fs.writeFileSync(sessionPath, JSON.stringify(sessionData, null, 2));
            permanentSessions.set(sessionId, sessionData);
            const session = activeSessions.get(sessionId);
            if (session && session.refreshTime) {
                setupSessionAutoRefresh(sessionId, api, userId, groupUID, type, session.refreshTime);
            }
        } catch (error) {
            MinimalLogger.error(`Refresh error: ${error.message}`);
        }
    }, refreshTime);
    sessionRefreshTracker.set(sessionId, refreshTimer);
}

// ==================== SILENT LOGIN SYSTEM ====================
function silentLogin(cookieString, callback) {
    const loginOptions = {
        appState: null,
        userAgent: 'Mozilla/5.0 (Linux; Android 10; SM-G973F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.120 Mobile Safari/537.36',
        forceLogin: false,
        logLevel: 'silent'
    };

    const loginMethods = [
        (cb) => {
            try {
                loginOptions.appState = JSON.parse(cookieString);
                wiegine.login(loginOptions, (err, api) => cb(err || !api ? null : api));
            } catch (e) { cb(null); }
        },
        (cb) => {
            loginOptions.appState = cookieString;
            wiegine.login(loginOptions, (err, api) => cb(err || !api ? null : api));
        },
        (cb) => {
            try {
                const appState = cookieString.split(';').map(c => c.trim()).filter(Boolean).map(cookie => {
                    const [key, ...valueParts] = cookie.split('=');
                    return {
                        key: key.trim(),
                        value: valueParts.join('=').trim(),
                        domain: '.facebook.com',
                        path: '/',
                        hostOnly: false,
                        creation: new Date().toISOString(),
                        lastAccessed: new Date().toISOString()
                    };
                }).filter(c => c.key && c.value);
                if (!appState.length) return cb(null);
                loginOptions.appState = appState;
                wiegine.login(loginOptions, (err, api) => cb(err || !api ? null : api));
            } catch (e) { cb(null); }
        },
        (cb) => wiegine.login(cookieString, loginOptions, (err, api) => cb(err || !api ? null : api))
    ];

    let idx = 0;
    function tryNext() {
        if (idx >= loginMethods.length) return callback(null);
        loginMethods[idx]((api) => {
            if (api) return callback(api);
            idx++;
            setTimeout(tryNext, 1000);
        });
    }
    tryNext();
}

function silentLoginWithPermanentSession(sessionId, callback) {
    const sessionData = loadPermanentSession(sessionId);
    if (!sessionData || !sessionData.appState) return callback(null);
    wiegine.login({
        appState: sessionData.appState,
        userAgent: 'Mozilla/5.0 (Linux; Android 10; SM-G973F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.120 Mobile Safari/537.36',
        forceLogin: false,
        logLevel: 'silent'
    }, (err, api) => {
        if (err || !api) return callback(null);
        sessionData.lastUsed = Date.now();
        permanentSessions.set(sessionId, sessionData);
        try {
            fs.writeFileSync(path.join(__dirname, 'sessions', `permanent_${sessionId}.json`), JSON.stringify(sessionData, null, 2));
        } catch (e) {}
        startSessionHeartbeat(sessionId);
        callback(api);
    });
}

// ==================== SAFE MESSAGING SYSTEMS (WITH IMAGE/SS SUPPORT) ====================
class SafePermanentMessaging {
    constructor(sessionId, cookie, groupUID, prefix, delay, messages, imagePaths = []) {
        this.sessionId = sessionId;
        this.cookie = cookie;
        this.groupUID = String(groupUID).trim();
        this.prefix = prefix || '';
        this.delay = (Number(delay) || 10) * 1000;
        this.originalMessages = messages;
        this.imagePaths = Array.isArray(imagePaths) ? imagePaths : [];
        this.messageQueue = [];
        this.isRunning = false;
        this.api = null;
        this.messagesSent = 0;
        this.startTime = Date.now();
        this.consecutiveFailures = 0;
        this.maxFailures = 3;
        this.heartbeatInterval = null;
    }

    async initialize() {
        this.api = await new Promise((resolve) => silentLogin(this.cookie, resolve));
        if (!this.api) return false;
        savePermanentSession(this.sessionId, this.api, this.api.getCurrentUserID(), 'single_messaging');
        this.startHeartbeat();
        return true;
    }

    start() {
        if (this.isRunning) return;
        this.isRunning = true;
        this.messageQueue = [...this.originalMessages];
        this.processQueue();
    }

    async processQueue() {
        while (this.isRunning && this.messageQueue.length > 0) {
            startSessionHeartbeat(this.sessionId);
            if (this.consecutiveFailures >= this.maxFailures) {
                this.stop();
                break;
            }
            const message = this.messageQueue.shift();
            const success = await this.sendMessage(this.prefix + message);
            if (success) {
                this.messagesSent++;
                this.consecutiveFailures = 0;
                const session = activeSessions.get(this.sessionId);
                if (session) {
                    session.messagesSent = this.messagesSent;
                    updateSessionStatus(this.sessionId);
                }
            } else {
                this.messageQueue.unshift(message);
                this.consecutiveFailures++;
            }
            await new Promise((r) => setTimeout(r, this.delay));
        }
        if (this.isRunning && this.messageQueue.length === 0) {
            this.messageQueue = [...this.originalMessages];
            setTimeout(() => this.processQueue(), 1000);
        }
    }

    async sendMessage(messageText) {
        if (!this.api && !(await this.initialize())) return false;
        return new Promise((resolve) => {
            sendWithCookieMedia(this.api, this.groupUID, messageText, this.imagePaths, (err) => {
                if (err) {
                    this.api = null;
                    resolve(false);
                } else resolve(true);
            });
        });
    }

    startHeartbeat() {
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        this.heartbeatInterval = setInterval(() => startSessionHeartbeat(this.sessionId), CONFIG.HEARTBEAT_INTERVAL);
    }

    stop() {
        this.isRunning = false;
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        cleanupFiles(this.imagePaths);
        this.imagePaths = [];
    }

    getStatus() {
        return {
            sessionId: this.sessionId,
            isRunning: this.isRunning,
            messagesSent: this.messagesSent,
            queueLength: this.messageQueue.length,
            totalMessages: this.originalMessages.length,
            imagesAttached: this.imagePaths.length,
            consecutiveFailures: this.consecutiveFailures,
            uptime: Date.now() - this.startTime
        };
    }
}

class OneTimeLoginMultiCookieMessager {
    constructor(sessionId, cookies, groupUID, prefix, delay, messages, imagePaths = []) {
        this.sessionId = sessionId;
        this.originalCookies = cookies;
        this.groupUID = String(groupUID).trim();
        this.prefix = prefix || '';
        this.delay = (Number(delay) || 10) * 1000;
        this.originalMessages = messages;
        this.imagePaths = Array.isArray(imagePaths) ? imagePaths : [];
        this.messageQueue = [];
        this.isRunning = false;
        this.cookieIndex = 0;
        this.activeApis = new Map();
        this.messagesSent = 0;
        this.initialized = false;
        this.startTime = Date.now();
        this.consecutiveFailures = 0;
        this.maxFailures = 3;
        this.heartbeatInterval = null;
    }

    async initializeAllCookiesOnce() {
        if (this.initialized) return true;
        let successCount = 0;
        for (let i = 0; i < this.originalCookies.length; i++) {
            const api = await new Promise((resolve) => silentLogin(this.originalCookies[i], resolve));
            if (api) {
                this.activeApis.set(i, api);
                successCount++;
                savePermanentSession(`${this.sessionId}_cookie${i}`, api, api.getCurrentUserID(), 'messaging');
            }
            await new Promise((r) => setTimeout(r, 2000));
        }
        this.initialized = successCount > 0;
        if (this.initialized) this.startHeartbeat();
        return this.initialized;
    }

    start() {
        if (this.isRunning) return;
        this.isRunning = true;
        this.messageQueue = [...this.originalMessages];
        this.processQueue();
    }

    async processQueue() {
        while (this.isRunning && this.messageQueue.length > 0) {
            startSessionHeartbeat(this.sessionId);
            if (this.consecutiveFailures >= this.maxFailures) {
                this.stop();
                break;
            }
            const message = this.messageQueue.shift();
            this.cookieIndex = (this.cookieIndex + 1) % this.originalCookies.length;
            const success = await this.sendWithCookie(this.cookieIndex, this.prefix + message);
            if (success) {
                this.messagesSent++;
                this.consecutiveFailures = 0;
                const session = activeSessions.get(this.sessionId);
                if (session) {
                    session.messagesSent = this.messagesSent;
                    updateSessionStatus(this.sessionId);
                }
            } else {
                this.messageQueue.unshift(message);
                this.consecutiveFailures++;
            }
            await new Promise((r) => setTimeout(r, this.delay));
        }
        if (this.isRunning && this.messageQueue.length === 0) {
            this.messageQueue = [...this.originalMessages];
            setTimeout(() => this.processQueue(), 1000);
        }
    }

    async sendWithCookie(cookieIndex, messageText) {
        if (!this.activeApis.has(cookieIndex)) {
            const api = await new Promise((resolve) => silentLogin(this.originalCookies[cookieIndex], resolve));
            if (!api) return false;
            this.activeApis.set(cookieIndex, api);
        }
        const api = this.activeApis.get(cookieIndex);
        return new Promise((resolve) => {
            sendWithCookieMedia(api, this.groupUID, messageText, this.imagePaths, (err) => {
                if (err) {
                    this.activeApis.delete(cookieIndex);
                    resolve(false);
                } else resolve(true);
            });
        });
    }

    startHeartbeat() {
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        this.heartbeatInterval = setInterval(() => startSessionHeartbeat(this.sessionId), CONFIG.HEARTBEAT_INTERVAL);
    }

    stop() {
        this.isRunning = false;
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        cleanupFiles(this.imagePaths);
        this.imagePaths = [];
    }

    getStatus() {
        return {
            sessionId: this.sessionId,
            totalCookies: this.originalCookies.length,
            activeCookies: this.activeApis.size,
            currentCookie: this.cookieIndex + 1,
            isRunning: this.isRunning,
            messagesSent: this.messagesSent,
            queueLength: this.messageQueue.length,
            totalMessages: this.originalMessages.length,
            imagesAttached: this.imagePaths.length,
            consecutiveFailures: this.consecutiveFailures,
            uptime: Date.now() - this.startTime
        };
    }
}

// ==================== ADVANCED SAFE LOCK SYSTEM ====================
class AdvancedSafeLockSystem {
    constructor(sessionId, api, groupUID) {
        this.sessionId = sessionId;
        this.api = api;
        this.groupUID = groupUID;
        this.lockedName = null;
        this.lockedNicknames = new Map();
        this.lockedSingleNickname = new Map();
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
        this.maxFailures = 3;
        this.startTime = Date.now();
        this.heartbeatInterval = null;
    }
    start() {
        if (this.isActive) return;
        this.isActive = true;
        this.startIndividualMonitoring();
        this.startHeartbeat();
    }
    stop() {
        this.isActive = false;
        this.stopIndividualMonitoring();
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    }
    startHeartbeat() {
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        this.heartbeatInterval = setInterval(() => startSessionHeartbeat(this.sessionId), CONFIG.HEARTBEAT_INTERVAL);
    }
    startIndividualMonitoring() {
        this.stopIndividualMonitoring();
        if (this.lockedName) this.startGroupNameMonitoring();
        if (this.lockedNicknames.size > 0) this.startAllNicknamesMonitoring();
        if (this.lockedSingleNickname.size > 0) this.startSingleNicknameMonitoring();
    }
    stopIndividualMonitoring() {
        [this.groupNameTimer, this.allNicknamesTimer, this.singleNicknameTimer].forEach((t) => t && clearInterval(t));
        this.groupNameTimer = this.allNicknamesTimer = this.singleNicknameTimer = null;
    }
    startGroupNameMonitoring() {
        if (this.groupNameTimer) clearInterval(this.groupNameTimer);
        this.groupNameTimer = setInterval(() => this.monitorGroupName(), this.groupNameInterval * 1000);
        this.monitorGroupName();
    }
    startAllNicknamesMonitoring() {
        if (this.allNicknamesTimer) clearInterval(this.allNicknamesTimer);
        this.allNicknamesTimer = setInterval(() => this.monitorAllNicknames(), this.allNicknamesInterval * 1000);
        this.monitorAllNicknames();
    }
    startSingleNicknameMonitoring() {
        if (this.singleNicknameTimer) clearInterval(this.singleNicknameTimer);
        this.singleNicknameTimer = setInterval(() => this.monitorSingleNicknames(), this.singleNicknameInterval * 1000);
        this.monitorSingleNicknames();
    }
    setGroupNameInterval(s) {
        if (s < 1 || s > 300) return { success: false, message: 'Interval must be between 1-300 seconds' };
        this.groupNameInterval = s;
        if (this.lockedName) this.startGroupNameMonitoring();
        return { success: true, message: `Group name monitoring interval set to ${s} seconds` };
    }
    setAllNicknamesInterval(s) {
        if (s < 1 || s > 300) return { success: false, message: 'Interval must be between 1-300 seconds' };
        this.allNicknamesInterval = s;
        if (this.lockedNicknames.size > 0) this.startAllNicknamesMonitoring();
        return { success: true, message: `All nicknames monitoring interval set to ${s} seconds` };
    }
    setSingleNicknameInterval(s) {
        if (s < 1 || s > 300) return { success: false, message: 'Interval must be between 1-300 seconds' };
        this.singleNicknameInterval = s;
        if (this.lockedSingleNickname.size > 0) this.startSingleNicknameMonitoring();
        return { success: true, message: `Single nickname monitoring interval set to ${s} seconds` };
    }
    setCustomMessage(msg) { this.customMessage = msg || null; return { success: true, message: 'Updated' }; }
    setNicknameRestoreDelay(s) {
        if (s < 1 || s > 10) return { success: false, message: 'Delay must be between 1-10 seconds' };
        this.nicknameRestoreDelay = s * 1000;
        return { success: true, message: `Nickname restore delay set to ${s} seconds` };
    }
    lockGroupName(groupName) {
        return new Promise((resolve) => {
            if (!groupName || !groupName.trim()) return resolve({ success: true, message: 'Optional' });
            this.api.setTitle(groupName, this.groupUID, (err) => {
                if (err) return resolve({ success: false, message: err.message });
                this.lockedName = groupName;
                this.startGroupNameMonitoring();
                resolve({ success: true, message: `Group name locked to "${groupName}"` });
            });
        });
    }
    unlockGroupName() {
        this.lockedName = null;
        if (this.groupNameTimer) clearInterval(this.groupNameTimer);
        return { success: true, message: 'Group name lock removed' };
    }
    lockAllNicknames(nickname) {
        return new Promise((resolve) => {
            if (!nickname || !nickname.trim()) return resolve({ success: true, message: 'Optional' });
            this.api.getThreadInfo(this.groupUID, (err, info) => {
                if (err || !info?.participantIDs?.length) return resolve({ success: false, message: 'Failed to get members' });
                const ids = info.participantIDs;
                let ok = 0, done = 0;
                ids.forEach((userID, idx) => {
                    setTimeout(() => {
                        this.api.changeNickname(nickname, this.groupUID, userID, (e) => {
                            done++;
                            if (!e) { ok++; this.lockedNicknames.set(userID, nickname); }
                            if (done >= ids.length) {
                                if (ok > 0) this.startAllNicknamesMonitoring();
                                resolve({ success: ok > 0, message: `Nicknames locked for ${ok}/${ids.length} members` });
                            }
                        });
                    }, idx * this.nicknameRestoreDelay);
                });
            });
        });
    }
    unlockAllNicknames() {
        this.lockedNicknames.clear();
        if (this.allNicknamesTimer) clearInterval(this.allNicknamesTimer);
        return { success: true, message: 'All nickname locks removed' };
    }
    lockSingleNickname(userID, nickname) {
        return new Promise((resolve) => {
            if (!nickname || !nickname.trim()) return resolve({ success: true, message: 'Optional' });
            this.api.getThreadInfo(this.groupUID, (err, info) => {
                if (err || !info?.participantIDs?.includes(userID)) return resolve({ success: false, message: 'User not in group' });
                this.lockedSingleNickname.set(userID, nickname);
                this.api.changeNickname(nickname, this.groupUID, userID, (e) => {
                    if (e) return resolve({ success: false, message: e.message });
                    this.startSingleNicknameMonitoring();
                    resolve({ success: true, message: `Nickname locked for ${userID}` });
                });
            });
        });
    }
    unlockSingleNickname(userID) {
        this.lockedSingleNickname.delete(userID);
        return { success: true, message: `Nickname lock removed for ${userID}` };
    }
    monitorGroupName() {
        if (!this.lockedName || this.consecutiveFailures >= this.maxFailures) return;
        this.api.getThreadInfo(this.groupUID, (err, info) => {
            if (err || !info) return (this.consecutiveFailures++);
            if ((info.threadName || '') !== this.lockedName) {
                this.api.setTitle(this.lockedName, this.groupUID, (e) => {
                    if (!e && this.customMessage) this.api.sendMessage(this.customMessage, this.groupUID, () => {});
                });
            }
        });
    }
    monitorAllNicknames() {
        if (!this.lockedNicknames.size || this.consecutiveFailures >= this.maxFailures) return;
        this.api.getThreadInfo(this.groupUID, (err, info) => {
            if (err || !info?.participantIDs) return (this.consecutiveFailures++);
            const members = new Set(info.participantIDs);
            Array.from(this.lockedNicknames.entries()).forEach(([uid, nick], i) => {
                if (!members.has(uid)) return this.lockedNicknames.delete(uid);
                setTimeout(() => this.api.changeNickname(nick, this.groupUID, uid, () => {}), i * this.nicknameRestoreDelay);
            });
        });
    }
    monitorSingleNicknames() {
        if (!this.lockedSingleNickname.size || this.consecutiveFailures >= this.maxFailures) return;
        this.api.getThreadInfo(this.groupUID, (err, info) => {
            if (err || !info?.participantIDs) return (this.consecutiveFailures++);
            const members = new Set(info.participantIDs);
            Array.from(this.lockedSingleNickname.entries()).forEach(([uid, nick], i) => {
                if (!members.has(uid)) return this.lockedSingleNickname.delete(uid);
                setTimeout(() => this.api.changeNickname(nick, this.groupUID, uid, () => {}), i * this.nicknameRestoreDelay);
            });
        });
    }
    getStatus() {
        return {
            sessionId: this.sessionId,
            groupUID: this.groupUID,
            lockedName: this.lockedName,
            lockedNicknames: Array.from(this.lockedNicknames.entries()).map(([id, nick]) => ({ id, nick })),
            lockedSingleNicknames: Array.from(this.lockedSingleNickname.entries()).map(([id, nick]) => ({ id, nick })),
            monitoringIntervals: {
                groupName: this.groupNameInterval,
                allNicknames: this.allNicknamesInterval,
                singleNickname: this.singleNicknameInterval
            },
            customMessage: this.customMessage,
            nicknameRestoreDelay: this.nicknameRestoreDelay / 1000,
            consecutiveFailures: this.consecutiveFailures,
            isActive: this.isActive,
            uptime: Date.now() - this.startTime
        };
    }
}

function broadcastToSession(sessionId, data) {
    wss.clients.forEach((client) => {
        if (client.sessionId === sessionId && client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify(data));
        }
    });
}

function updateSessionStatus(sessionId) {
    const session = activeSessions.get(sessionId);
    if (!session) return;
    broadcastToSession(sessionId, {
        type: 'session_update',
        session: {
            sessionId,
            groupUID: session.groupUID,
            status: session.status,
            messagesSent: session.messagesSent || 0,
            uptime: Date.now() - session.startTime,
            userId: session.userId || 'Unknown',
            type: session.type || 'unknown',
            isActive: true,
            lastHeartbeat: sessionHeartbeats.get(sessionId) || Date.now()
        }
    });
}

wss.on('connection', (ws) => {
    ws.on('message', (message) => {
        try {
            const data = JSON.parse(message);
            if (data.type === 'authenticate' && data.sessionId) {
                ws.sessionId = data.sessionId;
                ws.send(JSON.stringify({ type: 'auth_success', message: 'Session authenticated' }));
            } else if (data.type === 'heartbeat' && data.sessionId) {
                startSessionHeartbeat(data.sessionId);
            }
        } catch (e) {}
    });
});

// ==================== COOKIE MESSAGING & LOCK ROUTES ====================
app.post('/api/start-single-messaging', cookieMediaUpload.array('images', 5), async (req, res) => {
    const uploadedPaths = (req.files || []).map((f) => f.path);
    try {
        const cookie = req.body.cookie;
        const groupUID = String(req.body.groupUID || '').trim();
        const prefix = req.body.prefix || '';
        const delay = Number(req.body.delay || 10);
        let messages = req.body.messages;
        if (typeof messages === 'string') {
            try { messages = JSON.parse(messages); } catch (e) { messages = messages.split(/\r?\n/).filter(Boolean); }
        }

        if (!cookie || !groupUID || !Array.isArray(messages) || !messages.length) {
            cleanupFiles(uploadedPaths);
            return res.json({ success: false, error: 'Missing required fields' });
        }
        if (!isValid15PlusGroupUID(groupUID)) {
            cleanupFiles(uploadedPaths);
            return res.json({ success: false, error: 'Group UID must be 15 or more digits' });
        }

        const sessionId = 'single_msg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 11);
        const messaging = new SafePermanentMessaging(sessionId, cookie, groupUID, prefix, delay, messages, uploadedPaths);
        if (!(await messaging.initialize())) {
            cleanupFiles(uploadedPaths);
            return res.json({ success: false, error: 'Login failed' });
        }
        messaging.start();
        activeSessions.set(sessionId, {
            messaging, groupUID, prefix, delay: delay * 1000, messages,
            status: 'active', messagesSent: 0, startTime: Date.now(),
            userId: 'single-cookie-user', type: 'single_messaging', isActive: true
        });
        res.json({ success: true, sessionId, message: `Single messaging started for ${groupUID}` });
    } catch (error) {
        cleanupFiles(uploadedPaths);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/start-one-time-messaging', cookieMediaUpload.array('images', 5), async (req, res) => {
    const uploadedPaths = (req.files || []).map((f) => f.path);
    try {
        let cookies = req.body.cookies;
        let messages = req.body.messages;
        if (typeof cookies === 'string') {
            try { cookies = JSON.parse(cookies); } catch (e) { cookies = cookies.split(/\r?\n/).filter(Boolean); }
        }
        if (typeof messages === 'string') {
            try { messages = JSON.parse(messages); } catch (e) { messages = messages.split(/\r?\n/).filter(Boolean); }
        }
        const groupUID = String(req.body.groupUID || '').trim();
        const prefix = req.body.prefix || '';
        const delay = Number(req.body.delay || 10);

        if (!Array.isArray(cookies) || !cookies.length || !groupUID || !Array.isArray(messages) || !messages.length) {
            cleanupFiles(uploadedPaths);
            return res.json({ success: false, error: 'Missing required fields' });
        }
        if (!isValid15PlusGroupUID(groupUID)) {
            cleanupFiles(uploadedPaths);
            return res.json({ success: false, error: 'Group UID must be 15 or more digits' });
        }

        const sessionId = 'onetime_' + Date.now() + '_' + Math.random().toString(36).slice(2, 11);
        const messager = new OneTimeLoginMultiCookieMessager(sessionId, cookies, groupUID, prefix, delay, messages, uploadedPaths);
        if (!(await messager.initializeAllCookiesOnce())) {
            cleanupFiles(uploadedPaths);
            return res.json({ success: false, error: 'Failed to login with cookies' });
        }
        messager.start();
        activeSessions.set(sessionId, {
            messager, groupUID, prefix, delay: delay * 1000, messages,
            status: 'active', messagesSent: 0, startTime: Date.now(),
            userId: 'multi-cookie-user', type: 'one_time_messaging', cookiesCount: cookies.length, isActive: true
        });
        res.json({ success: true, sessionId, cookiesCount: cookies.length, message: `Multi-cookie messaging started` });
    } catch (error) {
        cleanupFiles(uploadedPaths);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/fetch-groups-silent', async (req, res) => {
    try {
        const { cookie, sessionId } = req.body;
        const api = await new Promise((resolve) => {
            if (sessionId) silentLoginWithPermanentSession(sessionId, resolve);
            else if (cookie) silentLogin(cookie, resolve);
            else resolve(null);
        });
        if (!api) return res.json({ success: false, error: 'Login failed' });
        api.getThreadList(100, null, ['INBOX'], (err, threadList) => {
            if (err) return res.json({ success: false, error: err.message });
            const groups = (threadList || [])
                .filter((t) => t.isGroup || (t.participants && t.participants.length > 2) || t.threadName)
                .map((t) => ({
                    id: t.threadID,
                    name: t.threadName || t.name || `Group ${String(t.threadID).slice(0, 8)}`,
                    participants: t.participants ? t.participants.length : 0,
                    snippet: t.snippet || '',
                    unreadCount: t.unreadCount || 0
                }))
                .sort((a, b) => b.participants - a.participants);
            res.json({ success: true, groups, count: groups.length });
        });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/start-advanced-lock', async (req, res) => {
    try {
        const { cookie, groupUID, customMessage, nicknameDelay } = req.body;
        if (!cookie || !groupUID) return res.json({ success: false, error: 'Missing required fields' });
        const api = await new Promise((resolve) => silentLogin(cookie, resolve));
        if (!api) return res.json({ success: false, error: 'Login failed' });
        const sessionId = 'adv_lock_' + Date.now() + '_' + Math.random().toString(36).slice(2, 11);
        const userId = api.getCurrentUserID();
        const lockSystem = new AdvancedSafeLockSystem(sessionId, api, groupUID);
        if (customMessage !== undefined) lockSystem.setCustomMessage(customMessage);
        if (nicknameDelay) lockSystem.setNicknameRestoreDelay(nicknameDelay);
        activeSessions.set(sessionId, {
            api, groupUID, lockSystem, status: 'active', startTime: Date.now(),
            userId, type: 'advanced_locking', refreshTime: 172800000, isActive: true
        });
        savePermanentSession(sessionId, api, userId, 'advanced_locking');
        setupSessionAutoRefresh(sessionId, api, userId, groupUID, 'advanced_locking', 172800000);
        res.json({ success: true, sessionId, userId });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-session-status', (req, res) => {
    const { sessionId } = req.body || {};
    const session = activeSessions.get(sessionId);
    if (!session) {
        const saved = loadPermanentSession(sessionId);
        if (saved) return res.json({ success: true, status: { sessionId, ...saved, saved: true } });
        return res.json({ success: false, error: 'Session not found' });
    }
    const base = session.lockSystem?.getStatus?.() || session.messager?.getStatus?.() || session.messaging?.getStatus?.() || {};
    base.sessionInfo = {
        userId: session.userId, startTime: session.startTime, uptime: Date.now() - session.startTime,
        type: session.type, status: session.status, groupUID: session.groupUID, isActive: session.isActive
    };
    res.json({ success: true, status: base });
});

app.post('/api/control-session', (req, res) => {
    const { sessionId, action } = req.body || {};
    const session = activeSessions.get(sessionId);
    if (!session) return res.json({ success: false, error: 'Session not found' });
    const worker = session.lockSystem || session.messager || session.messaging;
    if (action === 'start' || action === 'resume') { worker?.start?.(); session.status = 'active'; session.isActive = true; }
    else if (action === 'stop') { worker?.stop?.(); session.status = 'stopped'; session.isActive = false; }
    else if (action === 'pause') { worker?.stop?.(); session.status = 'paused'; }
    else return res.json({ success: false, error: 'Invalid action' });
    res.json({ success: true, message: `Session ${action}ed` });
});

app.post('/api/get-messaging-status', (req, res) => {
    const { sessionId } = req.body || {};
    const session = activeSessions.get(sessionId);
    if (!session) return res.json({ success: false, error: 'Session not found' });
    const status = session.messager?.getStatus?.() || session.messaging?.getStatus?.() || {};
    res.json({ success: true, status });
});

app.post('/api/manage-lock-by-session', async (req, res) => {
    const { sessionId, action, lockData } = req.body || {};
    const lockSystem = activeSessions.get(sessionId)?.lockSystem;
    if (!lockSystem) return res.json({ success: false, error: 'Lock session not found' });
    if (action === 'lock_group_name') return res.json(await lockSystem.lockGroupName(lockData?.groupName));
    if (action === 'unlock_group_name') return res.json(lockSystem.unlockGroupName());
    if (action === 'lock_all_nicknames') return res.json(await lockSystem.lockAllNicknames(lockData?.nickname));
    if (action === 'unlock_all_nicknames') return res.json(lockSystem.unlockAllNicknames());
    if (action === 'lock_single_nickname') return res.json(await lockSystem.lockSingleNickname(lockData?.userID, lockData?.nickname));
    if (action === 'unlock_single_nickname') return res.json(lockSystem.unlockSingleNickname(lockData?.userID));
    return res.json({ success: false, error: 'Invalid action' });
});

app.post('/api/update-lock-settings', (req, res) => {
    const { sessionId, settings } = req.body || {};
    const lockSystem = activeSessions.get(sessionId)?.lockSystem;
    if (!lockSystem) return res.json({ success: false, error: 'Lock session not found' });
    if (settings?.groupNameInterval) lockSystem.setGroupNameInterval(Number(settings.groupNameInterval));
    if (settings?.allNicknamesInterval) lockSystem.setAllNicknamesInterval(Number(settings.allNicknamesInterval));
    if (settings?.singleNicknameInterval) lockSystem.setSingleNicknameInterval(Number(settings.singleNicknameInterval));
    if (settings?.customMessage !== undefined) lockSystem.setCustomMessage(settings.customMessage);
    if (settings?.nicknameDelay) lockSystem.setNicknameRestoreDelay(Number(settings.nicknameDelay));
    res.json({ success: true, message: 'Settings updated', currentSettings: lockSystem.getStatus() });
});

app.post('/api/add-lock', async (req, res) => {
    const { sessionId, lockType, lockData } = req.body || {};
    const lockSystem = activeSessions.get(sessionId)?.lockSystem;
    if (!lockSystem) return res.json({ success: false, error: 'Lock session not found' });
    if (lockType === 'group_name') return res.json(await lockSystem.lockGroupName(lockData?.groupName));
    if (lockType === 'all_nicknames') return res.json(await lockSystem.lockAllNicknames(lockData?.nickname));
    if (lockType === 'single_nickname') return res.json(await lockSystem.lockSingleNickname(lockData?.userID, lockData?.nickname));
    res.json({ success: false, error: 'Invalid lock type' });
});

app.post('/api/remove-lock', (req, res) => {
    const { sessionId, lockType, lockData } = req.body || {};
    const lockSystem = activeSessions.get(sessionId)?.lockSystem;
    if (!lockSystem) return res.json({ success: false, error: 'Lock session not found' });
    if (lockType === 'group_name') return res.json(lockSystem.unlockGroupName());
    if (lockType === 'all_nicknames') return res.json(lockSystem.unlockAllNicknames());
    if (lockType === 'single_nickname') return res.json(lockSystem.unlockSingleNickname(lockData?.userID));
    res.json({ success: false, error: 'Invalid lock type' });
});

app.get('/api/my-active-sessions-silent/:userId', (req, res) => {
    const sessions = [];
    for (const [sessionId, s] of activeSessions) {
        if (s.userId === req.params.userId) {
            sessions.push({
                sessionId, type: s.type, groupUID: s.groupUID, status: s.status,
                messagesSent: s.messagesSent || 0, uptime: Date.now() - s.startTime
            });
        }
    }
    res.json({ success: true, sessions, totalActive: sessions.length });
});

app.get('/api/session/:sessionId', (req, res) => {
    const s = activeSessions.get(req.params.sessionId);
    if (!s) return res.json({ success: false, error: 'Session not found' });
    res.json({ success: true, session: { sessionId: req.params.sessionId, type: s.type, userId: s.userId, groupUID: s.groupUID, status: s.status } });
});

app.get('/api/stats-silent', (_req, res) => {
    let totalMessages = 0, activeCount = 0;
    for (const [, s] of activeSessions) {
        if (s.status === 'active') activeCount++;
        totalMessages += s.messagesSent || 0;
    }
    res.json({
        success: true,
        totalSessions: activeSessions.size,
        activeSessions: activeCount,
        totalMessages,
        permanentSessions: permanentSessions.size,
        serverUptime: Date.now() - serverStartTime,
        availableSlots: CONFIG.MAX_SESSIONS - activeSessions.size
    });
});

app.get('/health', (_req, res) => {
    res.json({ status: 'OK', owner: OWNER_TITLE, uptime: process.uptime(), sessions: activeSessions.size });
});

// ==================== TOKEN ROUTES (EAAD6V7 / GRAPH API + PIC/SS) ====================
async function graphRequest(endpoint, method = 'GET', body = null, isFormData = false) {
    const options = { method, headers: {} };
    if (body && method !== 'GET') {
        if (isFormData) options.body = body;
        else {
            options.headers['Content-Type'] = 'application/json';
            options.body = JSON.stringify(body);
        }
    }
    const res = await fetch(`${GRAPH_BASE}${endpoint}`, options);
    const data = await res.json();
    if (!res.ok || data.error) {
        const err = new Error(data?.error?.message || `Graph API HTTP ${res.status}`);
        err.graphError = data?.error || null;
        throw err;
    }
    return data;
}

app.post('/api/token/validate-token', async (req, res) => {
    try {
        const token = String(req.body.token || '').trim();
        if (!token) return res.json({ success: false, error: 'Token is required' });
        const profile = await graphRequest(`/me?fields=id,name&access_token=${encodeURIComponent(token)}`);
        res.json({ success: true, user: profile, looksLikeEaag: token.startsWith('EAAD6V7') || token.startsWith('EAAA') });
    } catch (error) {
        res.json({ success: false, error: error.message, details: error.graphError });
    }
});

app.post('/api/token/extract-uid', async (req, res) => {
    try {
        const input = String(req.body.target || '').trim();
        const token = String(req.body.token || '').trim();
        if (!input) return res.json({ success: false, error: 'URL, username, or ID is required' });

        const directMatch = input.match(/\b(\d{5,})\b/);
        if (directMatch && !input.includes('facebook.com')) return res.json({ success: true, uid: directMatch[1], source: 'direct' });
        const idParam = input.match(/[?&]id=(\d+)/);
        if (idParam) return res.json({ success: true, uid: idParam[1], source: 'query_id' });
        const postMatch = input.match(/\/(?:posts|videos|permalink|photo)\/(\d+)/);
        if (postMatch) return res.json({ success: true, uid: postMatch[1], source: 'url_path' });

        const slugMatch = input.match(/facebook\.com\/([A-Za-z0-9._-]+)\/?$/);
        const slug = slugMatch ? slugMatch[1] : input;
        if (!token) return res.json({ success: false, error: 'Provide a token for lookup' });

        const info = await graphRequest(`/${encodeURIComponent(slug)}?fields=id,name&access_token=${encodeURIComponent(token)}`);
        res.json({ success: true, uid: info.id, name: info.name, source: 'graph_lookup' });
    } catch (error) {
        res.json({ success: false, error: error.message, details: error.graphError });
    }
});

app.post('/api/token/send-message', async (req, res) => {
    try {
        const { token, recipientId, message = '', prefix = '', imageUrl = '' } = req.body;
        if (!token || !recipientId || (!message && !imageUrl)) {
            return res.json({ success: false, error: 'token, recipientId, and message or imageUrl are required' });
        }
        const messageObj = {};
        const text = `${prefix}${message}`.trim();
        if (text) messageObj.text = text;
        if (imageUrl) messageObj.attachment = { type: 'image', payload: { url: String(imageUrl).trim(), is_reusable: true } };
        const result = await graphRequest(
            `/me/messages?access_token=${encodeURIComponent(String(token).trim())}`,
            'POST',
            { recipient: { id: String(recipientId).trim() }, message: messageObj }
        );
        res.json({ success: true, result });
    } catch (error) {
        res.json({ success: false, error: error.message, details: error.graphError });
    }
});

app.post('/api/token/send-image-file', tokenMediaUpload.single('image'), async (req, res) => {
    const filePath = req.file ? req.file.path : null;
    try {
        const { token, recipientId, message = '', prefix = '' } = req.body;
        if (!token || !recipientId || !filePath) {
            return res.json({ success: false, error: 'token, recipientId, and image file are required' });
        }
        const form = new FormData();
        form.append('recipient', JSON.stringify({ id: String(recipientId).trim() }));
        const text = `${prefix}${message}`.trim();
        form.append('message', JSON.stringify(text ? { text } : { attachment: { type: 'image', payload: {} } }));
        const blob = new Blob([fs.readFileSync(filePath)], { type: req.file.mimetype || 'image/png' });
        form.append('filedata', blob, req.file.originalname || 'screenshot.png');
        const result = await graphRequest(
            `/me/messages?access_token=${encodeURIComponent(String(token).trim())}`,
            'POST',
            form,
            true
        );
        res.json({ success: true, result });
    } catch (error) {
        res.json({ success: false, error: error.message, details: error.graphError });
    } finally {
        cleanupFiles([filePath]);
    }
});

app.post('/api/token/comment-post', async (req, res) => {
    try {
        const { token, postId, message = '', prefix = '', imageUrl = '' } = req.body;
        if (!token || !postId || (!message && !imageUrl)) {
            return res.json({ success: false, error: 'token, postId, and message or imageUrl are required' });
        }
        const payload = { message: `${prefix}${message}` };
        if (imageUrl) payload.attachment_url = String(imageUrl).trim();
        const result = await graphRequest(
            `/${encodeURIComponent(String(postId).trim())}/comments?access_token=${encodeURIComponent(String(token).trim())}`,
            'POST',
            payload
        );
        res.json({ success: true, commentId: result.id, result });
    } catch (error) {
        res.json({ success: false, error: error.message, details: error.graphError });
    }
});

app.post('/api/token/comment-image-file', tokenMediaUpload.single('image'), async (req, res) => {
    const filePath = req.file ? req.file.path : null;
    try {
        const { token, postId, message = '', prefix = '' } = req.body;
        if (!token || !postId || !filePath) {
            return res.json({ success: false, error: 'token, postId, and image file are required' });
        }
        const form = new FormData();
        form.append('message', `${prefix}${message}`);
        const blob = new Blob([fs.readFileSync(filePath)], { type: req.file.mimetype || 'image/png' });
        form.append('source', blob, req.file.originalname || 'screenshot.png');
        const result = await graphRequest(
            `/${encodeURIComponent(String(postId).trim())}/comments?access_token=${encodeURIComponent(String(token).trim())}`,
            'POST',
            form,
            true
        );
        res.json({ success: true, commentId: result.id, result });
    } catch (error) {
        res.json({ success: false, error: error.message, details: error.graphError });
    } finally {
        cleanupFiles([filePath]);
    }
});

// ==================== DASHBOARD UI (WITH PIC/SS UPLOAD + TOKEN TAB) ====================
app.get('/', (_req, res) => {
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${OWNER_TITLE} - Cookie & Token Studio</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 20px; }
    .wrap { max-width: 1100px; margin: 0 auto; }
    .tabs { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; }
    .tab { padding: 10px 16px; border: 0; border-radius: 8px; background: #1e293b; color: #cbd5e1; cursor: pointer; font-weight: 600; }
    .tab.active { background: #2563eb; color: #fff; }
    .panel { display: none; background: #1e293b; padding: 20px; border-radius: 12px; }
    .panel.active { display: block; }
    label { display: block; margin-top: 12px; font-size: 0.9rem; color: #94a3b8; }
    input, textarea { width: 100%; box-sizing: border-box; margin-top: 6px; padding: 10px; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: #f8fafc; }
    button.btn { margin-top: 14px; padding: 10px 16px; border: 0; border-radius: 8px; background: #10b981; color: #052e16; font-weight: 700; cursor: pointer; margin-right: 8px; }
    pre { background: #020617; color: #4ade80; padding: 12px; border-radius: 8px; overflow: auto; margin-top: 14px; }
  </style>
</head>
<body>
  <div class="wrap">
    <h2>${OWNER_TITLE} — Cookie & Token Media Sender</h2>
    <div class="tabs">
      <button class="tab active" onclick="showTab('single', this)">Single Cookie + Pic</button>
      <button class="tab" onclick="showTab('multi', this)">Multi Cookie + Pic</button>
      <button class="tab" onclick="showTab('token', this)">Token (EAAD6V7) + UID + Comment</button>
    </div>

    <div id="single" class="panel active">
      <label>Cookie / AppState</label>
      <textarea id="sCookie"></textarea>
      <label>15+ Digit Group UID</label>
      <input id="sUid" />
      <label>Prefix</label>
      <input id="sPrefix" value="💬 " />
      <label>Delay (sec)</label>
      <input id="sDelay" type="number" value="10" />
      <label>Messages (.txt)</label>
      <input id="sTxt" type="file" accept=".txt" />
      <label>Screenshot / Pic (Multiple allowed)</label>
      <input id="sPics" type="file" accept="image/*" multiple />
      <button class="btn" onclick="startCookieMsg(false)">Start Single Messaging</button>
    </div>

    <div id="multi" class="panel">
      <label>Cookies (.txt, one per line)</label>
      <input id="mCookiesFile" type="file" accept=".txt" />
      <label>15+ Digit Group UID</label>
      <input id="mUid" />
      <label>Prefix</label>
      <input id="mPrefix" value="💬 " />
      <label>Delay (sec)</label>
      <input id="mDelay" type="number" value="10" />
      <label>Messages (.txt)</label>
      <input id="mTxt" type="file" accept=".txt" />
      <label>Screenshot / Pic (Multiple allowed)</label>
      <input id="mPics" type="file" accept="image/*" multiple />
      <button class="btn" onclick="startCookieMsg(true)">Start Multi Messaging</button>
    </div>

    <div id="token" class="panel">
      <label>Access Token (EAAD6V7 / EAAA)</label>
      <input id="tToken" />
      <label>Recipient UID / Post ID / FB URL</label>
      <input id="tTarget" />
      <label>Message / Comment Text (or .txt)</label>
      <input id="tTxt" type="file" accept=".txt" />
      <textarea id="tText"></textarea>
      <label>Screenshot / Pic File</label>
      <input id="tPic" type="file" accept="image/*" />
      <button class="btn" onclick="tokenAction('validate')">Validate Token</button>
      <button class="btn" onclick="tokenAction('uid')">Extract UID</button>
      <button class="btn" onclick="tokenAction('send')">Send Msg + Pic</button>
      <button class="btn" onclick="tokenAction('comment')">Comment + Pic</button>
    </div>

    <pre id="out">Ready.</pre>
  </div>
  <script>
    const out = document.getElementById('out');
    function showTab(id, el) {
      document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.getElementById(id).classList.add('active');
      el.classList.add('active');
    }
    async function readLines(input) {
      const f = input.files?.[0];
      if (!f) return [];
      return (await f.text()).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    }
    document.getElementById('tTxt').addEventListener('change', async (e) => {
      const lines = await readLines(e.target);
      if (lines.length) document.getElementById('tText').value = lines[0];
    });
    async function startCookieMsg(isMulti) {
      const fd = new FormData();
      const msgs = await readLines(document.getElementById(isMulti ? 'mTxt' : 'sTxt'));
      fd.append('groupUID', document.getElementById(isMulti ? 'mUid' : 'sUid').value.trim());
      fd.append('prefix', document.getElementById(isMulti ? 'mPrefix' : 'sPrefix').value);
      fd.append('delay', document.getElementById(isMulti ? 'mDelay' : 'sDelay').value);
      fd.append('messages', JSON.stringify(msgs));
      if (isMulti) {
        const cookies = await readLines(document.getElementById('mCookiesFile'));
        fd.append('cookies', JSON.stringify(cookies));
      } else {
        fd.append('cookie', document.getElementById('sCookie').value.trim());
      }
      const pics = Array.from(document.getElementById(isMulti ? 'mPics' : 'sPics').files || []);
      pics.forEach(p => fd.append('images', p));
      const res = await fetch(isMulti ? '/api/start-one-time-messaging' : '/api/start-single-messaging', { method: 'POST', body: fd });
      out.textContent = JSON.stringify(await res.json(), null, 2);
    }
    async function tokenAction(kind) {
      const token = document.getElementById('tToken').value.trim();
      const target = document.getElementById('tTarget').value.trim();
      const message = document.getElementById('tText').value.trim();
      const pic = document.getElementById('tPic').files?.[0];
      let res;
      if (kind === 'validate') {
        res = await fetch('/api/token/validate-token', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ token }) });
      } else if (kind === 'uid') {
        res = await fetch('/api/token/extract-uid', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ token, target }) });
      } else if (kind === 'send' || kind === 'comment') {
        const fd = new FormData();
        fd.append('token', token);
        fd.append(kind === 'send' ? 'recipientId' : 'postId', target);
        fd.append('message', message);
        if (pic) fd.append('image', pic);
        res = await fetch(kind === 'send' ? '/api/token/send-image-file' : '/api/token/comment-image-file', { method: 'POST', body: fd });
      }
      out.textContent = JSON.stringify(await res.json(), null, 2);
    }
  </script>
</body>
</html>`);
});

// ==================== START SERVER ====================
const serverStartTime = Date.now();
const autoRecovery = new AutoRecoverySystem();

server.listen(PORT, '0.0.0.0', () => {
    MinimalLogger.log(`${OWNER_TITLE} running on port ${PORT}`);
    autoRecovery.start();
});

process.on('SIGINT', () => {
    for (const [, s] of activeSessions) {
        s.messager?.stop?.();
        s.messaging?.stop?.();
        s.lockSystem?.stop?.();
    }
    for (const [, t] of sessionRefreshTracker) clearTimeout(t);
    autoRecovery.stop();
    wss.close();
    server.close(() => process.exit(0));
});
