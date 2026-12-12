const express = require('express');
const path = require('path');
const fs = require('fs');
const cors = require('cors');
const multer = require('multer');
const ws3Fca = require('ws3-fca');

const login =
    typeof ws3Fca === 'function'
        ? ws3Fca
        : typeof ws3Fca?.login === 'function'
          ? ws3Fca.login
          : typeof ws3Fca?.default === 'function'
            ? ws3Fca.default
            : typeof ws3Fca?.default?.login === 'function'
              ? ws3Fca.default.login
              : null;

const app = express();
const PORT = process.env.PORT || 3000;

const uploadDir = path.join(__dirname, 'uploads', 'messages');
fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
        const safeName = String(file.originalname || 'messages.txt').replace(/[^a-zA-Z0-9._-]/g, '_');
        cb(null, `${Date.now()}_${safeName}`);
    }
});
const upload = multer({
    storage,
    limits: { fileSize: 5 * 1024 * 1024 }
});

app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Active Tasks Store (Loops & Listeners)
let runningTasks = {};

// Helper: Parse JSON AppState or Raw Header Cookie String
function parseAppState(cookieInput) {
    const trimmed = (cookieInput || '').trim();
    if (!trimmed) throw new Error('Empty cookie');
    if (trimmed.startsWith('[')) {
        const parsed = JSON.parse(trimmed);
        if (!Array.isArray(parsed) || parsed.length === 0) {
            throw new Error('Invalid JSON appstate');
        }
        return parsed;
    }
    const pairs = trimmed.split(';').map(p => p.trim()).filter(Boolean);
    const appState = [];
    for (const pair of pairs) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx > 0) {
            const key = pair.slice(0, eqIdx).trim();
            const value = pair.slice(eqIdx + 1).trim();
            appState.push({
                key,
                value,
                domain: '.facebook.com',
                path: '/',
                hostOnly: false,
                creation: new Date().toISOString(),
                lastAccessed: new Date().toISOString()
            });
        }
    }
    if (appState.length === 0) throw new Error('Empty cookie');
    return appState;
}

// Helper: Extract UID from appState / cookie string directly if present
function extractUidFromAppState(appState) {
    if (!Array.isArray(appState)) return null;
    const cUser = appState.find(item => {
        const k = (item?.key || item?.name || '').toLowerCase();
        return k === 'c_user' || k === 'i_user';
    });
    if (cUser && cUser.value) {
        const match = String(cUser.value).match(/\d+/);
        if (match) return match[0];
    }
    return null;
}

// Helper: Parse messages from raw text or uploaded file
function resolveMessageList(rawMessages, fileObj) {
    let combined = String(rawMessages || '');
    if (fileObj && fileObj.path && fs.existsSync(fileObj.path)) {
        try {
            const fileText = fs.readFileSync(fileObj.path, 'utf8');
            combined = fileText ? `${combined}\n${fileText}` : combined;
        } finally {
            try { fs.unlinkSync(fileObj.path); } catch (e) {}
        }
    }
    return combined
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
}

