// Claude Dashboard: a local dashboard for Claude Code sessions.
// Reads the session logs under ~/.claude (read-only). No dependencies.
//
//   node server.js          start it (on a free port), or report the one already running
//   node server.js --find   print the address of the running dashboard
//   node --test             run the tests
'use strict';

const http = require('http');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

const APP = 'claude-dashboard';
const HOST = '127.0.0.1';
// An uncommon port, so projects don't usually collide with it. If it is taken, the next free one is used.
const FIRST_PORT = Number(process.env.DASHBOARD_PORT) || 17474;
// 47474 is only the fallback: WSL (mirrored networking) reserves that whole block, seen 2026-12-14,
// and trying each port there before moving on made starting slow.
const PORTS = [FIRST_PORT, 47474].flatMap((first) => Array.from({ length: 20 }, (_, i) => first + i));
let port = FIRST_PORT;
// A page can't start a stopped program, so "shut down" first goes to standby: it reads nothing and
// only waits for the Restart button. After this long it exits for good.
const STANDBY_MS = Number(process.env.DASHBOARD_STANDBY_MS) || 60 * 1000;
let standby = null;
let standbyUntil = 0;
const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const SESSIONS_DIR = path.join(CLAUDE_DIR, 'sessions');
const INDEX = path.join(__dirname, 'public', 'index.html');

const MAX_EVENTS = 600; // newest events sent for the main session
const MAX_AGENT_EVENTS = 150;

const clip = (s, n) => {
  s = typeof s === 'string' ? s : JSON.stringify(s) ?? '';
  return s.length > n ? s.slice(0, n) + ` … (+${s.length - n} chars)` : s;
};
const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};
const listDir = (dir) => {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
};
const statSafe = (file) => {
  try { return fs.statSync(file); } catch { return null; }
};

// ---------- incremental log parsing ----------

const logs = new Map(); // file -> parser state
const RUN = Date.now().toString(36);
let logNumber = 0;
let revision = 0; // rises with every change to an event in any log, so one number says how much a page has seen

function newState() {
  return {
    id: `${RUN}-${++logNumber}`, rev: ++revision, // which reading of the log this is, and the revision of its last change
    notices: new Map(), // task id -> the last notice about it
    offset: 0, rest: Buffer.alloc(0),
    events: [], tools: new Map(), messages: new Map(), files: new Map(),
    meta: {}, plan: null, firstTs: null, lastTs: null, lastStop: null, lastKind: null,
    contextTokens: 0, compactions: 0, toolCounts: {}, errors: 0, turns: 0, eventCount: 0,
  };
}

function readLog(file) {
  const st = statSafe(file);
  if (!st) return null;
  let s = logs.get(file);
  if (!s || st.size < s.offset) { s = newState(); logs.set(file, s); }
  if (st.size > s.offset) {
    const buf = Buffer.alloc(st.size - s.offset);
    const fd = fs.openSync(file, 'r');
    let read = 0;
    try { read = fs.readSync(fd, buf, 0, buf.length, s.offset); } finally { fs.closeSync(fd); }
    s.offset += read;
    let data = Buffer.concat([s.rest, buf.subarray(0, read)]);
    let nl;
    while ((nl = data.indexOf(10)) !== -1) {
      const line = data.subarray(0, nl).toString('utf8');
      data = data.subarray(nl + 1);
      if (!line.trim()) continue;
      try { addEntry(s, JSON.parse(line)); } catch { /* skip a bad line */ }
    }
    s.rest = Buffer.from(data);
  }
  s.mtime = st.mtimeMs;
  s.used = Date.now();
  return s;
}

// A parsed log can hold tens of megabytes. Logs nobody has looked at for 10 minutes (another session picked
// once, sub-agents of a session no longer shown) are let go; they are read again if they are wanted later.
const FORGET_MS = 10 * 60 * 1000;
let lastSweep = 0;
function forgetOldLogs(now) {
  if (now - lastSweep < 60 * 1000) return;
  lastSweep = now;
  for (const [file, s] of logs) if (now - s.used > FORGET_MS) logs.delete(file);
}

