'use strict';

// Read-only watcher for session events. It diffs snapshots and queues notices; it
// never approves, answers, or injects into a call.
(() => {
  const DEBOUNCE_MS = 400;
  const SAFETY_MS = 15_000;
  const POLL_MS = 5_000;
  const HEALTHY_MS = 30_000;
  const TITLES_MS = 60_000;
  const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000];
  const MAX_SAY = 299;
  const MAX_DETAIL = 400;
  const MAX_DELIVERED = 500;
  const MAX_GONE = 100;

  const FAILED = Symbol('failed');

  const CORE = globalThis.VoiceCore || {};
  const collapse =
    CORE.collapse || ((value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim());
  const truncate =
    CORE.truncate ||
    ((value, max) => {
      const text = collapse(value);
      if (text.length <= max) return text;
      return `${text.slice(0, Math.max(0, max - 1))}\u2026`;
    });
  const sentenceTrim =
    CORE.sentenceTrim || ((value, max = MAX_SAY) => truncate(value, max));
  const speakList =
    CORE.speakList ||
    ((items, limit = 3) => {
      const list = (items || []).filter(Boolean).map(collapse);
      if (!list.length) return '';
      if (list.length === 1) return list[0];
      if (list.length === 2) return `${list[0]} and ${list[1]}`;
      const shown = list.slice(0, limit);
      const rest = list.length - shown.length;
      const head = shown.slice(0, -1).join(', ');
      return `${head}, and ${shown[shown.length - 1]}${rest > 0 ? `, and ${rest} more` : ''}`;
    });

  const EVENT_HINTS = new Set([
    'permission.asked',
    'permission.replied',
    'permission.responded',
    'form.created',
    'form.replied',
    'form.cancelled',
  ]);

  const NAMED_EVENTS = [
    ...EVENT_HINTS,
    'session.created',
    'session.updated',
    'session.deleted',
    'session.idle',
    'session.status',
    'session.error',
    'session.busy',
    'session.active',
    'session.finished',
    'session.completed',
    'session.interrupted',
    'session.inbox.created',
    'session.inbox.updated',
    'session.inbox.replied',
    'session.inbox.received',
    'session.inbox.read',
    'session.inbox.added',
    'session.inbox.removed',
    'session.inbox.item.created',
    'session.inbox.item.updated',
    'session.inbox.item.deleted',
  ];

  const QUIET_EVENT =
    /(?:^|\.)(?:delta|chunk|token|stream|message|part|reasoning|tool|transcript|text|audio)(?:\.|$)/i;
  const TRANSITION_EVENT =
    /(?:^|\.)(?:created|updated|deleted|idle|status|error|busy|active|archived|unarchived|finished|completed|started|stopped|ended|interrupted|resumed|paused|reverted|compacted|shared|unshared|inbox|prompt)(?:\.|$)/;

  const ACTION_PHRASES = new Map([
    ['bash', 'run a shell command'],
    ['shell', 'run a shell command'],
    ['runshell', 'run a shell command'],
    ['shellcommand', 'run a shell command'],
    ['command', 'run a command'],
    ['runcommand', 'run a command'],
    ['run', 'run a command'],
    ['exec', 'run a command'],
    ['execute', 'run a command'],
    ['edit', 'edit a file'],
    ['editfile', 'edit a file'],
    ['write', 'write a file'],
    ['writefile', 'write a file'],
    ['patch', 'edit a file'],
    ['read', 'read a file'],
    ['readfile', 'read a file'],
    ['glob', 'look through files'],
    ['grep', 'search the code'],
    ['list', 'list files'],
    ['webfetch', 'fetch a web page'],
    ['fetch', 'fetch a web page'],
    ['websearch', 'search the web'],
    ['search', 'search the code'],
    ['task', 'start a subagent'],
    ['agent', 'start a subagent'],
    ['subagent', 'start a subagent'],
    ['externaldirectory', 'access a folder outside the project'],
    ['external', 'access a folder outside the project'],
    ['doomloop', 'repeat an action'],
    ['skill', 'use a skill'],
    ['lsp', 'use a language tool'],
    ['browser', 'use a browser'],
    ['todo', 'update the task list'],
    ['mcp', 'use an external tool'],
    ['tool', 'use a tool'],
    ['form', 'ask you a question'],
    ['question', 'ask you a question'],
  ]);

  const VERB =
    /^(?:run|read|write|edit|patch|fetch|search|find|list|open|close|create|delete|remove|move|copy|rename|install|build|test|deploy|send|ask|update|change|inspect|start|stop|repeat|access|use|execute|apply|merge|commit|push|pull|checkout|browse|download|upload)\b/i;

  const NUMBER_WORDS = [
    'zero',
    'one',
    'two',
    'three',
    'four',
    'five',
    'six',
    'seven',
    'eight',
    'nine',
    'ten',
  ];

  function countWord(value, lower) {
    const number = Number.isFinite(value) ? value : 0;
    const word = NUMBER_WORDS[number] || String(number);
    if (lower) return word;
    return word.charAt(0).toUpperCase() + word.slice(1);
  }

  function plain(value, max = 200) {
    const text = String(value == null ? '' : value)
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/https?:\/\/\S+/gi, 'a link')
      .replace(/www\.\S+/gi, 'a link')
      .replace(/file:\/\/\S+/gi, 'a file');
    return truncate(collapse(text), max);
  }

  function detailText(value, max = MAX_DETAIL) {
    return truncate(plain(value, max * 2), max);
  }

  function titleText(value) {
    return plain(value, 100).replace(/[.!?]+$/, '');
  }

  function sayLine(text) {
    const collapsed = collapse(text);
    if (!collapsed) return '';
    let line = sentenceTrim(collapsed, MAX_SAY - 1);
    if (!/[.!?\u2026]$/.test(line)) line = `${line}.`;
    return truncate(line, MAX_SAY);
  }

  function sentenceCase(text) {
    if (!text) return '';
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  function lowerFirst(text) {
    if (!text) return '';
    return text.charAt(0).toLowerCase() + text.slice(1);
  }

  function humanize(value) {
    return lowerFirst(collapse(String(value == null ? '' : value).replace(/[_-]+/g, ' ')));
  }

  function idOf(value) {
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (value && typeof value === 'object') {
      if (value.id !== undefined) return idOf(value.id);
      if (value.sessionID !== undefined) return idOf(value.sessionID);
      if (value.session && value.session.id !== undefined) return idOf(value.session.id);
    }
    return '';
  }

  function textOf(value) {
    if (typeof value === 'string') return collapse(value);
    if (value && typeof value === 'object') {
      for (const key of ['text', 'title', 'name', 'message', 'label', 'value', 'description']) {
        const found = textOf(value[key]);
        if (found) return found;
      }
    }
    return '';
  }

  function actionName(value) {
    if (typeof value === 'string') return collapse(value);
    if (value && typeof value === 'object') {
      return textOf(value.type || value.name || value.action || value.kind || value.title);
    }
    return '';
  }

  function resourceText(resources) {
    if (!resources) return '';
    const list = Array.isArray(resources) ? resources : [resources];
    const parts = [];

    for (const item of list.slice(0, 3)) {
      if (typeof item === 'string') {
        parts.push(item);
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const value = item.path || item.pattern || item.name || item.command || item.value || item.file;
      if (typeof value === 'string' && value.trim()) parts.push(value);
    }

    return plain(parts.join(', '), 160);
  }

  function inferPhrase(message) {
    const text = collapse(message);
    if (!text) return '';
    if (/\b(bash|shell|command)\b/i.test(text)) return 'run a shell command';
    if (/\b(edit|write|patch)\b/i.test(text)) return 'edit a file';
    if (/\bread\b/i.test(text)) return 'read a file';
    if (/\b(fetch|http|url|web)\b/i.test(text)) return 'fetch a web page';
    if (/\bsearch\b/i.test(text)) return 'search';
    return '';
  }

  function permissionPhrase(action, message) {
    const raw = plain(actionName(action), 100).replace(/[.!?]+$/, '');
    const key = raw.toLowerCase().replace(/[^a-z]+/g, '');
    if (ACTION_PHRASES.has(key)) return ACTION_PHRASES.get(key);
    if (!raw) return inferPhrase(message);

    const words = humanize(raw)
      .replace(/[.!?]+$/, '')
      .replace(/^to\s+/i, '');
    if (/\s/.test(words) || VERB.test(words)) return words;
    return `use the ${words.replace(/\s+tool$/i, '')} tool`;
  }

  function isPendingForm(item) {
    if (!item || typeof item !== 'object') return false;
    const state = item.state;
    const status =
      (typeof state === 'string'
        ? state
        : state && typeof state === 'object'
          ? state.status || state.state
          : '') || (typeof item.status === 'string' ? item.status : '');
    return !status || status === 'pending' || status === 'open';
  }

  function normalizePermission(item) {
    if (!item || typeof item !== 'object') return null;
    const permission = item.permission && typeof item.permission === 'object' ? item.permission : null;
    const id = idOf(item.id || (permission && permission.id) || item.requestID);
    const sessionID = idOf(
      item.sessionID ||
        item.sessionId ||
        item.session_id ||
        (item.session && item.session.id) ||
        (permission && permission.sessionID),
    );
    if (!id || !sessionID) return null;

    const action = actionName(
      item.action ||
        (typeof item.permission === 'string' ? item.permission : '') ||
        (permission && (permission.action || permission.type)) ||
        item.type ||
        item.kind,
    );
    const message = textOf(
      item.message || item.description || item.reason || (permission && permission.message),
    );
    const resources =
      item.resources ||
      item.resource ||
      item.patterns ||
      item.pattern ||
      (permission && (permission.resources || permission.patterns));

    return {
      id,
      sessionID,
      action,
      message,
      resources,
      phrase: permissionPhrase(action, message),
    };
  }

  function normalizeForm(item, fallbackSessionID) {
    if (!item || typeof item !== 'object') return null;
    const form = item.form && typeof item.form === 'object' ? item.form : null;
    if (!isPendingForm(item) || (form && !isPendingForm(form))) return null;
    const id = idOf(item.id || (form && form.id) || item.formID || item.requestID);
    const sessionID =
      idOf(
        item.sessionID ||
          item.sessionId ||
          item.session_id ||
          (item.session && item.session.id) ||
          (form && form.sessionID),
      ) || idOf(fallbackSessionID);
    if (!id || !sessionID) return null;

    const title = plain(
      textOf(
        item.title ||
          item.name ||
          item.label ||
          (form && (form.title || form.name)) ||
          item.question ||
          item.prompt,
      ),
      140,
    );
    const message = plain(
      textOf(
        item.message ||
          item.description ||
          item.question ||
          item.prompt ||
          (form && (form.message || form.description)),
      ),
      MAX_DETAIL,
    );

    return { id, sessionID, title, message };
  }

  function stripMarkup(text) {
    return collapse(
      String(text == null ? '' : text)
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`[^`]*`/g, ' ')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/https?:\/\/\S+/gi, ' a link ')
        .replace(/www\.\S+/gi, ' a link '),
    );
  }

  function messageText(message) {
    if (!message || typeof message !== 'object') return '';
    const info = message.info && typeof message.info === 'object' ? message.info : null;
    const assistant =
      message.type === 'assistant' ||
      message.role === 'assistant' ||
      (info && info.role === 'assistant');
    if (!assistant) return '';

    const chunks = [];
    const collect = (parts) => {
      if (!Array.isArray(parts)) return;
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        if (typeof part.text === 'string' && (part.type === 'text' || part.type === undefined)) {
          chunks.push(part.text);
        } else if (part.type === 'text' && typeof part.content === 'string') {
          chunks.push(part.content);
        }
      }
    };

    collect(message.content);
    collect(message.parts);
    if (info) collect(info.parts);
    if (typeof message.content === 'string') chunks.push(message.content);
    if (!chunks.length && typeof message.text === 'string') chunks.push(message.text);

    return stripMarkup(chunks.join('\n'));
  }

  function firstSentence(text, max = 160) {
    const clean = collapse(text);
    if (!clean) return '';
    const stop = /[.!?](?=\s|$)/.exec(clean);
    const end = stop ? stop.index + 1 : clean.length;
    return truncate(clean.slice(0, end), max);
  }

  function arrayData(body) {
    if (Array.isArray(body)) return body;
    if (!body || typeof body !== 'object') return null;
    if (Array.isArray(body.data)) return body.data;
    if (body.data && typeof body.data === 'object') return Object.values(body.data);
    return null;
  }

  function activeIds(body) {
    if (!body || typeof body !== 'object') return null;
    const data = body.data !== undefined ? body.data : body;
    if (Array.isArray(data)) {
      return data
        .map((item) => idOf(typeof item === 'string' ? item : item && (item.id || item.sessionID)))
        .filter(Boolean);
    }
    if (!data || typeof data !== 'object') return null;
    return Object.keys(data).filter((id) => Boolean(data[id]));
  }

  function failedSession(session) {
    if (!session) return false;
    const outcome =
      session.outcome !== undefined ? session.outcome : session.info && session.info.outcome;
    const text =
      typeof outcome === 'string'
        ? outcome
        : outcome && typeof outcome === 'object'
          ? textOf(outcome.type || outcome.kind || outcome.message)
          : '';
    return /\b(error|failed|failure|timeout)\b/i.test(text);
  }

  function emptySnapshot() {
    return { permissions: new Map(), forms: new Map(), active: new Set() };
  }

  function create(env) {
    const read = env && typeof env.get === 'function' ? env.get.bind(env) : null;

    let running = false;
    let epoch = 0;
    let stream = null;
    let debounceTimer = null;
    let safetyTimer = null;
    let pollTimer = null;
    let reconnectTimer = null;
    let healthyTimer = null;
    let backoffIndex = 0;
    let inflight = null;
    let trailing = null;
    let snapshot = emptySnapshot();
    let modeState = { mode: 'all', until: 0 };
    let lastLog = { message: '', at: 0 };

    const watched = new Set();
    const watchedAt = new Map();
    const fastChecked = new Map();
    const fastDone = new Set();
    const queue = new Map();
    const delivered = new Map();
    const gone = new Map();
    const titles = { map: new Map(), at: 0, loading: null };

    function log(scope, error) {
      try {
        const detail =
          error && typeof error.message === 'string'
            ? error.message
            : error
              ? String(error)
              : '';
        const message = scope && detail ? `${scope}: ${detail}` : scope || detail || 'failed';
        const now = Date.now();
        if (message === lastLog.message && now - lastLog.at < 20_000) return;
        lastLog = { message, at: now };
        if (globalThis.console && typeof globalThis.console.warn === 'function') {
          globalThis.console.warn(`[notifier] ${message}`);
        }
      } catch {
        // Logging must never escape a timer or stream handler.
      }
    }

    function safe(run) {
      try {
        const result = run();
        if (result && typeof result.catch === 'function') {
          result.catch((error) => log('async', error));
        }
        return result;
      } catch (error) {
        log('timer', error);
        return undefined;
      }
    }

    async function readJson(path) {
      if (!read) return FAILED;
      try {
        return await read(path);
      } catch (error) {
        log(`read ${path}`, error);
        return FAILED;
      }
    }

    function rememberTitle(id, value) {
      const title = titleText(value);
      if (id && title) titles.map.set(id, title);
    }

    function loadTitles(runEpoch) {
      const now = Date.now();
      if (titles.at && now - titles.at < TITLES_MS) return Promise.resolve();
      if (titles.loading) return titles.loading;

      const job = (async () => {
        try {
          const body = await readJson(
            '/api/session?limit=30&order=desc&parentID=null&archived=false',
          );
          if (body === FAILED || runEpoch !== epoch) return;
          const rows = arrayData(body);
          if (!rows) return;

          const next = new Map();
          for (const row of rows) {
            const id = idOf(row && row.id);
            const title =
              row && typeof row.title === 'string'
                ? titleText(row.title)
                : row && typeof row.name === 'string'
                  ? titleText(row.name)
                  : '';
            if (id && title) next.set(id, title);
          }

          titles.map = next;
          titles.at = Date.now();
        } catch (error) {
          log('titles', error);
        }
      })();

      titles.loading = job;
      job.then(() => {
        if (titles.loading === job) titles.loading = null;
      });
      return job;
    }

    function sessionLabel(id) {
      return titles.map.get(String(id)) || 'a session';
    }

    function queueNotice(notice) {
      if (!notice || !notice.key) return false;
      if (delivered.has(notice.key) || queue.has(notice.key)) return false;
      queue.set(notice.key, notice);
      return true;
    }

    function noteGone(kind, id) {
      const key = `${kind}:${id}`;
      gone.delete(key);
      gone.set(key, Date.now());
      while (gone.size > MAX_GONE) gone.delete(gone.keys().next().value);
      queue.delete(key);
    }

    function permissionDetail(item) {
      const bits = [];
      if (item.phrase) bits.push(item.phrase);
      const resources = resourceText(item.resources);
      if (resources) bits.push(resources);
      if (item.message) bits.push(item.message);
      return detailText(bits.join('. '));
    }

    function queuePermission(item, at) {
      const label = sessionLabel(item.sessionID);
      const title = sentenceCase(label);
      const say = item.phrase
        ? sayLine(`${title} wants to ${item.phrase}.`)
        : sayLine(`${title} needs your approval.`);
      const detail = permissionDetail(item);

      queueNotice({
        key: `permission:${item.id}`,
        kind: 'permission',
        priority: 1,
        sessionID: item.sessionID,
        sessionTitle: label,
        say,
        ...(detail ? { detail } : {}),
        at,
      });
    }

    function queueForm(item, at) {
      const label = sessionLabel(item.sessionID);
      const title = sentenceCase(label);
      const question = item.title.replace(/[.!?]+$/, '');
      const mark = /\?$/.test(item.title) ? '?' : '.';
      const say = question
        ? sayLine(`${title} is asking a question: ${question}${mark}`)
        : sayLine(`${title} is asking a question.`);
      const detail = detailText(
        [item.title, item.message && item.message !== item.title ? item.message : '']
          .filter(Boolean)
          .join('. '),
      );

      queueNotice({
        key: `form:${item.id}`,
        kind: 'form',
        priority: 1,
        sessionID: item.sessionID,
        sessionTitle: label,
        say,
        ...(detail ? { detail } : {}),
        at,
      });
    }

    async function newestAssistantText(sessionID) {
      const body = await readJson(
        `/api/session/${encodeURIComponent(sessionID)}/message?limit=5&order=desc`,
      );
      if (body === FAILED) return '';
      const rows = arrayData(body);
      if (!rows) return '';

      for (const row of rows) {
        const text = messageText(row);
        if (text) return text;
      }
      return '';
    }

    async function newestAssistantAt(sessionID) {
      const body = await readJson(
        `/api/session/${encodeURIComponent(sessionID)}/message?limit=5&order=desc`,
      );
      if (body === FAILED) return 0;
      const rows = arrayData(body);
      if (!rows) return 0;

      let newest = 0;
      for (const row of rows) {
        const info = row && row.info && typeof row.info === 'object' ? row.info : null;
        const role = (row && row.type) || (info && info.role);
        if (role !== 'assistant') continue;
        const time = (row && row.time) || (info && info.time) || null;
        const created = Number(time && time.created) || 0;
        if (created > newest) newest = created;
      }
      return newest;
    }

    async function sessionDetail(sessionID) {
      const body = await readJson(`/api/session/${encodeURIComponent(sessionID)}`);
      if (body === FAILED) return null;
      const data = body && body.data !== undefined ? body.data : body;
      return data && typeof data === 'object' ? data : null;
    }

    function enqueueFinished(kind, entries, at) {
      if (!entries.length) return;

      if (entries.length === 1) {
        const item = entries[0];
        const title = sentenceCase(item.title);
        const say =
          kind === 'failed'
            ? sayLine(`${title} stopped with an error.`)
            : item.gist
              ? sayLine(`${title} finished: ${item.gist}`)
              : sayLine(`${title} finished.`);

        queueNotice({
          key: `${kind}:${item.id}`,
          kind,
          priority: 2,
          sessionID: item.id,
          sessionTitle: item.title,
          say,
          ...(item.gist ? { detail: item.gist } : {}),
          at,
        });
        return;
      }

      const ids = entries.map((entry) => entry.id);
      const keys = ids.map((id) => `${kind}:${id}`);
      const names = [];
      for (const entry of entries) {
        if (entry.title !== 'a session' && !names.includes(entry.title)) names.push(entry.title);
      }

      const count = entries.length;
      const sessions = count === 1 ? 'session' : 'sessions';
      const verb = kind === 'failed' ? 'stopped with errors' : 'finished';
      const say = sayLine(
        `${countWord(count)} ${sessions} ${verb}${names.length ? `: ${speakList(names, 3)}` : ''}.`,
      );
      const details = entries.map((entry) => entry.gist).filter(Boolean);

      queueNotice({
        key: `${kind}:${ids.slice().sort().join('|')}`,
        kind,
        priority: 2,
        sessionID: ids[0],
        sessionTitle: names.join(', ') || 'a session',
        say,
        ...(details.length ? { detail: truncate(details.join(' '), MAX_DETAIL) } : {}),
        at,
        count,
        keys,
      });
    }

    async function collectFinished(ids, runEpoch, at) {
      const results = await Promise.all(
        ids.map(async (sessionID) => {
          const [text, session] = await Promise.all([
            newestAssistantText(sessionID),
            sessionDetail(sessionID),
          ]);
          return { sessionID, text, session };
        }),
      );
      if (!running || runEpoch !== epoch) return;

      const finished = [];
      const failed = [];
      for (const result of results) {
        const session = result.session;
        if (session && typeof session.title === 'string') {
          rememberTitle(result.sessionID, session.title);
        }
        const entry = {
          id: result.sessionID,
          title: sessionLabel(result.sessionID),
          gist: firstSentence(result.text, 160),
        };
        if (failedSession(session)) failed.push(entry);
        else finished.push(entry);
      }

      enqueueFinished('finished', finished, at);
      enqueueFinished('failed', failed, at);
    }

    async function runReconcile(runEpoch) {
      if (!running || runEpoch !== epoch) return;

      const wanted = [...watched];
      const at = Date.now();
      const titleJob = loadTitles(runEpoch);
      const permissionJob = readJson('/api/permission/request');
      const activeJob = readJson('/api/session/active');
      const formJobs = wanted.map(async (sessionID) => ({
        sessionID,
        body: await readJson(`/api/session/${encodeURIComponent(sessionID)}/form`),
      }));

      const [, permissionBody, activeBody, ...formResults] = await Promise.all([
        titleJob,
        permissionJob,
        activeJob,
        ...formJobs,
      ]);
      if (!running || runEpoch !== epoch) return;

      const permissionList = permissionBody === FAILED ? null : arrayData(permissionBody);
      const activeList = activeBody === FAILED ? null : activeIds(activeBody);

      if (permissionList) {
        const next = new Map();
        for (const raw of permissionList) {
          const item = normalizePermission(raw);
          if (!item) continue;
          next.set(item.id, item);
        }

        for (const [id, item] of next) {
          if (!snapshot.permissions.has(id)) queuePermission(item, at);
        }
        for (const [id] of snapshot.permissions) {
          if (!next.has(id)) noteGone('permission', id);
        }
        snapshot.permissions = next;
      }

      const nextForms = new Map();
      const readSessions = new Set();
      for (const result of formResults) {
        if (!result || !watched.has(result.sessionID) || result.body === FAILED) continue;
        const rows = arrayData(result.body);
        if (!rows) continue;

        readSessions.add(result.sessionID);
        for (const raw of rows) {
          const item = normalizeForm(raw, result.sessionID);
          if (!item || !watched.has(item.sessionID)) continue;
          nextForms.set(item.id, item);
        }
      }
      for (const [id, item] of snapshot.forms) {
        if (!watched.has(item.sessionID)) continue;
        if (readSessions.has(item.sessionID)) continue;
        nextForms.set(id, item);
      }

      for (const [id, item] of nextForms) {
        if (!snapshot.forms.has(id)) queueForm(item, at);
      }
      for (const [id] of snapshot.forms) {
        if (!nextForms.has(id)) noteGone('form', id);
      }
      snapshot.forms = nextForms;

      if (activeList) {
        const current = new Set();
        for (const id of activeList) {
          if (watched.has(id)) current.add(id);
        }

        const finished = [];
        for (const id of snapshot.active) {
          if (!watched.has(id)) continue;
          if (!current.has(id)) finished.push(id);
        }

        const quiet = [];
        const quietNow = Date.now();
        for (const id of watched) {
          if (current.has(id) || snapshot.active.has(id) || fastDone.has(id)) continue;
          const since = watchedAt.get(id) || 0;
          if (!since || quietNow - since > 30_000) continue;
          if (quietNow - (fastChecked.get(id) || 0) < 2000) continue;
          quiet.push(id);
        }

        snapshot.active = current;

        if (quiet.length) {
          const fresh = [];
          await Promise.all(
            quiet.map(async (id) => {
              fastChecked.set(id, Date.now());
              const newest = await newestAssistantAt(id);
              if (newest && newest > (watchedAt.get(id) || 0)) {
                fastDone.add(id);
                fresh.push(id);
              }
            }),
          );
          if (fresh.length) await collectFinished(fresh, runEpoch, at);
        }

        if (finished.length) await collectFinished(finished, runEpoch, at);
      }
    }

    function reconcile() {
      if (!running) return Promise.resolve();
      if (inflight) {
        if (!trailing) {
          trailing = inflight.then(() => {
            trailing = null;
            return reconcile();
          });
        }
        return trailing;
      }

      const runEpoch = epoch;
      const job = (async () => {
        try {
          await runReconcile(runEpoch);
        } catch (error) {
          log('reconcile', error);
        }
      })();

      inflight = job;
      job
        .finally(() => {
          if (inflight === job) inflight = null;
        })
        .catch(() => {});

      return job;
    }

    function scheduleReconcile(delay = DEBOUNCE_MS) {
      if (!running) return;
      if (debounceTimer) window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        safe(() => reconcile());
      }, delay);
    }

    function hintType(type) {
      if (!type) return false;
      if (/delta/i.test(type) || QUIET_EVENT.test(type)) return false;
      if (EVENT_HINTS.has(type)) return true;
      if (type.startsWith('session.inbox.')) return true;
      return type.startsWith('session.') && TRANSITION_EVENT.test(type);
    }

    function handleEvent(typeHint, raw) {
      let payload = null;
      if (typeof raw === 'string' && raw) {
        try {
          payload = JSON.parse(raw);
        } catch {
          payload = null;
        }
      }

      const hinted =
        typeof typeHint === 'string' && typeHint && typeHint !== 'message' ? typeHint : '';
      const type =
        hinted ||
        (payload && typeof payload.type === 'string' ? payload.type : '') ||
        (payload && typeof payload.event === 'string' ? payload.event : '');

      if (hintType(type)) scheduleReconcile();
    }

    function clearTimer(handle, interval) {
      if (!handle) return;
      if (interval) window.clearInterval(handle);
      else window.clearTimeout(handle);
    }

    function clearTimers() {
      clearTimer(debounceTimer, false);
      debounceTimer = null;
      clearTimer(safetyTimer, true);
      safetyTimer = null;
      clearTimer(pollTimer, true);
      pollTimer = null;
      clearTimer(reconnectTimer, false);
      reconnectTimer = null;
      clearTimer(healthyTimer, false);
      healthyTimer = null;
    }

    function closeStream() {
      const source = stream;
      stream = null;
      if (!source) return;
      try {
        source.close();
      } catch {
        // A closed stream needs no cleanup.
      }
    }

    function startPolling() {
      if (!running || pollTimer) return;
      pollTimer = window.setInterval(() => safe(() => reconcile()), POLL_MS);
      safe(() => reconcile());
    }

    function stopPolling() {
      clearTimer(pollTimer, true);
      pollTimer = null;
    }

    function scheduleReconnect() {
      if (!running || reconnectTimer) return;
      const wait = BACKOFF_MS[Math.min(backoffIndex, BACKOFF_MS.length - 1)];
      backoffIndex = Math.min(backoffIndex + 1, BACKOFF_MS.length - 1);
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        safe(openStream);
      }, wait);
    }

    function markHealthy(source) {
      clearTimer(healthyTimer, false);
      healthyTimer = window.setTimeout(() => {
        safe(() => {
          healthyTimer = null;
          if (!running || stream !== source) return;
          backoffIndex = 0;
          stopPolling();
        });
      }, HEALTHY_MS);
    }

    function dropStream(source) {
      if (stream !== source) return;
      stream = null;
      clearTimer(healthyTimer, false);
      healthyTimer = null;
      try {
        source.close();
      } catch {
        // The reconnect below still applies.
      }
      log('event stream disconnected');
      startPolling();
      scheduleReconnect();
    }

    function openStream() {
      if (!running || stream) return;
      if (typeof EventSource !== 'function') {
        startPolling();
        return;
      }

      let source;
      try {
        source = new EventSource('/api/event');
      } catch (error) {
        log('event stream', error);
        startPolling();
        scheduleReconnect();
        return;
      }

      stream = source;
      source.onopen = () =>
        safe(() => {
          if (!running || stream !== source) return;
          markHealthy(source);
        });
      source.onerror = () =>
        safe(() => {
          if (!running || stream !== source) return;
          dropStream(source);
        });
      source.onmessage = (event) =>
        safe(() => {
          if (!running || stream !== source) return;
          handleEvent('', event && event.data);
        });

      if (typeof source.addEventListener === 'function') {
        for (const name of NAMED_EVENTS) {
          source.addEventListener(name, (event) =>
            safe(() => {
              if (!running || stream !== source) return;
              handleEvent(name, event && event.data);
            }),
          );
        }
      }
    }

    function activeMode() {
      if (modeState.until && Date.now() >= modeState.until) {
        modeState = { mode: 'all', until: 0 };
      }
      return modeState.mode;
    }

    function watch(sessionID) {
      const id = idOf(sessionID);
      if (!id || watched.has(id)) return;
      watched.add(id);
      watchedAt.set(id, Date.now());
      if (running) scheduleReconcile();
    }

    function start() {
      if (running) return;
      closeStream();
      clearTimers();
      running = true;
      epoch += 1;
      snapshot = emptySnapshot();
      titles.map.clear();
      titles.at = 0;
      titles.loading = null;
      backoffIndex = 0;
      inflight = null;
      trailing = null;

      safe(openStream);
      safetyTimer = window.setInterval(() => safe(() => reconcile()), SAFETY_MS);
      safe(() => reconcile());
    }

    function stop() {
      running = false;
      epoch += 1;
      closeStream();
      clearTimers();
      snapshot = emptySnapshot();
      watched.clear();
      watchedAt.clear();
      fastChecked.clear();
      fastDone.clear();
      gone.clear();
      titles.map.clear();
      titles.at = 0;
      titles.loading = null;
      backoffIndex = 0;
      inflight = null;
      trailing = null;
    }

    function setMode(nextMode, minutes) {
      const selected = nextMode === 'blocking_only' || nextMode === 'off' ? nextMode : 'all';
      const span = Number(minutes);
      modeState = {
        mode: selected,
        until: Number.isFinite(span) && span > 0 ? Date.now() + span * 60_000 : 0,
      };
    }

    function sortedQueue() {
      return [...queue.values()].sort(
        (left, right) => left.priority - right.priority || left.at - right.at,
      );
    }

    function combine(notices) {
      const first = notices[0];
      const keys = [];
      const ids = [];
      const names = [];
      const details = [];
      let count = 0;
      let at = Infinity;

      for (const notice of notices) {
        count += notice.count || 1;
        if (
          notice.sessionTitle &&
          notice.sessionTitle !== 'a session' &&
          !names.includes(notice.sessionTitle)
        ) {
          names.push(notice.sessionTitle);
        }
        if (notice.detail) details.push(notice.detail);

        const own = Array.isArray(notice.keys) ? notice.keys : [notice.key];
        keys.push(...own);
        for (const key of own) {
          const prefix = `${notice.kind}:`;
          const id = key.startsWith(prefix) ? key.slice(prefix.length) : notice.sessionID;
          if (id) ids.push(...id.split('|'));
        }
        at = Math.min(at, notice.at || Date.now());
      }

      const uniqueIds = [...new Set(ids.filter(Boolean))];
      const sessions = count === 1 ? 'session' : 'sessions';
      const verb =
        first.kind === 'failed'
          ? count === 1
            ? 'stopped with an error'
            : 'stopped with errors'
          : 'finished';
      const say = sayLine(
        `${countWord(count)} ${sessions} ${verb}${names.length ? `: ${speakList(names, 3)}` : ''}.`,
      );

      return {
        key: `${first.kind}:${uniqueIds.length ? uniqueIds.sort().join('|') : keys.slice().sort().join('|')}`,
        kind: first.kind,
        priority: 2,
        sessionID: first.sessionID,
        sessionTitle: names.join(', ') || first.sessionTitle,
        say,
        ...(details.length ? { detail: truncate(details.join(' '), MAX_DETAIL) } : {}),
        at: Number.isFinite(at) ? at : Date.now(),
        count,
        keys,
      };
    }

    function take() {
      const current = activeMode();
      if (current === 'off') return null;

      const ordered = sortedQueue();
      const allowed = (notice) => current === 'all' || notice.priority === 1;
      const first = ordered.find(allowed);
      if (!first) return null;
      if (first.priority !== 2) return first;

      const sameKind = ordered.filter(
        (notice) => allowed(notice) && notice.priority === 2 && notice.kind === first.kind,
      );
      return sameKind.length > 1 ? combine(sameKind) : first;
    }

    function consume(notice) {
      if (!notice) return;
      const key = typeof notice === 'string' ? notice : notice.key;
      if (typeof key !== 'string' || !key) return;

      delivered.delete(key);
      delivered.set(key, Date.now());
      queue.delete(key);

      if (Array.isArray(notice.keys)) {
        for (const child of notice.keys) {
          if (typeof child !== 'string' || !child) continue;
          delivered.delete(child);
          delivered.set(child, Date.now());
          queue.delete(child);
        }
      }

      while (delivered.size > MAX_DELIVERED) {
        delivered.delete(delivered.keys().next().value);
      }
    }

    function counts() {
      let blocking = 0;
      let finished = 0;
      for (const notice of queue.values()) {
        if (notice.priority === 1) blocking += 1;
        else if (notice.priority === 2) finished += 1;
      }
      return { blocking, finished };
    }

    function summary() {
      const blocking = new Set();
      let finished = 0;
      let failed = 0;

      for (const notice of queue.values()) {
        if (notice.priority === 1) {
          blocking.add(notice.sessionID || notice.key);
          continue;
        }
        if (notice.priority !== 2) continue;
        const count = notice.count || 1;
        if (notice.kind === 'failed') failed += count;
        else finished += count;
      }

      if (blocking.size) {
        return `${countWord(blocking.size)} ${
          blocking.size === 1 ? 'session needs' : 'sessions need'
        } you.`;
      }
      if (finished && failed) {
        return `${countWord(finished)} ${
          finished === 1 ? 'session' : 'sessions'
        } finished and ${countWord(failed, true)} stopped with ${
          failed === 1 ? 'an error' : 'errors'
        }.`;
      }
      if (finished) {
        return `${countWord(finished)} ${
          finished === 1 ? 'session finished' : 'sessions finished'
        }.`;
      }
      if (failed) {
        return `${countWord(failed)} ${
          failed === 1 ? 'session stopped with an error' : 'sessions stopped with errors'
        }.`;
      }
      return '';
    }

    return {
      start,
      stop,
      watch,
      setMode,
      mode: activeMode,
      take,
      consume,
      counts,
      summary,
      reconcile,
    };
  }

  window.VoiceNotifier = { create };
})();