const commonStyles = `
    <style>
        * { box-sizing: border-box; font-family: 'Segoe UI', sans-serif; margin: 0; padding: 0; }
        body { background: radial-gradient(circle at top, #183a28 0%, #0d0d0d 100%); color: #fff; min-height: 100vh; padding: 20px 15px; display: flex; flex-direction: column; align-items: center; }
        .box { background: rgba(16, 40, 28, 0.95); border: 1.5px solid #27d980; border-radius: 18px; padding: 22px; width: 100%; max-width: 480px; box-shadow: 0 0 25px rgba(0,0,0,0.6); margin-bottom: 16px; }
        .box.orange { border-color: #f7b71d; }
        h2 { color: #27d980; text-align: center; margin-bottom: 16px; font-size: 19px; text-transform: uppercase; letter-spacing: 0.5px; }
        .box.orange h2 { color: #f7b71d; }
        label { font-size: 12px; color: #b7e4c7; display: block; margin-bottom: 5px; font-weight: 600; }
        input, textarea, select { width: 100%; padding: 11px; margin-bottom: 14px; border-radius: 8px; border: 1px solid #2d6a4f; background: #09140e; color: #fff; font-size: 13px; }
        input[type="file"] { padding: 8px; font-size: 12px; color: #b7e4c7; }
        input:focus, textarea:focus, select:focus { outline: none; border-color: #27d980; }
        button { width: 100%; padding: 13px; border: none; border-radius: 8px; background: linear-gradient(135deg, #27d980, #169c58); color: #052010; font-weight: 800; font-size: 14px; cursor: pointer; text-transform: uppercase; }
        .box.orange button { background: linear-gradient(135deg, #f7b71d, #d9820b); color: #1f1400; }
        #status, .status-box { margin-top: 15px; padding: 12px; border-radius: 8px; background: #08110c; border: 1px solid #1b4332; font-size: 13px; display: none; word-break: break-word; line-height: 1.6; }
        .back { color: #b7e4c7; text-decoration: none; margin-top: 10px; font-size: 14px; font-weight: 600; }
        .task-item { background: #0b1912; border: 1px solid #2d6a4f; padding: 12px; border-radius: 10px; margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center; font-size: 12px; gap: 10px; }
        .stop-btn { background: #ff4d4d; color: #fff; padding: 7px 12px; border-radius: 6px; text-decoration: none; font-weight: bold; white-space: nowrap; }
        .uid-row { padding: 8px; border-bottom: 1px solid #1b4332; display: flex; justify-content: space-between; align-items: center; gap: 8px; }
        code { background: #14281e; padding: 2px 6px; border-radius: 4px; color: #f9c74f; }
    </style>
`;

