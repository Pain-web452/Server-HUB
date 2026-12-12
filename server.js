const express = require('express');
const path = require('path');
const cors = require('cors');
const login = require('ws3-fca');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Active Tasks Store (Loops & Listeners)
let runningTasks = {};

// Helper: Parse JSON AppState or Raw Header Cookie String
function parseAppState(cookieInput) {
    const trimmed = cookieInput.trim();
    if (trimmed.startsWith('[')) {
        return JSON.parse(trimmed);
    }
    // Convert raw "c_user=123; xs=abc;" string into appState array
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
        input:focus, textarea:focus, select:focus { outline: none; border-color: #27d980; }
        button { width: 100%; padding: 13px; border: none; border-radius: 8px; background: linear-gradient(135deg, #27d980, #169c58); color: #052010; font-weight: 800; font-size: 14px; cursor: pointer; text-transform: uppercase; }
        .box.orange button { background: linear-gradient(135deg, #f7b71d, #d9820b); color: #1f1400; }
        #status, .status-box { margin-top: 15px; padding: 12px; border-radius: 8px; background: #08110c; border: 1px solid #1b4332; font-size: 13px; display: none; word-break: break-word; line-height: 1.6; }
        .back { color: #b7e4c7; text-decoration: none; margin-top: 10px; font-size: 14px; font-weight: 600; }
        .task-item { background: #0b1912; border: 1px solid #2d6a4f; padding: 12px; border-radius: 10px; margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center; font-size: 12px; gap: 10px; }
        .stop-btn { background: #ff4d4d; color: #fff; padding: 7px 12px; border-radius: 6px; text-decoration: none; font-weight: bold; white-space: nowrap; }
        .uid-row { padding: 8px; border-bottom: 1px solid #1b4332; display: flex; justify-content: space-between; align-items: center; }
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
            <form id="tokenConvoForm">
                <label>Paste Access Token (EAAB / EAAAA):</label>
                <textarea rows="3" id="token" placeholder="EAABsbCS1iHgBO..." required></textarea>

                <label>Receiver / Target Thread UID:</label>
                <input type="text" id="targetId" placeholder="Example: 10008493829102" required>

                <label>Messages (Har line mein ek message):</label>
                <textarea rows="4" id="messages" placeholder="Hello bhai\nKaise ho\nMsg 3" required></textarea>

                <label>Delay (Seconds mein):</label>
                <input type="number" id="delay" value="5" min="2" required>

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

                const res = await fetch('/api/token-convo', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        token: document.getElementById('token').value,
                        targetId: document.getElementById('targetId').value,
                        messages: document.getElementById('messages').value,
                        delay: document.getElementById('delay').value
                    })
                });
                const data = await res.json();
                st.innerHTML = data.message;
            });
        </script>
    </body>
    </html>
    `);
});

app.post('/api/token-convo', async (req, res) => {
    const { token, targetId, messages, delay } = req.body;
    const cleanToken = token.trim();
    const msgList = messages.split('\n').map(m => m.trim()).filter(Boolean);

    try {
        const check = await fetch(`https://graph.facebook.com/me?access_token=${encodeURIComponent(cleanToken)}`);
        const checkData = await check.json();
        if (!checkData.id) {
            return res.json({ success: false, message: `❌ Token Invalid: ${checkData.error?.message || 'Expired'}` });
        }

        const taskId = 'T_CONVO_' + Date.now();
        const delayMs = (parseInt(delay) || 5) * 1000;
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
            target: targetId,
            account: checkData.name,
            cleanup: () => clearInterval(interval),
            startedAt: new Date().toLocaleTimeString()
        };

        res.json({
            success: true,
            message: `✅ Started! Account: <b>${checkData.name}</b><br>Task ID: <b>${taskId}</b><br><a href="/admin/convo" style="color:#27d980;">[Manage in Admin Panel]</a>`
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
            <form id="cookieForm">
                <label>Paste Cookie (JSON Appstate ya c_user=...; xs=...):</label>
                <textarea rows="4" id="cookie" placeholder='[{"key":"c_user","value":"..."}] OR c_user=1000...; xs=...' required></textarea>

                <label>Target Group / User Thread UID:</label>
                <input type="text" id="threadId" placeholder="Example: 74839201928374" required>

                <label>Messages (Har line mein ek message):</label>
                <textarea rows="4" id="messages" placeholder="Hello\nKaise ho" required></textarea>

                <label>Delay (Seconds mein):</label>
                <input type="number" id="delay" value="5" min="2" required>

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

                const res = await fetch('/api/cookie-convo', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        cookie: document.getElementById('cookie').value,
                        threadId: document.getElementById('threadId').value,
                        messages: document.getElementById('messages').value,
                        delay: document.getElementById('delay').value
                    })
                });
                const data = await res.json();
                st.innerHTML = data.message;
            });
        </script>
    </body>
    </html>
    `);
});

app.post('/api/cookie-convo', (req, res) => {
    const { cookie, threadId, messages, delay } = req.body;
    let appState;
    try {
        appState = parseAppState(cookie);
    } catch (e) {
        return res.json({ success: false, message: '❌ Invalid Cookie format! JSON Appstate ya raw cookie string daalein.' });
    }

    const msgList = messages.split('\n').map(m => m.trim()).filter(Boolean);
    const delayMs = (parseInt(delay) || 5) * 1000;
    const taskId = 'C_CONVO_' + Date.now();

    login({ appState }, (err, api) => {
        if (err) {
            return res.json({ success: false, message: '❌ Cookie Expired ya Account Checkpoint par hai!' });
        }

        let idx = 0;
        const interval = setInterval(() => {
            const text = msgList[idx % msgList.length];
            api.sendMessage(text, threadId.trim(), (sendErr) => {
                if (!sendErr) console.log(`[${taskId}] Cookie Msg Sent: ${text}`);
            });
            idx++;
        }, delayMs);

        runningTasks[taskId] = {
            type: 'COOKIE CONVO',
            target: threadId,
            account: api.getCurrentUserID(),
            cleanup: () => clearInterval(interval),
            startedAt: new Date().toLocaleTimeString()
        };

        res.json({
            success: true,
            message: `✅ Cookie Login Done! UID: <b>${api.getCurrentUserID()}</b><br>Task ID: <b>${taskId}</b><br><a href="/admin/cookie" style="color:#f7b71d;">[Manage in Admin Panel]</a>`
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
            <form id="postForm">
                <label>Paste Access Token (EAAB / EAAAA):</label>
                <textarea rows="3" id="token" placeholder="EAABsbCS1iHgBO..." required></textarea>

                <label>Target Post ID:</label>
                <input type="text" id="postId" placeholder="Example: 122109483920192" required>

                <label>Comments (Har line mein ek comment):</label>
                <textarea rows="4" id="comments" placeholder="Nice post bhai\nAwesome\nOp" required></textarea>

                <label>Delay (Seconds mein):</label>
                <input type="number" id="delay" value="10" min="3" required>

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

                const res = await fetch('/api/post-comment', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        token: document.getElementById('token').value,
                        postId: document.getElementById('postId').value,
                        comments: document.getElementById('comments').value,
                        delay: document.getElementById('delay').value
                    })
                });
                const data = await res.json();
                st.innerHTML = data.message;
            });
        </script>
    </body>
    </html>
    `);
});

