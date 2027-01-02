# Tsuji server API (contract)

Since the client–server split, the browser never talks to OpenAI directly. Every model request (ASR, translation, recap, speaker judging, template creation) goes through the Tsuji server, which holds the upstream URLs and keys, the model list, and builds the prompts. The server also stores templates the user chose to keep on the server.

The browser keeps: microphone capture, UI, sessions and subtitles (IndexedDB / localStorage), ffmpeg.wasm, CAM++ voice grouping, and templates marked "this device only".

## Process

- Source in `server/` (TypeScript). `npm run build:server` → one self-contained file `dist-server/tsuji-server.mjs` (all npm deps bundled), run with `node dist-server/tsuji-server.mjs` (Node ≥ 22).
- The server imports the pure prompt modules from `src/` (`prompts.ts`, `memo.ts`, `glossary.ts`, `spk/judge.ts`) and from `src/shared/` (pure code shared by both sides, no DOM / `location` / `localStorage`).
- Routes are served at the root (`/config`, `/translate`, …). The reverse proxy strips the public prefix (selfhost: `/translate/api/*` → `/*`; dev: Vite proxies `/api/*` → `http://127.0.0.1:8787/*`).
- The client's base URL is `import.meta.env.VITE_API` (default `/api`).

Environment variables:

| Name | Default | Meaning |
|---|---|---|
| `HOST` / `PORT` | `127.0.0.1` / `8787` | listen address |
| `DATA_DIR` | `./data` | where server-side templates are stored |
| `TEXT_API` | `https://api.openai.com/v1` | OpenAI-compatible base for `/chat/completions` and `/responses` (selfhost: codex-relay `http://127.0.0.1:8790/v1`) |
| `TEXT_API_KEY_FILE` | — | file holding the bearer key for `TEXT_API` (optional) |
| `REALTIME_API` | `https://api.openai.com/v1` | base for the Realtime WebSocket |
| `REALTIME_API_KEY_FILE` | — | file holding the bearer key for Realtime |
| `USER_HEADER` | — | explicitly configure the trusted auth proxy’s identity header (e.g. `Remote-User`); the origin must not be reachable without that proxy |
| `DEFAULT_USER` | — | fixed user, for local development only |
| `MODELS_FILE` | — | optional JSON overriding the model lists/defaults of `GET /config` |

Key files are read at request time (rotation needs no restart) and never logged.

## Conventions

- JSON in, JSON out; errors are `{ "error": "<message>" }` with a 4xx/5xx status. Upstream errors are passed through as status 502 (or the upstream 4xx/429 status) with the upstream text (truncated to 500 chars) in `error`.
- Every text endpoint returns the upstream `usage` objects unchanged (including `billed_to`), so the client's cost estimate keeps working. `usage` is always an array of `{ model, usage }`.
- Models in requests must be in the server's lists for that role, else 400.
- Body limit 2 MB, except `/creator` (64 MB, attachments are base64).

## Endpoints

### `GET /config`
`{ user, models: { asr: string[], mt: string[], ct: string[] }, defaults: { asr, mt, ct, mtEffort } }`.
Defaults: asr `gpt-live-transcribe`, mt `gpt-6-luna`, ct `gpt-6.1-sol`, mtEffort `medium`; the lists are the options currently in `index.html`.
`tplHash: true` = `/translate` accepts a template hash instead of the full template (below). Servers without it get the full template on every batch.

### Templates (per user)
- `GET /templates` → `{ templates: Template[] }`
- `PUT /templates/:id` (body: Template) → `{ template }`. The server sets `scope: "server"` and `updatedAt` (ms) if missing; last write wins.
- `DELETE /templates/:id` → `{ ok: true }`

When `/config` advertises `templateUserGuard: true`, clients use `PUT/DELETE /templates/:id/checked` with `X-Tsuji-Expected-User: encodeURIComponent(JSON.stringify(user))`. The server rejects a missing or mismatched header (409) before mutating data; the header never authenticates or selects an account. The separate checked route fails closed if a request reaches an older server, which does not implement it. This makes a deferred same-template operation safe if another tab switches the shared login cookie. Clients do not queue overlapping destructive template operations on old servers without this capability.

`Template` is the type in `src/state.ts` plus `scope?: "server" | "local"` (missing = local). Voice libraries (`voices`) are stored with the template. Storage: `DATA_DIR/users/<first 16 hex of sha256(user)>/templates.json`, written atomically. Builtin templates are not stored on the server.

