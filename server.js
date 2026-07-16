'use strict';
// HTTP server: static hosting for public/ + SSE stream at /api/events.
// Polls lib/sessions every POLL_MS, diffs against the previous snapshot, and
// pushes only what changed to every connected browser. Zero npm dependencies.

const http = require('http');
const https = require('https');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { scanSessions, parseAllMessages, diff, CONFIG, COLUMN_ORDER, STATUS_META } = require('./lib/sessions');

const PORT = process.env.PORT ? Number(process.env.PORT) : CONFIG.PORT;
// Bind address: default 127.0.0.1 (localhost only). Set HOST=0.0.0.0 to expose on
// the LAN so a phone on the same Wi-Fi can reach the dashboard.
const HOST = process.env.HOST || '127.0.0.1';
// Access token: empty = auth disabled (default, localhost-only). Set AUTH_TOKEN to
// require a cookie login before any page/SSE/API access — needed once HOST=0.0.0.0.
const AUTH_TOKEN = process.env.AUTH_TOKEN || '';
// Remote-Claude feature: let the web UI send prompts that drive `claude -p` headlessly
// and stream the result back. OFF by default. Requires ENABLE_REMOTE_CLAUDE=1 AND an
// AUTH_TOKEN (remote → tools → effectively RCE, so never enable without auth).
const ENABLE_REMOTE_CLAUDE = process.env.ENABLE_REMOTE_CLAUDE === '1';
const REMOTE_DEFAULT_CWD = process.env.REMOTE_CLAUDE_DEFAULT_CWD || __dirname;
const REMOTE_PERMISSION_MODE = process.env.REMOTE_CLAUDE_PERMISSION_MODE || 'bypass'; // bypass|acceptEdits|dontAsk
const REMOTE_ALLOWED_TOOLS = process.env.REMOTE_CLAUDE_ALLOWED_TOOLS || ''; // comma-list → --allowedTools
const REMOTE_MAX_MS = Number(process.env.REMOTE_CLAUDE_MAX_MS) || 10 * 60 * 1000;
const REMOTE_RESTRICT_CWDS = process.env.REMOTE_CLAUDE_RESTRICT_CWDS === '1';
const REMOTE_BIN = process.env.CLAUDE_BIN || 'claude';
if (ENABLE_REMOTE_CLAUDE && !AUTH_TOKEN) {
  console.error('[remote-claude] ENABLE_REMOTE_CLAUDE=1 要求同时设置 AUTH_TOKEN（远程可执行工具≈RCE）。已强制关闭远程功能。');
}
const REMOTE_ENABLED = ENABLE_REMOTE_CLAUDE && !!AUTH_TOKEN;
const POLL_MS = CONFIG.POLL_MS;

// HTTPS：让手机能用麦克风/语音（浏览器只在 https 或 localhost 才允许麦克风）。
// bash scripts/gen-cert.sh 生成 certs/{ca,server}.{crt,key}；证书存在则同时起 https。
const HTTPS_PORT = process.env.HTTPS_PORT ? Number(process.env.HTTPS_PORT) : (PORT === 4321 ? 4322 : PORT + 1);
const CERT_DIR = path.join(__dirname, 'certs');
let tlsOptions = null;
try {
  tlsOptions = {
    key: fs.readFileSync(path.join(CERT_DIR, 'server.key')),
    cert: fs.readFileSync(path.join(CERT_DIR, 'server.crt')),
  };
} catch (e) { /* 无证书 → HTTPS 不启用，仍可纯 HTTP 跑 */ }
const HTTPS_ENABLED = !!tlsOptions;
const PUBLIC_DIR = path.join(__dirname, 'public');

let lastCards = [];
const clients = new Set(); // active SSE responses

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