function addEvent(s, ev) {
  s.events.push(ev);
  ev.n = ++s.eventCount; // every event ever, as older ones are dropped from the list
  ev.rev = s.rev = ++revision;
  if (s.events.length > MAX_EVENTS * 2) s.events.splice(0, s.events.length - MAX_EVENTS);
}

function addEntry(s, o) {
  const ts = o.timestamp ? Date.parse(o.timestamp) : null;
  if (ts) { s.firstTs ??= ts; s.lastTs = ts; }
  if (o.cwd) s.meta.cwd = o.cwd;
  if (o.version) s.meta.version = o.version;
  if (o.gitBranch) s.meta.gitBranch = o.gitBranch;
  if (o.permissionMode) s.meta.permissionMode = o.permissionMode;

  switch (o.type) {
    case 'custom-title': s.meta.title = o.customTitle; break;
    case 'agent-name': s.meta.title ??= o.agentName; break;
    // A message sent while Claude was working is logged this way, not as a 'user' entry.
    case 'attachment':
      if (o.attachment?.type === 'queued_command') addPrompt(s, o.attachment.prompt, o.attachment.origin, ts);
      break;
    case 'system':
      if (o.subtype === 'compact_boundary') {
        s.compactions++;
        addEvent(s, { kind: 'system', ts, text: 'Conversation was compacted (summarized to free up context)' });
      } else if (o.subtype === 'local_command') addLocalCommand(s, o.content, ts);
      break;
    case 'user': addUser(s, o, ts); break;
    case 'assistant': addAssistant(s, o, ts); break;
  }
}

const VOICE_PREFIX = /^Spoken on a voice call, by a caller who may not know of the latest messages above:\s*/;

// Only what a person sent counts as yours; sub-agent reports and task notices are shown as system lines.
function addPrompt(s, content, origin, ts) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content || [];
  const raw = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  for (const [, note] of raw.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const id = tagged(note, 'task-id'), status = tagged(note, 'status');
    if (id && status) s.notices.set(id, { ts, status, waiting: /is waiting on its own/.test(tagged(note, 'summary') || '') });
  }
  let text = raw.replace(/<system-reminder[^>]*>[\s\S]*?<\/system-reminder[^>]*>/g, '').trim();
  if (/^<command-(name|message)>/.test(text)) text = commandLine(text) || text; // a skill you started: "/name what you typed"
  const images = blocks.filter((b) => b.type === 'image').length;
  if (images) text = `${text}\n[${images > 1 ? `${images} images` : 'image'}]`.trim();
  if (!text) return;
  const from = origin?.kind || 'human';
  if (from === 'peer') {
    addEvent(s, { kind: 'system', ts, text: clip(`A sub-agent reported back: ${origin.handbackReportText || ''}`, 600) });
  } else if (from !== 'human' || text.startsWith('<task-notification>') || text.startsWith('[Request interrupted')) {
    const summary = text.match(/<summary>([\s\S]*?)<\/summary>/)?.[1];
    addEvent(s, { kind: 'system', ts, text: clip(summary || text, 600) });
  } else {
    const voice = VOICE_PREFIX.test(text);
    addEvent(s, { kind: 'user', ts, voice, text: clip(text.replace(VOICE_PREFIX, ''), 4000) });
    s.turns++;
  }
  s.lastKind = 'user';
  s.lastStop = null;
}

// Commands handled by the app itself, such as /model, are logged like messages but never reach Claude, so they are
// shown as system lines and not counted as yours. A marker entry comes before each one; a command without it
// (a skill) is a real request. Returns true if the text was such a command, its marker or its output.
const tagged = (text, tag) => text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1].trim();
const commandLine = (text) => [tagged(text, 'command-name'), tagged(text, 'command-args')].filter(Boolean).join(' ');
function addLocalCommand(s, text, ts) {
  if (typeof text !== 'string') return false;
  if (text.startsWith('<local-command-caveat>')) { s.localCommand = true; return true; }
  let line;
  if (text.startsWith('<command-name>') && s.localCommand) {
    s.localCommand = false;
    line = `You ran ${commandLine(text)}`;
  } else if (/^<local-command-std(out|err)>/.test(text)) {
    line = tagged(text, 'local-command-stdout') || tagged(text, 'local-command-stderr');
  } else return false;
  if (line) addEvent(s, { kind: 'system', ts, text: clip(line, 600) });
  return true;
}

