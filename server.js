'use strict';
// HTTP server: static hosting for public/ + SSE stream at /api/events.
// Polls lib/sessions every POLL_MS, diffs against the previous snapshot, and
// pushes only what changed to every connected browser. Zero npm dependencies.

const http = require('http');
const fsp = require('fs/promises');
const path = require('path');
const { scanSessions, parseAllMessages, diff, CONFIG, COLUMN_ORDER, STATUS_META } = require('./lib/sessions');
const { exec, spawn } = require('child_process');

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

// Bring an already-open terminal for this session to the foreground.
// Claude Code sets the terminal window title to the session's ai-title, so we
// match windows whose title contains it. cb(true) if one was focused.
// Robust window foreground: bypass the Windows foreground lock via
// AttachThreadInput, restore minimized windows (SW_RESTORE), then raise.
const FOCUS_CS = `using System;using System.Runtime.InteropServices;public class KW{[DllImport("user32.dll")]public static extern bool SetForegroundWindow(System.IntPtr h);[DllImport("user32.dll")]public static extern bool ShowWindow(System.IntPtr h,int n);[DllImport("user32.dll")]public static extern System.IntPtr GetForegroundWindow();[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(System.IntPtr h,out uint pid);[DllImport("kernel32.dll")]public static extern uint GetCurrentThreadId();[DllImport("user32.dll")]public static extern bool AttachThreadInput(uint a,uint b,bool f);[DllImport("user32.dll")]public static extern bool BringWindowToTop(System.IntPtr h);}`;
const FOCUS_FN = `[KW]::ShowWindow($h,9)|Out-Null;$pr=0;$fgT=[KW]::GetWindowThreadProcessId([KW]::GetForegroundWindow(),[ref]$pr);$myT=[KW]::GetCurrentThreadId();if($fgT -ne $myT){[KW]::AttachThreadInput($myT,$fgT,$true)|Out-Null};[KW]::SetForegroundWindow($h)|Out-Null;[KW]::BringWindowToTop($h)|Out-Null;if($fgT -ne $myT){[KW]::AttachThreadInput($myT,$fgT,$false)|Out-Null}`;

// Read another process's working directory via its PEB (x64 offsets).
const PROCCWD_CS = `using System;using System.Runtime.InteropServices;public class ProcCwd{[StructLayout(LayoutKind.Sequential)]public struct PBI{public IntPtr R1;public IntPtr Peb;public IntPtr R2;public IntPtr R3;public IntPtr Pid;public IntPtr R4;}[DllImport("ntdll.dll")]public static extern uint NtQueryInformationProcess(IntPtr h,int c,ref PBI pbi,int sz,ref int ret);[DllImport("kernel32.dll")]public static extern IntPtr OpenProcess(uint a,bool b,uint p);[DllImport("kernel32.dll")]public static extern bool ReadProcessMemory(IntPtr h,IntPtr a,byte[] b,int sz,ref int r);[DllImport("kernel32.dll")]public static extern bool CloseHandle(IntPtr h);public static string Get(uint pid){IntPtr h=OpenProcess(0x1010,false,pid);if(h==IntPtr.Zero)return "";try{PBI pbi=new PBI();int ret=0;if(NtQueryInformationProcess(h,0,ref pbi,Marshal.SizeOf(pbi),ref ret)!=0)return "";byte[] b=new byte[8];int r=0;if(!ReadProcessMemory(h,new IntPtr(pbi.Peb.ToInt64()+0x20),b,8,ref r))return "";IntPtr pp=new IntPtr(BitConverter.ToInt64(b,0));byte[] u=new byte[16];if(!ReadProcessMemory(h,new IntPtr(pp.ToInt64()+0x38),u,16,ref r))return "";ushort len=BitConverter.ToUInt16(u,0);IntPtr sbuf=new IntPtr(BitConverter.ToInt64(u,8));if(len==0||sbuf==IntPtr.Zero)return "";byte[] s=new byte[len];if(!ReadProcessMemory(h,sbuf,s,len,ref r))return "";return System.Text.Encoding.Unicode.GetString(s);}finally{CloseHandle(h);}}}`;

// Is THIS session's CLI running? True if some claude process's working
// directory equals the session's project dir (read each claude PID's cwd).
function isSessionRunning(cwd, cb) {
  if (!cwd) return cb(false);
  const cwdB64 = Buffer.from(cwd, 'utf16le').toString('base64');
  const script =
    `Add-Type -TypeDefinition '${PROCCWD_CS}';` +
    `$b=[char]92;$t=[System.Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${cwdB64}')).TrimEnd($b);` +
    `$f=$false;` +
    `Get-Process claude -ErrorAction SilentlyContinue | ForEach-Object { $c=[ProcCwd]::Get([uint32]$_.Id); if($c){ if($c.TrimEnd($b) -ieq $t){ $f=$true } } };` +
    `if($f){Write-Output 'RUNNING'}else{Write-Output 'NOTRUNNING'}`;
  const enc = Buffer.from(script, 'utf16le').toString('base64');
  exec('powershell -NoProfile -EncodedCommand ' + enc, { timeout: 10000 },
    function (err, stdout) {
      if (err) return cb(false);
      cb(String(stdout).trim() === 'RUNNING');
    });
}

