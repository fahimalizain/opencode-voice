'use strict';

// Shared speech/rendering helpers for the voice tool modules. No network here.
(() => {
  const MAX_SAY = 350;
  const REF_TTL = 120_000;
  const CANDIDATE_TTL = 90_000;

  const STOPWORDS = new Set([
    'the', 'a', 'an', 'that', 'this', 'these', 'those', 'my', 'me', 'our',
    'in', 'on', 'at', 'for', 'to', 'of', 'with', 'from', 'and', 'or',
    'session', 'sessions', 'one', 'ones', 'it', 'its', 'please', 'now',
  ]);

  const ORDINALS = new Map([
    ['first', 0], ['1st', 0], ['1', 0], ['one', 0],
    ['second', 1], ['2nd', 1], ['2', 1], ['two', 1],
    ['third', 2], ['3rd', 2], ['3', 2], ['three', 2],
    ['fourth', 3], ['4th', 3], ['4', 3], ['four', 3],
    ['last', -1], ['latest', -1],
  ]);

  const PRONOUNS = new Set(['', 'it', 'this', 'that', 'here', 'current', 'focused', 'same']);

  const SOURCES = new Map([
    ['reuters.com', 'Reuters'],
    ['theverge.com', 'The Verge'],
    ['nytimes.com', 'The New York Times'],
    ['bbc.com', 'BBC'],
    ['bbc.co.uk', 'BBC'],
    ['arstechnica.com', 'Ars Technica'],
    ['techcrunch.com', 'TechCrunch'],
    ['theguardian.com', 'The Guardian'],
    ['github.com', 'GitHub'],
    ['stackoverflow.com', 'Stack Overflow'],
    ['wikipedia.org', 'Wikipedia'],
    ['opencode.ai', 'OpenCode'],
    ['x.com', 'X'],
    ['twitter.com', 'X'],
    ['reddit.com', 'Reddit'],
    ['apnews.com', 'AP'],
    ['bloomberg.com', 'Bloomberg'],
    ['wsj.com', 'The Wall Street Journal'],
    ['ft.com', 'The Financial Times'],
  ]);

  function collapse(text) {
    return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  }

  function truncate(text, max) {
    const clean = collapse(text);
    if (clean.length <= max) return clean;
    return `${clean.slice(0, Math.max(0, max - 1))}\u2026`;
  }

  function sentenceTrim(text, max = MAX_SAY) {
    const clean = collapse(text);
    if (clean.length <= max) return clean;

    const cut = clean.slice(0, max);
    const stop = Math.max(
      cut.lastIndexOf('. '),
      cut.lastIndexOf('! '),
      cut.lastIndexOf('? '),
    );
    if (stop >= Math.floor(max * 0.45)) return cut.slice(0, stop + 1);

    const space = cut.lastIndexOf(' ');
    return cut.slice(0, space > 0 ? space : cut.length).trim();
  }

  function speakList(items, limit = 3) {
    const list = (items || []).filter(Boolean).map(collapse);
    if (!list.length) return '';
    if (list.length === 1) return list[0];
    if (list.length === 2) return `${list[0]} and ${list[1]}`;

    const shown = list.slice(0, limit);
    const rest = list.length - shown.length;
    if (rest > 0) return `${shown.join(', ')}, and ${rest} more`;

    const head = shown.slice(0, -1).join(', ');
    const tail = shown[shown.length - 1];
    return `${head}, and ${tail}`;
  }

  function stripCode(text) {
    return collapse(
      String(text == null ? '' : text)
        .replace(/```[\s\S]*?```/g, '(a code block)')
        .replace(/`([^`]{40,})`/g, '(some code)'),
    );
  }

  function relative(milliseconds, now = Date.now()) {
    if (!milliseconds) return '';
    const delta = now - milliseconds;
    if (delta < 60_000) return 'just now';
    if (delta < 3_600_000) {
      const minutes = Math.floor(delta / 60_000);
      return minutes === 1 ? 'a minute ago' : `${minutes} minutes ago`;
    }
    if (delta < 86_400_000) {
      const hours = Math.floor(delta / 3_600_000);
      return hours === 1 ? 'an hour ago' : `${hours} hours ago`;
    }
    if (delta < 172_800_000) return 'yesterday';
    if (delta < 7 * 86_400_000) return `${Math.floor(delta / 86_400_000)} days ago`;
    return new Date(milliseconds).toLocaleDateString(undefined, {
      month: 'long',
      day: 'numeric',
    });
  }

  function speakPath(directory) {
    if (typeof directory !== 'string' || !directory) return '';
    const parts = directory.split(/[\\/]+/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : directory;
  }

  function prettySource(host) {
    const clean = String(host || '').toLowerCase().replace(/^www\./, '');
    if (!clean) return 'a source';
    const mapped = SOURCES.get(clean);
    if (mapped) return mapped;
    const label = clean.split('.')[0];
    return label ? label.charAt(0).toUpperCase() + label.slice(1) : clean;
  }

  function normalize(text) {
    return String(text == null ? '' : text)
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function tokens(text) {
    return normalize(text)
      .split(' ')
      .filter((token) => token && !STOPWORDS.has(token));
  }

  function ok(say, extra) {
    return { ok: true, say: sentenceTrim(say), ...(extra || {}) };
  }

  function fail(say, extra) {
    return { ok: false, say: sentenceTrim(say), ...(extra || {}) };
  }

  class Refs {
    constructor(ttl = REF_TTL) {
      this.ttl = ttl;
      this.map = new Map();
      this.at = new Map();
      this.counters = new Map();
    }

    add(prefix, value) {
      const existing = this.find(prefix, value);
      if (existing) return existing;
      const next = (this.counters.get(prefix) || 0) + 1;
      this.counters.set(prefix, next);
      const key = `${prefix}${next}`;
      this.map.set(key, value);
      this.at.set(key, Date.now());
      return key;
    }

    find(prefix, value) {
      for (const [key, stored] of this.map.entries()) {
        if (key.startsWith(prefix) && stored === value) return key;
      }
      return null;
    }

    get(key) {
      const token = normalize(key);
      if (!token) return undefined;
      this.prune();
      return this.map.get(token);
    }

    prune(now = Date.now()) {
      for (const [key, at] of this.at.entries()) {
        if (now - at <= this.ttl) continue;
        this.map.delete(key);
        this.at.delete(key);
      }
    }

    clear() {
      this.map.clear();
      this.at.clear();
      this.counters.clear();
    }
  }

  function createResolver(env) {
    let candidates = [];
    let candidatesAt = 0;

    function sessions() {
      return Array.isArray(env.sessions()) ? env.sessions() : [];
    }

    function byId(id) {
      return sessions().find((session) => session && session.id === id) || null;
    }

    function focused() {
      const id = env.focusId();
      return id ? byId(id) : null;
    }

    function setCandidates(list) {
      candidates = (list || []).slice(0, 4);
      candidatesAt = Date.now();
    }

    function choiceSay(list) {
      const parts = list.slice(0, 3).map((session) => {
        const project = speakPath(session.directory);
        const state = session.busy ? 'working' : 'idle';
        return `${session.title}${project ? ` in ${project}` : ''}, ${state}`;
      });
      return `${list.length === 1 ? 'Only one matches' : `${list.length} match`}: ${parts.join('; ')}. Which one?`;
    }

    function score(session, text) {
      const haystack = normalize(`${session.title} ${speakPath(session.directory)}`);
      const wanted = tokens(text);
      if (!wanted.length) return 0;

      let hits = 0;
      for (const token of wanted) {
        if (haystack.includes(token)) hits += 1;
      }

      let value = hits / wanted.length;
      if (wanted.length > 1 && haystack.includes(normalize(text))) value = Math.min(1, value + 0.2);
      if (session.id === env.focusId()) value += 0.05;
      if (session.busy) value += 0.03;
      return value;
    }

    function resolve(input) {
      const raw = typeof input === 'string' ? input.trim() : '';
      const normalized = normalize(raw);

      const refId = /^s\d+$/.test(normalized) ? env.refs.get(normalized) : undefined;
      if (refId) {
        const session = byId(refId);
        if (session) return { session };
      }

      if (PRONOUNS.has(normalized)) {
        const session = focused();
        if (session) return { session };
        return { say: 'No session is selected. Which one do you mean?' };
      }

      const ordinalMatch = /^(?:the\s+|number\s+)?(\w+?)(?:\s+one)?(?:\s+session)?$/.exec(normalized);
      if (ordinalMatch && ORDINALS.has(ordinalMatch[1])) {
        const fresh = candidatesAt && Date.now() - candidatesAt <= CANDIDATE_TTL;
        if (!fresh || !candidates.length) {
          return { say: 'I do not have a short list from before. Which session do you mean?' };
        }
        const index = ORDINALS.get(ordinalMatch[1]);
        const session = index < 0 ? candidates[candidates.length - 1] : candidates[index];
        if (session) return { session };
        return { choice: candidates, say: choiceSay(candidates) };
      }

      const ranked = sessions()
        .map((session) => ({ session, value: score(session, raw) }))
        .filter((item) => item.value >= 0.34)
        .sort((a, b) => b.value - a.value)
        .slice(0, 4);

      if (!ranked.length) {
        return { say: 'I do not see a session like that. Want a new one?' };
      }

      const [best, second] = ranked;
      if (best.value >= 0.6 && (!second || best.value - second.value >= 0.25)) {
        setCandidates(ranked.map((item) => item.session));
        return { session: best.session };
      }

      const list = ranked.map((item) => item.session);
      setCandidates(list);
      return { choice: list, say: choiceSay(list) };
    }

    return {
      resolve,
      setCandidates,
      candidates: () => candidates.slice(),
      reset: () => {
        candidates = [];
        candidatesAt = 0;
      },
    };
  }

  const ID_SHAPE = /\b(?:ses|msg|per|frm|evt|art|aut|blob|video|sh|wrk|pty|prt|cmd)_[0-9A-Za-z]{4,}\b/g;
  const ID_KEY = /^(?:id|ids|ID|IDs)$|_id$|ID$/;
  const REF_TOKEN = /^[a-z]\d{1,3}$/;

  function refTokenList(value) {
    const tokens = Array.isArray(value) ? value : Object.keys(value || {});
    return tokens.filter((token) => typeof token === 'string' && REF_TOKEN.test(token));
  }

  function scrubToolOutput(value) {
    if (Array.isArray(value)) return value.map(scrubToolOutput);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [key, item] of Object.entries(value)) {
        if (key === 'refs') {
          out.refs = refTokenList(item);
          continue;
        }
        if (ID_KEY.test(key)) continue;
        out[key] = scrubToolOutput(item);
      }
      return out;
    }
    if (typeof value === 'string') return value.replace(ID_SHAPE, '[id]');
    return value;
  }

  window.VoiceCore = {
    MAX_SAY,
    collapse,
    truncate,
    sentenceTrim,
    speakList,
    stripCode,
    relative,
    speakPath,
    prettySource,
    normalize,
    tokens,
    ok,
    fail,
    Refs,
    createResolver,
    scrubToolOutput,
  };
})();