function addUser(s, o, ts) {
  const content = o.message?.content;
  if (addLocalCommand(s, content, ts)) return;
  if (Array.isArray(content)) {
    for (const b of content) {
      if (b.type !== 'tool_result') continue;
      const call = s.tools.get(b.tool_use_id);
      if (!call) continue;
      const out = Array.isArray(b.content)
        ? b.content.map((c) => c.type === 'text' ? c.text : `[${c.type}]`).join('\n')
        : b.content;
      call.done = true;
      call.endTs = ts;
      call.result = clip(out ?? '', 2000);
      call.isError = !!b.is_error;
      call.rev = s.rev = ++revision;
      if (b.is_error) s.errors++;
      s.lastKind = 'tool_result';
    }
    if (content.some((b) => b.type === 'tool_result')) return;
  }
  if (o.isMeta || o.isCompactSummary) return;
  // A new message of yours means any tool call still open was interrupted.
  if ((o.origin?.kind || 'human') === 'human') {
    for (const call of s.tools.values()) {
      if (!call.done) Object.assign(call, { done: true, rev: s.rev = ++revision, endTs: call.ts, result: '(interrupted: no result)' });
    }
  }
  addPrompt(s, content, o.origin, ts);
}

const contextOf = (u) => (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);

function addAssistant(s, o, ts) {
  const m = o.message || {};
  if (m.model && m.model !== '<synthetic>') s.meta.model = m.model;
  if (o.effort) s.meta.effort = o.effort;
  if (m.usage && m.model !== '<synthetic>') {
    s.messages.set(m.id || o.uuid, m.usage); // one message spans several log lines
    // A few replies are logged with every count at 0. The context did not empty, so those are left out.
    s.contextTokens = contextOf(m.usage) || s.contextTokens;
  }
  s.lastStop = m.stop_reason ?? null;
  // The app ticks off the step in progress when a reply ends normally, without logging it. Do the same.
  // An interrupted reply has no 'end_turn', so its step stays open.
  if (m.stop_reason === 'end_turn') {
    for (const step of s.plan || []) if (step.status === 'in_progress') step.status = 'completed';
  }
  for (const b of m.content || []) {
    if (b.type === 'text' && b.text.trim()) {
      addEvent(s, { kind: 'text', ts, text: clip(b.text, 6000) });
      s.lastKind = 'text';
    } else if (b.type === 'thinking') {
      // Often logged without its text. A row that only says "Thinking" tells you nothing, so it is left out.
      if (b.thinking?.trim()) addEvent(s, { kind: 'thinking', ts, ms: o.thinkingDurationMs || null, text: clip(b.thinking, 2000) });
      s.lastKind = 'thinking';
    } else if (b.type === 'tool_use' || b.type === 'server_tool_use') {
      addTool(s, b, ts);
      s.lastKind = 'tool_use';
    }
  }
}

function addTool(s, b, ts) {
  const input = b.input || {};
  const call = {
    kind: 'tool', ts, id: b.id, name: b.name, summary: summarize(b.name, input),
    note: input.description ? clip(input.description, 200) : '',
    input: clip(JSON.stringify(input, null, 2), 2500), done: false,
  };
  s.tools.set(b.id, call);
  s.toolCounts[b.name] = (s.toolCounts[b.name] || 0) + 1;
  addEvent(s, call);

  // Some sub-agents return their final report through this tool instead of plain text.
  if (b.name === 'SubagentHandback') {
    s.handback = clip(Object.values(input).find((v) => typeof v === 'string') ?? input, 6000);
  }

  const file = input.file_path || input.notebook_path;
  if (file && ['Read', 'Write', 'Edit', 'NotebookEdit'].includes(b.name)) {
    const f = s.files.get(file) || { path: file, reads: 0, writes: 0, edits: 0 };
    f[b.name === 'Read' ? 'reads' : b.name === 'Write' ? 'writes' : 'edits']++;
    f.ts = ts;
    s.files.set(file, f);
  }
  updatePlan(s, b.name, input);
}

