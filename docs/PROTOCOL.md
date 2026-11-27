# Voice protocol

This app ports the minimal voice client from OpenCode v2.2.5's desktop app
(`packages/app/src/voice/*`) and adds a server-owned Grok Voice WebSocket path. The
upstream code is the reference for GPT-Live edge cases; this document records what this
client depends on.

## Engines

At startup the browser requests `GET /api/experimental/voice/models` and prefers:

1. `grok-voice-3.0` when the server has an xAI OAuth credential (`websocket` transport).
2. `gpt-live-1` when it is available (`webrtc` transport).

OpenAI Realtime and Gemini Live are listed by the experimental API but are not
implemented here.

## HTTP endpoints

All browser requests go to the local proxy, which injects Basic auth and forwards to the
OpenCode server. `/local/*` routes are handled by the proxy itself and are not forwarded.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/experimental/voice/models` | List voice models and credential availability |
| `GET` | `/local/grok/status` | Report whether an xAI OAuth credential exists |
| `GET` | `/local/exa/status` | Report whether an Exa API key is readable |
| `POST` | `/local/exa/search` | Proxy an Exa search with the server-side key |
| `GET` | `/local/board` | Task board joined with live sessions, active work, and approvals |
| `PUT` | `/local/board/{sessionID}` | Add a session to the board |
| `PATCH` | `/local/board/{sessionID}` | Move or annotate a card |
| `DELETE` | `/local/board/{sessionID}` | Remove a card without touching the session |
| `GET` (Upgrade) | `/local/voice` | Server-owned Grok voice WebSocket |
| `POST` | `/api/experimental/voice/session` | Create a server-brokered GPT-Live session |
| `GET` | `/api/session?limit=30&order=desc&parentID=null&archived=false` | Recent top-level sessions |
| `GET` | `/api/session/active` | Sessions whose agent is running now |
| `GET` | `/api/session/{id}` | One session's metadata |
| `GET` | `/api/session/{id}/message?limit=20&order=desc` | Session messages |
| `GET` | `/api/session/{id}/message?limit=200&cursor=…` | Older or newer messages; cursor already holds the order |
| `POST` | `/api/session/{id}/prompt` | Send `{ "text": "...", "delivery": "steer" \| "queue" }` |
| `POST` | `/api/session/{id}/interrupt` | Interrupt the active turn |
| `GET` | `/api/permission/request` | Pending permission requests |
| `POST` | `/api/session/{id}/permission/{requestID}/reply` | `{ decision: "once" \| "reject" }` |
| `GET` | `/api/session/{id}/form` | Pending agent questions |
| `POST` | `/api/session/{id}/form/{formID}/reply` | `{ answer: { field: value } }` |
| `GET` | `/api/session/{id}/diff` | Per-file diff for the last turn |
| `GET` | `/api/event` | SSE of native and plugin events |

The voice endpoints live under the experimental API. REST responses are mostly wrapped in
`{ "data": ... }`.

## Grok Voice (server-owned WebSocket)

### Availability

`GET /local/grok/status` returns `{ "available": true, "model": "grok-voice-3.0" }` when
an xAI OAuth credential with an access token exists. The browser merges that into the
model list because OpenCode's own voice-model endpoint only reports Grok as available for
API-key credentials, not OAuth.

### Server token broker

The browser never receives an xAI token and never connects to xAI. When a local voice
session starts, `server.js` reads the current xAI `oauth` access token from OpenCode's
SQLite database (`~/.local/share/opencode/opencode.db`), calls
`https://api.x.ai/v1/realtime/client_secrets` with
`{ "expires_after": { "seconds": 600 } }`, and opens
`wss://api.x.ai/v1/realtime?model=grok-voice-3.0` with the
`xai-client-secret.<ephemeral token>` subprotocol. The app never writes credentials.
OpenCode is expected to keep the OAuth access token refreshed. If it has expired, the xAI
call fails; the app does not switch engines mid-call.

### Local voice WebSocket

`GET /local/voice` with `Upgrade: websocket` is handled by `server.js` (hand-rolled RFC
6455, no extensions). It is not proxied to OpenCode. The browser uses `wss://` when the
page is HTTPS.

The first client message must be:

```json
{ "type": "start", "sessionId": "ses_..." }
```

`sessionId` is the viewed session; it seeds the instructions and tool focus. The server
mints the xAI session and replies when xAI accepts the session update.

