# OpenCode Voice

> Independent personal project. Not affiliated with or endorsed by OpenCode.

A small, dependency-free web app that lets an iPhone (Safari, over Tailscale) hold a
realtime voice conversation with a local **OpenCode v2.4.2** server.

It supports two engines and prefers the first one that is available:

- **Grok Voice 3.0** (`grok-voice-3.0`) over WebSocket, using the xAI subscription
  credential stored by OpenCode.
- **GPT-Live** (`gpt-live-1`) over WebRTC, using OpenCode's hosted provider or an
  OpenAI API key.

The browser sends audio to this local server for Grok Voice (which owns the xAI
connection) and directly to OpenAI for GPT-Live. All OpenCode REST calls go through a
local proxy that adds HTTP Basic auth server-side.

## What it does

- Shows a persistent task board with **To do**, **In progress**, and **Done** columns. Each
  card is an OpenCode session, keyed by session id, and survives page reloads and calls.
  The board is stored by the local proxy, so the phone and desktop see the same state.
  Cards carry a `why` (the reasoning behind the task) and `context` (facts a fresh agent
  needs), so a new voice session can understand a task without reading old transcripts.
- Starts a Grok Voice call when the server has an xAI subscription credential, otherwise
  falls back to GPT-Live.
- Gives the model 21 tools in two tiers. Both engines get the core set; the GPT-Live
  delegator also gets the extended set.
  - **Core:** `status`, `board`, `move_task`, `new_session`, `read_reply`,
    `read_transcript`, `send_message`, `interrupt`, `answer_permission`, `answer_form`,
    `web_search`, `end_call`
  - **Extended:** `run_command`, `list_options`, `summarize_changes`, `ask_session`,
    `wait_for`, `set_agent_model`, `rename_session`, `compact_session`, `set_announcements`
- Moves a card from to do to in progress on the first message or command, and reopens a
  done card when new work is sent. It never marks anything done on its own: a finished
  session is not a finished task.
- Speaks up during the call when a session needs approval, asks a question, or finishes.
  A read-only watcher follows `/api/event` and reconciles against the REST API; it never
  approves or answers on its own.
- Runs destructive approvals in two phases: read-back, then a spoken yes from the
  transcript. Voice cannot grant `always`.
- Shows live user/assistant captions, a subtle level meter, connection state, mute, and
  clear errors for mic denial, unavailable models, auth failures, and dropped calls.

The Grok path reads the current xAI OAuth access token from OpenCode's database and mints
a short-lived realtime token. The app never writes credentials; OpenCode is expected to
keep the stored access token current. The OAuth token never leaves the server.

## Project layout

| Path | Purpose |
| --- | --- |
| `server.js` | Static server, `/api/*` proxy, Basic auth injection, Grok token broker, `/local/voice` upgrade |
| `voice-ws.js` | Minimal RFC 6455 server for the same-origin voice socket |
| `voice-session.js` | Server-owned Grok call: xAI socket, audio, tool loop, notices, takeover |
| `tool-runtime.js` | Loads the browser tool modules into `node:vm` with a loopback env |
| `public/index.html` | App shell |
| `public/app.js` | GPT-Live WebRTC transport, local voice client, UI |
| `public/voice-prompts.js` | Shared prompts and instruction builders (browser + server) |
| `public/voice-core.js` | Speech helpers, ref table, session resolver |
| `public/board.js` | Task board client: fetch, cache, digest, mutations |
| `public/tools-observe.js` | Status, replies, transcripts, diffs, options, waits |
| `public/tools-control.js` | Sending work, interrupts, session lifecycle |
| `public/tools-action.js` | Approvals, forms, web search, call control |
| `public/tools-board.js` | Board reads and explicit moves |
| `public/notifier.js` | SSE watcher and notice queue (read-only) |
| `public/style.css` | Mobile-first styling |
| `docs/MODULES.md` | Internal module contracts |
| `scripts/smoke.mjs` | Headless module/tool gate |
| `scripts/voice-smoke.mjs` | Fake-provider voice session, WS, tool runtime, and takeover tests |
| `scripts/live-smoke.mjs` | Read-only tool run against the live server |
| `docs/PROTOCOL.md` | Endpoints, transports, event names, tool loop |
| `THIRD_PARTY_NOTICES.md` | OpenCode MIT attribution |
| `README.md` | This document |

## Requirements

- **Node.js 24+** (uses `node:sqlite`; plain Node built-ins only, no npm dependencies, no
  build step).
- **OpenCode v2.4.2 or newer** running at `http://127.0.0.1:49374` with its service
  password in `~/.config/opencode/service.json`. The voice API and credential database
  schema are version-sensitive.
- **For Grok Voice:** an xAI subscription signed in through OpenCode
  (`opencode auth login` → xAI → SuperGrok Subscription). The stored access token must be
  current; OpenCode normally refreshes it when the integration is used.
