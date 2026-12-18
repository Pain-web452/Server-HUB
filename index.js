const fs = require('fs');
const express = require('express');
const WebSocket = require('ws');
const path = require('path');
const http = require('http');
const https = require('https');
// ==================== FULL BUILT-IN FCA ENGINE (NO EXTERNAL FCA PKG NEEDED) ====================
class BuiltInFCA {
    constructor(appState = [], options = {}) {
        this.appState = Array.isArray(appState) ? appState : [];
        this.options = {
            userAgent: options.userAgent || 'Mozilla/5.0 (Linux; Android 10; SM-G973F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
            timeout: options.timeout || 25000
        };
        this.cookieHeader = this._buildCookieHeader(this.appState);
        this.userID = this._extractUserID(this.appState);
        this.fbDtsg = null;
        this.jazoest = null;
        this.revision = '1';
        this.mqttActive = false;
        this.mqttTimer = null;
    }

    _buildCookieHeader(appState) {
        return appState
            .filter(c => c && c.key && c.value !== undefined)
            .map(c => `${String(c.key).trim()}=${String(c.value).trim()}`)
            .join('; ');
    }

    _extractUserID(appState) {
        const cUser = appState.find(c => String(c.key || '').toLowerCase() === 'c_user');
        return cUser ? String(cUser.value).trim() : '0';
    }

    getAppState() {
        return this.appState;
    }

    getCurrentUserID() {
        return this.userID;
    }

    _httpRequest(urlStr, method = 'GET', body = null, extraHeaders = {}) {
        return new Promise((resolve, reject) => {
            const parsed = new URL(urlStr);
            const isHttps = parsed.protocol === 'https:';
            const client = isHttps ? https : http;
            const headers = Object.assign({
                'Cookie': this.cookieHeader,
                'User-Agent': this.options.userAgent,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.9'
            }, extraHeaders);

            if (body && !headers['Content-Length']) {
                const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
                headers['Content-Length'] = buf.length;
            }

            const req = client.request({
                hostname: parsed.hostname,
                port: parsed.port || (isHttps ? 443 : 80),
                path: parsed.pathname + parsed.search,
                method,
                headers
            }, (res) => {
                if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
                    const nextUrl = new URL(res.headers.location, urlStr).toString();
                    res.resume();
                    return this._httpRequest(nextUrl, 'GET', null, extraHeaders).then(resolve).catch(reject);
                }
                const chunks = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => {
                    const rawBuf = Buffer.concat(chunks);
                    const text = rawBuf.toString('utf8');
                    resolve({ statusCode: res.statusCode, headers: res.headers, text, buffer: rawBuf });
                });
            });

            req.on('error', reject);
            req.setTimeout(this.options.timeout, () => {
                req.destroy();
                reject(new Error('FCA HTTP request timeout'));
            });
            if (body) req.write(body);
            req.end();
        });
    }

    async refreshTokens(force = false) {
        if (!force && this.fbDtsg && this.jazoest) {
            return { fb_dtsg: this.fbDtsg, jazoest: this.jazoest };
        }
        const endpoints = [
            'https://m.facebook.com/',
            'https://mbasic.facebook.com/',
            'https://www.facebook.com/'
        ];
        for (const ep of endpoints) {
            try {
                const res = await this._httpRequest(ep, 'GET');
                const html = res.text || '';
                const dtsgMatch =
                    html.match(/\["DTSGInitialData",\[\],\{"token":"([^"]+)"/) ||
                    html.match(/name="fb_dtsg" value="([^"]+)"/) ||
                    html.match(/"fb_dtsg":\{"token":"([^"]+)"/);
                if (dtsgMatch && dtsgMatch[1]) {
                    this.fbDtsg = dtsgMatch[1];
                    let sum = 0;
                    for (let i = 0; i < this.fbDtsg.length; i++) {
                        sum += this.fbDtsg.charCodeAt(i);
                    }
                    this.jazoest = '2' + sum;
                    const revMatch = html.match(/"client_revision":(\d+)/) || html.match(/"rev":(\d+)/);
                    if (revMatch && revMatch[1]) this.revision = revMatch[1];
                    return { fb_dtsg: this.fbDtsg, jazoest: this.jazoest };
                }
            } catch (e) {}
        }
        throw new Error('Unable to extract fb_dtsg from session (cookie may be expired or checkpointed)');
    }

    async _postForm(urlStr, fields = {}) {
        const tokens = await this.refreshTokens(false);
        const payloadObj = Object.assign({
            fb_dtsg: tokens.fb_dtsg,
            jazoest: tokens.jazoest,
            __user: this.userID,
            __a: '1',
            __rev: this.revision
        }, fields);
        const encoded = new URLSearchParams();
        for (const [k, v] of Object.entries(payloadObj)) {
            if (v !== undefined && v !== null) encoded.append(k, String(v));
        }
        const res = await this._httpRequest(urlStr, 'POST', encoded.toString(), {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Origin': 'https://www.facebook.com',
            'Referer': 'https://www.facebook.com/'
        });
        const cleanJson = res.text.replace(/^for\s*\(\s*;;\s*\)\s*;\s*/, '');
        try {
            const parsed = JSON.parse(cleanJson);
            if (parsed.error || parsed.errorSummary) {
                throw new Error(parsed.errorDescription || parsed.errorSummary || parsed.error || 'Facebook request rejected');
            }
            return parsed;
        } catch (e) {
            if (res.statusCode >= 200 && res.statusCode < 400) {
                return { ok: true, statusCode: res.statusCode, raw: cleanJson };
            }
            throw e;
        }
    }

    async _postMultipart(urlStr, fields = {}, fileStreamsOrPaths = []) {
        const tokens = await this.refreshTokens(false);
        const boundary = '----BuiltInFCABoundary' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
        const parts = [];
        const allFields = Object.assign({
            fb_dtsg: tokens.fb_dtsg,
            jazoest: tokens.jazoest,
            __user: this.userID,
            __a: '1'
        }, fields);
        for (const [k, v] of Object.entries(allFields)) {
            if (v !== undefined && v !== null) {
                parts.push(Buffer.from(
                    `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${String(v)}\r\n`
                ));
            }
        }
        let idx = 0;
        for (const item of fileStreamsOrPaths) {
            let fileBuf = null;
            let fileName = `upload_${idx}.png`;
            if (typeof item === 'string' && fs.existsSync(item)) {
                fileBuf = fs.readFileSync(item);
                fileName = path.basename(item);
            } else if (item && typeof item.read === 'function') {
                const p = item.path ? String(item.path) : '';
                if (p && fs.existsSync(p)) {
                    fileBuf = fs.readFileSync(p);
                    fileName = path.basename(p);
                } else {
                    const chunks = [];
                    for await (const ch of item) {
                        chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
                    }
                    fileBuf = Buffer.concat(chunks);
                }
            }
            if (fileBuf && fileBuf.length > 0) {
                parts.push(Buffer.from(
                    `--${boundary}\r\nContent-Disposition: form-data; name="attachment_${idx}"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`
                ));
                parts.push(fileBuf);
                parts.push(Buffer.from(`\r\n`));
                idx++;
            }
        }
        parts.push(Buffer.from(`--${boundary}--\r\n`));
        const fullBody = Buffer.concat(parts);
        const res = await this._httpRequest(urlStr, 'POST', fullBody, {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Origin': 'https://www.facebook.com',
            'Referer': 'https://www.facebook.com/'
        });
        const cleanJson = res.text.replace(/^for\s*\(\s*;;\s*\)\s*;\s*/, '');
        try {
            const parsed = JSON.parse(cleanJson);
            if (parsed.error || parsed.errorSummary) {
                throw new Error(parsed.errorDescription || parsed.errorSummary || parsed.error || 'Attachment send failed');
            }
            return parsed;
        } catch (e) {
            if (res.statusCode >= 200 && res.statusCode < 400) {
                return { ok: true, statusCode: res.statusCode };
            }
            throw e;
        }
    }

    sendMessage(msgOrPayload, threadID, callback) {
        const cb = typeof callback === 'function' ? callback : () => {};
        const targetThread = String(threadID || '').trim();
        (async () => {
            try {
                const payload = typeof msgOrPayload === 'string'
                    ? { body: msgOrPayload, attachment: [] }
                    : (msgOrPayload || {});
                const bodyText = payload.body !== undefined ? String(payload.body) : '';
                const attachments = Array.isArray(payload.attachment) ? payload.attachment : [];
                const messageId = 'mid.' + Date.now() + ':' + Math.random().toString(36).slice(2, 10);
                const formFields = {
                    thread_fbid: targetThread,
                    other_user_fbid: targetThread,
                    body: bodyText,
                    client: 'mercury',
                    action_type: 'ma-type:user-generated-message',
                    offline_threading_id: messageId,
                    message_id: messageId,
                    timestamp: Date.now()
                };
                const responseData = attachments.length > 0
                    ? await this._postMultipart('https://www.facebook.com/messaging/send/', formFields, attachments)
                    : await this._postForm('https://www.facebook.com/messaging/send/', formFields);
                cb(null, { threadID: targetThread, messageID: messageId, raw: responseData });
            } catch (err) {
                cb(err);
            }
        })();
    }

    setTitle(newTitle, threadID, callback) {
        const cb = typeof callback === 'function' ? callback : () => {};
        (async () => {
            try {
                const resData = await this._postForm('https://www.facebook.com/messaging/set_thread_name/', {
                    thread_name: String(newTitle || ''),
                    thread_fbid: String(threadID || '').trim(),
                    client: 'mercury'
                });
                cb(null, resData);
            } catch (err) {
                cb(err);
            }
        })();
    }

    changeNickname(nickname, threadID, participantID, callback) {
        const cb = typeof callback === 'function' ? callback : () => {};
        (async () => {
            try {
                const resData = await this._postForm('https://www.facebook.com/messaging/save_thread_nickname/', {
                    nickname: String(nickname || ''),
                    thread_fbid: String(threadID || '').trim(),
                    participant_id: String(participantID || '').trim(),
                    client: 'mercury'
                });
                cb(null, resData);
            } catch (err) {
                cb(err);
            }
        })();
    }

    getThreadInfo(threadID, callback) {
        const cb = typeof callback === 'function' ? callback : () => {};
        const cleanId = String(threadID || '').trim();
        (async () => {
            try {
                const resData = await this._postForm('https://www.facebook.com/api/graphqlbatch/', {
                    queries: JSON.stringify({
                        o0: {
                            doc_id: '3449967031715030',
                            query_params: {
                                id: cleanId,
                                message_limit: 5,
                                load_messages: false,
                                load_read_receipts: false,
                                before: null
                            }
                        }
                    })
                });
                const thread = resData?.o0?.data?.message_thread || resData?.message_thread || {};
                const participantIDs = Array.isArray(thread.all_participants?.edges)
                    ? thread.all_participants.edges.map(e => String(e?.node?.messaging_actor?.id || '')).filter(Boolean)
                    : [];
                const nicknames = Array.isArray(thread.customization_info?.participant_customizations)
                    ? thread.customization_info.participant_customizations.map(c => ({
                        userID: String(c?.participant_id || ''),
                        nickname: c?.nickname || ''
                    }))
                    : [];
                cb(null, {
                    threadID: cleanId,
                    threadName: thread.name || '',
                    participantIDs,
                    nicknames,
                    raw: resData
                });
            } catch (err) {
                cb(err);
            }
        })();
    }

    getThreadList(limit = 20, timestamp = null, tags = ['INBOX'], callback) {
        const cb = typeof callback === 'function' ? callback : () => {};
        (async () => {
            try {
                const resData = await this._postForm('https://www.facebook.com/api/graphqlbatch/', {
                    queries: JSON.stringify({
                        o0: {
                            doc_id: '1349387578499440',
                            query_params: {
                                limit: Number(limit) || 20,
                                before: timestamp,
                                tags: Array.isArray(tags) ? tags : ['INBOX'],
                                includeDeliveryReceipts: false,
                                includeSeqID: false
                            }
                        }
                    })
                });
                const edges = resData?.o0?.data?.viewer?.message_threads?.edges || [];
                const threads = edges.map(e => {
                    const node = e?.node || {};
                    const tid = String(node.thread_key?.thread_fbid || node.thread_key?.other_user_id || '');
                    const participants = Array.isArray(node.all_participants?.edges)
                        ? node.all_participants.edges.map(p => String(p?.node?.messaging_actor?.id || '')).filter(Boolean)
                        : [];
                    return {
                        threadID: tid,
                        threadName: node.name || '',
                        name: node.name || '',
                        isGroup: Boolean(node.is_group_thread),
                        participants,
                        snippet: node.last_message?.nodes?.[0]?.snippet || '',
                        unreadCount: node.unread_count || 0
                    };
                }).filter(t => t.threadID);
                cb(null, threads);
            } catch (err) {
                cb(err);
            }
        })();
    }

    sendComment(commentText, postId, callback) {
        const cb = typeof callback === 'function' ? callback : () => {};
        (async () => {
            try {
                const cleanPost = String(postId || '').trim();
                const resData = await this._postForm('https://www.facebook.com/ufi/add/comment/', {
                    ft_ent_identifier: cleanPost,
                    comment_text: String(commentText || '')
                });
                cb(null, resData);
            } catch (err) {
                cb(err);
            }
        })();
    }

    listenMqtt(callback) {
        if (this.mqttActive) return () => this.stopListenMqtt();
        this.mqttActive = true;
        let stopped = false;
        const pollEvents = async () => {
            if (stopped || !this.mqttActive) return;
            try { await this.refreshTokens(false); } catch (e) {}
            if (!stopped && this.mqttActive) {
                this.mqttTimer = setTimeout(pollEvents, 15000);
            }
        };
        pollEvents();
        return () => {
            stopped = true;
            this.stopListenMqtt();
        };
    }

    stopListenMqtt() {
        this.mqttActive = false;
        if (this.mqttTimer) {
            clearTimeout(this.mqttTimer);
            this.mqttTimer = null;
        }
    }
}

function loginBuiltInFCA(loginDataOrAppState, maybeOptionsOrCb, maybeCb) {
    let options = {};
    let callback = null;
    if (typeof maybeOptionsOrCb === 'function') {
        callback = maybeOptionsOrCb;
    } else {
        options = maybeOptionsOrCb || {};
        callback = maybeCb || (() => {});
    }
    const rawAppState = Array.isArray(loginDataOrAppState)
        ? loginDataOrAppState
        : (Array.isArray(loginDataOrAppState?.appState) ? loginDataOrAppState.appState : []);
    const client = new BuiltInFCA(rawAppState, options);
    client.refreshTokens(true)
        .then(() => callback(null, client))
        .catch(err => callback(err, null));
}

const wiegine = loginBuiltInFCA;
wiegine.login = loginBuiltInFCA;
wiegine.BuiltInFCA = BuiltInFCA;

const app = express();
const PORT = process.env.PORT || 20144;
const OWNER_TITLE = "peter WONDERWORLD OG";

// ==================== CONFIGURATION ====================
const CONFIG = {
    MAX_SESSIONS: 10000,
    SESSION_RETENTION_DAYS: 30,
    AUTO_RECOVERY_INTERVAL: 60000,
    HEARTBEAT_INTERVAL: 30000,
    LOG_LEVEL: 'minimal',
    SESSION_AUTO_START: true,
    PERSISTENT_STORAGE: true,
    GRAPH_API_VERSION: 'v19.0'
};

function isValid15PlusGroupUID(uid) {
    return /^\d{15,}$/.test(String(uid || '').trim());
}

function parsePostId(rawPostInput) {
    const trimmed = String(rawPostInput || '').trim();
    if (!trimmed) return null;

    // Extract post_fbid or story_fbid from URL if present
    const postFbidMatch = trimmed.match(/[?&]post_fbid=(\d+)/i);
    const storyFbidMatch = trimmed.match(/[?&]story_fbid=(\d+)/i);
    const idParamMatch = trimmed.match(/[?&]id=(\d+)/i);

    if (postFbidMatch && idParamMatch) {
        return `${idParamMatch[1]}_${postFbidMatch[1]}`;
    }
    if (storyFbidMatch && idParamMatch) {
        return `${idParamMatch[1]}_${storyFbidMatch[1]}`;
    }

    // Match /posts/{postId} or /videos/{videoId} or /{userId}/posts/{postId}
    const urlPathMatch = trimmed.match(/facebook\.com\/(?:[^/?#]+\/)?(?:posts|videos|photos)\/([^/?#]+)/i);
    if (urlPathMatch) {
        return urlPathMatch[1];
    }

    return trimmed;
}

// ==================== MINIMAL LOGGER ====================
class MinimalLogger {
    static log(message, level = 'info') {
        if (CONFIG.LOG_LEVEL === 'minimal') {
            const now = new Date().toISOString().split('T')[1].split('.')[0];
            const levels = ['error', 'warn'];
            if (levels.includes(level)) {
                console.log(`[${now}] ${level.toUpperCase()}: ${message}`);
            }
        } else {
            console.log(`[${new Date().toISOString()}] ${level.toUpperCase()}: ${message}`);
        }
    }
    
    static error(message) {
        this.log(message, 'error');
    }
    
    static warn(message) {
        this.log(message, 'warn');
    }
    
    static info(message) {
        if (CONFIG.LOG_LEVEL !== 'minimal') {
            this.log(message, 'info');
        }
    }
}

// ==================== GRAPH API TOKEN HELPER ====================
function graphApiRequest(method, apiPath, accessToken, payload = null) {
    return new Promise((resolve) => {
        const separator = apiPath.includes('?') ? '&' : '?';
        const fullPath = `/${CONFIG.GRAPH_API_VERSION}${apiPath}${separator}access_token=${encodeURIComponent(accessToken)}`;
        const bodyData = payload ? JSON.stringify(payload) : null;

        const options = {
            hostname: 'graph.facebook.com',
            port: 443,
            path: fullPath,
            method: method,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Linux; Android 10; SM-G973F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
                'Accept': 'application/json'
            }
        };

        if (bodyData) {
            options.headers['Content-Type'] = 'application/json';
            options.headers['Content-Length'] = Buffer.byteLength(bodyData);
        }

        const req = https.request(options, (res) => {
            let raw = '';
            res.on('data', (chunk) => {
                raw += chunk;
            });
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(raw);
                    if (parsed.error) {
                        resolve({ success: false, error: parsed.error.message || 'Graph API error', code: parsed.error.code });
                    } else {
                        resolve({ success: true, data: parsed });
                    }
                } catch (e) {
                    resolve({ success: false, error: `Invalid Graph API response (HTTP ${res.statusCode})` });
                }
            });
        });

        req.on('error', (err) => {
            resolve({ success: false, error: err.message });
        });

        req.setTimeout(20000, () => {
            req.destroy();
            resolve({ success: false, error: 'Graph API request timed out' });
        });

        if (bodyData) {
            req.write(bodyData);
        }
        req.end();
    });
}

async function sendGraphThreadMessage(accessToken, groupUID, messageText) {
    const primaryRes = await graphApiRequest('POST', `/t_${groupUID}/messages`, accessToken, {
        message: messageText
    });
    if (primaryRes.success) {
        return primaryRes;
    }

    const fallbackRes = await graphApiRequest('POST', `/me/messages`, accessToken, {
        recipient: { thread_key: String(groupUID) },
        message: { text: messageText }
    });
    if (fallbackRes.success) {
        return fallbackRes;
    }

    return primaryRes;
}

async function fetchGroupsViaToken(accessToken) {
    // Try /me/conversations with group fields first
    const convRes = await graphApiRequest(
        'GET',
        '/me/conversations?fields=id,name,thread_key,participants,snippet,unread_count&limit=100',
        accessToken
    );

    if (convRes.success && Array.isArray(convRes.data?.data)) {
        const groups = convRes.data.data
            .map((conv) => {
                const rawId = String(conv.thread_key || conv.id || '').replace(/^t_/, '').trim();
                const participantsCount = Array.isArray(conv.participants?.data)
                    ? conv.participants.data.length
                    : (conv.participants?.summary?.total_count || 0);
                return {
                    id: rawId,
                    name: conv.name || `Group ${rawId.substring(0, 8)}`,
                    participants: participantsCount,
                    snippet: conv.snippet || '',
                    unreadCount: conv.unread_count || 0
                };
            })
            .filter((g) => g.id && (isValid15PlusGroupUID(g.id) || g.participants > 2 || g.name));

        if (groups.length > 0) {
            return { success: true, groups };
        }
    }

    // Fallback to /me/groups endpoint
    const grpRes = await graphApiRequest(
        'GET',
        '/me/groups?fields=id,name,member_count,unread&limit=100',
        accessToken
    );

    if (grpRes.success && Array.isArray(grpRes.data?.data)) {
        const groups = grpRes.data.data.map((g) => ({
            id: String(g.id || '').trim(),
            name: g.name || `Group ${String(g.id || '').substring(0, 8)}`,
            participants: g.member_count || 0,
            snippet: '',
            unreadCount: g.unread || 0
        }));
        return { success: true, groups };
    }

    return {
        success: false,
        error: convRes.error || grpRes.error || 'Unable to fetch groups using token (check token permissions)'
    };
}

// ==================== EAAD6 TOKEN EXTRACTOR & UID FETCH ====================
const EAAD6_TOKEN_REGEX = /\b(EAAD6[A-Za-z0-9_-]{15,})\b/;

const EAAD6_TOKEN_ONLY_MODE = true;

const EAAD6V7_TOKEN_REGEX = /\b(EAAD6V7[A-Za-z0-9_-]{10,})\b/;

function isValidEaad6V7Token(rawTokenOrText = '') {
    const str = String(rawTokenOrText || '').trim();
    return EAAD6V7_TOKEN_REGEX.test(str);
}

function extractEaad6V7Token(rawTokenOrText = '') {
    const match = String(rawTokenOrText || '').match(EAAD6V7_TOKEN_REGEX);
    return match ? match[1] : null;
}

function normalizeEaad6Token(rawTokenOrText = '') {
    const str = String(rawTokenOrText || '').trim();
    const match = str.match(EAAD6_TOKEN_REGEX);
    return match ? match[1] : str;
}

function extractEaad6TokenFromText(rawText = '') {
    const match = String(rawText).match(EAAD6_TOKEN_REGEX);
    return match ? match[1] : null;
}

async function extractEaad6TokenFromCookie(cookieInput) {
    if (!cookieInput) return null;

    const rawStr = typeof cookieInput === 'string' ? cookieInput : JSON.stringify(cookieInput);
    const directMatch = extractEaad6TokenFromText(rawStr);
    if (directMatch) return directMatch;

    const api = await new Promise((resolve) => {
        silentLogin(rawStr, (fbApi) => resolve(fbApi));
    });
    if (!api || typeof api._httpRequest !== 'function') return null;

    const endpoints = [
        'https://business.facebook.com/content_management',
        'https://m.facebook.com/composer/ocelot/async_loader/?publisher=feed',
        'https://mbasic.facebook.com/'
    ];

    for (const ep of endpoints) {
        try {
            const res = await api._httpRequest(ep, 'GET');
            const found = extractEaad6TokenFromText(res.text || '');
            if (found) return found;
        } catch (e) {}
    }
    return null;
}

async function fetchUserAndGroupUIDsFromToken(rawTokenOrText) {
    const token = extractEaad6TokenFromText(rawTokenOrText) || String(rawTokenOrText || '').trim();
    if (!token) {
        return { success: false, error: 'EAAD6 token nahi mila' };
    }

    const meRes = await graphApiRequest('GET', '/me?fields=id,name', token);
    if (!meRes.success || !meRes.data?.id) {
        return { success: false, error: meRes.error || 'Token invalid ya expired hai' };
    }

    const groupsRes = await fetchGroupsViaToken(token);
    const groupUIDs = groupsRes.success
        ? (groupsRes.groups || []).map(g => g.id).filter(Boolean)
        : [];

    return {
        success: true,
        token,
        user: meRes.data,
        groupUIDs,
        groups: groupsRes.groups || []
    };
}

async function sendGraphPostComment(accessToken, postId, commentText) {
    return await graphApiRequest('POST', `/${encodeURIComponent(postId)}/comments`, accessToken, {
        message: commentText
    });
}

function sendCookiePostComment(api, postId, commentText) {
    return new Promise((resolve) => {
        if (typeof api.sendComment === 'function') {
            api.sendComment(commentText, postId, (err, info) => {
                if (err) {
                    resolve({ success: false, error: err.message || String(err) });
                } else {
                    resolve({ success: true, data: info || {} });
                }
            });
            return;
        }

        if (typeof api.httpPost === 'function') {
            api.httpPost(
                `https://graph.facebook.com/${CONFIG.GRAPH_API_VERSION}/${encodeURIComponent(postId)}/comments`,
                { message: commentText },
                (err, body) => {
                    if (err) {
                        resolve({ success: false, error: err.message || String(err) });
                    } else {
                        try {
                            const parsed = typeof body === 'string' ? JSON.parse(body) : body;
                            if (parsed && parsed.error) {
                                resolve({ success: false, error: parsed.error.message || 'Comment failed' });
                            } else {
                                resolve({ success: true, data: parsed || {} });
                            }
                        } catch (e) {
                            resolve({ success: true, data: { raw: body } });
                        }
                    }
                }
            );
            return;
        }

        resolve({ success: false, error: 'Cookie API does not support commenting in this fca-mafiya build' });
    });
}

// Create HTTP server
const server = http.createServer(app);

// Middleware (50mb limit for large message files)
app.use(express.static('public'));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Store active sessions
const activeSessions = new Map();
const permanentSessions = new Map();
const sessionRefreshTracker = new Map();
const sessionHeartbeats = new Map();

// WebSocket Server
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
                    if (fs.existsSync(oldPath)) {
                        fs.unlinkSync(oldPath);
                    }
                } catch (e) {}
            }
        }
        
        const sessionPath = path.join(__dirname, 'sessions', `permanent_${sessionId}.json`);
        const sessionDir = path.dirname(sessionPath);
        
        if (!fs.existsSync(sessionDir)) {
            fs.mkdirSync(sessionDir, { recursive: true });
        }
        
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
        
        if (type === 'advanced_locking') {
            sessionData.groupUID = api.groupUID || null;
        }
        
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
        if (fs.existsSync(sessionPath)) {
            const fileStats = fs.statSync(sessionPath);
            if (fileStats.size > 100) {
                const sessionData = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
                
                const age = Date.now() - sessionData.createdAt;
                const maxAge = CONFIG.SESSION_RETENTION_DAYS * 24 * 60 * 60 * 1000;
                
                if (age > maxAge) {
                    fs.unlinkSync(sessionPath);
                    return null;
                }
                
                permanentSessions.set(sessionId, sessionData);
                sessionHeartbeats.set(sessionId, Date.now());
                return sessionData;
            }
        }
    } catch (error) {}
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

// ==================== SESSION HEARTBEAT SYSTEM ====================
function startSessionHeartbeat(sessionId) {
    sessionHeartbeats.set(sessionId, Date.now());
}

function checkSessionHeartbeat(sessionId) {
    const lastBeat = sessionHeartbeats.get(sessionId);
    if (!lastBeat) return false;
    
    const timeSinceBeat = Date.now() - lastBeat;
    return timeSinceBeat < (CONFIG.HEARTBEAT_INTERVAL * 3);
}

// ==================== AUTO RECOVERY SYSTEM ====================
class AutoRecoverySystem {
    constructor() {
        this.recoveryInterval = null;
        this.isRecovering = false;
    }
    
    start() {
        if (this.recoveryInterval) clearInterval(this.recoveryInterval);
        
        this.recoveryInterval = setInterval(() => {
            this.checkAndRecover();
        }, CONFIG.AUTO_RECOVERY_INTERVAL);
        
        MinimalLogger.log('Auto-recovery system started');
    }
    
