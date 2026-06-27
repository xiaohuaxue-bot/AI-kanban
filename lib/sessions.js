'use strict';
// Core logic: scan Claude Code session JSONL files, parse their tails, and
// derive a board status for each session. No external dependencies.
//
// Data source: ~/.claude/projects/<project-dir>/<sessionId>.jsonl
// Each line is one JSON record (user / assistant / system / attachment / ...).

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');

// ---------------------------------------------------------------------------
// Config (tunable)
// ---------------------------------------------------------------------------
const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const TAIL_BYTES = 65536;          // read only the last 64KB of each file
const PARSE_TAIL_LINES = 60;       // keep this many recent valid records per file
const LIVE_WINDOW = 300;           // sec with no activity => ended
const WAIT_CONFIRM_THRESHOLD = 20; // sec a tool_use stays unanswered => maybe waiting
const RECENT_MSG_COUNT = 14;       // messages shown in the detail drawer

// Column order, left → right (by attention needed).
const COLUMN_ORDER = ['running', 'waiting', 'error', 'idle', 'ended'];

const STATUS_META = {
  running: { label: '运行中', icon: '🟢', tone: 'running' },
  waiting: { label: '等待确认', icon: '🟡', tone: 'waiting' },
  error:   { label: '出错', icon: '🔴', tone: 'error' },
  idle:    { label: '等待输入', icon: '🔵', tone: 'idle' },
  ended:   { label: '已结束', icon: '⚪', tone: 'ended' },
};

// ---------------------------------------------------------------------------
// mtime cache: filePath -> { mtimeMs, records }
// Reuse parsed records when the file hasn't changed; only recompute status
// (which depends on time elapsed).
// ---------------------------------------------------------------------------
const cache = new Map();

// ---------------------------------------------------------------------------
// File discovery — one level of project dirs, each containing <sessionId>.jsonl
// ---------------------------------------------------------------------------
async function listSessionFiles() {
  const out = [];
  let projDirs;
  try {
    projDirs = await fsp.readdir(PROJECTS_DIR, { withFileTypes: true });
  } catch {
    return out; // projects dir missing / unreadable
  }
  for (const d of projDirs) {
    if (!d.isDirectory()) continue;
    const projPath = path.join(PROJECTS_DIR, d.name);
    let files;
    try {
      files = await fsp.readdir(projPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (f.isFile() && f.name.endsWith('.jsonl')) {
        out.push(path.join(projPath, f.name));
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tail reading + line parsing
// ---------------------------------------------------------------------------
async function readTail(filePath) {
  const fd = await fsp.open(filePath, 'r');
  try {
    const st = await fd.stat();
    const size = st.size;
    const len = Math.min(TAIL_BYTES, size);
    const buf = Buffer.alloc(len);
    if (len > 0) await fd.read(buf, 0, len, size - len);
    return { text: buf.toString('utf8'), truncated: size > TAIL_BYTES };
  } finally {
    await fd.close();
  }
}

// Parse the tail into recent valid records (chronological order).
async function parseRecords(filePath) {
  const { text, truncated } = await readTail(filePath);
  let lines = text.split(/\r?\n/);
  if (truncated && lines.length > 1) lines = lines.slice(1); // first line may be partial
  const records = [];
  for (let i = lines.length - 1; i >= 0 && records.length < PARSE_TAIL_LINES; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      records.unshift(JSON.parse(line));
    } catch {
      /* skip malformed line */
    }
  }
  return records;
}

// ---------------------------------------------------------------------------
// Small helpers over the records array
// ---------------------------------------------------------------------------
function lastAssistant(records) {
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i].type === 'assistant') return records[i];
  }
  return null;
}
function lastRecord(records) {
  return records.length ? records[records.length - 1] : null;
}
function lastAssistantIndex(records) {
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i].type === 'assistant') return i;
  }
  return -1;
}
function truncate(s, n, keepNewlines) {
  if (!s) return '';
  s = String(s);
  if (keepNewlines) {
    // preserve line structure (needed so markdown in the detail drawer can be
    // parsed by line) — only collapse runs of spaces/tabs and trim line edges
    s = s.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n');
  } else {
    s = s.replace(/\s+/g, ' ');
  }
  s = s.trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}
function formatAge(sec) {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return m ? `${h}h${m}m` : `${h}h`;
}