- **For GPT-Live:** an OpenCode Console connection or an OpenAI API key on the server.
- A browser with WebSocket, WebRTC, and `getUserMedia`. iPhone Safari must use HTTPS for
  microphone access; Tailscale Serve provides that.

## Run

```sh
cd ~/projects/opencode-voice
npm start
```

The server binds **127.0.0.1:8080** only:

```text
http://127.0.0.1:8080
```

The proxy reads the password from `~/.config/opencode/service.json` at startup. It never
writes the password to HTML, JavaScript, API responses, or logs.

Restart the Node process after pulling a change that adds or moves a `/local/*` route or
WebSocket endpoint. An old process will not serve `/local/voice`, and the browser does not
fall back to a direct provider connection.

For machine-specific deployment details (real Tailscale hostname, PID/log paths), keep a
local `DEPLOYMENT.local.md`; it is gitignored.

### Environment overrides

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | Local proxy port. Always binds loopback. |
| `OPENCODE_SERVER_URL` | `http://127.0.0.1:49374` | Upstream OpenCode server. |
| `OPENCODE_SERVER_USERNAME` | `opencode` | Upstream Basic auth username. |
| `OPENCODE_SERVER_PASSWORD` | from `service.json` | Upstream Basic auth password. |
| `OPENCODE_SERVICE_PASSWORD` | from `service.json` | Alternative password variable. |
| `OPENCODE_SERVICE_FILE` | `~/.config/opencode/service.json` | Where to read `{ "password": ... }`. |
| `OPENCODE_DB` | `~/.local/share/opencode/opencode.db` | OpenCode database with the xAI OAuth credential. |
| `EXA_KEY_FILE` | `~/.config/opencode/exa-api-key` | Exa API key for the `web_search` tool. Unreadable or empty hides the tool. |
| `BOARD_FILE` | `~/.local/share/opencode-voice/board.json` | Task board store. Written atomically with a `.bak` copy. |

Precedence for the password: `OPENCODE_SERVER_PASSWORD`, then
`OPENCODE_SERVICE_PASSWORD`, then `service.json`.

## Keep it running

The server is a plain Node process, not a system service. To start it in the background:

```sh
cd ~/projects/opencode-voice
node server.js >>/tmp/opencode-voice.log 2>&1 &
echo $! >/tmp/opencode-voice.pid
```

To survive reboots, run it under your process supervisor (a systemd user unit, tmux,
etc.). The Tailscale Serve config persists across reboots; the Node process does not.

On NixOS, a user unit like this works. Save it as
`~/.config/systemd/user/opencode-voice.service`:

```ini
[Unit]
Description=OpenCode Voice

[Service]
WorkingDirectory=%h/projects/opencode-voice
ExecStart=/run/current-system/sw/bin/node %h/projects/opencode-voice/server.js
Restart=on-failure

[Install]
WantedBy=default.target
```

Then:

```sh
systemctl --user daemon-reload
systemctl --user enable --now opencode-voice
systemctl --user status opencode-voice
```

Stop a manually-started copy first with `kill "$(cat /tmp/opencode-voice.pid)"` if it is
still running.

## Expose it to the iPhone with Tailscale Serve

Replace `<host>` and `<tailnet>` with your own Tailscale MagicDNS name:

```sh
tailscale serve --bg --https=8443 8080
tailscale serve status
```

That proxies `https://<host>.<tailnet>.ts.net:8443/` (HTTPS on 8443) to
`http://127.0.0.1:8080`. Open that URL in Safari on the iPhone while it is connected to
the same tailnet.

If Serve says `serve config denied`, run this once and retry:

```sh
sudo tailscale set --operator=$USER
```

Port 443 is often already served by another ingress (Traefik, nginx, k3s). Use 8443 or
another free HTTPS port; the port does not affect microphone permissions as long as the
origin is HTTPS.

If the command prints `Serve is not enabled on your tailnet`, open the
`https://login.tailscale.com/f/serve?node=...` URL it prints as a tailnet admin, enable
Serve/HTTPS for the tailnet, then rerun the command.

To stop serving:

```sh
tailscale serve reset
```

Do **not** use `tailscale funnel`. Serve keeps the app on the tailnet only; Funnel would
expose it to the public internet.

## Security notes

- The Node server listens only on `127.0.0.1`; it never binds `0.0.0.0`.
- The OpenCode Basic auth password is read server-side and injected into proxied
  `/api/*` requests. It is never sent to the browser.
- The browser talks to the proxy with same-origin requests. Tailscale Serve terminates
  TLS; the loopback hop is plain HTTP.
- Anyone who can reach the Tailscale URL can list sessions and **send prompts or
  interrupt work** through voice. Restrict access with Tailscale ACLs if your tailnet has
  more users or devices than you intend.
