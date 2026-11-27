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
  'read_transcript',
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

const transcriptSessions = [
  {
    id: 'ses_transcript',
    title: 'Transcript demo',
    directory: '/p/demo',
    updated: 10,
    busy: false,
    outcome: '',
  },
];
const transcriptPageOne = [
  { id: 'msg_t9', type: 'assistant', time: { created: 9 }, content: [{ type: 'text', text: 'Newest answer.' }] },
  { id: 'msg_t8', type: 'user', time: { created: 8 }, text: 'Latest question.' },
  { id: 'msg_t7', type: 'synthetic', time: { created: 7 }, text: 'INTERNAL AGENTS DUMP' },
  { id: 'msg_t6', type: 'system', time: { created: 6 }, text: 'INTERNAL SYSTEM DUMP' },
  {
    id: 'msg_t5',
    type: 'assistant',
    time: { created: 5 },
    content: [
      { type: 'reasoning', text: 'SECRET REASONING' },
      { type: 'tool', name: 'bash', state: { status: 'completed', input: { command: 'cat .env' } } },
    ],
  },
  { id: 'msg_t4', type: 'assistant', time: { created: 4 }, content: [{ type: 'text', text: 'Middle answer.' }] },
  { id: 'msg_t3', type: 'user', time: { created: 3 }, text: 'Middle question.' },
  { id: 'msg_t2', type: 'assistant', time: { created: 2 }, content: [{ type: 'text', text: 'First answer.' }] },
  { id: 'msg_t1', type: 'user', time: { created: 1 }, text: 'First question.' },
];
const transcriptPageTwo = [
  { id: 'msg_t0b', type: 'assistant', time: { created: 0 }, content: [{ type: 'text', text: 'Oldest answer.' }] },
  { id: 'msg_t0a', type: 'user', time: { created: 0 }, text: 'Oldest question.' },
];
const transcriptRequests = [];
const transcriptEnv = {
  get: async (path) => {
    transcriptRequests.push(path);
    if (path === '/api/session/active') return { data: [] };
    if (!path.startsWith('/api/session/ses_transcript/message')) {
      throw new Error(`unexpected path ${path}`);
    }
    if (path.includes('cursor=')) return { data: transcriptPageTwo, cursor: {} };
    return { data: transcriptPageOne, cursor: { next: 'cursor-two' } };
  },
  refs: new VoiceCore.Refs(),
  sessions: () => transcriptSessions,
  currentId: () => 'ses_transcript',
  focusId: () => 'ses_transcript',
  setFocus: () => {},
  now: () => 1_000_000,
};
transcriptEnv.resolver = VoiceCore.createResolver({
  sessions: transcriptEnv.sessions,
  focusId: transcriptEnv.focusId,
  refs: transcriptEnv.refs,
});

const transcript = await VoiceToolsObserve.run(
  'read_transcript',
  { session: 'transcript demo', detail: 'full' },
  transcriptEnv,
);
assert.ok(transcript.ok, 'read_transcript should succeed');
assert.equal(transcript.kind, 'transcript');
assert.equal(transcript.detail, 'full');
assert.equal(transcript.remaining, 0);
assert.equal(transcript.counts.turns, 8);
assert.equal(transcript.counts.truncated, false);
assert.ok(
  transcript.text.indexOf('You: Oldest question.') <
    transcript.text.indexOf('Assistant: Oldest answer.') &&
    transcript.text.indexOf('Assistant: Oldest answer.') <
      transcript.text.indexOf('You: First question.') &&
    transcript.text.indexOf('Assistant: First answer.') <
      transcript.text.indexOf('Assistant: Middle answer.') &&
    transcript.text.indexOf('Assistant: Middle answer.') <
      transcript.text.indexOf('You: Latest question.') &&
    transcript.text.indexOf('You: Latest question.') <
      transcript.text.indexOf('Assistant: Newest answer.'),
  'transcript must be chronological',
);
assert.ok(!/INTERNAL|SECRET|cat \.env/.test(transcript.text), 'transcript leaked system or tool text');
assert.ok(
  transcriptRequests.some((path) => path.includes('cursor=cursor-two')),
  'transcript should follow the cursor',
);
assert.ok(
  transcriptRequests
    .filter((path) => path.includes('/message'))
    .every((path) => !(path.includes('cursor=') && path.includes('order='))),
  'cursor must not be combined with order',
);

const transcriptDone = await VoiceToolsObserve.run(
  'read_transcript',
  { detail: 'more' },
  transcriptEnv,
);
assert.equal(transcriptDone.kind, 'transcript');
assert.equal(transcriptDone.remaining, 0);
assert.match(transcriptDone.say, /whole transcript/);