async function serveStatic(req, res) {
  let urlPath = req.url.split('?')[0];
  if (urlPath === '/') urlPath = '/index.html';
  // Map URL -> file under PUBLIC_DIR, blocking traversal.
  const rel = path.normalize(decodeURIComponent(urlPath)).replace(/^([\\/])+/, '');
  const full = path.normalize(path.join(PUBLIC_DIR, rel));
  const root = PUBLIC_DIR + path.sep;
  if (full !== PUBLIC_DIR && !full.startsWith(root)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('forbidden');
    return;
  }
  try {
    const data = await fsp.readFile(full);
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      // 前端单文件、改动频繁；no-cache 让浏览器每次验证，避免改完不生效（曾导致抽屉实时刷新修复看似无效）
      'Cache-Control': 'no-cache, no-transform',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
}

function sseSend(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

async function tick() {
  try {
    const cards = await scanSessions();
    const { changed, removed } = diff(lastCards, cards);
    lastCards = cards;
    if (!changed.length && !removed.length) return;
    for (const res of clients) {
      try {
        if (changed.length) sseSend(res, 'update', { changed });
        if (removed.length) sseSend(res, 'remove', { removed });
      } catch {
        clients.delete(res);
      }
    }
  } catch (e) {
    console.error('[tick] error:', e && e.message);
  }
}

// ---- access-token auth (env-gated; fully disabled when AUTH_TOKEN is unset) ----
// Cookie-based so it works with EventSource (which cannot send custom headers):
// visit the page once, POST /auth sets an HttpOnly cookie, then every later
// request (static, SSE, /api/*) carries it automatically.
function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// constant-time compare so token guesses don't leak length/prefix via timing
function tokenEquals(a, b) {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ba, bb); } catch { return false; }
}

function isAuthorized(req) {
  if (!AUTH_TOKEN) return true; // auth disabled
  return tokenEquals(parseCookies(req).kanban_token || '', AUTH_TOKEN);
}

function readBody(req, limit = 4096) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > limit) { req.destroy(); resolve(''); }
    });
    req.on('end', () => resolve(data));
    req.on('error', () => resolve(''));
  });
}

// binary body reader (for audio upload). Returns Buffer or null if over limit.
function readRawBody(req, limit = 25 * 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0, aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      chunks.push(c); size += c.length;
      if (size > limit) { aborted = true; req.destroy(); resolve(null); }
    });
    req.on('end', () => resolve(aborted ? null : Buffer.concat(chunks)));
    req.on('error', () => resolve(null));
  });
}

async function handleAuth(req, res) {
  let token = null;
  if (req.method === 'GET') {
    try { token = new URL(req.url, 'http://localhost').searchParams.get('token'); }
    catch { token = null; }
  } else if (req.method === 'POST') {
    token = new URLSearchParams(await readBody(req)).get('token') || null;
  }
  if (token && tokenEquals(token, AUTH_TOKEN)) {
    res.writeHead(302, {
      'Set-Cookie': `kanban_token=${encodeURIComponent(token)}; Path=/; Max-Age=2592000; SameSite=Lax; HttpOnly`,
      Location: '/',
    });
    res.end();
  } else {
    res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(loginHtml(true));
  }
}

