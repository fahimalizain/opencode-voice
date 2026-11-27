import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { attachVoiceWebSocket } = require('../voice-ws.js');
const { createVoiceCall, createVoiceHub } = require('../voice-session.js');
const { NodeEventSource, createToolRuntime } = require('../tool-runtime.js');
const prompts = require('../public/voice-prompts.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeout = 1_500) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (predicate()) return;
    await sleep(2);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function maskedFrame(opcode, payload, fin = true) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  let header;

  if (body.length < 126) {
    header = Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | body.length]);
  } else if (body.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0) | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0) | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }

  const masked = Buffer.alloc(body.length);
  for (let index = 0; index < body.length; index += 1) {
    masked[index] = body[index] ^ mask[index & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

function parseServerFrame(buffer) {
  if (buffer.length < 2) return null;
  const first = buffer[0];
  const second = buffer[1];
  const fin = Boolean(first & 0x80);
  const opcode = first & 0x0f;
  let length = second & 0x7f;
  let offset = 2;

  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    length = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }
  if (buffer.length < offset + length) return null;
  return {
    fin,
    opcode,
    payload: buffer.subarray(offset, offset + length),
    rest: buffer.subarray(offset + length),
  };
}

async function rawWebSocketTest() {
  const connections = [];
  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  attachVoiceWebSocket(server, {
    path: '/local/voice',
    onConnection(connection) {
      connections.push(connection);
      connection.on('message', (data, isBinary) => {
        if (isBinary) {
          connection.sendBinary(data);
          return;
        }
        const message = JSON.parse(data.toString('utf8'));
        if (message.type === 'close') connection.close(4001, 'replaced');
        else connection.sendText(JSON.stringify({ type: 'echo', text: message.text }));
      });
    },
  });

  const port = await listen(server);
  const key = crypto.randomBytes(16).toString('base64');
  const socket = net.connect(port, '127.0.0.1');
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });

  let received = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    received = Buffer.concat([received, chunk]);
  });

  const fragmented = JSON.stringify({ type: 'echo', text: 'hello' });
  socket.write(
    Buffer.concat([
      Buffer.from(
        'GET /local/voice HTTP/1.1\r\n' +
          `Host: 127.0.0.1:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n\r\n',
      ),
      maskedFrame(0x1, fragmented.slice(0, 10), false),
    ]),
  );

  await waitFor(() => received.includes('\r\n\r\n'), 'websocket handshake');
  const headerEnd = received.indexOf('\r\n\r\n');
  const header = received.subarray(0, headerEnd).toString('utf8');
  received = received.subarray(headerEnd + 4);

  assert.match(header, /^HTTP\/1\.1 101 Switching Protocols/);
  const expected = crypto
    .createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
  assert.ok(header.includes(`Sec-WebSocket-Accept: ${expected}`), 'bad accept header');

  socket.write(maskedFrame(0x0, fragmented.slice(10), true));

  let echoed = '';
  while (!echoed) {
    const frame = parseServerFrame(received);
    if (!frame) {
      await sleep(5);
      continue;
    }
    received = frame.rest;
    if (frame.opcode === 0x1) echoed = frame.payload.toString('utf8');
  }
  assert.equal(JSON.parse(echoed).text, 'hello', 'fragmented text frame should be reassembled');

  socket.write(maskedFrame(0x9, 'ping'));
  let pong = null;
  while (!pong) {
    const frame = parseServerFrame(received);
    if (!frame) {
      await sleep(5);
      continue;
    }
    received = frame.rest;
    if (frame.opcode === 0x0a) pong = frame.payload;
  }
  assert.equal(pong.toString('utf8'), 'ping', 'ping should be answered with a matching pong');

  socket.write(maskedFrame(0x8, Buffer.from([0x03, 0xe8])));
  let closed = null;
  while (!closed) {
    const frame = parseServerFrame(received);
    if (!frame) {
      await sleep(5);
      continue;
    }
    received = frame.rest;
    if (frame.opcode === 0x8) closed = frame.payload;
  }
  assert.equal(closed.readUInt16BE(0), 1000, 'close frame should be echoed');
  socket.destroy();
  assert.equal(connections.length, 1, 'one websocket connection expected');

  await closeServer(server);
}

async function browserWebSocketTest() {
  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  attachVoiceWebSocket(server, {
    path: '/local/voice',
    onConnection(connection) {
      connection.on('message', (data, isBinary) => {
        if (isBinary) connection.sendBinary(data);
        else {
          const message = JSON.parse(data.toString('utf8'));
          if (message.type === 'close') connection.close(4001, 'replaced');
          else connection.sendText(JSON.stringify({ type: 'echo', text: message.text }));
        }
      });
    },
  });
  const port = await listen(server);

  const ws = new WebSocket(`ws://127.0.0.1:${port}/local/voice`);
  ws.binaryType = 'arraybuffer';
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  const textMessage = new Promise((resolve) => {
    ws.addEventListener(
      'message',
      (event) => {
        if (typeof event.data === 'string') resolve(JSON.parse(event.data));
      },
      { once: true },
    );
  });
  ws.send(JSON.stringify({ type: 'echo', text: 'from browser' }));
  const echoed = await textMessage;
  assert.equal(echoed.text, 'from browser');

  const binaryMessage = new Promise((resolve) => {
    ws.addEventListener(
      'message',
      (event) => {
        if (typeof event.data !== 'string') resolve(new Uint8Array(event.data));
      },
      { once: true },
    );
  });
  ws.send(new Uint8Array([1, 2, 3, 4, 5]));
  assert.deepEqual([...((await binaryMessage) || [])], [1, 2, 3, 4, 5]);

  const closed = new Promise((resolve) => ws.addEventListener('close', resolve, { once: true }));
  ws.send(JSON.stringify({ type: 'close' }));
  const closeEvent = await closed;
  assert.equal(closeEvent.code, 4001, 'server close code should reach the browser');
  assert.equal(closeEvent.reason, 'replaced');

  const wrong = new WebSocket(`ws://127.0.0.1:${port}/wrong`);
  const wrongResult = await new Promise((resolve) => {
    wrong.addEventListener('open', () => resolve('open'), { once: true });
    wrong.addEventListener('error', () => resolve('error'), { once: true });
    wrong.addEventListener('close', () => resolve('close'), { once: true });
  });
  assert.notEqual(wrongResult, 'open', 'a non-voice path must not upgrade');

  await closeServer(server);
}

class FakeClient {
  constructor() {
    this.texts = [];
    this.binaries = [];
    this.closed = null;
    this.handlers = new Map();
  }

  on(type, handler) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(handler);
  }

  emit(type, ...args) {
    for (const handler of this.handlers.get(type) || []) handler(...args);
  }

  sendText(text) {
    this.texts.push(JSON.parse(text));
  }

  sendBinary(data) {
    this.binaries.push(Buffer.from(data));
  }

  close(code, reason) {
    if (this.closed) return;
    this.closed = { code, reason };
    this.emit('close', code, reason);
  }

  messages(type) {
    return this.texts.filter((message) => message.type === type);
  }
}

class FakeProvider {
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.sent = [];
    this.closed = null;
    this.handlers = new Map();
  }

  addEventListener(type, handler) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(handler);
  }

  emit(type, event) {
    for (const handler of this.handlers.get(type) || []) handler(event || {});
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close(code, reason) {
    this.closed = { code, reason };
  }

  open() {
    this.emit('open', {});
  }

  message(message) {
    this.emit('message', { data: JSON.stringify(message) });
  }

  find(type) {
    return this.sent.filter((message) => message.type === type);
  }
}

function fakeRuntime(notices = []) {
  const notifier = {
    started: false,
    stopped: false,
    queue: notices.slice(),
    take() {
      return this.queue[0] || null;
    },
    consume(notice) {
      this.queue = this.queue.filter((item) => item !== notice);
    },
    counts() {
      return { blocking: this.queue.filter((item) => item.priority === 1).length, finished: 0 };
    },
  };

  return {
    notifier,
    calls: [],
    inited: false,
    focus: null,
    async init() {
      this.inited = true;
      notifier.started = true;
    },
    stop() {
      notifier.stopped = true;
    },
    setFocus(id) {
      this.focus = id;
    },
    sessionTitle() {
      return 'Auth refactor';
    },
    digest() {
      return 'Board: in progress: Auth refactor.';
    },
    brief() {
      return '- Auth refactor (in progress): Mobile logins time out.';
    },
    definitions() {
      return [
        {
          type: 'function',
          name: 'fake_tool',
          description: 'Fake tool for tests.',
          parameters: { type: 'object', properties: {}, required: [] },
        },
      ];
    },
    announcementMode() {
      return 'all';
    },
    pendingNoticesLine() {
      return '';
    },
    async run(name, args) {
      this.calls.push({ name, args });
      return { ok: true, say: 'Faked it.' };
    },
    encodeResult(result) {
      return JSON.stringify(result);
    },
  };
}

function makeSession(runtime) {
  const client = new FakeClient();
  let provider = null;
  const hub = createVoiceHub({
    createCall: (connection, { onClosed }) =>
      createVoiceCall({
        client: connection,
        onClosed,
        mintSession: async () => ({ url: 'wss://fake/xai', token: 'secret' }),
        createSocket: (url, protocols) => {
          provider = new FakeProvider(url, protocols);
          return provider;
        },
        createRuntime: () => runtime,
        noticeIntervalMs: 5,
        instructionDelayMs: 0,
        instructionSettleMs: 0,
        providerReadyTimeoutMs: 500,
      }),
  });
  hub.attach(client);
  return {
    client,
    hub,
    provider: () => provider,
    start() {
      client.emit('message', Buffer.from(JSON.stringify({ type: 'start', sessionId: 'ses_a' })), false);
    },
  };
}

async function readySession(runtime = fakeRuntime()) {
  const session = makeSession(runtime);
  session.start();
  await waitFor(() => session.provider(), 'provider socket');
  session.provider().open();
  await waitFor(() => session.provider().find('session.update').length === 1, 'session.update');
  session.provider().message({ type: 'session.updated' });
  await waitFor(() => session.client.messages('ready').length === 1, 'ready message');
  assert.equal(runtime.focus, 'ses_a', 'start message should set runtime focus');
  return session;
}

async function sessionTest() {
  const runtime = fakeRuntime();
  const session = await readySession(runtime);
  const provider = session.provider();
  const update = provider.find('session.update')[0];

  assert.match(update.session.instructions, /Grok Voice/);
  assert.match(update.session.instructions, /Auth refactor/);
  assert.match(update.session.instructions, /Board: in progress/);
  assert.equal(update.session.voice, 'eve');
  assert.equal(update.session.audio.input.format.rate, 24_000);
  assert.equal(update.session.tools[0].name, 'fake_tool');
  assert.match(update.session.instructions, /Board reasoning:/);
  assert.match(update.session.instructions, /Mobile logins time out/);
  assert.equal(provider.protocols[0], 'xai-client-secret.secret');

  const pcm = Buffer.from([0x00, 0x01, 0x02, 0x03]);
  session.client.emit('message', pcm, true);
  const append = provider.find('input_audio_buffer.append')[0];
  assert.ok(append, 'binary audio should be forwarded upstream');
  assert.equal(append.audio, pcm.toString('base64'));

  provider.message({
    type: 'response.output_audio.delta',
    delta: Buffer.from([0x10, 0x20, 0x30, 0x40]).toString('base64'),
  });
  await waitFor(() => session.client.binaries.length === 1, 'assistant audio');
  assert.deepEqual([...session.client.binaries[0]], [0x10, 0x20, 0x30, 0x40]);

  provider.message({ type: 'conversation.item.input_audio_transcription.delta', delta: 'hello' });
  assert.ok(
    session.client.texts.some((message) => message.type === 'transcript' && message.delta === 'hello'),
    'user transcript should reach the client',
  );

  provider.message({ type: 'response.created' });
  provider.message({ type: 'input_audio_buffer.speech_started' });
  assert.equal(session.client.messages('speech_started').length, 1);
  assert.equal(provider.find('response.cancel').length, 1, 'barge-in should cancel the response');

  provider.message({
    type: 'response.output_item.done',
    item: { type: 'function_call', call_id: 'call_1', name: 'fake_tool', arguments: '{"x":1}' },
  });
  provider.message({ type: 'response.done', response: { output: [] } });

  await waitFor(() => provider.find('conversation.item.create').length === 1, 'tool output');
  const toolItem = provider.find('conversation.item.create')[0];
  assert.equal(toolItem.item.call_id, 'call_1');
  assert.equal(toolItem.item.output, JSON.stringify({ ok: true, say: 'Faked it.' }));
  assert.equal(runtime.calls[0].name, 'fake_tool');
  assert.deepEqual(runtime.calls[0].args, { x: 1 });
  await waitFor(() => provider.find('response.create').length >= 1, 'follow-up response');
  assert.ok(
    session.client.texts.some(
      (message) => message.type === 'activity' && /Running fake_tool/.test(message.text),
    ),
    'tool activity should be visible',
  );

  session.client.emit('message', Buffer.from(JSON.stringify({ type: 'focus', sessionId: 'ses_b' })), false);
  await waitFor(() => runtime.focus === 'ses_b', 'focus update');

  session.hub.close(1001, 'test done');
  assert.deepEqual(session.client.closed, { code: 1001, reason: 'test done' });
  assert.equal(runtime.notifier.stopped, true);
  assert.ok(provider.closed, 'provider socket should close');
  assert.equal(session.hub.active, null);
}

async function focusDuringInitTest() {
  const runtime = fakeRuntime();
  let releaseInit = null;
  let markStarted = null;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });

  runtime.init = () =>
    new Promise((resolve) => {
      releaseInit = () => {
        runtime.inited = true;
        resolve();
      };
      markStarted();
    });

  const session = makeSession(runtime);
  session.start();
  await started;
  session.client.emit(
    'message',
    Buffer.from(JSON.stringify({ type: 'focus', sessionId: 'ses_b' })),
    false,
  );
  releaseInit();

  await waitFor(() => session.provider(), 'focus-during-init provider');
  session.provider().open();
  session.provider().message({ type: 'session.updated' });
  await waitFor(() => session.client.messages('ready').length === 1, 'focus-during-init ready');
  assert.equal(runtime.focus, 'ses_b', 'focus set during init must not be reverted');

  session.client.emit('message', Buffer.from(JSON.stringify({ type: 'stop' })), false);
  assert.equal(session.hub.active, null);
}

