# Browser module contracts

`public/app.js` is the integrator. Tool behaviour lives in small, dependency-free
modules loaded before it. This file is the contract; keep it in sync when a signature
changes.

Script order in `public/index.html`:

```html
<script src="/voice-core.js" defer></script>
<script src="/tools-observe.js" defer></script>
<script src="/tools-control.js" defer></script>
<script src="/tools-action.js" defer></script>
<script src="/notifier.js" defer></script>
<script src="/app.js" defer></script>
```

## Shared types

```js
// Every tool returns this object; app.js JSON-encodes it for the model.
Result = {
  ok: boolean,
  say: string,                 // <= 350 chars, plain speech, no markdown/IDs/URLs
  refs?: Record<string,string>,// token -> real id/url, kept browser-side only
  needs?: 'choice' | 'confirm' | 'answer',
  also?: string,               // pending notification sentence, if any
  sources?: Array<{ name: string, when: string, text: string }>,
  ...toolSpecific
}

// Tool definition, before app.js strips `tier`.
Definition = {
  type: 'function',
  name: string,
  description: string,
  tier: 'core' | 'extended',
  parameters: JSONSchema
}
```

`core` tools go to both engines. `extended` tools go only to the GPT-Live delegator.
`web_search` is `core` but is omitted entirely when `/local/exa/status` reports
`available: false`.

## `public/voice-core.js`

Exposed as `window.VoiceCore`:

```js
{
  MAX_SAY, collapse(text), truncate(text, max), sentenceTrim(text, max = 350),
  speakList(items, limit = 3), stripCode(text), relative(ms, now), speakPath(dir),
  prettySource(host), normalize(text), tokens(text),
  ok(say, extra), fail(say, extra),
  Refs,                        // class: add(prefix, value) -> token, get(token), clear()
  createResolver(env)          // see Resolver below
}
```

Resolver:

```js
resolver.resolve(input) -> { session } | { choice: Session[], say } | { say }
resolver.setCandidates(sessions)
resolver.candidates()
resolver.reset()
```

It accepts a ref token (`s1`), a pronoun/empty string (focus), an ordinal against the
last candidate list, or a fuzzy title/project fragment.

## `env` passed to every tool module

`app.js` creates one object per call and passes it to `run()`:

```js
{
  get(path),                   // GET  /api/...  -> parsed body; throws AppError
  post(path, body),            // POST /api/...  -> parsed body; throws AppError
  patch(path, body),           // PATCH /api/...
  put(path, body),             // PUT /local/board/...
  del(path),                   // DELETE /api/... -> parsed body; throws AppError
  sessions(),                  // [{ id, title, directory, updated, busy, outcome }]
  addSession(row),             // upsert one session into the client list
  board,                       // VoiceBoard client, or null
  currentId(), focusId(), setFocus(id),
  refs,                        // VoiceCore.Refs (session refs)
  resolver,                    // VoiceCore.createResolver(...)
  engine,                      // 'grok' | 'live'
  userTurns(),                 // monotonic count of user speech turns
  transcriptSince(mark), transcriptMark(),  // confirmed user speech only
  endCall(),
  setAnnouncements(mode, minutes),
  notifier,                    // { watch(id), mode(), summary() } | null
  lastSearch: { get(), set(value) },
  earcon(kind),                // 'tick' | 'notice'
  now()
}
```

Modules must not touch `window` state, DOM, transport objects, or each other. They
return a `Result`; `app.js` owns encoding, transcript, and call lifecycle.

## Tool modules

Each module exposes exactly:

```js
window.VoiceToolsX = {
  definitions(): Definition[],
  async run(name, args, env): Promise<Result | null> // null when not handled
}
```

`run` must never throw for expected conditions; return `env`-free `VoiceCore.fail(...)`
instead. `app.js` still catches unexpected throws and turns them into a failed result.

- `tools-observe.js` — `status`, `read_reply`, `summarize_changes`,
  `ask_session`, `list_options`, `wait_for`
- `tools-control.js` — `send_message`, `interrupt`, `new_session`, `run_command`,
  `rename_session`, `compact_session`, `set_agent_model`
- `tools-action.js` — `answer_permission`, `answer_form`, `web_search`, `end_call`,
  `set_announcements`
- `tools-board.js` — `board`, `move_task`

## `public/board.js`

Exposed as `window.VoiceBoard`:

```js
create({ get, put, patch, del }) -> {
  load({ fresh? }), tasks(), liveTasks(), untracked(), byId(id), counts(), digest(),
  add(id, { status }), setStatus(id, status, { ifStatus, note, pending, source }),
  setPending(id, text), remove(id), advance(id),
  rev(), live(), warning(), clearWarning(),
  subscribe(fn) -> unsubscribe
}
```

`load({ fresh: true })` waits for any request already in flight and then refetches, so a
read after a mutation cannot return an older snapshot. `setStatus` and `add` return the
proxy body (`{ rev, task, released? }`) after refreshing the cache.

`advance(id)` is the only automatic transition: `todo → doing`, or `done → doing` when new
work reopens a card. It refetches first and uses `ifStatus`, so a concurrent move is a
no-op. The client keeps a signature of the snapshot and only notifies subscribers when
revision, liveness, warning, a card's status/busy/approvals/note/title, or the untracked
list changed.

## `public/notifier.js`

Exposed as `window.VoiceNotifier`:

```js
create(env) -> {
  start(), stop(),
  watch(sessionID),
  setMode(mode, minutes),      // 'all' | 'blocking_only' | 'off'
  mode(),
  take(),                      // -> Notice | null; caller decides floor control
  consume(notice),             // mark delivered
  counts(),                    // { blocking, finished }
  reconcile()                  // force a refresh now
}
```

```js
Notice = {
  key: string,                 // dedupe key
  kind: 'permission' | 'form' | 'finished' | 'failed',
  priority: 1 | 2,             // 1 = blocking, 2 = finished
  sessionID: string,
  sessionTitle: string,
  say: string,                 // one spoken sentence
  detail?: string,             // fuller text for status/read-back
  at: number
}
```

`notifier` only reads. It never approves, answers, or injects. `app.js` decides when a
notice may be spoken and how to deliver it.

## `server.js` local routes

- `GET /local/exa/status` → `{ available: boolean }`
- `POST /local/exa/search` → `{ results: [{ title, source, published, highlight, url }], ms }`

Both are proxy-local, never forwarded upstream. The Exa key never reaches the browser.