// ================= 1. MAIN HUB ROUTE =================
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ================= 2. TOKEN CONVO SERVER =================
app.get('/convo', (req, res) => {
    res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Token Convo Server</title>${commonStyles}</head>
    <body>
        <div class="box">
            <h2>TOKEN CONVO SERVER</h2>
            <form id="tokenConvoForm" enctype="multipart/form-data">
                <label>Paste Access Token (EAAB / EAAAA):</label>
                <textarea rows="3" id="token" name="token" placeholder="EAABsbCS1iHgBO..." required></textarea>

                <label>Receiver / Target Thread UID:</label>
                <input type="text" id="targetId" name="targetId" placeholder="Example: 10008493829102" required>

                <label>Messages (Har line mein ek message — optional agar file upload karein):</label>
                <textarea rows="4" id="messages" name="messages" placeholder="Hello bhai\nKaise ho\nMsg 3"></textarea>

                <label>Ya Message File Upload Karein (.txt / .log / .csv):</label>
                <input type="file" id="messageFile" name="messageFile" accept=".txt,.log,.csv,text/plain">

                <label>Delay (Seconds mein):</label>
                <input type="number" id="delay" name="delay" value="5" min="2" required>

                <button type="submit">START TOKEN CONVO</button>
            </form>
            <div id="status"></div>
        </div>
        <a href="/" class="back">← Back to Server Hub</a>

        <script>
            document.getElementById('tokenConvoForm').addEventListener('submit', async (e) => {
                e.preventDefault();
                const st = document.getElementById('status');
                st.style.display = 'block';
                st.innerText = 'Starting Token Convo...';

                const formData = new FormData(e.target);
                const res = await fetch('/api/token-convo', {
                    method: 'POST',
                    body: formData
                });
                const data = await res.json();
                st.innerHTML = data.message;
            });
        </script>
    </body>
    </html>
    `);
});

app.post('/api/token-convo', upload.single('messageFile'), async (req, res) => {
    const { token, targetId, messages, delay } = req.body;
    const cleanToken = (token || '').trim();
    const msgList = resolveMessageList(messages, req.file);

    if (!cleanToken || !targetId || msgList.length === 0) {
        return res.json({ success: false, message: '❌ Token, Target ID aur messages (ya message file) sahi se dein.' });
    }

    try {
        const check = await fetch(`https://graph.facebook.com/me?access_token=${encodeURIComponent(cleanToken)}`);
        const checkData = await check.json();
        if (!checkData.id) {
            return res.json({ success: false, message: `❌ Token Invalid: ${checkData.error?.message || 'Expired'}` });
        }

        const taskId = 'T_CONVO_' + Date.now();
        const delayMs = (parseInt(delay, 10) || 5) * 1000;
        let idx = 0;

        const interval = setInterval(async () => {
            const text = msgList[idx % msgList.length];
            try {
                await fetch(`https://graph.facebook.com/v19.0/me/messages?access_token=${encodeURIComponent(cleanToken)}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        recipient: { id: targetId.trim() },
                        message: { text }
                    })
                });
            } catch (e) {}
            idx++;
        }, delayMs);

        runningTasks[taskId] = {
            type: 'TOKEN CONVO',
            target: targetId.trim(),
            account: checkData.name,
            cleanup: () => clearInterval(interval),
            startedAt: new Date().toLocaleTimeString()
        };

        res.json({
            success: true,
            message: `✅ Started! Account: <b>${checkData.name}</b> (${msgList.length} msgs loaded)<br>Task ID: <b>${taskId}</b><br><a href="/admin/convo" style="color:#27d980;">[Manage in Admin Panel]</a>`
        });
    } catch (err) {
        res.json({ success: false, message: '❌ Network Error.' });
    }
});

// ================= 3. COOKIE CONVO SERVER =================
app.get('/cookie-server', (req, res) => {
    res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Cookie Convo Server</title>${commonStyles}</head>
    <body>
        <div class="box orange">
            <h2>COOKIE SERVER (MESSAGE SENDER)</h2>
            <form id="cookieForm" enctype="multipart/form-data">
                <label>Paste Cookie (JSON Appstate ya c_user=...; xs=...):</label>
                <textarea rows="4" id="cookie" name="cookie" placeholder='[{"key":"c_user","value":"..."}] OR c_user=1000...; xs=...' required></textarea>

                <label>Target Group / User Thread UID:</label>
                <input type="text" id="threadId" name="threadId" placeholder="Example: 74839201928374" required>

                <label>Messages (Har line mein ek message — optional agar file upload karein):</label>
                <textarea rows="4" id="messages" name="messages" placeholder="Hello\nKaise ho"></textarea>

                <label>Ya Message File Upload Karein (.txt / .log / .csv):</label>
                <input type="file" id="messageFile" name="messageFile" accept=".txt,.log,.csv,text/plain">

                <label>Delay (Seconds mein):</label>
                <input type="number" id="delay" name="delay" value="5" min="2" required>

                <button type="submit">START COOKIE CONVO</button>
            </form>
            <div id="status"></div>
        </div>
        <a href="/" class="back">← Back to Server Hub</a>

        <script>
            document.getElementById('cookieForm').addEventListener('submit', async (e) => {
                e.preventDefault();
                const st = document.getElementById('status');
                st.style.display = 'block';
                st.innerText = 'Logging in with Cookie...';

                const formData = new FormData(e.target);
                const res = await fetch('/api/cookie-convo', {
                    method: 'POST',
                    body: formData
                });
                const data = await res.json();
                st.innerHTML = data.message;
            });
        </script>
    </body>
    </html>
    `);
});

app.post('/api/cookie-convo', upload.single('messageFile'), (req, res) => {
    const { cookie, threadId, messages, delay } = req.body;
    let appState;
    try {
        appState = parseAppState(cookie || '');
    } catch (e) {
        if (req.file && req.file.path && fs.existsSync(req.file.path)) {
            try { fs.unlinkSync(req.file.path); } catch (err) {}
        }
        return res.json({ success: false, message: '❌ Invalid Cookie format! JSON Appstate ya raw cookie string daalein.' });
    }

    if (typeof login !== 'function') {
        if (req.file && req.file.path && fs.existsSync(req.file.path)) {
            try { fs.unlinkSync(req.file.path); } catch (err) {}
        }
        return res.json({ success: false, message: '❌ ws3-fca login function load nahi ho paya.' });
    }

    const msgList = resolveMessageList(messages, req.file);
    const cleanThreadId = String(threadId || '').trim();
    if (!cleanThreadId || msgList.length === 0) {
        return res.json({ success: false, message: '❌ Thread ID aur messages (ya message file) daalein.' });
    }

    const delayMs = (parseInt(delay, 10) || 5) * 1000;
    const taskId = 'C_CONVO_' + Date.now();

    login({ appState }, (err, api) => {
        if (err || !api) {
            return res.json({ success: false, message: '❌ Cookie Expired ya Account Checkpoint par hai!' });
        }

        let idx = 0;
        const interval = setInterval(() => {
            const text = String(msgList[idx % msgList.length]);
            try {
                api.sendMessage(text, cleanThreadId, (sendErr) => {
                    if (sendErr) {
                        console.error(`[${taskId}] Cookie Msg Error:`, sendErr);
                    } else {
                        console.log(`[${taskId}] Cookie Msg Sent: ${text}`);
                    }
                }, null);
            } catch (e) {
                console.error(`[${taskId}] sendMessage Exception:`, e.message);
            }
            idx++;
        }, delayMs);

        runningTasks[taskId] = {
            type: 'COOKIE CONVO',
            target: cleanThreadId,
            account: typeof api.getCurrentUserID === 'function' ? api.getCurrentUserID() : 'Cookie User',
            cleanup: () => clearInterval(interval),
            startedAt: new Date().toLocaleTimeString()
        };

        const uid = typeof api.getCurrentUserID === 'function' ? api.getCurrentUserID() : 'Connected';
        res.json({
            success: true,
            message: `✅ Cookie Login Done! UID: <b>${uid}</b> (${msgList.length} msgs loaded)<br>Task ID: <b>${taskId}</b><br><a href="/admin/cookie" style="color:#f7b71d;">[Manage in Admin Panel]</a>`
        });
    });
});

// ================= 4. TOKEN POST COMMENT SERVER =================
app.get('/post', (req, res) => {
    res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Token Post Commenter</title>${commonStyles}</head>
    <body>
        <div class="box">
            <h2>TOKEN POST COMMENTER</h2>
            <form id="postForm" enctype="multipart/form-data">
                <label>Paste Access Token (EAAB / EAAAA):</label>
                <textarea rows="3" id="token" name="token" placeholder="EAABsbCS1iHgBO..." required></textarea>

                <label>Target Post ID:</label>
                <input type="text" id="postId" name="postId" placeholder="Example: 122109483920192" required>

                <label>Comments (Har line mein ek comment — optional agar file upload karein):</label>
                <textarea rows="4" id="comments" name="comments" placeholder="Nice post bhai\nAwesome\nOp"></textarea>

                <label>Ya Comment File Upload Karein (.txt / .log / .csv):</label>
                <input type="file" id="messageFile" name="messageFile" accept=".txt,.log,.csv,text/plain">

                <label>Delay (Seconds mein):</label>
                <input type="number" id="delay" name="delay" value="10" min="3" required>

                <button type="submit">START TOKEN COMMENT</button>
            </form>
            <div id="status"></div>
        </div>
        <a href="/" class="back">← Back to Server Hub</a>

        <script>
            document.getElementById('postForm').addEventListener('submit', async (e) => {
                e.preventDefault();
                const st = document.getElementById('status');
                st.style.display = 'block';
                st.innerText = 'Starting Token Commenter...';

                const formData = new FormData(e.target);
                const res = await fetch('/api/post-comment', {
                    method: 'POST',
                    body: formData
                });
                const data = await res.json();
                st.innerHTML = data.message;
            });
        </script>
    </body>
    </html>
    `);
});

app.post('/api/post-comment', upload.single('messageFile'), async (req, res) => {
    const { token, postId, comments, delay } = req.body;
    const cleanToken = (token || '').trim();
    const cleanPostId = (postId || '').trim();
    const commentList = resolveMessageList(comments, req.file);

    if (!cleanToken || !cleanPostId || commentList.length === 0) {
        return res.json({ success: false, message: '❌ Token, Post ID aur comments (ya file) sahi se bharein.' });
    }

    try {
        const check = await fetch(`https://graph.facebook.com/me?access_token=${encodeURIComponent(cleanToken)}`);
        const checkData = await check.json();
        if (!checkData.id) {
            return res.json({ success: false, message: `❌ Invalid Token: ${checkData.error?.message || 'Expired'}` });
        }

        const taskId = 'T_POST_' + Date.now();
        const delayMs = (parseInt(delay, 10) || 10) * 1000;
        let idx = 0;

        const interval = setInterval(async () => {
            const commentText = commentList[idx % commentList.length];
            try {
                const params = new URLSearchParams({ message: commentText, access_token: cleanToken });
                await fetch(`https://graph.facebook.com/v19.0/${encodeURIComponent(cleanPostId)}/comments`, { method: 'POST', body: params });
            } catch (e) {}
            idx++;
        }, delayMs);

        runningTasks[taskId] = {
            type: 'TOKEN POST',
            target: cleanPostId,
            account: checkData.name,
            cleanup: () => clearInterval(interval),
            startedAt: new Date().toLocaleTimeString()
        };

        res.json({
            success: true,
            message: `✅ Token Comment Started! Account: <b>${checkData.name}</b> (${commentList.length} comments loaded)<br>Task ID: <b>${taskId}</b><br><a href="/admin/post" style="color:#27d980;">[Manage in Admin Panel]</a>`
        });
    } catch (err) {
        res.json({ success: false, message: '❌ Network Error.' });
    }
});

// ================= 5. COOKIE POST COMMENTER =================
app.get('/cookie-post', (req, res) => {
    res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Cookie Post Commenter</title>${commonStyles}</head>
    <body>
        <div class="box orange">
            <h2>COOKIE POST COMMENTER</h2>
            <form id="cookiePostForm" enctype="multipart/form-data">
                <label>Paste Cookie (JSON Appstate ya c_user=...; xs=...):</label>
                <textarea rows="4" id="cookie" name="cookie" placeholder='[{"key":"c_user","value":"..."}] OR c_user=1000...; xs=...' required></textarea>

                <label>Target Post ID / Post URL:</label>
                <input type="text" id="postId" name="postId" placeholder="Example: 122109483920192 ya Post Link" required>

                <label>Comments (Har line mein ek comment — optional agar file upload karein):</label>
                <textarea rows="4" id="comments" name="comments" placeholder="Awesome post\nZabardast\nNice pic"></textarea>

                <label>Ya Comment File Upload Karein (.txt / .log / .csv):</label>
                <input type="file" id="messageFile" name="messageFile" accept=".txt,.log,.csv,text/plain">

                <label>Delay (Seconds mein):</label>
                <input type="number" id="delay" name="delay" value="10" min="3" required>

                <button type="submit">START COOKIE COMMENT</button>
            </form>
            <div id="status"></div>
        </div>
        <a href="/" class="back">← Back to Server Hub</a>

        <script>
            document.getElementById('cookiePostForm').addEventListener('submit', async (e) => {
                e.preventDefault();
                const st = document.getElementById('status');
                st.style.display = 'block';
                st.innerText = 'Cookie login & comment setup ho raha hai...';

                const formData = new FormData(e.target);
                const res = await fetch('/api/cookie-post', {
                    method: 'POST',
                    body: formData
                });
                const data = await res.json();
                st.innerHTML = data.message;
            });
        </script>
    </body>
    </html>
    `);
});

app.post('/api/cookie-post', upload.single('messageFile'), (req, res) => {
    const { cookie, postId, comments, delay } = req.body;
    let appState;
    try {
        appState = parseAppState(cookie || '');
    } catch (e) {
        if (req.file && req.file.path && fs.existsSync(req.file.path)) {
            try { fs.unlinkSync(req.file.path); } catch (err) {}
        }
        return res.json({ success: false, message: '❌ Invalid Cookie format!' });
    }

    if (typeof login !== 'function') {
        if (req.file && req.file.path && fs.existsSync(req.file.path)) {
            try { fs.unlinkSync(req.file.path); } catch (err) {}
        }
        return res.json({ success: false, message: '❌ ws3-fca login function load nahi ho paya.' });
    }

    let cleanPostId = String(postId || '').trim();
    const urlMatch = cleanPostId.match(/(?:posts|videos|permalink|story_fbid=|fbid=)[\/:]?(\d+)/);
    if (urlMatch && urlMatch[1]) {
        cleanPostId = urlMatch[1];
    }

    const commentList = resolveMessageList(comments, req.file);
    if (!cleanPostId || commentList.length === 0) {
        return res.json({ success: false, message: '❌ Post ID aur comments (ya file) daalein.' });
    }

    const delayMs = (parseInt(delay, 10) || 10) * 1000;
    const taskId = 'C_POST_' + Date.now();

    login({ appState }, (err, api) => {
        if (err || !api) {
            return res.json({ success: false, message: '❌ Cookie Expired ya Account Checkpoint par hai!' });
        }

        let idx = 0;
        const interval = setInterval(() => {
            const commentText = String(commentList[idx % commentList.length]);
            try {
                if (typeof api.sendComment === 'function') {
                    api.sendComment(commentText, cleanPostId, (cErr) => {
                        if (cErr) {
                            console.error(`[${taskId}] Cookie Comment Error:`, cErr);
                        } else {
                            console.log(`[${taskId}] Cookie Comment Sent: ${commentText}`);
                        }
                    });
                } else {
                    console.log(`[${taskId}] sendComment not supported in ws3-fca fork`);
                }
            } catch (e) {
                console.error(`[${taskId}] sendComment Exception:`, e.message);
            }
            idx++;
        }, delayMs);

        runningTasks[taskId] = {
            type: 'COOKIE POST',
            target: cleanPostId,
            account: typeof api.getCurrentUserID === 'function' ? api.getCurrentUserID() : 'Cookie User',
            cleanup: () => clearInterval(interval),
            startedAt: new Date().toLocaleTimeString()
        };

        const uid = typeof api.getCurrentUserID === 'function' ? api.getCurrentUserID() : 'Connected';
        res.json({
            success: true,
            message: `✅ Cookie Comment Started! UID: <b>${uid}</b> (${commentList.length} comments loaded)<br>Task ID: <b>${taskId}</b><br><a href="/admin/post" style="color:#f7b71d;">[Manage in Admin Panel]</a>`
        });
    });
});

// ================= 6. COOKIE UID FETCHER =================
app.get('/uid', (req, res) => {
    res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Cookie UID Fetcher</title>${commonStyles}</head>
    <body>
        <div class="box orange">
            <h2>COOKIE UID FETCHER</h2>
            <form id="uidForm">
                <label>Paste Cookie(s) — JSON Appstate ya c_user=...; xs=... (Ek ya multiple lines):</label>
                <textarea rows="6" id="cookiesInput" placeholder='[{"key":"c_user","value":"1000..."}] OR c_user=1000...; xs=...' required></textarea>
                <button type="submit">FETCH UIDs</button>
            </form>
            <div id="status"></div>
        </div>
        <a href="/" class="back">← Back to Server Hub</a>

        <script>
            document.getElementById('uidForm').addEventListener('submit', async (e) => {
                e.preventDefault();
                const st = document.getElementById('status');
                st.style.display = 'block';
                st.innerText = 'Extracting UIDs...';

                try {
                    const res = await fetch('/api/fetch-uid', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            cookies: document.getElementById('cookiesInput').value
                        })
                    });
                    const data = await res.json();
                    st.innerHTML = data.message;
                } catch (err) {
                    st.innerHTML = '❌ Request failed.';
                }
            });
        </script>
    </body>
    </html>
    `);
});

app.post('/api/fetch-uid', async (req, res) => {
    const rawInput = String(req.body?.cookies || '').trim();
    if (!rawInput) {
        return res.json({ success: false, message: '❌ Cookie paste karein.' });
    }

    let entries = [];
    if (rawInput.startsWith('[')) {
        try {
            const parsed = JSON.parse(rawInput);
            if (Array.isArray(parsed) && parsed.length > 0 && (parsed[0]?.key || parsed[0]?.name)) {
                entries = [JSON.stringify(parsed)];
            } else if (Array.isArray(parsed)) {
                entries = parsed.map(item => typeof item === 'string' ? item : JSON.stringify(item));
            }
        } catch (e) {
            return res.json({ success: false, message: '❌ Invalid JSON cookie format.' });
        }
    } else {
        entries = rawInput.split('\n').map(line => line.trim()).filter(Boolean);
    }

    if (entries.length === 0) {
        return res.json({ success: false, message: '❌ Koi valid cookie entry nahi mili.' });
    }

    const results = [];
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        try {
            const appState = parseAppState(entry);
            let uid = extractUidFromAppState(appState);

            if (!uid && typeof login === 'function') {
                uid = await new Promise((resolve) => {
                    const timer = setTimeout(() => resolve(null), 8000);
                    try {
                        login({ appState }, (err, api) => {
                            clearTimeout(timer);
                            if (!err && api && typeof api.getCurrentUserID === 'function') {
                                resolve(String(api.getCurrentUserID()));
                            } else {
                                resolve(null);
                            }
                        });
                    } catch (e) {
                        clearTimeout(timer);
                        resolve(null);
                    }
                });
            }

            if (uid) {
                results.push(`<div class="uid-row"><span>#${i + 1}</span><code>${uid}</code></div>`);
            } else {
                results.push(`<div class="uid-row"><span>#${i + 1}</span><span style="color:#ff8080;">UID nahi mila (c_user missing / session inactive)</span></div>`);
            }
        } catch (e) {
            results.push(`<div class="uid-row"><span>#${i + 1}</span><span style="color:#ff8080;">Invalid cookie format</span></div>`);
        }
    }

    res.json({
        success: true,
        message: results.join('')
    });
});