// Read metadata straight from record fields (NOT by decoding the dir name).
function extractMeta(records) {
  const meta = {};
  for (const r of records) {
    if (!meta.cwd && r.cwd) meta.cwd = r.cwd;
    if (!meta.sessionId && r.sessionId) meta.sessionId = r.sessionId;
    if (!meta.version && r.version) meta.version = r.version;
    if (!meta.gitBranch && r.gitBranch) meta.gitBranch = r.gitBranch;
    if (r.type === 'permission-mode' && r.permissionMode) meta.permissionMode = r.permissionMode;
    if (!meta.permissionMode && r.type === 'user' && r.permissionMode) meta.permissionMode = r.permissionMode;
    if (r.type === 'ai-title' && r.aiTitle) meta.title = r.aiTitle;
    if (!meta.model && r.type === 'assistant' && r.message && r.message.model) meta.model = r.message.model;
  }
  return meta;
}

function projectNameFrom(cwd) {
  if (!cwd) return 'unknown';
  const norm = String(cwd).replace(/[\\/]+$/, '');
  const base = norm.split(/[\\/]/).pop();
  return base || cwd;
}

function extractToolResultText(item) {
  const c = item && item.content;
  if (c == null) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((x) => (typeof x === 'string' ? x : (x && x.text) || '')).join('\n');
  }
  if (typeof c === 'object') return c.text || '';
  return '';
}

// Human-readable preview of a tool_use's input, by tool name.
function previewToolInput(name, input) {
  if (!input || typeof input !== 'object') return '';
  if (name === 'Bash' && input.command) return truncate(input.command, 160);
  if (input.file_path) return truncate(input.file_path, 160);
  if (name === 'Grep' && input.pattern) return '/' + truncate(input.pattern, 80) + '/';
  if (name === 'Glob' && input.pattern) return truncate(input.pattern, 80);
  if ((name === 'Task' || name === 'Agent') && input.description) return truncate(input.description, 120);
  if (name === 'TodoWrite' && Array.isArray(input.todos)) {
    const done = input.todos.filter((t) => t && t.status === 'completed').length;
    return `${done}/${input.todos.length} todos`;
  }
  try {
    const s = JSON.stringify(input);
    return truncate(s, 120);
  } catch {
    return '';
  }
}

function findLastUserPrompt(records) {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.type !== 'user' || !r.message) continue;
    const c = r.message.content;
    if (typeof c === 'string') return { text: c, ts: r.timestamp };
  }
  return null;
}

function findLastToolUse(records) {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.type !== 'assistant' || !r.message || !Array.isArray(r.message.content)) continue;
    for (let j = r.message.content.length - 1; j >= 0; j--) {
      const c = r.message.content[j];
      if (c.type === 'tool_use') {
        return { name: c.name, inputPreview: previewToolInput(c.name, c.input), ts: r.timestamp };
      }
    }
  }
  return null;
}

function findLastAssistantText(records) {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.type !== 'assistant' || !r.message || !Array.isArray(r.message.content)) continue;
    for (let j = r.message.content.length - 1; j >= 0; j--) {
      const c = r.message.content[j];
      if (c.type === 'text' && c.text) return truncate(c.text, 240);
    }
  }
  return null;
}

function lastUsage(records) {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.type === 'assistant' && r.message && r.message.usage) {
      const u = r.message.usage;
      return {
        input: u.input_tokens || 0,
        output: u.output_tokens || 0,
        cacheRead: u.cache_read_input_tokens || 0,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Status machine
// ---------------------------------------------------------------------------

// Session-level error: an api_error record appearing AFTER the last assistant
// (i.e. not yet recovered by a successful turn). api_error is retryable, so an
// error followed by a healthy assistant does NOT count.
function detectSessionError(records) {
  const lastAsst = lastAssistantIndex(records);
  for (let i = records.length - 1; i > lastAsst; i--) {
    const r = records[i];
    if (r.type === 'system' && r.subtype === 'api_error') {
      const code =
        (r.cause && r.cause.code) ||
        (r.error && r.error.cause && r.error.cause.code) ||
        'api_error';
      const retry = `${r.retryAttempt != null ? r.retryAttempt : '?'} / ${r.maxRetries != null ? r.maxRetries : '?'}`;
      return { type: 'api_error', code, retry, message: `API 错误：${code}（重试 ${retry}）` };
    }
  }
  return null;
}

// Minor warnings that do NOT change the main column, but are surfaced on the card.
function detectWarnings(records) {
  const warnings = [];
  // most recent tool_result.is_error (common, usually self-heals)
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.type !== 'user' || !r.message || !Array.isArray(r.message.content)) continue;
    let hit = null;
    for (const c of r.message.content) {
      if (c && c.type === 'tool_result' && c.is_error) {
        hit = extractToolResultText(c);
        break;
      }
    }
    if (hit != null) {
      warnings.push({ kind: 'tool_error', message: truncate(hit.replace(/<tool_use_error>|<\/tool_use_error>/g, ''), 140) });
      break;
    }
  }
  const las = lastAssistant(records);
  if (las && las.message && las.message.stop_reason === 'max_tokens') {
    warnings.push({ kind: 'max_tokens', message: '输出达到长度上限' });
  }
  return warnings;
}