Client to server:

| Message | Meaning |
| --- | --- |
| `{ "type": "start", "sessionId" }` | Begin the call for the viewed session |
| `{ "type": "focus", "sessionId" }` | The user tapped another card |
| `{ "type": "stop" }` | End the call |
| binary frame | Raw PCM16 little-endian, 24 kHz, mono microphone audio |
| close frame | End the call |

Server to client:

| Message | Meaning |
| --- | --- |
| `{ "type": "ready", "model" }` | xAI accepted the session; start sending mic audio |
| `{ "type": "speech_started" }` | Barge-in; stop all scheduled output immediately |
| `{ "type": "transcript", "role", "delta" }` | User or assistant caption delta |
| `{ "type": "activity", "text" }` | Status line; an empty string clears it |
| `{ "type": "notice", "say" }` | A background notice is being injected; play the earcon |
| `{ "type": "focus", "sessionId" }` | A tool changed the focused session |
| `{ "type": "end_call" }` | The model said goodbye; end the call locally |
| `{ "type": "error", "message" }` | Fatal call error; a close follows |
| binary frame | Raw PCM16 little-endian, 24 kHz, mono assistant audio |

The browser schedules output with `AudioBufferSourceNode` and tracks a next-start time.
On `speech_started` it stops every scheduled source and resets the clock.

### Single active session

`voice-session.js` keeps one active call in a hub. Attaching a new WebSocket closes the
old client with WebSocket code `4001` and reason `replaced` (plus a final `error`
message), tears down the old xAI socket, notifier, tool runner, timers, and audio, then
installs the new call. A connection that never sends `start` is closed after 15 seconds.
A new call therefore never waits for a stale one to expire.

### xAI events handled on the server

| xAI event | Server action |
| --- | --- |
| `session.updated` | Send `ready` to the browser, start the notice loop |
| `input_audio_buffer.speech_started` | Forward `speech_started`, cancel the active response, abort read-only tools |
| `conversation.item.input_audio_transcription.delta` / `.completed` | Update the user transcript, forward caption deltas |
| `response.output_audio_transcript.delta` / `.done` (and `response.audio_transcript.*`) | Update the assistant transcript, forward deltas |
| `response.output_audio.delta` (and `response.audio.delta`) | Base64-decode and send a binary PCM frame |
| `response.created` | Mark a response active |
| `response.output_item.done` | Collect `function_call` items |
| `response.function_call_arguments.done` | Collect the call if the item did not include arguments |
| `response.done` | Run collected calls, then request a follow-up response |
| `session.closed` | Close the call with an error |
| `error` | Ignore active-response collisions; otherwise fail the call |

The assistant audio format is negotiated as `audio/pcm` at 24 kHz. Incoming browser
binary frames are base64-encoded into
`{ "type": "input_audio_buffer.append", "audio": "..." }`. Up to 96 KB of microphone
audio is buffered before the provider is ready.

### Tool loop

1. Collect function calls from `response.output_item.done`,
   `response.function_call_arguments.done`, and `response.done`.
2. Run them serially in the server tool runtime.
3. For each result send:
   `{ "type": "conversation.item.create", "item": { "type": "function_call_output", "call_id": "...", "output": "..." } }`.
4. Send `{ "type": "response.create" }` unless the user spoke during the round, a
   notice is in flight, or the response was aborted.
5. On barge-in, send `{ "type": "response.cancel" }`.

### Instruction refresh

The server builds the Grok instructions from the shared prompt module plus the board
digest, viewed-session title, pending notice counts, and recent conversation tail. When
the focused session or board digest changes it sends a new `session.update`, at most once
per 15 seconds and only between responses, tool rounds, and notice turns.

## GPT-Live (WebRTC)

1. `GET /api/experimental/voice/models` and require `gpt-live-1` with
   `available: true` and `transports` containing `webrtc`.
2. Create the peer with no ICE servers:

   ```js
   new RTCPeerConnection({
     iceServers: [],
     bundlePolicy: "max-bundle",
     rtcpMuxPolicy: "require",
   })
   ```

3. Create the negotiated data channel before the offer:

   ```js
   peer.createDataChannel("oai-events", { negotiated: true, id: 4, ordered: true })
   ```

4. Add `audio` with `direction: "sendrecv"`, create the offer, set the local description,
   and wait until `iceGatheringState === "complete"`.