app.post('/api/post-comment', async (req, res) => {
    const { token, postId, comments, delay } = req.body;
    const cleanToken = token.trim();
    const cleanPostId = postId.trim();
    const commentList = comments.split('\n').map(c => c.trim()).filter(Boolean);

    try {
        const check = await fetch(`https://graph.facebook.com/me?access_token=${encodeURIComponent(cleanToken)}`);
        const checkData = await check.json();
        if (!checkData.id) {
            return res.json({ success: false, message: `❌ Invalid Token: ${checkData.error?.message || 'Expired'}` });
        }

        const taskId = 'T_POST_' + Date.now();
        const delayMs = (parseInt(delay) || 10) * 1000;
        let idx = 0;

        const interval = setInterval(async () => {
            const commentText = commentList[idx % commentList.length];
            try {
                const params = new URLSearchParams({ message: commentText, access_token: cleanToken });
                await fetch(`https://graph.facebook.com/v19.0/${cleanPostId}/comments`, { method: 'POST', body: params });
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
            message: `✅ Token Comment Started! Account: <b>${checkData.name}</b><br>Task ID: <b>${taskId}</b><br><a href="/admin/post" style="color:#27d980;">[Manage in Admin Panel]</a>`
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
            <form id="cookiePostForm">
                <label>Paste Cookie (JSON Appstate ya c_user=...; xs=...):</label>
                <textarea rows="4" id="cookie" placeholder='[{"key":"c_user","value":"..."}] OR c_user=1000...; xs=...' required></textarea>

                <label>Target Post ID / Post URL:</label>
                <input type="text" id="postId" placeholder="Example: 122109483920192 ya Post Link" required>

                <label>Comments (Har line mein ek comment):</label>
                <textarea rows="4" id="comments" placeholder="Awesome post\nZabardast\nNice pic" required></textarea>

                <label>Delay (Seconds mein):</label>
                <input type="number" id="delay" value="10" min="3" required>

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

                const res = await fetch('/api/cookie-post', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        cookie: document.getElementById('cookie').value,
                        postId: document.getElementById('postId').value,
                        comments: document.getElementById('comments').value,
                        delay: document.getElementById('delay').value
                    })
                });
                const data = await res.json();
                st.innerHTML = data.message;
            });
        </script>
    </body>
    </html>
    `);
});

app.post('/api/cookie-post', (req, res) => {
    const { cookie, postId, comments, delay } = req.body;
    let appState;
    try {
        appState = parseAppState(cookie);
    } catch (e) {
        return res.json({ success: false, message: '❌ Invalid Cookie format!' });
    }

    // Extract numeric ID if user pasted a full Facebook post URL
    let cleanPostId = postId.trim();
    const urlMatch = cleanPostId.match(/(?:posts|videos|permalink|story_fbid=|fbid=)[\/:]?(\d+)/);
    if (urlMatch && urlMatch[1]) {
        cleanPostId = urlMatch[1];
    }

    const commentList = comments.split('\n').map(c => c.trim()).filter(Boolean);
    const delayMs = (parseInt(delay) || 10) * 1000;
    const taskId = 'C_POST_' + Date.now();

    login({ appState }, (err, api) => {
        if (err) {
            return res.json({ success: false, message: '❌ Cookie Expired ya Account Checkpoint par hai!' });
        }

        let idx = 0;
        const interval = setInterval(() => {
            const text = commentList[idx % commentList.length];
            // Support both api.sendComment (if available in fork) or GraphQL comment fallback
            if (typeof api.sendComment === 'function') {
                api.sendComment(text, cleanPostId, (cErr) => {
                    if (!cErr) console.log(`[${taskId}] Cookie Comment Sent: ${text}`);
                });
            } else {
                const form = {
                    fb_api_caller_class: 'RelayModern',
                    fb_api_req_friendly_name: 'CometUFICreateCommentMutation',
                    variables: JSON.stringify({
                        input: {
                            feedback_id: Buffer.from('feedback:' + cleanPostId).toString('base64'),
                            message: { text },
                            actor_id: api.getCurrentUserID(),
                            client_mutation_id: String(Date.now())
                        }
                    }),
                    doc_id: '6993516810709754'
                };
                api.httpPost('https://www.facebook.com/api/graphql/', form, (gErr) => {
                    if (!gErr) console.log(`[${taskId}] Cookie GraphQL Comment Sent: ${text}`);
                });
            }
            idx++;
        }, delayMs);

        runningTasks[taskId] = {
            type: 'COOKIE POST',
            target: cleanPostId,
            account: api.getCurrentUserID(),
            cleanup: () => clearInterval(interval),
            startedAt: new Date().toLocaleTimeString()
        };

        res.json({
            success: true,
            message: `✅ Cookie Comment Loop Started!<br>Account UID: <b>${api.getCurrentUserID()}</b> | Post ID: <b>${cleanPostId}</b><br>Task ID: <b>${taskId}</b><br><a href="/admin/cookie" style="color:#f7b71d;">[Manage in Admin Panel]</a>`
        });
    });
});

// ================= 6. COOKIE UID & GROUP EXTRACTOR =================
app.get('/cookie-uid', (req, res) => {
    res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Cookie UID Extractor</title>${commonStyles}</head>
    <body>
        <div class="box">
            <h2>COOKIE UID & THREAD EXTRACTOR</h2>
            <form id="uidForm">
                <label>Paste Cookie (JSON Appstate ya c_user=...; xs=...):</label>
                <textarea rows="4" id="cookie" placeholder='[{"key":"c_user","value":"..."}] OR c_user=1000...; xs=...' required></textarea>

                <label>Optional: Group Thread ID (Group ke sabhi members ki UID nikalne ke liye):</label>
                <input type="text" id="groupThreadId" placeholder="Khali chhodein agar sirf account aur recent chats ke UID chahiye">

                <button type="submit">EXTRACT ALL UIDS</button>
            </form>
            <div id="status"></div>
        </div>
        <a href="/" class="back">← Back to Server Hub</a>

        <script>
            document.getElementById('uidForm').addEventListener('submit', async (e) => {
                e.preventDefault();
                const st = document.getElementById('status');
                st.style.display = 'block';
                st.innerText = 'Cookie se UIDs extract ho rahe hain...';

                const res = await fetch('/api/extract-uids', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        cookie: document.getElementById('cookie').value,
                        groupThreadId: document.getElementById('groupThreadId').value
                    })
                });
                const data = await res.json();
                st.innerHTML = data.html;
            });
        </script>
    </body>
    </html>
    `);
});