transcriptPageOne[0].content[0].text = 'Newest answer. Brand new answer.';
const transcriptNew = await VoiceToolsObserve.run(
  'read_transcript',
  { detail: 'more' },
  transcriptEnv,
);
assert.equal(transcriptNew.remaining, 0);
assert.match(transcriptNew.text, /Brand new answer\./);
assert.ok(
  !transcriptNew.text.includes('Oldest question.'),
  'appended transcript text should not replay the whole read',
);

const transcriptBrief = await VoiceToolsObserve.run(
  'read_transcript',
  { session: 'transcript demo', detail: 'brief' },
  transcriptEnv,
);
assert.match(transcriptBrief.say, /You said: Latest question/);
assert.match(transcriptBrief.say, /It said: Newest answer/);

const transcriptFromStart = await VoiceToolsObserve.run(
  'read_transcript',
  { detail: 'more' },
  transcriptEnv,
);
assert.match(transcriptFromStart.say, /From the start/);

const longText = `Start. ${'word '.repeat(900)}THE-END`;
const longSessions = [
  { id: 'ses_long', title: 'Long transcript', directory: '/p/long', updated: 1, busy: false, outcome: '' },
];
const longPage = [
  { id: 'msg_l2', type: 'assistant', time: { created: 2 }, content: [{ type: 'text', text: longText }] },
  { id: 'msg_l1', type: 'user', time: { created: 1 }, text: 'Read this back.' },
];
let longNow = 2_000_000;
const longEnv = {
  get: async (path) => {
    if (path === '/api/session/active') return { data: [] };
    if (path.startsWith('/api/session/ses_long/message')) return { data: longPage, cursor: {} };
    throw new Error(`unexpected path ${path}`);
  },
  refs: new VoiceCore.Refs(),
  sessions: () => longSessions,
  currentId: () => 'ses_long',
  focusId: () => 'ses_long',
  setFocus: () => {},
  now: () => longNow,
};
longEnv.resolver = VoiceCore.createResolver({
  sessions: longEnv.sessions,
  focusId: longEnv.focusId,
  refs: longEnv.refs,
});

const longFirst = await VoiceToolsObserve.run(
  'read_transcript',
  { session: 'long transcript', detail: 'full' },
  longEnv,
);
assert.ok(longFirst.ok && longFirst.remaining > 0, 'long transcript should chunk');
assert.ok(longFirst.text.length <= 3_000, 'transcript chunk exceeded its budget');
const longSecond = await VoiceToolsObserve.run('read_transcript', { detail: 'more' }, longEnv);
assert.equal(longSecond.kind, 'transcript');
assert.equal(longSecond.remaining, 0);
assert.match(longSecond.text, /THE-END/, 'more should continue the transcript chunk');
assert.ok(!longFirst.text.includes('THE-END'), 'first chunk should not include the end');

const longAgain = await VoiceToolsObserve.run(
  'read_transcript',
  { session: 'long transcript', detail: 'full' },
  longEnv,
);
assert.ok(longAgain.remaining > 0, 'long transcript should restart a read');
const crossTool = await VoiceToolsObserve.run(
  'read_reply',
  { session: 'long transcript', detail: 'more' },
  longEnv,
);
assert.equal(crossTool.kind, 'transcript', 'read_reply more should continue the last transcript read');
assert.match(crossTool.text, /THE-END/);

await VoiceToolsObserve.run(
  'read_transcript',
  { session: 'long transcript', detail: 'full' },
  longEnv,
);
longNow += 11 * 60_000;
const expired = await VoiceToolsObserve.run('read_transcript', { detail: 'more' }, longEnv);
assert.equal(expired.kind, 'transcript');
assert.match(expired.say, /expired/);
assert.ok(expired.remaining > 0, 'expired cursor should restart from the beginning');

const hugeSessions = [
  { id: 'ses_huge', title: 'Huge transcript', directory: '/p/huge', updated: 1, busy: false, outcome: '' },
];
const hugePage = [
  {
    id: 'msg_h2',
    type: 'assistant',
    time: { created: 2 },
    content: [{ type: 'text', text: `A${'a'.repeat(40_000)}` }],
  },
  { id: 'msg_h1', type: 'user', time: { created: 1 }, text: `U${'u'.repeat(30_000)}` },
];
const hugeEnv = {
  get: async (path) => {
    if (path === '/api/session/active') return { data: [] };
    if (path.startsWith('/api/session/ses_huge/message')) return { data: hugePage, cursor: {} };
    throw new Error(`unexpected path ${path}`);
  },
  refs: new VoiceCore.Refs(),
  sessions: () => hugeSessions,
  currentId: () => 'ses_huge',
  focusId: () => 'ses_huge',
  setFocus: () => {},
  now: () => 3_000_000,
};
hugeEnv.resolver = VoiceCore.createResolver({
  sessions: hugeEnv.sessions,
  focusId: hugeEnv.focusId,
  refs: hugeEnv.refs,
});