5. POST the SDP offer and apply the returned SDP answer.
6. Request the microphone with echo cancellation, noise suppression, and auto gain, then
   `replaceTrack` on the audio sender.

The browser talks to the provider directly after the SDP exchange; the OpenCode server is
not in the media path.

### Session payload

```json
{
  "model": "gpt-live-1",
  "session": {
    "model": "gpt-live-1",
    "instructions": "<live voice instructions>",
    "audio": { "output": { "voice": "marin" } },
    "delegation": {
      "type": "responses",
      "responses": {
        "model": "gpt-6.1-sol",
        "instructions": "<delegator instructions>",
        "tools": [ "<same four function tools>" ],
        "reasoning": { "effort": "low" }
      }
    }
  },
  "transport": {
    "type": "webrtc",
    "sdp": "<offer.sdp>",
    "dcid": 4
  }
}
```

`dcid` must match the data channel id. The server forwards `session` to the provider with
the model filled in.

### Data channel events

Server to client:

- `session.started`
- `session.input_transcript.delta`
- `session.output_transcript.delta`
- `session.delegation.created` with `delegation.id`
- `response.event` containing `response.created`, `response.output_item.done` with a
  `function_call`, and `response.completed` / `failed` / `incomplete` / `cancelled`
- `error`
- `session.closed`

Client to server, each with a UUID `event_id`:

- `response.item.create` with a `function_call_output`
- `response.create`
- `session.input_audio.mute` / `session.input_audio.unmute`
- `session.update` to replace delegation instructions
- `session.close`

### Tool loop

1. On `response.output_item.done` with a function call, buffer the call.
2. On `response.completed`, run the buffered calls in order.
3. Send one `response.item.create` per result, then one `response.create`.
4. A failed or cancelled response ends the call.

## Tools

The same dependency-free modules (`public/tools-*.js`) run in both places:

- **Grok:** `tool-runtime.js` loads them into a `node:vm` context and executes them on the
  server. The tool env's HTTP methods loop back to `http://127.0.0.1:<port>`, so the
  existing `/api/*` Basic-auth proxy is still the only credential holder.
- **GPT-Live:** `public/app.js` runs them in the browser with the same env shape.

Definitions:

- `core` tools go to both engines.
- `extended` tools go only to the GPT-Live delegator.
- `web_search` is dropped entirely when `/local/exa/status` reports unavailable.

Every tool returns a speech-shaped object, JSON-encoded for the model:

```json
{
  "ok": true,
  "say": "Sent to \\"Auth refactor\\". I'll tell you when it's done.",
  "refs": { "s1": "ses_..." },
  "needs": "choice | confirm | answer",
  "also": "One session needs you.",
  "sources": [{ "name": "Reuters", "when": "yesterday", "text": "..." }]
}
```

`say` is a finished spoken sentence (≤ 350 chars, no IDs, URLs, markdown, or code). The
model paraphrases it. `refs` maps short tokens (`s1`, `p1`, `f1`, `w1`) to real IDs or
URLs. For Grok the ref table stays in the server process; for GPT-Live it stays in the
browser. `also` carries a pending announcement, and `tool-runtime.js` scrubs the encoded
result exactly like the browser does.

### Session arguments

Every `session` argument is free text, not an ID. The active resolver (server for Grok,
browser for GPT-Live) resolves, in order:

1. a ref token (`s1`),
2. an empty string or pronoun (`this`, `it`, `here`) → the focused session,
3. an ordinal against the last candidate list (`the second one`, `the last one`),
4. a fuzzy match over title and project across the 30 most recent sessions.

One confident winner becomes the focus. Two to four close matches return
`needs: "choice"` with a spoken list; the model must ask. No match returns a spoken
"not found" and never guesses.

### Core tools