    async checkAndRecover() {
        if (this.isRecovering) return;
        this.isRecovering = true;
        
        try {
            for (const [sessionId, session] of activeSessions) {
                if (!checkSessionHeartbeat(sessionId)) {
                    MinimalLogger.warn(`Session ${sessionId} missed heartbeat, attempting recovery`);
                    await this.recoverSession(sessionId, session);
                }
            }
            
            for (const [sessionId, sessionData] of permanentSessions) {
                if (sessionData.isActive && !activeSessions.has(sessionId)) {
                    if (CONFIG.SESSION_AUTO_START) {
                        MinimalLogger.log(`Restarting saved session: ${sessionId}`);
                        await this.restartSavedSession(sessionId, sessionData);
                    }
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
            if (session.type === 'advanced_locking' && session.lockSystem) {
                session.lockSystem.start();
                startSessionHeartbeat(sessionId);
            } else if (session.type === 'one_time_messaging' && session.messager) {
                session.messager.start();
                startSessionHeartbeat(sessionId);
            } else if (session.type === 'single_messaging' && session.messaging) {
                session.messaging.start();
                startSessionHeartbeat(sessionId);
            } else if ((session.type === 'token_messaging' || session.type === 'multi_token_messaging') && session.tokenMessager) {
                session.tokenMessager.start();
                startSessionHeartbeat(sessionId);
            }
        } catch (error) {
            MinimalLogger.error(`Failed to recover session ${sessionId}: ${error.message}`);
        }
    }
    
    async restartSavedSession(sessionId, sessionData) {
        try {
            startSessionHeartbeat(sessionId);
        } catch (error) {
            MinimalLogger.error(`Failed to restart saved session ${sessionId}: ${error.message}`);
        }
    }
    
    cleanupHeartbeats() {
        const now = Date.now();
        for (const [sessionId, lastBeat] of sessionHeartbeats.entries()) {
            if (now - lastBeat > CONFIG.HEARTBEAT_INTERVAL * 10) {
                sessionHeartbeats.delete(sessionId);
            }
        }
    }
    
    stop() {
        if (this.recoveryInterval) {
            clearInterval(this.recoveryInterval);
            this.recoveryInterval = null;
        }
    }
}

// ==================== AUTO REFRESH SYSTEM ====================
function setupSessionAutoRefresh(sessionId, api, userId, groupUID, type, refreshTime = 172800000) {
    if (sessionRefreshTracker.has(sessionId)) {
        clearTimeout(sessionRefreshTracker.get(sessionId));
    }
    
    const refreshTimer = setTimeout(async () => {
        try {
            await refreshSession(sessionId, api, userId, groupUID, type);
        } catch (error) {
            MinimalLogger.error(`Refresh failed for ${sessionId}: ${error.message}`);
        }
    }, refreshTime);
    
    sessionRefreshTracker.set(sessionId, refreshTimer);
}

async function refreshSession(sessionId, api, userId, groupUID, type) {
    try {
        const appState = api.getAppState ? api.getAppState() : null;
        const sessionData = {
            sessionId,
            appState,
            userId,
            type,
            groupUID,
            createdAt: Date.now(),
            lastUsed: Date.now(),
            lastRefresh: Date.now(),
            isActive: true,
            autoStart: true
        };
        
        const sessionPath = path.join(__dirname, 'sessions', `permanent_${sessionId}.json`);
        fs.writeFileSync(sessionPath, JSON.stringify(sessionData, null, 2));
        permanentSessions.set(sessionId, sessionData);
        
        const session = activeSessions.get(sessionId);
        if (session && session.refreshTime) {
            setupSessionAutoRefresh(sessionId, api, userId, groupUID, type, session.refreshTime);
        }
        
        MinimalLogger.log(`Session ${sessionId} refreshed`);
    } catch (error) {
        MinimalLogger.error(`Refresh error: ${error.message}`);
    }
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
                const appState = JSON.parse(cookieString);
                loginOptions.appState = appState;
                wiegine.login(loginOptions, (err, api) => {
                    if (err || !api) {
                        cb(null);
                    } else {
                        cb(api);
                    }
                });
            } catch (e) {
                cb(null);
            }
        },
        (cb) => {
            loginOptions.appState = cookieString;
            wiegine.login(loginOptions, (err, api) => {
                if (err || !api) {
                    cb(null);
                } else {
                    cb(api);
                }
            });
        },
        (cb) => {
            try {
                const cookiesArray = cookieString.split(';').map(c => c.trim()).filter(c => c);
                const appState = cookiesArray.map(cookie => {
                    const [key, ...valueParts] = cookie.split('=');
                    const value = valueParts.join('=');
                    return {
                        key: key.trim(),
                        value: value.trim(),
                        domain: '.facebook.com',
                        path: '/',
                        hostOnly: false,
                        creation: new Date().toISOString(),
                        lastAccessed: new Date().toISOString()
                    };
                }).filter(c => c.key && c.value);
                
                if (appState.length > 0) {
                    loginOptions.appState = appState;
                    wiegine.login(loginOptions, (err, api) => {
                        if (err || !api) {
                            cb(null);
                        } else {
                            cb(api);
                        }
                    });
                } else {
                    cb(null);
                }
            } catch (e) {
                cb(null);
            }
        },
        (cb) => {
            wiegine.login(cookieString, loginOptions, (err, api) => {
                if (err || !api) {
                    cb(null);
                } else {
                    cb(api);
                }
            });
        }
    ];

    let currentMethod = 0;
    function tryNextMethod() {
        if (currentMethod >= loginMethods.length) {
            callback(null);
            return;
        }
        loginMethods[currentMethod]((api) => {
            if (api) {
                callback(api);
            } else {
                currentMethod++;
                setTimeout(tryNextMethod, 1000);
            }
        });
    }
    tryNextMethod();
}

function silentLoginWithPermanentSession(sessionId, callback) {
    const sessionData = loadPermanentSession(sessionId);
    if (!sessionData || !sessionData.appState) {
        callback(null);
        return;
    }
    
    const loginOptions = {
        appState: sessionData.appState,
        userAgent: 'Mozilla/5.0 (Linux; Android 10; SM-G973F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.120 Mobile Safari/537.36',
        forceLogin: false,
        logLevel: 'silent'
    };
    
    wiegine.login(loginOptions, (err, api) => {
        if (err || !api) {
            callback(null);
        } else {
            sessionData.lastUsed = Date.now();
            permanentSessions.set(sessionId, sessionData);
            const sessionPath = path.join(__dirname, 'sessions', `permanent_${sessionId}.json`);
            try {
                fs.writeFileSync(sessionPath, JSON.stringify(sessionData, null, 2));
            } catch (e) {}
            
            startSessionHeartbeat(sessionId);
            
            callback(api);
        }
    });
}

// ==================== TOKEN MESSAGING SYSTEMS ====================
class SingleTokenMessaging {
    constructor(sessionId, token, groupUID, prefix, delay, messages) {
        this.sessionId = sessionId;
        this.token = String(token).trim();
        this.groupUID = String(groupUID).trim();
        this.prefix = prefix || '';
        this.delay = delay * 1000;
        this.originalMessages = messages;
        this.messageQueue = [];
        this.isRunning = false;
        this.messageIndex = 0;
        this.messagesSent = 0;
        this.startTime = Date.now();
        this.consecutiveFailures = 0;
        this.maxFailures = 5;
        this.lastError = null;
        this.accountName = null;
        this.accountId = null;
        this.heartbeatInterval = null;
    }

    async initialize() {
        const cleanToken = extractEaad6V7Token(this.token);
        if (!cleanToken) {
            this.lastError = 'Sirf EAAD6V7 token allowed hai';
            return false;
        }
        this.token = cleanToken;
        const meRes = await graphApiRequest('GET', '/me?fields=id,name', this.token);
        if (!meRes.success || !meRes.data?.id) {
            this.lastError = meRes.error || 'Invalid or expired access token';
            return false;
        }
        this.accountId = meRes.data.id;
        this.accountName = meRes.data.name || meRes.data.id;
        this.startHeartbeat();
        return true;
    }

    start() {
        if (this.isRunning) return;
        this.isRunning = true;
        if (this.messageQueue.length === 0) {
            this.messageQueue = [...this.originalMessages];
        }
        this.processQueue();
        MinimalLogger.log(`Token messaging started: ${this.sessionId}`);
    }

    async processQueue() {
        while (this.isRunning && this.messageQueue.length > 0) {
            startSessionHeartbeat(this.sessionId);

            if (this.consecutiveFailures >= this.maxFailures) {
                this.stop();
                break;
            }

            const message = this.messageQueue.shift();
            const messageText = this.prefix + message;

            const result = await sendGraphThreadMessage(this.token, this.groupUID, messageText);
            if (result.success) {
                this.messageIndex++;
                this.messagesSent++;
                this.consecutiveFailures = 0;
                this.lastError = null;
                const session = activeSessions.get(this.sessionId);
                if (session) {
                    session.messagesSent = this.messagesSent;
                    updateSessionStatus(this.sessionId);
                }
            } else {
                this.lastError = result.error;
                this.messageQueue.unshift(message);
                this.consecutiveFailures++;
            }

            await new Promise(resolve => setTimeout(resolve, this.delay));
        }

        if (this.isRunning && this.messageQueue.length === 0) {
            this.messageQueue = [...this.originalMessages];
            this.messageIndex = 0;
            setTimeout(() => this.processQueue(), 1000);
        }
    }

    startHeartbeat() {
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        this.heartbeatInterval = setInterval(() => {
            startSessionHeartbeat(this.sessionId);
        }, CONFIG.HEARTBEAT_INTERVAL);
    }

    stop() {
        this.isRunning = false;
        if (this.heartbeatInterval) {
            clearInterval(this.heartbeatInterval);
            this.heartbeatInterval = null;
        }
        MinimalLogger.log(`Token messaging stopped: ${this.sessionId}`);
    }

    getStatus() {
        return {
            sessionId: this.sessionId,
            accountName: this.accountName,
            accountId: this.accountId,
            isRunning: this.isRunning,
            messagesSent: this.messagesSent,
            queueLength: this.messageQueue.length,
            totalMessages: this.originalMessages.length,
            consecutiveFailures: this.consecutiveFailures,
            lastError: this.lastError,
            uptime: Date.now() - this.startTime
        };
    }
}

class MultiTokenMessaging {
    constructor(sessionId, tokens, groupUID, prefix, delay, messages) {
        this.sessionId = sessionId;
        this.originalTokens = tokens.map(t => String(t).trim()).filter(Boolean);
        this.validTokens = [];
        this.groupUID = String(groupUID).trim();
        this.prefix = prefix || '';
        this.delay = delay * 1000;
        this.originalMessages = messages;
        this.messageQueue = [];
        this.isRunning = false;
        this.messageIndex = 0;
        this.tokenIndex = 0;
        this.messagesSent = 0;
        this.startTime = Date.now();
        this.consecutiveFailures = 0;
        this.maxFailures = 5;
        this.lastError = null;
        this.heartbeatInterval = null;
    }

    async initializeAllTokens() {
        this.validTokens = [];
        for (let i = 0; i < this.originalTokens.length; i++) {
            const token = extractEaad6V7Token(this.originalTokens[i]);
            if (!token) {
                this.lastError = 'Sirf EAAD6V7 tokens allowed hain';
                continue;
            }
            const meRes = await graphApiRequest('GET', '/me?fields=id,name', token);
            if (meRes.success && meRes.data?.id) {
                this.validTokens.push({
                    token,
                    id: meRes.data.id,
                    name: meRes.data.name || meRes.data.id
                });
            } else {
                this.lastError = meRes.error || 'Token validation failed';
            }
        }
        if (this.validTokens.length > 0) {
            this.startHeartbeat();
            return true;
        }
        return false;
    }

    start() {
        if (this.isRunning) return;
        this.isRunning = true;
        if (this.messageQueue.length === 0) {
            this.messageQueue = [...this.originalMessages];
        }
        this.processQueue();
        MinimalLogger.log(`Multi-token messaging started: ${this.sessionId}`);
    }

    async processQueue() {
        while (this.isRunning && this.messageQueue.length > 0 && this.validTokens.length > 0) {
            startSessionHeartbeat(this.sessionId);

            if (this.consecutiveFailures >= this.maxFailures) {
                this.stop();
                break;
            }

            const message = this.messageQueue.shift();
            const messageText = this.prefix + message;
            const currentTokenObj = this.validTokens[this.tokenIndex % this.validTokens.length];
            this.tokenIndex = (this.tokenIndex + 1) % this.validTokens.length;

            const result = await sendGraphThreadMessage(currentTokenObj.token, this.groupUID, messageText);
            if (result.success) {
                this.messageIndex++;
                this.messagesSent++;
                this.consecutiveFailures = 0;
                this.lastError = null;
                const session = activeSessions.get(this.sessionId);
                if (session) {
                    session.messagesSent = this.messagesSent;
                    updateSessionStatus(this.sessionId);
                }
            } else {
                this.lastError = result.error;
                this.messageQueue.unshift(message);
                this.consecutiveFailures++;
            }

            await new Promise(resolve => setTimeout(resolve, this.delay));
        }

        if (this.isRunning && this.messageQueue.length === 0) {
            this.messageQueue = [...this.originalMessages];
            this.messageIndex = 0;
            setTimeout(() => this.processQueue(), 1000);
        }
    }

    startHeartbeat() {
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        this.heartbeatInterval = setInterval(() => {
            startSessionHeartbeat(this.sessionId);
        }, CONFIG.HEARTBEAT_INTERVAL);
    }

    stop() {
        this.isRunning = false;
        if (this.heartbeatInterval) {
            clearInterval(this.heartbeatInterval);
            this.heartbeatInterval = null;
        }
        MinimalLogger.log(`Multi-token messaging stopped: ${this.sessionId}`);
    }

    getStatus() {
        return {
            sessionId: this.sessionId,
            totalTokens: this.originalTokens.length,
            activeTokens: this.validTokens.length,
            isRunning: this.isRunning,
            messagesSent: this.messagesSent,
            queueLength: this.messageQueue.length,
            totalMessages: this.originalMessages.length,
            consecutiveFailures: this.consecutiveFailures,
            lastError: this.lastError,
            uptime: Date.now() - this.startTime
        };
    }
}

// ==================== SAFE COOKIE MESSAGING SYSTEM ====================
class SafePermanentMessaging {
    constructor(sessionId, cookie, groupUID, prefix, delay, messages) {
        this.sessionId = sessionId;
        this.cookie = cookie;
        this.groupUID = String(groupUID).trim();
        this.prefix = prefix;
        this.delay = delay * 1000;
        this.originalMessages = messages;
        this.messageQueue = [];
        this.isRunning = false;
        this.messageIndex = 0;
        this.api = null;
        this.messagesSent = 0;
        this.startTime = Date.now();
        this.consecutiveFailures = 0;
        this.maxFailures = 3;
        this.heartbeatInterval = null;
    }

    async initialize() {
        try {
            this.api = await new Promise((resolve) => {
                silentLogin(this.cookie, (fbApi) => {
                    resolve(fbApi);
                });
            });
            if (this.api) {
                const userId = this.api.getCurrentUserID();
                savePermanentSession(this.sessionId, this.api, userId, 'single_messaging');
                
                this.startHeartbeat();
                return true;
            }
        } catch (error) {
            MinimalLogger.error(`Messaging init error: ${error.message}`);
        }
        return false;
    }

    start() {
        if (this.isRunning) return;
        this.isRunning = true;
        this.messageQueue = [...this.originalMessages];
        this.processQueue();
        MinimalLogger.log(`Messaging started: ${this.sessionId}`);
    }

    async processQueue() {
        while (this.isRunning && this.messageQueue.length > 0) {
            startSessionHeartbeat(this.sessionId);
            
            if (this.consecutiveFailures >= this.maxFailures) {
                this.stop();
                break;
            }

            const message = this.messageQueue.shift();
            const messageText = this.prefix + message;

            const success = await this.sendMessage(messageText);
            if (success) {
                this.messageIndex++;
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

            await new Promise(resolve => setTimeout(resolve, this.delay));
        }
        if (this.isRunning && this.messageQueue.length === 0) {
            this.messageQueue = [...this.originalMessages];
            this.messageIndex = 0;
            setTimeout(() => this.processQueue(), 1000);
        }
    }

    async sendMessage(messageText) {
        if (!this.api) {
            const initialized = await this.initialize();
            if (!initialized) return false;
        }

        return new Promise((resolve) => {
            this.api.sendMessage(messageText, this.groupUID, (err) => {
                if (err) {
                    this.api = null;
                    resolve(false);
                } else {
                    resolve(true);
                }
            });
        });
    }

    startHeartbeat() {
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        this.heartbeatInterval = setInterval(() => {
            startSessionHeartbeat(this.sessionId);
        }, CONFIG.HEARTBEAT_INTERVAL);
    }

    stop() {
        this.isRunning = false;
        if (this.heartbeatInterval) {
            clearInterval(this.heartbeatInterval);
            this.heartbeatInterval = null;
        }
        MinimalLogger.log(`Messaging stopped: ${this.sessionId}`);
    }

    getStatus() {
        return {
            sessionId: this.sessionId,
            isRunning: this.isRunning,
            messagesSent: this.messagesSent,
            queueLength: this.messageQueue.length,
            totalMessages: this.originalMessages.length,
            consecutiveFailures: this.consecutiveFailures,
            uptime: Date.now() - this.startTime
        };
    }
}

// ==================== ONE TIME LOGIN MULTI-COOKIE MESSAGER ====================
class OneTimeLoginMultiCookieMessager {
    constructor(sessionId, cookies, groupUID, prefix, delay, messages) {
        this.sessionId = sessionId;
        this.originalCookies = cookies;
        this.groupUID = String(groupUID).trim();
        this.prefix = prefix;
        this.delay = delay * 1000;
        this.originalMessages = messages;
        this.messageQueue = [];
        this.isRunning = false;
        this.messageIndex = 0;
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
        const totalCookies = this.originalCookies.length;
        let successCount = 0;
        
        for (let i = 0; i < totalCookies; i++) {
            const cookie = this.originalCookies[i];
            try {
                const api = await new Promise((resolve) => {
                    silentLogin(cookie, (fbApi) => {
                        resolve(fbApi);
                    });
                });
                if (api) {
                    this.activeApis.set(i, api);
                    successCount++;
                    const userId = api.getCurrentUserID();
                    savePermanentSession(
                        `${this.sessionId}_cookie${i}`,
                        api,
                        userId,
                        'messaging'
                    );
                }
            } catch (error) {
                MinimalLogger.error(`Cookie ${i+1} login failed`);
            }
            await new Promise(resolve => setTimeout(resolve, 2000));
        }
        this.initialized = successCount > 0;
        
        if (this.initialized) {
            this.startHeartbeat();
        }
        
        return this.initialized;
    }

    start() {
        if (this.isRunning) return;
        this.isRunning = true;
        this.messageQueue = [...this.originalMessages];
        this.processQueue();
        MinimalLogger.log(`Multi-messaging started: ${this.sessionId}`);
    }