- The Grok path reads the current xAI OAuth access token from OpenCode's SQLite database
  and mints a short-lived realtime token. It never writes to the credential database.
  OpenCode is expected to keep that access token refreshed. The OAuth token and the
  ephemeral realtime token stay on the server; the browser never sees either.
- For Grok Voice, audio flows browser ↔ this proxy ↔ xAI. GPT-Live media flows browser ↔
  OpenAI directly through WebRTC. Session metadata and tool REST calls pass through this
  proxy and the tailnet.
- Do not commit `service.json`, environment files, `DEPLOYMENT.local.md`, or logs.
  Nothing in this project contains a service password or provider token.

## How the call works

At startup the app reads `GET /api/experimental/voice/models` and
`GET /local/grok/status`, then prefers Grok Voice 3.0 when either source reports it
available, otherwise GPT-Live.

### Grok Voice (local WebSocket + server-owned xAI)

1. The browser opens `wss://<host>/local/voice` (same origin) and sends
   `{ "type": "start", "sessionId": "ses_..." }` with the viewed session.
2. The server reads the current xAI OAuth access token from OpenCode's database, mints an
   ephemeral realtime token, and opens `wss://api.x.ai/v1/realtime` itself with the
   `xai-client-secret.` subprotocol. Neither token reaches the browser.
3. The server sends `session.update` with the shared Grok instructions, the board digest,
   the viewed session title, recent conversation, and the core tool definitions.
4. Microphone audio is resampled in the browser to 24 kHz PCM16 little-endian and sent as
   binary WebSocket frames. The server base64-encodes each chunk into
   `input_audio_buffer.append`. Assistant PCM comes back as binary frames and is scheduled
   through Web Audio.
5. Function calls and the tool loop run on the server. The browser never posts tool output
   or calls OpenCode for Grok.
6. A server-side notifier follows `/api/event` and delivers `[notice]` turns under floor
   control. Barge-in is forwarded so the browser stops scheduled audio.
7. One voice session is active at a time. A new connection closes the old one with code
   `4001` and reason `replaced`, then takes over.

### GPT-Live (WebRTC)

1. The browser creates an `RTCPeerConnection` with no ICE servers, a negotiated
   `oai-events` data channel (id 4), and a sendrecv audio transceiver.
2. The SDP offer is posted to `/api/experimental/voice/session` with live instructions,
   the `marin` voice, and a Responses delegator configured with the core and extended tools.
3. The SDP answer is applied, the mic is attached, and remote audio plays.
4. Function calls arrive on the data channel and are executed in the browser through the
   proxy.
5. `session.close` is sent when ending the call.

### Tools and announcements

GPT-Live tools still run in the browser. Grok tools run in a server-side `node:vm`
sandbox that loads the same `public/tools-*.js` modules, so behaviour and spoken
envelopes are identical. The server `env.get/post/patch/put/del` loop back through
`http://127.0.0.1:<port>`; Basic auth still lives only in the proxy. Session arguments
accept plain words, ordinals, or short refs and are resolved on whichever side runs the
tool. Raw IDs stay out of speech.

Grok runs a read-only watcher on the server: it subscribes to `/api/event`, reconciles
against `/api/permission/request`, `/api/session/active`, and pending forms, and queues
notices. Notices become `[notice]` turns only when no response is active, the user is not
speaking, and the agent has been quiet briefly. GPT-Live keeps the browser watcher and
speaks notices locally with `speechSynthesis`.

`web_search` is the one tool that leaves the machine: the proxy calls Exa with a
server-side key. Everything else is OpenCode REST.

See [docs/PROTOCOL.md](docs/PROTOCOL.md) for the exact payloads and event names.

## Testing

```sh
node --check server.js
node --check public/app.js
npm run smoke
npm run voice-smoke           # fake provider; no xAI/OpenAI calls
node scripts/live-smoke.mjs   # read-only; needs the server running

curl -i http://127.0.0.1:8080/healthz
curl -i http://127.0.0.1:8080/
curl -i http://127.0.0.1:8080/api/experimental/voice/models
curl -i 'http://127.0.0.1:8080/api/session?limit=5'
curl -N --max-time 3 http://127.0.0.1:8080/api/event   # SSE should stream immediately
```

For a manual integration run without touching the live server, use another port and board
file:

```sh
PORT=18080 BOARD_FILE=/tmp/opencode/voice-test-board.json \
  OPENCODE_SERVER_PASSWORD=test node server.js
```

Mic capture, WebRTC negotiation, audio playback, and iOS audio unlocking cannot be
verified headlessly. Verify those on the iPhone.

## Transcript