function updatePlan(s, name, input) {
  if (name === 'TodoWrite' && Array.isArray(input.todos)) {
    s.plan = input.todos.map((t) => ({ content: t.content, status: t.status }));
  } else if (name.endsWith('__update_plan')) {
    if (Array.isArray(input.items)) s.plan = input.items.map((t) => ({ content: t.content, status: t.status }));
    if (!s.plan) return;
    if (input.advance) {
      const cur = s.plan.findIndex((t) => t.status === 'in_progress');
      if (cur >= 0) s.plan[cur].status = 'completed';
      const next = s.plan.find((t) => t.status === 'pending');
      if (next) next.status = 'in_progress';
    }
    for (const n of input.done || []) if (s.plan[n - 1]) s.plan[n - 1].status = 'completed';
    if (input.start && s.plan[input.start - 1]) s.plan[input.start - 1].status = 'in_progress';
  }
}

function summarize(name, i) {
  const v = i.command ?? i.file_path ?? i.notebook_path ?? i.pattern ?? i.url ?? i.query ??
    i.description ?? i.skill ?? i.prompt ?? i.title ?? i.action ?? i.name;
  if (v !== undefined) return clip(v, 200);
  const keys = Object.keys(i);
  return keys.length ? clip(JSON.stringify(i), 200) : '';
}

function totals(s) {
  const t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0, apiCalls: s.messages.size };
  for (const u of s.messages.values()) {
    t.input += u.input_tokens || 0;
    t.output += u.output_tokens || 0;
    t.cacheRead += u.cache_read_input_tokens || 0;
    t.cacheWrite += u.cache_creation_input_tokens || 0;
    t.thinking += u.output_tokens_details?.thinking_tokens || 0;
  }
  return t;
}

// Tool calls per slice of time, for the chart: every call of the session and its sub-agents, not just the newest
// events the page is sent. Each slice is { tool name: number of calls }.
const SLICES = 32;
function callsOverTime(states) {
  const calls = states.flatMap((s) => [...s.tools.values()]).filter((c) => c.ts);
  if (!calls.length) return null;
  let from = Infinity, to = 0;
  for (const c of calls) { from = Math.min(from, c.ts); to = Math.max(to, c.ts); }
  to = Math.max(to, from + 1000);
  const slices = Array.from({ length: SLICES }, () => ({}));
  for (const c of calls) {
    const slice = slices[Math.min(SLICES - 1, Math.floor((c.ts - from) / (to - from) * SLICES))];
    slice[c.name] = (slice[c.name] || 0) + 1;
  }
  return { from, to, slices };
}

const pendingCalls = (s) => [...s.tools.values()].filter((c) => !c.done);

// ---------- sessions ----------

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Sessions that have a running process, keyed by session id.
function liveSessions() {
  const live = new Map();
  for (const d of listDir(SESSIONS_DIR)) {
    if (!/^\d+\.json$/.test(d.name)) continue; // never open the .key files
    const j = readJson(path.join(SESSIONS_DIR, d.name));
    if (j?.sessionId && pidAlive(j.pid)) {
      live.set(j.sessionId, {
        pid: j.pid, name: j.name, status: j.status, cwd: j.cwd,
        startedAt: j.startedAt, entrypoint: j.entrypoint,
      });
    }
  }
  return live;
}

function allTranscripts() {
  const out = [];
  for (const p of listDir(PROJECTS_DIR)) {
    if (!p.isDirectory()) continue;
    const dir = path.join(PROJECTS_DIR, p.name);
    for (const f of listDir(dir)) {
      if (!/^[0-9a-f-]{36}\.jsonl$/i.test(f.name)) continue;
      const file = path.join(dir, f.name);
      const st = statSafe(file);
      if (st) out.push({ id: f.name.slice(0, -6), file, project: p.name, mtime: st.mtimeMs });
    }
  }
  // A moved session can leave two logs: keep the newest.
  out.sort((a, b) => b.mtime - a.mtime);
  return out.filter((t, i) => out.findIndex((x) => x.id === t.id) === i);
}

