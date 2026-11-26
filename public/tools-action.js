'use strict';

// Permission, form, search, and call-control tools. Returns null for unhandled names.
(() => {
  const Core = window.VoiceCore;
  const { collapse, truncate, speakList, relative, prettySource, normalize, tokens } = Core;

  const MAX_SAY = 350;
  const ARM_TTL = 60_000;
  const DRAFT_TTL = 30 * 60_000;
  const LONG_STRING = 80;
  const SEARCH_TURNS = 2;

  const AFFIRM = /\b(yes|yeah|yep|confirm|approve|approved|do it|go ahead)\b/i;
  const DENY = /\b(no|nope|don['\u2019]?t|do not|wait|stop|cancel|hold on|not)\b/i;

  const DEFINITIONS = [
    {
      type: 'function',
      name: 'answer_permission',
      description:
        'Approve once or reject a pending permission request. Medium and high risk approvals need a second call with confirm true after the user says yes. Never approve always.',
      tier: 'core',
      parameters: {
        type: 'object',
        properties: {
          ref: {
            type: 'string',
            description: 'Permission ref from an earlier result, such as p1. Omit to use the focused session.',
          },
          decision: {
            type: 'string',
            enum: ['approve_once', 'reject'],
            description: 'Approve just this request, or reject it.',
          },
          reason: {
            type: 'string',
            description: 'Why the request was rejected. Passed to the session when present.',
          },
          confirm: {
            type: 'boolean',
            description: 'Set true only after the user clearly says yes to the read-back.',
          },
        },
        required: ['decision'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'answer_form',
      description:
        'Answer a pending agent form, one field at a time, or cancel it and ask the agent to decide. Submits once all required fields are answered.',
      tier: 'core',
      parameters: {
        type: 'object',
        properties: {
          ref: {
            type: 'string',
            description: 'Form ref from an earlier result, such as f1. Omit to use the focused session.',
          },
          answers: {
            type: 'object',
            description: 'Field title or 1-based field number mapped to the spoken answer.',
            additionalProperties: true,
          },
          submit: {
            type: 'boolean',
            description: 'Submit now if every required field is already answered.',
          },
          cancel: {
            type: 'boolean',
            description: 'Cancel the form and let the agent decide.',
          },
          reason: {
            type: 'string',
            description: 'Why the form was cancelled.',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'web_search',
      description:
        'Search the web for a quick factual or current-events question. Returns sources for the model to summarize; it does not answer the question itself.',
      tier: 'core',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            minLength: 1,
            maxLength: 200,
            description: 'A short search query.',
          },
          recency: {
            type: 'string',
            enum: ['any', 'day', 'week', 'month', 'year'],
            description: 'Limit results to this recent window. Defaults to any.',
          },
          results: {
            type: 'integer',
            minimum: 1,
            maximum: 3,
            description: 'How many sources to return. Defaults to two.',
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'end_call',
      description: 'Say goodbye and end the voice call.',
      tier: 'core',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'set_announcements',
      description:
        'Choose how the app announces background session activity. Omit minutes to keep the setting until changed.',
      tier: 'extended',
      parameters: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            enum: ['all', 'blocking_only', 'off'],
            description: 'Announce finished sessions, only blockers, or nothing.',
          },
          minutes: {
            type: 'integer',
            minimum: 1,
            maximum: 120,
            description: 'How long to keep this setting. Omit to keep it until changed.',
          },
        },
        required: ['mode'],
        additionalProperties: false,
      },
    },
  ];

  let arm = null;
  const drafts = new Map();
  const formSessions = new Map();
  const permissionSessions = new Map();
  let searchTurn = { mark: null, count: 0 };
  let endScheduled = false;

  function has(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
  }

  function plainSpeech(value, max = 120) {
    let text = collapse(value);
    if (!text) return '';
    text = text
      .replace(/```[\s\S]*?```/g, ' a code block ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/https?:\/\/\S+/gi, 'a link')
      .replace(/<[^>]{1,120}>/g, ' ')
      .replace(/\b(?:ses|msg|prt|per|frm|call|req)_[A-Za-z0-9_-]+\b/gi, ' ')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ')
      .replace(/[*#|_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return truncate(text, max);
  }

  function cleanResource(value) {
    let text = collapse(value);
    if (!text) return '';
    text = text.replace(/https?:\/\/\S+/gi, 'a web link');
    return text.replace(/^["'`]+|["'`]+$/g, '').trim();
  }

  function quote(text) {
    const clean = String(text == null ? '' : text).replace(/"/g, '').trim();
    return `"${clean}"`;
  }

  function sentenceCase(text) {
    const clean = collapse(text);
    if (!clean) return '';
    return clean.charAt(0).toUpperCase() + clean.slice(1);
  }

  function markOf(env) {
    try {
      return typeof env.transcriptMark === 'function' ? env.transcriptMark() : 0;
    } catch {
      return 0;
    }
  }

  function turnOf(env) {
    if (typeof env.userTurns !== 'function') return null;
    try {
      return Number(env.userTurns()) || 0;
    } catch {
      return null;
    }
  }

  function since(env, mark) {
    try {
      const value = typeof env.transcriptSince === 'function' ? env.transcriptSince(mark) : '';
      if (typeof value === 'string') return value;
      if (Array.isArray(value)) return value.join(' ');
      return '';
    } catch {
      return '';
    }
  }

  function stripFragments(text, values) {
    let out = text;
    for (const value of values || []) {
      const fragment = collapse(value);
      if (fragment) out = out.split(fragment).join(' ');
    }
    return out;
  }

  function heardYes(env, mark, drop) {
    let text = since(env, mark);
    if (!text) return false;
    text = stripFragments(text, drop).replace(/say yes to (?:confirm|keep it)/gi, ' ');
    return AFFIRM.test(text) && !DENY.test(text);
  }

  function heardNo(env, mark, drop) {
    let text = since(env, mark);
    if (!text) return false;
    text = stripFragments(text, drop).replace(/say yes to (?:confirm|keep it)/gi, ' ');
    return DENY.test(text);
  }

  function rethrowAbort(error) {
    if (error && error.kind === 'aborted') throw error;
  }

  function statusOf(error) {
    return error && typeof error.status === 'number' ? error.status : 0;
  }

  function messageOf(error) {
    return error && typeof error.message === 'string' ? error.message : '';
  }

  function encode(value) {
    return encodeURIComponent(String(value));
  }

  function focusOf(env) {
    try {
      if (typeof env.focusId === 'function') return env.focusId();
      if (typeof env.currentId === 'function') return env.currentId();
    } catch {
      return null;
    }
    return null;
  }

  function sessionsOf(env) {
    try {
      const value = env.sessions();
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  }

  function sessionById(env, id) {
    return sessionsOf(env).find((session) => session && session.id === id) || null;
  }

  async function loadSession(env, id) {
    const known = sessionById(env, id);
    if (known) return known;
    try {
      const body = await env.get(`/api/session/${encode(id)}`);
      const data = body && body.data ? body.data : body;
      if (
        data &&
        typeof data === 'object' &&
        (typeof data.id === 'string' || typeof data.title === 'string')
      ) {
        return {
          id,
          title: typeof data.title === 'string' ? data.title : '',
          directory:
            data.location && typeof data.location.directory === 'string'
              ? data.location.directory
              : '',
        };
      }
    } catch (error) {
      rethrowAbort(error);
    }
    return null;
  }

  function sessionTitle(session) {
    return plainSpeech(session && session.title, 50) || 'the session';
  }

  function sessionProject(session) {
    if (!session || typeof session.directory !== 'string' || !session.directory) return '';
    const trimmed = session.directory.replace(/[\\/]+$/, '');
    let base = Core.speakPath(trimmed);
    if (/^session-[0-9a-f-]{8,}$/i.test(base)) {
      base = Core.speakPath(trimmed.replace(/[\\/][^\\/]+$/, ''));
    }
    return plainSpeech(base, 28);
  }

  function refValue(env, prefix, ref) {
    const text = typeof ref === 'string' ? ref.trim().toLowerCase() : '';
    if (!new RegExp(`^${prefix}\\d+$`).test(text)) return null;
    try {
      return env.refs ? env.refs.get(text) : null;
    } catch {
      return null;
    }
  }

  function addRef(env, prefix, value, out) {
    if (!value) return null;
    try {
      if (!env.refs) return null;
      const token = env.refs.add(prefix, value);
      if (out && token) out[token] = value;
      return token;
    } catch {
      return null;
    }
  }

  function optionList(options, limit = 4) {
    return options
      .slice(0, limit)
      .map((option) => {
        const label = plainSpeech(option.label, 26) || `option ${option.index}`;
        return `${option.index}, ${label}`;
      })
      .join('. ');
  }

  function fieldLabel(field) {
    const title = plainSpeech(field && field.title, 32);
    if (title) return title;
    const key = field && typeof field.key === 'string' ? field.key.replace(/[_-]+/g, ' ') : '';
    return plainSpeech(key, 32) || 'this field';
  }

  function fieldKind(field) {
    if (!field || typeof field !== 'object') return 'string';
    const type = typeof field.type === 'string' ? field.type.toLowerCase() : 'string';
    const hasOptions = Array.isArray(field.options) && field.options.length > 0;
    if (type === 'multiselect' || type === 'external') return type;
    if (type === 'boolean' || type === 'integer' || type === 'number') return type;
    if (hasOptions && (type === 'option' || type === 'string' || type === 'select' || type === 'enum')) {
      return 'option';
    }
    if (type === 'option' || type === 'select' || type === 'enum') return 'string';
    return 'string';
  }

  function optionsOf(field) {
    const raw = field && Array.isArray(field.options) ? field.options : [];
    const options = [];
    for (const item of raw) {
      if (item == null) continue;
      let value;
      let label;
      if (typeof item === 'string') {
        value = item;
        label = item;
      } else if (typeof item === 'object') {
        value = item.value !== undefined ? item.value : item.label;
        label = item.label !== undefined ? item.label : item.value;
      } else {
        value = String(item);
        label = String(item);
      }
      if (value === undefined || value === null) continue;
      const cleanValue = String(value);
      if (!cleanValue) continue;
      options.push({
        value: cleanValue,
        label: String(label == null ? cleanValue : label) || cleanValue,
        index: options.length + 1,
      });
    }
    return options;
  }

  const ORDINALS = new Map([
    ['first', 1], ['1st', 1], ['one', 1],
    ['second', 2], ['2nd', 2], ['two', 2],
    ['third', 3], ['3rd', 3], ['three', 3],
    ['fourth', 4], ['4th', 4], ['four', 4],
    ['fifth', 5], ['5th', 5], ['five', 5],
    ['sixth', 6], ['6th', 6], ['six', 6],
    ['seventh', 7], ['7th', 7], ['seven', 7],
    ['eighth', 8], ['8th', 8], ['eight', 8],
    ['ninth', 9], ['9th', 9], ['nine', 9],
    ['tenth', 10], ['10th', 10], ['ten', 10],
    ['last', -1],
  ]);

  const NUMBER_WORDS = new Map([
    ['zero', 0], ['one', 1], ['two', 2], ['three', 3], ['four', 4],
    ['five', 5], ['six', 6], ['seven', 7], ['eight', 8], ['nine', 9],
    ['ten', 10], ['eleven', 11], ['twelve', 12], ['thirteen', 13],
    ['fourteen', 14], ['fifteen', 15], ['sixteen', 16], ['seventeen', 17],
    ['eighteen', 18], ['nineteen', 19], ['twenty', 20], ['thirty', 30],
    ['forty', 40], ['fifty', 50], ['sixty', 60], ['seventy', 70],
    ['eighty', 80], ['ninety', 90], ['hundred', 100], ['thousand', 1000],
    ['a', 1],
  ]);

  function ordinalValue(text) {
    let clean = normalize(text)
      .replace(/^(?:the|number|option|field)\s+/, '')
      .replace(/\s+(?:one|option|choice|field)$/, '')
      .trim();
    if (/^\d{1,2}$/.test(clean)) return Number(clean);
    return ORDINALS.has(clean) ? ORDINALS.get(clean) : null;
  }

  function pickIndex(value, options) {
    const index = value === -1 ? options.length : value;
    if (!Number.isInteger(index) || index < 1 || index > options.length) return { none: true };
    return { option: options[index - 1] };
  }

  function matchOption(raw, options) {
    if (raw == null || !options.length) return { none: true };
    if (typeof raw === 'boolean') raw = raw ? 'yes' : 'no';
    if (typeof raw === 'number' && Number.isFinite(raw)) return pickIndex(raw, options);

    const text = collapse(raw);
    if (!text) return { none: true };

    const ordinal = ordinalValue(text);
    if (ordinal !== null) return pickIndex(ordinal, options);

    const norm = normalize(text);
    const exact = options.filter(
      (option) => normalize(option.label) === norm || normalize(option.value) === norm,
    );
    if (exact.length === 1) return { option: exact[0] };
    if (exact.length > 1) return { options: exact };

    const wanted = tokens(text);
    if (!wanted.length) return { none: true };

    const scored = [];
    for (const option of options) {
      const hay = normalize(`${option.label} ${option.value}`);
      let hits = 0;
      for (const token of wanted) {
        if (hay.includes(token)) hits += 1;
      }
      let score = hits / wanted.length;
      if (norm && hay.includes(norm)) score = Math.max(score, 0.9);
      if (score > 0) scored.push({ option, score });
    }
    if (!scored.length) return { none: true };

    scored.sort((a, b) => b.score - a.score);
    const best = scored[0];
    const close = scored.filter((item) => best.score - item.score < 0.2);
    if (best.score >= 0.34 && close.length > 1) {
      return { options: close.slice(0, 4).map((item) => item.option) };
    }
    return best.score >= 0.5 ? { option: best.option } : { none: true };
  }

  function splitSelections(text) {
    return collapse(text)
      .split(/\s*(?:,|;|\+|&|\band\b|\bplus\b)\s*/i)
      .map((part) => part.trim())
      .filter(Boolean);
  }

  function parseMultiselect(text, options, field) {
    const clean = collapse(text);
    if (!clean) return { none: true };

    if (/^(?:all|everything|both)(?:\s+of\s+(?:them|those))?$/i.test(clean)) {
      return { selected: options };
    }
    if (/^(?:none|nothing)(?:\s+of\s+(?:them|those))?$/i.test(clean)) {
      return { selected: [] };
    }

    const except = /^(?:all|everything|both)(?:\s+of\s+(?:them|those))?\s+(?:except|but)(?:\s+for)?\s+(.+)$/i.exec(
      clean,
    );
    if (except) {
      const excluded = parseMultiselect(except[1], options, { ...field, custom: false });
      if (excluded.ambiguous) return excluded;
      if (!excluded.selected) return { none: true };
      const skip = new Set(excluded.selected.map((option) => option.value));
      return { selected: options.filter((option) => !skip.has(option.value)) };
    }

    const norm = normalize(clean);
    const exactWhole = options.filter(
      (option) => normalize(option.label) === norm || normalize(option.value) === norm,
    );
    if (exactWhole.length === 1) return { selected: exactWhole };
    if (exactWhole.length > 1) return { ambiguous: exactWhole };

    const parts = splitSelections(clean);
    if (parts.length > 1) {
      const selected = [];
      let failed = false;
      for (const part of parts) {
        const match = matchOption(part, options);
        if (match.option) selected.push(match.option);
        else if (match.options) return { ambiguous: match.options };
        else {
          failed = true;
          break;
        }
      }
      if (!failed) {
        const seen = new Set();
        return {
          selected: selected.filter((option) => {
            if (seen.has(option.value)) return false;
            seen.add(option.value);
            return true;
          }),
        };
      }
    }

    const whole = matchOption(clean, options);
    if (whole.option) return { selected: [whole.option] };
    if (whole.options) return { ambiguous: whole.options };
    if (field && field.custom === true) return { custom: [clean] };
    return { none: true };
  }

  function parseBoolean(raw) {
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'number') {
      if (raw === 1) return true;
      if (raw === 0) return false;
      return null;
    }
    const text = normalize(raw);
    if (!text) return null;
    if (text === '1' || text === 'on') return true;
    if (text === '0' || text === 'off') return false;
    if (/^(yes|yeah|yep|yup|sure|true|correct|affirmative|okay|ok)\b/.test(text)) return true;
    if (/^(no|nope|nah|false|incorrect|never)\b/.test(text)) return false;
    return null;
  }

  function parseNumber(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'boolean') return null;

    const literal = String(raw).trim().replace(/,/g, '').replace(/\u2212/g, '-');
    const direct = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.exec(literal);
    if (direct) return Number(literal);

    const text = normalize(literal);
    if (!text) return null;

    const words = text.split(' ');
    let sign = 1;
    let total = 0;
    let current = 0;
    let decimal = null;
    let saw = false;

    for (const word of words) {
      if (word === 'minus' || word === 'negative') {
        sign = -1;
        continue;
      }
      if (word === 'plus' || word === 'and') continue;
      if (word === 'point' || word === 'dot') {
        decimal = '';
        continue;
      }
      if (decimal !== null) {
        const digit = NUMBER_WORDS.get(word);
        const single = /^\d$/.test(word) ? Number(word) : null;
        const value = digit !== undefined && digit < 10 ? digit : single;
        if (value === null) return null;
        decimal += String(value);
        saw = true;
        continue;
      }
      if (word === 'hundred') {
        current = (current || 1) * 100;
        saw = true;
        continue;
      }
      if (word === 'thousand') {
        total += (current || 1) * 1000;
        current = 0;
        saw = true;
        continue;
      }
      const value = NUMBER_WORDS.get(word);
      if (value !== undefined) {
        current += value;
        saw = true;
        continue;
      }
      if (/^\d+$/.test(word)) {
        current += Number(word);
        saw = true;
        continue;
      }
      return null;
    }

    if (!saw) return null;
    let result = total + current;
    if (decimal !== null) result += Number(`0.${decimal || '0'}`);
    return sign * result;
  }

  function bound(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      if (value === 'Infinity') return Infinity;
      if (value === '-Infinity') return -Infinity;
      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    }
    return null;
  }

  function sameAnswer(a, b) {
    if (Array.isArray(a) && Array.isArray(b)) {
      return a.length === b.length && a.every((item, index) => String(item) === String(b[index]));
    }
    if (a === b) return true;
    if (a == null || b == null) return false;
    return String(a).trim() === String(b).trim();
  }

  function sameValue(a, b) {
    if (Array.isArray(a)) return a.some((item) => sameValue(item, b));
    if (typeof a === 'boolean' || typeof b === 'boolean') {
      return String(a).toLowerCase() === String(b).toLowerCase();
    }
    return String(a) === String(b);
  }

  function isVisible(field, answers) {
    if (!field || field.hidden === true) return false;
    const when = Array.isArray(field.when) ? field.when : [];
    for (const condition of when) {
      if (!condition || typeof condition.key !== 'string') continue;
      if (!has(answers, condition.key)) return false;
      const equal = sameValue(answers[condition.key], condition.value);
      if (condition.op === 'neq' ? equal : !equal) return false;
    }
    return true;
  }

  function fieldQuestion(form, field) {
    const title = plainSpeech(form && form.title, 36) || 'This form';
    const label = fieldLabel(field);
    const kind = fieldKind(field);
    let prompt = plainSpeech(field && field.description, 80);

    if (!prompt) {
      if (kind === 'boolean') prompt = 'Yes or no?';
      else if (kind === 'option') prompt = 'Which one?';
      else if (kind === 'multiselect') prompt = 'Which ones?';
      else if (kind === 'integer' || kind === 'number') prompt = 'What number?';
      else prompt = 'What should it be?';
    }
    if (!/[.!?]$/.test(prompt)) prompt = `${prompt}.`;

    const base = `${title}. ${label}: ${prompt}`;
    if (kind !== 'option' && kind !== 'multiselect') return base;
    const options = optionsOf(field);
    if (!options.length) return base;
    return `${base} ${optionList(options)}.`;
  }

  function ambiguousQuestion(form, field, options) {
    const title = plainSpeech(form && form.title, 30);
    const prefix = title ? `${title}. ` : '';
    return `${prefix}Which one did you mean for ${fieldLabel(field)}: ${optionList(options)}?`;
  }

  function answerResult(say, extra) {
    return Core.fail(say, { needs: 'answer', ...(extra || {}) });
  }

  function externalResult(form, sessionID, extras) {
    return answerResult('That one needs the desktop. Leave it, or tell the agent to decide?', {
      form_id: form.id,
      session_id: sessionID,
      ...(extras || {}),
    });
  }

  function findField(key, fields) {
    const raw = collapse(key);
    if (!raw) return null;

    const norm = normalize(raw);
    const exactKey = fields.find((field) => normalize(field.key) === norm);
    if (exactKey) return exactKey;
    const exactTitle = fields.find((field) => normalize(field.title) === norm);
    if (exactTitle) return exactTitle;
    const exactLabel = fields.find((field) => normalize(fieldLabel(field)) === norm);
    if (exactLabel) return exactLabel;

    const ordinal = ordinalValue(raw);
    if (ordinal !== null) {
      const index = ordinal === -1 ? fields.length : ordinal;
      if (index >= 1 && index <= fields.length) return fields[index - 1];
    }

    const wanted = tokens(raw);
    if (!wanted.length) return null;

    let best = null;
    let bestScore = 0;
    for (const field of fields) {
      const hay = normalize(`${field.title || ''} ${field.key || ''}`);
      let hits = 0;
      for (const token of wanted) {
        if (hay.includes(token)) hits += 1;
      }
      const score = hits / wanted.length;
      if (score > bestScore) {
        best = field;
        bestScore = score;
      }
    }
    return bestScore >= 0.75 ? best : null;
  }

  function mapString(field, raw, context) {
    let value;
    if (Array.isArray(raw)) value = raw.map(String).join(', ').trim();
    else if (raw == null || typeof raw === 'object') value = '';
    else value = String(raw).trim();

    if (!value) return { ask: fieldQuestion(context.form, field) };

    const minLength = bound(field.minLength);
    const maxLength = bound(field.maxLength);
    if (minLength !== null && value.length < minLength) {
      return { ask: `That needs at least ${minLength} characters. ${fieldQuestion(context.form, field)}` };
    }
    if (maxLength !== null && value.length > maxLength) {
      return { ask: `That needs to be at most ${maxLength} characters. ${fieldQuestion(context.form, field)}` };
    }
    if (value.length > LONG_STRING) {
      return { confirm: true, value, readback: plainSpeech(value, LONG_STRING) || 'that answer' };
    }
    return { value };
  }

  function mapAnswer(field, raw, context) {
    const kind = fieldKind(field);
    if (kind === 'external') return { external: true };
    if (Array.isArray(raw) && kind !== 'multiselect') {
      if (raw.length !== 1) {
        return { ask: `I did not catch one value. ${fieldQuestion(context.form, field)}` };
      }
      raw = raw[0];
    }

    if (kind === 'option') {
      const options = optionsOf(field);
      const match = matchOption(raw, options);
      if (match.option) return { value: match.option.value };
      if (match.options) return { ask: ambiguousQuestion(context.form, field, match.options) };
      if (field.custom === true) return mapString(field, raw, context);
      return { ask: `I did not catch which one. ${fieldQuestion(context.form, field)}` };
    }

    if (kind === 'multiselect') {
      const options = optionsOf(field);
      const parsed = parseMultiselect(raw, options, field);
      if (parsed.ambiguous) return { ask: ambiguousQuestion(context.form, field, parsed.ambiguous) };
      if (!parsed.selected && !parsed.custom) {
        return { ask: `I did not catch which ones. ${fieldQuestion(context.form, field)}` };
      }

      const values = [];
      const seen = new Set();
      for (const option of parsed.selected || []) {
        if (seen.has(option.value)) continue;
        seen.add(option.value);
        values.push(option.value);
      }
      for (const item of parsed.custom || []) {
        const text = collapse(item);
        if (!text || seen.has(text)) continue;
        seen.add(text);
        values.push(text);
      }

      const min = bound(field.minItems);
      const max = bound(field.maxItems);
      if (min !== null && values.length < min) {
        return { ask: `Choose at least ${min}. ${fieldQuestion(context.form, field)}` };
      }
      if (max !== null && values.length > max) {
        return { ask: `Choose at most ${max}. ${fieldQuestion(context.form, field)}` };
      }
      return { value: values };
    }

    if (kind === 'boolean') {
      const value = parseBoolean(raw);
      if (value === null) return { ask: `I did not catch a yes or no. ${fieldQuestion(context.form, field)}` };
      return { value };
    }

    if (kind === 'integer' || kind === 'number') {
      const value = parseNumber(raw);
      if (value === null || !Number.isFinite(value)) {
        return { ask: `I did not catch a number. ${fieldQuestion(context.form, field)}` };
      }
      if (kind === 'integer' && !Number.isInteger(value)) {
        return { ask: `That needs to be a whole number. ${fieldQuestion(context.form, field)}` };
      }
      const min = bound(field.minimum);
      const max = bound(field.maximum);
      if (min !== null && value < min) {
        return { ask: `That needs to be at least ${min}. ${fieldQuestion(context.form, field)}` };
      }
      if (max !== null && value > max) {
        return { ask: `That needs to be at most ${max}. ${fieldQuestion(context.form, field)}` };
      }
      return { value };
    }

    return mapString(field, raw, context);
  }

  async function listPermissions(env) {
    const body = await env.get('/api/permission/request');
    const data = Array.isArray(body) ? body : body && Array.isArray(body.data) ? body.data : [];
    return data.filter(
      (request) => request && typeof request.id === 'string' && typeof request.sessionID === 'string',
    );
  }

  async function listSessionPermissions(env, sessionID) {
    const body = await env.get(`/api/session/${encode(sessionID)}/permission`);
    const data = Array.isArray(body) ? body : body && Array.isArray(body.data) ? body.data : [];
    return data.filter((request) => request && typeof request.id === 'string');
  }

  async function findPermissionInSessions(env, requestID) {
    const focus = focusOf(env);
    const ids = [];
    if (focus) ids.push(focus);
    for (const session of sessionsOf(env)) {
      if (session && typeof session.id === 'string' && !ids.includes(session.id)) {
        ids.push(session.id);
      }
      if (ids.length >= 9) break;
    }

    const results = await Promise.allSettled(
      ids.map((sessionID) => listSessionPermissions(env, sessionID)),
    );
    for (const result of results) {
      if (result.status === 'rejected') rethrowAbort(result.reason);
    }
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index];
      if (result.status !== 'fulfilled') continue;
      const found = result.value.find((request) => request.id === requestID);
      if (!found) continue;
      return {
        request:
          typeof found.sessionID === 'string'
            ? found
            : { ...found, sessionID: ids[index] },
        sessionID: typeof found.sessionID === 'string' ? found.sessionID : ids[index],
      };
    }
    return null;
  }

  function permissionChoice(env, list) {
    const focus = focusOf(env);
    const ordered = list
      .slice()
      .sort((a, b) => Number(b.sessionID === focus) - Number(a.sessionID === focus));
    const refs = {};
    const choices = ordered.map((request) => {
      const session = sessionById(env, request.sessionID);
      const token = addRef(env, 'p', request.id, refs);
      return {
        ref: token,
        request_id: request.id,
        session_id: request.sessionID,
        title: sessionTitle(session),
        project: sessionProject(session),
        action: actionSpeech(request.action),
      };
    });

    const spoken = choices
      .slice(0, 3)
      .map((choice) => {
        const where = choice.project ? ` in ${truncate(choice.project, 16)}` : '';
        return `${quote(truncate(choice.title, 30))}${where} wants to ${truncate(choice.action, 26)}`;
      });
    const say = `${ordered.length} approvals are waiting: ${speakList(spoken, 3)}. Which one?`;
    return Core.fail(say, { needs: 'choice', refs, choices });
  }

  const HIGH_RULES = [
    { pattern: /git\s+push[^\n]*--force\b/i, phrase: 'this force-pushes' },
    {
      pattern: /\brm\b[^\n]*(?:\s-[a-zA-Z]*r[a-zA-Z]*\b|\s--recursive\b)/i,
      phrase: 'this deletes files',
    },
    { pattern: /git\s+reset\s+--hard/i, phrase: 'this throws away local changes' },
    { pattern: /git\s+clean\b/i, phrase: 'this deletes untracked files' },
    { pattern: /git\s+checkout\s+--/i, phrase: 'this overwrites local changes' },
    { pattern: /git\s+push\b/i, phrase: 'this pushes to a remote' },
    { pattern: /\bsudo\b/i, phrase: 'this runs as an administrator' },
    { pattern: /curl[^\n|]*\|\s*(?:ba)?sh\b/i, phrase: 'this runs a script from the internet' },
    { pattern: /chmod\s+-[a-zA-Z]*R/, phrase: 'this changes permissions across a folder' },
    { pattern: /\bdrop\s+table\b/i, phrase: 'this deletes a database table' },
    { pattern: /--force\b/i, phrase: 'this forces the operation' },
    { pattern: /\.env\b/i, phrase: 'this touches an environment file' },
    { pattern: /\bid_rsa\b/i, phrase: 'this touches a private key' },
    { pattern: /credentials/i, phrase: 'this touches stored credentials' },
  ];

  function absolutePaths(text) {
    const value = String(text == null ? '' : text).replace(/https?:\/\/\S+/gi, ' ');
    const paths = [];
    const pattern = /(?:^|[\s"'=:(])((?:\/[A-Za-z0-9._@%+~-]+)+)/g;
    let match = pattern.exec(value);
    while (match) {
      const path = match[1].replace(/[.,;:]+$/, '');
      if (path && path.length > 1) paths.push(path);
      match = pattern.exec(value);
    }
    return paths;
  }

  function outsideProject(path, directory) {
    if (!directory || typeof directory !== 'string' || directory.charAt(0) !== '/') return false;
    const root = directory.replace(/\/+$/, '');
    if (!root || root === '/') return false;
    const clean = path.replace(/\/+$/, '');
    return clean !== root && !clean.startsWith(`${root}/`);
  }

  function outsideLooking(resources) {
    return resources.some((resource) => {
      const text = collapse(resource).replace(/https?:\/\/\S+/gi, ' ');
      return /(?:^|[\s"'`(=])(?:~\/|\.\.\/)/.test(text);
    });
  }

  function localRisk(action, resources, directory) {
    const text = resources.join('\n');
    const outside =
      outsideLooking(resources) ||
      resources.some((resource) =>
        absolutePaths(resource).some((path) => outsideProject(path, directory)),
      );

    for (const rule of HIGH_RULES) {
      if (!rule.pattern.test(text)) continue;
      let phrase = rule.phrase;
      if (outside && (phrase === 'this deletes files' || phrase === 'this force-pushes')) {
        phrase = `${phrase} outside the project`;
      }
      return { level: 'high', phrase };
    }
    if (outside) return { level: 'high', phrase: 'this reaches outside the project' };

    const actionText = normalize(action);
    if (
      /(?:^|\s)(read|list|grep|glob|fetch|webfetch|websearch|search|view|cat)(?:\s|$)/.test(
        actionText,
      )
    ) {
      return { level: 'low', phrase: '' };
    }
    return { level: 'medium', phrase: '' };
  }

  function readRisk(value) {
    if (typeof value === 'string') {
      const level = value.toLowerCase();
      return ['low', 'medium', 'high'].includes(level) ? { level, phrase: '' } : null;
    }
    if (!value || typeof value !== 'object') return null;
    const raw = value.level || value.risk || value.severity;
    const level = typeof raw === 'string' ? raw.toLowerCase() : '';
    if (!['low', 'medium', 'high'].includes(level)) return null;
    const reason =
      (typeof value.phrase === 'string' && value.phrase) ||
      (typeof value.reason === 'string' && value.reason) ||
      (typeof value.say === 'string' && value.say) ||
      (typeof value.message === 'string' && value.message) ||
      '';
    return { level, phrase: plainSpeech(reason, 60) };
  }

  function riskRank(level) {
    return level === 'high' ? 2 : level === 'medium' ? 1 : 0;
  }

  async function classifyRisk(env, request, session) {
    const resources = (Array.isArray(request.resources)
      ? request.resources
      : typeof request.resources === 'string'
        ? [request.resources]
        : []
    ).filter((resource) => typeof resource === 'string' && resource.trim());
    const action = typeof request.action === 'string' ? request.action : '';
    const metadata = request.metadata && typeof request.metadata === 'object' ? request.metadata : {};
    const directory =
      (session && typeof session.directory === 'string' && session.directory) ||
      (typeof metadata.directory === 'string' ? metadata.directory : '');
    const local = localRisk(action, resources, directory);
    const observe = window.VoiceToolsObserve;
    if (!observe || typeof observe.permissionRisk !== 'function') return local;

    let best = local;
    for (const resource of resources.slice(0, 8)) {
      try {
        const value = observe.permissionRisk(resource, action, directory);
        const resolved = value && typeof value.then === 'function' ? await value : value;
        const mapped = readRisk(resolved);
        if (mapped && riskRank(mapped.level) > riskRank(best.level)) {
          best = {
            level: mapped.level,
            phrase:
              mapped.phrase ||
              (outsideLooking([resource])
                ? 'this reaches outside the project'
                : 'this looks risky'),
          };
        } else if (mapped && mapped.phrase && !best.phrase) {
          best = { level: best.level, phrase: mapped.phrase };
        }
      } catch {
        continue;
      }
    }
    return best;
  }

  function actionSpeech(action) {
    const text = normalize(action);
    if (!text) return 'do something';
    if (/(bash|shell|command|terminal|exec|run)/.test(text)) return 'run a shell command';
    if (/(edit|write|patch|apply|modify)/.test(text)) return 'edit a file';
    if (/(delete|remove|unlink|rm)\b/.test(text)) return 'delete something';
    if (/(read|view|show)/.test(text)) return 'read a file';
    if (/(webfetch|fetch|http|url|browser|web)/.test(text)) return 'fetch a web page';
    if (/(grep|glob|search|list|find)/.test(text)) return 'search the project';
    if (/(create|mkdir|touch)/.test(text)) return 'create a file';
    if (/(move|rename)/.test(text)) return 'rename or move something';
    if (/(external|outside|directory)/.test(text)) return 'reach outside the project';
    return `use ${plainSpeech(action, 30)}`;
  }

  function targetSpeech(resources) {
    const list = (Array.isArray(resources)
      ? resources
      : typeof resources === 'string'
        ? [resources]
        : []
    ).filter((resource) => typeof resource === 'string' && resource.trim());
    if (!list.length) return '';

    const first = list[0].trim();
    if (/^(?:https?:\/\/|www\.)/i.test(first)) return 'a web link';

    const text = cleanResource(first);
    if (!text) return '';
    if (text.length <= 120) return quote(text);
    return `a long command starting with ${plainSpeech(text, 40)}`;
  }

  function permissionSentence(request, session, risk) {
    const title = sessionTitle(session);
    const project = sessionProject(session);
    const action = actionSpeech(request.action);
    const target = targetSpeech(request.resources);
    let say = `${quote(title)}${project ? ` in ${project}` : ''} wants to ${action}${target ? ` ${target}` : ''}.`;

    const message = typeof request.message === 'string' ? collapse(request.message) : '';
    const riskPhrase = risk.level === 'high' ? risk.phrase || 'this is risky' : '';
    const riskSentence = riskPhrase
      ? `${sentenceCase(riskPhrase).replace(/[.!?]+$/, '')}.`
      : '';

    if (message && message.length <= 120) {
      const room = MAX_SAY - say.length - riskSentence.length - 16;
      if (room >= 30) {
        const spoken = plainSpeech(message, Math.min(120, room));
        if (spoken) say += ` It says: ${quote(spoken)}.`;
      }
    }
    if (riskSentence) say += ` ${riskSentence}`;
    return say;
  }

  function confirmSentence(request, session) {
    const title = sessionTitle(session);
    const action = actionSpeech(request.action);
    const target = targetSpeech(request.resources);
    return `To confirm: let ${quote(title)} ${action}${target ? ` ${target}` : ''}, once. Say yes to confirm.`;
  }

  async function answerPermission(args, env) {
    const rawDecision = typeof args.decision === 'string' ? normalize(args.decision) : '';
    if (rawDecision.includes('always')) {
      arm = null;
      return Core.fail('Always allow has to be set at the desk. I can approve just this once.');
    }

    const decision = /^(approve|allow|once|approve once|approve_once)$/.test(rawDecision)
      ? 'approve_once'
      : /^(reject|deny|reject_once|deny_once)$/.test(rawDecision)
        ? 'reject'
        : '';
    if (!decision) {
      arm = null;
      return Core.fail('Do you want me to approve it once, or reject it?');
    }

    const refId = refValue(env, 'p', args.ref);
    let list;
    try {
      list = await listPermissions(env);
    } catch (error) {
      rethrowAbort(error);
      arm = null;
      return Core.fail('I could not check for approvals right now.');
    }

    let request = null;
    let scoped = null;
    if (refId) {
      request = list.find((item) => item.id === refId) || null;
      if (request) {
        permissionSessions.set(request.id, request.sessionID);
      } else {
        let scanned = null;
        const cached = permissionSessions.get(refId);
        if (cached) {
          try {
            const scopedList = await listSessionPermissions(env, cached);
            const found = scopedList.find((item) => item.id === refId);
            if (found) {
              scanned = {
                request:
                  typeof found.sessionID === 'string'
                    ? found
                    : { ...found, sessionID: cached },
                sessionID: cached,
              };
            } else {
              permissionSessions.delete(refId);
            }
          } catch (error) {
            rethrowAbort(error);
          }
        }

        if (!scanned) {
          try {
            scanned = await findPermissionInSessions(env, refId);
          } catch (error) {
            rethrowAbort(error);
            arm = null;
            return Core.fail('I could not check that approval right now.');
          }
        }
        if (!scanned) {
          permissionSessions.delete(refId);
          arm = null;
          return Core.fail('That was already handled.');
        }
        request = scanned.request;
        scoped = scanned.sessionID;
        permissionSessions.set(request.id, scoped);
      }
    } else {
      if (!list.length) {
        arm = null;
        return Core.fail('Nothing is waiting for approval right now.');
      }
      const focus = focusOf(env);
      const focused = focus ? list.filter((item) => item.sessionID === focus) : [];
      if (focused.length === 1) request = focused[0];
      else if (list.length === 1) request = list[0];
      else {
        arm = null;
        return permissionChoice(env, list);
      }
    }

    permissionSessions.set(request.id, request.sessionID);

    let verified;
    try {
      verified = await listPermissions(env);
    } catch (error) {
      rethrowAbort(error);
      arm = null;
      return Core.fail('I could not check that approval right now.');
    }

    const current = verified.find((item) => item.id === request.id);
    if (current) {
      request = current;
    } else if (scoped) {
      let scopedList;
      try {
        scopedList = await listSessionPermissions(env, scoped);
      } catch (error) {
        rethrowAbort(error);
        arm = null;
        return Core.fail('I could not check that approval right now.');
      }
      const found = scopedList.find((item) => item.id === request.id);
      if (!found) {
        arm = null;
        return Core.fail('That was already handled.');
      }
      request =
        typeof found.sessionID === 'string'
          ? found
          : { ...found, sessionID: scoped };
    } else {
      arm = null;
      return Core.fail('That was already handled.');
    }
    permissionSessions.set(request.id, request.sessionID);

    const session = await loadSession(env, request.sessionID);
    const title = sessionTitle(session);
    const refs = {};
    const token = addRef(env, 'p', request.id, refs);
    const extras = {
      request_id: request.id,
      session_id: request.sessionID,
      title,
      project: sessionProject(session),
      ...(token ? { ref: token, refs } : {}),
    };

    if (decision === 'reject') {
      const reason = typeof args.reason === 'string' ? collapse(args.reason) : '';
      try {
        await env.post(
          `/api/session/${encode(request.sessionID)}/permission/${encode(request.id)}/reply`,
          { decision: 'reject', ...(reason ? { message: reason } : {}) },
        );
      } catch (error) {
        rethrowAbort(error);
        arm = null;
        if (statusOf(error) === 404) return Core.fail('That was already handled.', extras);
        return Core.fail('I could not answer that request. Nothing changed.', extras);
      }
      arm = null;
      const brief = plainSpeech(reason, 80).replace(/[.!?]+$/, '');
      const say = brief ? `Rejected, and I told it why: ${brief}.` : 'Rejected, and I told it why.';
      return Core.ok(say, { ...extras, decision: 'reject' });
    }

    const risk = await classifyRisk(env, request, session);
    const gated = risk.level !== 'low';
    const confirming = args.confirm === true;
    const detail = permissionSentence(request, session, risk);

    if (gated && !confirming) {
      arm = {
        id: request.id,
        decision: 'approve_once',
        at: Date.now(),
        mark: markOf(env),
        turn: turnOf(env),
      };
      return Core.fail(confirmSentence(request, session), {
        ...extras,
        needs: 'confirm',
        risk: risk.level,
        decision: 'approve_once',
        detail,
      });
    }

    if (gated && confirming) {
      const fresh = arm && Date.now() - arm.at < ARM_TTL;
      const match = fresh && arm.id === request.id && arm.decision === 'approve_once';
      const turn = turnOf(env);
      const spokeAgain = !arm || arm.turn == null || turn == null || turn > arm.turn;
      const prompt = confirmSentence(request, session);
      const target = targetSpeech(request.resources).replace(/^"|"$/g, '');
      if (!match || !spokeAgain || !heardYes(env, arm.mark, [prompt, detail, title, target])) {
        arm = null;
        return Core.fail("I didn't hear a clear yes, so I haven't approved it.", extras);
      }
    }

    try {
      await env.post(
        `/api/session/${encode(request.sessionID)}/permission/${encode(request.id)}/reply`,
        { decision: 'once' },
      );
    } catch (error) {
      rethrowAbort(error);
      arm = null;
      if (statusOf(error) === 404) return Core.fail('That was already handled.', extras);
      return Core.fail('I could not approve that request. Nothing changed.', extras);
    }

    arm = null;
    return Core.ok(`Approved once. ${quote(title)} is continuing.`, {
      ...extras,
      decision: 'once',
      risk: risk.level,
      detail,
    });
  }

  async function listSessionForms(env, sessionID) {
    const body = await env.get(`/api/session/${encode(sessionID)}/form`);
    const data = Array.isArray(body) ? body : body && Array.isArray(body.data) ? body.data : [];
    return data
      .filter((form) => form && typeof form.id === 'string')
      .map((form) => ({ ...form, sessionID: form.sessionID || sessionID }));
  }

  async function listAllForms(env) {
    const body = await env.get('/api/form');
    const data = Array.isArray(body) ? body : body && Array.isArray(body.data) ? body.data : [];
    return data.filter(
      (form) => form && typeof form.id === 'string' && typeof form.sessionID === 'string',
    );
  }

  function rememberForm(env, form, refs) {
    if (!form || typeof form.id !== 'string' || typeof form.sessionID !== 'string') return null;
    formSessions.set(form.id, form.sessionID);
    return addRef(env, 'f', form.id, refs);
  }

  function formChoice(env, forms) {
    const focus = focusOf(env);
    const ordered = forms
      .slice()
      .sort((a, b) => Number(b.sessionID === focus) - Number(a.sessionID === focus));
    const refs = {};
    const choices = ordered.map((form) => {
      const session = sessionById(env, form.sessionID);
      const token = rememberForm(env, form, refs);
      return {
        ref: token,
        form_id: form.id,
        session_id: form.sessionID,
        title: plainSpeech(form.title, 40) || 'a form',
        session_title: sessionTitle(session),
        project: sessionProject(session),
      };
    });

    const spoken = choices.slice(0, 3).map((choice) => {
      const title = truncate(choice.title, 24);
      const where = choice.project
        ? `${truncate(choice.session_title, 28)} in ${truncate(choice.project, 18)}`
        : truncate(choice.session_title, 32);
      return `${quote(title)} in ${where}`;
    });
    const say = `${ordered.length} forms are waiting: ${speakList(spoken, 3)}. Which one?`;
    return Core.fail(say, { needs: 'choice', refs, choices });
  }

  async function resolveForm(env) {
    const focus = focusOf(env);
    let focused = null;
    if (focus) {
      try {
        focused = await listSessionForms(env, focus);
      } catch (error) {
        rethrowAbort(error);
        focused = null;
      }
    }

    if (focused && focused.length === 1) {
      return { sessionID: focused[0].sessionID, formID: focused[0].id };
    }
    if (focused && focused.length > 1) {
      return { choice: formChoice(env, focused) };
    }

    let all;
    try {
      all = await listAllForms(env);
    } catch (error) {
      rethrowAbort(error);
      return { fail: Core.fail('I could not check for forms right now.') };
    }

    if (!all.length) return { fail: Core.fail('Nothing is waiting for an answer right now.') };
    if (all.length === 1) return { sessionID: all[0].sessionID, formID: all[0].id };
    return { choice: formChoice(env, all) };
  }

  async function formTargetFromRef(env, formID) {
    const known = formSessions.get(formID);
    if (known) return { sessionID: known, formID };

    const focus = focusOf(env);
    if (focus) {
      try {
        const focused = await listSessionForms(env, focus);
        const found = focused.find((form) => form.id === formID);
        if (found) {
          formSessions.set(formID, focus);
          return { sessionID: focus, formID };
        }
      } catch (error) {
        rethrowAbort(error);
      }
    }

    try {
      const all = await listAllForms(env);
      const found = all.find((form) => form.id === formID);
      if (found) {
        formSessions.set(formID, found.sessionID);
        return { sessionID: found.sessionID, formID };
      }
    } catch (error) {
      rethrowAbort(error);
    }

    const rows = sessionsOf(env)
      .filter((session) => session && typeof session.id === 'string' && session.id !== focus)
      .slice(0, 8);
    const results = await Promise.allSettled(
      rows.map((session) => listSessionForms(env, session.id)),
    );
    for (const result of results) {
      if (result.status === 'rejected') rethrowAbort(result.reason);
    }
    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      const found = result.value.find((form) => form.id === formID);
      if (found) {
        formSessions.set(formID, found.sessionID);
        return { sessionID: found.sessionID, formID };
      }
    }

    return null;
  }

  async function getFormDetail(env, sessionID, formID) {
    const body = await env.get(`/api/session/${encode(sessionID)}/form/${encode(formID)}`);
    return body && body.data ? body.data : body;
  }

  function draftFor(formID, sessionID) {
    let draft = drafts.get(formID);
    if (draft && Date.now() - draft.askedAt > DRAFT_TTL) {
      drafts.delete(formID);
      draft = null;
    }
    if (!draft) {
      draft = { answers: Object.create(null), askedAt: Date.now(), sessionID };
      drafts.set(formID, draft);
    }
    draft.sessionID = sessionID;
    return draft;
  }

  function nextRequired(fields, answers) {
    for (const field of fields) {
      if (!field || field.required !== true || !isVisible(field, answers)) continue;
      if (has(answers, field.key)) continue;
      return field;
    }
    return null;
  }

  async function cancelForm(env, sessionID, formID, reason) {
    const text =
      typeof reason === 'string' && reason.trim()
        ? reason.trim()
        : 'User asked the agent to decide.';
    const path = `/api/session/${encode(sessionID)}/form/${encode(formID)}`;
    const withReason = `${path}?message=${encodeURIComponent(text)}`;
    let cancelled = false;

    try {
      await env.del(withReason, { reason: text });
      cancelled = true;
    } catch (error) {
      rethrowAbort(error);
      if (statusOf(error) === 404 || statusOf(error) === 409) {
        drafts.delete(formID);
        return Core.fail('That form was already handled.');
      }
      try {
        await env.del(withReason);
        cancelled = true;
      } catch (second) {
        rethrowAbort(second);
        if (statusOf(second) === 404 || statusOf(second) === 409) {
          drafts.delete(formID);
          return Core.fail('That form was already handled.');
        }
        try {
          await env.del(path);
          cancelled = true;
        } catch (third) {
          rethrowAbort(third);
          if (statusOf(third) === 404 || statusOf(third) === 409) {
            drafts.delete(formID);
            return Core.fail('That form was already handled.');
          }
        }
      }
    }

    if (!cancelled) return Core.fail('I could not cancel that form right now.');
    drafts.delete(formID);
    const custom = typeof reason === 'string' && Boolean(reason.trim());
    return Core.ok(
      custom
        ? 'Cancelled that form and passed along your reason.'
        : 'Cancelled that form. I told the agent to decide.',
      { form_id: formID, session_id: sessionID, cancelled: true },
    );
  }

  async function answerForm(args, env) {
    let target = null;
    const refID = refValue(env, 'f', args.ref);
    if (refID) {
      target = await formTargetFromRef(env, refID);
      if (!target) return Core.fail('That form is no longer waiting.');
    }

    if (!target) {
      const resolved = await resolveForm(env);
      if (resolved.fail) return resolved.fail;
      if (resolved.choice) return resolved.choice;
      target = resolved;
    }

    const { sessionID, formID } = target;
    let detail;
    try {
      detail = await getFormDetail(env, sessionID, formID);
    } catch (error) {
      rethrowAbort(error);
      if (statusOf(error) === 404) {
        drafts.delete(formID);
        return Core.fail('That form was already handled.');
      }
      return Core.fail('I could not open that form right now.');
    }

    if (!detail || typeof detail.id !== 'string') {
      return Core.fail('I could not read that form.');
    }

    const status = detail.state && typeof detail.state.status === 'string' ? detail.state.status : 'pending';
    if (status !== 'pending') {
      drafts.delete(formID);
      if (status === 'answered') return Core.fail('That form was already answered.');
      if (status === 'cancelled') return Core.fail('That form was already cancelled.');
      return Core.fail('That form is no longer waiting.');
    }

    formSessions.set(detail.id, sessionID);
    const refs = {};
    const token = rememberForm(env, { id: detail.id, sessionID, title: detail.title }, refs);
    const formSession = sessionById(env, sessionID) || (await loadSession(env, sessionID));
    const extras = {
      form_id: detail.id,
      session_id: sessionID,
      ...(formSession
        ? { session_title: sessionTitle(formSession), project: sessionProject(formSession) }
        : {}),
      ...(token ? { ref: token } : {}),
      ...(Object.keys(refs).length ? { refs } : {}),
    };

    if (args.cancel === true) return cancelForm(env, sessionID, detail.id, args.reason);

    const fields = (Array.isArray(detail.fields) ? detail.fields : []).filter(
      (field) => field && typeof field.key === 'string',
    );
    if (!fields.length) return Core.fail('That form has nothing to answer.', extras);

    const draft = draftFor(detail.id, sessionID);
    const supplied =
      args.answers && typeof args.answers === 'object' && !Array.isArray(args.answers)
        ? args.answers
        : {};

    let pending = draft.pending && Date.now() - draft.pending.at <= 2 * 60_000 ? draft.pending : null;
    if (draft.pending && !pending) draft.pending = null;
    const answered = [];

    if (pending) {
      const pendingField = fields.find((field) => field.key === pending.key);
      if (!pendingField) {
        draft.pending = null;
        pending = null;
      } else if (
        heardYes(env, pending.mark, [pending.value, plainSpeech(pending.value, LONG_STRING)])
      ) {
        draft.answers[pendingField.key] = pending.value;
        answered.push(fieldLabel(pendingField));
        draft.pending = null;
        pending = null;
      } else if (heardNo(env, pending.mark, [pending.value, plainSpeech(pending.value, LONG_STRING)])) {
        draft.pending = null;
        pending = null;
      }
    }

    let unmatched = '';
    for (const key of Object.keys(supplied)) {
      const raw = supplied[key];
      if (raw === undefined || raw === null) continue;

      const field = findField(key, fields);
      if (!field) {
        unmatched = key;
        continue;
      }

      if (draft.pending && draft.pending.key === field.key) {
        if (sameAnswer(draft.pending.value, raw)) {
          draft.answers[field.key] = draft.pending.value;
          answered.push(fieldLabel(field));
          draft.pending = null;
          continue;
        }
        draft.pending = null;
      }

      if (has(draft.answers, field.key) && sameAnswer(draft.answers[field.key], raw)) continue;

      const mapped = mapAnswer(field, raw, { env, draft, form: detail });
      if (mapped.external) return externalResult(detail, sessionID, extras);
      if (mapped.ask) return answerResult(mapped.ask, extras);
      if (mapped.confirm) {
        draft.pending = {
          key: field.key,
          value: mapped.value,
          at: Date.now(),
          mark: markOf(env),
        };
        draft.askedAt = Date.now();
        return answerResult(`I heard: ${mapped.readback}. Say yes to keep it.`, extras);
      }
      if (mapped.value !== undefined) {
        draft.answers[field.key] = mapped.value;
        answered.push(fieldLabel(field));
        draft.askedAt = Date.now();
      }
    }

    if (draft.pending) {
      return answerResult(
        "I didn't hear a clear yes. Say yes to keep it, or tell me the answer again.",
        extras,
      );
    }

    const next = nextRequired(fields, draft.answers);
    if (next) {
      if (fieldKind(next) === 'external') return externalResult(detail, sessionID, extras);
      draft.askedAt = Date.now();
      const prefix = unmatched ? "I couldn't match one of those answers to a field. " : '';
      return answerResult(`${prefix}${fieldQuestion(detail, next)}`, extras);
    }

    const answer = Object.create(null);
    for (const field of fields) {
      if (!has(draft.answers, field.key)) continue;
      if (!isVisible(field, draft.answers)) continue;
      answer[field.key] = draft.answers[field.key];
    }

    try {
      await env.post(`/api/session/${encode(sessionID)}/form/${encode(detail.id)}/reply`, {
        answer,
      });
    } catch (error) {
      rethrowAbort(error);
      const statusCode = statusOf(error);
      if (statusCode === 404 || statusCode === 409) {
        drafts.delete(detail.id);
        return Core.fail('That form was already handled.', extras);
      }
      if (statusCode < 400 || statusCode >= 500) {
        return Core.fail("I couldn't submit that form right now. The answers are still here.", extras);
      }
      const message = plainSpeech(messageOf(error), 140);
      const said = message && !/[.!?]$/.test(message) ? `${message}.` : message;
      const discussed = said
        ? fields.find((field) => {
            const title = normalize(field.title);
            const key = normalize(field.key);
            const body = normalize(said);
            return (title && body.includes(title)) || (key && body.includes(key));
          })
        : null;
      const prefix =
        discussed && !normalize(said).startsWith(normalize(fieldLabel(discussed)))
          ? `${fieldLabel(discussed)}: `
          : '';
      if (said) {
        return Core.fail(`${prefix}${said} Try again.`, { ...extras, needs: 'answer' });
      }
      return Core.fail('The form did not accept that answer. Try again.', {
        ...extras,
        needs: 'answer',
      });
    }

    drafts.delete(detail.id);
    const single = answered.length === 1 ? answered[0] : '';
    return Core.ok(single ? `Answered ${single} and submitted.` : 'Submitted.', {
      ...extras,
      submitted: true,
      title: plainSpeech(detail.title, 60),
    });
  }

  async function webSearch(args, env) {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) return Core.fail('What should I search for?');
    if (query.length > 200) return Core.fail('That query is too long. Try a shorter one.');

    let results = Number(args.results);
    if (!Number.isInteger(results)) results = 2;
    results = Math.min(3, Math.max(1, results));

    const recencyValue = typeof args.recency === 'string' ? args.recency.toLowerCase() : 'any';
    const recency = ['any', 'day', 'week', 'month', 'year'].includes(recencyValue)
      ? recencyValue
      : 'any';

    const turn = markOf(env);
    if (searchTurn.mark !== turn) searchTurn = { mark: turn, count: 0 };
    if (searchTurn.count >= SEARCH_TURNS) {
      return Core.fail("I've searched twice. Want a session to research it properly?");
    }
    searchTurn.count += 1;

    let body;
    try {
      body = await env.post('/local/exa/search', { query, results, recency });
    } catch (error) {
      rethrowAbort(error);
      const message = messageOf(error).toLowerCase();
      const statusCode = statusOf(error);
      if (statusCode === 504 || message.includes('timeout')) {
        return Core.fail('The search timed out.');
      }
      if (statusCode === 503 || message.includes('unavailable')) {
        return Core.fail("Search isn't set up right now.");
      }
      if (statusCode === 429 || message.includes('rate_limited')) {
        return Core.fail('Too many searches; give it a minute.');
      }
      return Core.fail('The search failed.');
    }

    const raw = body && Array.isArray(body.results) ? body.results : [];
    const refs = {};
    const sources = [];
    const stored = [];

    for (const item of raw) {
      if (!item || typeof item.url !== 'string') continue;
      const url = item.url.trim();
      if (!url) continue;

      const title = collapse(item.title);
      const highlight = plainSpeech(item.highlight, 240);
      const published = typeof item.published === 'string' ? item.published : null;
      const name = prettySource(item.source);
      const when = published ? relative(Date.parse(published)) : '';

      sources.push({ name, when, text: highlight });
      stored.push({
        title,
        url,
        published,
        highlight: collapse(item.highlight),
      });
      addRef(env, 'w', url, refs);
    }

    try {
      if (env.lastSearch && typeof env.lastSearch.set === 'function') {
        env.lastSearch.set({ sources: stored, results: stored, at: Date.now() });
      }
    } catch {
    }

    const say = sources.length
      ? `Found ${sources.length} source${sources.length === 1 ? '' : 's'}.`
      : "I couldn't find anything on that.";
    return Core.ok(say, { sources, refs });
  }

  function endCallTool(env) {
    if (!endScheduled) {
      endScheduled = true;
      setTimeout(() => {
        endScheduled = false;
        try {
          env.endCall();
        } catch {
        }
      }, 2500);
    }
    return Core.ok('Bye.');
  }

  function setAnnouncements(args, env) {
    const mode = typeof args.mode === 'string' ? args.mode.toLowerCase() : '';
    if (!['all', 'blocking_only', 'off'].includes(mode)) {
      return Core.fail('I can announce everything, only things that need you, or stay quiet. Which?');
    }

    const given = args.minutes !== undefined && args.minutes !== null;
    let minutes = 0;
    if (given) {
      const number = Number(args.minutes);
      if (!Number.isFinite(number)) return Core.fail('How many minutes should that last?');
      minutes = Math.min(120, Math.max(1, Math.trunc(number)));
    }

    try {
      env.setAnnouncements(mode, minutes);
    } catch {
      return Core.fail('I could not change announcements right now.');
    }

    const span = given
      ? mode === 'blocking_only'
        ? `for ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
        : `for the next ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
      : 'until you change it';
    let say;
    if (mode === 'blocking_only') {
      say = `Okay, I'll only interrupt you when something needs you, ${span}.`;
    } else if (mode === 'all') {
      say = `I'll announce finished sessions ${span}.`;
    } else {
      say = `I'll stay quiet ${span}.`;
    }

    return Core.ok(say, { mode, minutes: given ? minutes : null });
  }

  async function run(name, args, env) {
    const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    try {
      switch (name) {
        case 'answer_permission':
          return await answerPermission(input, env);
        case 'answer_form':
          return await answerForm(input, env);
        case 'web_search':
          return await webSearch(input, env);
        case 'end_call':
          return endCallTool(env);
        case 'set_announcements':
          return setAnnouncements(input, env);
        default:
          return null;
      }
    } catch (error) {
      if (error && error.kind === 'aborted') throw error;
      return Core.fail('Something went wrong with that request.');
    }
  }

  window.VoiceToolsAction = {
    definitions: () => DEFINITIONS.slice(),
    run,
  };
})();
