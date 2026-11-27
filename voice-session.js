'use strict';

// Server-owned Grok Voice session. The browser only carries PCM audio and
// captions over /local/voice; xAI, tools, the board, and notices live here.
const prompts = require('./public/voice-prompts');

const SAMPLE_RATE = 24_000;
const MAX_TOOL_ROUNDS = 50;
const MAX_AUDIO_BYTES = 64 * 1024;
const MAX_PENDING_AUDIO = 96 * 1024;
const CAPTION_GAP_MS = 6_000;
const NOTICE_FALLBACK_MS = 6_000;
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const READ_ONLY_TOOLS = new Set([
  'status',
  'board',
  'read_reply',
  'read_transcript',
  'summarize_changes',
  'ask_session',
  'list_options',
  'wait_for',
  'web_search',
]);

function truncate(text, max) {
  const value = String(text == null ? '' : text);
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}\u2026`;
}

function createVoiceHub(options = {}) {
  const createCall = options.createCall;
  const log = options.log || (() => {});
  if (typeof createCall !== 'function') throw new Error('createVoiceHub needs createCall');

  let active = null;

  function attach(client) {
    const previous = active;
    if (previous) {
      log('[voice] replacing the active call');
      try {
        previous.close(4001, 'replaced');
      } catch {}
    }

    let call = null;
    call = createCall(client, {
      onClosed: () => {
        if (active === call) active = null;
      },
    });
    active = call;
    return call;
  }

  return {
    attach,
    close(code = 1001, reason = 'server shutdown') {
      if (active) active.close(code, reason);
    },
    get active() {
      return active;
    },
  };
}

function createVoiceCall(options) {
  const client = options.client;
  const log = options.log || (() => {});
  const mintSession = options.mintSession;
  const createSocket =
    options.createSocket || ((url, protocols) => new WebSocket(url, protocols));
  const createRuntime = options.createRuntime;
  const onClosed = options.onClosed || (() => {});
  const now = options.now || Date.now;
  const noticeIntervalMs = options.noticeIntervalMs || 500;
  const instructionDelayMs =
    options.instructionDelayMs === undefined ? 15_000 : options.instructionDelayMs;
  const instructionSettleMs =
    options.instructionSettleMs === undefined ? 2_000 : options.instructionSettleMs;
  const providerReadyTimeoutMs = options.providerReadyTimeoutMs || 20_000;

  if (typeof mintSession !== 'function') throw new Error('createVoiceCall needs mintSession');
  if (typeof createRuntime !== 'function') throw new Error('createVoiceCall needs createRuntime');
  if (!client || typeof client.on !== 'function' || typeof client.sendText !== 'function') {
    throw new Error('createVoiceCall needs a WebSocket-like client');
  }

  const state = {
    closed: false,
    starting: false,
    started: false,
    ready: false,
    providerOpen: false,
    focusId: null,
    viewedId: null,
    userTurns: 0,
    userLog: '',
    userBase: 0,
    bubbles: [],
    lastUserSpeechAt: 0,
    lastAssistantAudioAt: 0,
    responseActive: false,
    noticeInFlight: false,
    toolInFlight: false,
    currentTool: '',
    calls: [],
    rounds: 0,
    userDelta: false,
    assistantDelta: false,
    pendingAudio: [],
    pendingBytes: 0,
    lastSignature: '',
    lastInstructionAt: 0,
    noticeTick: null,
    noticeResetTimer: null,
    instructionTimer: null,
    readyTimer: null,
    startTimer: null,
    endTimer: null,
    toolAbort: null,
  };

  let runtime = null;
  let provider = null;

  const hooks = {
    endCall: () => endCall(),
    onFocus: (id) => setFocusFromTool(id),
    transcriptMark: () => transcriptMark(),
    transcriptSince: (mark) => transcriptSince(mark),
    userTurns: () => state.userTurns,
    onBoardChange: () => scheduleInstructions(),
  };

  function sendClient(payload) {
    if (state.closed) return;
    try {
      client.sendText(JSON.stringify(payload));
    } catch {}
  }

  function sendClientBinary(buffer) {
    if (state.closed) return;
    try {
      client.sendBinary(buffer);
    } catch {}
  }

  function sendProvider(payload) {
    if (!provider || !state.providerOpen) return false;
    try {
      provider.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function conversationTail() {
    if (!state.bubbles.length) return '(none yet)';
    return state.bubbles
      .slice(-10)
      .map(
        (bubble) =>
          `${bubble.role === 'user' ? 'User' : 'Assistant'}: ${truncate(bubble.text, 240)}`,
      )
      .join('\n')
      .slice(-2_000);
  }

  function appendTranscript(role, delta) {
    if (typeof delta !== 'string' || !delta) return;
    const at = now();
    const last = state.bubbles[state.bubbles.length - 1];
    if (last && last.role === role && at - last.at < CAPTION_GAP_MS) {
      last.text = `${last.text}${delta}`.slice(-2_000);
      last.at = at;
    } else {
      state.bubbles.push({ role, text: delta.slice(-2_000), at });
      while (state.bubbles.length > 40) state.bubbles.shift();
    }

    if (role !== 'user') return;
    state.userLog = `${state.userLog}${delta}`;
    if (state.userLog.length > 4_000) {
      const drop = state.userLog.length - 4_000;
      state.userLog = state.userLog.slice(drop);
      state.userBase += drop;
    }
  }

  function transcriptMark() {
    return state.userBase + state.userLog.length;
  }

  function transcriptSince(mark) {
    const from = Math.max(0, Number(mark) - state.userBase);
    return state.userLog.slice(from);
  }

  function sessionTitle(id) {
    if (!runtime || !id) return 'Untitled session';
    return runtime.sessionTitle(id);
  }

  function buildInstructions() {
    return prompts.grokInstructions({
      boardDigest: runtime ? runtime.digest() : '',
      boardBrief: runtime ? runtime.brief() : '',
      sessionTitle: sessionTitle(state.focusId || state.viewedId),
      pendingNotices: runtime ? runtime.pendingNoticesLine() : '',
      conversationTail: conversationTail(),
    });
  }

  function sessionPayload() {
    return {
      type: 'session.update',
      session: {
        instructions: buildInstructions(),
        voice: 'eve',
        turn_detection: { type: 'server_vad' },
        tools: runtime ? runtime.definitions() : [],
        audio: {
          input: { format: { type: 'audio/pcm', rate: SAMPLE_RATE } },
          output: { format: { type: 'audio/pcm', rate: SAMPLE_RATE } },
        },
      },
    };
  }

  function signature() {
    const focus = state.focusId || '';
    return `${focus}|${sessionTitle(focus)}|${runtime ? runtime.digest() : ''}|${runtime ? runtime.brief() : ''}`;
  }

  function sendSessionUpdate() {
    if (!sendProvider(sessionPayload())) return;
    state.lastSignature = signature();
    state.lastInstructionAt = now();
  }

  function instructionBusy() {
    return (
      !state.ready ||
      !state.providerOpen ||
      state.responseActive ||
      state.toolInFlight ||
      state.noticeInFlight
    );
  }

  function fireInstructions() {
    state.instructionTimer = null;
    if (state.closed || !state.providerOpen) return;
    if (instructionBusy()) {
      scheduleInstructions();
      return;
    }
    if (signature() === state.lastSignature) return;
    sendSessionUpdate();
  }

  function scheduleInstructions() {
    if (state.closed || !state.ready || !state.providerOpen) return;
    if (signature() === state.lastSignature) return;
    if (state.instructionTimer) return;
    const wait = Math.max(0, instructionDelayMs - (now() - state.lastInstructionAt));
    state.instructionTimer = setTimeout(fireInstructions, wait + instructionSettleMs);
  }

  function setFocusFromClient(id) {
    if (typeof id !== 'string' || !SESSION_ID.test(id)) return false;
    state.focusId = id;
    state.viewedId = id;
    if (runtime) runtime.setFocus(id);
    scheduleInstructions();
    return true;
  }

  function setFocusFromTool(id) {
    if (typeof id !== 'string' || !SESSION_ID.test(id)) return;
    state.focusId = id;
    state.viewedId = id;
    sendClient({
      type: 'focus',
      sessionId: id,
      title: runtime ? runtime.sessionTitle(id) : undefined,
    });
    scheduleInstructions();
  }

  function clearNoticeInFlight() {
    state.noticeInFlight = false;
    if (state.noticeResetTimer) {
      clearTimeout(state.noticeResetTimer);
      state.noticeResetTimer = null;
    }
  }

  function collectCall(item) {
    if (!item || item.type !== 'function_call') return;
    const callId = typeof item.call_id === 'string' ? item.call_id : '';
    const name = typeof item.name === 'string' ? item.name : '';
    if (!callId || !name) return;
    if (state.calls.some((call) => call.call_id === callId)) return;

    const args =
      typeof item.arguments === 'string'
        ? item.arguments
        : item.arguments && typeof item.arguments === 'object'
          ? JSON.stringify(item.arguments)
          : '{}';

    state.calls.push({ call_id: callId, name, arguments: args });
    sendClient({ type: 'activity', text: `Preparing ${truncate(name, 40)}\u2026` });
  }

  function sendOutput(callId, output) {
    sendProvider({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: callId, output },
    });
  }

  async function runTools(calls) {
    if (state.closed) return;
    if (++state.rounds > MAX_TOOL_ROUNDS) {
      fail('Too many tool rounds in one request.');
      return;
    }

    const controller = new AbortController();
    state.toolAbort = controller;
    state.toolInFlight = true;
    const roundStartedAt = now();
    const cancelled = JSON.stringify({ ok: false, say: '(cancelled)' });

    try {
      for (const call of calls) {
        if (state.closed || !state.providerOpen) return;
        if (controller.signal.aborted) {
          sendOutput(call.call_id, cancelled);
          continue;
        }

        state.currentTool = call.name;
        sendClient({ type: 'activity', text: `Running ${truncate(call.name, 40)}\u2026` });

        let output;
        try {
          let args = {};
          if (call.arguments) {
            try {
              const parsed = JSON.parse(call.arguments);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
            } catch {
              output = JSON.stringify({ ok: false, say: 'That request had invalid arguments.' });
            }
          }
          if (output === undefined) {
            if (!runtime) throw new Error('Tool runtime is unavailable.');
            const result = await runtime.run(call.name, args, controller.signal);
            output = runtime.encodeResult(result);
          }
        } catch (error) {
          if (error && error.kind === 'aborted') output = cancelled;
          else {
            log(`[voice] tool ${call.name} failed: ${error && error.message ? error.message : error}`);
            output = JSON.stringify({ ok: false, say: 'That request failed.' });
          }
        } finally {
          state.currentTool = '';
        }

        if (state.closed || !state.providerOpen) return;
        sendOutput(call.call_id, output);
      }
    } finally {
      state.toolInFlight = false;
      if (state.toolAbort === controller) state.toolAbort = null;
      state.currentTool = '';
    }

    if (state.closed || !state.providerOpen) return;
    if (
      controller.signal.aborted ||
      state.responseActive ||
      state.noticeInFlight ||
      state.lastUserSpeechAt > roundStartedAt
    ) {
      return;
    }

    if (sendProvider({ type: 'response.create' })) {
      sendClient({ type: 'activity', text: 'Composing the reply\u2026' });
    }
  }

  function floorClear() {
    return (
      state.ready &&
      state.providerOpen &&
      !state.responseActive &&
      !state.toolInFlight &&
      !state.noticeInFlight &&
      state.calls.length === 0 &&
      now() - state.lastUserSpeechAt >= 1_500 &&
      now() - state.lastAssistantAudioAt >= 800
    );
  }

  function deliverNotice(notice) {
    if (!notice || state.closed || !state.providerOpen) return;
    state.noticeInFlight = true;
    sendClient({ type: 'notice', say: notice.say });

    const text = `[notice] ${notice.say} Tell the user in one sentence, then stop and wait.`;
    const sent = sendProvider({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text }],
      },
    });
    if (!sent) {
      clearNoticeInFlight();
      return;
    }
    sendProvider({ type: 'response.create' });

    state.noticeResetTimer = setTimeout(clearNoticeInFlight, NOTICE_FALLBACK_MS);
  }

  function tickNotices() {
    if (state.closed || !state.ready || state.noticeInFlight) return;
    if (!floorClear()) return;
    if (!runtime || !runtime.notifier) return;
    const mode = runtime.announcementMode();
    if (mode === 'off') return;
    const notice = runtime.notifier.take();
    if (!notice) return;
    if (mode === 'blocking_only' && notice.priority !== 1) return;
    runtime.notifier.consume(notice);
    deliverNotice(notice);
  }

  function onSpeechStarted() {
    state.userTurns += 1;
    state.lastUserSpeechAt = now();
    if (state.toolAbort && READ_ONLY_TOOLS.has(state.currentTool)) {
      state.toolAbort.abort();
    }
    sendClient({ type: 'speech_started' });
    if (state.responseActive) {
      state.responseActive = false;
      state.calls = [];
      sendProvider({ type: 'response.cancel' });
    }
  }

  function handleProviderEvent(message) {
    switch (message.type) {
      case 'session.updated':
        if (state.ready) return;
        state.ready = true;
        if (state.readyTimer) {
          clearTimeout(state.readyTimer);
          state.readyTimer = null;
        }
        sendClient({ type: 'ready', model: options.model || 'grok-voice-3.0' });
        if (!state.noticeTick) state.noticeTick = setInterval(tickNotices, noticeIntervalMs);
        scheduleInstructions();
        return;

      case 'input_audio_buffer.speech_started':
        onSpeechStarted();
        return;

      case 'conversation.item.input_audio_transcription.delta':
        if (typeof message.delta === 'string' && message.delta) {
          state.userDelta = true;
          appendTranscript('user', message.delta);
          sendClient({ type: 'transcript', role: 'user', delta: message.delta });
        }
        return;

      case 'conversation.item.input_audio_transcription.completed':
        if (!state.userDelta && typeof message.transcript === 'string' && message.transcript) {
          appendTranscript('user', message.transcript);
          sendClient({ type: 'transcript', role: 'user', delta: message.transcript });
        }
        state.userDelta = false;
        return;

      case 'response.output_audio_transcript.delta':
      case 'response.audio_transcript.delta':
        if (typeof message.delta === 'string' && message.delta) {
          state.assistantDelta = true;
          appendTranscript('assistant', message.delta);
          sendClient({ type: 'transcript', role: 'assistant', delta: message.delta });
        }
        return;

      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        if (
          !state.assistantDelta &&
          typeof message.transcript === 'string' &&
          message.transcript
        ) {
          appendTranscript('assistant', message.transcript);
          sendClient({ type: 'transcript', role: 'assistant', delta: message.transcript });
        }
        state.assistantDelta = false;
        return;

      case 'response.output_audio.delta':
      case 'response.audio.delta':
        if (typeof message.delta === 'string' && message.delta) {
          let audio;
          try {
            audio = Buffer.from(message.delta, 'base64');
          } catch {
            return;
          }
          if (!audio.length) return;
          state.lastAssistantAudioAt = now();
          sendClientBinary(audio);
        }
        return;

      case 'response.created':
        state.responseActive = true;
        state.assistantDelta = false;
        return;

      case 'response.output_item.done':
        collectCall(message.item);
        return;

      case 'response.function_call_arguments.done':
        if (message.call_id && message.name) {
          collectCall({
            type: 'function_call',
            call_id: message.call_id,
            name: message.name,
            arguments: message.arguments,
          });
        }
        return;

      case 'response.done': {
        state.responseActive = false;
        clearNoticeInFlight();
        if (message.response && Array.isArray(message.response.output)) {
          for (const item of message.response.output) collectCall(item);
        }
        const calls = state.calls.splice(0);
        if (!calls.length) {
          sendClient({ type: 'activity', text: '' });
          return;
        }
        runTools(calls).catch((error) => {
          if (state.closed) return;
          fail(
            error && error.message
              ? `A tool step failed: ${truncate(error.message, 160)}`
              : 'A tool step failed.',
          );
        });
        return;
      }

      case 'session.closed':
        if (!state.closed) fail('The Grok voice session closed unexpectedly.');
        return;

      case 'error': {
        const detail =
          message.error && typeof message.error.message === 'string' ? message.error.message : '';
        const code = message.error && typeof message.error.code === 'string' ? message.error.code : '';
        const text = `${code} ${detail}`.toLowerCase();
        if (text.includes('active response') || text.includes('already has an active')) {
          log('[voice] ignored active-response collision');
          return;
        }
        fail(detail ? truncate(detail, 240) : 'Grok Voice reported an error.');
        return;
      }

      default:
        return;
    }
  }

  function queueAudio(buffer) {
    if (!buffer.length) return;
    if (buffer.length > MAX_AUDIO_BYTES) return;

    if (state.providerOpen) {
      sendProvider({
        type: 'input_audio_buffer.append',
        audio: buffer.toString('base64'),
      });
      return;
    }

    if (state.pendingBytes + buffer.length > MAX_PENDING_AUDIO) return;
    state.pendingAudio.push(buffer);
    state.pendingBytes += buffer.length;
  }

  function flushAudio() {
    const pending = state.pendingAudio.splice(0);
    state.pendingBytes = 0;
    for (const buffer of pending) {
      sendProvider({ type: 'input_audio_buffer.append', audio: buffer.toString('base64') });
    }
  }

  function fail(message) {
    if (state.closed) return;
    sendClient({ type: 'error', message: truncate(message, 300) });
    shutdown(1011, 'error', true);
  }

  function cleanup() {
    if (state.readyTimer) clearTimeout(state.readyTimer);
    if (state.startTimer) clearTimeout(state.startTimer);
    if (state.instructionTimer) clearTimeout(state.instructionTimer);
    if (state.noticeTick) clearInterval(state.noticeTick);
    if (state.noticeResetTimer) clearTimeout(state.noticeResetTimer);
    if (state.endTimer) clearTimeout(state.endTimer);
    state.readyTimer = null;
    state.startTimer = null;
    state.instructionTimer = null;
    state.noticeTick = null;
    state.noticeResetTimer = null;
    state.endTimer = null;

    if (state.toolAbort) {
      try {
        state.toolAbort.abort();
      } catch {}
      state.toolAbort = null;
    }

    if (runtime) {
      try {
        runtime.stop();
      } catch {}
    }

    const socket = provider;
    provider = null;
    state.providerOpen = false;
    if (socket) {
      try {
        socket.close(1000, 'session ended');
      } catch {}
    }

    state.pendingAudio = [];
    state.pendingBytes = 0;
  }

  function shutdown(code, reason, tellClient) {
    if (state.closed) return;
    state.closed = true;
    cleanup();
    if (tellClient) {
      try {
        client.close(code, reason);
      } catch {}
    }
    try {
      onClosed();
    } catch {}
  }

  function close(code = 1000, reason = 'ended') {
    if (state.closed) return;
    if (code === 4001) {
      sendClient({ type: 'error', message: 'Another call took over this voice session.' });
    }
    shutdown(code, reason, true);
  }

  function endCall() {
    if (state.closed) return;
    sendClient({ type: 'end_call' });
    if (state.endTimer) return;
    state.endTimer = setTimeout(() => {
      state.endTimer = null;
      shutdown(1000, 'ended', true);
    }, 250);
    state.endTimer.unref?.();
  }

  async function start() {
    if (state.starting || state.started || state.closed) return;
    state.started = true;
    state.starting = true;
    if (state.startTimer) {
      clearTimeout(state.startTimer);
      state.startTimer = null;
    }

    try {
      runtime = createRuntime(hooks);
      const preferredFocus = state.focusId || options.initialSessionId;
      if (preferredFocus) setFocusFromClient(preferredFocus);
      await runtime.init();
      if (state.closed) return;
      const settledFocus = state.focusId || preferredFocus;
      if (settledFocus) setFocusFromClient(settledFocus);

      const transport = await mintSession();
      if (state.closed) return;
      if (!transport || typeof transport.url !== 'string' || typeof transport.token !== 'string') {
        throw new Error('The Grok voice service returned an invalid session.');
      }

      provider = createSocket(transport.url, [`xai-client-secret.${transport.token}`]);
      if (!provider || typeof provider.addEventListener !== 'function') {
        throw new Error('Could not open the Grok voice connection.');
      }

      provider.addEventListener('open', () => {
        if (state.closed) return;
        state.providerOpen = true;
        sendSessionUpdate();
        flushAudio();
      });

      provider.addEventListener('message', (event) => {
        if (state.closed) return;
        const raw = typeof event.data === 'string' ? event.data : null;
        if (!raw) return;
        let message;
        try {
          message = JSON.parse(raw);
        } catch {
          return;
        }
        if (message && typeof message.type === 'string') handleProviderEvent(message);
      });

      provider.addEventListener('close', () => {
        if (state.closed) return;
        if (state.ready) fail('The Grok voice session closed unexpectedly.');
        else fail('The Grok voice session closed before the call started.');
      });

      provider.addEventListener('error', () => {
        if (state.closed) return;
        fail('Could not connect to Grok Voice.');
      });

      state.readyTimer = setTimeout(() => {
        state.readyTimer = null;
        fail('Grok Voice did not start in time.');
      }, providerReadyTimeoutMs);
      state.readyTimer.unref?.();
    } catch (error) {
      fail(
        error && typeof error.message === 'string' && error.message
          ? error.message
          : 'Could not start the Grok voice session.',
      );
    } finally {
      state.starting = false;
    }
  }

  function onClientMessage(data, isBinary) {
    if (state.closed) return;

    if (isBinary) {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
      queueAudio(buffer);
      return;
    }

    let message;
    try {
      message = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
    } catch {
      return;
    }
    if (!message || typeof message.type !== 'string') return;

    switch (message.type) {
      case 'start':
        if (typeof message.sessionId === 'string' && SESSION_ID.test(message.sessionId)) {
          setFocusFromClient(message.sessionId);
        }
        void start();
        return;

      case 'focus':
        setFocusFromClient(message.sessionId);
        return;

      case 'stop':
        shutdown(1000, 'stopped', true);
        return;

      default:
        return;
    }
  }

  function onClientClose() {
    if (state.closed) return;
    log('[voice] client disconnected');
    shutdown(1000, 'client closed', false);
  }

  client.on('message', onClientMessage);
  client.on('close', onClientClose);
  client.on('error', onClientClose);

  state.startTimer = setTimeout(() => {
    state.startTimer = null;
    if (!state.started && !state.closed) {
      shutdown(1000, 'timed out waiting for start', true);
    }
  }, 15_000);
  state.startTimer.unref?.();

  return {
    start,
    close,
    endCall,
    setFocus: setFocusFromClient,
    get state() {
      return state;
    },
    get runtime() {
      return runtime;
    },
  };
}

module.exports = {
  READ_ONLY_TOOLS,
  SAMPLE_RATE,
  createVoiceCall,
  createVoiceHub,
};