// id -> { title, mtime }, for the picker. A log is only looked at again once it changes.
const titles = new Map();
function titleOf(t) {
  const known = titles.get(t.id);
  if (known?.mtime === t.mtime) return known.title || t.id.slice(0, 8);
  const custom = readJson(path.join(path.dirname(t.file), t.id, 'custom-title.json'));
  let title = custom?.customTitle || custom?.title;
  if (!title) {
    try {
      const fd = fs.openSync(t.file, 'r');
      try {
        const read = (from, length) => {
          const buf = Buffer.alloc(length);
          return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, length, from));
        };
        // The title is logged again as the session goes on, so the end of the log has the current one.
        const size = fs.fstatSync(fd).size, custom = /"customTitle":("(?:[^"\\]|\\.)*")/g;
        const tail = read(Math.max(0, size - 100000), 100000);
        let m = [...tail.matchAll(custom)].at(-1);
        if (!m && known?.title) title = known.title; // pushed out of reach by a big entry: keep the one we had
        else if (!m) {
          const head = read(0, 200000);
          m = [...head.matchAll(custom)].at(-1) || head.match(/"lastPrompt":("(?:[^"\\]|\\.)*")/);
        }
        if (m) title = clip(JSON.parse(m[1]), 60);
      } finally { fs.closeSync(fd); }
    } catch { /* no title */ }
  }
  titles.set(t.id, { title, mtime: t.mtime });
  return title || t.id.slice(0, 8);
}

// The newest 40, and the one on screen if it is older.
function sessionList(transcripts, live, shown) {
  return transcripts.filter((t, i) => i < 40 || t === shown).map((t) => ({
    id: t.id,
    title: live.get(t.id)?.name || titleOf(t),
    project: t.project,
    // To the minute, as shown: otherwise every line another session writes would count as news for this page.
    mtime: Math.floor(t.mtime / 60000) * 60000,
    live: live.has(t.id),
    status: live.get(t.id)?.status || null,
  }));
}

// ---------- sub-agents ----------

function findAgentLogs(dir, out = []) {
  for (const d of listDir(dir)) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) findAgentLogs(p, out);
    else if (/^agent-.*\.jsonl$/.test(d.name)) out.push(p);
  }
  return out;
}

// A sub-agent logs nothing while one long tool call runs, so with a call open it may be quiet for longer.
const QUIET_MS = 10 * 60 * 1000, QUIET_IN_CALL_MS = 60 * 60 * 1000;
function agentsFor(t, main, info, files) {
  const alive = !!info;
  const dir = path.join(path.dirname(t.file), t.id, 'subagents');
  return files.map((file) => {
    const s = readLog(file);
    if (!s) return null;
    const meta = readJson(file.replace(/\.jsonl$/, '.meta.json')) || {};
    const parent = meta.toolUseId ? main.tools.get(meta.toolUseId) : null;
    const pending = pendingCalls(s);
    const ended = !pending.length && (s.lastStop === 'end_turn' || !!s.handback);
    // What the session was told about it. A sub-agent that waits for its own background work ends its reply like a
    // finished one does, but it carries on later; one that was stopped just goes quiet.
    const note = main.notices.get(path.basename(file, '.jsonl').slice(6));
    const last = note && note.ts >= (s.lastTs || 0) ? note.status : null;
    let status;
    if (last === 'killed' || last === 'stopped') status = 'stopped';
    else if (last === 'failed') status = 'failed';
    else if (note?.waiting && !meta.finished && alive && note.ts >= (info.startedAt || 0)) status = 'running';
    else if (meta.finished || ended) status = 'finished';
    else if (parent?.done && parent.isError) status = 'failed';
    // (One from before the session was last started can't still be running.)
    else if (alive && s.mtime >= (info.startedAt || 0) && Date.now() - s.mtime < (pending.length ? QUIET_IN_CALL_MS : QUIET_MS)) status = 'running';
    else status = 'stopped';
    const first = s.events.find((e) => e.kind === 'user');
    const texts = s.events.filter((e) => e.kind === 'text');
    const workflow = path.relative(dir, path.dirname(file));
    return {
      id: path.basename(file, '.jsonl').slice(6),
      type: meta.agentType || 'agent',
      description: meta.description || '',
      model: s.meta.model || meta.model || '',
      group: workflow || null,
      depth: meta.spawnDepth || 1,
      status,
      doing: status === 'running' ? activity(s) : null,
      startTs: s.firstTs,
      endTs: status === 'running' ? null : s.lastTs,
      tokens: totals(s),
      contextTokens: s.contextTokens,
      toolCounts: s.toolCounts,
      errors: s.errors,
      rev: s.rev,
      // The long part. It is only sent when it changed (see stateBody).
      log: {
        prompt: first?.text || '',
        report: s.handback || texts.at(-1)?.text || '',
        events: s.events.filter((e) => e !== first).slice(-MAX_AGENT_EVENTS),
      },
    };
  }).filter(Boolean).sort((a, b) => (b.startTs || 0) - (a.startTs || 0));
}

