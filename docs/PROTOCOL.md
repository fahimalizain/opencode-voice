# Voice protocol

This app ports the minimal voice client from OpenCode v2.2.5's desktop app
(`packages/app/src/voice/*`) and adds a Grok Voice WebSocket path. The upstream code is
the reference for GPT-Live edge cases; this document records what this client depends on.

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
| `POST` | `/api/experimental/voice/session` | Create a server-brokered GPT-Live session |
| `POST` | `/local/grok/session` | Mint a short-lived xAI realtime token |
| `GET` | `/api/session?limit=30&order=desc&parentID=null&archived=false` | Recent top-level sessions |
| `GET` | `/api/session/active` | Sessions whose agent is running now |
| `GET` | `/api/session/{id}` | One session's metadata |
| `GET` | `/api/session/{id}/message?limit=20&order=desc` | Session messages |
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

## Grok Voice (WebSocket)

### Availability

`GET /local/grok/status` returns `{ "available": true, "model": "grok-voice-3.0" }` when
an xAI OAuth credential with an access token exists. The browser merges that into the
model list because OpenCode's own voice-model endpoint only reports Grok as available for
API-key credentials, not OAuth.

### Server token broker

`POST /local/grok/session` with `{ "model": "grok-voice-3.0" }` returns:

```json
{
  "transport": {
    "type": "websocket",
    "url": "wss://api.x.ai/v1/realtime?model=grok-voice-3.0",
    "token": "<ephemeral xAI client secret>",
    "expiresAt": 1790000000000
  }
}
```

The proxy reads the current xAI `oauth` access token from OpenCode's SQLite database
(`~/.local/share/opencode/opencode.db`) and calls
`https://api.x.ai/v1/realtime/client_secrets` with
`{ "expires_after": { "seconds": 600 } }`. Only the returned ephemeral token is sent to the
browser. The app never writes credentials; OpenCode is expected to keep the OAuth access
token refreshed. If the stored token has expired, the xAI call fails; the app does not
switch engines mid-call, so start a new call after the credential is refreshed or use
GPT-Live.

### Browser connection

```js
const ws = new WebSocket(transport.url, [`xai-client-secret.${transport.token}`]);
```

On open, send a session update:

```json
{
  "type": "session.update",
  "session": {
    "instructions": "<voice + delegator instructions>",
    "voice": "eve",
    "turn_detection": { "type": "server_vad" },
    "tools": [
      {
        "type": "function",
        "name": "list_sessions",
        "description": "...",
        "parameters": { "type": "object", "properties": {}, "required": [] }
      }
    ],
    "audio": {
      "input": { "format": { "type": "audio/pcm", "rate": 24000 } },
      "output": { "format": { "type": "audio/pcm", "rate": 24000 } }
    }
  }
}
```

### Audio

- Capture with Web Audio, resample the microphone to 24 kHz, convert to signed 16-bit
  PCM, base64-encode, and send:
  `{ "type": "input_audio_buffer.append", "audio": "<base64>" }`.
- Output arrives as base64 PCM in `response.output_audio.delta`. Decode it, schedule it
  with `AudioBufferSourceNode`, and stop scheduled sources on barge-in.

### Events used

| Event | Meaning |
| --- | --- |
| `session.updated` | Session configuration accepted; call is ready |
| `input_audio_buffer.speech_started` | User started speaking; stop playback and cancel the active response |
| `conversation.item.input_audio_transcription.delta` | User transcript delta |
| `conversation.item.input_audio_transcription.completed` | Final user transcript |
| `response.output_audio_transcript.delta` | Assistant transcript delta |
| `response.output_audio_transcript.done` | Final assistant transcript |
| `response.output_audio.delta` | Base64 PCM output chunk |
| `response.created` | Assistant response started |
| `response.output_item.done` | Completed item; collect `function_call` items |
| `response.function_call_arguments.done` | Function call arguments |
| `response.done` | Response finished; run collected tool calls |
| `session.closed` | Session ended |
| `error` | Provider error |

Some xAI builds use `response.audio.delta` / `response.audio_transcript.*`; the client
accepts both names.

### Tool loop

1. Collect function calls from `response.output_item.done`,
   `response.function_call_arguments.done`, and `response.done`.