| Tool | Arguments | Backing |
| --- | --- | --- |
| `status` | `session?` | active + permissions + forms (+ inbox count per session) |
| `board` | `status?: todo\|doing\|done\|all`, `query?` | `GET /local/board` |
| `move_task` | `session?`, `status: todo\|doing\|done\|remove`, `note?`, `why?`, `context?` | `PATCH/DELETE /local/board/{id}` |
| `new_session` | `task?`, `why?`, `context?`, `project?`, `agent?`, `model?`, `title?`, `start?` | `POST /api/session`, `POST .../prompt`, `PUT /local/board/{id}` |
| `read_reply` | `session?`, `detail?: brief\|full\|more` | `GET /api/session/{id}/message` (newest assistant turn) |
| `read_transcript` | `session?`, `detail?: brief\|full\|more` | `GET /api/session/{id}/message` (cursor pages) |
| `send_message` | `session?`, `text`, `when?: now\|after_current\|hold`, `include_last_search?` | `POST /api/session/{id}/prompt` |
| `interrupt` | `session?` | `POST /api/session/{id}/interrupt` |
| `answer_permission` | `ref?`, `decision: approve_once\|reject`, `reason?`, `confirm?` | `GET /api/permission/request`, `POST .../permission/{requestID}/reply` |
| `answer_form` | `ref?`, `answers?`, `submit?`, `cancel?`, `reason?` | `GET/POST /api/session/{id}/form`, `DELETE .../{formID}` |
| `web_search` | `query`, `recency?`, `results?` | `POST /local/exa/search` |
| `end_call` | — | local `endCall()`, delayed 2.5 s |

`read_reply` stops at the most recent user message, so a steer starts a new reply.
`read_transcript` reads both sides from the oldest available turn, pages newest-first,
skips reasoning and tool parts, and chunks long conversations. Both share one
continuation cursor, so `detail=more` resumes whichever read ran last.

### Extended tools

| Tool | Arguments | Backing |
| --- | --- | --- |
| `run_command` | `session?`, `name`, `arguments?` | `POST /api/session/{id}/command` |
| `rename_session` | `session?`, `title` | `PATCH /api/session/{id}` |
| `compact_session` | `session?` | `POST /api/session/{id}/compact` |
| `set_agent_model` | `session?`, `agent?`, `model?` | `POST .../agent`, `POST .../model` |
| `list_options` | `kind: agents\|models\|commands\|projects`, `query?` | `GET /api/agent`, `/model`, `/command`, `/project` |
| `summarize_changes` | `session?`, `scope?: last_turn\|project` | `GET /api/session/{id}/diff`, `GET /api/vcs/status` |
| `ask_session` | `session?`, `question` | `POST /api/session/{id}/generate` |
| `wait_for` | `session?`, `seconds?` | polls `GET /api/session/active` every 1 s |
| `set_announcements` | `mode: all\|blocking_only\|off`, `minutes?` | local |

### Task board

A card is an OpenCode session, keyed by the session id. Cards persist in
`~/.local/share/opencode-voice/board.json` (override with `BOARD_FILE`), written through the
proxy with an atomic temp-file rename and a `.bak` copy. The proxy joins stored cards with
live sessions on every read, so titles, projects, busy flags, outcomes, and pending
approvals are never stale.

Each card stores `{status, note, why, context, request, pending, title, project, createdAt,
updatedAt, movedBy}`. `status` is `todo`, `doing`, or `done`. `why` (≤400 chars) is the
reasoning behind the task, `context` (≤600) holds facts a fresh agent needs, `request`
(≤500) is the instruction that created or queued the task, and `note` (≤120) is the
one-line card summary. `orphaned` is computed, never stored: a card is orphaned when its
session returns 404 or is archived. A per-session lookup failure other than 404 leaves the
card live and uses its stored title; per-session lookups are cached for 60 seconds. An
orphan stays on the board until removed.

Transitions:

- **To do → In progress** automatically, after the first successful `send_message`,
  `run_command`, or `new_session` with a task. The proxy also applies it when it sees work
  that started *after* the card last changed (`time.busy > updatedAt`); a card explicitly
  moved to To do while its session is already running stays there.
- **Done → In progress** automatically when new work is sent to a done card; the tool says
  so aloud.
- **Any → any** only through `move_task` or the web card menu. Moves are reversible and
  never stop, archive, or delete the session.
- **Never to Done automatically.** A session going idle, finishing, failing, or being
  interrupted does not change its card. That is the whole point of the board.
- Sending with `when: hold` does not move a card.

`new_session` puts every session it creates on the board and persists the `why` and
`context` given with it. With `start: false` it stores the task text in `pending` instead
of prompting; the text is also kept in `request` so the card keeps the instruction after
the prompt is sent. An explicit move to `doing` (voice or web)
makes the proxy take that text, clear it, send it with `delivery: "steer"`, and report
`released`; an automatic move from new work clears it silently, so the card never sends both
the new message and the old one. `start` defaults to true when a task is given.

