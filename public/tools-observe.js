'use strict';

// Observe-only voice tools: browse sessions, status, replies, changes, and options.
(() => {
  const VC = window.VoiceCore;
  const CHUNK = 3_000;
  const CURSOR_TTL = 10 * 60_000;
  const WAIT_TTL = 10 * 60_000;
  const MAX_FETCH_SESSIONS = 30;

  const replyCursors = new Map();
  const waitMarks = new Map();

  const ACTION_PHRASES = new Map([
    ['bash', 'run a shell command'],
    ['shell', 'run a shell command'],
    ['run', 'run a command'],
    ['edit', 'edit a file'],
    ['write', 'edit a file'],
    ['patch', 'apply a patch'],
    ['read', 'read a file'],
    ['list', 'list files'],
    ['grep', 'search files'],
    ['glob', 'search files'],
    ['webfetch', 'fetch a web page'],
    ['fetch', 'fetch a web page'],
    ['websearch', 'search the web'],
    ['task', 'start a subagent'],
    ['subagent', 'start a subagent'],
    ['external directory', 'use a folder outside the project'],
    ['skill', 'use a skill'],
    ['question', 'ask you a question'],
    ['lsp', 'use a language tool'],
    ['mcp', 'use an external tool'],
    ['browser', 'use a browser'],
    ['todo', 'update the task list'],
  ]);

  const LOW_RISK_ACTIONS = new Set([
    'read',
    'list',
    'grep',
    'glob',
    'fetch',
    'webfetch',
    'websearch',
    'search',
    'view',
    'cat',
  ]);

  const DEFINITIONS = [
    {
      type: 'function',
      name: 'find_sessions',
      description:
        'Find recent top-level sessions, optionally filtered by fuzzy title or project words. Returns refs for follow-up tools.',
      tier: 'core',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Fuzzy words from a session title or project. Omit to list recent sessions.',
          },
          only_active: {
            type: 'boolean',
            description: 'Only sessions that are currently working.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 30,
            description: 'How many sessions to return. Defaults to 8.',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'status',
      description:
        'Check what is running and what is waiting on the user, for all sessions or one session. Includes the top pending permission or form in full.',
      tier: 'core',
      parameters: {
        type: 'object',
        properties: {
          session: {
            type: 'string',
            description: 'A session ref, title, or project. Omit or say all for an overview.',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'read_reply',
      description:
        'Read the newest assistant reply from a session. Use detail more to continue a full read.',
      tier: 'core',
      parameters: {
        type: 'object',
        properties: {
          session: {
            type: 'string',
            description: 'A session ref, title, or project. Omit for the focused session.',
          },
          detail: {
            type: 'string',
            enum: ['brief', 'full', 'more'],
            description: 'Brief is the newest two sentences. Full and more read a longer reply. Defaults to brief.',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'summarize_changes',
      description:
        'Summarize files changed in the last turn or the whole project. Returns counts and file names, never diffs.',
      tier: 'core',
      parameters: {
        type: 'object',
        properties: {
          session: {
            type: 'string',
            description: 'A session ref, title, or project. Omit for the focused session.',
          },
          scope: {
            type: 'string',
            enum: ['last_turn', 'project'],
            description: 'Last turn reads the session diff. Project reads VCS status. Defaults to last_turn.',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'ask_session',
      description:
        'Ask a session a short read-only question and get its spoken-style answer. This can take a few seconds.',
      tier: 'extended',
      parameters: {
        type: 'object',
        properties: {
          session: {
            type: 'string',
            description: 'A session ref, title, or project. Omit for the focused session.',
          },
          question: {
            type: 'string',
            description: 'The question to ask the session agent.',
          },
        },
        required: ['question'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'list_options',
      description:
        'List available agents, models, commands, or projects. Returns names, with ids kept for follow-up tools.',
      tier: 'extended',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['agents', 'models', 'commands', 'projects'],
            description: 'Which kind of option to list.',
          },
          query: {
            type: 'string',
            description: 'Fuzzy words to filter the names.',
          },
        },
        required: ['kind'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'wait_for',
      description:
        'Wait up to twenty seconds for a session to finish or ask for approval. Use at most once per user turn.',
      tier: 'extended',
      parameters: {
        type: 'object',
        properties: {
          session: {
            type: 'string',
            description: 'A session ref, title, or project. Omit for the focused session.',
          },
          seconds: {
            type: 'integer',
            minimum: 5,
            maximum: 20,
            description: 'How long to wait. Defaults to 15 seconds.',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
  ];

  function clampInteger(value, min, max, fallback) {
    const number = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(number)));
  }

  function bodyData(body) {
    if (
      body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      Object.prototype.hasOwnProperty.call(body, 'data')
    ) {
      return body.data;
    }
    return body;
  }

  function listData(body) {
    const data = bodyData(body);
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object') return [];
    const keys = [
      'data',
      'items',
      'files',
      'sessions',
      'messages',
      'permissions',
      'forms',
      'projects',
    ];
    for (const key of keys) {
      if (Array.isArray(data[key])) return data[key];
    }
    return [];
  }

  function sessionRow(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' ? raw.id : '';
    if (!id) return null;

    const time = raw.time && typeof raw.time === 'object' ? raw.time : {};
    const directory =
      (raw.location && typeof raw.location.directory === 'string' && raw.location.directory) ||
      (typeof raw.directory === 'string' ? raw.directory : '');
    const busy = Boolean(raw.busy) || (Number(time.busy) > 0 && (!time.idle || Number(time.busy) > Number(time.idle)));

    return {
      id,
      title:
        typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : 'Untitled session',
      directory,
      project: projectName(directory),
      updated:
        Number(time.updated) || Number(raw.updated) || Number(time.idle) || Number(time.created) || 0,
      busy,
      outcome: typeof raw.outcome === 'string' ? raw.outcome : '',
    };
  }

  function envSessions(env) {
    try {
      const list = typeof env.sessions === 'function' ? env.sessions() : [];
      return (Array.isArray(list) ? list : []).map(sessionRow).filter(Boolean);
    } catch {
      return [];
    }
  }

  async function fetchSessions(env) {
    const body = await env.get(
      `/api/session?limit=${MAX_FETCH_SESSIONS}&order=desc&parentID=null&archived=false`,
    );
    return listData(body).map(sessionRow).filter(Boolean);
  }

  async function fetchSession(env, id) {
    const body = await env.get(`/api/session/${encodeURIComponent(id)}`);
    return sessionRow(bodyData(body));
  }

  function activeSet(body) {
    const data = bodyData(body);
    if (Array.isArray(data)) {
      return new Set(
        data
          .map((row) =>
            typeof row === 'string' ? row : row && (row.id || row.sessionID),
          )
          .filter(Boolean),
      );
    }
    if (!data || typeof data !== 'object') return new Set();
    return new Set(Object.keys(data).filter((id) => Boolean(data[id])));
  }

  async function activeIds(env) {
    return activeSet(await env.get('/api/session/active'));
  }

  function busySet(rows) {
    return new Set((rows || []).filter((row) => row && row.busy).map((row) => row.id));
  }

  async function getPermissions(env, id) {
    const path = id
      ? `/api/session/${encodeURIComponent(id)}/permission`
      : '/api/permission/request';
    return listData(await env.get(path)).filter((item) => item && typeof item === 'object');
  }

  async function getForms(env, id) {
    const body = await env.get(`/api/session/${encodeURIComponent(id)}/form`);
    return listData(body).filter(isPendingForm);
  }

  async function getInbox(env, id) {
    return listData(await env.get(`/api/session/${encodeURIComponent(id)}/inbox`));
  }

  function isPendingForm(form) {
    if (!form || typeof form !== 'object') return false;
    return !form.state || !form.state.status || form.state.status === 'pending';
  }

  function nowOf(env) {
    const value = env && typeof env.now === 'function' ? Number(env.now()) : Date.now();
    return Number.isFinite(value) && value > 0 ? value : Date.now();
  }

  function currentOf(env) {
    try {
      return typeof env.currentId === 'function' ? env.currentId() : '';
    } catch {
      return '';
    }
  }

  function plainSpeech(text, max = 200) {
    const clean = VC.stripCode(String(text == null ? '' : text))
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/gi, 'a link')
      .replace(/\b(?:ses|per|frm|msg)_[A-Za-z0-9]+\b/g, 'a session')
      .replace(
        /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
        'a session',
      )
      .replace(/[`*_#>|~\[\]]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return VC.truncate(clean, max);
  }

  function projectName(directory) {
    if (typeof directory !== 'string' || !directory) return '';
    const trimmed = directory.replace(/[\\/]+$/, '');
    const base = VC.speakPath(trimmed);
    if (/^session-[0-9a-f-]{8,}$/i.test(base)) {
      return VC.speakPath(trimmed.replace(/[\\/][^\\/]+$/, ''));
    }
    return base;
  }

  function inlineName(text, max = 60) {
    return plainSpeech(text, max)
      .replace(/[.!?,;:]+$/, '')
      .trim();
  }

  function sessionSpeech(row, max = 60) {
    return inlineName(row && row.title, max) || 'Untitled session';
  }

  function asSentence(text) {
    const clean = VC.collapse(text);
    if (!clean) return '';
    return /[.!?]["')\]]?$/.test(clean) ? clean : `${clean}.`;
  }

  function firstSentences(text, count = 2, max = 300) {
    const clean = VC.collapse(text);
    if (!clean) return '';
    const parts = clean.match(/[^.!?]+[.!?]+(?:["')\]]+)?|[^.!?]+$/g) || [clean];
    let out = '';
    let remaining = count;
    for (const part of parts) {
      const next = VC.collapse(`${out} ${part}`);
      if (out && next.length > max) break;
      out = next;
      remaining -= 1;
      if (remaining <= 0) break;
    }
    return VC.truncate(out || clean, max);
  }

  function matchesQuery(value, query) {
    const wanted = VC.normalize(query);
    if (!wanted) return true;
    const haystack = VC.normalize(value);
    if (!haystack) return false;
    if (haystack.includes(wanted)) return true;
    const parts = wanted.split(' ').filter(Boolean);
    if (!parts.length) return true;
    let hits = 0;
    for (const part of parts) {
      if (haystack.includes(part)) hits += 1;
    }
    return hits > 0 && hits >= Math.ceil(parts.length * 0.6);
  }

  function registerSession(env, refs, id) {
    const ref = env.refs.add('s', id);
    refs[ref] = id;
    return ref;
  }

  function sessionView(row, ref, working, now, currentId) {
    const view = {
      ref,
      title: row.title,
      project: row.project,
      status: working ? 'working' : 'idle',
      updated: row.updated ? VC.relative(row.updated, now) : '',
    };
    if (currentId && row.id === currentId) view.current = true;
    return view;
  }

  function titleOf(cache, id) {
    const row = id ? cache.get(id) : null;
    return row ? row.title : 'A session';
  }

  async function ensureSessions(env, cache, ids) {
    const missing = [...new Set(ids)]
      .filter((id) => typeof id === 'string' && id && !cache.has(id))
      .slice(0, 12);
    if (!missing.length) return;
    const rows = await Promise.all(missing.map((id) => fetchSession(env, id).catch(() => null)));
    for (const row of rows) {
      if (row && row.id) cache.set(row.id, row);
    }
  }

  function okWith(say, refs, extra) {
    const payload = extra && typeof extra === 'object' ? { ...extra } : {};
    if (refs && Object.keys(refs).length) payload.refs = refs;
    return VC.ok(say, payload);
  }

  function failWith(say, refs, extra) {
    const payload = extra && typeof extra === 'object' ? { ...extra } : {};
    if (refs && Object.keys(refs).length) payload.refs = refs;
    return VC.fail(say, payload);
  }

  function errorSay(error, fallback = 'I could not reach OpenCode just now.') {
    const message =
      error && typeof error.message === 'string' ? plainSpeech(error.message, 160) : '';
    return message || fallback;
  }

  function choiceFailure(env, result) {
    const refs = {};
    const options = (result.choice || []).map((session) => {
      const row = sessionRow(session) || {
        id: session && session.id,
        title: 'Untitled session',
        project: '',
        busy: Boolean(session && session.busy),
      };
      const ref = env.refs.add('s', row.id);
      refs[ref] = row.id;
      return {
        ref,
        title: row.title,
        project: row.project,
        status: row.busy ? 'working' : 'idle',
      };
    });
    return failWith(result.say || 'Which session do you mean?', refs, {
      needs: 'choice',
      options,
    });
  }

  function resolveTarget(env, input, focus) {
    const result = env.resolver.resolve(input);
    if (result && result.session) {
      if (focus && typeof env.setFocus === 'function') env.setFocus(result.session.id);
      return { session: result.session };
    }
    if (result && Array.isArray(result.choice) && result.choice.length) {
      return { failure: choiceFailure(env, result) };
    }
    return {
      failure: VC.fail(
        (result && result.say) || 'No session is selected. Which one do you mean?',
      ),
    };
  }

  function describeResource(value, directory) {
    let clean = VC.collapse(value);
    if (!clean) return '';

    if (/^https?:\/\//i.test(clean)) {
      try {
        const url = new URL(clean);
        return `a page on ${VC.prettySource(url.hostname)}`;
      } catch {
        return 'a web page';
      }
    }

    const root = typeof directory === 'string' ? directory.replace(/[\\/]+$/, '') : '';
    if (
      root &&
      (clean === root || clean.startsWith(`${root}/`) || clean.startsWith(`${root}\\`))
    ) {
      const relative = clean.slice(root.length).replace(/^[\\/]+/, '');
      if (relative) clean = relative;
    }

    if (clean.length > 120) {
      const short = plainSpeech(clean, 48);
      return short ? `a long command starting with "${short}"` : '';
    }
    const plain = plainSpeech(clean, 140);
    return plain ? `"${plain}"` : '';
  }

  function actionPhrase(action) {
    const key = VC.normalize(action || '');
    if (ACTION_PHRASES.has(key)) return ACTION_PHRASES.get(key);
    const cleaned = plainSpeech(String(action || '').replace(/_/g, ' '), 48);
    return cleaned || 'do something';
  }

  function normalizePath(value) {
    const parts = String(value || '').replace(/\\/g, '/').split('/');
    const out = [];
    for (const part of parts) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (out.length) out.pop();
        continue;
      }
      out.push(part);
    }
    return `/${out.join('/')}`;
  }

  function outsideDirectory(value, directory) {
    const text = VC.collapse(value).replace(/\bhttps?:\/\/\S+/gi, ' ');
    const matches =
      text.match(/(?:^|[\s"'`(=])((?:\.{1,2}\/|~\/|\/)[^\s"'`;|&<>)]+)/g) || [];
    const base = directory ? normalizePath(directory) : '';

    for (const match of matches) {
      const path = match.replace(/^[\s"'`(=]+/, '');
      if (path.startsWith('~')) return true;
      if (path.startsWith('../') || path.includes('/../')) return true;
      if (path.startsWith('/')) {
        if (!base) continue;
        const normalized = normalizePath(path);
        if (normalized !== base && !normalized.startsWith(`${base}/`)) return true;
      }
    }
    return false;
  }

  function permissionRisk(resource, action, directory) {
    const values = (Array.isArray(resource) ? resource : [resource])
      .filter((value) => typeof value === 'string')
      .map(VC.collapse)
      .filter(Boolean);
    const text = values.join(' ');

    const highPatterns = [
      /rm\s+-[a-z]*r/i,
      /git\s+(?:push|reset\s+--hard|clean|checkout\s+--)/i,
      /\bsudo\b/i,
      /curl[^|]*\|\s*(?:ba)?sh/i,
      /chmod\s+-R/i,
      /drop\s+table/i,
      /--force\b/i,
      /\.env\b/i,
      /id_rsa/i,
      /credentials/i,
    ];
    if (highPatterns.some((pattern) => pattern.test(text))) return 'high';
    if (values.some((value) => outsideDirectory(value, directory))) return 'high';

    const key = VC.normalize(action || '');
    if (LOW_RISK_ACTIONS.has(key)) return 'low';
    return 'medium';
  }

  function renderPermission(request, directory) {
    const action = typeof request.action === 'string' ? request.action : '';
    const metadata = request.metadata && typeof request.metadata === 'object' ? request.metadata : {};
    const root =
      directory ||
      (typeof metadata.directory === 'string' ? metadata.directory : '');
    const resources = Array.isArray(request.resources) ? request.resources : [];
    const targets = resources
      .filter((value) => typeof value === 'string' && value.trim())
      .slice(0, 2)
      .map((value) => describeResource(value, root))
      .filter(Boolean);

    let say = `wants to ${actionPhrase(action)}`;
    if (targets.length) say += `: ${targets.join(' and ')}`;

    const project = root ? inlineName(projectName(root), 40) : '';
    if (project && !VC.normalize(say).includes(VC.normalize(project))) say += ` in ${project}`;

    const rawMessage = typeof request.message === 'string' ? VC.collapse(request.message) : '';
    const message =
      rawMessage && rawMessage.length <= 120
        ? plainSpeech(rawMessage, 120)
            .replace(/[.!?]+/g, ', ')
            .replace(/(?:,\s*)+$/, '')
            .trim()
        : '';

    const risk = permissionRisk(resources, action, root);
    if (risk === 'high') say += ', which looks risky';
    if (message) say += `, and says: ${message}`;
    return { say: VC.truncate(say, 210), risk };
  }

  function formQuestion(form) {
    const clause = (value, max) =>
      plainSpeech(value, max)
        .replace(/[.!?]+\s+/g, ', ')
        .replace(/[.!?]+$/, '')
        .trim();

    const title = clause(form && form.title, 100) || 'a question';
    const fields = (Array.isArray(form && form.fields) ? form.fields : []).filter(
      (field) => field && field.hidden !== true,
    );
    const first = fields.find(
      (field) => typeof field.title === 'string' && VC.collapse(field.title),
    );

    let question = title;
    if (first) {
      const label = clause(first.title, 80);
      if (label && VC.normalize(label) !== VC.normalize(title)) question += `, ${label}`;
    }
    if (first && Array.isArray(first.options) && first.options.length) {
      const options = first.options
        .map((option) => plainSpeech(option && (option.label || option.value), 40))
        .filter(Boolean);
      if (options.length) question += `, options: ${VC.speakList(options, 3)}`;
    }
    if (fields.length > 1) {
      question += `, plus ${fields.length - 1} more ${fields.length === 2 ? 'field' : 'fields'}`;
    }
    return VC.truncate(question, 190);
  }

  function renderForm(form) {
    return `is asking: ${formQuestion(form)}`;
  }

  function blockerRank(blocker) {
    if (blocker.risk === 'high') return 0;
    return blocker.kind === 'permission' ? 1 : 2;
  }

  function watchedIds(env) {
    const notifier = env.notifier;
    if (!notifier) return [];
    const found = new Set();

    const collect = (value) => {
      if (!value) return;
      if (typeof value === 'string') {
        found.add(value);
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) collect(item);
        return;
      }
      if (value instanceof Set) {
        for (const item of value) collect(item);
        return;
      }
      if (typeof value !== 'object') return;
      for (const key of ['id', 'sessionID', 'sessionId']) {
        if (typeof value[key] === 'string') found.add(value[key]);
      }
      for (const key of ['sessions', 'watched', 'items', 'list']) {
        if (value[key] !== value) collect(value[key]);
      }
    };

    for (const key of ['watched', 'sessions', 'ids', 'watchedIds']) {
      const value = notifier[key];
      try {
        if (typeof value === 'function') collect(value.call(notifier));
        else if (value) collect(value);
      } catch {
        // A notifier that cannot report its watch list is optional for status.
      }
    }
    return [...found];
  }

  function overviewSay(activeRows, blockers) {
    const activeCount = activeRows.length;
    const activeNames = activeRows
      .map((row) => sessionSpeech(row, 55))
      .filter(Boolean);
    const activeLine = activeCount
      ? `${activeCount} ${activeCount === 1 ? 'session is' : 'sessions are'} working: ${VC.speakList(activeNames, 3)}.`
      : 'No session is working right now.';

    if (!blockers.length) return `${activeLine} Nothing is waiting on you.`;

    const top = blockers[0];
    const waiting =
      blockers.length === 1 ? 'One is waiting on you' : `${blockers.length} are waiting on you`;
    const topLine = asSentence(`${inlineName(top.session, 55) || 'A session'} ${top.say}`);
    const question = top.kind === 'permission' ? 'Approve or reject?' : 'Answer it?';
    let say = `${activeLine} ${waiting}: ${topLine} ${question}`;

    if (say.length > 340) {
      const summary = activeCount
        ? `${activeCount} ${activeCount === 1 ? 'session is' : 'sessions are'} working.`
        : 'Nothing is running.';
      say = `${summary} ${waiting}: ${topLine} ${question}`;
    }

    return say;
  }

  async function findSessions(args, env) {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const onlyActive = args.only_active === true || args.only_active === 'true';
    const limit = clampInteger(args.limit, 1, 30, 8);

    const [sessionsResult, activeResult] = await Promise.allSettled([
      fetchSessions(env),
      activeIds(env),
    ]);
    if (sessionsResult.status === 'rejected') {
      return VC.fail(errorSay(sessionsResult.reason, 'I could not list sessions.'));
    }

    const sessions = sessionsResult.value;
    const active =
      activeResult.status === 'fulfilled' ? activeResult.value : busySet(sessions);

    let rows = sessions;
    if (query) {
      rows = rows.filter((row) =>
        matchesQuery(`${row.title} ${row.project} ${row.directory}`, query),
      );
    }
    if (onlyActive) rows = rows.filter((row) => active.has(row.id));

    const total = rows.length;
    const shown = rows.slice(0, limit);
    const refs = {};
    const now = nowOf(env);
    const currentId = currentOf(env);
    const items = shown.map((row) => {
      const working = active.has(row.id) || row.busy;
      const ref = registerSession(env, refs, row.id);
      return sessionView(row, ref, working, now, currentId);
    });

    env.resolver.setCandidates(shown);
    const titles = shown.map((row) => sessionSpeech(row, 56)).filter(Boolean);
    const statusNames = shown
      .map((row) => {
        const working = active.has(row.id) || row.busy;
        return `${sessionSpeech(row, 56)}, ${working ? 'working' : 'idle'}`;
      })
      .filter(Boolean);

    let say;
    if (!total) {
      if (onlyActive && query) say = 'No working sessions match that.';
      else if (onlyActive) say = 'No sessions are working right now.';
      else if (query) say = 'No sessions match that.';
      else say = 'There are no recent sessions.';
    } else if (onlyActive) {
      const label = query
        ? `${total} working ${total === 1 ? 'session matches' : 'sessions match'}`
        : `${total} ${total === 1 ? 'session is' : 'sessions are'} working`;
      say = `${label}: ${VC.speakList(titles, 3)}.`;
    } else if (query) {
      say = `${total} ${total === 1 ? 'session matches' : 'sessions match'}: ${VC.speakList(statusNames, 3)}.`;
    } else {
      say = `You have ${total} recent ${total === 1 ? 'session' : 'sessions'}. Latest: ${VC.speakList(statusNames, 3)}.`;
    }

    return okWith(say, refs, {
      sessions: items,
      counts: { total, shown: items.length, active: active.size },
    });
  }

  async function statusOverview(env) {
    const cached = envSessions(env);
    const [sessionsResult, activeResult, permissionResult] = await Promise.allSettled([
      fetchSessions(env),
      activeIds(env),
      getPermissions(env),
    ]);
    if (sessionsResult.status === 'rejected' && activeResult.status === 'rejected') {
      return VC.fail(errorSay(sessionsResult.reason, 'I could not check session status.'));
    }
    if (permissionResult.status === 'rejected') {
      return VC.fail(
        errorSay(permissionResult.reason, 'I could not check what is waiting on you.'),
      );
    }

    const sessions = sessionsResult.status === 'fulfilled' ? sessionsResult.value : cached;
    const active =
      activeResult.status === 'fulfilled'
        ? activeResult.value
        : busySet([...sessions, ...cached]);
    const permissions = permissionResult.value;

    const cache = new Map();
    for (const row of [...cached, ...sessions]) cache.set(row.id, row);
    await ensureSessions(env, cache, [...active]);

    const watched = watchedIds(env);
    const formIds = [...new Set([...active, ...watched])].filter(Boolean).slice(0, 12);
    const formPairs = await Promise.all(
      formIds.map(async (id) => {
        try {
          return { id, forms: await getForms(env, id) };
        } catch {
          return { id, forms: [] };
        }
      }),
    );

    await ensureSessions(env, cache, [
      ...active,
      ...permissions.map((request) => request && request.sessionID),
      ...watched,
    ]);

    const refs = {};
    const blockers = [];

    for (const request of permissions) {
      if (!request || typeof request.id !== 'string') continue;
      const sessionId = typeof request.sessionID === 'string' ? request.sessionID : '';
      const directory = cache.get(sessionId) ? cache.get(sessionId).directory : '';
      const rendered = renderPermission(request, directory);
      const ref = env.refs.add('p', request.id);
      refs[ref] = request.id;
      blockers.push({
        kind: 'permission',
        ref,
        session: titleOf(cache, sessionId),
        say: rendered.say,
        risk: rendered.risk,
      });
    }

    for (const pair of formPairs) {
      for (const form of pair.forms) {
        if (!form || typeof form.id !== 'string') continue;
        const ref = env.refs.add('f', form.id);
        refs[ref] = form.id;
        blockers.push({
          kind: 'form',
          ref,
          session: titleOf(cache, pair.id),
          say: renderForm(form),
        });
      }
    }

    blockers.sort((a, b) => blockerRank(a) - blockerRank(b));

    const now = nowOf(env);
    const currentId = currentOf(env);
    const activeRows = [...active].map((id) => {
      return (
        cache.get(id) || {
          id,
          title: 'A session',
          directory: '',
          project: '',
          updated: 0,
          busy: true,
        }
      );
    });
    const activeOut = activeRows.map((row) => {
      const ref = registerSession(env, refs, row.id);
      return { ref, title: row.title, project: row.project };
    });

    const counts = {
      active: active.size,
      blockers: blockers.length,
      permissions: permissions.length,
      forms: blockers.filter((blocker) => blocker.kind === 'form').length,
    };

    return okWith(overviewSay(activeRows, blockers), refs, {
      active: activeOut,
      blockers,
      counts,
    });
  }

  async function statusSession(env, raw) {
    const resolved = resolveTarget(env, raw, true);
    if (resolved.failure) return resolved.failure;

    const id = resolved.session.id;
    const encoded = encodeURIComponent(id);
    let sessionBody;
    try {
      sessionBody = await env.get(`/api/session/${encoded}`);
    } catch {
      return VC.fail('That session was not found.');
    }

    const [activeBody, permissions, forms, inbox] = await Promise.all([
      env.get('/api/session/active').catch(() => null),
      getPermissions(env, id).catch(() => []),
      getForms(env, id).catch(() => []),
      getInbox(env, id).catch(() => []),
    ]);

    const row =
      sessionRow(bodyData(sessionBody)) ||
      sessionRow(resolved.session) || {
        id,
        title: 'Untitled session',
        directory: '',
        project: '',
        updated: 0,
        busy: false,
      };
    const active = activeBody ? activeSet(activeBody) : busySet([row]);
    const working = active.has(id) || row.busy;

    const refs = {};
    const ref = registerSession(env, refs, id);
    const blockers = [];

    for (const request of permissions) {
      if (!request || typeof request.id !== 'string') continue;
      const rendered = renderPermission(request, row.directory);
      const permissionRef = env.refs.add('p', request.id);
      refs[permissionRef] = request.id;
      blockers.push({
        kind: 'permission',
        ref: permissionRef,
        session: row.title,
        say: rendered.say,
        risk: rendered.risk,
      });
    }

    for (const form of forms) {
      if (!form || typeof form.id !== 'string') continue;
      const formRef = env.refs.add('f', form.id);
      refs[formRef] = form.id;
      blockers.push({ kind: 'form', ref: formRef, session: row.title, say: renderForm(form) });
    }

    blockers.sort((a, b) => blockerRank(a) - blockerRank(b));

    const now = nowOf(env);
    const view = sessionView(row, ref, working, now, currentOf(env));
    const title = sessionSpeech(row, 60);
    const updated = row.updated ? `, updated ${VC.relative(row.updated, now)}` : '';
    const parts = [asSentence(`${title} is ${working ? 'working' : 'idle'}${updated}`)];

    if (blockers.length) {
      const top = blockers[0];
      const tail = [];
      if (blockers.length > 1) {
        const more = blockers.length - 1;
        tail.push(`${more} more ${more === 1 ? 'is' : 'are'} waiting`);
      }
      if (inbox.length) {
        tail.push(`the inbox has ${inbox.length} ${inbox.length === 1 ? 'update' : 'updates'}`);
      }
      parts.push(asSentence(`It ${top.say}${tail.length ? `; ${tail.join(' and ')}` : ''}`));
      parts.push(top.kind === 'permission' ? 'Approve or reject?' : 'Answer it?');
    } else if (inbox.length) {
      parts.push(
        asSentence(
          `Its inbox has ${inbox.length} new ${inbox.length === 1 ? 'update' : 'updates'}`,
        ),
      );
    } else {
      parts.push('Nothing is waiting on you.');
    }

    return okWith(parts.join(' '), refs, {
      session: view,
      blockers,
      inbox: { count: inbox.length },
      counts: {
        permissions: permissions.length,
        forms: forms.length,
        blockers: blockers.length,
        inbox: inbox.length,
      },
    });
  }

  async function status(args, env) {
    const raw = typeof args.session === 'string' ? args.session.trim() : '';
    if (!raw || VC.normalize(raw) === 'all') return statusOverview(env);
    return statusSession(env, raw);
  }

  function messageProse(message) {
    const content = message && message.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text.trim())
      .filter(Boolean)
      .join('\n');
  }

  async function assistantTexts(env, id) {
    const body = await env.get(
      `/api/session/${encodeURIComponent(id)}/message?limit=20&order=desc`,
    );
    const messages = listData(body);
    const texts = [];
    for (const message of messages) {
      if (!message || message.type !== 'assistant') continue;
      const text = messageProse(message);
      if (text) texts.push(text);
    }
    return texts;
  }

  function pruneCursors(now = Date.now()) {
    for (const [id, state] of replyCursors.entries()) {
      if (now - state.at > CURSOR_TTL) replyCursors.delete(id);
    }
  }

  function fullReply(texts) {
    return texts
      .map((text) => VC.stripCode(text))
      .filter(Boolean)
      .join('\n\n');
  }

  function chunkReply(env, row, refs, ref, detail, text, offset, now, working) {
    const title = sessionSpeech(row, 60);
    const prefix = detail === 'more' && offset > 0 ? `${title} continues: ` : `${title} says: `;
    let end = Math.min(text.length, offset + CHUNK);
    if (end < text.length) {
      const slice = text.slice(offset, end);
      const stop = Math.max(
        slice.lastIndexOf('. '),
        slice.lastIndexOf('! '),
        slice.lastIndexOf('? '),
      );
      if (stop >= Math.floor(CHUNK * 0.5)) end = offset + stop + 1;
    }
    const chunk = text.slice(offset, end);
    const next = end;
    const remaining = Math.max(0, text.length - next);

    replyCursors.set(row.id, { text, offset: next, at: Date.now() });

    const suffix = remaining > 0 ? " There's more; say keep going." : " That's all.";
    const budget = Math.max(90, 330 - prefix.length - suffix.length);
    const snippet = firstSentences(plainSpeech(chunk, CHUNK), 2, budget);

    return okWith(`${prefix}${asSentence(snippet)}${suffix}`, refs, {
      session: sessionView(row, ref, working, now, currentOf(env)),
      detail,
      text: chunk,
      remaining,
    });
  }

  async function readReply(args, env) {
    const raw = typeof args.session === 'string' ? args.session.trim() : '';
    const resolved = resolveTarget(env, raw, Boolean(raw));
    if (resolved.failure) return resolved.failure;

    const row = sessionRow(resolved.session) || {
      id: resolved.session.id,
      title: 'Untitled session',
      directory: '',
      project: '',
      updated: 0,
      busy: Boolean(resolved.session.busy),
    };
    const detail = ['brief', 'full', 'more'].includes(args.detail) ? args.detail : 'brief';
    const refs = {};
    const ref = registerSession(env, refs, row.id);
    const now = nowOf(env);

    const [textsResult, activeResult] = await Promise.allSettled([
      assistantTexts(env, row.id),
      activeIds(env),
    ]);
    if (textsResult.status === 'rejected') {
      return VC.fail(errorSay(textsResult.reason, 'I could not read that reply.'));
    }

    const texts = textsResult.value;
    const working =
      row.busy || (activeResult.status === 'fulfilled' && activeResult.value.has(row.id));

    if (!texts.length) {
      return okWith(working ? 'No reply yet. It is still working.' : 'No reply yet.', refs, {
        session: sessionView(row, ref, working, now, currentOf(env)),
        detail,
      });
    }

    pruneCursors(now);
    const text = fullReply(texts);

    if (detail === 'brief') {
      replyCursors.set(row.id, { text, offset: 0, at: Date.now() });
      const title = sessionSpeech(row, 60);
      const snippet = firstSentences(plainSpeech(texts[0], 2_500), 2, 270);
      return okWith(`${title} says: ${asSentence(snippet)}`, refs, {
        session: sessionView(row, ref, working, now, currentOf(env)),
        detail: 'brief',
      });
    }

    if (detail === 'more') {
      const state = replyCursors.get(row.id);
      if (!state) return chunkReply(env, row, refs, ref, 'more', text, 0, now, working);
      const offset = Math.min(state.offset || 0, state.text.length);
      if (offset >= state.text.length) {
        return okWith("That's all.", refs, {
          session: sessionView(row, ref, working, now, currentOf(env)),
          detail: 'more',
          remaining: 0,
        });
      }
      return chunkReply(env, row, refs, ref, 'more', state.text, offset, now, working);
    }

    return chunkReply(env, row, refs, ref, 'full', text, 0, now, working);
  }

  function patchCounts(patch) {
    if (typeof patch !== 'string' || !patch) return { additions: null, deletions: null };
    let additions = 0;
    let deletions = 0;
    for (const line of patch.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      if (line.startsWith('+')) additions += 1;
      else if (line.startsWith('-')) deletions += 1;
    }
    return { additions, deletions };
  }

  function normalizeChange(row) {
    if (typeof row === 'string') {
      return { path: row, additions: null, deletions: null, status: '' };
    }
    if (!row || typeof row !== 'object') return null;
    const path =
      (typeof row.file === 'string' && row.file) ||
      (typeof row.path === 'string' && row.path) ||
      (typeof row.filename === 'string' && row.filename) ||
      (typeof row.name === 'string' && row.name) ||
      '';
    if (!path) return null;

    let additions = Number.isFinite(Number(row.additions)) ? Number(row.additions) : null;
    let deletions = Number.isFinite(Number(row.deletions)) ? Number(row.deletions) : null;
    if (typeof row.patch === 'string' && row.patch) {
      const counts = patchCounts(row.patch);
      additions = counts.additions;
      deletions = counts.deletions;
    }
    return {
      path,
      additions: additions == null ? null : Math.max(0, additions),
      deletions: deletions == null ? null : Math.max(0, deletions),
      status: typeof row.status === 'string' ? row.status : '',
    };
  }

  function isTestPath(path) {
    return (
      /(^|\/)(test|tests|__tests__|spec)\//i.test(path) ||
      /\.(test|spec)\.[^/]+$/i.test(path)
    );
  }

  async function summarizeChanges(args, env) {
    const raw = typeof args.session === 'string' ? args.session.trim() : '';
    const resolved = resolveTarget(env, raw, Boolean(raw));
    if (resolved.failure) return resolved.failure;

    const row = sessionRow(resolved.session) || {
      id: resolved.session.id,
      title: 'Untitled session',
      directory: '',
      project: '',
      updated: 0,
      busy: Boolean(resolved.session.busy),
    };
    const scope = args.scope === 'project' ? 'project' : 'last_turn';
    const encoded = encodeURIComponent(row.id);
    let usedScope = scope;
    let body;

    try {
      body =
        scope === 'project'
          ? await env.get('/api/vcs/status')
          : await env.get(`/api/session/${encoded}/diff`);
    } catch (firstError) {
      try {
        body =
          scope === 'project'
            ? await env.get(`/api/session/${encoded}/diff`)
            : await env.get('/api/vcs/status');
        usedScope = scope === 'project' ? 'last_turn' : 'project';
      } catch {
        return VC.fail(errorSay(firstError, 'I could not read the changes.'));
      }
    }

    const rows = listData(body);
    const byPath = new Map();
    for (const rawRow of rows) {
      const change = normalizeChange(rawRow);
      if (!change) continue;
      const existing = byPath.get(change.path);
      if (!existing) {
        byPath.set(change.path, change);
        continue;
      }
      if (change.additions != null) {
        existing.additions =
          existing.additions == null ? change.additions : existing.additions + change.additions;
      }
      if (change.deletions != null) {
        existing.deletions =
          existing.deletions == null ? change.deletions : existing.deletions + change.deletions;
      }
      if (!existing.status && change.status) existing.status = change.status;
    }

    const files = [...byPath.values()];
    const known = files.some((file) => file.additions != null || file.deletions != null);
    const additions = known
      ? files.reduce((sum, file) => sum + (file.additions || 0), 0)
      : null;
    const deletions = known
      ? files.reduce((sum, file) => sum + (file.deletions || 0), 0)
      : null;
    const tests = files.filter((file) => isTestPath(file.path)).length;
    const refs = {};
    const ref = registerSession(env, refs, row.id);
    const now = nowOf(env);
    const subject = usedScope === 'project' ? 'The project' : 'Last turn';

    let say;
    if (!files.length) {
      say = `${subject} has no changed files.`;
    } else {
      const pieces = [
        `${subject} changed ${files.length} ${files.length === 1 ? 'file' : 'files'}`,
      ];
      if (known && (additions || deletions)) {
        const lines = [];
        if (additions) lines.push(`${additions} ${additions === 1 ? 'line' : 'lines'} added`);
        if (deletions) lines.push(`${deletions} removed`);
        if (lines.length) pieces.push(`about ${lines.join(' and ')}`);
      }
      const names = files
        .map((file) => inlineName(VC.speakPath(file.path), 40))
        .filter(Boolean);
      say = `${pieces.join(', ')}: ${VC.speakList(names, 3)}.`;
    }

    return okWith(say, refs, {
      session: sessionView(row, ref, row.busy, now, currentOf(env)),
      scope: usedScope,
      requestedScope: scope,
      files: files.slice(0, 20).map((file) => ({
        path: file.path,
        additions: file.additions,
        deletions: file.deletions,
        status: file.status,
      })),
      counts: { files: files.length, additions, deletions, tests },
    });
  }

  function generatedText(body) {
    const data = bodyData(body);
    if (typeof data === 'string') return VC.collapse(data);
    if (!data || typeof data !== 'object') {
      return body && typeof body.text === 'string' ? VC.collapse(body.text) : '';
    }
    if (typeof data.text === 'string') return VC.collapse(data.text);
    if (Array.isArray(data.parts)) {
      return VC.collapse(
        data.parts
          .filter((part) => part && typeof part.text === 'string')
          .map((part) => part.text)
          .join(' '),
      );
    }
    return '';
  }

  async function askSession(args, env) {
    const question = typeof args.question === 'string' ? args.question.trim() : '';
    if (!question) return VC.fail('What should I ask?');

    const raw = typeof args.session === 'string' ? args.session.trim() : '';
    const resolved = resolveTarget(env, raw, Boolean(raw));
    if (resolved.failure) return resolved.failure;

    const row = sessionRow(resolved.session) || {
      id: resolved.session.id,
      title: 'Untitled session',
      directory: '',
      project: '',
      updated: 0,
      busy: Boolean(resolved.session.busy),
    };
    const refs = {};
    const ref = registerSession(env, refs, row.id);
    const now = nowOf(env);
    const view = sessionView(row, ref, row.busy, now, currentOf(env));

    let body;
    try {
      body = await env.post(`/api/session/${encodeURIComponent(row.id)}/generate`, {
        prompt: `${question}\n\nAnswer in at most 3 short spoken sentences. No code, lists, or file paths.`,
      });
    } catch (error) {
      return VC.fail(errorSay(error, 'I could not ask that session.'));
    }

    const answer = generatedText(body);
    if (!answer) {
      return okWith('It had nothing to add.', refs, { session: view, answer: '' });
    }

    const title = sessionSpeech(row, 55);
    const spokenAnswer = firstSentences(plainSpeech(answer, 320), 3, 260);
    return okWith(`${title} says: ${asSentence(spokenAnswer)}`, refs, {
      session: view,
      answer: VC.truncate(answer, 500),
    });
  }

  function makeOption(name, id, detail) {
    return {
      name: VC.collapse(name) || 'Untitled',
      id: typeof id === 'string' ? id : '',
      detail: VC.collapse(detail || ''),
    };
  }

  function agentOptions(rows) {
    return (rows || [])
      .filter((row) => row && row.hidden !== true)
      .map((row) => makeOption(row.name || row.id, row.id, `${row.description || ''} ${row.mode || ''}`));
  }

  function modelOption(row) {
    if (!row || typeof row !== 'object') return null;
    return makeOption(
      row.name || row.modelID || row.id,
      row.id || row.modelID,
      `${row.providerID || ''} ${row.modelID || ''}`,
    );
  }

  function modelOptions(rows) {
    return (rows || [])
      .filter((row) => row && row.enabled !== false)
      .map(modelOption)
      .filter(Boolean);
  }

  function commandOptions(rows) {
    return (rows || [])
      .filter((row) => row && typeof row.name === 'string' && row.name.trim())
      .map((row) => makeOption(row.name, row.name, row.description));
  }

  function projectRows(body) {
    const data = bodyData(body);
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.projects)) return data.projects;
    return [];
  }

  function projectOptions(rows) {
    return (rows || [])
      .filter((row) => row && typeof row === 'object')
      .map((row) => {
        const path =
          (typeof row.canonical === 'string' && row.canonical) ||
          (typeof row.directory === 'string' && row.directory) ||
          '';
        return makeOption(row.name || projectName(path), row.id, path);
      });
  }

  async function listOptions(args, env) {
    const kind = typeof args.kind === 'string' ? args.kind.toLowerCase() : '';
    const labels = {
      agents: 'agent',
      models: 'model',
      commands: 'command',
      projects: 'project',
    };
    if (!labels[kind]) return VC.fail('I can list agents, models, commands, or projects.');

    const query = typeof args.query === 'string' ? args.query.trim() : '';
    let items = [];
    let defaultItem = null;

    try {
      if (kind === 'models') {
        const [body, defaultBody] = await Promise.all([
          env.get('/api/model'),
          env.get('/api/model/default').catch(() => null),
        ]);
        items = modelOptions(listData(body));
        defaultItem = modelOption(bodyData(defaultBody));
      } else if (kind === 'projects') {
        items = projectOptions(projectRows(await env.get('/api/project')));
      } else {
        const path = kind === 'agents' ? '/api/agent' : '/api/command';
        const rows = listData(await env.get(path));
        items = kind === 'agents' ? agentOptions(rows) : commandOptions(rows);
      }
    } catch (error) {
      return VC.fail(errorSay(error, `I could not list the ${labels[kind]}s.`));
    }

    const matched = query
      ? items.filter((item) => matchesQuery(`${item.name} ${item.detail}`, query))
      : items;
    const shown = matched.slice(0, 30);
    const names = [
      ...new Set(matched.map((item) => inlineName(item.name, 60)).filter(Boolean)),
    ];

    let say;
    if (!matched.length) {
      say = query ? `No ${labels[kind]}s match that.` : `No ${labels[kind]}s are available.`;
    } else {
      const noun = matched.length === 1 ? labels[kind] : `${labels[kind]}s`;
      const verb = query ? (matched.length === 1 ? ' matches' : ' match') : '';
      say = `${matched.length} ${noun}${verb}: ${VC.speakList(names, 3)}.`;
      if (kind === 'models' && defaultItem) {
        const relevant =
          !query || matchesQuery(`${defaultItem.name} ${defaultItem.detail}`, query);
        if (relevant) say += ` The default is ${plainSpeech(defaultItem.name, 70)}.`;
      }
    }

    const extra = {
      kind,
      items: shown.map((item) => {
        const entry = { name: item.name };
        if (item.id) entry.id = item.id;
        return entry;
      }),
      counts: { total: matched.length, shown: shown.length },
    };
    if (kind === 'models' && defaultItem) {
      extra.default = { name: defaultItem.name };
      if (defaultItem.id) extra.default.id = defaultItem.id;
    }
    return VC.ok(say, extra);
  }

  function sleep(milliseconds) {
    return new Promise((resolve) => {
      setTimeout(resolve, milliseconds);
    });
  }

  function pruneWaitMarks(now = Date.now()) {
    for (const [mark, at] of waitMarks.entries()) {
      if (now - at > WAIT_TTL) waitMarks.delete(mark);
    }
  }

  async function waitSnapshot(env, id) {
    const encoded = encodeURIComponent(id);
    const [activeBody, permissionBody, formBody] = await Promise.all([
      env.get('/api/session/active'),
      env.get(`/api/session/${encoded}/permission`).catch(() => null),
      env.get(`/api/session/${encoded}/form`).catch(() => null),
    ]);
    return {
      active: activeSet(activeBody).has(id),
      permissions: permissionBody ? listData(permissionBody) : [],
      forms: formBody ? listData(formBody).filter(isPendingForm) : [],
    };
  }

  function waitBlocker(env, refs, row, view, snapshot) {
    const permission = snapshot.permissions.find(
      (request) => request && typeof request.id === 'string',
    );
    if (permission) {
      const rendered = renderPermission(permission, row.directory);
      const ref = env.refs.add('p', permission.id);
      refs[ref] = permission.id;
      const ask = rendered.say.replace(/^wants to /, 'may I ');
      return okWith(`It stopped to ask: ${asSentence(ask)} Approve or reject?`, refs, {
        status: 'blocked',
        session: view,
        blockers: [
          {
            kind: 'permission',
            ref,
            session: row.title,
            say: rendered.say,
            risk: rendered.risk,
          },
        ],
      });
    }

    const form = snapshot.forms.find((item) => item && typeof item.id === 'string');
    if (form) {
      const ref = env.refs.add('f', form.id);
      refs[ref] = form.id;
      return okWith(`It stopped to ask: ${asSentence(formQuestion(form))} Answer it?`, refs, {
        status: 'blocked',
        session: view,
        blockers: [
          { kind: 'form', ref, session: row.title, say: renderForm(form) },
        ],
      });
    }

    return null;
  }

  async function waitFinished(env, refs, row, view) {
    const texts = await assistantTexts(env, row.id).catch(() => []);
    const first = texts.length
      ? firstSentences(plainSpeech(texts[0], 1_200), 1, 220)
      : '';
    const say = first ? `Done. ${asSentence(first)}` : 'Done. It left no reply.';
    return okWith(say, refs, { status: 'finished', session: { ...view, status: 'idle' } });
  }

  async function waitFor(args, env) {
    const raw = typeof args.session === 'string' ? args.session.trim() : '';
    const resolved = resolveTarget(env, raw, Boolean(raw));
    if (resolved.failure) return resolved.failure;

    const row = sessionRow(resolved.session) || {
      id: resolved.session.id,
      title: 'Untitled session',
      directory: '',
      project: '',
      updated: 0,
      busy: Boolean(resolved.session.busy),
    };
    const seconds = clampInteger(args.seconds, 5, 20, 15);
    const refs = {};
    const ref = registerSession(env, refs, row.id);
    const now = nowOf(env);
    const view = sessionView(row, ref, row.busy, now, currentOf(env));

    const mark =
      typeof env.transcriptMark === 'function' ? String(env.transcriptMark()) : 'default';
    pruneWaitMarks();
    if (waitMarks.has(mark)) {
      return okWith("Still running; I'll announce it.", refs, {
        status: 'duplicate',
        session: view,
      });
    }
    waitMarks.set(mark, Date.now());

    const deadline = Date.now() + seconds * 1000;
    const signal = env.signal || env.abortSignal || null;
    const startEngine = env.engine;
    let snapshot = null;
    try {
      snapshot = await waitSnapshot(env, row.id);
    } catch {
      snapshot = null;
    }

    if (snapshot) {
      if (snapshot.active) view.status = 'working';
      const blocked = waitBlocker(env, refs, row, view, snapshot);
      if (blocked) return blocked;
      if (!snapshot.active) return waitFinished(env, refs, row, view);
    }

    while (Date.now() < deadline) {
      if (signal && signal.aborted) {
        return okWith('Stopped waiting.', refs, { status: 'cancelled', session: view });
      }
      if (startEngine && env.engine !== startEngine) {
        return okWith('Stopped waiting.', refs, { status: 'cancelled', session: view });
      }
      await sleep(Math.min(1_000, Math.max(0, deadline - Date.now())));
      if (signal && signal.aborted) {
        return okWith('Stopped waiting.', refs, { status: 'cancelled', session: view });
      }
      if (startEngine && env.engine !== startEngine) {
        return okWith('Stopped waiting.', refs, { status: 'cancelled', session: view });
      }
      try {
        snapshot = await waitSnapshot(env, row.id);
      } catch {
        continue;
      }
      if (snapshot.active) view.status = 'working';
      const blocked = waitBlocker(env, refs, row, view, snapshot);
      if (blocked) return blocked;
      if (!snapshot.active) return waitFinished(env, refs, row, view);
    }

    view.status = 'working';
    return okWith(
      `Still running after ${seconds} seconds. I'll tell you when it finishes.`,
      refs,
      { status: 'timeout', session: view },
    );
  }

  function definitions() {
    return DEFINITIONS.map((definition) => ({ ...definition }));
  }

  async function run(name, args, env) {
    const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    try {
      switch (name) {
        case 'find_sessions':
          return await findSessions(input, env);
        case 'status':
          return await status(input, env);
        case 'read_reply':
          return await readReply(input, env);
        case 'summarize_changes':
          return await summarizeChanges(input, env);
        case 'ask_session':
          return await askSession(input, env);
        case 'list_options':
          return await listOptions(input, env);
        case 'wait_for':
          return await waitFor(input, env);
        default:
          return null;
      }
    } catch (error) {
      return VC.fail(errorSay(error, 'That tool failed.'));
    }
  }

  window.VoiceToolsObserve = { definitions, run, permissionRisk };
})();