// A short "what is it doing right now".
function activity(s) {
  const pending = pendingCalls(s);
  if (pending.length) {
    return { state: 'tool', calls: pending.map((c) => ({ name: c.name, summary: c.summary, note: c.note, ts: c.ts })) };
  }
  if (s.lastStop === 'end_turn' || s.lastStop === 'stop_sequence') return { state: 'waiting', since: s.lastTs };
  return { state: 'thinking', since: s.lastTs };
}

// The page asks every 2 seconds, but the logs usually haven't changed. Building the whole answer (often half a
// megabyte) just to find it is the same costs the processor for nothing, so it is kept and reused until a log
// file, a running session or the minute changes (a sub-agent only counts as running for so long after its last line).
// Of the events, the page is only sent the ones it doesn't have yet (see stateBody).
const replies = new Map(); // session asked for -> { key, base, events, agentLogs, log, tag }
function stateResponse(id) {
  const live = liveSessions();
  const transcripts = allTranscripts();
  const t = id ? transcripts.find((x) => x.id === id) : transcripts[0];
  const agentFiles = t ? findAgentLogs(path.join(path.dirname(t.file), t.id, 'subagents')) : [];
  const key = JSON.stringify([
    // Other sessions only to the minute, as the picker shows them: one that is busy must not cost a rebuild every poll.
    Math.floor(Date.now() / 60000), [...live], transcripts.slice(0, 40).map((x) => [x.id, x === t ? x.mtime : Math.floor(x.mtime / 60000)]),
    t && statSafe(t.file)?.size,
    agentFiles.map((f) => [f, statSafe(f)?.size, statSafe(f.replace(/\.jsonl$/, '.meta.json'))?.mtimeMs]),
  ]);
  // The logs on screen count as looked at even when the saved answer is reused.
  const now = Date.now();
  for (const f of [t?.file, ...agentFiles]) { const s = logs.get(f); if (s) s.used = now; }
  forgetOldLogs(now);
  const cached = replies.get(id);
  if (cached?.key === key) return cached;
  const state = sessionState(t, live, transcripts, agentFiles);
  const agentLogs = (state.session?.agents || []).map((a) => {
    const { log } = a;
    delete a.log;
    return { id: a.id, rev: a.rev, ...log };
  });
  const base = JSON.stringify(state);
  // (Any change to an event changes the `rev` of its session or sub-agent, so the tag covers the events too.)
  const answer = {
    key, base, log: state.session?.log, events: t ? readEvents(t.file) : [], agentLogs, seen: revision,
    tag: crypto.createHash('sha1').update(base).digest('hex'),
  };
  if (replies.size > 8) replies.clear();
  replies.set(id, answer);
  return answer;
}

const readEvents = (file) => logs.get(file).events.slice(-MAX_EVENTS);

// The answer as text. A page that already has this session up to revision `rev` (the `seen` of its last answer) gets
// only the newer or changed events and sub-agent logs, marked "partial"; any other page gets them all.
function stateBody({ base, events, agentLogs, log, seen }, pageLog, rev) {
  const partial = !!log && pageLog === log && /^\d+$/.test(rev);
  const unseen = (list) => JSON.stringify(partial ? list.filter((x) => x.rev > +rev) : list);
  return `{"partial":${partial},"seen":${seen},"firstEvent":${events[0]?.n ?? 0},"events":${unseen(events)},"agentLogs":${unseen(agentLogs)},${base.slice(1)}`;
}