async function noticeTest() {
  const runtime = fakeRuntime([
    {
      key: 'permission:p1',
      kind: 'permission',
      priority: 1,
      sessionID: 'ses_a',
      sessionTitle: 'Auth refactor',
      say: 'Auth refactor wants to run a shell command.',
    },
  ]);
  const session = await readySession(runtime);
  const provider = session.provider();

  await waitFor(
    () =>
      provider.sent.some(
        (message) =>
          message.type === 'conversation.item.create' &&
          message.item &&
          Array.isArray(message.item.content) &&
          /^\[notice\]/.test(message.item.content[0].text),
      ),
    'notice injection',
  );
  assert.equal(runtime.notifier.queue.length, 0, 'notice should be consumed');
  assert.ok(session.client.messages('notice').length >= 1, 'client should get an earcon notice');
  assert.ok(provider.find('response.create').length >= 1, 'notice should request a response');

  session.client.emit('message', Buffer.from(JSON.stringify({ type: 'stop' })), false);
  assert.deepEqual(session.client.closed, { code: 1000, reason: 'stopped' });
}

async function takeoverTest() {
  const firstRuntime = fakeRuntime();
  const secondRuntime = fakeRuntime();
  const runtimes = [firstRuntime, secondRuntime];
  const providers = [];
  const clients = [new FakeClient(), new FakeClient()];
  let index = 0;

  const hub = createVoiceHub({
    createCall: (client, { onClosed }) => {
      const runtime = runtimes[index];
      index += 1;
      return createVoiceCall({
        client,
        onClosed,
        mintSession: async () => ({ url: 'wss://fake/xai', token: 'secret' }),
        createSocket: () => {
          const provider = new FakeProvider('wss://fake/xai', []);
          providers.push(provider);
          return provider;
        },
        createRuntime: () => runtime,
        noticeIntervalMs: 10_000,
        instructionDelayMs: 0,
        instructionSettleMs: 0,
        providerReadyTimeoutMs: 500,
      });
    },
  });

  hub.attach(clients[0]);
  clients[0].emit('message', Buffer.from(JSON.stringify({ type: 'start', sessionId: 'ses_a' })), false);
  await waitFor(() => providers.length === 1, 'first provider');
  providers[0].open();
  providers[0].message({ type: 'session.updated' });
  await waitFor(() => clients[0].messages('ready').length === 1, 'first ready');

  const firstCall = hub.active;
  hub.attach(clients[1]);
  assert.ok(clients[0].closed, 'old client should be closed');
  assert.equal(clients[0].closed.code, 4001);
  assert.equal(clients[0].closed.reason, 'replaced');
  assert.ok(clients[0].messages('error').length >= 1, 'old client gets a takeover message');
  assert.equal(firstRuntime.notifier.stopped, true);
  assert.ok(providers[0].closed, 'old provider should close');
  assert.notEqual(hub.active, firstCall, 'hub should point at the new call');

  clients[1].emit('message', Buffer.from(JSON.stringify({ type: 'start', sessionId: 'ses_a' })), false);
  await waitFor(() => providers.length === 2, 'second provider');
  providers[1].open();
  providers[1].message({ type: 'session.updated' });
  await waitFor(() => clients[1].messages('ready').length === 1, 'second ready');

  clients[1].emit('message', Buffer.from(JSON.stringify({ type: 'stop' })), false);
  assert.deepEqual(clients[1].closed, { code: 1000, reason: 'stopped' });
  assert.equal(hub.active, null, 'closing the last call should clear the hub');
}

