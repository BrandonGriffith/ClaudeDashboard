// Run with: node --test
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

// The tests use an empty home folder of their own, never your real logs. It must be set before the server is loaded.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-dashboard-test-'));
process.env.HOME = process.env.USERPROFILE = home;
const { server, newState, addEntry, stateResponse, stateBody, FIRST_PORT, PROJECTS_DIR, MAX_EVENTS } = require('../server.js');
assert.ok(PROJECTS_DIR.startsWith(home));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const at = '2026-01-01T00:00:00.000Z';
const user = (content, extra) => ({ type: 'user', timestamp: at, message: { content }, ...extra });
const tool = (id, name, input = {}) => ({ type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', id, name, input }] } });
const parse = (...entries) => { const s = newState(); entries.forEach((e) => addEntry(s, e)); return s; };
const CAVEAT = user('<local-command-caveat>The command below was run directly.</local-command-caveat>', { isMeta: true });
const MODEL = user('<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>');

let nextId = 0;
function writeLog(entries) {
  const id = `00000000-0000-0000-0000-${String(++nextId).padStart(12, '0')}`;
  const dir = path.join(PROJECTS_DIR, 'project');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  const add = (more) => fs.appendFileSync(file, more.map((e) => JSON.stringify(e) + '\n').join(''));
  add(entries);
  const agent = (name, more, meta) => {
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.appendFileSync(path.join(sub, `agent-${name}.jsonl`), more.map((e) => JSON.stringify(e) + '\n').join(''));
    fs.writeFileSync(path.join(sub, `agent-${name}.meta.json`), JSON.stringify(meta || {}));
  };
  return { id, add, agent, state: (log, rev) => JSON.parse(stateBody(stateResponse(id), log, rev)) };
}

test('app commands are system lines, not your messages', () => {
  const s = parse(CAVEAT, MODEL, user('<local-command-stdout>Set model to opus</local-command-stdout>'), user('Hello'));
  assert.deepEqual(s.events.map((e) => [e.kind, e.text]), [['system', 'You ran /model opus'], ['system', 'Set model to opus'], ['user', 'Hello']]);
  assert.equal(s.turns, 1);
});

test('an app command does not mark a running tool as interrupted, a message does', () => {
  const s = parse(tool('t1', 'Bash', { command: 'sleep 30' }), CAVEAT, MODEL);
  assert.equal(s.tools.get('t1').done, false);
  addEntry(s, user('Stop'));
  assert.equal(s.tools.get('t1').done, true);
});

test('a skill you start counts as your message', () => {
  const s = parse(user('<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>now</command-args>'));
  assert.deepEqual([s.turns, s.events[0].kind, s.events[0].text], [1, 'user', '/review now']);
});

test('counts keep rising after the lists reach their limit', () => {
  const log = writeLog(Array.from({ length: MAX_EVENTS + 50 }, (_, i) => tool('t' + i, 'Bash', { command: 'echo ' + i })));
  const before = log.state();
  log.add([tool('last', 'Bash', { command: 'echo last' })]);
  const after = log.state();
  assert.equal(after.events.length, before.events.length);
  assert.equal(after.session.eventCount, before.session.eventCount + 1);
  assert.equal(after.session.commandCount, MAX_EVENTS + 51);
});

test('the picker shows the newest title of a renamed session', () => {
  const log = writeLog([{ type: 'custom-title', customTitle: 'Old name' }, user('Hi')]);
  const title = () => log.state().sessions.find((x) => x.id === log.id).title;
  assert.equal(title(), 'Old name');
  log.add([{ type: 'custom-title', customTitle: 'New "name"' }]);
  assert.equal(title(), 'New "name"');
  log.add([user('x'.repeat(300000))]); // a big entry must not bring the old name back
  assert.equal(title(), 'New "name"');
});

test('a page that has the events only gets the new and changed ones', () => {
  const log = writeLog([user('Hi'), tool('t1', 'Bash', { command: 'ls' })]);
  const first = log.state();
  assert.deepEqual([first.partial, first.events.length], [false, 2]);
  const { session: { log: name }, seen: rev } = first;
  log.add([user([{ type: 'tool_result', tool_use_id: 't1', content: 'done' }]), tool('t2', 'Read', { file_path: 'a' })]);
  const next = log.state(name, String(rev));
  assert.equal(next.partial, true);
  assert.deepEqual(next.events.map((e) => [e.id, e.done]), [['t1', true], ['t2', false]]);
  assert.deepEqual(log.state(name, String(next.seen)).events, []);
  // A page that followed another log (or an earlier run of the server) gets everything.
  for (const other of [['other-1', '1'], [name, 'x'], [null, null]]) assert.equal(log.state(...other).events.length, 3);
});

test('a sub-agent waiting for its own background work is running, a stopped one is not', () => {
  const now = new Date().toISOString(), later = new Date(Date.now() + 1000).toISOString();
  const done = { type: 'assistant', timestamp: now, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Waiting' }] } };
  const notice = (id, status, summary) => user(`<task-notification><task-id>${id}</task-id><status>${status}</status><summary>${summary}</summary></task-notification>`,
    { timestamp: later, origin: { kind: 'task-notification' } });
  const log = writeLog([user('Go'), notice('a', 'completed', 'Agent "A" is waiting on its own background work'), notice('b', 'killed', 'Agent "B" was stopped')]);
  const sessions = path.join(home, '.claude', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, '1.json'), JSON.stringify({ sessionId: log.id, pid: process.pid, status: 'busy', startedAt: Date.now() - 1000 }));
  log.agent('a', [done]);
  log.agent('b', [{ ...tool('x', 'Bash', { command: 'sleep 99' }), timestamp: now }]);
  log.agent('c', [done]);
  const status = () => Object.fromEntries(log.state().session.agents.map((a) => [a.id, a.status]));
  assert.deepEqual(status(), { a: 'running', b: 'stopped', c: 'finished' });
  log.add([notice('a', 'completed', 'Agent "A" finished')]);
  assert.equal(status().a, 'finished');
});

test('the chart covers every tool call, also those too old to be sent, and those of sub-agents', () => {
  const old = Array.from({ length: MAX_EVENTS + 50 }, (_, i) => tool(`o${i}`, 'Read'));
  const log = writeLog([...old, { ...tool('new', 'Bash'), timestamp: '2026-01-03T00:00:00.000Z' }]);
  log.agent('a', [{ ...tool('s', 'Bash'), timestamp: '2026-01-02T00:00:00.000Z' }]);
  const { from, to, slices } = log.state().session.timeline;
  assert.deepEqual([from, to], [Date.parse(at), Date.parse('2026-01-03T00:00:00.000Z')]);
  assert.deepEqual([slices[0], slices.at(-1)], [{ Read: MAX_EVENTS + 50 }, { Bash: 1 }]);
  assert.equal(slices.filter((x) => x.Bash).length, 2);
  assert.equal(writeLog([user('Hi')]).state().session.timeline, null);
});

test('thinking without its text is left out', () => {
  const think = (thinking) => ({ type: 'assistant', timestamp: at, message: { content: [{ type: 'thinking', thinking }] } });
  assert.deepEqual(parse(think(''), think('Hmm')).events.map((e) => e.text), ['Hmm']);
});

test('a quiet sub-agent is running during a long tool call, but not if the session was restarted since', () => {
  const log = writeLog([user('Go')]);
  const sessionFile = path.join(home, '.claude', 'sessions', '1.json');
  const started = (minutesAgo) => {
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, JSON.stringify({ sessionId: log.id, pid: process.pid, status: 'busy', startedAt: Date.now() - minutesAgo * 60000 }));
  };
  const quiet = (name, entry, minutes) => {
    log.agent(name, [entry]);
    const then = new Date(Date.now() - minutes * 60000);
    fs.utimesSync(path.join(PROJECTS_DIR, 'project', log.id, 'subagents', `agent-${name}.jsonl`), then, then);
  };
  quiet('call', tool('x', 'Bash'), 12); // a command that takes a while
  quiet('gone', user('Do it'), 12); // nothing open, and silent
  quiet('lost', tool('y', 'Bash'), 90); // far too long
  const status = () => Object.fromEntries(log.state().session.agents.map((a) => [a.id, a.status]));
  started(120);
  assert.deepEqual(status(), { call: 'running', gone: 'stopped', lost: 'stopped' });
  started(2);
  assert.equal(status().call, 'stopped');
});

test('a picture counts as a message, also without any text', () => {
  const image = { type: 'image', source: { type: 'base64', data: 'AAAA' } };
  const s = parse(user([image]), user([{ type: 'text', text: 'Like this' }, image, image]));
  assert.deepEqual(s.events.map((e) => [e.kind, e.text]), [['user', '[image]'], ['user', 'Like this\n[2 images]']]);
  assert.equal(s.turns, 2);
});

test('the header and the picker show the same title', () => {
  const log = writeLog([{ type: 'custom-title', customTitle: 'Old name' }, user('Hi')]);
  const sessionFile = path.join(home, '.claude', 'sessions', '1.json');
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, JSON.stringify({ sessionId: log.id, pid: process.pid, name: 'New name', status: 'idle' }));
  const { sessions, session } = log.state();
  assert.deepEqual([sessions.find((x) => x.id === log.id).title, session.title], ['New name', 'New name']);
});