// Files used by the session and its sub-agents together, newest first.
function filesOf(states) {
  const all = new Map();
  for (const f of states.flatMap((s) => [...s.files.values()])) {
    const sum = all.get(f.path) || { path: f.path, reads: 0, writes: 0, edits: 0, ts: 0 };
    for (const k of ['reads', 'writes', 'edits']) sum[k] += f[k];
    sum.ts = Math.max(sum.ts, f.ts || 0);
    all.set(f.path, sum);
  }
  return [...all.values()].sort((a, b) => b.ts - a.ts);
}

// A session that was asked for is never swapped for a different one.
// Up to `max` items spread evenly over the list, with the first and last, each with its number (from 1).
function sample(list, max) {
  const step = Math.max(1, (list.length - 1) / (max - 1));
  const picks = new Set(Array.from({ length: Math.min(max, list.length) }, (_, i) => Math.round(i * step)));
  return [...picks].map((i) => [list[i], i + 1]);
}

function sessionState(t, live, transcripts, agentFiles) {
  const sessions = sessionList(transcripts, live, t);
  if (!t) return { sessions, session: null };

  const s = readLog(t.file);
  const info = live.get(t.id);
  const agents = agentsFor(t, s, info, agentFiles);
  const everyone = [s, ...agentFiles.map((f) => logs.get(f)).filter(Boolean)];
  let now = activity(s);
  if (!info) now = { state: 'closed', since: s.lastTs };
  else if (info.status === 'idle') now = { state: 'waiting', since: s.lastTs };

  // The same title in the picker as in the page's header, also just after a rename.
  const title = info?.name || s.meta.title || titleOf(t), listed = sessions.find((x) => x.id === t.id);
  if (listed) listed.title = title;

  return {
    sessions,
    session: {
      id: t.id,
      log: s.id,
      rev: s.rev,
      ...s.meta,
      title,
      live: !!info,
      status: info?.status || 'not running',
      pid: info?.pid || null,
      entrypoint: info?.entrypoint || null,
      startTs: s.firstTs,
      lastTs: s.lastTs,
      now,
      tokens: totals(s),
      contextTokens: s.contextTokens,
      compactions: s.compactions,
      // At most 120 points spread over the whole session (always with the first and the latest reply), for the
      // context and output charts. `n` is the reply's number.
      history: sample([...s.messages.values()].map((u, i) => ({ n: i + 1, context: contextOf(u), output: u.output_tokens || 0 }))
        .filter((p) => p.context), 120).map(([p]) => p),
      turns: s.turns,
      errors: s.errors,
      toolCounts: s.toolCounts,
      timeline: callsOverTime(everyone),
      plan: s.plan,
      files: filesOf(everyone),
      commandCount: (s.toolCounts.Bash || 0) + (s.toolCounts.PowerShell || 0),
      eventCount: s.eventCount,
      agents,
    },
  };
}

// ---------- server ----------

