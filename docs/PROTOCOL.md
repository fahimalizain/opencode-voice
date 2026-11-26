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
| `POST` | `/api/experimental/voice/session` | Create a server-brokered GPT-Live session |
| `POST` | `/local/grok/session` | Mint a short-lived xAI realtime token |
| `GET` | `/api/session?limit=20&order=desc&parentID=null&archived=false` | Recent top-level sessions |
| `GET` | `/api/session/{id}` | One session's metadata |
| `GET` | `/api/session/{id}/message?limit=20&order=desc` | Session messages |
| `POST` | `/api/session/{id}/prompt` | Send `{ "text": "...", "delivery": "steer" }` |
| `POST` | `/api/session/{id}/interrupt` | Interrupt the active turn |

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

| Tool | Arguments | Action |
| --- | --- | --- |
| `list_sessions` | `limit?` | List recent top-level sessions |
| `read_session` | `session_id?`, `limit?`, `cursor?` | Read session status and assistant excerpts |
| `send_message` | `session_id?`, `text`, `delivery?` | Admit a prompt (`steer` or `queue`) |
| `interrupt_session` | `session_id?` | Interrupt the current turn |

Omitted `session_id` means the session selected in the UI. The model is instructed to use
only IDs returned by tools and to check status with `read_session` rather than assuming
work finished. Tool output is always a JSON string, capped in size.

## Constraints

- The voice APIs are experimental; event names and payloads can change between server
  versions.
- Grok Voice depends on OpenCode's xAI OAuth credential and SQLite schema. An OpenCode
  upgrade can break the token broker. The app does not refresh the OAuth token itself; an
  expired token makes Grok unavailable until OpenCode refreshes it.
- Voice transcripts are rendered in the browser and are not persisted by the proxy or
  OpenCode.
- The app has no authentication of its own; the tailnet is the trust boundary.
