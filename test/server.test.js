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
const { server, newState, addEntry, stateResponse, FIRST_PORT, PROJECTS_DIR, MAX_EVENTS } = require('../server.js');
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
  return { id, add, state: () => JSON.parse(stateResponse(id).body) };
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
  const before = log.state().session;
  log.add([tool('last', 'Bash', { command: 'echo last' })]);
  const after = log.state().session;
  assert.equal(after.events.length, before.events.length);
  assert.equal(after.eventCount, before.eventCount + 1);
  assert.equal(after.commandCount, MAX_EVENTS + 51);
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

test('the server survives bad addresses and refuses other hosts', async () => {
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const get = (p, host = `127.0.0.1:${FIRST_PORT}`, method = 'GET') => new Promise((done, fail) => {
    http.request({ host: '127.0.0.1', port: server.address().port, path: p, method, headers: { host } }, (res) => { res.resume(); done(res); }).on('error', fail).end();
  });
  try {
    assert.equal((await get('//')).statusCode, 400);
    assert.equal((await get('/api/ping')).statusCode, 200);
    assert.equal((await get('/api/state', 'evil.example')).statusCode, 403);
    assert.equal((await get('/api/shutdown', undefined, 'POST')).statusCode, 403);
    assert.equal((await get('/')).headers['x-frame-options'], 'DENY');
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
