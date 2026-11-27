import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const FILES = [
  'public/voice-core.js',
  'public/board.js',
  'public/tools-observe.js',
  'public/tools-control.js',
  'public/tools-action.js',
  'public/tools-board.js',
  'public/notifier.js',
];

const REQUIRED_CORE = [
  'status',
  'board',
  'move_task',
  'new_session',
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

const {
  VoiceCore,
  VoiceToolsObserve,
  VoiceToolsControl,
  VoiceToolsAction,
  VoiceToolsBoard,
  VoiceNotifier,
  VoiceBoard,
} = sandbox.window;

assert.ok(VoiceCore, 'voice-core.js did not expose window.VoiceCore');
for (const name of ['ok', 'fail', 'speakList', 'sentenceTrim', 'createResolver']) {
  assert.equal(typeof VoiceCore[name], name === 'createResolver' ? 'function' : typeof VoiceCore[name], `VoiceCore.${name} missing`);
}

const modules = [
  ['observe', VoiceToolsObserve],
  ['control', VoiceToolsControl],
  ['action', VoiceToolsAction],
  ['board', VoiceToolsBoard],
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
  const definition = [
    ...VoiceToolsObserve.definitions(),
    ...VoiceToolsControl.definitions(),
    ...VoiceToolsAction.definitions(),
    ...VoiceToolsBoard.definitions(),
  ].find((item) => item.name === name);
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

const modelCalls = [];
const boardAdds = [];
const modelEnv = {
  board: {
    add: async (id, options) => boardAdds.push([id, options]),
    setPending: async () => {},
  },
  get: async (path) => {
    if (path.startsWith('/api/model')) {
      return {
        data: [
          { providerID: 'opencode', id: 'deepseek-v4.1-flash', modelID: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1017', enabled: true },
          { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', modelID: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1017', enabled: true },
        ],
      };
    }
    if (path.startsWith('/api/project')) return [];
    if (path.startsWith('/api/agent')) return [];
    return {};
  },
  post: async (path, body) => {
    modelCalls.push([path, body]);
    return path === '/api/session' ? { data: { id: 'ses_new', title: 'New session' } } : {};
  },
  refs: new VoiceCore.Refs(),
  setFocus: () => {},
  addSession: () => {},
};

const sessionCalls = () => modelCalls.filter(([path]) => path === '/api/session');

for (const model of [
  'DeepSeek V4.1 Flash 1017 (opencode-go)',
  'DeepSeek V4.1 Flash 1017 opencode-go',
]) {
  const before = sessionCalls().length;
  const created = await VoiceToolsControl.run(
    'new_session',
    { model, task: 'hello' },
    modelEnv,
  );
  assert.ok(created.ok, `model label should resolve: ${model}`);
  assert.equal(sessionCalls().length, before + 1, `${model} should create one session`);
  const sent = sessionCalls().at(-1)[1].model;
  assert.equal(sent.providerID, 'opencode-go');
  assert.equal(sent.id, 'deepseek-v4.1-flash');
}

const sessionsBeforeAmbiguous = sessionCalls().length;
const ambiguousModel = await VoiceToolsControl.run(
  'new_session',
  { model: 'DeepSeek V4.1 Flash 1017' },
  modelEnv,
);
assert.equal(ambiguousModel.needs, 'choice', 'duplicate names should ask which provider');
assert.equal(sessionCalls().length, sessionsBeforeAmbiguous, 'ambiguous model must not create a session');
assert.ok(ambiguousModel.options.length >= 2, 'ambiguous model should offer both providers');

const pickedProviders = [];
for (const option of ambiguousModel.options) {
  const before = sessionCalls().length;
  const created = await VoiceToolsControl.run('new_session', { model: option }, modelEnv);
  assert.ok(created.ok, `offered model option should resolve: ${option}`);
  assert.equal(sessionCalls().length, before + 1, `${option} should create one session`);
  pickedProviders.push(sessionCalls().at(-1)[1].model.providerID);
}
assert.equal(pickedProviders.sort().join(','), 'opencode,opencode-go');

const reasonAdd = await VoiceToolsControl.run(
  'new_session',
  {
    model: 'DeepSeek V4.1 Flash 1017 (opencode-go)',
    task: 'Fix the refresh flow',
    why: 'Mobile logins time out.',
    context: 'Refresh logic lives in src/auth/refresh.ts.',
    start: false,
  },
  modelEnv,
);
assert.ok(reasonAdd.ok, 'new_session with a reason should succeed');
const addedCard = boardAdds.at(-1)[1];
assert.equal(addedCard.status, 'todo');
assert.equal(addedCard.why, 'Mobile logins time out.');
assert.equal(addedCard.context, 'Refresh logic lives in src/auth/refresh.ts.');
assert.equal(addedCard.request, 'Fix the refresh flow');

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

const boardTasks = [
  { id: 'ses_auth1', title: 'Auth refactor', project: '/p/api', status: 'doing', busy: true, orphaned: false, pending: '', why: 'Mobile logins time out; fix the refresh flow.', context: 'Refresh logic in src/auth/refresh.ts.', request: '', updatedAt: Date.now(), approvals: 1 },
  { id: 'ses_auth2', title: 'Auth docs', project: '/p/web', status: 'todo', busy: false, orphaned: false, pending: 'Update the README', why: 'The README still describes the old CLI.', context: 'Docs live in docs/.', request: 'Update the README', updatedAt: Date.now() - 60_000, approvals: 0 },
  { id: 'ses_test', title: 'Flaky test', project: '/p/api', status: 'done', busy: false, orphaned: false, pending: '', why: '', context: '', request: '', updatedAt: Date.now() - 120_000, approvals: 0 },
];
const boardCalls = [];
const boardMock = {
  load: async () => ({}),
  tasks: () => boardTasks.slice(),
  liveTasks: () => boardTasks.filter((task) => !task.orphaned),
  untracked: () => [],
  byId: (id) => boardTasks.find((task) => task.id === id) || null,
  counts: () => ({ todo: 1, doing: 1, done: 1 }),
  digest: () => 'Board: in progress: Auth refactor; to do: Auth docs; done 1.',
  add: async (id, options) => boardCalls.push(['add', id, options]),
  remove: async (id) => boardCalls.push(['remove', id]),
  setStatus: async (id, status, options) => {
    boardCalls.push(['status', id, status, options]);
    const task = boardTasks.find((row) => row.id === id);
    if (task) task.status = status;
    const released = id === 'ses_auth2' && status === 'doing';
    if (released && task) task.pending = '';
    return { task: { id, status }, released };
  },
  setPending: async (id, value) => boardCalls.push(['pending', id, value]),
};
const boardEnv = {
  board: boardMock,
  refs,
  resolver,
  post: async (path, body) => {
    boardCalls.push(['post', path, body]);
    return {};
  },
};

const boardRead = await VoiceToolsBoard.run('board', {}, boardEnv);
assert.ok(boardRead.ok && /In progress/.test(boardRead.say), 'board should summarize columns');
assert.ok(boardRead.say.length <= 350, 'board say exceeded its budget');
assert.ok(
  boardRead.cards.some((card) => /Mobile logins time out/.test(card.why)),
  'board reads must return the card reason',
);

const moved = await VoiceToolsBoard.run(
  'move_task',
  { session: 'auth docs', status: 'doing', why: 'Keep the docs current.' },
  boardEnv,
);
assert.ok(moved.ok, 'move_task should succeed');
assert.ok(
  /Started/.test(moved.say),
  'move_task should report the released saved task',
);
assert.ok(
  boardCalls.some(([kind, id, status]) => kind === 'status' && id === 'ses_auth2' && status === 'doing'),
  'move_task must patch the card',
);
assert.ok(
  boardCalls.some(
    ([kind, id, , options]) =>
      kind === 'status' && id === 'ses_auth2' && options && options.why === 'Keep the docs current.',
  ),
  'move_task must store the why on the card',
);

const clientBodies = [];
const client = VoiceBoard.create({
  get: async () => ({ rev: 1, live: true, tasks: [], untracked: [] }),
  put: async (path, body) => {
    clientBodies.push(['put', path, body]);
    return {};
  },
  patch: async (path, body) => {
    clientBodies.push(['patch', path, body]);
    return {};
  },
  del: async () => {},
});
await client.add('ses_card1', {
  status: 'todo',
  why: 'W',
  context: 'C',
  request: 'R',
});
assert.equal(
  JSON.stringify(clientBodies.at(-1)[2]),
  JSON.stringify({ status: 'todo', why: 'W', context: 'C', request: 'R' }),
);
await client.setDetails('ses_card1', {
  why: 'W2',
  context: 'C2',
  note: 'N',
  source: 'web',
});
assert.equal(
  JSON.stringify(clientBodies.at(-1)[2]),
  JSON.stringify({ source: 'web', note: 'N', why: 'W2', context: 'C2' }),
);

const briefBoard = VoiceBoard.create({
  get: async () => ({
    rev: 2,
    live: true,
    tasks: [
      { id: 'ses_b1', title: 'One', status: 'doing', why: 'Reason one', updatedAt: 1 },
      { id: 'ses_b2', title: 'Two', status: 'todo', why: 'Reason two', updatedAt: 2 },
      { id: 'ses_b3', title: 'Old', status: 'done', why: 'Finished', updatedAt: 3 },
    ],
    untracked: [],
  }),
  put: async () => ({}),
  patch: async () => ({}),
  del: async () => {},
});
await briefBoard.load({ fresh: true });
const brief = briefBoard.brief();
assert.match(brief, /One \(in progress\): Reason one/);
assert.match(brief, /Two \(to do\): Reason two/);
assert.ok(!/Old/.test(brief), 'brief must skip done cards');
assert.ok(brief.split('\n').length <= 6, 'brief must cap at six cards');

console.log(`smoke ok: ${seen.size} tools across ${modules.length} modules`);
for (const [name, label] of seen) console.log(`  ${name.padEnd(22)} ${label}`);