function deriveStatus(records, ageSec, permissionMode) {
  if (ageSec > LIVE_WINDOW) {
    return { status: 'ended', reason: `已 ${formatAge(ageSec)} 无活动` };
  }
  const err = detectSessionError(records);
  if (err) return { status: 'error', reason: err.message, error: err };

  const las = lastAssistant(records);
  if (las && las.message) {
    const sr = las.message.stop_reason;
    if (sr === 'end_turn') return { status: 'idle', reason: '回合结束 · 等待你输入' };
    if (sr === 'tool_use') {
      // Tool requested but no result yet for a while, and not auto-approved →
      // likely waiting on a permission prompt. (Heuristic — see README.)
      if (permissionMode && permissionMode !== 'bypassPermissions' && ageSec > WAIT_CONFIRM_THRESHOLD) {
        return { status: 'waiting', reason: `工具调用后 ${formatAge(ageSec)} 无响应 · 疑似等待权限确认` };
      }
      return { status: 'running', reason: '正在执行工具' };
    }
    if (sr === 'max_tokens') return { status: 'running', reason: '输出达上限 · 可能继续生成' };
    return { status: 'running', reason: '处理中' };
  }

  const last = lastRecord(records);
  if (last && last.type === 'user') return { status: 'running', reason: 'Claude 正在思考' };
  return { status: 'idle', reason: '空闲' };
}

// ---------------------------------------------------------------------------
// Recent message stream for the detail drawer
// ---------------------------------------------------------------------------
function messagesFromRecords(records, lim) {
  lim = lim || {};
  const tL = lim.text || 1000, toL = lim.tool || 600, thL = lim.think || 400;
  const items = [];
  for (const r of records) {
    if (r.type === 'user' && r.message) {
      const c = r.message.content;
      if (typeof c === 'string') {
        items.push({ role: 'user', kind: 'prompt', text: truncate(c, tL, true), ts: r.timestamp });
      } else if (Array.isArray(c)) {
        for (const it of c) {
          if (it && it.type === 'tool_result') {
            items.push({
              role: 'tool',
              kind: it.is_error ? 'error' : 'result',
              text: truncate(extractToolResultText(it), toL, true),
              ts: r.timestamp,
            });
          }
        }
      }
    } else if (r.type === 'assistant' && r.message && Array.isArray(r.message.content)) {
      for (const it of r.message.content) {
        if (!it) continue;
        if (it.type === 'text' && it.text) {
          items.push({ role: 'assistant', kind: 'text', text: truncate(it.text, tL, true), ts: r.timestamp });
        } else if (it.type === 'tool_use') {
          items.push({
            role: 'assistant',
            kind: 'tool_use',
            name: it.name,
            input: previewToolInput(it.name, it.input),
            ts: r.timestamp,
          });
        } else if (it.type === 'thinking' && it.thinking) {
          items.push({ role: 'assistant', kind: 'thinking', text: truncate(it.thinking, thL, true), ts: r.timestamp });
        }
      }
    } else if (r.type === 'system' && r.subtype === 'api_error') {
      const code = (r.cause && r.cause.code) || 'api_error';
      items.push({ role: 'system', kind: 'error', text: `API 错误：${code}`, ts: r.timestamp });
    }
  }
  return items;
}
function buildRecent(records) {
  return messagesFromRecords(records).slice(-RECENT_MSG_COUNT);
}

// Full message stream of a session, cached by mtime. Powers the detail
// drawer's paginated "load all conversation" view.
const allCache = new Map();
async function parseAllMessages(filePath) {
  const st = await fsp.stat(filePath);
  const cached = allCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs) return cached.messages;
  let text;
  try {
    text = await fsp.readFile(filePath, 'utf8');
  } catch {
    return [];
  }
  const records = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try { records.push(JSON.parse(t)); } catch { /* skip malformed line */ }
  }
  const messages = messagesFromRecords(records, { text: 4000, tool: 2000, think: 2000 });
  allCache.set(filePath, { mtimeMs: st.mtimeMs, messages });
  if (allCache.size > 60) allCache.delete(allCache.keys().next().value);
  return messages;
}