async function endCallTest() {
  const runtime = fakeRuntime();
  const session = await readySession(runtime);
  const call = session.hub.active;
  call.endCall();
  assert.ok(session.client.messages('end_call').length === 1, 'client should get end_call first');
  await waitFor(() => session.client.closed, 'end_call close');
  assert.equal(session.client.closed.code, 1000);
  assert.equal(session.client.closed.reason, 'ended');
  assert.equal(session.hub.active, null);
}

function toolServer() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({ method: req.method, path: url.pathname, body: null });

    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (url.pathname === '/api/session') {
      send(200, {
        data: [
          {
            id: 'ses_a',
            title: 'Auth refactor',
            location: { directory: '/p/api' },
            time: { updated: 10 },
          },
        ],
      });
      return;
    }
    if (url.pathname === '/local/board') {
      send(200, {
        rev: 1,
        live: true,
        tasks: [
          {
            id: 'ses_a',
            title: 'Auth refactor',
            project: '/p/api',
            status: 'doing',
            busy: false,
            orphaned: false,
            pending: '',
            updatedAt: 10,
            approvals: 0,
          },
        ],
        untracked: [],
      });
      return;
    }
    if (url.pathname === '/local/exa/search') {
      send(200, {
        results: [
          {
            title: 'Realtime voice',
            source: 'example.com',
            published: null,
            highlight: 'A short result.',
            url: 'https://example.com/voice',
          },
        ],
      });
      return;
    }
    if (url.pathname === '/api/session/ses_a') {
      send(200, { data: { id: 'ses_a', title: 'Auth refactor', location: { directory: '/p/api' } } });
      return;
    }
    if (url.pathname === '/api/session/active' || url.pathname === '/api/permission/request') {
      send(200, { data: [] });
      return;
    }
    if (url.pathname === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: session.updated\ndata: {}\n\n');
      return;
    }
    send(200, { data: [] });
  });
  return { server, requests };
}