// ================= 7. ADMIN & TASK MANAGEMENT =================
function renderTasksList(filterType = null) {
    const entries = Object.entries(runningTasks).filter(([, t]) => !filterType || t.type === filterType);
    if (entries.length === 0) {
        return '<p style="color:#b7e4c7;font-size:13px;">Koi active task nahi chal raha hai.</p>';
    }
    return entries.map(([id, t]) => `
        <div class="task-item">
            <div>
                <b>${t.type}</b> (${id})<br>
                <span>Account: ${t.account} | Target: ${t.target}</span><br>
                <span style="color:#95d5b2;">Started: ${t.startedAt}</span>
            </div>
            <a href="/stop/${encodeURIComponent(id)}" class="stop-btn">STOP</a>
        </div>
    `).join('');
}

app.get('/admin/convo', (req, res) => {
    res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Admin Convo</title>${commonStyles}</head><body><div class="box"><h2>ACTIVE CONVO TASKS</h2>${renderTasksList()}</div><a href="/" class="back">← Back to Server Hub</a></body></html>`);
});

app.get('/admin/cookie', (req, res) => {
    res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Admin Cookie</title>${commonStyles}</head><body><div class="box orange"><h2>ACTIVE COOKIE TASKS</h2>${renderTasksList('COOKIE CONVO')}</div><a href="/" class="back">← Back to Server Hub</a></body></html>`);
});

app.get('/admin/post', (req, res) => {
    res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Admin Post</title>${commonStyles}</head><body><div class="box"><h2>ACTIVE COMMENT TASKS</h2>${renderTasksList()}</div><a href="/" class="back">← Back to Server Hub</a></body></html>`);
});

app.get('/stop/:taskId', (req, res) => {
    const taskId = req.params.taskId;
    if (runningTasks[taskId]) {
        try { runningTasks[taskId].cleanup(); } catch (e) {}
        delete runningTasks[taskId];
    }
    res.redirect('back');
});

app.listen(PORT, () => {
    console.log(`Server-HUB running on port ${PORT}`);
});