function loginHtml(failed) {
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>登录 · Claude 会话看板</title>
<style>
  :root{--bg:#0d1117;--panel:#161b22;--border:#30363d;--text:#e6edf3;--dim:#8b949e;--idle:#58a6ff;--error:#f85149}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--text);
    font-family:-apple-system,"Segoe UI","Microsoft YaHei",Roboto,sans-serif;
    display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px}
  .card{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:24px;width:100%;max-width:320px}
  h1{font-size:16px;margin:0 0 4px}
  .sub{color:var(--dim);font-size:13px;margin:0 0 18px}
  label{display:block;font-size:12px;color:var(--dim);margin-bottom:6px}
  input{width:100%;background:#0d1117;border:1px solid var(--border);color:var(--text);border-radius:6px;padding:10px 12px;font-size:16px;outline:none}
  input:focus{border-color:var(--idle)}
  button{margin-top:14px;width:100%;background:var(--idle);color:#0d1117;border:0;border-radius:6px;padding:10px;font-size:14px;font-weight:600;cursor:pointer}
  .err{color:var(--error);font-size:12px;margin-top:12px;text-align:center}
</style></head>
<body>
<form class="card" method="POST" action="/auth">
  <h1><span style="color:var(--idle)">●</span> Claude 会话看板</h1>
  <p class="sub">请输入访问令牌</p>
  <label for="t">令牌</label>
  <input id="t" name="token" type="password" autocomplete="current-password" autofocus required />
  <button type="submit">进入</button>${failed ? '\n  <div class="err">令牌错误，请重试</div>' : ''}
</form>
</body></html>`;
}

// non-internal IPv4s, for printing a ready-to-type phone URL when HOST=0.0.0.0.
// Skips 169.254.* (APIPA link-local — only assigned on DHCP failure, unreachable
// from a phone) to keep the hint free of VMware/virtual adapter noise.
function listLanIps() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const n of nets[name] || []) {
      if (n && !n.internal && n.family === 'IPv4' && !n.address.startsWith('169.254.')) {
        ips.push(n.address);
      }
    }
  }
  return ips;
}

// ---- remote-claude: spawn `claude -p` headlessly and stream output to browsers ----
const activeChildren = new Map(); // sessionId -> { child, startedAt, cwd, timer }

function broadcastStream(payload) {
  for (const res of clients) {
    try { sseSend(res, 'stream', payload); }
    catch { clients.delete(res); }
  }
}

function emitMsg(sessionId, msg) {
  broadcastStream({ sessionId, phase: 'message', msg, done: false });
}

function jsonRes(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

async function readJson(req) {
  try { return JSON.parse((await readBody(req, 65536)) || '{}'); }
  catch { return {}; }
}

function safeJson(v) {
  try { return typeof v === 'string' ? v : JSON.stringify(v); } catch { return String(v); }
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (b && b.type === 'text' ? b.text : '')).join('');
  try { return JSON.stringify(content); } catch { return String(content); }
}

function buildPermissionArgs() {
  if (REMOTE_ALLOWED_TOOLS) {
    return ['--allowedTools', ...REMOTE_ALLOWED_TOOLS.split(',').map((s) => s.trim()).filter(Boolean)];
  }
  if (REMOTE_PERMISSION_MODE === 'acceptEdits' || REMOTE_PERMISSION_MODE === 'dontAsk') {
    return ['--permission-mode', REMOTE_PERMISSION_MODE];
  }
  return ['--dangerously-skip-permissions']; // bypass (default)
}

function knownCwds() {
  const set = new Set();
  for (const c of lastCards) if (c.projectPath) set.add(c.projectPath);
  return Array.from(set);
}

// Parse one stream-json NDJSON line from claude stdout → stream SSE events.
// Defensive: never throws on a malformed/unknown line. Per-token deltas are NOT
// forwarded (too noisy); only full messages (assistant/user/result) + init, which
// gives one event per agentic step — good enough for live UX. See plan.
function handleClaudeLine(line, sessionId) {
  if (!line) return;
  let obj;
  try { obj = JSON.parse(line); }
  catch { emitMsg(sessionId, { role: 'system', kind: 'stderr', text: line }); return; }

  const t = obj.type;
  if (t === 'system') {
    if (obj.subtype === 'init') {
      emitMsg(sessionId, { role: 'system', kind: 'init', text: '已启动' + (obj.model ? ' · 模型 ' + obj.model : '') });
    }
    return; // status / thinking_tokens / api_retry → ignored (noisy/redundant)
  }
  if (t === 'assistant') {
    for (const b of (obj.message && obj.message.content) || []) {
      if (!b) continue;
      if (b.type === 'text') emitMsg(sessionId, { role: 'assistant', kind: 'assistant', text: b.text || '' });
      else if (b.type === 'thinking') emitMsg(sessionId, { role: 'assistant', kind: 'thinking', text: b.thinking || '' });
      else if (b.type === 'tool_use') emitMsg(sessionId, { role: 'assistant', kind: 'tool_use', name: b.name || '?', input: safeJson(b.input) });
    }
    return;
  }
  if (t === 'user') {
    for (const b of (obj.message && obj.message.content) || []) {
      if (b && b.type === 'tool_result') {
        emitMsg(sessionId, { role: 'tool', kind: b.is_error ? 'error' : 'tool_result', text: toolResultText(b.content) });
      }
    }
    return;
  }
  if (t === 'result') {
    const secs = obj.duration_ms ? Math.round(obj.duration_ms / 1000) + 's' : '';
    emitMsg(sessionId, { role: 'system', kind: 'done', text: '完成' + (secs ? ' · 用时 ' + secs : '') });
    return;
  }
  console.warn('[claude-line] unknown:', String(line).slice(0, 200));
}

// Spawn claude -p, stream stdout/stderr line-by-line to all browsers via SSE.
function runClaude(args, { cwd, sessionId, input }) {
  const isWin = process.platform === 'win32';
  const childEnv = Object.assign({}, process.env, {
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(REMOTE_MAX_MS),
  });
  let child;
  try {
    child = spawn(REMOTE_BIN, args, { cwd, env: childEnv, shell: isWin });
  } catch (e) {
    emitMsg(sessionId, { role: 'system', kind: 'stderr', text: '无法启动 claude：' + (e && e.message) });
    broadcastStream({ sessionId, phase: 'end', msg: null, done: true, exitCode: -1 });
    return null;
  }
  const timer = setTimeout(() => {
    try { child.kill('SIGTERM'); } catch {}
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 3000);
  }, REMOTE_MAX_MS);
  activeChildren.set(sessionId, { child, startedAt: Date.now(), cwd, timer });
  broadcastStream({ sessionId, phase: 'start', msg: null, done: false });

  let outBuf = '', errBuf = '';
  child.stdout.on('data', (chunk) => {
    outBuf += chunk.toString();
    let i;
    while ((i = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, i).replace(/\r$/, '');
      outBuf = outBuf.slice(i + 1);
      handleClaudeLine(line, sessionId);
    }
  });
  child.stderr.on('data', (chunk) => {
    errBuf += chunk.toString();
    let i;
    while ((i = errBuf.indexOf('\n')) >= 0) {
      const line = errBuf.slice(0, i).replace(/\r$/, '');
      errBuf = errBuf.slice(i + 1);
      if (line.trim()) emitMsg(sessionId, { role: 'system', kind: 'stderr', text: line });
    }
  });
  child.on('error', (e) => emitMsg(sessionId, { role: 'system', kind: 'stderr', text: '进程错误：' + (e && e.message) }));
  child.on('close', (code) => {
    clearTimeout(timer);
    if (outBuf.trim()) handleClaudeLine(outBuf, sessionId);
    if (errBuf.trim()) emitMsg(sessionId, { role: 'system', kind: 'stderr', text: errBuf.trim() });
    activeChildren.delete(sessionId);
    broadcastStream({ sessionId, phase: 'end', msg: null, done: true, exitCode: code == null ? -1 : code });
  });
  // Feed the prompt via stdin (avoids cmd-line arg quoting/space/special-char issues,
  // especially under shell:true on Windows where spaces split the message).
  try {
    if (input) child.stdin.write(input);
    child.stdin.end();
  } catch (e) {
    emitMsg(sessionId, { role: 'system', kind: 'stderr', text: '写入 claude stdin 失败：' + (e && e.message) });
  }
  child.stdin.on('error', () => {}); // suppress EPIPE if claude exits before reading stdin
  return child;
}

// (A) continue an existing session: claude -p --resume <id> in that session's cwd
async function handleSessionSend(req, res, id) {
  if (!REMOTE_ENABLED) return jsonRes(res, 404, { error: 'remote claude disabled' });
  const msg = ((await readJson(req)).message || '').toString();
  if (!msg.trim()) return jsonRes(res, 400, { error: 'empty message' });
  const card = lastCards.find((c) => c.sessionId === id);
  if (!card) return jsonRes(res, 404, { error: 'session not found' });
  if (!card.projectPath) return jsonRes(res, 409, { error: '该会话无 cwd，无法续接' });
  if (activeChildren.has(id)) return jsonRes(res, 409, { error: '该会话已有任务在运行，请等它结束' });
  if (card.status === 'running' || card.status === 'waiting') {
    return jsonRes(res, 409, { error: '会话忙（' + card.status + '），请等当前轮次结束' });
  }
  const args = ['-p', '--resume', id, '--output-format', 'stream-json', '--verbose', ...buildPermissionArgs()];
  runClaude(args, { cwd: card.projectPath, sessionId: id, input: msg });
  jsonRes(res, 200, { ok: true, sessionId: id, cwd: card.projectPath });
}

// (B) new task: claude -p --session-id <fresh uuid> in chosen/default cwd
async function handleNewTask(req, res) {
  if (!REMOTE_ENABLED) return jsonRes(res, 404, { error: 'remote claude disabled' });
  const body = await readJson(req);
  const msg = (body.message || '').toString();
  if (!msg.trim()) return jsonRes(res, 400, { error: 'empty message' });
  let cwd = (body.cwd || '').toString() || REMOTE_DEFAULT_CWD;
  if (REMOTE_RESTRICT_CWDS) {
    const known = knownCwds();
    if (!known.includes(cwd)) return jsonRes(res, 400, { error: 'cwd 不在已知项目路径内', allowed: known });
  }
  const newId = crypto.randomUUID();
  const args = ['-p', '--session-id', newId, '--output-format', 'stream-json', '--verbose', ...buildPermissionArgs()];
  runClaude(args, { cwd, sessionId: newId, input: msg });
  jsonRes(res, 200, { ok: true, sessionId: newId, cwd });
}

// ---- whisper transcription (persistent worker; loads model once) ----
// Phone语音走 MediaRecorder 录音 → 上传 → 这里转写。不依赖 Google/GMS。
const WHISPER_PY = process.env.REMOTE_WHISPER_PY ||
  path.join(__dirname, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin',
    process.platform === 'win32' ? 'python.exe' : 'python');
const WHISPER_SCRIPT = path.join(__dirname, 'lib', 'whisper_worker.py');
const WHISPER_TIMEOUT_MS = Number(process.env.REMOTE_WHISPER_TIMEOUT_MS) || 120000;
let whisper = null; // { proc, queue:[{resolve,timer}], ready, failed, readyResolvers:[fn] }

function startWhisper() {
  const env = Object.assign({}, process.env, {
    REMOTE_WHISPER_MODEL: process.env.REMOTE_WHISPER_MODEL || 'small',
    REMOTE_WHISPER_DEVICE: process.env.REMOTE_WHISPER_DEVICE || 'cuda',
    REMOTE_WHISPER_COMPUTE: process.env.REMOTE_WHISPER_COMPUTE || 'float16',
    REMOTE_WHISPER_LANG: process.env.REMOTE_WHISPER_LANG || 'zh',
    PYTHONUTF8: '1',              // 强制 Python UTF-8 模式（否则 Windows 默认 cp936 → 中文乱码）
    PYTHONIOENCODING: 'utf-8',
  });
  let proc;
  try {
    proc = spawn(WHISPER_PY, [WHISPER_SCRIPT], { env, windowsHide: true, shell: false });
  } catch (e) {
    whisper = { proc: null, queue: [], ready: false, failed: 'spawn: ' + (e && e.message), readyResolvers: [] };
    console.error('[whisper] ' + whisper.failed);
    return;
  }
  const w = { proc, queue: [], ready: false, failed: null, readyResolvers: [] };
  whisper = w;
  const fireReady = () => { w.readyResolvers.splice(0).forEach((r) => { try { r(); } catch (e) {} }); };
  let outBuf = '', errBuf = '';
  proc.stdout.on('data', (chunk) => {
    outBuf += chunk.toString();
    let i;
    while ((i = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, i).trim(); outBuf = outBuf.slice(i + 1);
      if (!line) continue;
      const next = w.queue.shift();
      if (next) {
        let obj; try { obj = JSON.parse(line); } catch (e) { obj = { ok: false, error: 'bad worker output' }; }
        next.resolve(obj);
      }
    }
  });
  proc.stderr.on('data', (chunk) => {
    errBuf += chunk.toString();
    let i;
    while ((i = errBuf.indexOf('\n')) >= 0) {
      const line = errBuf.slice(0, i).trim(); errBuf = errBuf.slice(i + 1);
      if (!line) continue;
      if (line.startsWith('READY')) { w.ready = true; console.log('[whisper] ' + line); fireReady(); }
      else if (line.startsWith('NO_DEP') || line.startsWith('LOAD_FAIL')) {
        w.failed = line; console.error('[whisper] ' + line); fireReady();
        let n; while ((n = w.queue.shift())) { n.resolve({ ok: false, error: line }); }
      } else console.error('[whisper] ' + line);
    }
  });
  proc.stdin.on('error', () => {});
  proc.on('error', (e) => { w.failed = (w.failed || ('proc error: ' + (e && e.message))); fireReady(); });
  proc.on('close', (code) => {
    console.error('[whisper] worker exited code=' + code + (w.failed ? ' (' + w.failed + ')' : ''));
    let n; while ((n = w.queue.shift())) { n.resolve({ ok: false, error: w.failed || ('worker exited ' + code) }); }
    fireReady();
    if (whisper === w) whisper = null;
  });
}

function ensureWhisper() {
  return new Promise((resolve) => {
    if (!whisper) startWhisper();
    if (!whisper) return resolve();
    if (whisper.ready || whisper.failed) return resolve();
    whisper.readyResolvers.push(resolve);
  });
}

function transcribeFile(filePath) {
  return ensureWhisper().then(() => new Promise((resolve) => {
    if (!whisper) return resolve({ ok: false, error: 'worker unavailable' });
    if (whisper.failed) return resolve({ ok: false, error: whisper.failed });
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => finish({ ok: false, error: 'transcribe timeout' }), WHISPER_TIMEOUT_MS);
    whisper.queue.push({ resolve: finish, timer });
    try { whisper.proc.stdin.write(filePath + '\n'); }
    catch (e) { finish({ ok: false, error: 'write fail: ' + (e && e.message) }); }
  }));
}

// POST /api/transcribe — raw audio body (webm/opus from MediaRecorder) → { ok, text }
async function handleTranscribe(req, res) {
  const buf = await readRawBody(req, 25 * 1024 * 1024);
  if (!buf) return jsonRes(res, 413, { error: '音频过大（>25MB）' });
  const tmp = path.join(os.tmpdir(), 'kanban-voice-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.webm');
  try {
    await fsp.writeFile(tmp, buf);
    const r = await transcribeFile(tmp);
    if (!r.ok) return jsonRes(res, 500, { error: r.error || 'transcribe failed' });
    jsonRes(res, 200, { ok: true, text: r.text || '' });
  } catch (e) {
    jsonRes(res, 500, { error: String(e && e.message) });
  } finally {
    fsp.unlink(tmp).catch(() => {});
  }
}

const handler = async (req, res) => {
  const urlPath = req.url.split('?')[0];

  // ---- access-token gate (only active when AUTH_TOKEN is set) ----
  // /ca.crt 豁免：手机装证书时可能尚未登录，且 CA 公钥泄露无害。
  if (AUTH_TOKEN && urlPath !== '/ca.crt' && urlPath !== '/cacert') {
    if (urlPath === '/auth') return handleAuth(req, res);
    if (!isAuthorized(req)) {
      if (urlPath.startsWith('/api/')) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(loginHtml(false));
      }
      return;
    }
  }

  if (req.url === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    res.write('retry: 3000\n\n');
    // full snapshot so a freshly connected client renders immediately
    sseSend(res, 'snapshot', {
      cards: lastCards,
      columnOrder: COLUMN_ORDER,
      statusMeta: STATUS_META,
    });
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, sessions: lastCards.length }));
    return;
  }
  // 供手机下载 CA 根证书（装信任后 https 才能用麦克风）
  if (req.method === 'GET' && (urlPath === '/ca.crt' || urlPath === '/cacert')) {
    try {
      const ca = fs.readFileSync(path.join(CERT_DIR, 'ca.crt'));
      res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'attachment; filename="kanban-ca.crt"' });
      res.end(ca);
    } catch (e) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('ca.crt 未找到；先 bash scripts/gen-cert.sh 生成证书。');
    }
    return;
  }
  // ---- remote-claude feature ----
  if (req.method === 'GET' && urlPath === '/api/remote') {
    jsonRes(res, 200, {
      enabled: REMOTE_ENABLED,
      defaultCwd: REMOTE_DEFAULT_CWD,
      cwds: knownCwds(),
      permissionMode: REMOTE_ALLOWED_TOOLS ? 'allowlist' : REMOTE_PERMISSION_MODE,
    });
    return;
  }
  if (req.method === 'POST') {
    let purl; try { purl = new URL(req.url, 'http://localhost'); } catch { purl = null; }
    if (urlPath === '/api/transcribe') return handleTranscribe(req, res);
    if (purl && purl.pathname === '/api/task') return handleNewTask(req, res);
    const sm = purl && purl.pathname.match(/^\/api\/session\/([^/]+)\/send$/);
    if (sm) return handleSessionSend(req, res, decodeURIComponent(sm[1]));
  }
  // GET /api/session/:id/messages?offset=&limit= — paginated full conversation
  if (req.url.startsWith('/api/session/')) {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { url = null; }
    const m = url && url.pathname.match(/^\/api\/session\/([^/]+)\/messages$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const card = lastCards.find((c) => c.sessionId === id);
      if (!card || !card.filePath) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'session not found' }));
        return;
      }
      let messages;
      try { messages = await parseAllMessages(card.filePath); }
      catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: String(e && e.message) }));
        return;
      }
      const total = messages.length;
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
      let offset;
      if (url.searchParams.has('offset')) {
        offset = Number(url.searchParams.get('offset'));
        if (isNaN(offset) || offset < 0) offset = 0;
        if (offset > total) offset = Math.max(0, total - limit);
      } else {
        offset = Math.max(0, total - limit); // default: the most recent page
      }
      const slice = messages.slice(offset, offset + limit);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify({ total, offset, limit, hasMore: offset > 0, messages: slice }));
      return;
    }
  }
  await serveStatic(req, res);
};

const server = http.createServer(handler);

// keepalive comment frames — keep proxies from dropping idle SSE links
setInterval(() => {
  for (const res of clients) {
    try {
      res.write(':keepalive\n\n');
    } catch {
      clients.delete(res);
    }
  }
}, 20000);

// one initial scan so the first client gets data, then start the poll loop
tick().then(() => {
  setInterval(tick, POLL_MS);
  server.listen(PORT, HOST, () => {
    console.log('');
    console.log(`  🟢  Claude 会话看板已启动：  http://localhost:${PORT}`);
    if (HOST === '0.0.0.0') {
      for (const ip of listLanIps()) {
        console.log(`  📱  手机（同一 Wi-Fi）：    http://${ip}:${PORT}`);
      }
    }
    console.log(`      监听地址：${HOST}${AUTH_TOKEN ? '   🔒 已开启令牌鉴权' : '   ⚠ 未设 AUTH_TOKEN，无鉴权'}`);
    console.log(`      监听目录：${CONFIG.PROJECTS_DIR}`);
    console.log(`      远程 Claude：${REMOTE_ENABLED ? '✅ 已开启 (mode=' + (REMOTE_ALLOWED_TOOLS ? 'allowlist' : REMOTE_PERMISSION_MODE) + ')' : '— 未开启 (设 ENABLE_REMOTE_CLAUDE=1 + AUTH_TOKEN)'}`);
    if (REMOTE_ENABLED && HOST !== '127.0.0.1') {
      console.log('      ⚠ 远程 Claude 已对外暴露：明文 HTTP 下令牌/提示可被抓包，建议仅家用 Wi-Fi 或套 Tailscale/TLS。');
    }
    console.log(`      轮询间隔：${POLL_MS}ms   （Ctrl+C 退出）`);
    console.log('');
  });

  if (HTTPS_ENABLED) {
    const httpsServer = https.createServer(tlsOptions, handler); // 与 http 共用 handler/clients/lastCards
    httpsServer.listen(HTTPS_PORT, HOST, () => {
      const ips = listLanIps();
      console.log(`  🔒  HTTPS（手机语音用）：`);
      for (const ip of ips) console.log(`        https://${ip}:${HTTPS_PORT}`);
      console.log(`        首次访问会提示证书不安全 → 手机先开 http://${ips[0] || 'localhost'}:${PORT}/ca.crt`);
      console.log(`        下载 kanban-ca.crt，到「设置→安全/凭据→安装证书」装为 CA，之后 https 被信任、麦克风可用。`);
      console.log('');
    });
  }

  // 预热 whisper worker：服务启动后即加载模型，避免首个语音请求卡在 ~10s 冷启动
  // （期间手机的长连接可能被中间网络掐断 → "Failed to fetch"）。失败静默，首次请求时再懒重试。
  setTimeout(() => { try { ensureWhisper(); } catch (e) {} }, 2000);
});

process.on('SIGINT', () => {
  console.log('\n  已退出。');
  process.exit(0);
});