// ---------------------------------------------------------------------------
// Card assembly
// ---------------------------------------------------------------------------
function buildCard(filePath, records, st, now) {
  const meta = extractMeta(records);
  const ageSec = Math.max(0, Math.floor((now - st.mtimeMs) / 1000));
  const derived = deriveStatus(records, ageSec, meta.permissionMode);
  const warnings = detectWarnings(records);
  const lastUserPrompt = findLastUserPrompt(records);
  const lastTool = findLastToolUse(records);
  const lastAssistantText = findLastAssistantText(records);
  const tokens = lastUsage(records);
  const projectName = projectNameFrom(meta.cwd);
  const title = meta.title || (lastUserPrompt ? truncate(lastUserPrompt.text, 50) : projectName);

  return {
    filePath,
    sessionId: meta.sessionId || path.basename(filePath, '.jsonl'),
    projectPath: meta.cwd || '',
    projectName,
    title,
    status: derived.status,
    statusReason: derived.reason,
    error: derived.error || null,
    warnings,
    lastTool,
    lastUserPrompt: lastUserPrompt ? { text: truncate(lastUserPrompt.text, 300), ts: lastUserPrompt.ts } : null,
    lastAssistantText,
    tokens,
    model: meta.model || '',
    version: meta.version || '',
    gitBranch: meta.gitBranch || '',
    permissionMode: meta.permissionMode || '',
    mtimeMs: st.mtimeMs,
    mtimeIso: new Date(st.mtimeMs).toISOString(),
    sizeKb: Math.round(st.size / 1024),
  };
}

// ---------------------------------------------------------------------------
// Main scan
// ---------------------------------------------------------------------------
async function scanSessions() {
  const now = Date.now();
  const files = await listSessionFiles();
  const cards = [];
  for (const filePath of files) {
    try {
      const st = await fsp.stat(filePath);
      const key = filePath;
      const cached = cache.get(key);
      let records;
      if (cached && cached.mtimeMs === st.mtimeMs) {
        records = cached.records; // file unchanged → reuse, only status reflows
      } else {
        records = await parseRecords(filePath);
        cache.set(key, { mtimeMs: st.mtimeMs, records });
      }
      cards.push(buildCard(filePath, records, st, now));
    } catch {
      /* unreadable / vanished file — skip */
    }
  }
  cards.sort((a, b) => b.mtimeMs - a.mtimeMs); // most recently active first
  return cards;
}

// Compact signature for change detection. ageSec is excluded (it is recomputed
// on the client from mtimeMs every second).
function cardSignature(c) {
  return [
    c.status,
    c.statusReason,
    c.mtimeMs,
    c.title,
    c.permissionMode,
    c.lastTool ? c.lastTool.name + '|' + (c.lastTool.ts || '') : '',
    c.error ? c.error.code + '|' + c.error.retry : '',
    c.warnings.length ? JSON.stringify(c.warnings) : '',
    c.lastAssistantText || '',
  ].join('');
}

// Diff two snapshots. Returns { changed: Card[], removed: sessionId[] }.
function diff(prevCards, nextCards) {
  const prevMap = new Map((prevCards || []).map((c) => [c.sessionId, c]));
  const nextMap = new Map(nextCards.map((c) => [c.sessionId, c]));
  const changed = [];
  for (const c of nextCards) {
    const p = prevMap.get(c.sessionId);
    if (!p || cardSignature(p) !== cardSignature(c)) changed.push(c);
  }
  const removed = [];
  for (const id of prevMap.keys()) {
    if (!nextMap.has(id)) removed.push(id);
  }
  return { changed, removed };
}

module.exports = {
  CONFIG: { PROJECTS_DIR, TAIL_BYTES, LIVE_WINDOW, WAIT_CONFIRM_THRESHOLD, POLL_MS: 2000, PORT: 4321 },
  COLUMN_ORDER,
  STATUS_META,
  scanSessions,
  parseAllMessages,
  diff,
  cardSignature,
  // exported for testing
  _internals: { deriveStatus, detectSessionError, projectNameFrom, formatAge },
};