async function toolRuntimeTest() {
  const { server, requests } = toolServer();
  const port = await listen(server);
  const runtime = createToolRuntime({
    baseUrl: `http://127.0.0.1:${port}`,
    searchAvailable: true,
    callbacks: {},
  });

  await runtime.init();
  runtime.setFocus('ses_a');
  assert.equal(runtime.sessionTitle('ses_a'), 'Auth refactor');

  const tools = runtime.definitions().map((tool) => tool.name);
  assert.ok(tools.includes('board'), 'core board tool should be exposed');
  assert.ok(tools.includes('web_search'), 'web_search should be exposed when Exa is configured');
  assert.ok(!tools.includes('run_command'), 'extended tools must stay out of Grok');

  const board = await runtime.run('board', {}, undefined);
  assert.ok(board.ok && /In progress/.test(board.say), 'board tool should read through loopback');
  assert.ok(
    requests.some((request) => request.path === '/local/board'),
    'board should use the loopback proxy',
  );

  const search = await runtime.run('web_search', { query: 'realtime voice', results: 1 }, undefined);
  assert.ok(search.ok && search.sources.length === 1, 'web_search should go through /local/exa/search');
  assert.equal(runtime.encodeResult(search).includes('https://example.com/voice'), false);

  runtime.stop();
  await closeServer(server);
}

