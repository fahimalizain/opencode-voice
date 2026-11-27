import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const BASE = process.env.BASE || 'http://127.0.0.1:8080';

const sandbox = { window: {}, console, setTimeout, clearTimeout, setInterval, clearInterval, fetch, EventSource: class { addEventListener() {} close() {} } };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
for (const file of ['public/voice-core.js', 'public/tools-observe.js', 'public/tools-control.js', 'public/tools-action.js', 'public/notifier.js']) {
  vm.runInContext(readFileSync(file, 'utf8'), sandbox, { filename: file });
}

const { VoiceCore, VoiceToolsObserve, VoiceToolsControl, VoiceToolsAction, VoiceNotifier } = sandbox.window;

async function call(method, path, body) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 160)}`);
  return parsed;
}

const refs = new VoiceCore.Refs();
let focus = null;
const sessionsBody = await call('GET', '/api/session?limit=30&order=desc&parentID=null&archived=false');
const sessions = (sessionsBody?.data || []).map((row) => ({
  id: row.id,
  title: row.title || row.id,
  directory: row.location?.directory || '',
  updated: row.time?.updated || 0,
  busy: Boolean(row.time?.busy && (!row.time?.idle || row.time.busy > row.time.idle)),
  outcome: typeof row.outcome === 'string' ? row.outcome : '',
}));
focus = sessions[0]?.id || null;
assert.ok(focus, 'no sessions on the server');

const transcripts = { log: 'yes go ahead', base: 0 };
const env = {
  get: (path) => call('GET', path),
  post: (path, body) => call('POST', path, body),
  patch: (path, body) => call('PATCH', path, body),
  del: (path, body) => call('DELETE', path, body),
  sessions: () => sessions,
  currentId: () => focus,
  focusId: () => focus,
  setFocus: (id) => { focus = id; },
  refs,
  resolver: VoiceCore.createResolver({ sessions: () => sessions, focusId: () => focus, refs }),
  engine: 'live',
  transcriptSince: (mark) => transcripts.log.slice(Math.max(0, mark - transcripts.base)),
  transcriptMark: () => transcripts.base + transcripts.log.length,
  endCall: () => {},
  setAnnouncements: () => {},
  notifier: VoiceNotifier.create({ get: (path) => call('GET', path) }),
  lastSearch: { get: () => null, set: () => {} },
  earcon: () => {},
  signal: undefined,
  now: () => Date.now(),
};

async function run(module, name, args) {
  const result = await module.run(name, args, env);
  assert.ok(result && typeof result === 'object', `${name} returned nothing`);
  assert.equal(typeof result.say, 'string', `${name} has no say`);
  assert.ok(result.say.length > 0 && result.say.length <= 350, `${name} say length ${result.say.length}`);
  assert.ok(!/ses_[A-Za-z0-9]/.test(result.say), `${name} leaked a session id`);
  assert.ok(!/https?:\/\//.test(result.say), `${name} leaked a url`);
  const clean = VoiceCore.scrubToolOutput(result);
  const encoded = JSON.stringify(clean);
  assert.ok(!/"[a-z_]*_id"/.test(encoded), `${name} leaked an id key`);
  assert.ok(!/\b(?:ses|msg|per|frm|evt)_[0-9A-Za-z]{4,}/.test(encoded), `${name} leaked an id value`);
  console.log(`${name.padEnd(20)} ${result.ok ? 'ok ' : 'no '} ${result.say}`);
  return result;
}

await run(VoiceToolsObserve, 'find_sessions', { limit: 5 });
await run(VoiceToolsObserve, 'status', {});
await run(VoiceToolsObserve, 'status', { session: 'this' });
await run(VoiceToolsObserve, 'read_reply', {});
await run(VoiceToolsObserve, 'read_transcript', {});
await run(VoiceToolsObserve, 'summarize_changes', {});
await run(VoiceToolsObserve, 'list_options', { kind: 'agents' });
await run(VoiceToolsObserve, 'list_options', { kind: 'models' });

const search = await run(VoiceToolsAction, 'web_search', { query: 'openai realtime api', results: 2 });
assert.ok(Array.isArray(search.sources) && search.sources.length > 0, 'web_search returned no sources');

await run(VoiceToolsAction, 'answer_permission', { decision: 'approve_once' });
await run(VoiceToolsAction, 'answer_form', {});

const unknown = await VoiceToolsObserve.run('not_a_tool', {}, env);
assert.equal(unknown, null, 'unknown tool should return null');

console.log('\nlive tool smoke ok');