const huge = await VoiceToolsObserve.run(
  'read_transcript',
  { session: 'huge transcript', detail: 'full' },
  hugeEnv,
);
assert.ok(huge.ok, 'truncated transcript should still read');
assert.equal(huge.counts.truncated, true);
assert.equal(huge.counts.omittedTurns, 1);
assert.match(huge.say, /partway/);

const capSessions = [
  { id: 'ses_cap', title: 'Capped transcript', directory: '/p/cap', updated: 1, busy: false, outcome: '' },
];
const capPages = Array.from({ length: 5 }, (_, page) =>
  Array.from({ length: 200 }, (_, index) => {
    const n = page * 200 + index;
    return n % 2
      ? { id: `msg_cap_u${n}`, type: 'user', text: `cap user ${n}` }
      : { id: `msg_cap_a${n}`, type: 'assistant', content: [{ type: 'text', text: `cap assistant ${n}` }] };
  }),
);
const capEnv = {
  get: async (path) => {
    if (path === '/api/session/active') return { data: [] };
    if (!path.startsWith('/api/session/ses_cap/message')) {
      throw new Error(`unexpected path ${path}`);
    }
    const match = /[?&]cursor=cap-(\d+)/.exec(path);
    const page = match ? Number(match[1]) : 0;
    return { data: capPages[page] || [], cursor: page < capPages.length ? { next: `cap-${page + 1}` } : {} };
  },
  refs: new VoiceCore.Refs(),
  sessions: () => capSessions,
  currentId: () => 'ses_cap',
  focusId: () => 'ses_cap',
  setFocus: () => {},
  now: () => 4_000_000,
};
capEnv.resolver = VoiceCore.createResolver({
  sessions: capEnv.sessions,
  focusId: capEnv.focusId,
  refs: capEnv.refs,
});

const capped = await VoiceToolsObserve.run(
  'read_transcript',
  { session: 'capped transcript', detail: 'full' },
  capEnv,
);
assert.equal(capped.counts.scanned, 1_000);
assert.equal(capped.counts.turns, 1_000);
assert.equal(capped.counts.truncated, true);
assert.equal(capped.counts.omittedTurns, 0);
assert.ok(capped.remaining > 0, 'capped transcript should still chunk');

const emptySessions = [
  { id: 'ses_empty', title: 'Empty session', directory: '/p/empty', updated: 1, busy: false, outcome: '' },
  { id: 'ses_tools', title: 'Tool only', directory: '/p/tools', updated: 1, busy: false, outcome: '' },
];
const emptyEnv = {
  get: async (path) => {
    if (path === '/api/session/active') return { data: [] };
    if (path.startsWith('/api/session/ses_empty/message')) return { data: [], cursor: {} };
    if (path.startsWith('/api/session/ses_tools/message')) {
      return {
        data: [
          {
            id: 'msg_e2',
            type: 'assistant',
            content: [
              { type: 'reasoning', text: 'hidden reasoning' },
              { type: 'tool', name: 'bash', state: { status: 'completed' } },
            ],
          },
          { id: 'msg_e1', type: 'synthetic', text: 'hidden system text' },
        ],
        cursor: {},
      };
    }
    throw new Error(`unexpected path ${path}`);
  },
  refs: new VoiceCore.Refs(),
  sessions: () => emptySessions,
  currentId: () => 'ses_empty',
  focusId: () => 'ses_empty',
  setFocus: () => {},
  now: () => 5_000_000,
};
emptyEnv.resolver = VoiceCore.createResolver({
  sessions: emptyEnv.sessions,
  focusId: emptyEnv.focusId,
  refs: emptyEnv.refs,
});

const emptyRead = await VoiceToolsObserve.run(
  'read_transcript',
  { session: 'empty session', detail: 'full' },
  emptyEnv,
);
assert.match(emptyRead.say, /no messages yet/);
const toolOnly = await VoiceToolsObserve.run(
  'read_transcript',
  { session: 'tool only', detail: 'full' },
  emptyEnv,
);
assert.match(toolOnly.say, /no conversation text yet/);

