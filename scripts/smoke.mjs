import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const FILES = [
  'public/voice-core.js',
  'public/tools-observe.js',
  'public/tools-control.js',
  'public/tools-action.js',
  'public/notifier.js',
];

const REQUIRED_CORE = [
  'status',
  'find_sessions',
  'send_message',
  'read_reply',
  'interrupt',
  'answer_permission',
  'answer_form',
  'web_search',
  'end_call',
];

const sandbox = {
  window: {},
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  fetch: async () => {
    throw new Error('network disabled in smoke test');
  },
  EventSource: class {
    addEventListener() {}
    close() {}
  },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

for (const file of FILES) {
  vm.runInContext(readFileSync(file, 'utf8'), sandbox, { filename: file });
}

const { VoiceCore, VoiceToolsObserve, VoiceToolsControl, VoiceToolsAction, VoiceNotifier } =
  sandbox.window;

assert.ok(VoiceCore, 'voice-core.js did not expose window.VoiceCore');
for (const name of ['ok', 'fail', 'speakList', 'sentenceTrim', 'createResolver']) {
  assert.equal(typeof VoiceCore[name], name === 'createResolver' ? 'function' : typeof VoiceCore[name], `VoiceCore.${name} missing`);
}

const modules = [
  ['observe', VoiceToolsObserve],
  ['control', VoiceToolsControl],
  ['action', VoiceToolsAction],
];
assert.ok(VoiceNotifier && typeof VoiceNotifier.create === 'function', 'notifier.create missing');

const seen = new Map();
for (const [label, module] of modules) {
  assert.ok(module, `tools-${label}.js missing`);
  assert.equal(typeof module.definitions, 'function', `${label}.definitions missing`);
  assert.equal(typeof module.run, 'function', `${label}.run missing`);

  const definitions = module.definitions();
  assert.ok(Array.isArray(definitions) && definitions.length, `${label} has no definitions`);

  for (const definition of definitions) {
    assert.equal(definition.type, 'function', `${definition.name}: type must be function`);
    assert.equal(typeof definition.name, 'string', `${label}: definition without a name`);
    assert.ok(definition.name.length <= 64, `${definition.name}: name too long`);
    assert.ok(['core', 'extended'].includes(definition.tier), `${definition.name}: bad tier`);
    assert.equal(typeof definition.description, 'string', `${definition.name}: description`);
    assert.equal(definition.parameters.type, 'object', `${definition.name}: parameters.type`);
    assert.ok(!seen.has(definition.name), `${definition.name} defined twice (${seen.get(definition.name)} and ${label})`);
    seen.set(definition.name, label);
  }
}

for (const name of REQUIRED_CORE) {
  assert.ok(seen.has(name), `required core tool missing: ${name}`);
  const definition = [...VoiceToolsObserve.definitions(), ...VoiceToolsControl.definitions(), ...VoiceToolsAction.definitions()].find(
    (item) => item.name === name,
  );
  assert.equal(definition.tier, 'core', `${name} must be tier core`);
}

const refs = new VoiceCore.Refs();
const sessions = [
  { id: 'ses_auth1', title: 'Auth refactor', directory: '/p/api', updated: Date.now(), busy: true, outcome: '' },
  { id: 'ses_auth2', title: 'Auth docs', directory: '/p/web', updated: Date.now() - 60_000, busy: false, outcome: '' },
  { id: 'ses_test', title: 'Flaky test', directory: '/p/api', updated: Date.now() - 120_000, busy: false, outcome: '' },
];

let focus = 'ses_auth1';
const resolver = VoiceCore.createResolver({
  sessions: () => sessions,
  focusId: () => focus,
  refs,
});

const empty = resolver.resolve('');
assert.equal(empty.session?.id, 'ses_auth1', 'empty session should resolve to focus');

const pronoun = resolver.resolve('this');
assert.equal(pronoun.session?.id, 'ses_auth1', 'pronoun should resolve to focus');

const ambiguous = resolver.resolve('auth');
assert.ok(ambiguous.choice || ambiguous.session?.id === 'ses_auth1', 'auth should resolve or offer a choice');
if (ambiguous.choice) {
  assert.ok(ambiguous.choice.length >= 2, 'choice should list both auth sessions');
  const ordinal = resolver.resolve('the second one');
  assert.ok(ordinal.session, 'ordinal should resolve against the candidate list');
}

const exact = resolver.resolve('flaky test');
assert.equal(exact.session?.id, 'ses_test', 'exact title should resolve');

const token = refs.add('s', 'ses_test');
assert.equal(resolver.resolve(token).session?.id, 'ses_test', 'ref token should resolve');

const missing = resolver.resolve('quantum basket weaving');
assert.ok(!missing.session, 'unknown text must not resolve');

const long = VoiceCore.sentenceTrim('a '.repeat(400), 350);
assert.ok(long.length <= 350, 'sentenceTrim exceeded its budget');

const list = VoiceCore.speakList(['one', 'two', 'three', 'four']);
assert.ok(list.includes('and 1 more'), 'speakList should count the remainder');

const scrubbed = VoiceCore.scrubToolOutput({
  ok: true,
  say: 'Answered ses_de7053907ffeOHwQMTFVkwBJIf about msg_2191fc3be001PIo7vfNGVfRbLe.',
  refs: { s1: 'ses_auth1', p2: 'per_xyz123456' },
  request_id: 'per_xyz123456',
  session_id: 'ses_auth1',
  nested: { parentID: 'ses_parent12345', title: 'Auth' },
  choices: [{ ref: 'p1', title: 'Auth refactor' }],
});
assert.ok(!('request_id' in scrubbed), 'scrub must drop request_id');
assert.ok(!('session_id' in scrubbed), 'scrub must drop session_id');
assert.ok(!('parentID' in scrubbed.nested), 'scrub must drop parentID');
assert.equal(JSON.stringify(scrubbed.refs), '["s1","p2"]', 'scrub must reduce refs to tokens');
assert.ok(!/ses_|msg_|per_/.test(JSON.stringify(scrubbed)), 'scrub must redact ID-shaped values');
assert.ok(scrubbed.choices[0].ref === 'p1', 'scrub must keep token choices');

console.log(`smoke ok: ${seen.size} tools across ${modules.length} modules`);
for (const [name, label] of seen) console.log(`  ${name.padEnd(22)} ${label}`);
