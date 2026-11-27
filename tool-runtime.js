'use strict';

// Loads the browser tool modules into a vm context and gives them a
// server-side env. All REST calls loop back through this proxy so Basic auth
// stays in one place.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MODULE_FILES = [
  'voice-core.js',
  'board.js',
  'tools-observe.js',
  'tools-control.js',
  'tools-action.js',
  'tools-board.js',
  'notifier.js',
];
const TOOL_OUTPUT_LIMIT = 12_000;
const REQUEST_TIMEOUT_MS = 30_000;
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

class ToolRequestError extends Error {
  constructor(message, status = 0, kind = 'http') {
    super(message);
    this.name = 'ToolRequestError';
    this.status = status;
    this.kind = kind;
  }
}

class NodeEventSource {
  constructor(url, options = {}) {
    this.url = url;
    this.fetchImpl = options.fetch || fetch;
    this.controller = new AbortController();
    this.listeners = new Map();
    this.onopen = null;
    this.onerror = null;
    this.onmessage = null;
    this.readyState = 0;
    this.closed = false;
    this.started = this.connect();
    this.started.catch(() => {});
  }

  addEventListener(type, listener) {
    if (typeof listener !== 'function') return;
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }

  removeEventListener(type, listener) {
    const set = this.listeners.get(type);
    if (set) set.delete(listener);
  }

  close() {
    this.closed = true;
    this.readyState = 2;
    try {
      this.controller.abort();
    } catch {}
  }

  dispatch(type, event) {
    const handler = this[`on${type}`];
    if (typeof handler === 'function') {
      try {
        handler.call(this, event);
      } catch {}
    }
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of set) {
      try {
        listener.call(this, event);
      } catch {}
    }
  }

  parseChunk(chunk) {
    let type = 'message';
    const data = [];
    for (const raw of chunk.split('\n')) {
      const line = raw.replace(/\r$/, '');
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') type = value || 'message';
      else if (field === 'data') data.push(value);
    }
    if (!data.length) return;
    this.dispatch(type, { type, data: data.join('\n'), origin: this.url });
  }

  async connect() {
    let response;
    try {
      response = await this.fetchImpl(this.url, {
        headers: { accept: 'text/event-stream', 'cache-control': 'no-cache' },
        signal: this.controller.signal,
      });
    } catch (error) {
      if (!this.closed) this.dispatch('error', { type: 'error', error });
      return;
    }

    if (!response.ok || !response.body) {
      if (!this.closed) this.dispatch('error', { type: 'error' });
      return;
    }

    this.readyState = 1;
    this.dispatch('open', { type: 'open' });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let match = /\r?\n\r?\n/.exec(buffer);
        while (match) {
          const chunk = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          this.parseChunk(chunk);
          match = /\r?\n\r?\n/.exec(buffer);
        }
      }
    } catch (error) {
      if (this.closed) return;
      this.dispatch('error', { type: 'error', error });
      return;
    }

    if (!this.closed) this.dispatch('error', { type: 'error' });
  }
}

function loadVoiceModules(baseUrl) {
  class RuntimeEventSource extends NodeEventSource {
    constructor(url) {
      let target = url;
      try {
        target = new URL(url, baseUrl).toString();
      } catch {}
      super(target);
    }
  }

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    TextDecoder,
    TextEncoder,
    performance,
    EventSource: RuntimeEventSource,
    btoa: (value) => Buffer.from(String(value), 'binary').toString('base64'),
    atob: (value) => Buffer.from(String(value), 'base64').toString('binary'),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  for (const file of MODULE_FILES) {
    const source = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
    vm.runInContext(source, sandbox, { filename: `public/${file}` });
  }

  return sandbox;
}

function normalizeSession(row) {
  if (!row || typeof row !== 'object' || typeof row.id !== 'string') return null;
  const time = row.time && typeof row.time === 'object' ? row.time : {};
  const title =
    typeof row.title === 'string' && row.title.trim() ? row.title.trim() : 'Untitled session';
  return {
    id: row.id,
    title,
    directory:
      row.location && typeof row.location.directory === 'string' ? row.location.directory : '',
    updated: Number(time.updated) || 0,
    busy: Boolean(time.busy && (!time.idle || time.busy > time.idle)),
    outcome: typeof row.outcome === 'string' ? row.outcome : '',
  };
}

function errorMessage(body, status) {
  if (body && typeof body === 'object') {
    if (typeof body.error === 'string' && body.error.trim()) return body.error.trim();
    if (body.error && typeof body.error.message === 'string' && body.error.message.trim()) {
      return body.error.message.trim();
    }
    if (typeof body.message === 'string' && body.message.trim()) return body.message.trim();
  }
  return `OpenCode request failed (HTTP ${status}).`;
}