The board emits a compact digest (≤240 characters, no IDs) into both engines' instructions:
`Board: in progress: Auth refactor (working); to do: Docs pass +2; done 4.` It also emits a
`Board reasoning:` brief of up to six in-progress and to-do cards, one line of `why` each,
capped at about 700 characters, so a fresh voice session knows why each task exists without
reading a transcript. The Grok server sends a full `session.update` when the digest, the
brief, or focused session changes, at most once per 15 seconds and only between responses
and tool rounds; GPT-Live reuses the browser's `updateDelegatorContext()`.

The web UI replaces the old session picker with three columns on desktop and a segmented
control on mobile. Tapping a card focuses it for voice; `⋯` moves or removes it; adding a
session opens an inline editor for `why`, `context`, and `note`. Untracked recent sessions
appear under a collapsed "Other recent sessions" list with an Add button.

### Approvals

`answer_permission` never sends `always`. Low-risk actions commit in one phase. Medium and
high risk use two phases:

1. Without `confirm`, the active runtime (server for Grok, browser for GPT-Live) records
   the request ID, decision, timestamp, and the current transcript mark, then returns
   `needs: "confirm"` with a read-back.
2. With `confirm`, it commits only when the arm is under 60 s old, the ID and decision
   match, and the transcript since the mark contains an affirmative word and no negator.
   Otherwise it refuses.

Before posting, it re-reads `/api/permission/request`; a request handled elsewhere returns
"already handled".

### Forms

`answer_form` keeps a per-form draft, maps spoken values to field kinds (`option`,
`multiselect`, `boolean`, `integer`, `number`, `string`), asks one field at a time, and
submits when every required field is answered. `external` fields are refused with a spoken
explanation. Validation errors keep the draft and re-ask.

### Web search

`POST /local/exa/search` validates `{ query (1–200), results (1–3), recency }`, calls
`https://api.exa.ai/search` with `contents.highlights`, times out at 6 s, aborts when the
browser disconnects, caps the response at 3 results, and never forwards the upstream body.
The key is read from `EXA_KEY_FILE` on every request and never reaches the browser.

### Announcements

`public/notifier.js` is read-only. It subscribes to `/api/event` as a hint stream, then
reconciles `GET /api/permission/request`, `GET /api/session/active`, and
`GET /api/session/{id}/form` for watched sessions. Diffs produce notices:

| Change | Kind | Priority |
| --- | --- | --- |
| new permission | `permission` | 1 |
| new form | `form` | 1 |
| watched session leaves the active set | `finished` / `failed` | 2 |
| a request disappears unanswered | silent record | 3 |

For Grok the notifier runs on the server, inside the same `node:vm` context as the tool
modules. A small `EventSource` shim in `tool-runtime.js` reads the SSE response with
`fetch`; if the stream drops, the notifier's existing polling fallback takes over. The
browser does not run a second delivering notifier during a Grok call. GPT-Live keeps the
browser notifier.

Delivery is gated on no active response, no tool round in flight, no user speech for 1.5 s,
and no assistant audio for 0.8 s. Notices piggyback on the next tool result as `also`;
otherwise the Grok server injects a `[notice]` conversation item (and sends a `notice`
message so the browser can play its earcon), while GPT-Live gets a muted local
`speechSynthesis` line. Modes are `all`, `blocking_only`, and `off` with an optional expiry.

## Constraints

- The voice APIs are experimental; event names and payloads can change between server
  versions.
- Grok Voice depends on OpenCode's xAI OAuth credential and SQLite schema. An OpenCode
  upgrade can break the token broker. The app does not refresh the OAuth token itself; an
  expired token makes Grok unavailable until OpenCode refreshes it.
- Grok audio traverses the local proxy: browser ↔ `server.js` ↔ xAI. GPT-Live media goes
  browser ↔ OpenAI directly.
- Only one Grok voice session is active at a time; a new connection replaces the old one.
- The local voice socket checks a browser `Origin` against `Host` when the header is
  present. Requests without `Origin` (non-browser or native clients) are accepted; the
  tailnet remains the trust boundary.
- Voice transcripts are rendered in the browser and are not persisted by the proxy or
  OpenCode.
- The app has no authentication of its own; the tailnet is the trust boundary.