Example templates (`src/shared/examples.ts`): the first `GET /templates` for a user adds them to that user's templates and records that it did (file store: `seeded` in `templates.json`; Redis: key `tsuji:seeded:<user hash>`). From then on they are ordinary templates and deleted ones are not added again. `POST /templates/examples` adds back the missing ones and returns `{ templates }`. On deployments without server templates the page adds them to the device instead.

### `POST /translate`
Request: `{ model, effort?, tpl: { name, source, target, description, style, asrPrompt, glossary }, memo: string[], context: { src, tgt }[], segments: { id: number, asr: string }[] }`
The server builds exactly the prompt the client used to build (`SYSTEM` + `SCHEMA` from `prompts.ts`, the "Running notes / Recent context / New ASR segments" user message), calls `TEXT_API/chat/completions` with a 30 s timeout.
Response: `{ items: { id, src, tgt }[], memory: { add, drop }, usage }`.

Template hash (when `/config` has `tplHash: true`): the request may also carry `tplHash` = lowercase hex SHA-256 of `tplCanon(tpl)` (`src/shared/translate.ts`: JSON array of name, source, target, description, style, asrPrompt, glossary, missing = `""`; source/target are the session's languages). These are all the template fields that reach the prompt.
- `tpl` + `tplHash`: the server recomputes the hash (cheap) and, if it matches, caches the template for this user; on a mismatch it uses `tpl` for this request only.
- `tplHash` without `tpl`: the server uses its cached template; if it has none, `409 { error: "template needed", needTpl: true }`. The client then resends the same batch with `tpl` + `tplHash`.

The cache is in memory only (`server/tplcache.ts`): per user at most 20 hashes, all users together at most 32 Mi characters of template text, least recently used first out. A restart, another Vercel instance or eviction just costs one 409 and a resend. The client sends `tpl` on the first batch after page load and whenever it has not yet seen a success for that hash, and always when `crypto.subtle` is missing (plain-http LAN address). `memo` and `context` are sent in full every time.

Client timeouts: 15 s per request (35 s with effort `high`); a timed-out, network-failed, 429 or 5xx batch is retried once before its lines are marked failed. A request the client abandons returns no `usage`, so it is not counted in the client's cost estimate (the upstream may still bill the part it processed).

### `POST /recap`
Request: `{ model, tpl, rows: string[], budget?: number }`. Same chunking/merging logic the client had (`makeRecap`).
Response: SSE (`text/event-stream`), one JSON object per `data:` line:
`{ type: "step", kind: "part", i, n }` · `{ type: "step", kind: "merge", n }` · `{ type: "done", text, usage }` · `{ type: "error", error }`.

### `POST /speakers/judge`
Request: `{ model, input: JudgeInput }` (`src/spk/judge.ts`). Server runs `judgeSpeakers` with reasoning effort `medium`.
Response: `{ output: JudgeOutput, usage }`.

### `POST /speakers/live`
Request: `{ model, effort, tpl: { description, spkNotes, source? }, people: GlossEntry[], groups: JudgeApiGroup[], lines: JudgeApiLine[], ctx: JudgeApiLine[] }`. Server builds the live-judge system prompt and user message (`liveJudgePrompt`) and calls the model with the live-judge schema.
Response: `{ result: <parsed model JSON>, usage }`. The client still runs `parseLiveJudge`.

### `POST /creator`
Request: `{ model, uiLang: "zh" | "en", text, files: string[], parts: AttachPart[], past: { role: "user" | "ai", text, files?: string[] }[], draft }` (`draft` = the `draftForGPT()` object). The server builds the Responses body (`CREATOR_SYSTEM`, `CREATOR_SCHEMA`, web search tool, `stream: true`).
Optional header `X-Relay-Job: <id>` is forwarded. Resume: body `{ resume: true }` with the same `X-Relay-Job` → server sends `{ relay_resume: true }` upstream.
Response: the upstream SSE stream passed through unchanged (so `readResponseStream` keeps working).

### `GET /asr?model=<asr model>` (WebSocket)
Server checks the model, opens `REALTIME_API/realtime?intent=transcription` (ws/wss) with the bearer key and relays frames both ways. In the client's `session.update`, the server forces the transcription model to the one in the query string. Closing either side closes the other. Binary frames from the client are raw PCM16 audio (24 kHz mono, little-endian): the server wraps each one into `{"type":"input_audio_buffer.append","audio":"<base64>"}` before sending it upstream, so the client skips per-frame base64 and JSON. Text frames are relayed as before (older clients keep working). The client sends binary frames only when `/config` says `asrBinary: true`.

## Deployment modes

The same server code runs in two places:

| | Self-hosted (`node dist-server/tsuji-server.mjs`) | Vercel (one-click example) |
|---|---|---|
| Entry | `server/main.ts` (`createApp` → `http.Server`) | `api/index.ts`: a Vercel Node function wrapping the same request handler; `vercel.json` rewrites `/api/(.*)` to it with the `/api` prefix stripped before routing |
| Login | configure `USER_HEADER` behind an auth proxy | `ACCESS_PASSWORD` (see below) |
| ASR | `/asr` WebSocket relay (`ASR_MODE=relay`, default) | `ASR_MODE=token`: `POST /asr/token`, the browser connects to OpenAI with a short-lived client secret |
| Server templates | files in `DATA_DIR` | Upstash Redis over REST if `KV_REST_API_URL`+`KV_REST_API_TOKEN` (or `UPSTASH_REDIS_REST_URL`+`UPSTASH_REDIS_REST_TOKEN`) are set; otherwise server templates are disabled |
| Text upstream | `TEXT_API` (e.g. a ChatGPT-subscription relay) | `TEXT_API` default `https://api.openai.com/v1` |
| Long requests | no limit | function `maxDuration` 300 s |

The request handler must not depend on `http.Server` (export it as `createHandler(opts)`; `createApp` = `createServer(createHandler(opts))` + the WebSocket upgrade). On Vercel the body may already be consumed/parsed by the platform: the handler must accept a pre-parsed `req.body` when present.

Extra environment variables:

| Name | Meaning |
|---|---|
| `OPENAI_API_KEY` | key used for both upstreams when no key file is given (`TEXT_API_KEY` / `REALTIME_API_KEY` override per upstream). Key files win over env vars |
| `ACCESS_PASSWORD` | if set, requests must carry a valid session cookie from `POST /login` (identity headers are ignored) |
| `AUTH_SECRET` | HMAC secret for the session cookie (default: derived from `ACCESS_PASSWORD`, so changing the password logs everyone out) |
| `ASR_MODE` | `relay` (default when not on Vercel) or `token` (default when `process.env.VERCEL` is set) |

Authentication modes are exclusive. If `ACCESS_PASSWORD` is set, only a valid session cookie identifies the user. Otherwise `DEFAULT_USER` selects a fixed local development user, or explicitly setting `USER_HEADER` selects trusted-proxy authentication. With none configured, every request is 401. Existing self-hosted deployments must explicitly configure `USER_HEADER=Remote-User` (already in the example service). Never expose a trusted-proxy or development origin directly; the proxy must authenticate each request and overwrite the identity header.

### Additions to `GET /config`
`{ ..., asrMode: "relay" | "token", serverTemplates: boolean, login: boolean, asrBinary: boolean }` — `login` = this deployment uses password login (so the client can show a logout button); `asrBinary` = the `/asr` relay accepts binary PCM16 frames (only meaningful with `asrMode: "relay"`; missing means send JSON `input_audio_buffer.append` text frames). `/config` itself answers 401 `{ error, login: true }` when not logged in and password login is available, so the client knows to show the login form. When no sign-in method is configured at all (no `ACCESS_PASSWORD`, no user header, no `DEFAULT_USER`), every 401 carries `setup: true` instead and the client shows a persistent notice telling the deployer to set `ACCESS_PASSWORD`.

### `POST /login` / `POST /logout`
`/login` body `{ password, name? }`. On success sets cookie `tsuji_session` (HttpOnly, Secure when the request is https, SameSite=Lax, Path=/, 30 days) holding `name` (default `"default"`, trimmed, max 40 chars) + expiry + HMAC; returns `{ user }`. Wrong password → 401 after a ~500 ms delay. Compare in constant time. `/logout` clears the cookie. Server templates are per `name`.

### `POST /asr/token` (token mode)
Request `{ model, session }` where `session` is the transcription session config the client would have sent in `session.update`. The server forces the model (whitelist), calls OpenAI to mint a short-lived Realtime client secret for a transcription session with that config, and returns `{ value, expires_at, url }` (`url` = the wss URL the browser should open). The browser opens `new WebSocket(url, ["realtime", "openai-insecure-api-key." + value])` and does NOT send its own model. Check the current OpenAI docs for the exact client-secret endpoint and session shape for transcription. In relay mode this endpoint returns 404; in token mode `/asr` returns 404.

### `/creator` without a relay
When `TEXT_API` is not a relay that understands `X-Relay-Job`, resume is not available: `/config` adds `creatorResume: false` (true only when `CREATOR_RESUME=1`, which the self-hosted unit sets) and the client sends a single attempt without the job header.
