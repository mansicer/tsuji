<h1 align="center">Tsuji</h1>

<p align="center"><b>Live bilingual subtitles in your browser</b></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/mansicer/tsuji?color=blue" alt="License"></a>
  <a href="https://github.com/mansicer/tsuji/commits/main"><img src="https://img.shields.io/github/last-commit/mansicer/tsuji" alt="Last commit"></a>
  <a href="https://github.com/mansicer/tsuji/stargazers"><img src="https://img.shields.io/github/stars/mansicer/tsuji?style=flat" alt="Stars"></a>
  <br>
  <img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/Vite-646CFF?logo=vite&logoColor=white" alt="Vite">
  <img src="https://img.shields.io/badge/OpenAI-Realtime%20%2B%20GPT-412991?logo=openai&logoColor=white" alt="OpenAI Realtime + GPT">
  <img src="https://img.shields.io/badge/ONNX%20Runtime-Web-005CED?logo=onnx&logoColor=white" alt="ONNX Runtime Web">
  <img src="https://img.shields.io/badge/FFmpeg-wasm-007808?logo=ffmpeg&logoColor=white" alt="ffmpeg.wasm">
</p>

<p align="center">English · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center"><a href="https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fmansicer%2Ftsuji&project-name=tsuji&repository-name=tsuji&env=OPENAI_API_KEY,ACCESS_PASSWORD&envDescription=OpenAI%20API%20key%20%28used%20only%20on%20the%20server%29%20and%20an%20access%20password%20for%20your%20deployment.&envLink=https%3A%2F%2Fgithub.com%2Fmansicer%2Ftsuji%23deploy-to-vercel"><img src="https://vercel.com/button" alt="Deploy with Vercel"></a></p>

**Live bilingual subtitles in your browser.** Open the page on your phone or laptop, start the microphone, and Tsuji turns continuous speech into line-by-line bilingual subtitles: OpenAI Realtime transcribes, then GPT corrects the transcript against your glossary and translates it.