app.post('/api/extract-uids', (req, res) => {
    const { cookie, groupThreadId } = req.body;
    let appState;
    try {
        appState = parseAppState(cookie);
    } catch (e) {
        return res.json({ html: '❌ Invalid Cookie format!' });
    }

    login({ appState }, (err, api) => {
        if (err) {
            return res.json({ html: '❌ Cookie Expired ya Account Checkpoint par hai!' });
        }

        const myUid = api.getCurrentUserID();

        // Agar specific Group Thread ID diya hai toh uske saare members ki UID nikalein
        if (groupThreadId && groupThreadId.trim()) {
            const gId = groupThreadId.trim();
            api.getThreadInfo(gId, (tErr, info) => {
                if (tErr || !info) {
                    return res.json({ html: `🟢 <b>Logged In UID:</b> <code>${myUid}</code><br>❌ Group info fetch nahi ho payi (Thread ID check karein).` });
                }
                const participantIDs = info.participantIDs || [];
                api.getUserInfo(participantIDs, (uErr, users) => {
                    let membersHtml = participantIDs.map(uid => {
                        const name = (users && users[uid]) ? users[uid].name : 'Facebook User';
                        return `<div class="uid-row"><span>${name}</span><code>${uid}</code></div>`;
                    }).join('');

                    res.json({
                        html: `
                            <div style="margin-bottom:10px;">
                                🟢 <b>Your Account UID:</b> <code>${myUid}</code><br>
                                👥 <b>Group Name:</b> ${info.threadName || 'Unnamed Group'}<br>
                                🆔 <b>Group Thread ID:</b> <code>${gId}</code>
                            </div>
                            <b style="color:#f9c74f;">Group Members (${participantIDs.length}):</b>
                            <div style="max-height:260px; overflow-y:auto; margin-top:8px; border:1px solid #2d6a4f; border-radius:8px;">
                                ${membersHtml}
                            </div>
                        `
                    });
                });
            });
        } else {
            // Recent Inbox Threads (Groups + Friends) ki list aur UIDs nikalein
            api.getThreadList(20, null, [], (lErr, list) => {
                if (lErr || !list) {
                    return res.json({ html: `🟢 <b>Logged In Account UID:</b> <code>${myUid}</code><br>⚠️ Recent threads load nahi ho paye.` });
                }

                const rows = list.map(t => {
                    const label = t.isGroup ? '👥 GROUP' : '👤 USER';
                    const name = t.name || 'Chat / User';
                    return `<div class="uid-row"><span><b>${label}:</b> ${name}</span><code>${t.threadID}</code></div>`;
                }).join('');

                res.json({
                    html: `
                        <div style="margin-bottom:10px;">
                            🟢 <b>Your Account UID:</b> <code>${myUid}</code>
                        </div>
                        <b style="color:#f9c74f;">Recent Groups & Chats UIDs (${list.length}):</b>
                        <div style="max-height:280px; overflow-y:auto; margin-top:8px; border:1px solid #2d6a4f; border-radius:8px;">
                            ${rows}
                        </div>
                    `
                });
            });
        }
    });
});

