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
| `USER_HEADER` | `Remote-User` | header carrying the logged-in user (set by the auth proxy) |
| `DEFAULT_USER` | — | user name when the header is missing (dev only); without it such requests get 401 |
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

### Templates (per user)
- `GET /templates` → `{ templates: Template[] }`
- `PUT /templates/:id` (body: Template) → `{ template }`. The server sets `scope: "server"` and `updatedAt` (ms) if missing; last write wins.
- `DELETE /templates/:id` → `{ ok: true }`

`Template` is the type in `src/state.ts` plus `scope?: "server" | "local"` (missing = local). Voice libraries (`voices`) are stored with the template. Storage: `DATA_DIR/users/<first 16 hex of sha256(user)>/templates.json`, written atomically. Builtin templates are not stored on the server.

### `POST /translate`
Request: `{ model, effort?, tpl: { name, source, target, description, style, asrPrompt, glossary }, memo: string[], context: { src, tgt }[], segments: { id: number, asr: string }[] }`
The server builds exactly the prompt the client used to build (`SYSTEM` + `SCHEMA` from `prompts.ts`, the "Running notes / Recent context / New ASR segments" user message), calls `TEXT_API/chat/completions` with a 30 s timeout.
Response: `{ items: { id, src, tgt }[], memory: { add, drop }, usage }`.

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
Server checks the model, opens `REALTIME_API/realtime?intent=transcription` (ws/wss) with the bearer key and relays frames both ways. In the client's `session.update`, the server forces the transcription model to the one in the query string. Closing either side closes the other.
