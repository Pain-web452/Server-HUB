const fs = require('fs');
const express = require('express');
const WebSocket = require('ws');
const path = require('path');
const http = require('http');
const https = require('https');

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
        return cUser ? String(c.value).trim() : '0';
    }

    getAppState() { return this.appState; }
    getCurrentUserID() { return this.userID; }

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
                    resolve({ statusCode: res.statusCode, headers: res.headers, text: rawBuf.toString('utf8'), buffer: rawBuf });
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
        const endpoints = ['https://m.facebook.com/', 'https://mbasic.facebook.com/', 'https://www.facebook.com/'];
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
                    for (let i = 0; i < this.fbDtsg.length; i++) sum += this.fbDtsg.charCodeAt(i);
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
            if (res.statusCode >= 200 && res.statusCode < 400) return { ok: true, statusCode: res.statusCode, raw: cleanJson };
            throw e;
        }
    }

    async _postMultipart(urlStr, fields = {}, fileStreamsOrPaths = []) {
        const tokens = await this.refreshTokens(false);
        const boundary = '----BuiltInFCABoundary' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
        const parts = [];
        const allFields = Object.assign({ fb_dtsg: tokens.fb_dtsg, jazoest: tokens.jazoest, __user: this.userID, __a: '1' }, fields);
        for (const [k, v] of Object.entries(allFields)) {
            if (v !== undefined && v !== null) {
                parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${String(v)}\r\n`));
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
                    for await (const ch of item) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
                    fileBuf = Buffer.concat(chunks);
                }
            }
            if (fileBuf && fileBuf.length > 0) {
                parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="attachment_${idx}"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
                parts.push(fileBuf);
                parts.push(Buffer.from(`\r\n`));
                idx++;
            }
        }
        parts.push(Buffer.from(`--${boundary}--\r\n`));
        const res = await this._httpRequest(urlStr, 'POST', Buffer.concat(parts), {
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
            if (res.statusCode >= 200 && res.statusCode < 400) return { ok: true, statusCode: res.statusCode };
            throw e;
        }
    }

    sendMessage(msgOrPayload, threadID, callback) {
        const cb = typeof callback === 'function' ? callback : () => {};
        const targetThread = String(threadID || '').trim();
        (async () => {
            try {
                const payload = typeof msgOrPayload === 'string' ? { body: msgOrPayload, attachment: [] } : (msgOrPayload || {});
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

    sendComment(commentText, postId, callback) {
        const cb = typeof callback === 'function' ? callback : () => {};
        (async () => {
            try {
                const resData = await this._postForm('https://www.facebook.com/ufi/add/comment/', {
                    ft_ent_identifier: String(postId || '').trim(),
                    comment_text: String(commentText || '')
                });
                cb(null, resData);
            } catch (err) {
                cb(err);
            }
        })();
    }
}

function loginBuiltInFCA(loginDataOrAppState, maybeOptionsOrCb, maybeCb) {
    let options = {};
    let callback = null;
    if (typeof maybeOptionsOrCb === 'function') callback = maybeOptionsOrCb;
    else { options = maybeOptionsOrCb || {}; callback = maybeCb || (() => {}); }
    const rawAppState = Array.isArray(loginDataOrAppState)
        ? loginDataOrAppState
        : (Array.isArray(loginDataOrAppState?.appState) ? loginDataOrAppState.appState : []);
    const client = new BuiltInFCA(rawAppState, options);
    client.refreshTokens(true).then(() => callback(null, client)).catch(err => callback(err, null));
}

const wiegine = loginBuiltInFCA;
wiegine.login = loginBuiltInFCA;
wiegine.BuiltInFCA = BuiltInFCA;

const app = express();
const PORT = process.env.PORT || 20144;
const OWNER_TITLE = "peter WONDERWORLD OG";
const CONFIG = { MAX_SESSIONS: 10000, GRAPH_API_VERSION: 'v19.0' };

function isValid15PlusGroupUID(uid) { return /^\d{15,}$/.test(String(uid || '').trim()); }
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

function graphApiRequest(method, apiPath, accessToken, payload = null) {
    return new Promise((resolve) => {
        const separator = apiPath.includes('?') ? '&' : '?';
        const fullPath = `/${CONFIG.GRAPH_API_VERSION}${apiPath}${separator}access_token=${encodeURIComponent(accessToken)}`;
        const bodyData = payload ? JSON.stringify(payload) : null;
        const options = {
            hostname: 'graph.facebook.com',
            port: 443,
            path: fullPath,
            method,
            headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }
        };
        if (bodyData) {
            options.headers['Content-Type'] = 'application/json';
            options.headers['Content-Length'] = Buffer.byteLength(bodyData);
        }
        const req = https.request(options, (res) => {
            let raw = '';
            res.on('data', chunk => raw += chunk);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(raw);
                    if (parsed.error) resolve({ success: false, error: parsed.error.message || 'Graph API error' });
                    else resolve({ success: true, data: parsed });
                } catch (e) {
                    resolve({ success: false, error: `Invalid Graph API response (HTTP ${res.statusCode})` });
                }
            });
        });
        req.on('error', err => resolve({ success: false, error: err.message }));
        req.setTimeout(20000, () => { req.destroy(); resolve({ success: false, error: 'Graph API request timed out' }); });
        if (bodyData) req.write(bodyData);
        req.end();
    });
}

async function sendGraphThreadMessage(accessToken, groupUID, messageText) {
    const primaryRes = await graphApiRequest('POST', `/t_${groupUID}/messages`, accessToken, { message: messageText });
    if (primaryRes.success) return primaryRes;
    return await graphApiRequest('POST', `/me/messages`, accessToken, { recipient: { thread_key: String(groupUID) }, message: { text: messageText } });
}

async function fetchGroupsViaToken(accessToken) {
    const convRes = await graphApiRequest('GET', '/me/conversations?fields=id,name,thread_key,participants,snippet,unread_count&limit=100', accessToken);
    if (convRes.success && Array.isArray(convRes.data?.data)) {
        const groups = convRes.data.data.map(conv => {
            const rawId = String(conv.thread_key || conv.id || '').replace(/^t_/, '').trim();
            const participantsCount = Array.isArray(conv.participants?.data) ? conv.participants.data.length : 0;
            return { id: rawId, name: conv.name || `Group ${rawId.substring(0, 8)}`, participants: participantsCount, snippet: conv.snippet || '', unreadCount: conv.unread_count || 0 };
        }).filter(g => g.id);
        if (groups.length > 0) return { success: true, groups };
    }
    const grpRes = await graphApiRequest('GET', '/me/groups?fields=id,name,member_count,unread&limit=100', accessToken);
    if (grpRes.success && Array.isArray(grpRes.data?.data)) {
        return { success: true, groups: grpRes.data.data.map(g => ({ id: String(g.id || '').trim(), name: g.name || `Group ${String(g.id || '').substring(0, 8)}`, participants: g.member_count || 0 })) };
    }
    return { success: false, error: convRes.error || grpRes.error || 'Unable to fetch groups using token' };
}

const EAAD6_TOKEN_REGEX = /\b(EAAD6[A-Za-z0-9_-]{30,})\b/;
function extractEaad6TokenFromText(rawText = '') {
    const match = String(rawText).match(EAAD6_TOKEN_REGEX);
    return match ? match[1] : null;
}

function silentLogin(cookieString, callback) {
    const loginOptions = { userAgent: 'Mozilla/5.0 (Linux; Android 10; SM-G973F) AppleWebKit/537.36' };
    try {
        const parsed = JSON.parse(cookieString);
        return wiegine.login({ ...loginOptions, appState: parsed }, (err, api) => callback(err ? null : api));
    } catch (e) {}
    const appState = String(cookieString).split(';').map(c => c.trim()).filter(Boolean).map(c => {
        const [k, ...v] = c.split('=');
        return { key: k.trim(), value: v.join('=').trim(), domain: '.facebook.com', path: '/' };
    }).filter(c => c.key && c.value);
    if (appState.length > 0) return wiegine.login({ ...loginOptions, appState }, (err, api) => callback(err ? null : api));
    callback(null);
}

async function extractEaad6TokenFromCookie(cookieInput) {
    if (!cookieInput) return null;
    const rawStr = typeof cookieInput === 'string' ? cookieInput : JSON.stringify(cookieInput);
    const directMatch = extractEaad6TokenFromText(rawStr);
    if (directMatch) return directMatch;
    const api = await new Promise(resolve => silentLogin(rawStr, fbApi => resolve(fbApi)));
    if (!api || typeof api._httpRequest !== 'function') return null;
    for (const ep of ['https://business.facebook.com/content_management', 'https://m.facebook.com/composer/ocelot/async_loader/?publisher=feed', 'https://mbasic.facebook.com/']) {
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
    if (!token) return { success: false, error: 'EAAD6 token not found' };
    const meRes = await graphApiRequest('GET', '/me?fields=id,name', token);
    if (!meRes.success || !meRes.data?.id) return { success: false, error: meRes.error || 'Invalid or expired token' };
    const groupsRes = await fetchGroupsViaToken(token);
    return { success: true, token, user: meRes.data, groupUIDs: groupsRes.success ? (groupsRes.groups || []).map(g => g.id).filter(Boolean) : [], groups: groupsRes.groups || [] };
}

const EMBEDDED_INDEX_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>peter WONDERWORLD OG — Dashboard</title>
  <style>
    * { box-sizing: border-box; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; background: #0f172a; color: #e2e8f0; padding: 20px; }
    .container { max-width: 960px; margin: 0 auto; }
    h1 { margin: 0 0 6px; font-size: 1.5rem; color: #38bdf8; }
    .sub { color: #94a3b8; font-size: 0.9rem; margin-bottom: 18px; }
    .tabs { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; }
    .tab { padding: 9px 14px; border: 1px solid #334155; background: #1e293b; color: #cbd5e1; border-radius: 8px; cursor: pointer; font-weight: 600; }
    .tab.active { background: #0284c7; border-color: #0284c7; color: #fff; }
    .panel { display: none; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 18px; }
    .panel.active { display: block; }
    label { display: block; font-size: 0.85rem; color: #94a3b8; margin: 12px 0 5px; }
    input, textarea, select { width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 0.95rem; }
    textarea { min-height: 90px; resize: vertical; }
    .row { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
    .btn { margin-top: 14px; padding: 10px 16px; border: none; border-radius: 8px; background: #0ea5e9; color: #fff; font-weight: 700; cursor: pointer; }
    .btn.secondary { background: #334155; margin-left: 8px; }
    .preview { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 10px; }
    .preview img { width: 88px; height: 88px; object-fit: cover; border-radius: 8px; border: 1px solid #475569; }
    pre { background: #020617; border: 1px solid #334155; border-radius: 8px; padding: 12px; overflow: auto; font-size: 0.82rem; color: #7dd3fc; margin-top: 14px; }
  </style>
</head>
<body>
  <div class="container">
    <h1>peter WONDERWORLD OG</h1>
    <div class="sub">Single-file embedded UI (served directly from index.js)</div>
    <div class="tabs">
      <button class="tab active" data-tab="msg">Send Message + Media</button>
      <button class="tab" data-tab="token">EAAD6 Extractor &amp; Groups</button>
      <button class="tab" data-tab="comment">Post Comment</button>
    </div>
    <section class="panel active" id="panel-msg">
      <div class="row">
        <div><label>Auth Mode</label><select id="msgMode"><option value="cookie">Cookie / AppState JSON</option><option value="token">EAAD6 / Graph Token</option></select></div>
        <div><label>Group UID (15+ digits)</label><input id="msgUid" placeholder="e.g. 1234567890123456" /></div>
        <div><label>Prefix</label><input id="msgPrefix" placeholder="[BOT] " /></div>
        <div><label>Delay (seconds)</label><input id="msgDelay" type="number" value="3" min="1" /></div>
      </div>
      <label>Cookie or Token</label><textarea id="msgAuth"></textarea>
      <label>Messages (one per line)</label><textarea id="msgList"></textarea>
      <div class="row">
        <div><label>Photos</label><input id="photoFiles" type="file" accept="image/*" multiple /></div>
        <div><label>Screenshots</label><input id="ssFiles" type="file" accept="image/*" multiple /></div>
      </div>
      <div class="preview" id="mediaPreview"></div>
      <button class="btn" id="sendMsgBtn">Send Message</button>
      <button class="btn secondary" id="clearMediaBtn" type="button">Clear Media</button>
      <pre id="msgOutput">Ready.</pre>
    </section>
    <section class="panel" id="panel-token">
      <label>Cookie / AppState JSON or Raw Text containing EAAD6</label><textarea id="extSource"></textarea>
      <div class="row">
        <div><label>Target Group UID (optional)</label><input id="extUid" /></div>
        <div><label>Prefix</label><input id="extPrefix" /></div>
        <div><label>Delay (seconds)</label><input id="extDelay" type="number" value="3" min="1" /></div>
      </div>
      <label>Optional Message</label><input id="extMessage" />
      <button class="btn" id="extractBtn">Extract EAAD6 &amp; Fetch Groups</button>
      <button class="btn secondary" id="fetchOnlyBtn" type="button">Fetch Groups From Token</button>
      <pre id="tokenOutput">Ready.</pre>
    </section>
    <section class="panel" id="panel-comment">
      <div class="row">
        <div><label>Auth Mode</label><select id="cmtMode"><option value="cookie">Cookie</option><option value="token">Token</option></select></div>
        <div><label>Post ID or Facebook URL</label><input id="cmtPostId" /></div>
        <div><label>Delay (seconds)</label><input id="cmtDelay" type="number" value="3" min="1" /></div>
      </div>
      <label>Cookie or Token</label><textarea id="cmtAuth"></textarea>
      <label>Comments (one per line)</label><textarea id="cmtList"></textarea>
      <button class="btn" id="sendCmtBtn">Post Comments</button>
      <pre id="cmtOutput">Ready.</pre>
    </section>
  </div>
  <script>
    document.querySelectorAll('.tab').forEach(btn => btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('panel-' + btn.dataset.tab).classList.add('active');
    }));
    function filesToDataUrls(inputEl) {
      return Promise.all(Array.from(inputEl.files || []).map(file => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ dataUrl: reader.result, name: file.name });
        reader.onerror = reject;
        reader.readAsDataURL(file);
      })));
    }
    async function renderPreview() {
      const photos = await filesToDataUrls(document.getElementById('photoFiles'));
      const sss = await filesToDataUrls(document.getElementById('ssFiles'));
      const box = document.getElementById('mediaPreview');
      box.innerHTML = '';
      [...photos, ...sss].forEach(item => { const img = document.createElement('img'); img.src = item.dataUrl; img.title = item.name; box.appendChild(img); });
    }
    document.getElementById('photoFiles').addEventListener('change', renderPreview);
    document.getElementById('ssFiles').addEventListener('change', renderPreview);
    document.getElementById('clearMediaBtn').addEventListener('click', () => {
      document.getElementById('photoFiles').value = ''; document.getElementById('ssFiles').value = ''; document.getElementById('mediaPreview').innerHTML = '';
    });
    document.getElementById('sendMsgBtn').addEventListener('click', async () => {
      const out = document.getElementById('msgOutput'); out.textContent = 'Sending...';
      const mode = document.getElementById('msgMode').value; const auth = document.getElementById('msgAuth').value.trim();
      const photos = (await filesToDataUrls(document.getElementById('photoFiles'))).map(x => x.dataUrl);
      const screenshots = (await filesToDataUrls(document.getElementById('ssFiles'))).map(x => x.dataUrl);
      const messages = document.getElementById('msgList').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const payload = { groupUID: document.getElementById('msgUid').value.trim(), prefix: document.getElementById('msgPrefix').value, delay: Number(document.getElementById('msgDelay').value || 3), messages, photos, screenshots };
      if (mode === 'cookie') payload.cookie = auth; else payload.token = auth;
      const res = await fetch('/api/send-message', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      out.textContent = JSON.stringify(await res.json(), null, 2);
    });
    document.getElementById('extractBtn').addEventListener('click', async () => {
      const out = document.getElementById('tokenOutput'); out.textContent = 'Extracting...';
      const source = document.getElementById('extSource').value.trim();
      const res = await fetch('/api/extract-and-send-eaad6', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cookie: source, rawText: source, groupUID: document.getElementById('extUid').value.trim(), prefix: document.getElementById('extPrefix').value, delay: Number(document.getElementById('extDelay').value || 3), message: document.getElementById('extMessage').value.trim() }) });
      out.textContent = JSON.stringify(await res.json(), null, 2);
    });
    document.getElementById('fetchOnlyBtn').addEventListener('click', async () => {
      const out = document.getElementById('tokenOutput'); out.textContent = 'Fetching groups...';
      const res = await fetch('/api/fetch-groups-token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: document.getElementById('extSource').value.trim() }) });
      out.textContent = JSON.stringify(await res.json(), null, 2);
    });
    document.getElementById('sendCmtBtn').addEventListener('click', async () => {
      const out = document.getElementById('cmtOutput'); out.textContent = 'Posting...';
      const mode = document.getElementById('cmtMode').value;
      const endpoint = mode === 'cookie' ? '/api/post-comment-cookie' : '/api/post-comment-token';
      const auth = document.getElementById('cmtAuth').value.trim();
      const comments = document.getElementById('cmtList').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const body = { postId: document.getElementById('cmtPostId').value.trim(), delay: Number(document.getElementById('cmtDelay').value || 3), comments };
      if (mode === 'cookie') body.cookie = auth; else body.token = auth;
      const res = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      out.textContent = JSON.stringify(await res.json(), null, 2);
    });
  </script>
</body>
</html>`;

const server = http.createServer(app);
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const UPLOADS_DIR = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

function saveBase64MediaFile(b64OrDataUrl, fallbackExt = 'png') {
    if (!b64OrDataUrl || typeof b64OrDataUrl !== 'string') return null;
    let ext = fallbackExt, payload = b64OrDataUrl;
    const match = b64OrDataUrl.match(/^data:([a-zA-Z0-9/+.-]+);base64,(.+)$/);
    if (match) {
        const mime = match[1].toLowerCase();
        payload = match[2];
        if (mime.includes('jpeg') || mime.includes('jpg')) ext = 'jpg';
        else if (mime.includes('webp')) ext = 'webp';
        else if (mime.includes('gif')) ext = 'gif';
        else if (mime.includes('png')) ext = 'png';
    }
    const fullPath = path.join(UPLOADS_DIR, `media_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`);
    fs.writeFileSync(fullPath, Buffer.from(payload, 'base64'));
    return fullPath;
}

function collectMediaPaths(items = []) {
    const out = [];
    for (const item of (Array.isArray(items) ? items : [])) {
        if (!item) continue;
        if (typeof item === 'string') {
            if (item.startsWith('data:')) { const s = saveBase64MediaFile(item); if (s) out.push(s); }
            else { const abs = path.isAbsolute(item) ? item : path.resolve(__dirname, item); if (fs.existsSync(abs)) out.push(abs); }
        } else if (typeof item === 'object') {
            if (item.base64 || item.dataUrl) { const s = saveBase64MediaFile(item.base64 || item.dataUrl, item.ext || 'png'); if (s) out.push(s); }
            else if (item.path || item.filePath) { const abs = path.resolve(__dirname, item.path || item.filePath); if (fs.existsSync(abs)) out.push(abs); }
        }
    }
    return out;
}

app.get(['/', '/index.html'], (req, res) => {
    res.type('html').send(EMBEDDED_INDEX_HTML);
});

app.post('/api/send-message', async (req, res) => {
    try {
        const { cookie, token, groupUID, threadID, prefix = '', delay = 5, messages = [], photos = [], screenshots = [], attachments = [] } = req.body || {};
        const targetUID = String(groupUID || threadID || '').trim();
        if (!targetUID || !isValid15PlusGroupUID(targetUID)) return res.json({ success: false, error: 'Group UID must be 15 or more digits' });
        const mediaPaths = collectMediaPaths([...attachments, ...photos, ...screenshots]);
        const msgList = Array.isArray(messages) && messages.length > 0 ? messages : [''];
        const waitMs = Math.max(1, parseInt(delay, 10) || 5) * 1000;
        if (cookie) {
            const api = await new Promise(resolve => silentLogin(cookie, fbApi => resolve(fbApi)));
            if (!api) return res.json({ success: false, error: 'Cookie login failed' });
            let sent = 0;
            for (let i = 0; i < msgList.length; i++) {
                const text = String(prefix || '') + String(msgList[i] || '');
                const payload = mediaPaths.length > 0 ? { body: text, attachment: mediaPaths.map(p => fs.createReadStream(p)) } : text;
                await new Promise((resolve, reject) => api.sendMessage(payload, targetUID, err => err ? reject(err) : resolve()));
                sent++;
                if (i < msgList.length - 1) await new Promise(r => setTimeout(r, waitMs));
            }
            return res.json({ success: true, mode: 'cookie', sentCount: sent, mediaCount: mediaPaths.length });
        }
        if (token) {
            let sent = 0;
            for (let i = 0; i < msgList.length; i++) {
                const r = await sendGraphThreadMessage(String(token).trim(), targetUID, String(prefix || '') + String(msgList[i] || ''));
                if (r.success) sent++;
                if (i < msgList.length - 1) await new Promise(r2 => setTimeout(r2, waitMs));
            }
            return res.json({ success: sent > 0, mode: 'token', sentCount: sent, mediaCount: mediaPaths.length });
        }
        res.json({ success: false, error: 'Provide either cookie or token' });
    } catch (err) {
        res.json({ success: false, error: err.message });
    }
});

app.post('/api/extract-and-send-eaad6', async (req, res) => {
    try {
        const { cookie, rawText, groupUID, threadID, message = '', messages = [], prefix = '', delay = 3 } = req.body || {};
        const token = extractEaad6TokenFromText(rawText) || extractEaad6TokenFromText(cookie) || await extractEaad6TokenFromCookie(cookie);
        if (!token) return res.json({ success: false, error: 'Could not extract EAAD6 token' });
        const info = await fetchUserAndGroupUIDsFromToken(token);
        if (!info.success) return res.json({ success: false, error: info.error });
        const targetUID = String(groupUID || threadID || info.groupUIDs[0] || '').trim();
        if (!targetUID) return res.json({ success: true, tokenExtracted: true, user: info.user, groups: info.groups, sentCount: 0 });
        const list = Array.isArray(messages) && messages.length > 0 ? messages : (message ? [message] : []);
        let sentCount = 0;
        const waitMs = Math.max(1, parseInt(delay, 10) || 3) * 1000;
        for (let i = 0; i < list.length; i++) {
            const r = await sendGraphThreadMessage(token, targetUID, String(prefix || '') + String(list[i] || ''));
            if (r.success) sentCount++;
            if (i < list.length - 1) await new Promise(r2 => setTimeout(r2, waitMs));
        }
        res.json({ success: list.length === 0 ? true : sentCount > 0, user: info.user, targetUID, groups: info.groups, sentCount });
    } catch (err) {
        res.json({ success: false, error: err.message });
    }
});

app.post('/api/post-comment-cookie', async (req, res) => {
    try {
        const { cookie, postId, comments, delay } = req.body;
        const cleanPostId = parsePostId(postId);
        if (!cookie || !cleanPostId || !Array.isArray(comments) || comments.length === 0) return res.json({ success: false, error: 'Missing required fields' });
        const api = await new Promise(resolve => silentLogin(String(cookie).trim(), fbApi => resolve(fbApi)));
        if (!api) return res.json({ success: false, error: 'Cookie login failed' });
        let postedCount = 0;
        for (const text of comments) {
            const ok = await new Promise(r => api.sendComment(String(text || '').trim(), cleanPostId, err => r(!err)));
            if (ok) postedCount++;
            await new Promise(resolve => setTimeout(resolve, (Math.max(1, parseInt(delay, 10) || 3)) * 1000));
        }
        res.json({ success: postedCount > 0, postedCount, totalComments: comments.length, postId: cleanPostId });
    } catch (err) {
        res.json({ success: false, error: err.message });
    }
});

app.post('/api/post-comment-token', async (req, res) => {
    try {
        const { token, postId, comments, delay } = req.body;
        const cleanPostId = parsePostId(postId);
        if (!token || !cleanPostId || !Array.isArray(comments) || comments.length === 0) return res.json({ success: false, error: 'Missing required fields' });
        let postedCount = 0;
        for (const text of comments) {
            const r = await graphApiRequest('POST', `/${encodeURIComponent(cleanPostId)}/comments`, String(token).trim(), { message: String(text || '').trim() });
            if (r.success) postedCount++;
            await new Promise(resolve => setTimeout(resolve, (Math.max(1, parseInt(delay, 10) || 3)) * 1000));
        }
        res.json({ success: postedCount > 0, postedCount, totalComments: comments.length, postId: cleanPostId });
    } catch (err) {
        res.json({ success: false, error: err.message });
    }
});

app.post('/api/fetch-groups-token', async (req, res) => {
    const result = await fetchGroupsViaToken(String(req.body?.token || '').trim());
    res.json(result.success ? { success: true, groups: result.groups, count: result.groups.length } : { success: false, error: result.error });
});

app.get('/api/stats-silent', (req, res) => {
    res.json({ success: true, totalSessions: 0, activeSessions: 0, permanentSessions: 0, serverUptime: Date.now() - serverStartTime, availableSlots: CONFIG.MAX_SESSIONS });
});

app.get('/health', (req, res) => res.json({ status: 'OK', owner: OWNER_TITLE, uptime: process.uptime() }));

const serverStartTime = Date.now();
new WebSocket.Server({ server });
server.listen(PORT, '0.0.0.0', () => console.log(`${OWNER_TITLE} single-file server running on port ${PORT}`));