The call transcript is live-only. GPT-Live transcript events go directly from the provider
to the browser. Grok transcript deltas pass through the local voice socket because the
server owns that connection, but the proxy does not store them or send them to OpenCode.
The panel keeps the last 40 bubbles and is cleared when a new call starts or the page
reloads. If you need persistence, add it deliberately: local-only (copy/download button) or
an opt-in server-side JSONL log.

## Voice models

This client implements two engines:

- **Grok Voice 3.0** over a same-origin local WebSocket to this server, which owns the xAI
  connection, using the xAI OAuth subscription credential stored by OpenCode. No xAI API
  key is required. The server mints a short-lived realtime token from the current access
  token; OpenCode is expected to keep it refreshed.
- **GPT-Live** over WebRTC, using the OpenCode Console connection or an OpenAI API key.

OpenAI Realtime and Gemini Live are listed by the server's experimental voice API but are
not implemented here. They use different transports and event framing.

`web_search` uses Exa directly from the proxy, not through MCP. Exa is also available to
every session as an MCP server; the direct tool exists for quick spoken lookups without
starting a session turn.

## Troubleshooting

- `404 page not found`: you are on port 443 (another ingress), not the app. Use the
  `:8443` URL or whatever HTTPS port Serve reports.
- Browser asks for a password: the proxy failed to read the service password. Check
  `~/.config/opencode/service.json` and restart the proxy.
- Microphone blocked: the page must be HTTPS. Use the `:8443` URL, not the loopback HTTP
  URL, on the phone.
- No audio: tap **Tap to enable audio**, check the silent switch and volume, then reload.
- `No xAI OAuth credential is stored in OpenCode`: run `opencode auth login` → xAI →
  SuperGrok Subscription. Grok Voice is preferred only when this credential exists.
- Grok is not selected: the xAI OAuth credential may be missing, or its access token may
  not be current; the app then uses GPT-Live. If a Grok call fails after selection, fix the
  credential and start a new call; the app does not switch engines mid-call.
- `GPT-Live is unavailable`: the OpenCode server has no usable OpenCode Console or OpenAI
  credential. Check `opencode api get /api/experimental/voice/models`.
- `The local voice endpoint is unavailable`: the running Node process predates
  `/local/voice`. Restart it (`node server.js` or `systemctl --user restart
  opencode-voice`). The app does not fall back to a direct xAI connection.
- `Another call took over this voice session`: a second tab or device connected. Only one
  Grok voice session is allowed; reconnect from the device you want to use.
- Nothing happens after speaking: watch the captions; the model only acts when it calls a
  tool. Try "list my recent sessions" first.

## Known limitations

- The voice APIs are experimental; a server upgrade can change event names, payloads, or
  the credential database schema.
- The Grok OAuth/DB workaround is tied to OpenCode's current SQLite schema and may need
  maintenance after an OpenCode upgrade. OpenCode's own voice endpoint will not broker Grok
  from an OAuth credential, so this app mints the xAI token itself.
- Grok audio now takes one extra loopback hop: browser ↔ Node proxy ↔ xAI. This is what
  makes a future native client possible; it adds a little latency and means the Node
  process must stay up for the whole call.
- Only one Grok voice session can exist at a time. GPT-Live still uses the provider's
  WebRTC session and is not part of that lock.
- Proactive announcements depend on `/api/event`, which is volatile by contract. The
  watcher falls back to polling when the stream drops.
- GPT-Live announcements are spoken locally with `speechSynthesis` while the mic is muted;
  the live model is not injected with a turn. Grok announcements are injected server-side
  as a `[notice]` conversation item.
- Voice approval is limited to `once` or `reject`; `always` must be set at the desk.
- Form fields of type `external` cannot be answered by voice.
- The board holds one card per top-level session. Child sessions are rejected, and there
  are no subtasks, due dates, priorities, or drag-to-reorder.
- The card's `why` and `context` are sent to the voice provider as part of the instructions
  brief. They are not encrypted at rest in the local board file.
- A card is removed only by an explicit move; archiving or deleting the session leaves an
  "Archived or deleted" card until you remove it.
- The board file is local to the proxy. A corrupt file is quarantined and the `.bak` copy is
  restored; if both are unreadable, the board starts empty.
- Focus is shared during a Grok call: tapping a card sends a `focus` message, and a tool
  that switches sessions pushes the new focus back to the browser.
- A dropped WebRTC or local voice connection, or a failed/cancelled response, ends the call
  cleanly with an error.
- The browser tab must stay in the foreground for microphone capture on iOS. True
  background audio needs the native/Capacitor shell planned next; this server-side move is
  the prerequisite.
- The app has no authentication of its own and assumes the tailnet is the trust boundary.
- Transcripts are not persisted.

## License and attribution

No project license has been added yet. Portions of the GPT-Live client logic are adapted
from OpenCode, which is MIT-licensed; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