No app to install: the page runs in the browser and talks to a small Tsuji server. [Deploy it to Vercel](#deploy-to-vercel) in one click with your OpenAI API key, or [host it yourself](#self-hosting-advanced). The server holds the OpenAI keys, the model list and the prompts, and relays every model request (speech recognition, translation, summaries, speaker naming, template creation). Microphone capture, subtitles, sessions, file decoding and voice grouping stay in the browser.

*Tsuji (通事) were the official interpreters of Edo-period Japan.*

## Features

- **Templates**: background notes, people and terminology glossary, and translation style for a show or event. The same glossary feeds both recognition (prompt / keywords) and translation (fixing misheard names by their reading, keeping translations consistent). Create one by chatting with GPT and uploading material such as slides, or import / export them as JSON. Each template is saved either on the server (per signed-in user, available on all your devices) or only on this device. When changing where an existing template is saved, the original is kept until the destination write succeeds.
- **Translation memory**: while translating, the model may keep short notes useful for later lines (who is present, the current topic, nicknames, what an ambiguous term refers to) and uses them for every following batch. Notes are saved per session and shown under Records.
- **Summaries**: generate a summary of a session's subtitles; long logs are split into parts that fit the model's context and merged.
- **Sessions**: each translation is a session with its own languages, models, audio and display settings, and subtitle history. Sessions survive page reloads and discarded tabs.
- **File translation**: upload a video or audio file. The audio track is extracted in the browser with ffmpeg.wasm and processed at 4× speed. Subtitles are overlaid on the player in sync and can be exported as SRT / VTT.
- **Speaker identification** (experimental): a CAM++ speaker-embedding model runs locally in the browser to group voices, then GPT works out who each group is from the subtitles and the template's people and speaker cues. Each line is tagged with its speaker, at a cost of a few cents per episode. Confirmed voices can be saved into the template so people are recognized automatically next time.
  - **Live sessions**: voices are grouped while you listen and each subtitle gets a speaker tag. Groups are named from the template's voice library, by tapping a tag, or by GPT, which is asked every few minutes about groups the library doesn't know. Optionally, record the mic and turn the recording into a file session for a full re-analysis afterwards (off by default; many venues prohibit recording).
- Languages: Chinese, English, Japanese, Korean, French, German and Spanish for both source and target. The interface is available in Chinese and English.

## Usage

Open the deployed page (sign in if your server asks) → create a session → **Start**. Mobile browsers only grant microphone access over HTTPS.

At live events: keep the screen on, don't switch to another app (iOS stops the microphone in the background), and point the phone toward the speakers. Check the venue rules first, since many events prohibit recording.

### Example templates

Added to your templates the first time you open the app. After that they are ordinary templates: edit them, delete them, or bring them back with **Reset to initial settings** in Settings (which also restores default settings and leaves your own templates and sessions alone).

- **MyGO!!!!!の迷子集会**: BanG Dream! MyGO!!!!! radio show (characters, voice actors, songs, speaker cues)
- **EXTEND STEP HOOOOPE! 番組イベント2026**: live event of a rookie voice-actor radio show by Bunka Hoso Extend

## Deploy to Vercel

The quickest way to run your own copy. You need an [OpenAI API key](https://platform.openai.com/api-keys) with access to the Realtime transcription models.

1. Click **Deploy with Vercel** above. Vercel copies this repository into your GitHub account and creates a project.
2. Fill in the two variables it asks for:
   - `OPENAI_API_KEY`: your OpenAI API key. It stays on the server and is never sent to the browser.
   - `ACCESS_PASSWORD`: the password for the page. Anyone with it can spend your API credit, so pick a strong one.
3. Deploy, open the project URL and sign in with the password. The optional display name keeps server-side templates apart when several people share one deployment.

**Optional: keep templates on the server.** Without storage, templates are saved in each browser only. To share them across devices, add **Upstash for Redis** from the [Vercel Marketplace](https://vercel.com/marketplace/upstash) (project → Storage → Create database), connect it to the project and redeploy. The server picks up the `KV_REST_API_*` variables it sets.

How the Vercel deployment differs from self-hosting:
- **Speech recognition** connects the browser directly to OpenAI using a short-lived client secret minted by the server, so audio does not pass through Vercel and your API key never leaves the server.
- **API billing only**: every request is charged to your OpenAI API account. The ChatGPT-subscription relay below needs a long-running server.
- **300-second function limit**: a long template-creator turn (web search plus large attachments) can be cut off and cannot be resumed; send it again.
- If the page says the server is not set up yet, no sign-in method is configured: set `ACCESS_PASSWORD` in the project's environment variables (project → Settings → Environment Variables) and redeploy.
- Changing `ACCESS_PASSWORD` signs everyone out. Other variables (`AUTH_SECRET`, `TEXT_API`, `MODELS_FILE`, …) are listed in [docs/server-api.md](docs/server-api.md#deployment-modes).

## Architecture

```
browser (static page)  ──/api/*──▶  Tsuji server (Node)  ──▶  OpenAI (or an OpenAI-compatible relay)
mic, UI, sessions,                   keys, model list,         Realtime transcription,
subtitles, ffmpeg.wasm,              prompts, server-side      Chat Completions, Responses
CAM++ voice grouping                 templates per user
```

The page calls the server under `VITE_API` (default `/api`); the server's routes have no prefix, so the reverse proxy (or the Vercel rewrite) strips it. On Vercel, speech recognition skips the server: the browser streams audio straight to OpenAI with a short-lived token the server mints. The full API and the server's environment variables are in [docs/server-api.md](docs/server-api.md).

## Development

```bash
npm install
npm run dev            # page dev server; /api/* is proxied to the Tsuji server on 127.0.0.1:8787
npm run start:server   # Tsuji server (set OPENAI_API_KEY, and DEFAULT_USER for local use)
npm test               # unit tests
npm run build          # page, output in dist/
npm run build:server   # server, one file: dist-server/tsuji-server.mjs (Node 22+)
npm run e2e            # end-to-end tests in Chromium against dist/ (fake server and recognizer, no API cost)
```

The first `npm run dev` / `build` downloads the 28 MB speaker model to `public/models/`. All large assets are served from the same origin with no external CDN: ffmpeg.wasm (32 MB) and the onnxruntime-web wasm (14 MB) come from npm dependencies, and the CAM++ model is downloaded and sha256-verified by `scripts/fetch-model.mjs` before the build. Each is loaded only when needed.

## Self-hosting (advanced)

Run the server on your own machine when you want your own login, no time limits, or the ChatGPT-subscription relay.

```bash
cp .env.selfhost.example .env.selfhost   # fill in the deploy target and paths
npm run deploy:selfhost                  # deploys committed code only: the page and the server
```

What your server needs:
- Run `dist-server/tsuji-server.mjs` with Node 22+ as a service, with the environment variables from [docs/server-api.md](docs/server-api.md) (upstream URLs, key files, `DATA_DIR` for server-side templates).
- A reverse proxy that serves the page, puts a login in front of it, and routes `<base>/api/*` to the server **with the prefix stripped** (for example `/translate/api/config` → `/config`), including WebSocket upgrades for `/asr`. Explicitly set `USER_HEADER=Remote-User` (as in the example service), and have the proxy authenticate every request and overwrite that header with the logged-in user. Keep the origin inaccessible directly; requests without the trusted header get 401.

### Using a ChatGPT (Codex) subscription (optional)

Tools such as OpenClaw, pi and Hermes Agent can sign in with a ChatGPT account and send LLM requests through the Codex subscription instead of a paid API key. Tsuji can do the same, since all text requests already go through your server:

1. On the server, run a bridge that signs in with your ChatGPT account and exposes an OpenAI-compatible API, for example [GPTMock](https://github.com/rapidrabbit76/GPTMock) (a fork of [ChatMock](https://github.com/RayBytes/ChatMock)): `uvx gptmock login`, then `uvx gptmock serve`, which listens on `http://127.0.0.1:8000/v1`. Keep it bound to localhost.
2. Point the Tsuji server's `TEXT_API` at the bridge (for example `TEXT_API=http://127.0.0.1:8000/v1`). Translation, summaries, speaker naming and the template creator then use the subscription.
3. Keep `REALTIME_API` on `api.openai.com` with an API key: speech recognition uses the Realtime transcription API, which a ChatGPT subscription does not cover.
4. Check with the bridge's `/v1/models` that the models offered in Settings are available on your plan; override the lists with `MODELS_FILE` if needed.

Notes:
- The spend estimate in Records skips requests whose `usage` contains `"billed_to": "chatgpt_subscription"`. If your bridge doesn't add this field, those requests are counted at API list prices.
- Bridges mimic the Codex client and may not support every request option. Web search and file attachments in the template creator are the most likely to fail.
- Signing in with a subscription outside OpenAI's own apps is not an official API. It uses your plan's Codex limits, can stop working without notice, and you are responsible for checking it against OpenAI's terms.

## Acknowledgements

- Speaker model: [3D-Speaker](https://github.com/modelscope/3D-Speaker) CAM++ (`speech_campplus_sv_zh-cn_16k-common`), ONNX export from [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)
- [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm), [onnxruntime-web](https://github.com/microsoft/onnxruntime)

## License

[Apache-2.0](LICENSE)