async function integratedToolLoopTest() {
  const { server } = toolServer();
  const port = await listen(server);
  const runtime = createToolRuntime({
    baseUrl: `http://127.0.0.1:${port}`,
    searchAvailable: true,
    callbacks: {},
  });
  const session = makeSession(runtime);
  session.start();
  await waitFor(() => session.provider(), 'integrated provider');
  session.provider().open();
  await waitFor(() => session.provider().find('session.update').length === 1, 'integrated update');
  session.provider().message({ type: 'session.updated' });
  await waitFor(() => session.client.messages('ready').length === 1, 'integrated ready');

  session.provider().message({ type: 'response.created' });
  session.provider().message({
    type: 'response.output_item.done',
    item: { type: 'function_call', call_id: 'board_call', name: 'board', arguments: '{}' },
  });
  session.provider().message({ type: 'response.done', response: { output: [] } });

  await waitFor(
    () => session.provider().find('conversation.item.create').length === 1,
    'integrated tool output',
  );
  const item = session.provider().find('conversation.item.create')[0];
  const output = JSON.parse(item.item.output);
  assert.equal(item.item.call_id, 'board_call');
  assert.equal(output.ok, true);
  assert.match(output.say, /In progress/);
  await waitFor(() => session.provider().find('response.create').length >= 1, 'integrated follow-up');

  session.client.emit('message', Buffer.from(JSON.stringify({ type: 'stop' })), false);
  assert.equal(session.hub.active, null);
  await closeServer(server);
}