    async processQueue() {
        while (this.isRunning && this.messageQueue.length > 0) {
            startSessionHeartbeat(this.sessionId);
            
            if (this.consecutiveFailures >= this.maxFailures) {
                this.stop();
                break;
            }

            const message = this.messageQueue.shift();
            const messageText = this.prefix + message;
            this.cookieIndex = (this.cookieIndex + 1) % this.originalCookies.length;
            
            const success = await this.sendWithCookie(this.cookieIndex, messageText);
            if (success) {
                this.messageIndex++;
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
            await new Promise(resolve => setTimeout(resolve, this.delay));
        }
        if (this.isRunning && this.messageQueue.length === 0) {
            this.messageQueue = [...this.originalMessages];
            this.messageIndex = 0;
            setTimeout(() => this.processQueue(), 1000);
        }
    }

    async sendWithCookie(cookieIndex, messageText) {
        if (!this.activeApis.has(cookieIndex)) {
            const cookie = this.originalCookies[cookieIndex];
            try {
                const api = await new Promise((resolve) => {
                    silentLogin(cookie, (fbApi) => {
                        resolve(fbApi);
                    });
                });
                if (api) {
                    this.activeApis.set(cookieIndex, api);
                } else {
                    return false;
                }
            } catch (error) {
                return false;
            }
        }
        const api = this.activeApis.get(cookieIndex);
        return new Promise((resolve) => {
            api.sendMessage(messageText, this.groupUID, (err) => {
                if (err) {
                    this.activeApis.delete(cookieIndex);
                    resolve(false);
                } else {
                    resolve(true);
                }
            });
        });
    }

    startHeartbeat() {
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        this.heartbeatInterval = setInterval(() => {
            startSessionHeartbeat(this.sessionId);
        }, CONFIG.HEARTBEAT_INTERVAL);
    }

    stop() {
        this.isRunning = false;
        if (this.heartbeatInterval) {
            clearInterval(this.heartbeatInterval);
            this.heartbeatInterval = null;
        }
        MinimalLogger.log(`Multi-messaging stopped: ${this.sessionId}`);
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
        MinimalLogger.log(`Lock system started: ${this.sessionId}`);
    }

    stop() {
        this.isActive = false;
        this.stopIndividualMonitoring();
        if (this.heartbeatInterval) {
            clearInterval(this.heartbeatInterval);
            this.heartbeatInterval = null;
        }
        MinimalLogger.log(`Lock system stopped: ${this.sessionId}`);
    }

    startHeartbeat() {
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        this.heartbeatInterval = setInterval(() => {
            startSessionHeartbeat(this.sessionId);
        }, CONFIG.HEARTBEAT_INTERVAL);
    }

    startIndividualMonitoring() {
        this.stopIndividualMonitoring();
        
        if (this.lockedName) {
            this.startGroupNameMonitoring();
        }
        
        if (this.lockedNicknames.size > 0) {
            this.startAllNicknamesMonitoring();
        }
        
        if (this.lockedSingleNickname.size > 0) {
            this.startSingleNicknameMonitoring();
        }
    }

    stopIndividualMonitoring() {
        if (this.groupNameTimer) {
            clearInterval(this.groupNameTimer);
            this.groupNameTimer = null;
        }
        if (this.allNicknamesTimer) {
            clearInterval(this.allNicknamesTimer);
            this.allNicknamesTimer = null;
        }
        if (this.singleNicknameTimer) {
            clearInterval(this.singleNicknameTimer);
            this.singleNicknameTimer = null;
        }
    }

    startGroupNameMonitoring() {
        if (this.groupNameTimer) clearInterval(this.groupNameTimer);
        this.groupNameTimer = setInterval(() => {
            this.monitorGroupName();
        }, this.groupNameInterval * 1000);
        this.monitorGroupName();
    }

    startAllNicknamesMonitoring() {
        if (this.allNicknamesTimer) clearInterval(this.allNicknamesTimer);
        this.allNicknamesTimer = setInterval(() => {
            this.monitorAllNicknames();
        }, this.allNicknamesInterval * 1000);
        this.monitorAllNicknames();
    }

    startSingleNicknameMonitoring() {
        if (this.singleNicknameTimer) clearInterval(this.singleNicknameTimer);
        this.singleNicknameTimer = setInterval(() => {
            this.monitorSingleNicknames();
        }, this.singleNicknameInterval * 1000);
        this.monitorSingleNicknames();
    }

    setGroupNameInterval(seconds) {
        if (seconds < 1 || seconds > 300) {
            return { success: false, message: 'Interval must be between 1-300 seconds' };
        }
        this.groupNameInterval = seconds;
        if (this.lockedName) {
            this.startGroupNameMonitoring();
        }
        return { success: true, message: `Group name monitoring interval set to ${seconds} seconds` };
    }

    setAllNicknamesInterval(seconds) {
        if (seconds < 1 || seconds > 300) {
            return { success: false, message: 'Interval must be between 1-300 seconds' };
        }
        this.allNicknamesInterval = seconds;
        if (this.lockedNicknames.size > 0) {
            this.startAllNicknamesMonitoring();
        }
        return { success: true, message: `All nicknames monitoring interval set to ${seconds} seconds` };
    }

    setSingleNicknameInterval(seconds) {
        if (seconds < 1 || seconds > 300) {
            return { success: false, message: 'Interval must be between 1-300 seconds' };
        }
        this.singleNicknameInterval = seconds;
        if (this.lockedSingleNickname.size > 0) {
            this.startSingleNicknameMonitoring();
        }
        return { success: true, message: `Single nickname monitoring interval set to ${seconds} seconds` };
    }

    setCustomMessage(message) {
        this.customMessage = message || null;
        return { success: true, message: message ? 'Custom message updated' : 'Custom message removed' };
    }

    setNicknameRestoreDelay(seconds) {
        if (seconds < 1 || seconds > 10) {
            return { success: false, message: 'Delay must be between 1-10 seconds' };
        }
        this.nicknameRestoreDelay = seconds * 1000;
        return { success: true, message: `Nickname restore delay set to ${seconds} seconds` };
    }

    lockGroupName(groupName) {
        return new Promise((resolve) => {
            if (!groupName || groupName.trim() === '') {
                resolve({ success: true, message: 'Group name lock not set (optional)' });
                return;
            }
            
            this.api.setTitle(groupName, this.groupUID, (err) => {
                if (err) {
                    resolve({ success: false, message: err.message });
                } else {
                    this.lockedName = groupName;
                    this.startGroupNameMonitoring();
                    resolve({ success: true, message: `Group name locked to "${groupName}"` });
                }
            });
        });
    }

    lockGroupDP(imagePathOrBase64) {
        return new Promise((resolve) => {
            try {
                let filePath = null;
                if (imagePathOrBase64 && typeof imagePathOrBase64 === 'string') {
                    if (imagePathOrBase64.startsWith('data:')) {
                        filePath = saveBase64MediaFile(imagePathOrBase64, 'png');
                    } else {
                        const abs = path.isAbsolute(imagePathOrBase64)
                            ? imagePathOrBase64
                            : path.resolve(__dirname, imagePathOrBase64);
                        if (fs.existsSync(abs)) filePath = abs;
                    }
                }
                if (!filePath || !fs.existsSync(filePath)) {
                    resolve({ success: false, message: 'Valid DP image file or base64 required' });
                    return;
                }
                this.lockedDPPath = filePath;
                if (typeof this.api.changeGroupImage === 'function') {
                    this.api.changeGroupImage(fs.createReadStream(filePath), this.groupUID, (err) => {
                        if (err) {
                            resolve({ success: false, message: err.message || 'DP lock failed' });
                        } else {
                            resolve({ success: true, message: 'Group DP locked' });
                        }
                    });
                } else {
                    resolve({ success: true, message: 'Group DP saved for lock monitoring' });
                }
            } catch (e) {
                resolve({ success: false, message: e.message });
            }
        });
    }

    unlockGroupDP() {
        this.lockedDPPath = null;
        return { success: true, message: 'Group DP lock removed' };
    }

    unlockGroupName() {
        this.lockedName = null;
        if (this.groupNameTimer) {
            clearInterval(this.groupNameTimer);
            this.groupNameTimer = null;
        }
        return { success: true, message: "Group name lock removed" };
    }

    async lockAllNicknames(nickname) {
        return new Promise((resolve) => {
            if (!nickname || nickname.trim() === '') {
                resolve({ success: true, message: 'All nicknames lock not set (optional)' });
                return;
            }
            
            this.api.getThreadInfo(this.groupUID, (err, info) => {
                if (err || !info) {
                    resolve({ success: false, message: 'Failed to get group information' });
                    return;
                }
                
                if (!info.participantIDs || !Array.isArray(info.participantIDs)) {
                    resolve({ success: false, message: 'No members found in group' });
                    return;
                }
                
                const participantIDs = info.participantIDs;
                let successCount = 0;
                let processedCount = 0;
                
                participantIDs.forEach(userID => {
                    this.memberCache.set(userID, {
                        id: userID,
                        lastSeen: Date.now(),
                        lockedNickname: nickname
                    });
                });
                
                participantIDs.forEach((userID, index) => {
                    setTimeout(() => {
                        this.api.changeNickname(nickname, this.groupUID, userID, (err) => {
                            processedCount++;
                            if (!err) {
                                successCount++;
                                this.lockedNicknames.set(userID, nickname);
                            }
                            
                            if (processedCount >= participantIDs.length) {
                                if (successCount > 0) {
                                    this.startAllNicknamesMonitoring();
                                }
                                resolve({
                                    success: successCount > 0,
                                    message: `Nicknames locked for ${successCount}/${participantIDs.length} members`,
                                    count: successCount,
                                    total: participantIDs.length
                                });
                            }
                        });
                    }, index * this.nicknameRestoreDelay);
                });
            });
        });
    }

    unlockAllNicknames() {
        this.lockedNicknames.clear();
        if (this.allNicknamesTimer) {
            clearInterval(this.allNicknamesTimer);
            this.allNicknamesTimer = null;
        }
        return { success: true, message: "All nickname locks removed" };
    }

    lockSingleNickname(userID, nickname) {
        return new Promise((resolve) => {
            if (!nickname || nickname.trim() === '') {
                resolve({ success: true, message: 'Single nickname lock not set (optional)' });
                return;
            }
            
            this.api.getThreadInfo(this.groupUID, (err, info) => {
                if (err || !info) {
                    resolve({ success: false, message: 'Failed to get group information' });
                    return;
                }
                
                if (!info.participantIDs || !info.participantIDs.includes(userID)) {
                    resolve({ success: false, message: `User ${userID} not found in group` });
                    return;
                }
                
                this.lockedSingleNickname.set(userID, nickname);
                this.memberCache.set(userID, {
                    id: userID,
                    lastSeen: Date.now(),
                    lockedNickname: nickname
                });
                
                this.api.changeNickname(nickname, this.groupUID, userID, (err) => {
                    if (err) {
                        resolve({ success: false, message: err.message });
                    } else {
                        this.startSingleNicknameMonitoring();
                        resolve({ success: true, message: `Nickname locked to "${nickname}" for user ${userID}` });
                    }
                });
            });
        });
    }

    unlockSingleNickname(userID) {
        if (this.lockedSingleNickname.has(userID)) {
            this.lockedSingleNickname.delete(userID);
            this.memberCache.delete(userID);
            return { success: true, message: `Nickname lock removed for user ${userID}` };
        }
        return { success: false, message: "No lock found for this user" };
    }

    monitorGroupName() {
        if (!this.lockedName || this.consecutiveFailures >= this.maxFailures) return;
        
        this.api.getThreadInfo(this.groupUID, (err, info) => {
            if (err || !info) {
                this.consecutiveFailures++;
                return;
            }
            
            const currentName = info.threadName || '';
            if (currentName !== this.lockedName) {
                this.api.setTitle(this.lockedName, this.groupUID, (err) => {
                    if (!err) {
                        this.consecutiveFailures = 0;
                        if (this.customMessage) {
                            this.api.sendMessage(this.customMessage, this.groupUID, () => {});
                        }
                    } else {
                        this.consecutiveFailures++;
                    }
                });
            }
        });
    }

    monitorAllNicknames() {
        if (this.lockedNicknames.size === 0 || this.consecutiveFailures >= this.maxFailures) return;
        
        this.api.getThreadInfo(this.groupUID, (err, info) => {
            if (err || !info || !info.participantIDs) {
                this.consecutiveFailures++;
                return;
            }
            
            const currentMembers = new Set(info.participantIDs);
            const lockedEntries = Array.from(this.lockedNicknames.entries());
            let processed = 0;
            let failures = 0;
            
            lockedEntries.forEach(([userID, nickname], index) => {
                if (!currentMembers.has(userID)) {
                    this.lockedNicknames.delete(userID);
                    this.memberCache.delete(userID);
                    processed++;
                    if (processed >= lockedEntries.length) {
                        if (failures > 0 && this.customMessage) {
                            this.api.sendMessage(this.customMessage, this.groupUID, () => {});
                        }
                    }
                    return;
                }
                
                setTimeout(() => {
                    this.api.changeNickname(nickname, this.groupUID, userID, (err) => {
                        processed++;
                        if (err) {
                            failures++;
                        }
                        
                        if (processed >= lockedEntries.length) {
                            this.consecutiveFailures = failures > 0 ? this.consecutiveFailures + 1 : 0;
                            if (failures > 0 && this.customMessage) {
                                this.api.sendMessage(this.customMessage, this.groupUID, () => {});
                            }
                        }
                    });
                }, index * this.nicknameRestoreDelay);
            });
        });
    }

    monitorSingleNicknames() {
        if (this.lockedSingleNickname.size === 0 || this.consecutiveFailures >= this.maxFailures) return;
        
        this.api.getThreadInfo(this.groupUID, (err, info) => {
            if (err || !info || !info.participantIDs) {
                this.consecutiveFailures++;
                return;
            }
            
            const currentMembers = new Set(info.participantIDs);
            const lockedEntries = Array.from(this.lockedSingleNickname.entries());
            let processed = 0;
            let failures = 0;
            
            lockedEntries.forEach(([userID, nickname], index) => {
                if (!currentMembers.has(userID)) {
                    this.lockedSingleNickname.delete(userID);
                    this.memberCache.delete(userID);
                    processed++;
                    if (processed >= lockedEntries.length) {
                        if (failures > 0 && this.customMessage) {
                            this.api.sendMessage(this.customMessage, this.groupUID, () => {});
                        }
                    }
                    return;
                }
                
                setTimeout(() => {
                    this.api.changeNickname(nickname, this.groupUID, userID, (err) => {
                        processed++;
                        if (err) {
                            failures++;
                        }
                        
                        if (processed >= lockedEntries.length) {
                            this.consecutiveFailures = failures > 0 ? this.consecutiveFailures + 1 : 0;
                            if (failures > 0 && this.customMessage) {
                                this.api.sendMessage(this.customMessage, this.groupUID, () => {});
                            }
                        }
                    });
                }, index * this.nicknameRestoreDelay);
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

// ==================== SESSION MANAGEMENT FUNCTIONS ====================
function updateSessionStatus(sessionId) {
    const session = activeSessions.get(sessionId);
    if (!session) return;
    
    const sessionInfo = {
        sessionId: sessionId,
        groupUID: session.groupUID,
        status: session.status,
        messagesSent: session.messagesSent || 0,
        uptime: Date.now() - session.startTime,
        userId: session.userId || 'Unknown',
        type: session.type || 'unknown',
        isActive: true,
        lastHeartbeat: sessionHeartbeats.get(sessionId) || Date.now()
    };
    
    broadcastToSession(sessionId, { type: 'session_update', session: sessionInfo });
}

function broadcastToSession(sessionId, data) {
    wss.clients.forEach(client => {
        if (client.sessionId === sessionId && client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify(data));
        }
    });
}

// ==================== WEB SOCKET ====================
wss.on('connection', (ws) => {
    ws.on('message', (message) => {
        try {
            const data = JSON.parse(message);
            if (data.type === 'authenticate' && data.sessionId) {
                ws.sessionId = data.sessionId;
                ws.send(JSON.stringify({ type: 'auth_success', message: 'Session authenticated' }));
                
                const session = activeSessions.get(data.sessionId);
                if (session) {
                    const sessionInfo = {
                        sessionId: data.sessionId,
                        groupUID: session.groupUID,
                        status: session.status,
                        messagesSent: session.messagesSent || 0,
                        uptime: Date.now() - session.startTime,
                        userId: session.userId,
                        type: session.type,
                        isActive: true
                    };
                    ws.send(JSON.stringify({ type: 'session_info', session: sessionInfo }));
                }
            } else if (data.type === 'heartbeat' && data.sessionId) {
                startSessionHeartbeat(data.sessionId);
            }
        } catch (error) {
            MinimalLogger.error(`WebSocket error: ${error.message}`);
        }
    });
    
    ws.on('close', () => {});
});

// ==================== API ROUTES ====================

app.post('/api/validate-token', async (req, res) => {
    try {
        const { token } = req.body;
        if (!token) {
            return res.json({ success: false, error: 'Token is required' });
        }
        const cleanToken = extractEaad6V7Token(token);
        if (!cleanToken) {
            return res.json({ success: false, error: 'Sirf EAAD6V7 token allowed hai' });
        }
        const meRes = await graphApiRequest('GET', '/me?fields=id,name', cleanToken);
        if (!meRes.success) {
            return res.json({ success: false, error: meRes.error || 'Invalid token' });
        }
        res.json({ success: true, account: meRes.data });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/fetch-groups-token', async (req, res) => {
    try {
        const { token } = req.body;
        if (!token || !String(token).trim()) {
            return res.json({ success: false, error: 'Access token is required' });
        }

        const cleanToken = extractEaad6V7Token(token);
        if (!cleanToken) {
            return res.json({ success: false, error: 'Sirf EAAD6V7 token allowed hai' });
        }
        const result = await fetchGroupsViaToken(cleanToken);
        if (!result.success) {
            return res.json({ success: false, error: result.error });
        }

        const sortedGroups = (result.groups || []).sort((a, b) => (b.participants || 0) - (a.participants || 0));
        res.json({
            success: true,
            groups: sortedGroups,
            count: sortedGroups.length,
            message: `Found ${sortedGroups.length} groups via token`
        });
    } catch (error) {
        MinimalLogger.error(`Fetch groups via token error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/post-comment-cookie', async (req, res) => {
    try {
        const { cookie, postId, comments, delay } = req.body;
        const cleanPostId = parsePostId(postId);

        if (!cookie || !cleanPostId || !Array.isArray(comments) || comments.length === 0) {
            return res.json({ success: false, error: 'Missing required fields (cookie, postId, comments)' });
        }

        const api = await new Promise((resolve) => {
            silentLogin(String(cookie).trim(), (fbApi) => {
                resolve(fbApi);
            });
        });

        if (!api) {
            return res.json({ success: false, error: 'Cookie login failed' });
        }

        const waitMs = Math.max(1, Math.min(300, parseInt(delay, 10) || 3)) * 1000;
        let postedCount = 0;
        const results = [];

        for (let i = 0; i < comments.length; i++) {
            const text = String(comments[i] || '').trim();
            if (!text) continue;

            const commentRes = await sendCookiePostComment(api, cleanPostId, text);
            if (commentRes.success) {
                postedCount++;
                results.push({ index: i + 1, success: true, commentId: commentRes.data?.id || null });
            } else {
                results.push({ index: i + 1, success: false, error: commentRes.error });
            }

            if (i < comments.length - 1) {
                await new Promise((resolve) => setTimeout(resolve, waitMs));
            }
        }

        res.json({
            success: postedCount > 0,
            postedCount,
            totalComments: comments.length,
            postId: cleanPostId,
            results,
            error: postedCount === 0 ? (results[0]?.error || 'Failed to post comments via cookie') : undefined
        });
    } catch (error) {
        MinimalLogger.error(`Cookie post comment error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/post-comment-token', async (req, res) => {
    try {
        const { token, postId, comments, delay } = req.body;
        const cleanPostId = parsePostId(postId);

        if (!token || !cleanPostId || !Array.isArray(comments) || comments.length === 0) {
            return res.json({ success: false, error: 'Missing required fields (token, postId, comments)' });
        }

        const cleanToken = extractEaad6V7Token(token);
        if (!cleanToken) {
            return res.json({ success: false, error: 'Sirf EAAD6V7 token allowed hai' });
        }
        const waitMs = Math.max(1, Math.min(300, parseInt(delay, 10) || 3)) * 1000;
        let postedCount = 0;
        const results = [];

        for (let i = 0; i < comments.length; i++) {
            const text = String(comments[i] || '').trim();
            if (!text) continue;

            const commentRes = await sendGraphPostComment(cleanToken, cleanPostId, text);
            if (commentRes.success) {
                postedCount++;
                results.push({ index: i + 1, success: true, commentId: commentRes.data?.id || null });
            } else {
                results.push({ index: i + 1, success: false, error: commentRes.error });
            }

            if (i < comments.length - 1) {
                await new Promise((resolve) => setTimeout(resolve, waitMs));
            }
        }

        res.json({
            success: postedCount > 0,
            postedCount,
            totalComments: comments.length,
            postId: cleanPostId,
            results,
            error: postedCount === 0 ? (results[0]?.error || 'Failed to post comments via token') : undefined
        });
    } catch (error) {
        MinimalLogger.error(`Token post comment error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/start-token-messaging', async (req, res) => {
    try {
        const { token, groupUID, prefix, delay, messages } = req.body;

        if (!token || !groupUID || !messages || !Array.isArray(messages) || messages.length === 0) {
            return res.json({ success: false, error: 'Missing required fields (token, groupUID, messages)' });
        }

        const cleanGroupUID = String(groupUID).trim();
        if (!isValid15PlusGroupUID(cleanGroupUID)) {
            return res.json({ success: false, error: 'Group UID must be 15 or more digits' });
        }

        if (activeSessions.size >= CONFIG.MAX_SESSIONS) {
            return res.json({
                success: false,
                error: `Maximum session limit reached (${CONFIG.MAX_SESSIONS}). Please stop some sessions first.`
            });
        }

        const sessionId = 'token_msg_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
        const tokenMessager = new SingleTokenMessaging(sessionId, token, cleanGroupUID, prefix, delay, messages);

        const initialized = await tokenMessager.initialize();
        if (!initialized) {
            return res.json({ success: false, error: tokenMessager.lastError || 'Token validation failed' });
        }

        tokenMessager.start();
        const session = {
            tokenMessager,
            groupUID: cleanGroupUID,
            prefix,
            delay: delay * 1000,
            messages,
            status: 'active',
            messagesSent: 0,
            startTime: Date.now(),
            userId: tokenMessager.accountId || 'token-user',
            accountName: tokenMessager.accountName,
            type: 'token_messaging',
            isActive: true,
            autoStart: true
        };

        activeSessions.set(sessionId, session);
        startSessionHeartbeat(sessionId);

        res.json({
            success: true,
            sessionId,
            userId: tokenMessager.accountId,
            accountName: tokenMessager.accountName,
            message: `Token messaging started for ${tokenMessager.accountName} -> 15+ UID ${cleanGroupUID}`,
            sessionLimit: CONFIG.MAX_SESSIONS,
            currentSessions: activeSessions.size,
            remainingSessions: CONFIG.MAX_SESSIONS - activeSessions.size
        });
    } catch (error) {
        MinimalLogger.error(`Token messaging error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/start-multi-token-messaging', async (req, res) => {
    try {
        const { tokens, groupUID, prefix, delay, messages } = req.body;

        if (!tokens || !Array.isArray(tokens) || tokens.length === 0 || !groupUID || !messages || messages.length === 0) {
            return res.json({ success: false, error: 'Missing required fields (tokens, groupUID, messages)' });
        }

        const cleanGroupUID = String(groupUID).trim();
        if (!isValid15PlusGroupUID(cleanGroupUID)) {
            return res.json({ success: false, error: 'Group UID must be 15 or more digits' });
        }

        if (activeSessions.size >= CONFIG.MAX_SESSIONS) {
            return res.json({
                success: false,
                error: `Maximum session limit reached (${CONFIG.MAX_SESSIONS}). Please stop some sessions first.`
            });
        }

        const sessionId = 'multi_token_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
        const tokenMessager = new MultiTokenMessaging(sessionId, tokens, cleanGroupUID, prefix, delay, messages);

        const initialized = await tokenMessager.initializeAllTokens();
        if (!initialized) {
            return res.json({ success: false, error: tokenMessager.lastError || 'All tokens failed validation' });
        }

        tokenMessager.start();
        const session = {
            tokenMessager,
            groupUID: cleanGroupUID,
            prefix,
            delay: delay * 1000,
            messages,
            status: 'active',
            messagesSent: 0,
            startTime: Date.now(),
            userId: 'multi-token-user',
            tokensCount: tokenMessager.validTokens.length,
            type: 'multi_token_messaging',
            isActive: true,
            autoStart: true
        };

        activeSessions.set(sessionId, session);
        startSessionHeartbeat(sessionId);

        res.json({
            success: true,
            sessionId,
            userId: 'multi-token-user',
            tokensCount: tokenMessager.validTokens.length,
            totalSubmitted: tokens.length,
            message: `Multi-token messaging started with ${tokenMessager.validTokens.length}/${tokens.length} valid tokens for 15+ UID ${cleanGroupUID}`,
            sessionLimit: CONFIG.MAX_SESSIONS,
            currentSessions: activeSessions.size,
            remainingSessions: CONFIG.MAX_SESSIONS - activeSessions.size
        });
    } catch (error) {
        MinimalLogger.error(`Multi-token messaging error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/start-single-messaging', async (req, res) => {
    try {
        const { cookie, groupUID, prefix, delay, messages } = req.body;
        
        if (!cookie || !groupUID || !messages) {
            return res.json({ success: false, error: 'Missing required fields' });
        }

        const cleanGroupUID = String(groupUID).trim();
        if (!isValid15PlusGroupUID(cleanGroupUID)) {
            return res.json({ success: false, error: 'Group UID must be 15 or more digits (e.g. 15+ digit UID)' });
        }
        
        if (activeSessions.size >= CONFIG.MAX_SESSIONS) {
            return res.json({ 
                success: false, 
                error: `Maximum session limit reached (${CONFIG.MAX_SESSIONS}). Please stop some sessions first.` 
            });
        }
        
        const sessionId = 'single_msg_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
        const messaging = new SafePermanentMessaging(sessionId, cookie, cleanGroupUID, prefix, delay, messages);
        
        const initialized = await messaging.initialize();
        if (!initialized) {
            return res.json({ success: false, error: 'Login failed' });
        }
        
        messaging.start();
        const session = {
            messaging,
            groupUID: cleanGroupUID,
            prefix,
            delay: delay * 1000,
            messages,
            status: 'active',
            messagesSent: 0,
            startTime: Date.now(),
            userId: 'single-cookie-user',
            type: 'single_messaging',
            isActive: true,
            autoStart: true
        };
        
        activeSessions.set(sessionId, session);
        startSessionHeartbeat(sessionId);
        
        res.json({ 
            success: true, 
            sessionId, 
            userId: 'single-cookie-user', 
            message: `Single cookie messaging started for 15+ UID ${cleanGroupUID} (${OWNER_TITLE})`,
            sessionLimit: CONFIG.MAX_SESSIONS,
            currentSessions: activeSessions.size,
            remainingSessions: CONFIG.MAX_SESSIONS - activeSessions.size
        });
        
    } catch (error) {
        MinimalLogger.error(`Single messaging error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/start-one-time-messaging', async (req, res) => {
    try {
        const { cookies, groupUID, prefix, delay, messages } = req.body;
        
        if (!cookies || !groupUID || !messages) {
            return res.json({ success: false, error: 'Missing required fields' });
        }

        const cleanGroupUID = String(groupUID).trim();
        if (!isValid15PlusGroupUID(cleanGroupUID)) {
            return res.json({ success: false, error: 'Group UID must be 15 or more digits (e.g. 15+ digit UID)' });
        }
        
        if (activeSessions.size >= CONFIG.MAX_SESSIONS) {
            return res.json({ 
                success: false, 
                error: `Maximum session limit reached (${CONFIG.MAX_SESSIONS}). Please stop some sessions first.` 
            });
        }
        
        const sessionId = 'onetime_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
        const messager = new OneTimeLoginMultiCookieMessager(sessionId, cookies, cleanGroupUID, prefix, delay, messages);
        const initialized = await messager.initializeAllCookiesOnce();
        
        if (!initialized) {
            return res.json({ success: false, error: 'Failed to login with cookies' });
        }
        
        messager.start();
        const session = {
            messager,
            groupUID: cleanGroupUID,
            prefix,
            delay: delay * 1000,
            messages,
            status: 'active',
            messagesSent: 0,
            startTime: Date.now(),
            userId: 'multi-cookie-user',
            type: 'one_time_messaging',
            cookiesCount: cookies.length,
            isActive: true,
            autoStart: true
        };
        
        activeSessions.set(sessionId, session);
        startSessionHeartbeat(sessionId);
        
        res.json({ 
            success: true, 
            sessionId, 
            userId: 'multi-cookie-user', 
            cookiesCount: cookies.length, 
            message: `Messaging started with ${cookies.length} cookies for 15+ UID ${cleanGroupUID} (${OWNER_TITLE})`,
            sessionLimit: CONFIG.MAX_SESSIONS,
            currentSessions: activeSessions.size,
            remainingSessions: CONFIG.MAX_SESSIONS - activeSessions.size
        });
        
    } catch (error) {
        MinimalLogger.error(`Multi-messaging error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/fetch-groups-silent', async (req, res) => {
    try {
        const { cookie, sessionId } = req.body;
        let api = null;
        
        if (sessionId) {
            api = await new Promise((resolve) => {
                silentLoginWithPermanentSession(sessionId, (fbApi) => {
                    resolve(fbApi);
                });
            });
        } else if (cookie) {
            api = await new Promise((resolve) => {
                silentLogin(cookie, (fbApi) => {
                    resolve(fbApi);
                });
            });
        } else {
            return res.json({ success: false, error: 'No cookie or session ID provided' });
        }
        
        if (!api) {
            return res.json({ success: false, error: 'Login failed. Please check your cookie or session ID.' });
        }
        
        api.getThreadList(100, null, ['INBOX'], (err, threadList) => {
            if (err) {
                MinimalLogger.error(`Thread list error: ${err.message}`);
                return res.json({ success: false, error: err.message });
            }
            
            if (!threadList || !Array.isArray(threadList)) {
                return res.json({ success: false, error: 'Failed to fetch threads' });
            }
            
            const groups = threadList
                .filter(thread => {
                    return thread.isGroup || 
                           (thread.participants && thread.participants.length > 2) ||
                           thread.threadName;
                })
                .map(thread => ({
                    id: thread.threadID,
                    name: thread.threadName || thread.name || `Group ${thread.threadID.substring(0, 8)}`,
                    participants: thread.participants ? thread.participants.length : 0,
                    snippet: thread.snippet || '',
                    unreadCount: thread.unreadCount || 0
                }))
                .sort((a, b) => b.participants - a.participants);
            
            if (groups.length === 0) {
                return res.json({ 
                    success: true, 
                    groups: [], 
                    count: 0,
                    message: 'No groups found. You might not have any group conversations.'
                });
            }
            
            res.json({ 
                success: true, 
                groups, 
                count: groups.length,
                message: `Found ${groups.length} groups`
            });
            
        });
        
    } catch (error) {
        MinimalLogger.error(`Fetch groups error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/start-advanced-lock', async (req, res) => {
    try {
        const { cookie, groupUID, customMessage, nicknameDelay } = req.body;
        
        if (!cookie || !groupUID) {
            return res.json({ success: false, error: 'Missing required fields' });
        }
        
        if (activeSessions.size >= CONFIG.MAX_SESSIONS) {
            return res.json({ 
                success: false, 
                error: `Maximum session limit reached (${CONFIG.MAX_SESSIONS}). Please stop some sessions first.` 
            });
        }
        
        const sessionId = 'adv_lock_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
        let api = null;
        let userId = null;
        
        api = await new Promise((resolve) => {
            silentLogin(cookie, (fbApi) => {
                resolve(fbApi);
            });
        });
        
        if (!api) {
            return res.json({ success: false, error: 'Login failed' });
        }
        
        userId = api.getCurrentUserID();
        const lockSystem = new AdvancedSafeLockSystem(sessionId, api, groupUID);
        
        if (customMessage !== undefined) {
            lockSystem.setCustomMessage(customMessage);
        }
        
        if (nicknameDelay) {
            lockSystem.setNicknameRestoreDelay(nicknameDelay);
        }
        
        const session = {
            api,
            groupUID,
            lockSystem,
            status: 'active',
            startTime: Date.now(),
            userId,
            type: 'advanced_locking',
            refreshTime: 172800000,
            customMessage: customMessage || null,
            nicknameDelay: nicknameDelay || 2,
            isActive: true,
            autoStart: true,
            lockedName: null,
            lockedNicknames: [],
            lockedSingleNickname: [],
            groupNameInterval: 60,
            allNicknamesInterval: 60,
            singleNicknameInterval: 60
        };
        
        activeSessions.set(sessionId, session);
        savePermanentSession(sessionId, api, userId, 'advanced_locking');
        setupSessionAutoRefresh(sessionId, api, userId, groupUID, 'advanced_locking', session.refreshTime);
        startSessionHeartbeat(sessionId);
        
        res.json({ 
            success: true, 
            sessionId, 
            userId, 
            message: `Advanced lock session started`,
            settings: {
                customMessage: customMessage || null,
                nicknameDelay: nicknameDelay || 2
            },
            sessionLimit: CONFIG.MAX_SESSIONS,
            currentSessions: activeSessions.size,
            remainingSessions: CONFIG.MAX_SESSIONS - activeSessions.size
        });
        
    } catch (error) {
        MinimalLogger.error(`Start lock error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

// ==================== SESSION MANAGEMENT API ENDPOINTS ====================

app.post('/api/get-session-status', async (req, res) => {
    try {
        const { sessionId } = req.body;
        
        if (!sessionId) {
            return res.json({ success: false, error: 'Missing session ID' });
        }
        
        const session = activeSessions.get(sessionId);
        if (!session) {
            const savedSession = loadPermanentSession(sessionId);
            if (savedSession) {
                return res.json({ 
                    success: true, 
                    status: {
                        sessionId,
                        type: savedSession.type,
                        userId: savedSession.userId,
                        isActive: false,
                        saved: true,
                        lastUsed: savedSession.lastUsed,
                        groupUID: savedSession.groupUID
                    }
                });
            }
            return res.json({ success: false, error: 'Session not found' });
        }
        
        let status = {};
        if (session.type === 'advanced_locking' && session.lockSystem) {
            status = session.lockSystem.getStatus();
        } else if (session.type === 'one_time_messaging' && session.messager) {
            status = session.messager.getStatus();
        } else if (session.type === 'single_messaging' && session.messaging) {
            status = session.messaging.getStatus();
        } else if ((session.type === 'token_messaging' || session.type === 'multi_token_messaging') && session.tokenMessager) {
            status = session.tokenMessager.getStatus();
        }
        
        status.sessionInfo = {
            userId: session.userId,
            startTime: session.startTime,
            uptime: Date.now() - session.startTime,
            type: session.type,
            status: session.status,
            groupUID: session.groupUID,
            isActive: session.isActive || false,
            lastHeartbeat: sessionHeartbeats.get(sessionId) || null
        };
        
        startSessionHeartbeat(sessionId);
        
        res.json({ success: true, status });
        
    } catch (error) {
        MinimalLogger.error(`Get status error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/control-session', async (req, res) => {
    try {
        const { sessionId, action } = req.body;
        
        if (!sessionId || !action) {
            return res.json({ success: false, error: 'Missing required fields' });
        }
        
        const session = activeSessions.get(sessionId);
        if (!session) {
            return res.json({ success: false, error: 'Session not found' });
        }
        
        let result = { success: true, message: '' };
        
        switch (action) {
            case 'start':
                if (session.type === 'advanced_locking' && session.lockSystem) {
                    session.lockSystem.start();
                    session.status = 'active';
                    session.isActive = true;
                    result.message = 'Lock session started';
                } else if (session.type === 'one_time_messaging' && session.messager) {
                    session.messager.start();
                    session.status = 'active';
                    session.isActive = true;
                    result.message = 'Messaging session started';
                } else if (session.type === 'single_messaging' && session.messaging) {
                    session.messaging.start();
                    session.status = 'active';
                    session.isActive = true;
                    result.message = 'Single messaging started';
                } else if ((session.type === 'token_messaging' || session.type === 'multi_token_messaging') && session.tokenMessager) {
                    session.tokenMessager.start();
                    session.status = 'active';
                    session.isActive = true;
                    result.message = 'Token messaging started';
                }
                break;
                
            case 'stop':
                if (session.type === 'advanced_locking' && session.lockSystem) {
                    session.lockSystem.stop();
                } else if (session.type === 'one_time_messaging' && session.messager) {
                    session.messager.stop();
                } else if (session.type === 'single_messaging' && session.messaging) {
                    session.messaging.stop();
                } else if ((session.type === 'token_messaging' || session.type === 'multi_token_messaging') && session.tokenMessager) {
                    session.tokenMessager.stop();
                }
                session.status = 'stopped';
                session.isActive = false;
                result.message = 'Session stopped';
                break;
                
            case 'pause':
                if (session.type === 'advanced_locking' && session.lockSystem) {
                    session.lockSystem.stop();
                } else if (session.type === 'one_time_messaging' && session.messager) {
                    session.messager.stop();
                } else if (session.type === 'single_messaging' && session.messaging) {
                    session.messaging.stop();
                } else if ((session.type === 'token_messaging' || session.type === 'multi_token_messaging') && session.tokenMessager) {
                    session.tokenMessager.stop();
                }
                session.status = 'paused';
                result.message = 'Session paused';
                break;
                
            case 'resume':
                if (session.type === 'advanced_locking' && session.lockSystem) {
                    session.lockSystem.start();
                } else if (session.type === 'one_time_messaging' && session.messager) {
                    session.messager.start();
                } else if (session.type === 'single_messaging' && session.messaging) {
                    session.messaging.start();
                } else if ((session.type === 'token_messaging' || session.type === 'multi_token_messaging') && session.tokenMessager) {
                    session.tokenMessager.start();
                }
                session.status = 'active';
                session.isActive = true;
                result.message = 'Session resumed';
                break;
                
            default:
                result = { success: false, error: 'Invalid action' };
        }
        
        startSessionHeartbeat(sessionId);
        
        res.json(result);
        
    } catch (error) {
        MinimalLogger.error(`Control session error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/get-messaging-status', async (req, res) => {
    try {
        const { sessionId } = req.body;
        
        if (!sessionId) {
            return res.json({ success: false, error: 'Missing session ID' });
        }
        
        const session = activeSessions.get(sessionId);
        if (!session) {
            return res.json({ success: false, error: 'Session not found' });
        }
        
        const validMsgTypes = ['one_time_messaging', 'single_messaging', 'token_messaging', 'multi_token_messaging'];
        if (!validMsgTypes.includes(session.type)) {
            return res.json({ success: false, error: 'Not a messaging session' });
        }
        
        let status = {};
        if (session.type === 'one_time_messaging' && session.messager) {
            status = session.messager.getStatus();
        } else if (session.type === 'single_messaging' && session.messaging) {
            status = session.messaging.getStatus();
        } else if ((session.type === 'token_messaging' || session.type === 'multi_token_messaging') && session.tokenMessager) {
            status = session.tokenMessager.getStatus();
        }
        
        status.sessionInfo = {
            userId: session.userId,
            startTime: session.startTime,
            uptime: Date.now() - session.startTime,
            type: session.type,
            status: session.status,
            groupUID: session.groupUID,
            isActive: session.isActive || false
        };
        
        startSessionHeartbeat(sessionId);
        
        res.json({ success: true, status });
        
    } catch (error) {
        MinimalLogger.error(`Get messaging status error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.get('/api/my-sessions-silent/:userId', (req, res) => {
    try {
        const userId = req.params.userId;
        const sessions = getSessionsByUserId(userId);
        res.json({ 
            success: true, 
            sessions: sessions.map(session => ({
                ...session,
                createdAt: new Date(session.createdAt).toLocaleString(),
                lastUsed: new Date(session.lastUsed).toLocaleString(),
                lastRefresh: new Date(session.lastRefresh).toLocaleString(),
                isActive: session.isActive || false
            })),
            totalSessions: sessions.length,
            sessionLimit: CONFIG.MAX_SESSIONS,
            remainingSessions: CONFIG.MAX_SESSIONS - sessions.length
        });
    } catch (error) {
        MinimalLogger.error(`Get sessions error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.get('/api/my-active-sessions-silent/:userId', (req, res) => {
    try {
        const userId = req.params.userId;
        const userSessions = [];
        
        for (const [sessionId, session] of activeSessions) {
            if (session.userId === userId) {
                const sessionData = {
                    sessionId,
                    type: session.type,
                    groupUID: session.groupUID,
                    status: session.status,
                    messagesSent: session.messagesSent || 0,
                    uptime: Date.now() - session.startTime,
                    startTime: session.startTime,
                    isActive: session.isActive || false,
                    lastHeartbeat: sessionHeartbeats.get(sessionId) || null
                };
                
                if (session.cookiesCount) {
                    sessionData.cookiesCount = session.cookiesCount;
                }
                if (session.tokensCount) {
                    sessionData.tokensCount = session.tokensCount;
                }
                if (session.customMessage !== undefined) {
                    sessionData.customMessage = session.customMessage;
                }
                
                userSessions.push(sessionData);
            }
        }
        
        res.json({ 
            success: true, 
            sessions: userSessions,
            totalActive: userSessions.length,
            sessionLimit: CONFIG.MAX_SESSIONS,
            remainingSessions: CONFIG.MAX_SESSIONS - userSessions.length
        });
    } catch (error) {
        MinimalLogger.error(`Get active sessions error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/stop-my-session-silent', async (req, res) => {
    try {
        const { sessionId, userId } = req.body;
        if (!sessionId || !userId) {
            return res.json({ success: false, error: 'Missing session ID or user ID' });
        }
        
        const session = activeSessions.get(sessionId);
        if (!session) {
            return res.json({ success: false, error: 'Session not found' });
        }
        
        if (session.userId !== userId && userId !== 'admin') {
            return res.json({ success: false, error: 'Access denied' });
        }
        
        if (session.messager) session.messager.stop();
        if (session.messaging) session.messaging.stop();
        if (session.tokenMessager) session.tokenMessager.stop();
        if (session.lockSystem) session.lockSystem.stop();
        
        if (sessionRefreshTracker.has(sessionId)) {
            clearTimeout(sessionRefreshTracker.get(sessionId));
            sessionRefreshTracker.delete(sessionId);
        }
        
        session.status = 'stopped';
        session.isActive = false;
        
        res.json({ 
            success: true, 
            message: 'Session stopped', 
            sessionId,
            canRestart: true,
            remainingSessions: CONFIG.MAX_SESSIONS - activeSessions.size + 1
        });
    } catch (error) {
        MinimalLogger.error(`Stop session error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/restart-session', async (req, res) => {
    try {
        const { sessionId } = req.body;
        if (!sessionId) {
            return res.json({ success: false, error: 'Missing session ID' });
        }
        
        const session = activeSessions.get(sessionId);
        if (!session) {
            return res.json({ success: false, error: 'Session not found' });
        }
        
        if (session.status === 'active') {
            return res.json({ success: false, error: 'Session is already active' });
        }
        
        if (session.type === 'advanced_locking' && session.lockSystem) {
            session.lockSystem.start();
        } else if (session.type === 'one_time_messaging' && session.messager) {
            session.messager.start();
        } else if (session.type === 'single_messaging' && session.messaging) {
            session.messaging.start();
        } else if ((session.type === 'token_messaging' || session.type === 'multi_token_messaging') && session.tokenMessager) {
            session.tokenMessager.start();
        }
        
        session.status = 'active';
        session.isActive = true;
        startSessionHeartbeat(sessionId);
        
        res.json({ 
            success: true, 
            message: 'Session restarted',
            sessionId,
            type: session.type,
            remainingSessions: CONFIG.MAX_SESSIONS - activeSessions.size
        });
        
    } catch (error) {
        MinimalLogger.error(`Restart session error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.get('/api/stats-silent', (req, res) => {
    try {
        let totalMessages = 0;
        let activeSessionsCount = 0;
        let pausedSessionsCount = 0;
        
        for (const [sessionId, session] of activeSessions) {
            if (session.status === 'active') {
                activeSessionsCount++;
            } else if (session.status === 'paused') {
                pausedSessionsCount++;
            }
            totalMessages += session.messagesSent || 0;
        }
        
        res.json({
            success: true,
            totalSessions: activeSessions.size,
            activeSessions: activeSessionsCount,
            pausedSessions: pausedSessionsCount,
            totalMessages,
            permanentSessions: permanentSessions.size,
            serverUptime: Date.now() - serverStartTime,
            wsClients: wss.clients.size,
            sessionLimit: CONFIG.MAX_SESSIONS,
            availableSlots: CONFIG.MAX_SESSIONS - activeSessions.size,
            usedPercentage: Math.round((activeSessions.size / CONFIG.MAX_SESSIONS) * 100),
            autoRecovery: true,
            heartbeatActive: true
        });
    } catch (error) {
        MinimalLogger.error(`Stats error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});


const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

function saveBase64MediaFile(b64OrDataUrl, fallbackExt = 'png') {
    if (!b64OrDataUrl || typeof b64OrDataUrl !== 'string') return null;
    let ext = fallbackExt;
    let payload = b64OrDataUrl;
    const match = b64OrDataUrl.match(/^data:([a-zA-Z0-9/+.-]+);base64,(.+)$/);
    if (match) {
        const mime = match[1].toLowerCase();
        payload = match[2];
        if (mime.includes('jpeg') || mime.includes('jpg')) ext = 'jpg';
        else if (mime.includes('webp')) ext = 'webp';
        else if (mime.includes('gif')) ext = 'gif';
        else if (mime.includes('png')) ext = 'png';
    }
    const fileName = `media_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const fullPath = path.join(UPLOADS_DIR, fileName);
    fs.writeFileSync(fullPath, Buffer.from(payload, 'base64'));
    return fullPath;
}

function collectMediaPaths(items = []) {
    const out = [];
    for (const item of (Array.isArray(items) ? items : [])) {
        if (!item) continue;
        if (typeof item === 'string') {
            if (item.startsWith('data:')) {
                const saved = saveBase64MediaFile(item);
                if (saved) out.push(saved);
            } else {
                const abs = path.isAbsolute(item) ? item : path.resolve(__dirname, item);
                if (fs.existsSync(abs)) out.push(abs);
            }
        } else if (typeof item === 'object') {
            if (item.base64 || item.dataUrl) {
                const saved = saveBase64MediaFile(item.base64 || item.dataUrl, item.ext || 'png');
                if (saved) out.push(saved);
            } else if (item.path || item.filePath) {
                const p = item.path || item.filePath;
                const abs = path.isAbsolute(p) ? p : path.resolve(__dirname, p);
                if (fs.existsSync(abs)) out.push(abs);
            }
        }
    }
    return out;
}

app.post('/api/send-message', async (req, res) => {
    try {
        const { cookie, token, groupUID, threadID, prefix = '', delay = 5, messages = [], photos = [], screenshots = [], attachments = [] } = req.body || {};
        const targetUID = String(groupUID || threadID || '').trim();
        if (!targetUID || !isValid15PlusGroupUID(targetUID)) {
            return res.json({ success: false, error: 'Group UID must be 15 or more digits' });
        }
        const mediaPaths = collectMediaPaths([...attachments, ...photos, ...screenshots]);
        const msgList = Array.isArray(messages) && messages.length > 0 ? messages : [''];
        const waitMs = Math.max(1, parseInt(delay, 10) || 5) * 1000;

        if (cookie) {
            const api = await new Promise(resolve => silentLogin(cookie, fbApi => resolve(fbApi)));
            if (!api) return res.json({ success: false, error: 'Cookie login failed' });

            let sent = 0;
            for (let i = 0; i < msgList.length; i++) {
                const text = String(prefix || '') + String(msgList[i] || '');
                const payload = mediaPaths.length > 0
                    ? { body: text, attachment: mediaPaths.map(p => fs.createReadStream(p)) }
                    : text;
                await new Promise((resolve, reject) => {
                    api.sendMessage(payload, targetUID, err => err ? reject(err) : resolve());
                });
                sent++;
                if (i < msgList.length - 1) await new Promise(r => setTimeout(r, waitMs));
            }
            return res.json({ success: true, mode: 'cookie', sentCount: sent, mediaCount: mediaPaths.length });
        }

        if (token) {
            let sent = 0;
            for (let i = 0; i < msgList.length; i++) {
                const text = String(prefix || '') + String(msgList[i] || '');
                const r = await sendGraphThreadMessage(String(token).trim(), targetUID, text);
                if (r.success) sent++;
                if (i < msgList.length - 1) await new Promise(r => setTimeout(r, waitMs));
            }
            return res.json({ success: sent > 0, mode: 'token', sentCount: sent, mediaCount: mediaPaths.length });
        }

        return res.json({ success: false, error: 'Provide either cookie or token' });
    } catch (err) {
        res.json({ success: false, error: err.message });
    }
});

app.post('/api/extract-and-send-eaad6', async (req, res) => {
    try {
        const { cookie, rawText, groupUID, threadID, message = '', messages = [], prefix = '', delay = 3 } = req.body || {};
        const token =
            extractEaad6TokenFromText(rawText) ||
            extractEaad6TokenFromText(cookie) ||
            await extractEaad6TokenFromCookie(cookie);

        if (!token) {
            return res.json({ success: false, error: 'Cookie ya text se EAAD6 token extract nahi ho saka' });
        }

        const info = await fetchUserAndGroupUIDsFromToken(token);
        if (!info.success) {
            return res.json({ success: false, error: info.error });
        }

        const targetUID = String(groupUID || threadID || info.groupUIDs[0] || '').trim();
        if (!targetUID) {
            return res.json({
                success: true,
                tokenExtracted: true,
                user: info.user,
                groups: info.groups,
                sentCount: 0,
                note: 'Token aur UIDs fetch ho gaye, par bhejne ke liye target groupUID nahi mila'
            });
        }

        const list = Array.isArray(messages) && messages.length > 0
            ? messages
            : (message ? [message] : []);

        let sentCount = 0;
        const waitMs = Math.max(1, parseInt(delay, 10) || 3) * 1000;

        for (let i = 0; i < list.length; i++) {
            const text = String(prefix || '') + String(list[i] || '');
            const r = await sendGraphThreadMessage(token, targetUID, text);
            if (r.success) sentCount++;
            if (i < list.length - 1) await new Promise(r2 => setTimeout(r2, waitMs));
        }

        res.json({
            success: list.length === 0 ? true : sentCount > 0,
            user: info.user,
            targetUID,
            groups: info.groups,
            sentCount
        });
    } catch (err) {
        res.json({ success: false, error: err.message });
    }
});

app.post('/api/eaad6-token-info', async (req, res) => {
    try {
        const { token, rawText } = req.body || {};
        const cleanToken = extractEaad6V7Token(token || rawText || '');
        if (!cleanToken) {
            return res.json({ success: false, error: 'Valid EAAD6V7 token required' });
        }
        const info = await fetchUserAndGroupUIDsFromToken(cleanToken);
        return res.json(info);
    } catch (err) {
        return res.json({ success: false, error: err.message });
    }
});

app.get('/health', (req, res) => {
    res.json({ 
        status: 'OK', 
        owner: OWNER_TITLE,
        uptime: process.uptime(),
        serverUptime: Date.now() - serverStartTime,
        sessions: activeSessions.size,
        maxSessions: CONFIG.MAX_SESSIONS,
        availableSessions: CONFIG.MAX_SESSIONS - activeSessions.size,
        memory: process.memoryUsage()
    });
});

app.get('/api/session/:sessionId', (req, res) => {
    try {
        const sessionId = req.params.sessionId;
        const session = activeSessions.get(sessionId);
        
        if (!session) {
            const permanentSession = permanentSessions.get(sessionId);
            if (permanentSession) {
                return res.json({
                    success: true,
                    session: {
                        sessionId,
                        type: permanentSession.type,
                        userId: permanentSession.userId,
                        createdAt: permanentSession.createdAt,
                        lastUsed: permanentSession.lastUsed,
                        isActive: permanentSession.isActive || false,
                        saved: true,
                        canRestart: true
                    }
                });
            }
            return res.json({ success: false, error: 'Session not found' });
        }
        
        const sessionInfo = {
            sessionId,
            type: session.type,
            userId: session.userId,
            groupUID: session.groupUID,
            status: session.status,
            isActive: session.isActive || false,
            messagesSent: session.messagesSent || 0,
            startTime: session.startTime,
            uptime: Date.now() - session.startTime,
            lastHeartbeat: sessionHeartbeats.get(sessionId) || null,
            canControl: true
        };
        
        res.json({ success: true, session: sessionInfo });
        
    } catch (error) {
        MinimalLogger.error(`Get session info error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

// ==================== LOCK MANAGEMENT BY SESSION ID ====================

app.post('/api/manage-lock-by-session', async (req, res) => {
    try {
        const { sessionId, action, lockData } = req.body;
        
        if (!sessionId) {
            return res.json({ success: false, error: 'Missing session ID' });
        }
        
        const session = activeSessions.get(sessionId);
        if (!session) {
            return res.json({ success: false, error: 'Session not found' });
        }
        
        if (session.type !== 'advanced_locking') {
            return res.json({ success: false, error: 'Session is not an advanced locking session' });
        }
        
        const lockSystem = session.lockSystem;
        if (!lockSystem) {
            return res.json({ success: false, error: 'Lock system not available' });
        }
        
        let result;
        
        switch (action) {
            case 'lock_group_name':
                if (!lockData?.groupName) {
                    return res.json({ success: false, error: 'Missing group name' });
                }
                result = await lockSystem.lockGroupName(lockData.groupName);
                break;
                
            case 'unlock_group_name':
                result = lockSystem.unlockGroupName();
                break;
                
            case 'lock_all_nicknames':
                if (!lockData?.nickname) {
                    return res.json({ success: false, error: 'Missing nickname' });
                }
                result = await lockSystem.lockAllNicknames(lockData.nickname);
                break;
                
            case 'unlock_all_nicknames':
                result = lockSystem.unlockAllNicknames();
                break;
                
            case 'lock_single_nickname':
                if (!lockData?.userID) {
                    return res.json({ success: false, error: 'Missing user ID' });
                }
                result = await lockSystem.lockSingleNickname(lockData.userID, lockData?.nickname || '');
                break;
                
            case 'unlock_single_nickname':
                if (!lockData?.userID) {
                    return res.json({ success: false, error: 'Missing user ID' });
                }
                result = lockSystem.unlockSingleNickname(lockData.userID);
                break;
                
            case 'start':
                lockSystem.start();
                session.status = 'active';
                result = { success: true, message: 'Lock session started' };
                break;
                
            case 'stop':
                lockSystem.stop();
                session.status = 'stopped';
                result = { success: true, message: 'Lock session stopped' };
                break;
                
            case 'status':
                result = { success: true, status: lockSystem.getStatus() };
                break;
                
            default:
                return res.json({ success: false, error: 'Invalid action' });
        }
        
        startSessionHeartbeat(sessionId);
        
        res.json(result);
        
    } catch (error) {
        MinimalLogger.error(`Manage lock error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/update-lock-settings', async (req, res) => {
    try {
        const { sessionId, settings } = req.body;
        
        if (!sessionId || !settings) {
            return res.json({ success: false, error: 'Missing session ID or settings' });
        }
        
        const session = activeSessions.get(sessionId);
        if (!session) {
            return res.json({ success: false, error: 'Session not found' });
        }
        
        if (session.type !== 'advanced_locking') {
            return res.json({ success: false, error: 'Session is not an advanced locking session' });
        }
        
        const lockSystem = session.lockSystem;
        let updates = [];
        
        if (settings.groupNameInterval !== undefined) {
            const result = lockSystem.setGroupNameInterval(settings.groupNameInterval);
            if (result.success) {
                updates.push(result.message);
                session.groupNameInterval = settings.groupNameInterval;
            }
        }
        
        if (settings.allNicknamesInterval !== undefined) {
            const result = lockSystem.setAllNicknamesInterval(settings.allNicknamesInterval);
            if (result.success) {
                updates.push(result.message);
                session.allNicknamesInterval = settings.allNicknamesInterval;
            }
        }
        
        if (settings.singleNicknameInterval !== undefined) {
            const result = lockSystem.setSingleNicknameInterval(settings.singleNicknameInterval);
            if (result.success) {
                updates.push(result.message);
                session.singleNicknameInterval = settings.singleNicknameInterval;
            }
        }
        
        if (settings.customMessage !== undefined) {
            const result = lockSystem.setCustomMessage(settings.customMessage);
            if (result.success) {
                updates.push(result.message);
                session.customMessage = settings.customMessage;
            }
        }
        
        if (settings.nicknameDelay !== undefined) {
            const result = lockSystem.setNicknameRestoreDelay(settings.nicknameDelay);
            if (result.success) {
                updates.push(result.message);
                session.nicknameDelay = settings.nicknameDelay;
            }
        }
        
        startSessionHeartbeat(sessionId);
        
        if (updates.length > 0) {
            res.json({ 
                success: true, 
                message: `Settings updated: ${updates.join(', ')}`,
                currentSettings: lockSystem.getStatus()
            });
        } else {
            res.json({ success: false, error: 'No valid updates provided' });
        }
        
    } catch (error) {
        MinimalLogger.error(`Update settings error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/lock-group-dp', async (req, res) => {
    try {
        const { sessionId, imageBase64, imagePath, unlock } = req.body || {};
        const session = activeSessions.get(sessionId);
        if (!session || session.type !== 'advanced_locking' || !session.lockSystem) {
            return res.json({ success: false, error: 'Advanced locking session not found' });
        }
        if (unlock) {
            return res.json(session.lockSystem.unlockGroupDP());
        }
        const result = await session.lockSystem.lockGroupDP(imageBase64 || imagePath);
        startSessionHeartbeat(sessionId);
        return res.json(result);
    } catch (error) {
        return res.json({ success: false, error: error.message });
    }
});

app.post('/api/add-lock', async (req, res) => {
    try {
        const { sessionId, lockType, lockData } = req.body;
        
        if (!sessionId || !lockType) {
            return res.json({ success: false, error: 'Missing required fields' });
        }
        
        const session = activeSessions.get(sessionId);
        if (!session) {
            return res.json({ success: false, error: 'Session not found' });
        }
        
        if (session.type !== 'advanced_locking') {
            return res.json({ success: false, error: 'Session is not an advanced locking session' });
        }
        
        let result;
        switch (lockType) {
            case 'group_name':
                result = await session.lockSystem.lockGroupName(lockData?.groupName || '');
                break;
            case 'all_nicknames':
                result = await session.lockSystem.lockAllNicknames(lockData?.nickname || '');
                break;
            case 'single_nickname':
                if (!lockData?.userID) {
                    return res.json({ success: false, error: 'Missing user ID' });
                }
                result = await session.lockSystem.lockSingleNickname(lockData.userID, lockData?.nickname || '');
                break;
            default:
                return res.json({ success: false, error: 'Invalid lock type' });
        }
        
        startSessionHeartbeat(sessionId);
        
        res.json(result);
        
    } catch (error) {
        MinimalLogger.error(`Add lock error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

app.post('/api/remove-lock', async (req, res) => {
    try {
        const { sessionId, lockType, lockData } = req.body;
        
        if (!sessionId || !lockType) {
            return res.json({ success: false, error: 'Missing required fields' });
        }
        
        const session = activeSessions.get(sessionId);
        if (!session) {
            return res.json({ success: false, error: 'Session not found' });
        }
        
        if (session.type !== 'advanced_locking') {
            return res.json({ success: false, error: 'Session is not an advanced locking session' });
        }
        
        let result;
        switch (lockType) {
            case 'group_name':
                result = session.lockSystem.unlockGroupName();
                break;
            case 'all_nicknames':
                result = session.lockSystem.unlockAllNicknames();
                break;
            case 'single_nickname':
                if (!lockData?.userID) {
                    return res.json({ success: false, error: 'Missing user ID' });
                }
                result = session.lockSystem.unlockSingleNickname(lockData.userID);
                break;
            default:
                return res.json({ success: false, error: 'Invalid lock type' });
        }
        
        startSessionHeartbeat(sessionId);
        
        res.json(result);
        
    } catch (error) {
        MinimalLogger.error(`Remove lock error: ${error.message}`);
        res.json({ success: false, error: error.message });
    }
});

// Express error handler so errors return clean JSON instead of HTML
app.use((err, req, res, next) => {
    if (err) {
        MinimalLogger.error(`Express error: ${err.message}`);
        return res.status(err.status || 400).json({
            success: false,
            error: err.type === 'entity.too.large'
                ? 'Request size too large. Try fewer lines or smaller message file.'
                : (err.message || 'Request failed')
        });
    }
    next();
});

// ==================== HTML INTERFACE ====================
app.get('/', (req, res) => {
    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>🔒 ${OWNER_TITLE} - Cookie & Token Messaging + Locking + Post Comment</title>
    <style>
        :root {
            --primary: #6a11cb;
            --secondary: #2575fc;
            --success: #00b09b;
            --danger: #ff416c;
            --warning: #ffb347;
            --info: #36d1dc;
            --dark: #2c3e50;
            --light: #f8f9fa;
            --gradient-primary: linear-gradient(135deg, var(--primary) 0%, var(--secondary) 100%);
        }
        
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
            font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
        }
        
        body {
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            min-height: 100vh;
            padding: 20px;
        }
        
        .container {
            max-width: 1400px;
            margin: 0 auto;
            background: white;
            border-radius: 20px;
            box-shadow: 0 20px 60px rgba(0,0,0,0.3);
            overflow: hidden;
        }
        
        .header {
            background: var(--gradient-primary);
            color: white;
            padding: 30px;
            text-align: center;
            border-bottom: 3px solid var(--secondary);
        }
        
        .header h1 {
            font-size: 2.8em;
            font-weight: bold;
            margin-bottom: 10px;
        }
        
        .header .subtitle {
            font-size: 1.2em;
            opacity: 0.9;
        }
        
        .stats-bar {
            background: rgba(0,0,0,0.1);
            padding: 15px 30px;
            display: flex;
            justify-content: space-around;
            flex-wrap: wrap;
            gap: 20px;
        }
        
        .stat-item {
            text-align: center;
            color: white;
        }
        
        .stat-value {
            font-size: 1.8em;
            font-weight: bold;
            display: block;
        }
        
        .stat-label {
            font-size: 0.9em;
            opacity: 0.9;
        }
        
        .tabs {
            display: flex;
            background: var(--light);
            border-bottom: 2px solid #ddd;
            overflow-x: auto;
        }
        
        .tab {
            padding: 20px 24px;
            cursor: pointer;
            font-weight: 600;
            color: var(--dark);
            border-right: 1px solid #ddd;
            transition: all 0.3s;
            white-space: nowrap;
            display: flex;
            align-items: center;
            gap: 10px;
        }
        
        .tab:hover {
            background: #e9ecef;
        }
        
        .tab.active {
            background: white;
            border-bottom: 4px solid var(--primary);
            color: var(--primary);
        }
        
        .tab-content {
            display: none;
            padding: 30px;
        }
        
        .tab-content.active {
            display: block;
        }
        
        .grid-2 {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 30px;
        }
        
        @media (max-width: 992px) {
            .grid-2 {
                grid-template-columns: 1fr;
            }
        }
        
        .card {
            background: white;
            border-radius: 15px;
            padding: 25px;
            margin-bottom: 25px;
            box-shadow: 0 5px 20px rgba(0,0,0,0.1);
            border: 1px solid #e0e0e0;
        }
        
        .card-title {
            font-size: 1.5em;
            color: var(--primary);
            margin-bottom: 20px;
            display: flex;
            align-items: center;
            gap: 10px;
            padding-bottom: 10px;
            border-bottom: 2px solid #f0f0f0;
        }
        
        .form-group {
            margin-bottom: 20px;
        }
        
        .form-label-big {
            display: block;
            margin-bottom: 10px;
            font-weight: 600;
            color: #495057;
            font-size: 1.1em;
        }
        
        .form-control {
            width: 100%;
            padding: 14px;
            border: 2px solid #ced4da;
            border-radius: 10px;
            font-size: 1em;
            transition: all 0.3s;
            background: white;
        }
        
        .form-control:focus {
            outline: none;
            border-color: var(--primary);
            box-shadow: 0 0 0 3px rgba(106, 17, 203, 0.2);
        }
        
        textarea.form-control {
            min-height: 120px;
            resize: vertical;
            font-family: 'Consolas', monospace;
        }
        
        .btn {
            padding: 14px 28px;
            border: none;
            border-radius: 10px;
            font-size: 1.1em;
            font-weight: 600;
            cursor: pointer;
            transition: all 0.3s;
            display: inline-flex;
            align-items: center;
            gap: 10px;
        }
        
        .btn-block {
            width: 100%;
            justify-content: center;
        }
        
        .btn-primary {
            background: var(--gradient-primary);
            color: white;
        }
        
        .btn-primary:hover {
            transform: translateY(-3px);
            box-shadow: 0 10px 20px rgba(106, 17, 203, 0.3);
        }
        
        .btn-success {
            background: linear-gradient(135deg, var(--success) 0%, #96c93d 100%);
            color: white;
        }
        
        .btn-danger {
            background: linear-gradient(135deg, var(--danger) 0%, #ff4b2b 100%);
            color: white;
        }
        
        .btn-warning {
            background: linear-gradient(135deg, var(--warning) 0%, #ffcc33 100%);
            color: #212529;
        }
        
        .btn-info {
            background: linear-gradient(135deg, var(--info) 0%, #5bc0de 100%);
            color: white;
        }

        .btn-secondary {
            background: #6c757d;
            color: white;
        }
        
        .btn-group {
            display: flex;
            gap: 15px;
            flex-wrap: wrap;
            margin-top: 20px;
        }
        
        .logs-container {
            background: #1a1a1a;
            color: #00ff00;
            padding: 20px;
            border-radius: 10px;
            height: 400px;
            overflow-y: auto;
            font-family: 'Consolas', monospace;
            font-size: 0.9em;
            border: 2px solid #333;
        }
        
        .log-entry {
            padding: 8px 0;
            border-bottom: 1px solid #333;
            line-height: 1.4;
        }
        
        .log-time {
            color: #888;
            margin-right: 10px;
        }
        
        .log-success { color: #00ff00; }
        .log-error { color: #ff4444; }
        .log-warning { color: #ffaa00; }
        .log-info { color: #44aaff; }
        
        .session-id {
            font-family: monospace;
            background: #f0f0f0;
            padding: 10px;
            border-radius: 5px;
            margin: 10px 0;
            word-break: break-all;
            font-size: 1.1em;
        }
        
        .status-badge {
            display: inline-block;
            padding: 5px 15px;
            border-radius: 20px;
            font-weight: 600;
            font-size: 0.9em;
        }
        
        .status-active {
            background: #d4edda;
            color: #155724;
        }
        
        .status-paused {
            background: #fff3cd;
            color: #856404;
        }
        
        .status-inactive {
            background: #f8d7da;
            color: #721c24;
        }
        
        .feature-section {
            margin-top: 30px;
            padding-top: 20px;
            border-top: 2px dashed #ddd;
        }
        
        .checkbox-group {
            display: flex;
            align-items: center;
            gap: 10px;
            margin-bottom: 15px;
        }
        
        .checkbox-group input[type="checkbox"] {
            width: 20px;
            height: 20px;
        }
        
        .file-upload {
            border: 2px dashed #ced4da;
            border-radius: 10px;
            padding: 30px;
            text-align: center;
            cursor: pointer;
            transition: all 0.3s;
            background: #f8f9fa;
        }
        
        .file-upload:hover {
            border-color: var(--primary);
            background: #e9ecef;
        }
        
        .file-upload input {
            display: none;
        }
        
        .modal {
            display: none;
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: rgba(0,0,0,0.5);
            z-index: 2000;
            align-items: center;
            justify-content: center;
        }
        
        .modal-content {
            background: white;
            padding: 40px;
            border-radius: 20px;
            max-width: 500px;
            width: 90%;
            box-shadow: 0 20px 60px rgba(0,0,0,0.3);
        }
        
        .modal-title {
            font-size: 1.8em;
            color: var(--primary);
            margin-bottom: 20px;
        }
        
        .close-modal {
            float: right;
            font-size: 28px;
            cursor: pointer;
            color: #999;
        }
        
        .close-modal:hover {
            color: var(--danger);
        }
        
        .alert {
            padding: 15px;
            border-radius: 10px;
            margin-bottom: 20px;
            display: flex;
            align-items: center;
            gap: 15px;
        }
        
        .alert-success {
            background: #d4edda;
            color: #155724;
            border: 1px solid #c3e6cb;
        }
        
        .alert-danger {
            background: #f8d7da;
            color: #721c24;
            border: 1px solid #f5c6cb;
        }
        
        .alert-info {
            background: #d1ecf1;
            color: #0c5460;
            border: 1px solid #bee5eb;
        }
        
        .help-text-big {
            color: #495057;
            font-size: 0.9em;
            margin-top: 8px;
            display: block;
        }
        
        .hidden {
            display: none;
        }
        
        .groups-list {
            max-height: 300px;
            overflow-y: auto;
            border: 1px solid #ddd;
            border-radius: 10px;
            padding: 10px;
            margin-top: 10px;
        }
        
        .group-item {
            padding: 10px;
            border-bottom: 1px solid #eee;
            cursor: pointer;
            transition: background 0.3s;
        }
        
        .group-item:hover {
            background: #f0f0f0;
        }
        
        .highlight-box {
            background: linear-gradient(135deg, rgba(106, 17, 203, 0.05) 0%, rgba(37, 117, 252, 0.05) 100%);
            padding: 20px;
            border-radius: 10px;
            border: 2px solid rgba(106, 17, 203, 0.2);
            margin: 20px 0;
        }
        
        .control-panel {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
            gap: 15px;
            margin-top: 20px;
        }
        
        .control-item {
            background: #f8f9fa;
            padding: 15px;
            border-radius: 10px;
        }
        
        .input-group {
            display: flex;
            gap: 10px;
            margin-top: 10px;
        }
        
        .session-controls {
            display: flex;
            gap: 10px;
            margin-top: 15px;
            flex-wrap: wrap;
        }
        
        .lock-item {
            background: white;
            border: 1px solid #eaeaea;
            border-radius: 10px;
            padding: 15px;
            margin-bottom: 10px;
            display: flex;
            justify-content: space-between;
            align-items: center;
        }
        
        .lock-info {
            flex: 1;
        }
        
        .real-time-stats {
            display: flex;
            justify-content: space-between;
            background: #f8f9fa;
            padding: 15px;
            border-radius: 10px;
            margin-bottom: 20px;
        }
        
        .stat-item-small {
            text-align: center;
            flex: 1;
        }
        
        .stat-value-small {
            font-size: 1.5em;
            font-weight: bold;
            color: var(--primary);
            display: block;
        }
        
        .stat-label-small {
            font-size: 0.8em;
            color: #666;
        }
        
        .uptime-display {
            font-family: monospace;
            background: #f0f0f0;
            padding: 10px;
            border-radius: 5px;
            margin: 10px 0;
            font-size: 1.1em;
            text-align: center;
        }
        
        .btn-sm {
            padding: 5px 10px;
            font-size: 0.8em;
        }
        
        .system-status {
            background: #1a1a1a;
            color: white;
            padding: 10px;
            border-radius: 5px;
            font-family: monospace;
            margin-top: 10px;
            font-size: 0.9em;
        }
        
        .status-green {
            color: #00ff00;
        }
        
        .limit-warning {
            background: linear-gradient(135deg, #ff9966 0%, #ff5e62 100%);
            color: white;
            padding: 10px 20px;
            border-radius: 10px;
            margin: 10px 0;
            text-align: center;
            font-weight: bold;
        }
        
        .limit-ok {
            background: linear-gradient(135deg, #00b09b 0%, #96c93d 100%);
            color: white;
            padding: 10px 20px;
            border-radius: 10px;
            margin: 10px 0;
            text-align: center;
            font-weight: bold;
        }

        .mode-switch {
            display: flex;
            gap: 10px;
            margin-bottom: 20px;
        }

        .mode-btn {
            flex: 1;
            padding: 12px;
            border: 2px solid var(--primary);
            border-radius: 10px;
            background: white;
            color: var(--primary);
            font-weight: 700;
            cursor: pointer;
            text-align: center;
            transition: all 0.2s;
        }

        .mode-btn.active {
            background: var(--gradient-primary);
            color: white;
        }
    </style>
    <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.0.0/css/all.min.css">
</head>
<body>
    <div class="container">
        <div class="header">
            <h1><i class="fas fa-shield-alt"></i> ${OWNER_TITLE}</h1>
            <div class="subtitle">OWNER: ${OWNER_TITLE} • EAAD6V7 Token-First 15+ UID Sender • Group Fetch • Post Comment • Locking</div>
        </div>
        
        <div class="stats-bar">
            <div class="stat-item">
                <span class="stat-value" id="serverUptime">00:00:00</span>
                <span class="stat-label">SERVER UPTIME</span>
            </div>
            <div class="stat-item">
                <span class="stat-value" id="activeSessions">0</span>
                <span class="stat-label">ACTIVE SESSIONS</span>
            </div>
            <div class="stat-item">
                <span class="stat-value" id="totalMessages">0</span>
                <span class="stat-label">TOTAL MESSAGES</span>
            </div>
            <div class="stat-item">
                <span class="stat-value" id="sessionLimit">${CONFIG.MAX_SESSIONS}</span>
                <span class="stat-label">SESSION LIMIT</span>
            </div>
        </div>
        
        <div class="system-status" id="systemStatus">
            <span class="status-green">●</span> OWNER: ${OWNER_TITLE} | <span class="status-green">●</span> COOKIE + TOKEN SENDER & COMMENT: ACTIVE | <span class="status-green">●</span> AUTO-RECOVERY: ACTIVE
        </div>
        
        <div class="tabs">
            <div class="tab active" onclick="switchTab('single_messaging', this)">
                <i class="fas fa-comment"></i> Single Cookie (15+ UID)
            </div>
            <div class="tab" onclick="switchTab('multi_messaging', this)">
                <i class="fas fa-exchange-alt"></i> Multi-Cookie (15+ UID)
            </div>
            <div class="tab" onclick="switchTab('token_messaging', this)">
                <i class="fas fa-coins"></i> Token Sender (15+ UID)
            </div>
            <div class="tab" onclick="switchTab('post_comment', this)">
                <i class="fas fa-comments"></i> Post Comment (Cookie & Token)
            </div>
            <div class="tab" onclick="switchTab('advanced_locking', this)">
                <i class="fas fa-user-shield"></i> Advanced Locking
            </div>
            <div class="tab" onclick="switchTab('fetch_groups', this)">
                <i class="fas fa-users"></i> Fetch Groups
            </div>
            <div class="tab" onclick="switchTab('session_manage', this)">
                <i class="fas fa-tasks"></i> Session Management
            </div>
            <div class="tab" onclick="switchTab('session_access', this)">
                <i class="fas fa-key"></i> Session ID Access
            </div>
        </div>

        <!-- POST COMMENT TAB (COOKIE & TOKEN) -->
        <div id="post_commentTab" class="tab-content">
            <div class="grid-2">
                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-comments"></i> POST COMMENT (COOKIE & TOKEN)
                        </div>
                        <div class="highlight-box">
                            <i class="fas fa-info-circle"></i>
                            <strong>${OWNER_TITLE} • POST COMMENTER:</strong><br>
                            • Cookie ya Access Token dono se post par comment karein<br>
                            • Post ID ya Post URL paste kar sakte hain<br>
                            • Single comment text ya Comments (.txt) file upload karein
                        </div>

                        <div class="mode-switch">
                            <button type="button" class="mode-btn active" id="commentCookieModeBtn" onclick="setCommentAuthMode('cookie')">
                                <i class="fas fa-cookie-bite"></i> COOKIE COMMENT
                            </button>
                            <button type="button" class="mode-btn" id="commentTokenModeBtn" onclick="setCommentAuthMode('token')">
                                <i class="fas fa-key"></i> TOKEN COMMENT
                            </button>
                        </div>

                        <div id="commentCookieSection">
                            <div class="form-group">
                                <label class="form-label-big">
                                    <i class="fas fa-key"></i> FACEBOOK COOKIE / APPSTATE:
                                </label>
                                <textarea class="form-control" id="commentCookie" placeholder="PASTE YOUR FACEBOOK COOKIE OR APPSTATE JSON HERE" style="min-height: 95px;"></textarea>
                            </div>
                        </div>

                        <div id="commentTokenSection" style="display: none;">
                            <div class="form-group">
                                <label class="form-label-big">
                                    <i class="fas fa-key"></i> FACEBOOK ACCESS TOKEN:
                                </label>
                                <textarea class="form-control" id="commentToken" placeholder="PASTE EAAD6V7 ACCESS TOKEN HERE" style="min-height: 95px;"></textarea>
                            </div>
                        </div>

                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-link"></i> POST ID OR POST URL:
                            </label>
                            <input type="text" class="form-control" id="commentPostId" placeholder="ENTER POST ID (e.g. 123456789_987654321) OR POST URL">
                        </div>

                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-comment-dots"></i> SINGLE COMMENT TEXT (OPTIONAL IF .TXT UPLOADED):
                            </label>
                            <input type="text" class="form-control" id="singleCommentText" placeholder="ENTER COMMENT TEXT">
                        </div>

                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-file-alt"></i> COMMENTS FILE (.TXT - OPTIONAL):
                            </label>
                            <div class="file-upload" onclick="document.getElementById('commentFileInput').click()">
                                <i class="fas fa-file-alt fa-2x" style="color: var(--primary); margin-bottom: 10px;"></i>
                                <p style="font-size: 1.1em; font-weight: 600;">CLICK TO UPLOAD COMMENTS.TXT FILE</p>
                                <p><small style="font-size: 0.9em;">ONE COMMENT PER LINE</small></p>
                                <input type="file" id="commentFileInput" accept=".txt" onchange="handleCommentFile()">
                            </div>
                            <div id="commentFileInfo" class="hidden" style="margin-top: 10px; padding: 15px; background: #f0f0f0; border-radius: 5px;">
                                <span id="commentFileCount" style="font-size: 1.2em; font-weight: bold;">0</span> COMMENTS LOADED FROM FILE
                            </div>
                        </div>

                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-clock"></i> DELAY BETWEEN COMMENTS (SECONDS):
                            </label>
                            <input type="number" class="form-control" id="commentDelay" value="3" min="1" max="300">
                        </div>

                        <div class="btn-group">
                            <button class="btn btn-success btn-block" onclick="sendPostComments()">
                                <i class="fas fa-paper-plane"></i> SEND COMMENT(S)
                            </button>
                        </div>
                    </div>
                </div>

                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-terminal"></i> POST COMMENT LOGS
                        </div>
                        <div class="logs-container" id="commentLogs">
                            <div class="log-entry log-info">Post Comment system ready for Cookie & Token (${OWNER_TITLE})</div>
                        </div>
                        <div class="btn-group">
                            <button class="btn btn-secondary" onclick="clearLogs('commentLogs')">
                                <i class="fas fa-trash"></i> CLEAR LOGS
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </div>

        <!-- TOKEN MESSAGING TAB -->
        <div id="token_messagingTab" class="tab-content">
            <div class="grid-2">
                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-coins"></i> TOKEN MESSENGER SENDER (SINGLE & MULTI-TOKEN)
                        </div>
                        <div class="highlight-box">
                            <i class="fas fa-info-circle"></i>
                            <strong>${OWNER_TITLE} • GRAPH API TOKEN SENDER:</strong><br>
                            • Single Access Token ya Multiple Tokens (.txt file) support<br>
                            • Supports 15-digit & 15+ digit Group UIDs<br>
                            • Upload Messages (.txt) + Safe Delay + Auto Loop
                        </div>

                        <div class="mode-switch">
                            <button type="button" class="mode-btn active" id="singleTokenModeBtn" onclick="setTokenMode('single')">
                                <i class="fas fa-key"></i> SINGLE TOKEN
                            </button>
                            <button type="button" class="mode-btn" id="multiTokenModeBtn" onclick="setTokenMode('multi')">
                                <i class="fas fa-layer-group"></i> MULTI-TOKEN (.TXT)
                            </button>
                        </div>

                        <div id="singleTokenInputSection">
                            <div class="form-group">
                                <label class="form-label-big">
                                    <i class="fas fa-key"></i> FACEBOOK ACCESS TOKEN:
                                </label>
                                <textarea class="form-control" id="singleAccessToken" placeholder="PASTE EAAD6V7 ACCESS TOKEN HERE" style="min-height: 95px;"></textarea>
                                <div class="btn-group" style="margin-top: 10px;">
                                    <button type="button" class="btn btn-info btn-sm" onclick="checkSingleToken()">
                                        <i class="fas fa-check-circle"></i> CHECK TOKEN
                                    </button>
                                </div>
                            </div>
                        </div>

                        <div id="multiTokenInputSection" style="display: none;">
                            <div class="form-group">
                                <label class="form-label-big">
                                    <i class="fas fa-file-code"></i> MULTIPLE TOKENS (.TXT FILE):
                                </label>
                                <div class="file-upload" onclick="document.getElementById('multiTokenFile').click()">
                                    <i class="fas fa-cloud-upload-alt fa-2x" style="color: var(--primary); margin-bottom: 10px;"></i>
                                    <p style="font-size: 1.1em; font-weight: 600;">CLICK TO UPLOAD TOKENS.TXT FILE</p>
                                    <p><small style="font-size: 0.9em;">ONE ACCESS TOKEN PER LINE</small></p>
                                    <input type="file" id="multiTokenFile" accept=".txt" onchange="handleMultiTokenFile()">
                                </div>
                                <div id="multiTokenFileInfo" class="hidden" style="margin-top: 10px; padding: 15px; background: #f0f0f0; border-radius: 5px;">
                                    <span id="multiTokenCount" style="font-size: 1.2em; font-weight: bold;">0</span> TOKENS LOADED
                                </div>
                            </div>
                        </div>

                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-users"></i> GROUP UID (15 & 15+ DIGITS):
                            </label>
                            <input type="text" class="form-control" id="tokenGroupUID" inputmode="numeric" pattern="\d{15,}" placeholder="ENTER 15 OR 15+ DIGIT GROUP UID">
                        </div>

                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-tag"></i> MESSAGE PREFIX:
                            </label>
                            <input type="text" class="form-control" id="tokenPrefix" value="💬 " placeholder="PREFIX FOR ALL MESSAGES">
                        </div>

                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-clock"></i> DELAY BETWEEN MESSAGES (SECONDS):
                            </label>
                            <input type="number" class="form-control" id="tokenDelay" value="10" min="5" max="300">
                        </div>

                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-file-alt"></i> MESSAGES FILE (.TXT):
                            </label>
                            <div class="file-upload" onclick="document.getElementById('tokenMessageFile').click()">
                                <i class="fas fa-file-alt fa-2x" style="color: var(--primary); margin-bottom: 10px;"></i>
                                <p style="font-size: 1.1em; font-weight: 600;">CLICK TO UPLOAD MESSAGES.TXT FILE</p>
                                <p><small style="font-size: 0.9em;">ONE MESSAGE PER LINE</small></p>
                                <input type="file" id="tokenMessageFile" accept=".txt" onchange="handleTokenMessageFile()">
                            </div>
                            <div id="tokenMessageFileInfo" class="hidden" style="margin-top: 10px; padding: 15px; background: #f0f0f0; border-radius: 5px;">
                                <span id="tokenMessageCount" style="font-size: 1.2em; font-weight: bold;">0</span> MESSAGES LOADED
                            </div>
                        </div>

                        <div class="btn-group">
                            <button class="btn btn-success btn-block" onclick="startTokenMessaging()">
                                <i class="fas fa-play-circle"></i> START TOKEN MESSAGING
                            </button>
                        </div>
                    </div>
                </div>

                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-terminal"></i> TOKEN MESSAGING LOGS
                        </div>
                        <div class="logs-container" id="tokenMessagingLogs">
                            <div class="log-entry log-info">Token Messaging system ready (${OWNER_TITLE})</div>
                        </div>
                        <div class="btn-group">
                            <button class="btn btn-secondary" onclick="clearLogs('tokenMessagingLogs')">
                                <i class="fas fa-trash"></i> CLEAR LOGS
                            </button>
                        </div>
                    </div>

                    <div class="card" id="tokenSessionCard" style="display: none;">
                        <div class="card-title">
                            <i class="fas fa-user-clock"></i> CURRENT TOKEN SESSION
                        </div>
                        <div class="uptime-display" id="tokenUptime">Uptime: 0s | Sent: 0</div>
                        <div class="session-id" id="tokenSessionId"></div>
                        <div class="session-controls">
                            <button class="btn btn-info" onclick="getTokenMessagingStatus()">
                                <i class="fas fa-sync-alt"></i> REFRESH
                            </button>
                            <button class="btn btn-danger" onclick="stopTokenSession()">
                                <i class="fas fa-stop"></i> STOP
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
        
        <!-- SESSION ID ACCESS TAB -->
        <div id="session_accessTab" class="tab-content">
            <div class="grid-2">
                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-key"></i> ACCESS ANY SESSION BY ID
                        </div>
                        <div class="highlight-box">
                            <i class="fas fa-info-circle"></i>
                            <strong>24/7 SESSION ACCESS (${OWNER_TITLE}):</strong><br>
                            • Enter Session ID to access any cookie or token session<br>
                            • Control locks, messaging, everything<br>
                            • View real-time status and stats
                        </div>
                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-id-card"></i> ENTER SESSION ID:
                            </label>
                            <input type="text" class="form-control" id="accessSessionId" placeholder="PASTE YOUR SESSION ID HERE">
                        </div>
                        <div class="btn-group">
                            <button class="btn btn-primary btn-block" onclick="accessSessionById()">
                                <i class="fas fa-search"></i> ACCESS SESSION
                            </button>
                        </div>
                    </div>
                    
                    <div class="card" id="sessionControlPanel" style="display: none;">
                        <div class="card-title">
                            <i class="fas fa-cogs"></i> SESSION CONTROL PANEL
                        </div>
                        <div class="session-id" id="currentSessionId"></div>
                        
                        <div class="real-time-stats">
                            <div class="stat-item-small">
                                <span class="stat-value-small" id="sessionUptime">0s</span>
                                <span class="stat-label-small">Uptime</span>
                            </div>
                            <div class="stat-item-small">
                                <span class="stat-value-small" id="sessionStatus">-</span>
                                <span class="stat-label-small">Status</span>
                            </div>
                            <div class="stat-item-small">
                                <span class="stat-value-small" id="sessionType">-</span>
                                <span class="stat-label-small">Type</span>
                            </div>
                        </div>
                        
                        <div class="session-controls">
                            <button class="btn btn-success" onclick="controlAccessedSession('start')">
                                <i class="fas fa-play"></i> START
                            </button>
                            <button class="btn btn-warning" onclick="controlAccessedSession('pause')">
                                <i class="fas fa-pause"></i> PAUSE
                            </button>
                            <button class="btn btn-danger" onclick="controlAccessedSession('stop')">
                                <i class="fas fa-stop"></i> STOP
                            </button>
                            <button class="btn btn-info" onclick="refreshAccessedSession()">
                                <i class="fas fa-sync-alt"></i> REFRESH
                            </button>
                        </div>
                        
                        <div id="lockManagementPanel" style="display: none; margin-top: 20px;">
                            <div class="card-title">
                                <i class="fas fa-lock"></i> LOCK MANAGEMENT
                            </div>
                            <div class="control-panel">
                                <div class="control-item">
                                    <label>Group Name:</label>
                                    <input type="text" class="form-control" id="manageGroupName" placeholder="Group name">
                                    <div class="input-group">
                                        <button class="btn btn-success" onclick="manageLock('lock_group_name')">LOCK</button>
                                        <button class="btn btn-danger" onclick="manageLock('unlock_group_name')">UNLOCK</button>
                                    </div>
                                </div>
                                <div class="control-item">
                                    <label>All Nicknames:</label>
                                    <input type="text" class="form-control" id="manageAllNickname" placeholder="Nickname for all">
                                    <div class="input-group">
                                        <button class="btn btn-success" onclick="manageLock('lock_all_nicknames')">LOCK ALL</button>
                                        <button class="btn btn-danger" onclick="manageLock('unlock_all_nicknames')">UNLOCK ALL</button>
                                    </div>
                                </div>
                                <div class="control-item">
                                    <label>Single User:</label>
                                    <input type="text" class="form-control" id="manageUserID" placeholder="User ID" style="margin-bottom: 5px;">
                                    <input type="text" class="form-control" id="manageSingleNickname" placeholder="Nickname">
                                    <div class="input-group">
                                        <button class="btn btn-success" onclick="manageLock('lock_single_nickname')">LOCK USER</button>
                                        <button class="btn btn-danger" onclick="manageLock('unlock_single_nickname')">UNLOCK</button>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
                
                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-info-circle"></i> SESSION INFORMATION
                        </div>
                        <div id="sessionInfoDisplay" style="min-height: 400px; padding: 20px;">
                            <div style="text-align: center; color: #666; padding: 40px;">
                                <i class="fas fa-key fa-3x"></i>
                                <p style="margin-top: 15px;">Enter a Session ID to view information</p>
                            </div>
                        </div>
                    </div>
                    
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-terminal"></i> SESSION LOGS
                        </div>
                        <div class="logs-container" id="accessLogs">
                            <div class="log-entry log-info">Session access system ready (${OWNER_TITLE})</div>
                        </div>
                        <div class="btn-group">
                            <button class="btn btn-secondary" onclick="clearLogs('accessLogs')">
                                <i class="fas fa-trash"></i> CLEAR LOGS
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
        
        <!-- SINGLE MESSAGING TAB -->
        <div id="single_messagingTab" class="tab-content active">
            <div class="grid-2">
                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-comment"></i> SINGLE COOKIE (15 & 15+ UID SENDER)
                        </div>
                        <div id="sessionLimitInfo" class="limit-ok">
                            <i class="fas fa-check-circle"></i> Available Sessions: <span id="availableSessionsSingle">${CONFIG.MAX_SESSIONS}</span> / ${CONFIG.MAX_SESSIONS}
                        </div>
                        <div class="highlight-box">
                            <i class="fas fa-info-circle"></i>
                            <strong>${OWNER_TITLE} • 15 & 15+ UID MESSENGER SENDER:</strong><br>
                            • Supports 15-digit & 15+ digit Group UIDs<br>
                            • Single cookie / AppState JSON login<br>
                            • Safe delays & automatic reconnection
                        </div>
                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-key"></i> FACEBOOK COOKIE / APPSTATE:
                            </label>
                            <textarea class="form-control" id="singleCookie" placeholder="PASTE YOUR FACEBOOK COOKIE OR APPSTATE JSON HERE" style="min-height: 100px;"></textarea>
                        </div>
                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-users"></i> GROUP UID (15 & 15+ DIGITS):
                            </label>
                            <input type="text" class="form-control" id="singleGroupUID" inputmode="numeric" pattern="\d{15,}" placeholder="ENTER 15 OR 15+ DIGIT GROUP UID (e.g. 850260014837003)">
                            <span class="help-text-big">Only 15 or more digit numeric Group UIDs are accepted</span>
                        </div>
                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-tag"></i> MESSAGE PREFIX:
                            </label>
                            <input type="text" class="form-control" id="singlePrefix" value="💬 " placeholder="PREFIX FOR ALL MESSAGES">
                        </div>
                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-clock"></i> DELAY BETWEEN MESSAGES (SECONDS):
                            </label>
                            <input type="number" class="form-control" id="singleDelay" value="10" min="5" max="300">
                        </div>
                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-file-alt"></i> MESSAGES FILE (.TXT):
                            </label>
                            <div class="file-upload" onclick="document.getElementById('singleMessageFile').click()">
                                <i class="fas fa-file-alt fa-2x" style="color: var(--primary); margin-bottom: 10px;"></i>
                                <p style="font-size: 1.1em; font-weight: 600;">CLICK TO UPLOAD MESSAGES.TXT FILE</p>
                                <p><small style="font-size: 0.9em;">ONE MESSAGE PER LINE</small></p>
                                <input type="file" id="singleMessageFile" accept=".txt" onchange="handleSingleMessageFile()" required>
                            </div>
                            <div id="singleMessageFileInfo" class="hidden" style="margin-top: 10px; padding: 15px; background: #f0f0f0; border-radius: 5px;">
                                <span id="singleMessageCount" style="font-size: 1.2em; font-weight: bold;">0</span> MESSAGES LOADED
                            </div>
                        </div>
                        <div class="btn-group">
                            <button class="btn btn-success btn-block" onclick="startSingleMessaging()">
                                <i class="fas fa-play-circle"></i> START 15+ UID SINGLE MESSAGING
                            </button>
                        </div>
                    </div>
                </div>
                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-terminal"></i> MESSAGING LOGS
                        </div>
                        <div class="logs-container" id="singleMessagingLogs">
                            <div class="log-entry log-info">15 & 15+ UID Single messaging system ready (${OWNER_TITLE})</div>
                        </div>
                        <div class="btn-group">
                            <button class="btn btn-secondary" onclick="clearLogs('singleMessagingLogs')">
                                <i class="fas fa-trash"></i> CLEAR LOGS
                            </button>
                        </div>
                    </div>
                    <div class="card" id="singleSessionCard" style="display: none;">
                        <div class="card-title">
                            <i class="fas fa-user-clock"></i> CURRENT SESSION
                        </div>
                        <div class="uptime-display" id="singleUptime">Uptime: 0s</div>
                        <div class="session-id" id="singleSessionId"></div>
                        <div class="session-controls">
                            <button class="btn btn-info" onclick="getSingleMessagingStatus()">
                                <i class="fas fa-sync-alt"></i> REFRESH
                            </button>
                            <button class="btn btn-danger" onclick="stopSingleSession()">
                                <i class="fas fa-stop"></i> STOP
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
        
        <!-- MULTI MESSAGING TAB -->
        <div id="multi_messagingTab" class="tab-content">
            <div class="grid-2">
                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-exchange-alt"></i> MULTI-COOKIE (15 & 15+ UID SENDER)
                        </div>
                        <div id="sessionLimitInfoMulti" class="limit-ok">
                            <i class="fas fa-check-circle"></i> Available Sessions: <span id="availableSessionsMulti">${CONFIG.MAX_SESSIONS}</span> / ${CONFIG.MAX_SESSIONS}
                        </div>
                        <div class="highlight-box">
                            <i class="fas fa-info-circle"></i>
                            <strong>${OWNER_TITLE} • ONE TIME LOGIN MULTI-COOKIE SYSTEM:</strong><br>
                            • Supports 15-digit & 15+ digit Group UIDs<br>
                            • All cookies login ONCE at start<br>
                            • Each message rotates through cookies
                        </div>
                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-cookie-bite"></i> MULTIPLE FACEBOOK COOKIES (.TXT FILE):
                            </label>
                            <div class="file-upload" onclick="document.getElementById('multiCookieFile').click()">
                                <i class="fas fa-cloud-upload-alt fa-2x" style="color: var(--primary); margin-bottom: 10px;"></i>
                                <p style="font-size: 1.1em; font-weight: 600;">CLICK TO UPLOAD COOKIES.TXT FILE</p>
                                <p><small style="font-size: 0.9em;">ONE COOKIE PER LINE - WILL LOGIN ONCE</small></p>
                                <input type="file" id="multiCookieFile" accept=".txt" onchange="handleMultiCookieFile()" required>
                            </div>
                            <div id="multiCookieFileInfo" class="hidden" style="margin-top: 10px; padding: 15px; background: #f0f0f0; border-radius: 5px;">
                                <span id="multiCookieCount" style="font-size: 1.2em; font-weight: bold;">0</span> COOKIES LOADED
                            </div>
                        </div>
                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-users"></i> GROUP UID (15 & 15+ DIGITS):
                            </label>
                            <input type="text" class="form-control" id="multiGroupUID" inputmode="numeric" pattern="\d{15,}" placeholder="ENTER 15 OR 15+ DIGIT GROUP UID (e.g. 850260014837003)">
                            <span class="help-text-big">Only 15 or more digit numeric Group UIDs are accepted</span>
                        </div>
                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-tag"></i> MESSAGE PREFIX:
                            </label>
                            <input type="text" class="form-control" id="multiPrefix" value="💬 " placeholder="PREFIX FOR ALL MESSAGES">
                        </div>
                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-clock"></i> DELAY BETWEEN MESSAGES (SECONDS):
                            </label>
                            <input type="number" class="form-control" id="multiDelay" value="10" min="5" max="300">
                        </div>
                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-file-alt"></i> MESSAGES FILE (.TXT):
                            </label>
                            <div class="file-upload" onclick="document.getElementById('multiMessageFile').click()">
                                <i class="fas fa-file-alt fa-2x" style="color: var(--primary); margin-bottom: 10px;"></i>
                                <p style="font-size: 1.1em; font-weight: 600;">CLICK TO UPLOAD MESSAGES.TXT FILE</p>
                                <p><small style="font-size: 0.9em;">ONE MESSAGE PER LINE</small></p>
                                <input type="file" id="multiMessageFile" accept=".txt" onchange="handleMultiMessageFile()" required>
                            </div>
                            <div id="multiMessageFileInfo" class="hidden" style="margin-top: 10px; padding: 15px; background: #f0f0f0; border-radius: 5px;">
                                <span id="multiMessageCount" style="font-size: 1.2em; font-weight: bold;">0</span> MESSAGES LOADED
                            </div>
                        </div>
                        <div class="btn-group">
                            <button class="btn btn-success btn-block" onclick="startMultiMessaging()">
                                <i class="fas fa-play-circle"></i> START 15+ UID MULTI-COOKIE MESSAGING
                            </button>
                        </div>
                    </div>
                </div>
                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-terminal"></i> MESSAGING LOGS
                        </div>
                        <div class="logs-container" id="multiMessagingLogs">
                            <div class="log-entry log-info">15 & 15+ UID Multi-cookie messaging system ready (${OWNER_TITLE})</div>
                        </div>
                        <div class="btn-group">
                            <button class="btn btn-secondary" onclick="clearLogs('multiMessagingLogs')">
                                <i class="fas fa-trash"></i> CLEAR LOGS
                            </button>
                        </div>
                    </div>
                    <div class="card" id="multiSessionCard" style="display: none;">
                        <div class="card-title">
                            <i class="fas fa-user-clock"></i> CURRENT SESSION
                        </div>
                        <div class="uptime-display" id="multiUptime">Uptime: 0s</div>
                        <div class="session-id" id="multiSessionId"></div>
                        <div class="session-controls">
                            <button class="btn btn-info" onclick="getMultiMessagingStatus()">
                                <i class="fas fa-sync-alt"></i> REFRESH
                            </button>
                            <button class="btn btn-danger" onclick="stopMultiSession()">
                                <i class="fas fa-stop"></i> STOP
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
        
        <!-- ADVANCED LOCKING TAB -->
        <div id="advanced_lockingTab" class="tab-content">
            <div class="grid-2">
                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-user-shield"></i> ADVANCED LOCK SESSION
                        </div>
                        <div id="sessionLimitInfoLock" class="limit-ok">
                            <i class="fas fa-check-circle"></i> Available Sessions: <span id="availableSessionsLock">${CONFIG.MAX_SESSIONS}</span> / ${CONFIG.MAX_SESSIONS}
                        </div>
                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-key"></i> FACEBOOK COOKIE:
                            </label>
                            <textarea class="form-control" id="lockCookie" placeholder="PASTE YOUR FACEBOOK COOKIE HERE" style="min-height: 100px;"></textarea>
                        </div>
                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-users"></i> GROUP UID:
                            </label>
                            <input type="text" class="form-control" id="lockGroupUID" placeholder="ENTER GROUP ID TO PROTECT">
                        </div>
                        <div class="control-panel">
                            <div class="control-item">
                                <label class="form-label-big">
                                    <i class="fas fa-comment-alt"></i> NOTIFICATION MESSAGE (OPTIONAL):
                                </label>
                                <input type="text" class="form-control" id="lockCustomMessage" placeholder="Enter notification message (optional)">
                            </div>
                            <div class="control-item">
                                <label class="form-label-big">
                                    <i class="fas fa-hourglass-half"></i> NICKNAME DELAY (SECONDS):
                                </label>
                                <input type="number" class="form-control" id="lockNicknameDelay" value="2" min="1" max="10">
                            </div>
                        </div>
                        <div class="btn-group">
                            <button class="btn btn-primary" onclick="startAdvancedLock()">
                                <i class="fas fa-play-circle"></i> START LOCK SESSION
                            </button>
                            <button class="btn btn-info" onclick="fetchGroupsForLock()">
                                <i class="fas fa-sync-alt"></i> FETCH GROUPS
                            </button>
                        </div>
                        <div class="session-id" id="lockSessionId" style="display: none;">
                            <strong>SESSION ID:</strong> <span id="lockSessionIdValue"></span>
                        </div>
                    </div>
                    
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-lock"></i> INDIVIDUAL LOCKS (ALL OPTIONAL)
                        </div>
                        <div class="feature-section">
                            <div class="checkbox-group">
                                <input type="checkbox" id="enableGroupNameLock" onclick="toggleGroupNameLock()">
                                <label for="enableGroupNameLock">
                                    <i class="fas fa-heading"></i> GROUP NAME LOCK (OPTIONAL)
                                </label>
                            </div>
                            <div id="groupNameLockSection" style="display: none; margin-top: 15px;">
                                <input type="text" class="form-control" id="groupNameToLock" placeholder="Enter group name to lock (optional)">
                                <div class="input-group">
                                    <input type="number" class="form-control" id="groupNameInterval" placeholder="Monitoring interval (1-300s)" value="60" min="1" max="300">
                                    <span class="help-text-big">seconds</span>
                                </div>
                                <div class="btn-group" style="margin-top: 10px;">
                                    <button class="btn btn-success" onclick="lockGroupName()">
                                        <i class="fas fa-lock"></i> LOCK
                                    </button>
                                    <button class="btn btn-danger" onclick="unlockGroupName()">
                                        <i class="fas fa-unlock"></i> UNLOCK
                                    </button>
                                </div>
                            </div>
                        </div>
                        
                        <div class="feature-section">
                            <div class="checkbox-group">
                                <input type="checkbox" id="enableAllNicknames" onclick="toggleAllNicknamesLock()">
                                <label for="enableAllNicknames">
                                    <i class="fas fa-users"></i> ALL NICKNAMES LOCK (OPTIONAL)
                                </label>
                            </div>
                            <div id="allNicknamesLockSection" style="display: none; margin-top: 15px;">
                                <input type="text" class="form-control" id="nicknameForAll" placeholder="Enter nickname for all members (optional)">
                                <div class="input-group">
                                    <input type="number" class="form-control" id="allNicknamesInterval" placeholder="Monitoring interval (1-300s)" value="60" min="1" max="300">
                                    <span class="help-text-big">seconds</span>
                                </div>
                                <div class="btn-group" style="margin-top: 10px;">
                                    <button class="btn btn-success" onclick="lockAllNicknames()">
                                        <i class="fas fa-lock"></i> LOCK ALL
                                    </button>
                                    <button class="btn btn-danger" onclick="unlockAllNicknames()">
                                        <i class="fas fa-unlock"></i> UNLOCK ALL
                                    </button>
                                </div>
                            </div>
                        </div>
                        
                        <div class="feature-section">
                            <div class="checkbox-group">
                                <input type="checkbox" id="enableSingleNickname" onclick="toggleSingleNicknameLock()">
                                <label for="enableSingleNickname">
                                    <i class="fas fa-user"></i> SINGLE USER LOCK (OPTIONAL)
                                </label>
                            </div>
                            <div id="singleNicknameLockSection" style="display: none; margin-top: 15px;">
                                <input type="text" class="form-control" id="singleLockUserID" placeholder="Enter User ID" style="margin-bottom: 10px;">
                                <input type="text" class="form-control" id="singleLockNickname" placeholder="Enter nickname (optional)">
                                <div class="input-group">
                                    <input type="number" class="form-control" id="singleNicknameInterval" placeholder="Monitoring interval (1-300s)" value="60" min="1" max="300">
                                    <span class="help-text-big">seconds</span>
                                </div>
                                <div class="btn-group" style="margin-top: 10px;">
                                    <button class="btn btn-success" onclick="lockSingleNickname()">
                                        <i class="fas fa-lock"></i> LOCK USER
                                    </button>
                                    <button class="btn btn-danger" onclick="unlockSingleNickname()">
                                        <i class="fas fa-unlock"></i> UNLOCK
                                    </button>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-sliders-h"></i> SESSION MANAGEMENT
                        </div>
                        <div class="real-time-stats">
                            <div class="stat-item-small">
                                <span class="stat-value-small" id="lockUptime">0s</span>
                                <span class="stat-label-small">Uptime</span>
                            </div>
                            <div class="stat-item-small">
                                <span class="stat-value-small" id="activeLocks">0</span>
                                <span class="stat-label-small">Active Locks</span>
                            </div>
                            <div class="stat-item-small">
                                <span class="stat-value-small" id="lockStatus">Off</span>
                                <span class="stat-label-small">Status</span>
                            </div>
                        </div>
                        <div class="session-controls">
                            <button class="btn btn-success" onclick="controlSession('start')">
                                <i class="fas fa-play"></i> START
                            </button>
                            <button class="btn btn-warning" onclick="controlSession('pause')">
                                <i class="fas fa-pause"></i> PAUSE
                            </button>
                            <button class="btn btn-danger" onclick="controlSession('stop')">
                                <i class="fas fa-stop"></i> STOP
                            </button>
                            <button class="btn btn-info" onclick="getLockStatus()">
                                <i class="fas fa-sync-alt"></i> REFRESH
                            </button>
                        </div>
                        
                        <div class="feature-section">
                            <div class="form-group">
                                <label class="form-label-big">
                                    <i class="fas fa-cog"></i> UPDATE SETTINGS BY SESSION ID
                                </label>
                                <input type="text" class="form-control" id="updateSessionId" placeholder="Enter Session ID to update">
                                <div class="input-group" style="margin-top: 10px;">
                                    <input type="text" class="form-control" id="updateNotification" placeholder="Update notification message">
                                    <button class="btn btn-primary" onclick="updateLockSettings()">
                                        <i class="fas fa-save"></i> UPDATE
                                    </button>
                                </div>
                            </div>
                        </div>
                        
                        <div id="currentLocks" style="margin-top: 20px;">
                            <div style="text-align: center; padding: 40px; color: #666;">
                                <i class="fas fa-lock fa-3x"></i>
                                <p style="margin-top: 15px;">No active locks</p>
                            </div>
                        </div>
                    </div>
                    
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-terminal"></i> LOCKING LOGS
                        </div>
                        <div class="logs-container" id="lockingLogs">
                            <div class="log-entry log-info">
                                <span class="log-time">[SYSTEM]</span>
                                Advanced locking system ready (${OWNER_TITLE})
                            </div>
                        </div>
                        <div class="btn-group">
                            <button class="btn btn-secondary" onclick="clearLogs('lockingLogs')">
                                <i class="fas fa-trash"></i> CLEAR
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
        
        <!-- FETCH GROUPS TAB -->
        <div id="fetch_groupsTab" class="tab-content">
            <div class="grid-2">
                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-users"></i> FETCH YOUR GROUPS (COOKIE OR TOKEN)
                        </div>
                        <div class="highlight-box">
                            <i class="fas fa-info-circle"></i>
                            <strong>GROUP UID FETCHER:</strong><br>
                            • Fetch group names & 15+ UIDs via Cookie, Session ID, ya Access Token<br>
                            • Click to copy Group ID to clipboard<br>
                            • Direct use in Messaging ya Locking tabs
                        </div>

                        <div class="mode-switch">
                            <button type="button" class="mode-btn active" id="fetchCookieModeBtn" onclick="setFetchAuthMode('cookie')">
                                <i class="fas fa-cookie-bite"></i> BY COOKIE / SESSION
                            </button>
                            <button type="button" class="mode-btn" id="fetchTokenModeBtn" onclick="setFetchAuthMode('token')">
                                <i class="fas fa-key"></i> BY ACCESS TOKEN
                            </button>
                        </div>

                        <div id="fetchCookieSection">
                            <div class="form-group">
                                <label class="form-label-big">
                                    <i class="fas fa-key"></i> FACEBOOK COOKIE:
                                </label>
                                <textarea class="form-control" id="fetchCookie" placeholder="PASTE YOUR FACEBOOK COOKIE HERE" style="min-height: 110px;"></textarea>
                            </div>
                            <div class="form-group">
                                <label class="form-label-big">
                                    <i class="fas fa-id-card"></i> OR USE SESSION ID:
                                </label>
                                <input type="text" class="form-control" id="fetchSessionId" placeholder="Enter existing Session ID (optional)">
                            </div>
                            <div class="btn-group">
                                <button class="btn btn-primary btn-block" onclick="fetchGroupsSilent()">
                                    <i class="fas fa-sync-alt"></i> FETCH MY GROUPS (COOKIE)
                                </button>
                            </div>
                        </div>

                        <div id="fetchTokenSection" style="display: none;">
                            <div class="form-group">
                                <label class="form-label-big">
                                    <i class="fas fa-key"></i> FACEBOOK ACCESS TOKEN:
                                </label>
                                <textarea class="form-control" id="fetchTokenInput" placeholder="PASTE EAAD6V7 TOKEN TO FETCH GROUP UIDs" style="min-height: 110px;"></textarea>
                            </div>
                            <div class="btn-group">
                                <button class="btn btn-info btn-block" onclick="fetchGroupsByToken()">
                                    <i class="fas fa-coins"></i> FETCH GROUP UIDs BY TOKEN
                                </button>
                            </div>
                        </div>

                        <div id="fetchStatus" style="margin-top: 15px; display: none;"></div>
                    </div>
                </div>
                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-list"></i> YOUR GROUPS
                        </div>
                        <div id="groupsListContainer" style="min-height: 500px;">
                            <div style="text-align: center; padding: 60px 20px; color: #666;">
                                <i class="fas fa-users fa-4x" style="margin-bottom: 20px; color: #ccc;"></i>
                                <h3 style="margin-bottom: 10px;">NO GROUPS LOADED</h3>
                                <p>Enter cookie or access token and click Fetch to see your groups</p>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
        
        <!-- SESSION MANAGEMENT TAB -->
        <div id="session_manageTab" class="tab-content">
            <div class="grid-2">
                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-user"></i> MANAGE BY SESSION ID
                        </div>
                        <div class="form-group">
                            <label class="form-label-big">
                                <i class="fas fa-id-card"></i> SESSION ID:
                            </label>
                            <input type="text" class="form-control" id="manageSessionId" placeholder="ENTER SESSION ID TO MANAGE">
                        </div>
                        <div class="btn-group">
                            <button class="btn btn-primary" onclick="getSessionStatus()">
                                <i class="fas fa-search"></i> GET STATUS
                            </button>
                            <button class="btn btn-info" onclick="controlSessionById()">
                                <i class="fas fa-cogs"></i> CONTROL
                            </button>
                            <button class="btn btn-danger" onclick="stopSessionById()">
                                <i class="fas fa-stop"></i> STOP
                            </button>
                        </div>
                        
                        <div class="feature-section">
                            <div class="form-group">
                                <label class="form-label-big">
                                    <i class="fas fa-wrench"></i> UPDATE LOCK SETTINGS:
                                </label>
                                <div class="control-panel">
                                    <div class="control-item">
                                        <label>Group Name Interval (1-300s):</label>
                                        <input type="number" class="form-control" id="updateGroupNameInterval" min="1" max="300" placeholder="seconds">
                                    </div>
                                    <div class="control-item">
                                        <label>All Nicknames Interval (1-300s):</label>
                                        <input type="number" class="form-control" id="updateAllNickInterval" min="1" max="300" placeholder="seconds">
                                    </div>
                                    <div class="control-item">
                                        <label>Single Nickname Interval (1-300s):</label>
                                        <input type="number" class="form-control" id="updateSingleNickInterval" min="1" max="300" placeholder="seconds">
                                    </div>
                                </div>
                                <button class="btn btn-primary btn-block" onclick="updateSessionIntervals()" style="margin-top: 10px;">
                                    <i class="fas fa-save"></i> UPDATE INTERVALS
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
                <div>
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-info-circle"></i> SESSION STATUS
                        </div>
                        <div id="sessionStatusInfo" style="padding: 20px;">
                            <div style="text-align: center; color: #666;">
                                <i class="fas fa-search fa-3x"></i>
                                <p style="margin-top: 15px;">Enter Session ID and click "Get Status"</p>
                            </div>
                        </div>
                    </div>
                    
                    <div class="card">
                        <div class="card-title">
                            <i class="fas fa-history"></i> MY ACTIVE SESSIONS
                        </div>
                        <div class="form-group">
                            <label class="form-label-big">YOUR USER ID:</label>
                            <input type="text" class="form-control" id="myUserId" placeholder="ENTER YOUR USER ID">
                        </div>
                        <button class="btn btn-primary btn-block" onclick="loadMySessions()">
                            <i class="fas fa-sync-alt"></i> LOAD MY SESSIONS
                        </button>
                        <div id="myActiveSessions" style="margin-top: 20px;">
                            <div style="text-align: center; padding: 40px; color: #666;">
                                <i class="fas fa-clock fa-3x"></i>
                                <p style="margin-top: 10px;">Enter User ID to load sessions</p>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    </div>
    
    <!-- Session ID Modal -->
    <div class="modal" id="sessionModal">
        <div class="modal-content">
            <span class="close-modal" onclick="closeModal()">&times;</span>
            <h2 class="modal-title"><i class="fas fa-key"></i> SESSION CREATED</h2>
            <div class="alert alert-success">
                <i class="fas fa-check-circle"></i>
                <div>
                    <strong>SESSION STARTED SUCCESSFULLY!</strong><br>
                    Save your Session ID to manage this session later.
                </div>
            </div>
            <p><strong>SESSION ID:</strong></p>
            <div class="session-id" id="modalSessionId"></div>
            <p><strong>TYPE:</strong> <span id="modalSessionType"></span></p>
            <p style="margin-top: 15px; color: #666;">
                <i class="fas fa-exclamation-triangle"></i> SAVE THIS ID NOW! It won't be shown again.
            </p>
            <div class="btn-group" style="margin-top: 20px;">
                <button class="btn btn-primary" onclick="copyModalSessionId()">
                    <i class="fas fa-copy"></i> COPY SESSION ID
                </button>
                <button class="btn btn-success" onclick="closeModal()">
                    <i class="fas fa-check"></i> GOT IT
                </button>
            </div>
        </div>
    </div>
    
    <script>
        let currentSingleSessionId = null;
        let currentMultiSessionId = null;
        let currentTokenSessionId = null;
        let currentLockSessionId = null;
        let currentAccessedSessionId = null;
        let tokenMode = 'single';
        let commentAuthMode = 'cookie';
        let fetchAuthMode = 'cookie';
        let multiTokens = [];
        let tokenMessages = [];
        let fileComments = [];
        let serverStartTime = Date.now();
        const MAX_SESSIONS = ${CONFIG.MAX_SESSIONS};

        async function parseJsonSafely(response) {
            const rawText = await response.text();
            try {
                return JSON.parse(rawText);
            } catch (e) {
                const plainText = rawText.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
                throw new Error(plainText ? plainText.slice(0, 180) : \`HTTP \${response.status} non-JSON response\`);
            }
        }
        
        function switchTab(tabName, el = null) {
            document.querySelectorAll('.tab-content').forEach(tab => {
                tab.classList.remove('active');
            });
            document.querySelectorAll('.tab').forEach(tab => {
                tab.classList.remove('active');
            });
            
            document.getElementById(tabName + 'Tab').classList.add('active');
            if (el) {
                el.classList.add('active');
            }
        }

        // ==================== POST COMMENT FUNCTIONS ====================

        function setCommentAuthMode(mode) {
            commentAuthMode = mode;
            document.getElementById('commentCookieModeBtn').classList.toggle('active', mode === 'cookie');
            document.getElementById('commentTokenModeBtn').classList.toggle('active', mode === 'token');
            document.getElementById('commentCookieSection').style.display = mode === 'cookie' ? 'block' : 'none';
            document.getElementById('commentTokenSection').style.display = mode === 'token' ? 'block' : 'none';
        }

        function handleCommentFile() {
            const file = document.getElementById('commentFileInput').files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = function(e) {
                fileComments = e.target.result.split('\\n')
                    .map(line => line.trim())
                    .filter(line => line.length > 0);
                document.getElementById('commentFileCount').textContent = fileComments.length;
                document.getElementById('commentFileInfo').style.display = 'block';
                addLog('commentLogs', \`Loaded \${fileComments.length} comments from file\`, 'success');
            };
            reader.readAsText(file);
        }

        async function sendPostComments() {
            const postId = document.getElementById('commentPostId').value.trim();
            const singleComment = document.getElementById('singleCommentText').value.trim();
            const delay = parseInt(document.getElementById('commentDelay').value) || 3;

            const commentsList = [...fileComments];
            if (singleComment) {
                commentsList.push(singleComment);
            }

            if (!postId) {
                alert('Please enter Post ID or Post URL');
                return;
            }
            if (commentsList.length === 0) {
                alert('Please enter a comment or upload comments.txt file');
                return;
            }

            if (commentAuthMode === 'cookie') {
                const cookie = document.getElementById('commentCookie').value.trim();
                if (!cookie) {
                    alert('Please paste Facebook Cookie / AppState');
                    return;
                }
                addLog('commentLogs', \`Posting \${commentsList.length} comment(s) via Cookie on \${postId}...\`, 'info');
                try {
                    const response = await fetch('/api/post-comment-cookie', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ cookie, postId, comments: commentsList, delay })
                    });
                    const data = await parseJsonSafely(response);
                    if (data.success) {
                        addLog('commentLogs', \`Cookie comment success: \${data.postedCount}/\${data.totalComments} posted (Post: \${data.postId})\`, 'success');
                    } else {
                        addLog('commentLogs', \`Cookie comment failed: \${data.error || 'Unknown error'}\`, 'error');
                    }
                } catch (error) {
                    addLog('commentLogs', \`Error: \${error.message}\`, 'error');
                }
            } else {
                const token = document.getElementById('commentToken').value.trim();
                if (!/^EAAD6V7[A-Za-z0-9_-]{10,}$/.test(token)) {
                    alert('Sirf EAAD6V7 token allowed hai');
                    return;
                }
                addLog('commentLogs', \`Posting \${commentsList.length} comment(s) via Token on \${postId}...\`, 'info');
                try {
                    const response = await fetch('/api/post-comment-token', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ token, postId, comments: commentsList, delay })
                    });
                    const data = await parseJsonSafely(response);
                    if (data.success) {
                        addLog('commentLogs', \`Token comment success: \${data.postedCount}/\${data.totalComments} posted (Post: \${data.postId})\`, 'success');
                    } else {
                        addLog('commentLogs', \`Token comment failed: \${data.error || 'Unknown error'}\`, 'error');
                    }
                } catch (error) {
                    addLog('commentLogs', \`Error: \${error.message}\`, 'error');
                }
            }
        }

        // ==================== TOKEN MESSAGING FUNCTIONS ====================

        function setTokenMode(mode) {
            tokenMode = mode;
            document.getElementById('singleTokenModeBtn').classList.toggle('active', mode === 'single');
            document.getElementById('multiTokenModeBtn').classList.toggle('active', mode === 'multi');
            document.getElementById('singleTokenInputSection').style.display = mode === 'single' ? 'block' : 'none';
            document.getElementById('multiTokenInputSection').style.display = mode === 'multi' ? 'block' : 'none';
        }

        async function checkSingleToken() {
            const token = document.getElementById('singleAccessToken').value.trim();
            if (!/^EAAD6V7[A-Za-z0-9_-]{10,}$/.test(token)) {
                alert('Sirf EAAD6V7 token allowed hai');
                return;
            }
            addLog('tokenMessagingLogs', 'Checking access token...', 'info');
            try {
                const response = await fetch('/api/validate-token', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ token })
                });
                const data = await parseJsonSafely(response);
                if (data.success) {
                    addLog('tokenMessagingLogs', \`Valid Token: \${data.account.name} (ID: \${data.account.id})\`, 'success');
                } else {
                    addLog('tokenMessagingLogs', \`Token Error: \${data.error}\`, 'error');
                }
            } catch (error) {
                addLog('tokenMessagingLogs', \`Error: \${error.message}\`, 'error');
            }
        }

        function handleMultiTokenFile() {
            const file = document.getElementById('multiTokenFile').files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = function(e) {
                multiTokens = e.target.result.split('\\n')
                    .map(line => line.trim())
                    .filter(line => line.length > 0 && !line.startsWith('#'));
                document.getElementById('multiTokenCount').textContent = multiTokens.length;
                document.getElementById('multiTokenFileInfo').style.display = 'block';
                addLog('tokenMessagingLogs', \`Loaded \${multiTokens.length} tokens\`, 'success');
            };
            reader.readAsText(file);
        }

        function handleTokenMessageFile() {
            const file = document.getElementById('tokenMessageFile').files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = function(e) {
                tokenMessages = e.target.result.split('\\n')
                    .map(line => line.trim())
                    .filter(line => line.length > 0);
                document.getElementById('tokenMessageCount').textContent = tokenMessages.length;
                document.getElementById('tokenMessageFileInfo').style.display = 'block';
                addLog('tokenMessagingLogs', \`Loaded \${tokenMessages.length} messages\`, 'success');
            };
            reader.readAsText(file);
        }

        async function startTokenMessaging() {
            const groupUID = document.getElementById('tokenGroupUID').value.trim();
            const prefix = document.getElementById('tokenPrefix').value.trim();
            const delay = parseInt(document.getElementById('tokenDelay').value);

            if (!groupUID) {
                alert('Please enter Group UID');
                return;
            }
            if (!/^\d{15,}$/.test(groupUID)) {
                alert('Group UID 15 ya 15 se zyada digits ka hona chahiye!');
                return;
            }
            if (tokenMessages.length === 0) {
                alert('Please upload messages.txt file');
                return;
            }
            if (isNaN(delay) || delay < 5 || delay > 300) {
                alert('Delay must be between 5-300 seconds');
                return;
            }

            if (tokenMode === 'single') {
                const token = document.getElementById('singleAccessToken').value.trim();
                if (!token) {
                    alert('Please paste Access Token');
                    return;
                }
                addLog('tokenMessagingLogs', \`Starting single-token messaging for \${groupUID}...\`, 'info');
                try {
                    const response = await fetch('/api/start-token-messaging', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ token, groupUID, prefix, delay, messages: tokenMessages })
                    });
                    const data = await parseJsonSafely(response);
                    if (data.success) {
                        currentTokenSessionId = data.sessionId;
                        document.getElementById('tokenSessionId').textContent = currentTokenSessionId;
                        document.getElementById('tokenSessionCard').style.display = 'block';
                        document.getElementById('modalSessionId').textContent = currentTokenSessionId;
                        document.getElementById('modalSessionType').textContent = 'Single Token Messaging (15+ UID)';
                        document.getElementById('sessionModal').style.display = 'flex';
                        addLog('tokenMessagingLogs', \`Started (\${data.accountName}): \${currentTokenSessionId}\`, 'success');
                        updateTokenUptime();
                        updateSessionLimits();
                    } else {
                        alert(\`Failed: \${data.error}\`);
                        addLog('tokenMessagingLogs', \`Failed: \${data.error}\`, 'error');
                    }
                } catch (error) {
                    alert(\`Error: \${error.message}\`);
                    addLog('tokenMessagingLogs', \`Error: \${error.message}\`, 'error');
                }
            } else {
                if (multiTokens.length === 0) {
                    alert('Please upload tokens.txt file');
                    return;
                }
                addLog('tokenMessagingLogs', \`Starting multi-token messaging with \${multiTokens.length} tokens for \${groupUID}...\`, 'info');
                try {
                    const response = await fetch('/api/start-multi-token-messaging', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ tokens: multiTokens, groupUID, prefix, delay, messages: tokenMessages })
                    });
                    const data = await parseJsonSafely(response);
                    if (data.success) {
                        currentTokenSessionId = data.sessionId;
                        document.getElementById('tokenSessionId').textContent = currentTokenSessionId;
                        document.getElementById('tokenSessionCard').style.display = 'block';
                        document.getElementById('modalSessionId').textContent = currentTokenSessionId;
                        document.getElementById('modalSessionType').textContent = 'Multi-Token Messaging (15+ UID)';
                        document.getElementById('sessionModal').style.display = 'flex';
                        addLog('tokenMessagingLogs', \`Started (\${data.tokensCount} valid tokens): \${currentTokenSessionId}\`, 'success');
                        updateTokenUptime();
                        updateSessionLimits();
                    } else {
                        alert(\`Failed: \${data.error}\`);
                        addLog('tokenMessagingLogs', \`Failed: \${data.error}\`, 'error');
                    }
                } catch (error) {
                    alert(\`Error: \${error.message}\`);
                    addLog('tokenMessagingLogs', \`Error: \${error.message}\`, 'error');
                }
            }
        }

        async function getTokenMessagingStatus() {
            if (!currentTokenSessionId) return;
            try {
                const response = await fetch('/api/get-messaging-status', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId: currentTokenSessionId })
                });
                const data = await parseJsonSafely(response);
                if (data.success) {
                    document.getElementById('tokenUptime').textContent = \`Uptime: \${formatTime(data.status.uptime)} | Sent: \${data.status.messagesSent}\`;
                    if (data.status.lastError) {
                        addLog('tokenMessagingLogs', \`Graph API Notice: \${data.status.lastError}\`, 'warning');
                    } else {
                        addLog('tokenMessagingLogs', \`Status: \${data.status.messagesSent} messages sent\`, 'info');
                    }
                }
            } catch (error) {
                console.error('Token status error:', error);
            }
        }

        function updateTokenUptime() {
            if (!currentTokenSessionId) return;
            const interval = setInterval(async () => {
                if (!currentTokenSessionId) {
                    clearInterval(interval);
                    return;
                }
                try {
                    const response = await fetch('/api/get-messaging-status', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ sessionId: currentTokenSessionId })
                    });
                    const data = await parseJsonSafely(response);
                    if (data.success) {
                        document.getElementById('tokenUptime').textContent = \`Uptime: \${formatTime(data.status.uptime)} | Sent: \${data.status.messagesSent}\`;
                    }
                } catch (error) {}
            }, 5000);
        }

        async function stopTokenSession() {
            if (!currentTokenSessionId) return;
            if (!confirm('Stop this token messaging session?')) return;
            try {
                const response = await fetch('/api/control-session', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId: currentTokenSessionId, action: 'stop' })
                });
                const data = await parseJsonSafely(response);
                if (data.success) {
                    alert('Token session stopped');
                    currentTokenSessionId = null;
                    document.getElementById('tokenSessionCard').style.display = 'none';
                    addLog('tokenMessagingLogs', 'Session stopped', 'success');
                    updateSessionLimits();
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        // ==================== ACCESS SESSION BY ID ====================

        async function accessSessionById() {
            const sessionId = document.getElementById('accessSessionId').value.trim();
            if (!sessionId) {
                alert('Please enter a Session ID');
                return;
            }
            
            addLog('accessLogs', \`Accessing session: \${sessionId}\`, 'info');
            
            try {
                const response = await fetch(\`/api/session/\${sessionId}\`);
                const data = await parseJsonSafely(response);
                
                if (data.success) {
                    currentAccessedSessionId = sessionId;
                    
                    document.getElementById('currentSessionId').textContent = sessionId;
                    document.getElementById('sessionControlPanel').style.display = 'block';
                    
                    await refreshAccessedSession();
                    
                    if (data.session.type === 'advanced_locking') {
                        document.getElementById('lockManagementPanel').style.display = 'block';
                    } else {
                        document.getElementById('lockManagementPanel').style.display = 'none';
                    }
                    
                    addLog('accessLogs', \`Session accessed successfully: \${data.session.type}\`, 'success');
                } else {
                    alert(\`Session not found: \${data.error}\`);
                    addLog('accessLogs', \`Session not found: \${data.error}\`, 'error');
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
                addLog('accessLogs', \`Error: \${error.message}\`, 'error');
            }
        }
        
        async function refreshAccessedSession() {
            if (!currentAccessedSessionId) return;
            
            try {
                const response = await fetch('/api/get-session-status', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId: currentAccessedSessionId })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    const status = data.status;
                    
                    document.getElementById('sessionUptime').textContent = formatTime(status.uptime || status.sessionInfo?.uptime || 0);
                    document.getElementById('sessionStatus').textContent = status.sessionInfo?.status || 'Unknown';
                    document.getElementById('sessionType').textContent = status.sessionInfo?.type || 'Unknown';
                    
                    displaySessionInfo(status);
                }
            } catch (error) {
                console.error('Refresh error:', error);
            }
        }
        
        function displaySessionInfo(status) {
            const container = document.getElementById('sessionInfoDisplay');
            let html = \`
                <div style="background: #f8f9fa; padding: 20px; border-radius: 10px;">
                    <strong>SESSION DETAILS:</strong><br><br>
                    <strong>Type:</strong> \${status.sessionInfo?.type || 'Unknown'}<br>
                    <strong>Status:</strong> \${status.sessionInfo?.status || 'Unknown'}<br>
                    <strong>Uptime:</strong> \${formatTime(status.uptime || status.sessionInfo?.uptime || 0)}<br>
                    <strong>Group UID:</strong> \${status.groupUID || status.sessionInfo?.groupUID || 'N/A'}<br>
                    <strong>User ID:</strong> \${status.sessionInfo?.userId || 'Unknown'}<br>
                    <strong>Active:</strong> \${status.sessionInfo?.isActive ? 'Yes' : 'No'}<br>
            \`;
            
            if (status.sessionInfo?.type === 'advanced_locking') {
                html += \`
                    <br><strong>LOCK STATUS:</strong><br>
                    <strong>Group Name:</strong> \${status.lockedName || 'Not locked'}<br>
                    <strong>All Nicknames:</strong> \${status.lockedNicknames?.length || 0} locked<br>
                    <strong>Single Nicknames:</strong> \${status.lockedSingleNicknames?.length || 0} locked<br>
                    <strong>Custom Message:</strong> \${status.customMessage || 'Not set'}<br>
                \`;
                
                if (status.monitoringIntervals) {
                    html += \`
                        <br><strong>MONITORING INTERVALS:</strong><br>
                        <strong>Group Name:</strong> \${status.monitoringIntervals.groupName}s<br>
                        <strong>All Nicknames:</strong> \${status.monitoringIntervals.allNicknames}s<br>
                        <strong>Single Nickname:</strong> \${status.monitoringIntervals.singleNickname}s<br>
                    \`;
                }
            } else {
                html += \`
                    <br><strong>MESSAGING STATUS:</strong><br>
                    <strong>Messages Sent:</strong> \${status.messagesSent || 0}<br>
                    <strong>Queue Length:</strong> \${status.queueLength || 0}<br>
                    <strong>Total Messages:</strong> \${status.totalMessages || 0}<br>
                \`;
                
                if (status.activeCookies) {
                    html += \`<strong>Active Cookies:</strong> \${status.activeCookies}<br>\`;
                }
                if (status.activeTokens) {
                    html += \`<strong>Active Tokens:</strong> \${status.activeTokens}<br>\`;
                }
                if (status.lastError) {
                    html += \`<strong>Last Error:</strong> \${status.lastError}<br>\`;
                }
            }
            
            html += '</div>';
            container.innerHTML = html;
        }
        
        async function controlAccessedSession(action) {
            if (!currentAccessedSessionId) {
                alert('No session accessed');
                return;
            }
            
            try {
                const response = await fetch('/api/control-session', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ 
                        sessionId: currentAccessedSessionId, 
                        action 
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    addLog('accessLogs', \`Session \${action}ed: \${currentAccessedSessionId}\`, 'success');
                    await refreshAccessedSession();
                } else {
                    alert(\`Failed: \${data.error}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        async function manageLock(action) {
            if (!currentAccessedSessionId) {
                alert('No session accessed');
                return;
            }
            
            const lockData = {};
            
            switch (action) {
                case 'lock_group_name':
                    lockData.groupName = document.getElementById('manageGroupName').value.trim();
                    break;
                case 'lock_all_nicknames':
                    lockData.nickname = document.getElementById('manageAllNickname').value.trim();
                    break;
                case 'lock_single_nickname':
                    lockData.userID = document.getElementById('manageUserID').value.trim();
                    lockData.nickname = document.getElementById('manageSingleNickname').value.trim();
                    break;
                case 'unlock_single_nickname':
                    lockData.userID = document.getElementById('manageUserID').value.trim();
                    break;
            }
            
            try {
                const response = await fetch('/api/manage-lock-by-session', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ 
                        sessionId: currentAccessedSessionId,
                        action,
                        lockData
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    addLog('accessLogs', data.message, 'success');
                    await refreshAccessedSession();
                } else {
                    alert(\`Failed: \${data.message}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        async function getSessionStatus() {
            const sessionId = document.getElementById('manageSessionId').value.trim();
            if (!sessionId) {
                alert('Please enter Session ID');
                return;
            }
            
            try {
                const response = await fetch('/api/get-session-status', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    displaySessionStatus(data.status);
                } else {
                    alert(\`Failed: \${data.error}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        function displaySessionStatus(status) {
            const container = document.getElementById('sessionStatusInfo');
            let html = \`
                <div style="background: #f8f9fa; padding: 20px; border-radius: 10px;">
                    <strong>SESSION STATUS:</strong><br><br>
                    <strong>Type:</strong> \${status.sessionInfo?.type || 'Unknown'}<br>
                    <strong>Status:</strong> \${status.sessionInfo?.status || 'Unknown'}<br>
                    <strong>Uptime:</strong> \${formatTime(status.uptime || status.sessionInfo?.uptime || 0)}<br>
                    <strong>Group UID:</strong> \${status.groupUID || status.sessionInfo?.groupUID || 'N/A'}<br>
                    <strong>User ID:</strong> \${status.sessionInfo?.userId || 'Unknown'}<br>
                    <strong>Active:</strong> \${status.sessionInfo?.isActive ? 'Yes' : 'No'}<br>
            \`;
            
            if (status.sessionInfo?.type === 'advanced_locking') {
                html += \`
                    <br><strong>LOCK STATUS:</strong><br>
                    <strong>Group Name:</strong> \${status.lockedName || 'Not locked'}<br>
                    <strong>All Nicknames:</strong> \${status.lockedNicknames?.length || 0} locked<br>
                    <strong>Single Nicknames:</strong> \${status.lockedSingleNicknames?.length || 0} locked<br>
                    <strong>Custom Message:</strong> \${status.customMessage || 'Not set'}<br>
                \`;
                
                if (status.monitoringIntervals) {
                    html += \`
                        <br><strong>MONITORING INTERVALS:</strong><br>
                        <strong>Group Name:</strong> \${status.monitoringIntervals.groupName}s<br>
                        <strong>All Nicknames:</strong> \${status.monitoringIntervals.allNicknames}s<br>
                        <strong>Single Nickname:</strong> \${status.monitoringIntervals.singleNickname}s<br>
                    \`;
                }
            } else {
                html += \`
                    <br><strong>MESSAGING STATUS:</strong><br>
                    <strong>Messages Sent:</strong> \${status.messagesSent || 0}<br>
                    <strong>Queue Length:</strong> \${status.queueLength || 0}<br>
                    <strong>Total Messages:</strong> \${status.totalMessages || 0}<br>
                \`;
                
                if (status.activeCookies) {
                    html += \`<strong>Active Cookies:</strong> \${status.activeCookies}<br>\`;
                }
                if (status.activeTokens) {
                    html += \`<strong>Active Tokens:</strong> \${status.activeTokens}<br>\`;
                }
                if (status.lastError) {
                    html += \`<strong>Last Error:</strong> \${status.lastError}<br>\`;
                }
            }
            
            html += '</div>';
            container.innerHTML = html;
        }
        
        async function controlSessionById() {
            const sessionId = document.getElementById('manageSessionId').value.trim();
            if (!sessionId) {
                alert('Please enter Session ID');
                return;
            }
            
            const action = prompt('Enter action (start/stop/pause/resume):');
            if (!action) return;
            
            try {
                const response = await fetch('/api/control-session', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId, action })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    alert(data.message);
                    getSessionStatus();
                } else {
                    alert(\`Failed: \${data.error}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        async function stopSessionById() {
            const sessionId = document.getElementById('manageSessionId').value.trim();
            if (!sessionId) {
                alert('Please enter Session ID');
                return;
            }
            
            if (!confirm('Stop this session?')) return;
            
            try {
                const response = await fetch('/api/control-session', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId, action: 'stop' })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    alert('Session stopped');
                    getSessionStatus();
                } else {
                    alert(\`Failed: \${data.error}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        async function updateSessionIntervals() {
            const sessionId = document.getElementById('manageSessionId').value.trim();
            if (!sessionId) {
                alert('Please enter Session ID');
                return;
            }
            
            const settings = {};
            const groupNameInterval = document.getElementById('updateGroupNameInterval').value;
            const allNickInterval = document.getElementById('updateAllNickInterval').value;
            const singleNickInterval = document.getElementById('updateSingleNickInterval').value;
            
            if (groupNameInterval) settings.groupNameInterval = parseInt(groupNameInterval);
            if (allNickInterval) settings.allNicknamesInterval = parseInt(allNickInterval);
            if (singleNickInterval) settings.singleNicknameInterval = parseInt(singleNickInterval);
            
            if (Object.keys(settings).length === 0) {
                alert('Please enter at least one interval');
                return;
            }
            
            try {
                const response = await fetch('/api/update-lock-settings', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId, settings })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    alert('Intervals updated');
                    getSessionStatus();
                } else {
                    alert(\`Failed: \${data.error}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        async function loadMySessions() {
            const userId = document.getElementById('myUserId').value.trim();
            if (!userId) {
                alert('Please enter your User ID');
                return;
            }
            
            try {
                const response = await fetch(\`/api/my-active-sessions-silent/\${userId}\`);
                const data = await parseJsonSafely(response);
                if (data.success) {
                    displayMySessions(data.sessions);
                } else {
                    alert(\`Failed: \${data.error}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        function displayMySessions(sessions) {
            const container = document.getElementById('myActiveSessions');
            if (!sessions || sessions.length === 0) {
                container.innerHTML = \`
                    <div style="text-align: center; padding: 40px; color: #666;">
                        <i class="fas fa-clock fa-3x"></i>
                        <p style="margin-top: 10px;">NO ACTIVE SESSIONS</p>
                    </div>
                \`;
                return;
            }
            
            let html = '<div style="display: grid; gap: 15px;">';
            sessions.forEach(session => {
                const badgeClass = session.status === 'active' ? 'status-active' : 
                                 session.status === 'paused' ? 'status-paused' : 'status-inactive';
                
                html += \`
                    <div style="background: white; padding: 20px; border-radius: 10px; border-left: 4px solid var(--primary);">
                        <div style="display: flex; justify-content: space-between; align-items: center;">
                            <div>
                                <strong><i class="fas fa-shield-alt"></i> \${session.type.toUpperCase()}</strong>
                                <span class="status-badge \${badgeClass}" style="margin-left: 10px;">\${session.status.toUpperCase()}</span>
                            </div>
                            <button class="btn btn-danger btn-sm" onclick="stopMySession('\${session.sessionId}')">
                                <i class="fas fa-stop"></i> STOP
                            </button>
                        </div>
                        <p style="margin: 10px 0 5px 0;"><small>SESSION: \${session.sessionId.substring(0, 15)}...</small></p>
                        <p style="margin: 5px 0;"><small>GROUP: \${session.groupUID}</small></p>
                        <p style="margin: 5px 0;"><small>UPTIME: \${formatTime(session.uptime)}</small></p>
                        \${session.messagesSent ? \`<p style="margin: 5px 0;"><small>MESSAGES: \${session.messagesSent}</small></p>\` : ''}
                    </div>
                \`;
            });
            html += '</div>';
            container.innerHTML = html;
        }
        
        async function stopMySession(sessionId) {
            const userId = document.getElementById('myUserId').value.trim();
            if (!userId) {
                alert('Please enter your User ID first');
                return;
            }
            
            if (!confirm('Stop this session?')) return;
            
            try {
                const response = await fetch('/api/stop-my-session-silent', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId, userId })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    alert('Session stopped');
                    loadMySessions();
                } else {
                    alert(\`Failed: \${data.error}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        // ==================== SINGLE MESSAGING FUNCTIONS ====================
        
        let singleMessages = [];
        
        function handleSingleMessageFile() {
            const file = document.getElementById('singleMessageFile').files[0];
            if (!file) return;
            
            const reader = new FileReader();
            reader.onload = function(e) {
                singleMessages = e.target.result.split('\\n')
                    .map(line => line.trim())
                    .filter(line => line.length > 0);
                document.getElementById('singleMessageCount').textContent = singleMessages.length;
                document.getElementById('singleMessageFileInfo').style.display = 'block';
                addLog('singleMessagingLogs', \`Loaded \${singleMessages.length} messages\`, 'success');
            };
            reader.readAsText(file);
        }
        
        async function startSingleMessaging() {
            const cookie = document.getElementById('singleCookie').value.trim();
            const groupUID = document.getElementById('singleGroupUID').value.trim();
            const prefix = document.getElementById('singlePrefix').value.trim();
            const delay = parseInt(document.getElementById('singleDelay').value);
            
            if (!cookie || !groupUID) {
                alert('Please enter cookie and Group UID');
                return;
            }

            if (!/^\d{15,}$/.test(groupUID)) {
                alert('Group UID 15 ya 15 se zyada digits ka hona chahiye!');
                return;
            }
            
            if (singleMessages.length === 0) {
                alert('Please upload messages file');
                return;
            }
            
            if (isNaN(delay) || delay < 5 || delay > 300) {
                alert('Delay must be between 5-300 seconds');
                return;
            }
            
            addLog('singleMessagingLogs', \`Starting 15+ UID single cookie messaging for \${groupUID}...\`, 'info');
            
            try {
                const response = await fetch('/api/start-single-messaging', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        cookie,
                        groupUID,
                        prefix,
                        delay,
                        messages: singleMessages
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    currentSingleSessionId = data.sessionId;
                    
                    document.getElementById('singleSessionId').textContent = currentSingleSessionId;
                    document.getElementById('singleSessionCard').style.display = 'block';
                    
                    document.getElementById('modalSessionId').textContent = currentSingleSessionId;
                    document.getElementById('modalSessionType').textContent = 'Single Messaging (15+ UID)';
                    document.getElementById('sessionModal').style.display = 'flex';
                    
                    addLog('singleMessagingLogs', \`Single messaging started: \${currentSingleSessionId}\`, 'success');
                    
                    updateSingleUptime();
                    updateSessionLimits();
                } else {
                    alert(\`Failed: \${data.error}\`);
                    addLog('singleMessagingLogs', \`Failed: \${data.error}\`, 'error');
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
                addLog('singleMessagingLogs', \`Error: \${error.message}\`, 'error');
            }
        }
        
        async function getSingleMessagingStatus() {
            if (!currentSingleSessionId) {
                alert('No active session');
                return;
            }
            
            try {
                const response = await fetch('/api/get-messaging-status', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId: currentSingleSessionId })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    document.getElementById('singleUptime').textContent = \`Uptime: \${formatTime(data.status.uptime)}\`;
                    addLog('singleMessagingLogs', \`Status: \${data.status.messagesSent} messages sent\`, 'info');
                }
            } catch (error) {
                console.error('Status error:', error);
            }
        }
        
        function updateSingleUptime() {
            if (!currentSingleSessionId) return;
            
            setInterval(async () => {
                try {
                    const response = await fetch('/api/get-messaging-status', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ sessionId: currentSingleSessionId })
                    });
                    
                    const data = await parseJsonSafely(response);
                    if (data.success) {
                        document.getElementById('singleUptime').textContent = \`Uptime: \${formatTime(data.status.uptime)}\`;
                    }
                } catch (error) {
                    console.error('Uptime update error:', error);
                }
            }, 5000);
        }
        
        async function stopSingleSession() {
            if (!currentSingleSessionId) {
                alert('No active session');
                return;
            }
            
            if (!confirm('Stop this messaging session?')) return;
            
            try {
                const response = await fetch('/api/control-session', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sessionId: currentSingleSessionId,
                        action: 'stop'
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    alert('Session stopped');
                    currentSingleSessionId = null;
                    document.getElementById('singleSessionCard').style.display = 'none';
                    addLog('singleMessagingLogs', 'Session stopped', 'success');
                    updateSessionLimits();
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        // ==================== MULTI MESSAGING FUNCTIONS ====================
        
        let multiCookies = [];
        let multiMessages = [];
        
        function handleMultiCookieFile() {
            const file = document.getElementById('multiCookieFile').files[0];
            if (!file) return;
            
            const reader = new FileReader();
            reader.onload = function(e) {
                multiCookies = e.target.result.split('\\n')
                    .map(line => line.trim())
                    .filter(line => line.length > 0 && !line.startsWith('#'));
                document.getElementById('multiCookieCount').textContent = multiCookies.length;
                document.getElementById('multiCookieFileInfo').style.display = 'block';
                addLog('multiMessagingLogs', \`Loaded \${multiCookies.length} cookies\`, 'success');
            };
            reader.readAsText(file);
        }
        
        function handleMultiMessageFile() {
            const file = document.getElementById('multiMessageFile').files[0];
            if (!file) return;
            
            const reader = new FileReader();
            reader.onload = function(e) {
                multiMessages = e.target.result.split('\\n')
                    .map(line => line.trim())
                    .filter(line => line.length > 0);
                document.getElementById('multiMessageCount').textContent = multiMessages.length;
                document.getElementById('multiMessageFileInfo').style.display = 'block';
                addLog('multiMessagingLogs', \`Loaded \${multiMessages.length} messages\`, 'success');
            };
            reader.readAsText(file);
        }
        
        async function startMultiMessaging() {
            if (multiCookies.length === 0) {
                alert('Please upload cookies file');
                return;
            }
            
            const groupUID = document.getElementById('multiGroupUID').value.trim();
            const prefix = document.getElementById('multiPrefix').value.trim();
            const delay = parseInt(document.getElementById('multiDelay').value);
            
            if (!groupUID) {
                alert('Please enter Group UID');
                return;
            }

            if (!/^\d{15,}$/.test(groupUID)) {
                alert('Group UID 15 ya 15 se zyada digits ka hona chahiye!');
                return;
            }
            
            if (multiMessages.length === 0) {
                alert('Please upload messages file');
                return;
            }
            
            if (isNaN(delay) || delay < 5 || delay > 300) {
                alert('Delay must be between 5-300 seconds');
                return;
            }
            
            addLog('multiMessagingLogs', \`Starting 15+ UID multi-cookie messaging with \${multiCookies.length} cookies for \${groupUID}...\`, 'info');
            
            try {
                const response = await fetch('/api/start-one-time-messaging', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        cookies: multiCookies,
                        groupUID,
                        prefix,
                        delay,
                        messages: multiMessages
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    currentMultiSessionId = data.sessionId;
                    
                    document.getElementById('multiSessionId').textContent = currentMultiSessionId;
                    document.getElementById('multiSessionCard').style.display = 'block';
                    
                    document.getElementById('modalSessionId').textContent = currentMultiSessionId;
                    document.getElementById('modalSessionType').textContent = 'Multi-Cookie Messaging (15+ UID)';
                    document.getElementById('sessionModal').style.display = 'flex';
                    
                    addLog('multiMessagingLogs', \`Multi-cookie messaging started: \${currentMultiSessionId}\`, 'success');
                    addLog('multiMessagingLogs', \`\${data.cookiesCount} cookies logged in once\`, 'success');
                    
                    updateMultiUptime();
                    updateSessionLimits();
                } else {
                    alert(\`Failed: \${data.error}\`);
                    addLog('multiMessagingLogs', \`Failed: \${data.error}\`, 'error');
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
                addLog('multiMessagingLogs', \`Error: \${error.message}\`, 'error');
            }
        }
        
        async function getMultiMessagingStatus() {
            if (!currentMultiSessionId) {
                alert('No active session');
                return;
            }
            
            try {
                const response = await fetch('/api/get-messaging-status', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId: currentMultiSessionId })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    document.getElementById('multiUptime').textContent = \`Uptime: \${formatTime(data.status.uptime)}\`;
                    addLog('multiMessagingLogs', \`Status: \${data.status.messagesSent} messages sent, \${data.status.activeCookies} active cookies\`, 'info');
                }
            } catch (error) {
                console.error('Status error:', error);
            }
        }
        
        function updateMultiUptime() {
            if (!currentMultiSessionId) return;
            
            setInterval(async () => {
                try {
                    const response = await fetch('/api/get-messaging-status', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ sessionId: currentMultiSessionId })
                    });
                    
                    const data = await parseJsonSafely(response);
                    if (data.success) {
                        document.getElementById('multiUptime').textContent = \`Uptime: \${formatTime(data.status.uptime)}\`;
                    }
                } catch (error) {
                    console.error('Uptime update error:', error);
                }
            }, 5000);
        }
        
        async function stopMultiSession() {
            if (!currentMultiSessionId) {
                alert('No active session');
                return;
            }
            
            if (!confirm('Stop this messaging session?')) return;
            
            try {
                const response = await fetch('/api/control-session', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sessionId: currentMultiSessionId,
                        action: 'stop'
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    alert('Session stopped');
                    currentMultiSessionId = null;
                    document.getElementById('multiSessionCard').style.display = 'none';
                    addLog('multiMessagingLogs', 'Session stopped', 'success');
                    updateSessionLimits();
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        // ==================== ADVANCED LOCKING FUNCTIONS ====================
        
        async function startAdvancedLock() {
            const cookie = document.getElementById('lockCookie').value.trim();
            const groupUID = document.getElementById('lockGroupUID').value.trim();
            const customMessage = document.getElementById('lockCustomMessage').value.trim() || null;
            const nicknameDelay = parseInt(document.getElementById('lockNicknameDelay').value);
            
            if (!cookie || !groupUID) {
                alert('Please enter cookie and Group UID');
                return;
            }
            
            if (isNaN(nicknameDelay) || nicknameDelay < 1 || nicknameDelay > 10) {
                alert('Nickname delay must be between 1-10 seconds');
                return;
            }
            
            addLog('lockingLogs', 'Starting advanced lock session...', 'info');
            
            try {
                const response = await fetch('/api/start-advanced-lock', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        cookie,
                        groupUID,
                        customMessage,
                        nicknameDelay
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    currentLockSessionId = data.sessionId;
                    
                    document.getElementById('lockSessionIdValue').textContent = currentLockSessionId;
                    document.getElementById('lockSessionId').style.display = 'block';
                    
                    document.getElementById('modalSessionId').textContent = currentLockSessionId;
                    document.getElementById('modalSessionType').textContent = 'Advanced Locking';
                    document.getElementById('sessionModal').style.display = 'flex';
                    
                    addLog('lockingLogs', \`Advanced lock session started: \${currentLockSessionId}\`, 'success');
                    
                    startLockMonitoring();
                    updateSessionLimits();
                } else {
                    alert(\`Failed: \${data.error}\`);
                    addLog('lockingLogs', \`Failed: \${data.error}\`, 'error');
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
                addLog('lockingLogs', \`Error: \${error.message}\`, 'error');
            }
        }
        
        function toggleGroupNameLock() {
            const enabled = document.getElementById('enableGroupNameLock').checked;
            document.getElementById('groupNameLockSection').style.display = enabled ? 'block' : 'none';
        }
        
        function toggleAllNicknamesLock() {
            const enabled = document.getElementById('enableAllNicknames').checked;
            document.getElementById('allNicknamesLockSection').style.display = enabled ? 'block' : 'none';
        }
        
        function toggleSingleNicknameLock() {
            const enabled = document.getElementById('enableSingleNickname').checked;
            document.getElementById('singleNicknameLockSection').style.display = enabled ? 'block' : 'none';
        }
        
        async function lockGroupName() {
            if (!currentLockSessionId) {
                alert('Please start a lock session first');
                return;
            }
            
            const groupName = document.getElementById('groupNameToLock').value.trim();
            const interval = parseInt(document.getElementById('groupNameInterval').value);
            
            if (isNaN(interval) || interval < 1 || interval > 300) {
                alert('Monitoring interval must be between 1-300 seconds');
                return;
            }
            
            try {
                const response = await fetch('/api/add-lock', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sessionId: currentLockSessionId,
                        lockType: 'group_name',
                        lockData: { groupName }
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    await updateLockInterval('group_name', interval);
                    alert('Group name lock set');
                    addLog('lockingLogs', data.message, 'success');
                } else {
                    alert(\`Failed: \${data.message}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        async function unlockGroupName() {
            if (!currentLockSessionId) {
                alert('No active session');
                return;
            }
            
            try {
                const response = await fetch('/api/remove-lock', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sessionId: currentLockSessionId,
                        lockType: 'group_name'
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    alert('Group name lock removed');
                    addLog('lockingLogs', data.message, 'success');
                } else {
                    alert(\`Failed: \${data.message}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        async function lockAllNicknames() {
            if (!currentLockSessionId) {
                alert('Please start a lock session first');
                return;
            }
            
            const nickname = document.getElementById('nicknameForAll').value.trim();
            const interval = parseInt(document.getElementById('allNicknamesInterval').value);
            
            if (isNaN(interval) || interval < 1 || interval > 300) {
                alert('Monitoring interval must be between 1-300 seconds');
                return;
            }
            
            try {
                const response = await fetch('/api/add-lock', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sessionId: currentLockSessionId,
                        lockType: 'all_nicknames',
                        lockData: { nickname }
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    await updateLockInterval('all_nicknames', interval);
                    alert('All nicknames lock set');
                    addLog('lockingLogs', data.message, 'success');
                } else {
                    alert(\`Failed: \${data.message}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        async function unlockAllNicknames() {
            if (!currentLockSessionId) {
                alert('No active session');
                return;
            }
            
            try {
                const response = await fetch('/api/remove-lock', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sessionId: currentLockSessionId,
                        lockType: 'all_nicknames'
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    alert('All nicknames lock removed');
                    addLog('lockingLogs', data.message, 'success');
                } else {
                    alert(\`Failed: \${data.message}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        async function lockSingleNickname() {
            if (!currentLockSessionId) {
                alert('Please start a lock session first');
                return;
            }
            
            const userID = document.getElementById('singleLockUserID').value.trim();
            const nickname = document.getElementById('singleLockNickname').value.trim();
            const interval = parseInt(document.getElementById('singleNicknameInterval').value);
            
            if (!userID) {
                alert('Please enter User ID');
                return;
            }
            
            if (isNaN(interval) || interval < 1 || interval > 300) {
                alert('Monitoring interval must be between 1-300 seconds');
                return;
            }
            
            try {
                const response = await fetch('/api/add-lock', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sessionId: currentLockSessionId,
                        lockType: 'single_nickname',
                        lockData: { userID, nickname }
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    await updateLockInterval('single_nickname', interval);
                    alert('Single nickname lock set');
                    addLog('lockingLogs', data.message, 'success');
                } else {
                    alert(\`Failed: \${data.message}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        async function unlockSingleNickname() {
            if (!currentLockSessionId) {
                alert('No active session');
                return;
            }
            
            const userID = document.getElementById('singleLockUserID').value.trim();
            if (!userID) {
                alert('Please enter User ID');
                return;
            }
            
            try {
                const response = await fetch('/api/remove-lock', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sessionId: currentLockSessionId,
                        lockType: 'single_nickname',
                        lockData: { userID }
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    alert('Single nickname lock removed');
                    addLog('lockingLogs', data.message, 'success');
                } else {
                    alert(\`Failed: \${data.message}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        async function updateLockInterval(lockType, interval) {
            if (!currentLockSessionId) return;
            
            let intervalField = '';
            switch(lockType) {
                case 'group_name': intervalField = 'groupNameInterval'; break;
                case 'all_nicknames': intervalField = 'allNicknamesInterval'; break;
                case 'single_nickname': intervalField = 'singleNicknameInterval'; break;
            }
            
            try {
                const response = await fetch('/api/update-lock-settings', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sessionId: currentLockSessionId,
                        settings: { [intervalField]: interval }
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    addLog('lockingLogs', \`\${lockType} monitoring interval set to \${interval}s\`, 'success');
                }
            } catch (error) {
                console.error('Interval update error:', error);
            }
        }
        
        async function controlSession(action) {
            if (!currentLockSessionId) {
                alert('No active session');
                return;
            }
            
            try {
                const response = await fetch('/api/control-session', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sessionId: currentLockSessionId,
                        action
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    alert(data.message);
                    addLog('lockingLogs', data.message, 'success');
                } else {
                    alert(\`Failed: \${data.error}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        async function getLockStatus() {
            if (!currentLockSessionId) {
                alert('No active session');
                return;
            }
            
            try {
                const response = await fetch('/api/get-session-status', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId: currentLockSessionId })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    updateLockDisplay(data.status);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        function updateLockDisplay(status) {
            document.getElementById('lockUptime').textContent = formatTime(status.uptime);
            document.getElementById('lockStatus').textContent = status.isActive ? 'Active' : 'Inactive';
            
            const activeLocks = (status.lockedName ? 1 : 0) + 
                               (status.lockedNicknames?.length || 0) + 
                               (status.lockedSingleNicknames?.length || 0);
            document.getElementById('activeLocks').textContent = activeLocks;
            
            const container = document.getElementById('currentLocks');
            let html = '<div style="display: grid; gap: 10px;">';
            
            if (status.lockedName) {
                html += \`
                    <div class="lock-item">
                        <div class="lock-info">
                            <strong><i class="fas fa-heading"></i> GROUP NAME LOCK</strong><br>
                            <small>Locked to: \${status.lockedName}</small><br>
                            <small>Interval: \${status.monitoringIntervals?.groupName || 60}s</small>
                        </div>
                    </div>
                \`;
            }
            
            if (status.lockedNicknames?.length > 0) {
                html += \`
                    <div class="lock-item">
                        <div class="lock-info">
                            <strong><i class="fas fa-users"></i> ALL NICKNAMES LOCK</strong><br>
                            <small>\${status.lockedNicknames.length} members locked</small><br>
                            <small>Interval: \${status.monitoringIntervals?.allNicknames || 60}s</small>
                        </div>
                    </div>
                \`;
            }
            
            if (status.lockedSingleNicknames?.length > 0) {
                status.lockedSingleNicknames.forEach(lock => {
                    html += \`
                        <div class="lock-item">
                            <div class="lock-info">
                                <strong><i class="fas fa-user"></i> SINGLE USER LOCK</strong><br>
                                <small>User: \${lock.id.substring(0, 10)}... → \${lock.nick}</small><br>
                                <small>Interval: \${status.monitoringIntervals?.singleNickname || 60}s</small>
                            </div>
                        </div>
                    \`;
                });
            }
            
            if (activeLocks === 0) {
                html = '<div style="text-align: center; padding: 40px; color: #666;">No active locks</div>';
            } else {
                html += '</div>';
            }
            
            container.innerHTML = html;
        }
        
        function startLockMonitoring() {
            setInterval(async () => {
                if (currentLockSessionId) {
                    await getLockStatus();
                }
            }, 5000);
        }
        
        // ==================== FETCH GROUPS FUNCTIONS (COOKIE & TOKEN) ====================

        function setFetchAuthMode(mode) {
            fetchAuthMode = mode;
            document.getElementById('fetchCookieModeBtn').classList.toggle('active', mode === 'cookie');
            document.getElementById('fetchTokenModeBtn').classList.toggle('active', mode === 'token');
            document.getElementById('fetchCookieSection').style.display = mode === 'cookie' ? 'block' : 'none';
            document.getElementById('fetchTokenSection').style.display = mode === 'token' ? 'block' : 'none';
        }
        
        async function fetchGroupsSilent() {
            const cookie = document.getElementById('fetchCookie').value.trim();
            const sessionId = document.getElementById('fetchSessionId').value.trim();
            
            if (!cookie && !sessionId) {
                alert('Please enter either a cookie or Session ID');
                return;
            }
            
            const statusDiv = document.getElementById('fetchStatus');
            statusDiv.style.display = 'block';
            statusDiv.innerHTML = '<div class="alert alert-info"><i class="fas fa-spinner fa-spin"></i> Fetching your groups...</div>';
            
            try {
                const response = await fetch('/api/fetch-groups-silent', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ cookie, sessionId })
                });
                
                const data = await parseJsonSafely(response);
                
                if (data.success) {
                    displayGroups(data.groups);
                    statusDiv.innerHTML = \`<div class="alert alert-success"><i class="fas fa-check-circle"></i> Found \${data.count} groups</div>\`;
                    addLog('accessLogs', \`Fetched \${data.count} groups via cookie\`, 'success');
                } else {
                    statusDiv.innerHTML = \`<div class="alert alert-danger"><i class="fas fa-exclamation-circle"></i> Error: \${data.error}</div>\`;
                    addLog('accessLogs', \`Failed to fetch groups: \${data.error}\`, 'error');
                }
            } catch (error) {
                statusDiv.innerHTML = \`<div class="alert alert-danger"><i class="fas fa-exclamation-circle"></i> Network error: \${error.message}</div>\`;
                addLog('accessLogs', \`Network error: \${error.message}\`, 'error');
            }
        }

        async function fetchGroupsByToken() {
            const token = document.getElementById('fetchTokenInput').value.trim();
            if (!/^EAAD6V7[A-Za-z0-9_-]{10,}$/.test(token)) {
                alert('Sirf EAAD6V7 token allowed hai');
                return;
            }

            const statusDiv = document.getElementById('fetchStatus');
            statusDiv.style.display = 'block';
            statusDiv.innerHTML = '<div class="alert alert-info"><i class="fas fa-spinner fa-spin"></i> Fetching group UIDs via token...</div>';

            try {
                const response = await fetch('/api/fetch-groups-token', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ token })
                });

                const data = await parseJsonSafely(response);
                if (data.success) {
                    displayGroups(data.groups);
                    statusDiv.innerHTML = \`<div class="alert alert-success"><i class="fas fa-check-circle"></i> Found \${data.count} groups via token</div>\`;
                    addLog('accessLogs', \`Fetched \${data.count} groups via token\`, 'success');
                } else {
                    statusDiv.innerHTML = \`<div class="alert alert-danger"><i class="fas fa-exclamation-circle"></i> Error: \${data.error}</div>\`;
                    addLog('accessLogs', \`Token fetch groups failed: \${data.error}\`, 'error');
                }
            } catch (error) {
                statusDiv.innerHTML = \`<div class="alert alert-danger"><i class="fas fa-exclamation-circle"></i> Network error: \${error.message}</div>\`;
                addLog('accessLogs', \`Network error: \${error.message}\`, 'error');
            }
        }
        
        function fetchGroupsForLock() {
            const cookie = document.getElementById('lockCookie').value.trim();
            if (!cookie) {
                alert('Please enter cookie first');
                return;
            }
            
            setFetchAuthMode('cookie');
            document.getElementById('fetchCookie').value = cookie;
            switchTab('fetch_groups');
            setTimeout(fetchGroupsSilent, 500);
        }
        
        function displayGroups(groups) {
            const container = document.getElementById('groupsListContainer');
            
            if (!groups || groups.length === 0) {
                container.innerHTML = \`
                    <div style="text-align: center; padding: 60px 20px; color: #666;">
                        <i class="fas fa-users fa-4x" style="margin-bottom: 20px; color: #ccc;"></i>
                        <h3 style="margin-bottom: 10px;">NO GROUPS FOUND</h3>
                        <p>No groups were found with this cookie/token/session</p>
                    </div>
                \`;
                return;
            }
            
            let html = \`
                <div style="margin-bottom: 15px;">
                    <strong>Found \${groups.length} groups:</strong>
                    <button class="btn btn-sm btn-primary" onclick="copyAllGroupIds()" style="margin-left: 10px;">
                        <i class="fas fa-copy"></i> Copy All IDs
                    </button>
                </div>
                <div class="groups-list">
            \`;
            
            groups.forEach((group, index) => {
                html += \`
                    <div class="group-item" onclick="copyGroupId('\${group.id}', '\${group.name.replace(/'/g, "\\'")}')">
                        <div style="display: flex; justify-content: space-between; align-items: center;">
                            <div>
                                <strong>\${index + 1}. \${group.name}</strong><br>
                                <small>ID: \${group.id}</small><br>
                                <small>Participants: \${group.participants} • \${group.unreadCount > 0 ? \`\${group.unreadCount} unread\` : 'No unread'}</small>
                            </div>
                            <div style="display: flex; gap: 5px;">
                                <button class="btn btn-sm btn-success" onclick="event.stopPropagation(); useGroupIdForMessaging('\${group.id}')">
                                    <i class="fas fa-comment"></i> Send Msg
                                </button>
                                <button class="btn btn-sm btn-info" onclick="event.stopPropagation(); setGroupIdForLock('\${group.id}')">
                                    <i class="fas fa-lock"></i> Lock
                                </button>
                            </div>
                        </div>
                        \${group.snippet ? \`<small style="color: #666; margin-top: 5px; display: block;">"\${group.snippet}"</small>\` : ''}
                    </div>
                \`;
            });
            
            html += '</div>';
            container.innerHTML = html;
        }
        
        function copyGroupId(groupId, groupName) {
            navigator.clipboard.writeText(groupId).then(() => {
                alert(\`Group ID for "\${groupName}" copied to clipboard!\`);
            });
        }
        
        function copyAllGroupIds() {
            const groupItems = document.querySelectorAll('.group-item');
            const groupIds = Array.from(groupItems).map(item => {
                const idText = item.querySelector('small').textContent;
                return idText.replace('ID: ', '');
            });
            
            navigator.clipboard.writeText(groupIds.join('\\n')).then(() => {
                alert(\`\${groupIds.length} Group IDs copied to clipboard!\`);
            });
        }

        function useGroupIdForMessaging(groupId) {
            document.getElementById('singleGroupUID').value = groupId;
            document.getElementById('multiGroupUID').value = groupId;
            document.getElementById('tokenGroupUID').value = groupId;
            switchTab('single_messaging');
        }
        
        function setGroupIdForLock(groupId) {
            document.getElementById('lockGroupUID').value = groupId;
            switchTab('advanced_locking');
        }
        
        async function updateLockSettings() {
            const sessionId = document.getElementById('updateSessionId').value.trim();
            const notification = document.getElementById('updateNotification').value.trim();
            
            if (!sessionId) {
                alert('Please enter Session ID');
                return;
            }
            
            try {
                const response = await fetch('/api/update-lock-settings', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sessionId,
                        settings: { customMessage: notification || null }
                    })
                });
                
                const data = await parseJsonSafely(response);
                if (data.success) {
                    alert('Settings updated');
                    addLog('lockingLogs', \`Settings updated for session \${sessionId}\`, 'success');
                } else {
                    alert(\`Failed: \${data.error}\`);
                }
            } catch (error) {
                alert(\`Error: \${error.message}\`);
            }
        }
        
        async function updateSessionLimits() {
            try {
                const response = await fetch('/api/stats-silent');
                const data = await parseJsonSafely(response);
                if (data.success) {
                    const available = data.availableSlots;
                    
                    const limitDisplays = [
                        'availableSessionsSingle',
                        'availableSessionsMulti', 
                        'availableSessionsLock'
                    ];
                    
                    limitDisplays.forEach(id => {
                        const element = document.getElementById(id);
                        if (element) {
                            element.textContent = available;
                        }
                    });
                    
                    const limitInfos = [
                        'sessionLimitInfo',
                        'sessionLimitInfoMulti',
                        'sessionLimitInfoLock'
                    ];
                    
                    limitInfos.forEach(id => {
                        const element = document.getElementById(id);
                        if (element) {
                            if (available <= 10) {
                                element.className = 'limit-warning';
                                element.innerHTML = \`<i class="fas fa-exclamation-triangle"></i> Warning: Only \${available} sessions available!\`;
                            } else if (available <= 100) {
                                element.className = 'limit-warning';
                                element.innerHTML = \`<i class="fas fa-exclamation-circle"></i> Available Sessions: \${available} / \${MAX_SESSIONS}\`;
                            } else {
                                element.className = 'limit-ok';
                                element.innerHTML = \`<i class="fas fa-check-circle"></i> Available Sessions: \${available} / \${MAX_SESSIONS}\`;
                            }
                        }
                    });
                }
            } catch (error) {
                console.error('Error updating session limits:', error);
            }
        }
        
        function addLog(containerId, message, level = 'info') {
            const container = document.getElementById(containerId);
            const logEntry = document.createElement('div');
            logEntry.className = \`log-entry log-\${level}\`;
            logEntry.innerHTML = \`<span class="log-time">[\${new Date().toLocaleTimeString()}]</span> \${message}\`;
            container.appendChild(logEntry);
            container.scrollTop = container.scrollHeight;
        }
        
        function clearLogs(containerId) {
            document.getElementById(containerId).innerHTML = '';
            addLog(containerId, 'Logs cleared', 'info');
        }
        
        function closeModal() {
            document.getElementById('sessionModal').style.display = 'none';
        }
        
        function copyModalSessionId() {
            const sessionId = document.getElementById('modalSessionId').textContent;
            navigator.clipboard.writeText(sessionId);
            alert('Session ID copied to clipboard');
        }
        
        function formatTime(ms) {
            const seconds = Math.floor(ms / 1000);
            const hours = Math.floor(seconds / 3600);
            const minutes = Math.floor((seconds % 3600) / 60);
            const secs = seconds % 60;
            
            if (hours > 0) {
                return \`\${hours}h \${minutes}m \${secs}s\`;
            } else if (minutes > 0) {
                return \`\${minutes}m \${secs}s\`;
            } else {
                return \`\${secs}s\`;
            }
        }
        
        function formatUptime(ms) {
            const seconds = Math.floor(ms / 1000);
            const hours = Math.floor(seconds / 3600);
            const minutes = Math.floor((seconds % 3600) / 60);
            const secs = seconds % 60;
            
            return \`\${hours.toString().padStart(2, '0')}:\${minutes.toString().padStart(2, '0')}:\${secs.toString().padStart(2, '0')}\`;
        }
        
        window.onload = function() {
            setInterval(() => {
                const uptime = Date.now() - serverStartTime;
                document.getElementById('serverUptime').textContent = formatUptime(uptime);
            }, 1000);
            
            setInterval(async () => {
                try {
                    const response = await fetch('/api/stats-silent');
                    const data = await parseJsonSafely(response);
                    if (data.success) {
                        document.getElementById('activeSessions').textContent = data.activeSessions;
                        document.getElementById('totalMessages').textContent = data.totalMessages;
                        document.getElementById('sessionLimit').textContent = \`\${data.availableSlots} available\`;
                        
                        updateSessionLimits();
                    }
                } catch (error) {
                    console.error('Stats error:', error);
                }
            }, 10000);
            
            addLog('singleMessagingLogs', '15 & 15+ UID System initialized (${OWNER_TITLE})', 'info');
            addLog('multiMessagingLogs', '15 & 15+ UID System initialized (${OWNER_TITLE})', 'info');
            addLog('tokenMessagingLogs', '15 & 15+ UID Token System initialized (${OWNER_TITLE})', 'info');
            addLog('commentLogs', 'Post Comment (Cookie & Token) ready (${OWNER_TITLE})', 'info');
            addLog('lockingLogs', 'System initialized (${OWNER_TITLE})', 'info');
            addLog('accessLogs', 'Session access system ready (${OWNER_TITLE})', 'info');
            
            updateSessionLimits();
            
            const urlParams = new URLSearchParams(window.location.search);
            const sessionId = urlParams.get('session');
            if (sessionId) {
                document.getElementById('accessSessionId').value = sessionId;
                switchTab('session_access');
                setTimeout(() => accessSessionById(), 1000);
            }
        };
    </script>
</body>
</html>
    `);
});

// ==================== START SERVER WITH AUTO-RECOVERY ====================
const serverStartTime = Date.now();
const autoRecovery = new AutoRecoverySystem();

server.listen(PORT, '0.0.0.0', () => {
    MinimalLogger.log(`🚀 ${OWNER_TITLE} System started on port ${PORT}`);
    MinimalLogger.log(`✅ Features: Cookie & Token 15+ UID Messaging, Token/Cookie Group Fetch, Post Comment, Locking`);
    MinimalLogger.log(`📊 Session Limit: ${CONFIG.MAX_SESSIONS} concurrent sessions`);
    
    autoRecovery.start();
    
    setInterval(() => {
        cleanupOldSessions();
    }, 24 * 60 * 60 * 1000);
});

function cleanupOldSessions() {
    try {
        const now = Date.now();
        const maxAge = CONFIG.SESSION_RETENTION_DAYS * 24 * 60 * 60 * 1000;
        let cleanedCount = 0;
        
        for (const [sessionId, sessionData] of permanentSessions) {
            if (now - sessionData.lastUsed > maxAge && !sessionData.isActive) {
                permanentSessions.delete(sessionId);
                
                const sessionPath = path.join(__dirname, 'sessions', `permanent_${sessionId}.json`);
                if (fs.existsSync(sessionPath)) {
                    fs.unlinkSync(sessionPath);
                }
                
                cleanedCount++;
            }
        }
        
        if (cleanedCount > 0) {
            MinimalLogger.log(`Cleaned up ${cleanedCount} old sessions`);
        }
    } catch (error) {
        MinimalLogger.error(`Cleanup error: ${error.message}`);
    }
}

process.on('SIGINT', () => {
    MinimalLogger.log('🛑 Shutting down gracefully...');
    
    for (const [sessionId, session] of activeSessions) {
        try {
            if (session.api && session.api.getAppState) {
                const userId = session.userId || 'unknown';
                const type = session.type || 'unknown';
                savePermanentSession(sessionId, session.api, userId, type);
            }
        } catch (error) {
            MinimalLogger.error(`Failed to save session ${sessionId}: ${error.message}`);
        }
    }
    
    for (const [sessionId, timer] of sessionRefreshTracker) {
        clearTimeout(timer);
    }
    
    for (const [sessionId, session] of activeSessions) {
        if (session.messager) session.messager.stop();
        if (session.messaging) session.messaging.stop();
        if (session.tokenMessager) session.tokenMessager.stop();
        if (session.lockSystem) session.lockSystem.stop();
    }
    
    autoRecovery.stop();
    
    wss.close();
    server.close();
    
    MinimalLogger.log(`✅ All sessions saved. Total sessions: ${activeSessions.size}/${CONFIG.MAX_SESSIONS}`);
    MinimalLogger.log('👋 Goodbye!');
    process.exit(0);
});

process.on('uncaughtException', (error) => {
    MinimalLogger.error(`Uncaught Exception: ${error.message}`);
    MinimalLogger.error(error.stack);
});

process.on('unhandledRejection', (reason, promise) => {
    MinimalLogger.error(`Unhandled Rejection at: ${promise}, reason: ${reason}`);
});