test('what a sub-agent did is only sent again once it did more', () => {
  const log = writeLog([user('Go')]);
  log.agent('a', [user('Count files'), tool('x', 'Bash')]);
  log.agent('b', [user('Search'), tool('y', 'Grep')]);
  const first = log.state();
  assert.deepEqual(first.agentLogs.map((a) => [a.id, a.prompt, a.events.length]).sort(), [['a', 'Count files', 1], ['b', 'Search', 1]]);
  const page = [first.session.log, String(first.seen)];
  log.add([user('More')]);
  assert.deepEqual(log.state(...page).agentLogs, []);
  log.agent('b', [tool('z', 'Read')]);
  const next = log.state(...page);
  assert.deepEqual(next.agentLogs.map((a) => [a.id, a.events.length]), [['b', 2]]);
  assert.equal(next.session.agents.length, 2);
  assert.equal(log.state(null, null).agentLogs.length, 2);
});

test('files used by sub-agents are listed with those of the session', () => {
  const log = writeLog([tool('r', 'Read', { file_path: 'a.js' })]);
  log.agent('a', [tool('e', 'Edit', { file_path: 'a.js' }), tool('w', 'Write', { file_path: 'b.js' })]);
  assert.deepEqual(log.state().session.files.map((f) => [f.path, f.reads, f.writes, f.edits]).sort(), [['a.js', 1, 0, 1], ['b.js', 0, 1, 0]]);
});