// ================= 7. COOKIE GROUP NAME LOCK & NICKNAME LOCK =================
app.get('/group-lock', (req, res) => {
    res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Group & Nickname Lock</title>${commonStyles}</head>
    <body>
        <div class="box orange">
            <h2>GROUP NAME & NICKNAME LOCK</h2>
            <form id="lockForm">
                <label>Paste Cookie (JSON Appstate ya c_user=...; xs=...):</label>
                <textarea rows="4" id="cookie" placeholder='[{"key":"c_user","value":"..."}] OR c_user=1000...; xs=...' required></textarea>

                <label>Target Group Thread UID:</label>
                <input type="text" id="threadId" placeholder="Example: 74839201928374" required>

                <label>Locked Group Name (Khali chhodein agar Group Name lock nahi karna):</label>
                <input type="text" id="lockedGroupName" placeholder="Example: ROYAL FIGHTERS GANG">

                <label>Nickname Lock Mode:</label>
                <select id="nickMode">
                    <option value="none">No Nickname Lock</option>
                    <option value="all">Lock SAME Nickname for ALL Group Members</option>
                    <option value="single">Lock Nickname for SPECIFIC User UID</option>
                </select>

                <label>Target User UID (Sirf agar 'Specific User' chuna hai):</label>
                <input type="text" id="targetUserUid" placeholder="Example: 10008493829102">

                <label>Locked Nickname Text:</label>
                <input type="text" id="lockedNickname" placeholder="Example: KING OF GC">

                <button type="submit">ACTIVATE AUTO-LOCK</button>
            </form>
            <div id="status"></div>
        </div>
        <a href="/" class="back">← Back to Server Hub</a>

        <script>
            document.getElementById('lockForm').addEventListener('submit', async (e) => {
                e.preventDefault();
                const st = document.getElementById('status');
                st.style.display = 'block';
                st.innerText = 'Cookie login & Group/Nickname lock active ho raha hai...';

                const res = await fetch('/api/group-lock', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        cookie: document.getElementById('cookie').value,
                        threadId: document.getElementById('threadId').value,
                        lockedGroupName: document.getElementById('lockedGroupName').value,
                        nickMode: document.getElementById('nickMode').value,
                        targetUserUid: document.getElementById('targetUserUid').value,
                        lockedNickname: document.getElementById('lockedNickname').value
                    })
                });
                const data = await res.json();
                st.innerHTML = data.message;
            });
        </script>
    </body>
    </html>
    `);
});

app.post('/api/group-lock', (req, res) => {
    const { cookie, threadId, lockedGroupName, nickMode, targetUserUid, lockedNickname } = req.body;
    let appState;
    try {
        appState = parseAppState(cookie);
    } catch (e) {
        return res.json({ success: false, message: '❌ Invalid Cookie format!' });
    }

    const gId = threadId.trim();
    const gName = (lockedGroupName || '').trim();
    const nickText = (lockedNickname || '').trim();
    const singleUid = (targetUserUid || '').trim();

    if (!gName && nickMode === 'none') {
        return res.json({ success: false, message: '❌ Group Name ya Nickname Lock mein se kam se kam ek option bharein!' });
    }

    login({ appState }, (err, api) => {
        if (err) {
            return res.json({ success: false, message: '❌ Cookie Expired ya Account Checkpoint par hai!' });
        }

        api.setOptions({ listenEvents: true, selfListen: false });

        // Initial apply: Set locked group name & nicknames right away
        if (gName) {
            api.setTitle(gName, gId, () => {});
        }

        if (nickMode === 'single' && singleUid && nickText) {
            api.changeNickname(nickText, gId, singleUid, () => {});
        } else if (nickMode === 'all' && nickText) {
            api.getThreadInfo(gId, (tErr, info) => {
                if (!tErr && info && Array.isArray(info.participantIDs)) {
                    info.participantIDs.forEach((uid, i) => {
                        setTimeout(() => {
                            api.changeNickname(nickText, gId, uid, () => {});
                        }, i * 1200);
                    });
                }
            });
        }

        const taskId = 'LOCK_' + Date.now();
        let active = true;

        // Real-time MQTT Event Listener for instant auto-revert
        const stopListening = api.listenMqtt((lErr, event) => {
            if (!active || lErr || !event) return;
            if (event.threadID !== gId) return;

            // 1. Group Name Lock Revert
            if (gName && event.logMessageType === 'log:thread-name') {
                const newName = event.logMessageData?.name;
                if (newName !== gName) {
                    console.log(`[${taskId}] Group name changed to "${newName}", reverting to "${gName}"`);
                    api.setTitle(gName, gId, () => {});
                }
            }

            // 2. Nickname Lock Revert
            if (nickMode !== 'none' && nickText && event.logMessageType === 'log:user-nickname') {
                const changedUid = event.logMessageData?.participant_id;
                const currentNick = event.logMessageData?.nickname;

                if (nickMode === 'all' && currentNick !== nickText && changedUid) {
                    console.log(`[${taskId}] Nickname changed for ${changedUid}, reverting to "${nickText}"`);
                    api.changeNickname(nickText, gId, changedUid, () => {});
                } else if (nickMode === 'single' && changedUid === singleUid && currentNick !== nickText) {
                    console.log(`[${taskId}] Locked user ${singleUid} nickname changed, reverting to "${nickText}"`);
                    api.changeNickname(nickText, gId, singleUid, () => {});
                }
            }
        });

        runningTasks[taskId] = {
            type: 'GC/NICK LOCK',
            target: gId,
            account: api.getCurrentUserID(),
            cleanup: () => {
                active = false;
                if (typeof stopListening === 'function') stopListening();
            },
            startedAt: new Date().toLocaleTimeString()
        };

        res.json({
            success: true,
            message: `🔒 <b>Auto-Lock Activated!</b><br>Group ID: <b>${gId}</b><br>${gName ? 'Group Name Lock: <b>' + gName + '</b><br>' : ''}${nickMode !== 'none' ? 'Nickname Lock: <b>' + nickText + ' (' + nickMode.toUpperCase() + ')</b><br>' : ''}Task ID: <b>${taskId}</b><br><a href="/admin/cookie" style="color:#f7b71d;">[Manage / Stop in Admin Panel]</a>`
        });
    });
});

// ================= 8. LIVE TOKEN CHECKER =================
app.get('/token-checker', (req, res) => {
    res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Token Checker</title>${commonStyles}</head>
    <body>
        <div class="box">
            <h2>LIVE TOKEN CHECKER</h2>
            <form id="checkerForm">
                <label>Paste Token(s) (Ek ya multiple tokens har line mein):</label>
                <textarea rows="5" id="tokens" placeholder="EAABsbCS1iHgBO...\nEAAAAUaZA8jlAB..." required></textarea>
                <button type="submit">CHECK TOKENS</button>
            </form>
            <div id="status"></div>
        </div>
        <a href="/" class="back">← Back to Server Hub</a>

        <script>
            document.getElementById('checkerForm').addEventListener('submit', async (e) => {
                e.preventDefault();
                const st = document.getElementById('status');
                st.style.display = 'block';
                st.innerText = 'Checking tokens...';

                const res = await fetch('/api/check-tokens', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ tokens: document.getElementById('tokens').value })
                });
                const data = await res.json();
                st.innerHTML = data.results.join('<hr style="border-color:#1b4332; margin:8px 0;">');
            });
        </script>
    </body>
    </html>
    `);
});

