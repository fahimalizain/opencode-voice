# Module contracts

`public/app.js` and `voice-session.js` are the two integrators. Tool behaviour lives in
small, dependency-free modules loaded before them. This file is the contract; keep it in
sync when a signature changes.

Script order in `public/index.html`:

```html
<script src="/voice-core.js" defer></script>
<script src="/board.js" defer></script>
<script src="/tools-observe.js" defer></script>
<script src="/tools-control.js" defer></script>
<script src="/tools-action.js" defer></script>
<script src="/tools-board.js" defer></script>
<script src="/notifier.js" defer></script>
<script src="/voice-prompts.js" defer></script>
<script src="/app.js" defer></script>
```

`tool-runtime.js` loads the same files (except `app.js`) into `node:vm` for the Grok server
session, in this order: `voice-core.js`, `board.js`, `tools-observe.js`,
`tools-control.js`, `tools-action.js`, `tools-board.js`, `notifier.js`.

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

## `public/voice-prompts.js`

UMD-style, usable from the browser (`window.VoicePrompts`) and Node
(`require('./public/voice-prompts.js')`):

```js
{
  CORE_RULES, LIVE_INSTRUCTIONS, DELEGATOR_INSTRUCTIONS, GROK_INSTRUCTIONS,
  grokInstructions({ boardDigest, sessionTitle, pendingNotices, conversationTail }),
  delegatorInstructions({ boardDigest, sessionTitle, pendingNotices, conversationTail })
}
```

GPT-Live's voice prompt and its Responses delegator prompt stay in the browser. The Grok
prompt and instruction builder are shared so the server builds exactly what the client
used to build.

## `env` passed to every tool module

The browser (`app.js`) and the Grok tool runtime (`tool-runtime.js`) provide the same
object shape:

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
  engine,                      // 'grok' (server tools) | 'live' (browser tools)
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

For Grok, `tool-runtime.js` implements `get/post/patch/put/del` by fetching
`http://127.0.0.1:${PORT}${path}`. The HTTP methods accept the same paths as the browser
and throw an error with `status` and `kind` (`http`, `network`, `aborted`) so the modules'
existing gates keep working. `signal` is the current tool round's abort signal; a
barge-in aborts read-only tools. The server keeps an `EventSource` shim over `fetch` for
`notifier.js`.

Modules must not touch `window` state, DOM, transport objects, or each other. They
return a `Result`; the host owns encoding, transcript, and call lifecycle.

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

- `tools-observe.js` — `status`, `read_reply`, `read_transcript`,
  `summarize_changes`, `ask_session`, `list_options`, `wait_for`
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

`notifier` only reads. It never approves, answers, or injects. The host decides when a
notice may be spoken and how to deliver it: `app.js` for GPT-Live, `voice-session.js` for
Grok. During a Grok call the browser does not start a delivering notifier.

## Server-side modules

### `voice-ws.js`

```js
attachVoiceWebSocket(server, { path = '/local/voice', onConnection(conn, req), log })
  -> detach()
```

Minimal RFC 6455 server: masked client frames, continuation frames, text/binary,
ping/pong, and close. No subprotocol or extensions are negotiated, and the socket only
serves this client, so it does not implement UTF-8 validation or permessage-deflate. A
browser `Origin`, when present, must match the request `Host`. `WebSocketConnection` emits
`message(data, isBinary)` and `close(code, reason)` and exposes `sendText`, `sendBinary`,
`ping`, and `close(code, reason)`. Binary frames are dropped rather than buffered past a
1 MB client backlog, so a stalled phone cannot grow the server heap with audio.

### `voice-session.js`

```js
createVoiceHub({ createCall, log }) -> { attach(client), close(code, reason), active }
createVoiceCall({
  client, initialSessionId, mintSession, createSocket, createRuntime, onClosed,
  noticeIntervalMs, instructionDelayMs, instructionSettleMs, providerReadyTimeoutMs
}) -> { start(), close(code, reason), endCall(), setFocus(id), state, runtime }
```

`createVoiceHub` enforces one active call: a new `attach` closes the old client with code
`4001` / reason `replaced` before installing the replacement. `createVoiceCall` owns the
xAI socket, instruction updates, tool rounds, notices, transcript marks, and timers.
`createSocket(url, protocols)` and `createRuntime(hooks)` are injected so
`scripts/voice-smoke.mjs` can run a fake provider without xAI.

`createRuntime(hooks)` must return:

```js
{
  init(), stop(),
  setFocus(id), sessionTitle(id),
  definitions(), digest(),
  announcementMode(), pendingNoticesLine(),
  run(name, args, signal), encodeResult(result),
  notifier                            // take/consume/counts
}
```

The hooks are `endCall`, `onFocus`, `transcriptMark`, `transcriptSince`, `userTurns`, and
`onBoardChange`.

### `tool-runtime.js`

```js
createToolRuntime({ baseUrl, searchAvailable, callbacks, log }) -> Runtime
loadVoiceModules(baseUrl) -> sandbox
NodeEventSource
```

Loads the public tool modules into `node:vm` with `window === globalThis === sandbox`,
creates `VoiceBoard` and `VoiceNotifier` over a loopback transport, and implements
`encodeResult` with the same ID scrub and 12,000-character cap as `app.js`.

## `server.js` local routes and upgrades

- `GET /local/exa/status` → `{ available: boolean }`
- `POST /local/exa/search` → `{ results: [{ title, source, published, highlight, url }], ms }`
- `GET /local/grok/status` → `{ available, model }`
- `GET /local/voice` (Upgrade) → same-origin Grok voice socket

All are proxy-local, never forwarded upstream. The Exa key and both xAI tokens never reach
the browser.
