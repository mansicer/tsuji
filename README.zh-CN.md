<h1 align="center">Tsuji(通事)</h1>

<p align="center"><b>浏览器里的实时双语字幕翻译</b></p>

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

<p align="center"><a href="README.md">English</a> · 简体中文</p>

<p align="center"><a href="https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fmansicer%2Ftsuji&project-name=tsuji&repository-name=tsuji&env=OPENAI_API_KEY,ACCESS_PASSWORD&envDescription=OpenAI%20API%20key%20%28used%20only%20on%20the%20server%29%20and%20an%20access%20password%20for%20your%20deployment.&envLink=https%3A%2F%2Fgithub.com%2Fmansicer%2Ftsuji%23deploy-to-vercel"><img src="https://vercel.com/button" alt="Deploy with Vercel"></a></p>

手机或电脑浏览器直接开麦,连续收音 → OpenAI Realtime 语音识别 → GPT 按模板词表校正并翻译,一句一句出双语字幕。
不用装 App:页面在浏览器里运行,连到一个 Tsuji 服务器:可以用自己的 OpenAI API 密钥[一键部署到 Vercel](#部署到-vercel),也可以[自己托管](#自托管进阶)。服务器保管 OpenAI 密钥、模型列表和提示词,所有模型请求(语音识别、翻译、摘要、说话人判定、模板创建)都经它转发;收音、字幕、会话、文件解码和声纹分组留在浏览器里。

- **模板**:节目或活动的背景说明、出演者和专有名词表、译文风格。同一份词表同时给识别(提示词 / 关键词)和翻译(按读音纠正听错的人名、统一译名)。可以和 GPT 对话、上传课件等资料新建模板,也可以导入导出。每个模板可以存在服务器上(按登录用户,各设备通用),或者只存在本机。更改已有模板的保存位置时,先确认新位置写入成功,再删除原件。
- **翻译记忆**:翻译时模型可以把对后续翻译有用的信息(谁在场、当前话题、昵称、某个词指什么)记成简短笔记,之后每批翻译都会带上;按会话保存,在「记录」里查看。
- **摘要**:按会话生成字幕摘要;记录太长时按模型上下文分段整理再合并。
- **会话**:每次翻译是一个会话,单独保存语言、模型、收音和显示设置以及字幕记录,刷新或标签页被回收后自动恢复。
- **文件翻译**:上传视频或音频,浏览器内用 ffmpeg.wasm 提取音轨后按 4 倍速识别翻译,播放器上同步叠加字幕,可导出 SRT / VTT。
- **说话人**(实验功能):浏览器本地用 CAM++ 声纹模型把声音分组,再由 GPT 结合字幕、模板里的出演者和说话人线索认出每组是谁,每句字幕标上说话人(每集约几美分 API 费用)。确认过的声音可以存进模板,下次自动认人。
  - **实时会话**:收音时边听边把声音分组,每句字幕标上说话人。组的名字来自模板声纹库、点标签手动指定,或者每隔几分钟问一次 GPT(只问声纹库认不出的组)。也可以开启录音,结束后转成文件会话完整重新分析(默认关闭;很多活动禁止录音)。
- 识别语言 / 目标语言:中、英、日、韩、法、德、西;界面中英文。

## 使用

打开部署好的页面(服务器要求时先登录)→ 新建会话 →「开始收音」。手机浏览器只在 HTTPS 下给麦克风权限。

现场注意:屏幕保持常亮、不要切到别的 App(iOS 切后台会停麦),手机朝向音箱。另外请先确认会场规定,很多活动禁止录音录像。

## 部署到 Vercel

最快的部署方式。需要一个能用 Realtime 转写模型的 [OpenAI API 密钥](https://platform.openai.com/api-keys)。

1. 点上面的 **Deploy with Vercel**。Vercel 会把本仓库复制到你的 GitHub 账号并建好项目。
2. 填它要求的两个变量:
   - `OPENAI_API_KEY`:OpenAI API 密钥。只留在服务器上,不会发给浏览器。
   - `ACCESS_PASSWORD`:页面的访问密码。知道密码的人都能花你的 API 额度,请设得复杂一些。
3. 部署完成后打开项目网址,输入密码登录。显示名可以不填;几个人共用一个部署时,服务器上的模板按显示名分开存。

**可选:把模板存在服务器上。** 不加存储时模板只存在各自的浏览器里。想在多台设备间共用,从 [Vercel Marketplace](https://vercel.com/marketplace/upstash) 添加 **Upstash for Redis**(项目 → Storage → Create database),连到项目后重新部署即可;服务器会读取它设置的 `KV_REST_API_*` 变量。

和自托管的区别:
- **语音识别**:服务器签发短时的 client secret,浏览器直接连 OpenAI。音频不经过 Vercel,API 密钥也不离开服务器。
- **只能用 API 计费**:所有请求都记在你的 OpenAI API 账户上。下文的 ChatGPT 订阅转接需要常驻的服务器。
- **函数最长 300 秒**:模板创建里耗时很长的一轮(联网搜索加大附件)可能被中断,而且不能续读,需要重新发送。
- 改了 `ACCESS_PASSWORD` 所有人都要重新登录。其他变量(`AUTH_SECRET`、`TEXT_API`、`MODELS_FILE` 等)见 [docs/server-api.md](docs/server-api.md#deployment-modes)。

## 架构

```
浏览器(静态页面)  ──/api/*──▶  Tsuji 服务器(Node)  ──▶  OpenAI(或 OpenAI 兼容的转接)
收音、界面、会话、            密钥、模型列表、          Realtime 转写、
字幕、ffmpeg.wasm、           提示词、按用户存的        Chat Completions、Responses
CAM++ 声纹分组                服务器模板
```

页面按 `VITE_API`(默认 `/api`)访问服务器;服务器的路由不带前缀,由反代(或 Vercel 的路由改写)去掉。在 Vercel 上语音识别不经服务器:服务器签发一个短时令牌,浏览器拿它把音频直接发给 OpenAI。完整接口和服务器的环境变量见 [docs/server-api.md](docs/server-api.md)。

## 开发

```bash
npm install
npm run dev            # 页面开发服务器;/api/* 转给 127.0.0.1:8787 上的 Tsuji 服务器
npm run start:server   # Tsuji 服务器(配 OPENAI_API_KEY,本机用再配 DEFAULT_USER)
npm test               # 单元测试
npm run build          # 页面,输出到 dist/
npm run build:server   # 服务器,单个文件 dist-server/tsuji-server.mjs(Node 22+)
npm run e2e            # 端到端测试:在 Chromium 里跑 dist/,服务器和识别接口都是假的,不花钱
```

首次 `npm run dev` / `build` 会下载 28 MB 的声纹模型到 `public/models/`。大文件都和页面同源发布,不依赖外部 CDN:ffmpeg.wasm(32 MB)和 onnxruntime-web 的 wasm(14 MB)来自 npm 依赖,CAM++ 模型构建前由 `scripts/fetch-model.mjs` 下载并校验 sha256。三者都只在用到时才加载。

## 自托管(进阶)

想用自己的登录方式、不受时长限制,或者用 ChatGPT 订阅转接时,把服务器部署在自己的机器上。

```bash
cp .env.selfhost.example .env.selfhost   # 填发布目标和路径
npm run deploy:selfhost                  # 只发布已提交的代码:页面和服务器一起
```

服务器上需要:
- 用 Node 22+ 把 `dist-server/tsuji-server.mjs` 跑成常驻服务,环境变量见 [docs/server-api.md](docs/server-api.md)(上游地址、密钥文件、存服务器模板的 `DATA_DIR`)。
- 反代:发布页面,前面挡一层登录,把 `<base>/api/*` **去掉前缀**后转给服务器(例如 `/translate/api/config` → `/config`),`/asr` 要放行 WebSocket 升级;显式配置 `USER_HEADER=Remote-User`(示例服务已配置),反代必须认证每个请求并覆盖该身份头。源服务不可绕过反代直接访问,没有可信身份头的请求会得到 401。

### 用 ChatGPT(Codex)订阅(可选)

OpenClaw、pi、Hermes Agent 等工具可以登录 ChatGPT 账号,用 Codex 订阅发 LLM 请求,不用另付 API 费用。Tsuji 的文本请求本来就经服务器转发,也可以这样用:

1. 在服务器上运行一个用 ChatGPT 账号登录、对外提供 OpenAI 兼容接口的转接程序,例如 [GPTMock](https://github.com/rapidrabbit76/GPTMock)(从 [ChatMock](https://github.com/RayBytes/ChatMock) 分支而来):先 `uvx gptmock login`,再 `uvx gptmock serve`,监听 `http://127.0.0.1:8000/v1`。只监听本机,不要直接暴露到公网。
2. 把 Tsuji 服务器的 `TEXT_API` 指向转接程序(例如 `TEXT_API=http://127.0.0.1:8000/v1`)。翻译、摘要、说话人判定和模板创建就走订阅。
3. `REALTIME_API` 照旧用 `api.openai.com` 加 API 密钥:语音识别用的是 Realtime 转写接口,ChatGPT 订阅不包含。
4. 用转接程序的 `/v1/models` 确认设置里可选的模型在你的订阅里可用;需要时用 `MODELS_FILE` 改模型列表。

注意:
- 「记录」里的费用估算会跳过 `usage` 里带 `"billed_to": "chatgpt_subscription"` 的请求。转接程序没有加这个字段的话,这些请求按 API 官方价格计入。
- 转接程序是模仿 Codex 客户端发请求的,不一定支持所有请求参数。模板创建里的联网搜索和上传附件最可能出问题。
- 在 OpenAI 自家应用之外用订阅登录不是官方 API。它消耗的是订阅的 Codex 额度,随时可能失效;是否符合 OpenAI 的使用条款,需要部署者自己确认。

## 致谢

- 声纹模型:[3D-Speaker](https://github.com/modelscope/3D-Speaker) CAM++(`speech_campplus_sv_zh-cn_16k-common`),onnx 版本来自 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)
- [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm)、[onnxruntime-web](https://github.com/microsoft/onnxruntime)

## 许可证

[Apache-2.0](LICENSE)