function tryFocusByTitle(title, cb) {
  if (!title) return cb(false);
  const titleB64 = Buffer.from(title, 'utf16le').toString('base64');
  const script =
    `$t=[System.Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${titleB64}')); if(-not $t){exit 1};` +
    `Add-Type -TypeDefinition '${FOCUS_CS}';` +
    `$p=Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle.ToLower().Contains($t.ToLower()) } | Select-Object -First 1;` +
    `if(-not $p){Write-Output 'NOTFOUND';exit};` +
    `$h=$p.MainWindowHandle;${FOCUS_FN};Write-Output 'FOCUSED'`;
  const enc = Buffer.from(script, 'utf16le').toString('base64');
  exec('powershell -NoProfile -EncodedCommand ' + enc, { timeout: 8000 },
    function (err, stdout) {
      if (err) return cb(false);
      cb(String(stdout).indexOf('FOCUSED') !== -1);
    });
}

// Foreground the terminal when claude is running. We CANNOT auto-switch to a
// background tab: WindowsTerminal hides inactive tabs, and injected Ctrl+Tab
// (SendKeys / keybd_event) does NOT switch tabs while Claude's TUI is active,
// even with the window confirmed foreground (physical Ctrl+Tab works — the
// Claude TUI appears to swallow injected keys via conpty). So we just raise
// the window and let the user Ctrl+Tab manually. cb('focused'|'raised'|false).
function tryFocusTabCycle(title, cb) {
  if (!title) return cb(false);
  const titleB64 = Buffer.from(title, 'utf16le').toString('base64');
  const script =
    `$t=[System.Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${titleB64}')); if(-not $t){Write-Output 'NORUN';exit};` +
    `Add-Type -TypeDefinition '${FOCUS_CS}';` +
    `if(-not (Get-Process claude -ErrorAction SilentlyContinue)){Write-Output 'NORUN';exit};` +
    `$p=Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.ProcessName -match 'WindowsTerminal|cmd|powershell|pwsh|wezterm|alacritty|mintty' } | Select-Object -First 1;` +
    `if(-not $p){Write-Output 'NORUN';exit};` +
    `$h=$p.MainWindowHandle;${FOCUS_FN};Start-Sleep -Milliseconds 200;` +
    `$cur=(Get-Process -Id $p.Id).MainWindowTitle;` +
    `if($cur -and $cur.ToLower().Contains($t.ToLower())){Write-Output 'FOCUSED'}else{Write-Output 'RAISED'}`;
  const enc = Buffer.from(script, 'utf16le').toString('base64');
  exec('powershell -NoProfile -EncodedCommand ' + enc, { timeout: 12000 },
    function (err, stdout) {
      if (err) return cb(false);
      var s = String(stdout);
      if (s.indexOf('FOCUSED') !== -1) return cb('focused');
      if (s.indexOf('RAISED') !== -1) return cb('raised');
      cb(false);
    });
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
  // GET /api/open-terminal?sessionId= — open a NEW terminal window in the
  // session's project cwd running `claude --resume <id>`. Localhost-only.
  // (Cannot focus an already-running terminal window from the browser; this
  // always opens a fresh terminal that resumes the session id.)
  if (req.url.startsWith('/api/open-terminal')) {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { url = null; }
    const id = url && url.searchParams.get('sessionId');
    if (!id || !/^[a-f0-9-]{8,}$/i.test(id)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'invalid sessionId' }));
      return;
    }
    const card = lastCards.find((c) => c.sessionId === id);
    if (!card || !card.projectPath) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'session not found' }));
      return;
    }
    const cwd = String(card.projectPath).replace(/"/g, '');
    const title = String(card.title || '');
    function openNewTerminal() {
      // respond immediately, then launch the terminal fully detached (the
      // resumed claude process never exits, so we must not await it)
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ opened: true, cwd }));
      const safeCwd = String(cwd).replace(/"/g, '');
      // cwd travels as a quoted string inside a single cmd argument — more
      // robust for non-ASCII paths (e.g. E:\碳预算) than separate argv tokens
      spawn('cmd', ['/c', `start "" /D "${safeCwd}" cmd /K claude --resume ${id}`],
        { detached: true, stdio: 'ignore', windowsHide: false }).unref();
    }
    // 1) active tab / own window title matches → focus it directly
    tryFocusByTitle(title, function (focused) {
      if (focused) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ focused: true }));
        return;
      }
      // 2) is THIS session's own CLI running? (claude process whose cwd matches)
      isSessionRunning(card.projectPath, function (running) {
        if (!running) {
          // not running → open a new terminal and resume it
          openNewTerminal();
          return;
        }
        // 3) running but in a background tab we can't auto-switch to →
        //    raise the terminal window; user Ctrl+Tab to it
        tryFocusTabCycle(title, function (result) {
          if (result === 'focused' || result === 'raised') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ focusedWindow: true }));
          } else {
            openNewTerminal();
          }
        });
      });
    });
    return;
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
