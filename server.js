'use strict';
// HTTP server: static hosting for public/ + SSE stream at /api/events.
// Polls lib/sessions every POLL_MS, diffs against the previous snapshot, and
// pushes only what changed to every connected browser. Zero npm dependencies.

const http = require('http');
const fsp = require('fs/promises');
const path = require('path');
const { scanSessions, parseAllMessages, diff, CONFIG, COLUMN_ORDER, STATUS_META } = require('./lib/sessions');

const PORT = process.env.PORT ? Number(process.env.PORT) : CONFIG.PORT;
const POLL_MS = CONFIG.POLL_MS;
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
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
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

const server = http.createServer(async (req, res) => {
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
});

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
  server.listen(PORT, '127.0.0.1', () => {
    console.log('');
    console.log(`  🟢  Claude 会话看板已启动：  http://localhost:${PORT}`);
    console.log(`      监听目录：${CONFIG.PROJECTS_DIR}`);
    console.log(`      轮询间隔：${POLL_MS}ms   （Ctrl+C 退出）`);
    console.log('');
  });
});

process.on('SIGINT', () => {
  console.log('\n  已退出。');
  process.exit(0);
});