const server = http.createServer((req, res) => {
  // Only answer requests addressed to this PC, so other websites can't read the logs.
  const host = (req.headers.host || '').toLowerCase();
  if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(host)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  // Nor may they make a hidden request, which can't read anything but could wake the dashboard from standby.
  // Opening it from a link is fine.
  const from = req.headers['sec-fetch-site'];
  if (from && from !== 'same-origin' && from !== 'none' && req.headers['sec-fetch-dest'] !== 'document') {
    res.writeHead(403).end('Forbidden');
    return;
  }
  let url;
  // An address that can't be read (such as "//") must not stop the whole server: any website could send one.
  try { url = new URL(req.url, `http://${HOST}`); } catch { res.writeHead(400).end('Bad request'); return; }
  const send = (code, type, body, extra) => {
    res.writeHead(code, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      // No other website may show the dashboard inside its own page (where it could trick a click on
      // Shut down), and following a link from it tells the other site nothing.
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer',
      ...extra,
    });
    res.end(body);
  };
  try {
    if (url.pathname === '/') {
      // Loading the page (Restart, or "open the dashboard") wakes it.
      clearTimeout(standby);
      standby = null;
      return send(200, 'text/html; charset=utf-8', fs.readFileSync(INDEX));
    }
    if (url.pathname === '/api/shutdown') {
      // Only the page's own button: other websites can't send this header here.
      if (req.method !== 'POST' || req.headers['x-dashboard'] !== 'shutdown') return send(403, 'text/plain', 'Forbidden');
      clearTimeout(standby);
      standbyUntil = Date.now() + STANDBY_MS;
      standby = setTimeout(() => {
        console.log('Claude Dashboard closed after standby.');
        server.close();
        server.closeAllConnections();
      }, STANDBY_MS);
      logs.clear();
      replies.clear();
      console.log('Claude Dashboard shut down from the page.');
      return send(200, 'application/json', JSON.stringify({ standbyMs: STANDBY_MS }));
    }
    if (url.pathname === '/api/ping') return send(200, 'application/json', JSON.stringify({ app: APP }));
    if (url.pathname === '/api/state') {
      if (standby) return send(503, 'text/plain', 'Shut down', { 'X-Standby-Ms': String(Math.max(0, standbyUntil - Date.now())) });
      const q = url.searchParams, answer = stateResponse(q.get('session') || '');
      if (q.get('have') === answer.tag) return send(204, 'application/json', '');
      return send(200, 'application/json', stateBody(answer, q.get('log'), q.get('rev')), { 'X-State': answer.tag });
    }
    send(404, 'text/plain', 'Not found');
  } catch (e) {
    console.error(e);
    send(500, 'text/plain', 'Error reading session logs');
  }
});

// ---------- picking a port ----------

// Is anything listening there? Checked on both loopback addresses before taking a port, because
// Windows would otherwise let us share a port with a project and steal its "localhost" visitors.
const answers = (p, host) => new Promise((done) => {
  const sock = net.connect({ port: p, host });
  const end = (yes) => { sock.destroy(); done(yes); };
  sock.setTimeout(500, () => end(false));
  sock.once('connect', () => end(true));
  sock.once('error', () => end(false));
});

const isDashboard = (p) => new Promise((done) => {
  const req = http.get({ host: HOST, port: p, path: '/api/ping', timeout: 800 }, (res) => {
    let body = '';
    res.on('data', (d) => { body += d; if (body.length > 200) req.destroy(); });
    res.on('end', () => { try { done(JSON.parse(body).app === APP); } catch { done(false); } });
  });
  req.on('timeout', () => req.destroy());
  req.on('error', () => done(false));
  req.on('close', () => done(false));
});

async function findRunning() {
  const found = await Promise.all(PORTS.map(isDashboard));
  return PORTS[found.indexOf(true)];
}

const listen = (p) => new Promise((done, fail) => {
  server.once('error', fail);
  server.listen(p, HOST, () => { server.removeListener('error', fail); done(); });
});

const address = (p) => `http://127.0.0.1:${p}`;

async function main() {
  const running = await findRunning();
  if (process.argv.includes('--find')) {
    if (running) console.log(address(running));
    process.exitCode = running ? 0 : 1;
    return;
  }
  if (running) return console.log(`Claude Dashboard is already running: ${address(running)}`);
  for (const p of PORTS) {
    if (await answers(p, '127.0.0.1') || await answers(p, '::1')) continue;
    port = p;
    try {
      await listen(p);
      return console.log(`Claude Dashboard: ${address(p)}`);
    } catch (e) {
      if (e.code !== 'EADDRINUSE' && e.code !== 'EACCES') throw e;
    }
  }
  console.error(`No free port among ${PORTS.length} tried, starting at ${PORTS[0]}.`);
  process.exitCode = 1;
}

if (require.main === module) main();
else module.exports = { server, newState, addEntry, addEvent, stateResponse, stateBody, FIRST_PORT, PROJECTS_DIR, MAX_EVENTS }; // for the tests