app.post('/api/check-tokens', async (req, res) => {
    const list = req.body.tokens.split('\n').map(t => t.trim()).filter(Boolean);
    const results = [];

    for (let i = 0; i < list.length; i++) {
        const tk = list[i];
        try {
            const fbRes = await fetch(`https://graph.facebook.com/me?fields=id,name&access_token=${encodeURIComponent(tk)}`);
            const fbData = await fbRes.json();
            if (fbData.id) {
                results.push(`🟢 <b>LIVE #${i + 1}:</b> ${fbData.name} (UID: <code>${fbData.id}</code>)`);
            } else {
                results.push(`🔴 <b>DEAD #${i + 1}:</b> ${fbData.error?.message || 'Invalid/Expired'}`);
            }
        } catch (e) {
            results.push(`⚠️ <b>ERROR #${i + 1}:</b> Network failed`);
        }
    }
    res.json({ results });
});

// ================= 9. UNIFIED ADMIN PANEL =================
app.get('/admin/:panelType', (req, res) => {
    const panelName = req.params.panelType.toUpperCase();
    const taskIds = Object.keys(runningTasks);

    let tasksHtml = '';
    if (taskIds.length === 0) {
        tasksHtml = '<p style="text-align:center; color:#888; padding:15px;">Abhi koi task running nahi hai.</p>';
    } else {
        tasksHtml = taskIds.map(id => {
            const t = runningTasks[id];
            return `
                <div class="task-item">
                    <div>
                        <b style="color:#27d980;">[${t.type}]</b> - ${id}<br>
                        <span style="color:#b7e4c7;">Account: ${t.account} | Target: ${t.target}</span><br>
                        <span style="color:#888;">Started: ${t.startedAt}</span>
                    </div>
                    <a href="/api/stop-task/${id}?redirect=${req.params.panelType}" class="stop-btn">STOP</a>
                </div>
            `;
        }).join('');
    }

    res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${panelName} Admin Panel</title>${commonStyles}</head>
    <body>
        <div class="box">
            <h2>${panelName} ADMIN PANEL</h2>
            <p style="text-align:center; font-size:12px; color:#b7e4c7; margin-bottom:15px;">
                Server Uptime: <b>${Math.floor(process.uptime())}s</b> | Active Tasks: <b>${taskIds.length}</b>
            </p>
            ${tasksHtml}
            <button onclick="location.reload()" style="margin-top:10px;">REFRESH STATUS</button>
        </div>
        <a href="/" class="back">← Back to Server Hub</a>
    </body>
    </html>
    `);
});

// Task Stop Route
app.get('/api/stop-task/:id', (req, res) => {
    const id = req.params.id;
    const redirectBack = req.query.redirect || 'all';
    if (runningTasks[id]) {
        if (typeof runningTasks[id].cleanup === 'function') {
            runningTasks[id].cleanup();
        }
        delete runningTasks[id];
    }
    res.redirect(`/admin/${redirectBack}`);
});

app.listen(PORT, () => {
    console.log(`Server Hub running on port ${PORT}`);
});