function readEnv(id, title, readPage, nowFn) {
  const sessions = [
    { id, title, directory: '/p/test', updated: 1, busy: false, outcome: '' },
  ];
  const env = {
    get: async (path) => {
      if (path === '/api/session/active') return { data: [] };
      if (!path.startsWith(`/api/session/${id}/message`)) {
        throw new Error(`unexpected path ${path}`);
      }
      return readPage(path);
    },
    refs: new VoiceCore.Refs(),
    sessions: () => sessions,
    currentId: () => id,
    focusId: () => id,
    setFocus: () => {},
    now: nowFn,
  };
  env.resolver = VoiceCore.createResolver({
    sessions: env.sessions,
    focusId: env.focusId,
    refs: env.refs,
  });
  return env;
}

let restartPage = [
  { id: 'msg_r2', type: 'assistant', content: [{ type: 'text', text: 'Original answer.' }] },
  { id: 'msg_r1', type: 'user', text: 'Original question.' },
];
const restartEnv = readEnv(
  'ses_restart',
  'Restart transcript',
  () => ({ data: restartPage, cursor: {} }),
  () => 6_000_000,
);
const restartFirst = await VoiceToolsObserve.run(
  'read_transcript',
  { session: 'restart transcript', detail: 'full' },
  restartEnv,
);
assert.match(restartFirst.text, /Original question/);
restartPage = [
  { id: 'msg_r4', type: 'assistant', content: [{ type: 'text', text: 'Replacement answer.' }] },
  { id: 'msg_r3', type: 'user', text: 'Replacement question.' },
];
const restarted = await VoiceToolsObserve.run('read_transcript', { detail: 'more' }, restartEnv);
assert.match(restarted.say, /started again/);
assert.match(restarted.text, /Replacement question/);
assert.equal(restarted.remaining, 0);

const anchorAnswer = `A${'a'.repeat(24_999)}`;
const anchorQuestion = `U${'u'.repeat(19_999)}`;
const anchorTail = `${'V '.repeat(9_000)}END-OF-V.`;
const anchorNew = `X${'x'.repeat(19_999)}`;
let anchorPage = [
  { id: 'msg_an3', type: 'user', text: anchorTail },
  { id: 'msg_an2', type: 'assistant', content: [{ type: 'text', text: anchorAnswer }] },
  { id: 'msg_an1', type: 'user', text: anchorQuestion },
];
const anchorEnv = readEnv(
  'ses_anchor',
  'Anchor transcript',
  () => ({ data: anchorPage, cursor: {} }),
  () => 7_000_000,
);
const anchorFirst = await VoiceToolsObserve.run(
  'read_transcript',
  { session: 'anchor transcript', detail: 'full' },
  anchorEnv,
);
assert.ok(anchorFirst.remaining > 0);
let anchorLast = anchorFirst;
for (let index = 0; index < 30 && anchorLast.remaining > 0; index += 1) {
  anchorLast = await VoiceToolsObserve.run('read_transcript', { detail: 'more' }, anchorEnv);
}
assert.equal(anchorLast.remaining, 0, 'anchor transcript should be fully read first');
anchorPage = [
  { id: 'msg_an4', type: 'assistant', content: [{ type: 'text', text: anchorNew }] },
  { id: 'msg_an3', type: 'user', text: anchorTail },
  { id: 'msg_an2', type: 'assistant', content: [{ type: 'text', text: anchorAnswer }] },
  { id: 'msg_an1', type: 'user', text: anchorQuestion },
];
const anchorMore = await VoiceToolsObserve.run('read_transcript', { detail: 'more' }, anchorEnv);
assert.match(anchorMore.text, /^Assistant: X/);
assert.ok(anchorMore.remaining > 0);
assert.ok(!/started again/.test(anchorMore.say), 'tail anchor should continue without restarting');

let partialText = 'The answer is wor';
const partialEnv = readEnv(
  'ses_partial',
  'Partial transcript',
  () => ({
    data: [
      { id: 'msg_pt2', type: 'assistant', content: [{ type: 'text', text: partialText }] },
      { id: 'msg_pt1', type: 'user', text: 'Ask me.' },
    ],
    cursor: {},
  }),
  () => 8_000_000,
);
await VoiceToolsObserve.run(
  'read_transcript',
  { session: 'partial transcript', detail: 'full' },
  partialEnv,
);
partialText = 'The answer is world.';
const partialMore = await VoiceToolsObserve.run('read_transcript', { detail: 'more' }, partialEnv);
assert.equal(partialMore.text, 'world.');
assert.equal(partialMore.remaining, 0);

const replyFull = await VoiceToolsObserve.run(
  'read_reply',
  { session: 'transcript demo', detail: 'full' },
  transcriptEnv,
);
assert.equal(replyFull.kind, 'reply');
assert.match(replyFull.text, /Newest answer\./);
assert.ok(
  !replyFull.text.includes('Middle answer.'),
  'read_reply must stop at the newest assistant turn',
);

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