test('the picker has the session on screen however old it is, and other sessions are no news within a minute', async () => {
  // The answer counts time in whole minutes, so this test must not run across the start of a new one.
  const left = 60000 - (Date.now() % 60000);
  if (left < 8000) await new Promise((done) => setTimeout(done, left + 100));
  const touch = (log, ms) => fs.utimesSync(path.join(PROJECTS_DIR, 'project', log.id + '.jsonl'), new Date(ms), new Date(ms));
  const old = writeLog([user('Hi')]), minute = Math.floor(Date.now() / 60000) * 60000;
  touch(old, minute - 9e8);
  const others = Array.from({ length: 41 }, () => writeLog([user('Hi')]));
  const ids = old.state().sessions.map((s) => s.id);
  assert.deepEqual([ids.length, ids.at(-1)], [41, old.id]);
  touch(others[0], minute + 58000); // the newest, so it is in the list (a little later in this same minute)
  const before = stateResponse(old.id), tag = before.tag;
  touch(others[0], minute + 59000);
  assert.equal(stateResponse(old.id), before); // not even built again
  touch(others[0], minute + 61000);
  assert.notEqual(stateResponse(old.id).tag, tag);
});

test('the context chart covers the whole session, also a long one', () => {
  const reply = (i) => ({ type: 'assistant', timestamp: at, message: { id: 'm' + i, usage: { input_tokens: i }, content: [{ type: 'text', text: 'x' }] } });
  const { history } = writeLog(Array.from({ length: 300 }, (_, i) => reply(i + 1))).state().session;
  assert.ok(history.length <= 120);
  assert.deepEqual([history[0].n, history[0].context, history.at(-1).n, history.at(-1).context], [1, 1, 300, 300]);
});

test('a reply logged without token counts does not drop the context to zero', () => {
  const reply = (i, input) => ({ type: 'assistant', timestamp: at, message: { id: 'm' + i, usage: { input_tokens: input, output_tokens: 1 }, content: [{ type: 'text', text: 'x' }] } });
  const log = writeLog([reply(1, 500), reply(2, 0), reply(3, 700), reply(4, 0)]);
  const { contextTokens, history } = log.state().session;
  assert.equal(contextTokens, 700);
  assert.deepEqual(history.map((p) => [p.n, p.context]), [[1, 500], [3, 700]]);
});

test('the server survives bad addresses and refuses other hosts', async () => {
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const get = (p, host = `127.0.0.1:${FIRST_PORT}`, method = 'GET', headers = {}) => new Promise((done, fail) => {
    http.request({ host: '127.0.0.1', port: server.address().port, path: p, method, headers: { host, ...headers } }, (res) => { res.resume(); done(res); }).on('error', fail).end();
  });
  try {
    assert.equal((await get('//')).statusCode, 400);
    assert.equal((await get('/api/ping')).statusCode, 200);
    assert.equal((await get('/api/state', 'evil.example')).statusCode, 403);
    assert.equal((await get('/api/shutdown', undefined, 'POST')).statusCode, 403);
    assert.equal((await get('/')).headers['x-frame-options'], 'DENY');
    const from = (site, dest) => get('/', undefined, 'GET', { 'sec-fetch-site': site, 'sec-fetch-dest': dest }).then((res) => res.statusCode);
    assert.equal(await from('cross-site', 'image'), 403); // a hidden request by another website
    assert.equal(await from('same-site', 'empty'), 403); // one by another project on this PC
    assert.equal(await from('cross-site', 'document'), 200); // a link to the dashboard
    assert.equal(await from('none', 'document'), 200); // typed in, or opened by Claude
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