async function eventSourceTest() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: session.updated\ndata: {"ok":true}\n\n');
    res.write('data: hello\n\n');
    setTimeout(() => res.end(), 20);
  });
  const port = await listen(server);
  const source = new NodeEventSource(`http://127.0.0.1:${port}/api/event`);

  const named = new Promise((resolve) => source.addEventListener('session.updated', resolve));
  const plain = new Promise((resolve) => source.addEventListener('message', resolve));

  const namedEvent = await named;
  const plainEvent = await plain;
  assert.equal(namedEvent.data, '{"ok":true}');
  assert.equal(plainEvent.data, 'hello');
  source.close();
  await closeServer(server);
}

function promptsTest() {
  const text = prompts.grokInstructions({
    boardDigest: 'Board: in progress: Auth refactor.',
    sessionTitle: 'Auth refactor',
    pendingNotices: 'Pending notices: 1 waiting on the user.',
    conversationTail: 'User: status\nAssistant: One session is working.',
  });
  assert.match(text, /Grok Voice/);
  assert.match(text, /Board: in progress/);
  assert.match(text, /"title":"Auth refactor"/);
  assert.match(text, /Pending notices/);
  assert.match(text, /Recent voice conversation/);

  const sandbox = { window: {} };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync('public/voice-prompts.js', 'utf8'), sandbox);
  assert.equal(typeof sandbox.window.VoicePrompts.grokInstructions, 'function');
  assert.match(sandbox.window.VoicePrompts.LIVE_INSTRUCTIONS, /GPT-Live/);
}

await rawWebSocketTest();
await browserWebSocketTest();
await sessionTest();
await focusDuringInitTest();
await noticeTest();
await takeoverTest();
await endCallTest();
await toolRuntimeTest();
await integratedToolLoopTest();
await eventSourceTest();
promptsTest();

console.log('voice smoke ok');
console.log('  websocket handshake, fragmentation, ping/pong, close codes');
console.log('  session.update, binary audio, barge-in, tool loop, transcripts, notices');
console.log('  focus during init, single-session takeover, cleanup, end_call');
console.log('  server tool runtime loopback + integrated Grok tool loop');
console.log('  EventSource shim, shared prompts');