2. Run them serially.
3. For each result send:
   `{ "type": "conversation.item.create", "item": { "type": "function_call_output", "call_id": "...", "output": "..." } }`.
4. Send `{ "type": "response.create" }`.
5. On barge-in, send `{ "type": "response.cancel" }`.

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

Tools run in the browser (`public/tools-*.js`) and are exposed to the model as JSON
function definitions built by `toolDefinitions(engine)` in `public/app.js`:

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
URLs and never leaves the browser. `also` carries a pending announcement.

### Session arguments

Every `session` argument is free text, not an ID. The browser resolves, in order:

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
| `move_task` | `session?`, `status: todo\|doing\|done\|remove`, `note?` | `PATCH/DELETE /local/board/{id}` |
| `new_session` | `task?`, `project?`, `agent?`, `model?`, `title?`, `start?` | `POST /api/session`, `POST .../prompt`, `PUT /local/board/{id}` |
| `read_reply` | `session?`, `detail?: brief\|full\|more` | `GET /api/session/{id}/message` |
| `send_message` | `session?`, `text`, `when?: now\|after_current\|hold`, `include_last_search?` | `POST /api/session/{id}/prompt` |
| `interrupt` | `session?` | `POST /api/session/{id}/interrupt` |
| `answer_permission` | `ref?`, `decision: approve_once\|reject`, `reason?`, `confirm?` | `GET /api/permission/request`, `POST .../permission/{requestID}/reply` |
| `answer_form` | `ref?`, `answers?`, `submit?`, `cancel?`, `reason?` | `GET/POST /api/session/{id}/form`, `DELETE .../{formID}` |
| `web_search` | `query`, `recency?`, `results?` | `POST /local/exa/search` |
| `end_call` | — | local `endCall()`, delayed 2.5 s |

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

Each card stores `{status, note, pending, title, project, createdAt, updatedAt, movedBy}`.
`status` is `todo`, `doing`, or `done`. `orphaned` is computed, never stored: a card is
orphaned when its session returns 404 or is archived. A per-session lookup failure other
than 404 leaves the card live and uses its stored title; per-session lookups are cached for
60 seconds. An orphan stays on the board until removed.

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

`new_session` puts every session it creates on the board. With `start: false` it stores the
task text in `pending` instead of prompting. An explicit move to `doing` (voice or web)
makes the proxy take that text, clear it, send it with `delivery: "steer"`, and report
`released`; an automatic move from new work clears it silently, so the card never sends both
the new message and the old one. `start` defaults to true when a task is given.

The board emits a compact digest (≤240 characters, no IDs) into both engines' instructions:
`Board: in progress: Auth refactor (working); to do: Docs pass +2; done 4.` Grok gets a full
`session.update` two seconds after a board change when no response or tool round is active;
GPT-Live reuses `updateDelegatorContext()`.

The web UI replaces the old session picker with three columns on desktop and a segmented
control on mobile. Tapping a card focuses it for voice; `⋯` moves or removes it; untracked
recent sessions appear under a collapsed "Other recent sessions" list with an Add button.

### Approvals

`answer_permission` never sends `always`. Low-risk actions commit in one phase. Medium and
high risk use two phases:

1. Without `confirm`, the browser records the request ID, decision, timestamp, and the
   current transcript mark, then returns `needs: "confirm"` with a read-back.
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

Delivery is gated on no active response, no tool round in flight, no user speech for 1.5 s,
and no assistant audio for 0.8 s. Notices piggyback on the next tool result as `also`;
otherwise Grok receives a `[notice]` conversation item and GPT-Live gets a muted local
`speechSynthesis` line. Modes are `all`, `blocking_only`, and `off` with an optional expiry.

## Constraints

- The voice APIs are experimental; event names and payloads can change between server
  versions.
- Grok Voice depends on OpenCode's xAI OAuth credential and SQLite schema. An OpenCode
  upgrade can break the token broker. The app does not refresh the OAuth token itself; an
  expired token makes Grok unavailable until OpenCode refreshes it.
- Voice transcripts are rendered in the browser and are not persisted by the proxy or
  OpenCode.
- The app has no authentication of its own; the tailnet is the trust boundary.
