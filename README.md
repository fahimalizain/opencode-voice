# OpenCode Voice

> Independent personal project. Not affiliated with or endorsed by OpenCode.

A small, dependency-free web app that lets an iPhone (Safari, over Tailscale) hold a
realtime voice conversation with a local **OpenCode v2.2.5** server.

It supports two engines and prefers the first one that is available:

- **Grok Voice 3.0** (`grok-voice-3.0`) over WebSocket, using the xAI subscription
  credential stored by OpenCode.
- **GPT-Live** (`gpt-live-1`) over WebRTC, using OpenCode's hosted provider or an
  OpenAI API key.

The browser sends audio directly to xAI or OpenAI. All OpenCode REST calls go through a
local proxy that adds HTTP Basic auth server-side.

## What it does

- Lists the 20 most recent top-level OpenCode sessions and lets you pick the one the
  voice assistant should work with.
- Starts a Grok Voice call when the server has an xAI subscription credential, otherwise
  falls back to GPT-Live.
- Gives the model four tools:
  - `list_sessions`
  - `read_session`
  - `send_message`
  - `interrupt_session`
- Shows live user/assistant captions, a subtle level meter, connection state, mute, and
  clear errors for mic denial, unavailable models, auth failures, and dropped calls.

The Grok path reads the current xAI OAuth access token from OpenCode's database and mints
a short-lived realtime token. The app never writes credentials; OpenCode is expected to
keep the stored access token current. The OAuth token never leaves the server.

## Project layout

| Path | Purpose |
| --- | --- |
| `server.js` | Static server, `/api/*` proxy, Basic auth injection, Grok token broker |
| `public/index.html` | App shell |
| `public/app.js` | WebRTC + WebSocket transports, voice event loops, tools, UI |
| `public/style.css` | Mobile-first styling |
| `docs/PROTOCOL.md` | Endpoints, transports, event names, tool loop |
| `THIRD_PARTY_NOTICES.md` | OpenCode MIT attribution |
| `README.md` | This document |

## Requirements

- **Node.js 24+** (uses `node:sqlite`; plain Node built-ins only, no npm dependencies, no
  build step).
- **OpenCode v2.2.5 or newer** running at `http://127.0.0.1:49374` with its service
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
  OpenCode is expected to keep that access token refreshed. The OAuth token never reaches
  the browser; only the short-lived realtime token does.
- Audio media flows browser ↔ xAI or OpenAI directly. Only session metadata and tool REST
  calls pass through this proxy and the tailnet.
- Do not commit `service.json`, environment files, `DEPLOYMENT.local.md`, or logs.
  Nothing in this project contains a service password or provider token.

## How the call works

At startup the app reads `GET /api/experimental/voice/models` and
`GET /local/grok/status`, then prefers Grok Voice 3.0 when either source reports it
available, otherwise GPT-Live.

### Grok Voice (WebSocket)

1. The browser posts to `/local/grok/session`.
2. The server reads the current xAI OAuth access token from OpenCode's database and calls
   xAI's `/v1/realtime/client_secrets` endpoint.
3. The browser receives only the ephemeral token and connects to
   `wss://api.x.ai/v1/realtime` with the `xai-client-secret.` subprotocol.
4. Microphone audio is resampled to 24 kHz PCM16 and streamed with
   `input_audio_buffer.append`; output PCM is scheduled through Web Audio.
5. Function calls are executed serially through the proxy; the browser posts
   `function_call_output` items and sends `response.create`.

### GPT-Live (WebRTC)

1. The browser creates an `RTCPeerConnection` with no ICE servers, a negotiated
   `oai-events` data channel (id 4), and a sendrecv audio transceiver.
2. The SDP offer is posted to `/api/experimental/voice/session` with live instructions,
   the `marin` voice, and a Responses delegator configured with the four tools.
3. The SDP answer is applied, the mic is attached, and remote audio plays.
4. Function calls arrive on the data channel and are executed through the proxy.
5. `session.close` is sent when ending the call.

See [docs/PROTOCOL.md](docs/PROTOCOL.md) for the exact payloads and event names.

## Testing

```sh
node --check server.js
node --check public/app.js

curl -i http://127.0.0.1:8080/healthz
curl -i http://127.0.0.1:8080/
curl -i http://127.0.0.1:8080/api/experimental/voice/models
curl -i 'http://127.0.0.1:8080/api/session?limit=5'
curl -N --max-time 3 http://127.0.0.1:8080/api/event   # SSE should stream immediately
```

Mic capture, WebRTC/WebSocket negotiation, remote audio playback, and iOS audio
unlocking cannot be verified headlessly. Verify those on the iPhone.

## Transcript

The call transcript is live-only. The browser renders transcript deltas into the
transcript panel; those events go directly from the provider to the browser and are never
sent to the Node proxy or stored in OpenCode. The panel keeps the last 40 bubbles and is
cleared when a new call starts or the page reloads. If you need persistence, add it
deliberately: local-only (copy/download button) or an opt-in server-side JSONL log.

## Voice models

This client implements two engines:

- **Grok Voice 3.0** over WebSocket, using the xAI OAuth subscription credential stored by
  OpenCode. No xAI API key is required. The server mints a short-lived realtime token from
  the current access token; OpenCode is expected to keep it refreshed.
- **GPT-Live** over WebRTC, using the OpenCode Console connection or an OpenAI API key.

OpenAI Realtime and Gemini Live are listed by the server's experimental voice API but are
not implemented here. They use different transports and event framing.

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
- Nothing happens after speaking: watch the captions; the model only acts when it calls a
  tool. Try "list my recent sessions" first.

## Known limitations

- The voice APIs are experimental; a server upgrade can change event names, payloads, or
  the credential database schema.
- The Grok OAuth/DB workaround is tied to OpenCode's current SQLite schema and may need
  maintenance after an OpenCode upgrade.
- Replies from sessions sent with `send_message` are **not** announced automatically.
  Ask for the result and the delegator will call `read_session`; the desktop client's
  background reply watcher is not ported.
- Only the four tools above are exposed. Creating sessions, switching models, searching,
  waiting for completion, and opening a session on the desktop are not implemented.
- The selected session is client-side state; choosing another session during a call sends
  updated instructions to the model.
- A dropped WebRTC or WebSocket connection, or a failed/cancelled response, ends the call
  cleanly with an error.
- The app has no authentication of its own and assumes the tailnet is the trust boundary.
- Transcripts are not persisted.

## License and attribution

No project license has been added yet. Portions of the GPT-Live client logic are adapted
from OpenCode, which is MIT-licensed; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