function createToolRuntime(options) {
  const baseUrl = options.baseUrl;
  if (!baseUrl) throw new Error('createToolRuntime needs a baseUrl');
  const log = options.log || (() => {});
  const searchAvailable = options.searchAvailable === true;
  const callbacks = options.callbacks || {};

  const window = loadVoiceModules(baseUrl);
  const {
    VoiceCore,
    VoiceBoard,
    VoiceNotifier,
    VoiceToolsObserve,
    VoiceToolsControl,
    VoiceToolsAction,
    VoiceToolsBoard,
  } = window;

  let sessions = [];
  let viewedId = null;
  let focusId = null;
  let lastSearchValue = null;
  let announce = { mode: 'all', until: 0 };
  let unsubscribeBoard = null;
  let stopped = false;

  const refs = new VoiceCore.Refs();
  const resolver = VoiceCore.createResolver({
    sessions: () => sessions,
    focusId: () => focusId,
    refs,
  });

  async function request(method, pathname, body, signal) {
    const url = new URL(pathname, baseUrl);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const combined = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;

    try {
      const response = await fetch(url, {
        method,
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: combined,
      });

      const text = await response.text();
      let parsed = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }

      if (!response.ok) {
        throw new ToolRequestError(errorMessage(parsed, response.status), response.status);
      }
      return parsed;
    } catch (error) {
      if (error instanceof ToolRequestError) throw error;
      if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        if (signal && signal.aborted) {
          throw new ToolRequestError('Call cancelled.', 0, 'aborted');
        }
        throw new ToolRequestError('The local request timed out.', 0, 'network');
      }
      throw new ToolRequestError(
        'Could not reach the local voice server.',
        0,
        'network',
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  const get = (pathname, signal) => request('GET', pathname, undefined, signal);
  const post = (pathname, body, signal) => request('POST', pathname, body, signal);
  const patch = (pathname, body, signal) => request('PATCH', pathname, body, signal);
  const put = (pathname, body, signal) => request('PUT', pathname, body, signal);
  const del = (pathname, body, signal) => request('DELETE', pathname, body, signal);

  const board = VoiceBoard.create({
    get: (pathname) => get(pathname),
    post: (pathname, body) => post(pathname, body),
    patch: (pathname, body) => patch(pathname, body),
    put: (pathname, body) => put(pathname, body),
    del: (pathname) => del(pathname),
  });
  const notifier = VoiceNotifier.create({ get: (pathname) => get(pathname) });

  function setFocus(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return false;
    viewedId = id;
    focusId = id;
    return true;
  }

  function addSession(session) {
    if (!session || typeof session.id !== 'string' || !session.id) return;
    const normalized =
      session.location || session.time
        ? normalizeSession(session)
        : {
            id: session.id,
            title: session.title || 'Untitled session',
            directory: session.directory || session.project || '',
            updated: Number(session.updated) || 0,
            busy: Boolean(session.busy),
            outcome: typeof session.outcome === 'string' ? session.outcome : '',
          };
    if (!normalized) return;
    const index = sessions.findIndex((row) => row.id === normalized.id);
    if (index >= 0) sessions[index] = { ...sessions[index], ...normalized };
    else sessions.unshift(normalized);
  }

  async function refreshSessions() {
    const body = await get('/api/session?limit=30&order=desc&parentID=null&archived=false');
    const rows = body && Array.isArray(body.data) ? body.data : [];
    sessions = rows.map(normalizeSession).filter(Boolean);
    return sessions;
  }

  function sessionTitle(id) {
    const session = sessions.find((row) => row.id === id);
    return session && session.title ? session.title : 'Untitled session';
  }

  async function loadBoard() {
    try {
      await board.load({ fresh: true });
    } catch {}
    hydrateFromBoard();
  }

  function hydrateFromBoard() {
    for (const task of board.tasks()) {
      if (!task || !task.id || task.orphaned) continue;
      addSession({
        id: task.id,
        title: task.title,
        directory: task.project,
        updated: task.updatedAt,
        busy: task.busy,
        outcome: task.outcome,
      });
    }
  }

  function startNotifier() {
    if (stopped) return;
    try {
      notifier.start();
    } catch (error) {
      log(`[tools] notifier start failed: ${error && error.message ? error.message : error}`);
    }
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (unsubscribeBoard) {
      try {
        unsubscribeBoard();
      } catch {}
      unsubscribeBoard = null;
    }
    try {
      notifier.stop();
    } catch {}
  }

  async function init() {
    try {
      await refreshSessions();
    } catch (error) {
      log(`[tools] session refresh failed: ${error && error.message ? error.message : error}`);
    }
    await loadBoard();
    startNotifier();
    if (!unsubscribeBoard) {
      unsubscribeBoard = board.subscribe(() => {
        hydrateFromBoard();
        if (typeof callbacks.onBoardChange === 'function') callbacks.onBoardChange();
      });
    }
  }

  function definitions() {
    const modules = [
      VoiceToolsObserve,
      VoiceToolsControl,
      VoiceToolsAction,
      VoiceToolsBoard,
    ];
    return modules
      .filter((module) => module && typeof module.definitions === 'function')
      .flatMap((module) => module.definitions())
      .filter((definition) => definition && definition.name)
      .filter((definition) => definition.tier === 'core')
      .filter((definition) => definition.name !== 'web_search' || searchAvailable)
      .map(({ tier, ...definition }) => definition);
  }

  function announcementMode() {
    if (announce.until && Date.now() > announce.until) {
      announce = { mode: 'all', until: 0 };
    }
    return announce.mode;
  }

  function setAnnouncements(mode, minutes) {
    const allowed = new Set(['all', 'blocking_only', 'off']);
    const chosen = allowed.has(mode) ? mode : 'all';
    const span = Math.max(0, Math.min(120, Number(minutes) || 0));
    announce = {
      mode: chosen,
      until: span > 0 ? Date.now() + span * 60_000 : 0,
    };
  }

  function pendingNoticesLine() {
    const counts = notifier.counts();
    const parts = [];
    if (counts.blocking) parts.push(`${counts.blocking} waiting on the user`);
    if (counts.finished) parts.push(`${counts.finished} finished`);
    return parts.length
      ? `Pending notices: ${parts.join('; ')}. Call status before answering.`
      : '';
  }

  function pendingAlso() {
    if (announcementMode() === 'off') return undefined;
    const notice = notifier.take();
    if (!notice) return undefined;
    if (announcementMode() === 'blocking_only' && notice.priority !== 1) return undefined;
    notifier.consume(notice);
    return notice.say;
  }

  function createEnv(signal) {
    return {
      get: (pathname) => get(pathname, signal),
      post: (pathname, body) => post(pathname, body, signal),
      patch: (pathname, body) => patch(pathname, body, signal),
      put: (pathname, body) => put(pathname, body, signal),
      del: (pathname, body) => del(pathname, body, signal),
      sessions: () => sessions,
      board,
      addSession,
      currentId: () => viewedId,
      focusId: () => focusId,
      setFocus: (id) => {
        if (!setFocus(id)) return;
        if (typeof callbacks.onFocus === 'function') callbacks.onFocus(id);
      },
      refs,
      resolver,
      engine: 'grok',
      transcriptSince: (mark) =>
        typeof callbacks.transcriptSince === 'function' ? callbacks.transcriptSince(mark) : '',
      transcriptMark: () =>
        typeof callbacks.transcriptMark === 'function' ? callbacks.transcriptMark() : 0,
      userTurns: () => (typeof callbacks.userTurns === 'function' ? callbacks.userTurns() : 0),
      endCall: () => {
        if (typeof callbacks.endCall === 'function') callbacks.endCall();
      },
      setAnnouncements,
      notifier,
      lastSearch: {
        get: () => lastSearchValue,
        set: (value) => {
          lastSearchValue = value;
        },
      },
      earcon: () => {},
      signal,
      now: () => Date.now(),
    };
  }

  async function run(name, args, signal) {
    const env = createEnv(signal);
    const modules = [
      VoiceToolsObserve,
      VoiceToolsControl,
      VoiceToolsAction,
      VoiceToolsBoard,
    ];

    for (const module of modules) {
      if (!module || typeof module.run !== 'function') continue;
      const result = await module.run(name, args, env);
      if (!result) continue;
      const also = pendingAlso();
      return also ? { ...result, also } : result;
    }
    return { ok: false, say: 'That tool is not available.' };
  }

  function encodeResult(result) {
    let text;
    try {
      text = JSON.stringify(VoiceCore.scrubToolOutput(result));
    } catch {
      text = JSON.stringify({ ok: false, say: 'That result could not be encoded.' });
    }
    if (text.length <= TOOL_OUTPUT_LIMIT) return text;
    return JSON.stringify({ ok: false, say: 'That result was too large to read back.' });
  }

  return {
    init,
    stop,
    refreshSessions,
    addSession,
    setFocus,
    sessionTitle,
    loadBoard,
    definitions,
    digest: () => board.digest(),
    brief: () => board.brief(),
    announcementMode,
    setAnnouncements,
    pendingNoticesLine,
    notifier,
    board,
    run,
    encodeResult,
    sessions: () => sessions.slice(),
    focusId: () => focusId,
  };
}

module.exports = {
  NodeEventSource,
  READ_ONLY_TOOLS,
  TOOL_OUTPUT_LIMIT,
  ToolRequestError,
  createToolRuntime,
  loadVoiceModules,
  normalizeSession,
};
