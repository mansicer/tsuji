// Tsuji 服务器:浏览器的所有模型请求(识别、翻译、摘要、说话人判定、模板创建)都经这里转发到上游,
// 上游地址和 key、模型列表、提示词都在服务器上;另外按用户存「放在服务器上」的模板。接口见 docs/server-api.md
// createHandler 是纯请求处理(自托管的 http.Server 和 Vercel 函数共用),createApp 再加上 /asr WebSocket 转发
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { judgeSpeakers, type JudgeInput } from "../src/spk/judge";
import type { GlossEntry } from "../src/glossary";
import { translateMessages, toGlossary, TRANSLATE_FORMAT, type TranslateReq, type TranslateTpl } from "../src/shared/translate";
import { makeRecap } from "../src/shared/recap";
import { CREATOR_SCHEMA, CREATOR_SYSTEM } from "../src/shared/creator";
import { LIVE_JUDGE_SCHEMA, liveJudgePrompt, liveJudgeSystem, type JudgeApiGroup, type JudgeApiLine } from "../src/shared/live-judge-prompt";
import { EXAMPLES } from "../src/shared/examples";
import { tplCache, tplHash } from "./tplcache";
import { fileStore, redisFromEnv, redisStore, type RedisCfg, type TemplateStore, type Tpl } from "./store";
import { COOKIE, readCookie, sameSecret, sessionCookie, sessionKey, signSession, verifySession } from "./auth";

export interface ServerOpts {
  /** 模板存文件的目录;没有它也没有 redis 时不提供服务器模板 */
  dataDir?: string; redis?: RedisCfg;
  /** key 文件优先,其次 textKey / realtimeKey(环境变量) */
  textApi: string; textKeyFile?: string; textKey?: string;
  realtimeApi: string; realtimeKeyFile?: string; realtimeKey?: string;
  userHeader?: string; defaultUser?: string;
  modelsFile?: string;
  accessPassword?: string; authSecret?: string;
  asrMode?: "relay" | "token";
  creatorResume?: boolean;
}
type Role = "asr" | "mt" | "ct";
interface ModelCfg { models: Record<Role, string[]>; defaults: { asr: string; mt: string; ct: string; mtEffort: string } }
/** 和 index.html 里的选项一致;MODELS_FILE 可覆盖 */
export const MODELS: ModelCfg = {
  models: { asr: ["gpt-live-transcribe", "gpt-transcribe"], mt: ["gpt-6-luna", "gpt-6.1-sol"], ct: ["gpt-6.1-sol", "gpt-6-luna"] },
  defaults: { asr: "gpt-live-transcribe", mt: "gpt-6-luna", ct: "gpt-6.1-sol", mtEffort: "medium" },
};
const MB = 1048576, BODY_MAX = 2 * MB, CREATOR_MAX = 64 * MB, TRANSLATE_TIMEOUT = 30_000, TOKEN_TTL = 120;
type Usage = Record<string, unknown>;
type UsageItem = { model: string; usage: Usage | undefined };
export type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

export function optsFromEnv(env = process.env): ServerOpts {
  const key = env.OPENAI_API_KEY || undefined;
  return {
    // Vercel 上文件系统不持久,只用 Redis
    dataDir: env.VERCEL ? undefined : env.DATA_DIR || "./data", redis: redisFromEnv(env),
    textApi: env.TEXT_API || "https://api.openai.com/v1", textKeyFile: env.TEXT_API_KEY_FILE || undefined, textKey: env.TEXT_API_KEY || key,
    realtimeApi: env.REALTIME_API || "https://api.openai.com/v1", realtimeKeyFile: env.REALTIME_API_KEY_FILE || undefined, realtimeKey: env.REALTIME_API_KEY || key,
    userHeader: env.USER_HEADER?.trim() || undefined, defaultUser: env.DEFAULT_USER || undefined,
    modelsFile: env.MODELS_FILE || undefined,
    accessPassword: env.ACCESS_PASSWORD || undefined, authSecret: env.AUTH_SECRET || undefined,
    asrMode: env.ASR_MODE === "token" || env.ASR_MODE === "relay" ? env.ASR_MODE : env.VERCEL ? "token" : "relay",
    creatorResume: env.CREATOR_RESUME === "1",
  };
}

/** 带状态码的错误,handler 外层统一转成 { error, ...extra } */
class HttpError extends Error { constructor(public status: number, msg: string, public extra?: object) { super(msg); } }
/** 把这个用户还没有的示例模板加进去(按 id 判断) */
async function addExamples(store: TemplateStore, user: string): Promise<void> {
  const have = new Set((await store.list(user)).map((x) => x.id)), now = Date.now();
  for (const [i, ex] of EXAMPLES.entries()) if (!have.has(ex.id)) await store.put(user, { ...ex, scope: "server", updatedAt: now + i });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const send = (res: ServerResponse, status: number, obj: unknown) => { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };
const isHttps = (req: IncomingMessage) => !!(req.socket as TLSSocket).encrypted || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
const wsBase = (api: string) => api.replace(/\/$/, "").replace(/^http/, "ws");

/** Vercel 改写后 req.url 可能是原地址(/api/config?x)或改写后的(/api?__path=config&x),都还原成 /config?x */
export function stripApiPrefix(raw: string): string {
  const u = new URL(raw || "/", "http://x"), sub = u.searchParams.get("__path");
  u.searchParams.delete("__path");
  const path = sub !== null ? "/" + sub.split("/").filter(Boolean).map(encodeURIComponent).join("/") : u.pathname.replace(/^\/api(?=\/|$)/, "") || "/";
  return path + u.search;
}

export function createHandler(o: ServerOpts): Handler {
  const handle = core(o).handle;
  return (req, res) => handle(req, res);
}

function core(o: ServerOpts) {
  // key 每次请求时读(换 key 不用重启),不打日志;key 文件优先于环境变量
  const readKey = async (f: string | undefined, env: string | undefined) => (f ? (await readFile(f, "utf8")).trim() : "") || env || "";
  const textKey = () => readKey(o.textKeyFile, o.textKey), realtimeKey = () => readKey(o.realtimeKeyFile, o.realtimeKey);
  const asrMode = o.asrMode || "relay";
  const store: TemplateStore | null = o.redis ? redisStore(o.redis) : o.dataDir ? fileStore(o.dataDir) : null;
  const skey = o.accessPassword ? sessionKey(o.accessPassword, o.authSecret) : "";
  const tpls = tplCache(); // /translate 收到过的模板,客户端之后只发 tplHash
  async function models(): Promise<ModelCfg> {
    if (!o.modelsFile) return MODELS;
    const j = JSON.parse(await readFile(o.modelsFile, "utf8"));
    return { models: { ...MODELS.models, ...j.models }, defaults: { ...MODELS.defaults, ...j.defaults } };
  }
  async function checkModel(role: Role, m: unknown): Promise<string> {
    if (typeof m !== "string" || !(await models()).models[role].includes(m)) throw new HttpError(400, `model not allowed: ${String(m)}`);
    return m;
  }
  /** Password, explicitly configured trusted proxy, or local dev; never mix identities. */
  function userOf(req: IncomingMessage): string | null {
    if (skey) return verifySession(skey, readCookie(req.headers.cookie, COOKIE));
    if (o.defaultUser) return o.defaultUser;
    if (!o.userHeader) return null;
    const h = req.headers[o.userHeader.toLowerCase()];
    return typeof h === "string" ? h.trim() || null : null;
  }
  const unauth = () => new HttpError(401, o.accessPassword ? "not logged in" : "server not configured: set ACCESS_PASSWORD, or explicitly set USER_HEADER behind a trusted auth proxy", o.accessPassword ? { login: true } : { setup: true });

  // ---------- 上游 ----------
  async function post(base: string, key: string, path: string, body: unknown, extra: Record<string, string> = {}, signal?: AbortSignal): Promise<Response> {
    const res = await fetch(base.replace(/\/$/, "") + path, {
      method: "POST", signal, body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: "Bearer " + key } : {}), ...extra },
    });
    if (!res.ok) {
      const txt = (await res.text()).slice(0, 500);
      const err = new HttpError(res.status === 429 || (res.status >= 400 && res.status < 500) ? res.status : 502, txt || `upstream ${res.status}`);
      (err as HttpError & { tooLong?: boolean }).tooLong = res.status === 400 && /context|too long|maximum/i.test(txt);
      throw err;
    }
    return res;
  }
  const upstream = async (path: string, body: unknown, extra: Record<string, string> = {}, signal?: AbortSignal) => post(o.textApi, await textKey(), path, body, extra, signal);
  /** Chat Completions 一次调用,返回 message.content 和 usage */
  async function chat(body: Record<string, unknown>, signal?: AbortSignal): Promise<{ content: string; usage: Usage | undefined }> {
    const d = await (await upstream("/chat/completions", body, {}, signal)).json();
    return { content: d.choices[0].message.content, usage: d.usage };
  }
  const jsonFormat = (name: string, schema: object) => ({ type: "json_schema", json_schema: { name, strict: true, schema } });

  // ---------- HTTP ----------
  /** Vercel 可能已经把 body 读完并解析成 req.body,有就直接用;否则自己读流 */
  async function readBody(req: IncomingMessage, limit: number): Promise<any> {
    let pre: unknown;
    try { pre = (req as IncomingMessage & { body?: unknown }).body; } catch { throw new HttpError(400, "invalid JSON"); }
    if (pre !== undefined && pre !== null) {
      if (typeof pre !== "string" && !Buffer.isBuffer(pre)) {
        let json: string;
        try { json = JSON.stringify(pre); } catch { throw new HttpError(400, "invalid JSON"); }
        if (typeof json !== "string") throw new HttpError(400, "invalid JSON");
        if (Buffer.byteLength(json) > limit) throw new HttpError(413, "body too large");
        return pre;
      }
      if ((typeof pre === "string" ? Buffer.byteLength(pre) : pre.length) > limit) throw new HttpError(413, "body too large");
      try { return pre.length ? JSON.parse(pre.toString("utf8")) : {}; } catch { throw new HttpError(400, "invalid JSON"); }
    }
    if (req.readableEnded) return {};
    return new Promise((ok, bad) => {
      const chunks: Buffer[] = []; let n = 0;
      req.on("data", (c: Buffer) => { n += c.length; if (n > limit) { bad(new HttpError(413, "body too large")); req.destroy(); } else chunks.push(c); });
      req.on("end", () => { try { ok(n ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch { bad(new HttpError(400, "invalid JSON")); } });
      req.on("error", bad);
    });
  }
  /** 客户端断开时中止上游请求 */
  const abortOnClose = (res: ServerResponse) => { const c = new AbortController(); res.on("close", () => { if (!res.writableFinished) c.abort(); }); return c; };
  const noStore = (status: number) => new HttpError(status, "server templates are disabled on this deployment (set KV_REST_API_URL and KV_REST_API_TOKEN)");

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url || "/", "http://x"), p = url.pathname, m = req.method || "GET";

    // ---------- 登录(ACCESS_PASSWORD) ----------
    if (p === "/login" && m === "POST") {
      if (!o.accessPassword) throw new HttpError(404, "password login is not enabled");
      const b = await readBody(req, BODY_MAX);
      if (typeof b.password !== "string" || !sameSecret(b.password, o.accessPassword)) { await sleep(500); throw new HttpError(401, "wrong password", { login: true }); }
      const name = (typeof b.name === "string" ? b.name.trim() : "").slice(0, 40) || "default";
      res.setHeader("Set-Cookie", sessionCookie(signSession(skey, name), isHttps(req)));
      return send(res, 200, { user: name });
    }
    if (p === "/logout" && m === "POST") { res.setHeader("Set-Cookie", sessionCookie("", isHttps(req), 0)); return send(res, 200, { ok: true }); }

    const user = userOf(req);
    if (!user) throw unauth();

    if (p === "/config" && m === "GET") {
      const c = await models();
      return send(res, 200, { user, models: c.models, defaults: c.defaults, asrMode, serverTemplates: !!store, login: !!o.accessPassword, creatorResume: !!o.creatorResume, asrBinary: true, tplHash: true, templateUserGuard: true });
    }

    if (p === "/templates" && m === "GET") {
      if (!store) throw noStore(404);
      // 第一次列模板时把示例模板加进去;之后它们就是普通模板,删掉的不再自动加回
      if (!(await store.seeded(user))) { await addExamples(store, user); await store.markSeeded(user); }
      return send(res, 200, { templates: await store.list(user) });
    }
    if (p === "/templates/examples" && m === "POST") { // 恢复示例模板:补上缺的,已有的不动
      if (!store) throw noStore(409);
      await addExamples(store, user); await store.markSeeded(user);
      return send(res, 200, { templates: await store.list(user) });
    }
    const tm = p.match(/^\/templates\/([^/]+)(\/checked)?$/);
    if (tm && (m === "PUT" || m === "DELETE")) {
      if (!store) throw noStore(409);
      // 延迟的模板请求必须仍属于提交时的账户；比对已认证身份，而不是用请求头选择账户。
      const expected = req.headers["x-tsuji-expected-user"];
      if (tm[2] && expected !== encodeURIComponent(JSON.stringify(user))) throw new HttpError(409, "template account changed");
      const id = decodeURIComponent(tm[1]);
      if (!id || id.length > 200) throw new HttpError(400, "bad id");
      if (m === "PUT") {
        const b = await readBody(req, BODY_MAX);
        if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "template must be an object");
        const tp: Tpl = { ...b, id, scope: "server", updatedAt: typeof b.updatedAt === "number" ? b.updatedAt : Date.now() };
        await store.put(user, tp);
        return send(res, 200, { template: tp });
      }
      await store.del(user, id);
      return send(res, 200, { ok: true });
    }

    if (m !== "POST") throw new HttpError(404, "not found");

    // ---------- 识别(token 模式):发短期 client secret,浏览器自己连 Realtime ----------
    if (p === "/asr/token") {
      if (asrMode !== "token") throw new HttpError(404, "not found");
      const b = await readBody(req, BODY_MAX), model = await checkModel("asr", b.model);
      const s = b.session && typeof b.session === "object" ? b.session : {};
      // 只取转写会话认的字段,识别模型强制用白名单里的
      const session = {
        type: "transcription",
        audio: { ...s.audio, input: { ...s.audio?.input, transcription: { ...s.audio?.input?.transcription, model } } },
        ...(Array.isArray(s.include) ? { include: s.include } : {}),
      };
      const d = await (await post(o.realtimeApi, await realtimeKey(), "/realtime/client_secrets", { expires_after: { anchor: "created_at", seconds: TOKEN_TTL }, session })).json();
      if (typeof d.value !== "string") throw new HttpError(502, "upstream returned no client secret");
      return send(res, 200, { value: d.value, expires_at: d.expires_at, url: wsBase(o.realtimeApi) + "/realtime?intent=transcription" });
    }
    if (p === "/translate") {
      const b = await readBody(req, BODY_MAX), model = await checkModel("mt", b.model), h = typeof b.tplHash === "string" ? b.tplHash : "";
      // 带全文:核对哈希(SHA-256 很便宜)再缓存,对不上就只用这一次;只带哈希:没缓存就 409 让客户端补传
      if (h && b.tpl) { if (tplHash(b.tpl) === h) tpls.put(user, h, b.tpl); }
      else if (h) { b.tpl = tpls.get(user, h); if (!b.tpl) throw new HttpError(409, "template needed", { needTpl: true }); }
      const ctl = abortOnClose(res), timer = setTimeout(() => ctl.abort(new HttpError(504, "upstream timeout")), TRANSLATE_TIMEOUT);
      try {
        const r = await chat({ model, ...(b.effort ? { reasoning_effort: b.effort } : {}), messages: translateMessages(b as TranslateReq), response_format: TRANSLATE_FORMAT }, ctl.signal);
        const out = JSON.parse(r.content);
        return send(res, 200, { items: out.items || [], memory: { add: out.memory?.add || [], drop: out.memory?.drop || [] }, usage: [{ model, usage: r.usage }] });
      } catch (e) { throw ctl.signal.aborted && ctl.signal.reason instanceof HttpError ? ctl.signal.reason : e; }
      finally { clearTimeout(timer); }
    }

    if (p === "/recap") {
      const b = await readBody(req, BODY_MAX), model = await checkModel("ct", b.model);
      const tpl: TranslateTpl = b.tpl || {}, ctl = abortOnClose(res), usage: UsageItem[] = [];
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
      const ev = (x: unknown) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(x)}\n\n`); };
      try {
        const text = await makeRecap({ tpl: { ...tpl, glossary: undefined } as never, glossary: toGlossary(tpl.glossary) }, model, (b.rows || []).map(String), async (prompt) => {
          const r = await chat({ model, reasoning_effort: "medium", messages: [{ role: "user", content: prompt }] }, ctl.signal);
          usage.push({ model, usage: r.usage });
          return r.content;
        }, (s) => ev({ type: "step", ...s }), Number(b.budget) || 0);
        ev({ type: "done", text, usage });
      } catch (e) { ev({ type: "error", error: (e as Error).message }); }
      return res.end();
    }

    if (p === "/speakers/judge") {
      const b = await readBody(req, BODY_MAX), model = await checkModel("ct", b.model), usage: UsageItem[] = [], ctl = abortOnClose(res);
      const out = await judgeSpeakers(b.input as JudgeInput, async (system, user, schema) => {
        const r = await chat({ model, reasoning_effort: "medium", messages: [{ role: "system", content: system }, { role: "user", content: user }], response_format: jsonFormat("speakers", schema) }, ctl.signal);
        usage.push({ model, usage: r.usage });
        return JSON.parse(r.content);
      });
      // lines 是 Map,JSON 里写成 [句号, { who, basis }] 数组,客户端 new Map(...) 还原
      return send(res, 200, { output: { groups: out.groups, lines: [...out.lines] }, usage });
    }

    if (p === "/speakers/live") {
      const b = await readBody(req, BODY_MAX), model = await checkModel("ct", b.model), ctl = abortOnClose(res);
      const people: GlossEntry[] = b.people || [];
      const r = await chat({
        model, ...(b.effort ? { reasoning_effort: b.effort } : {}),
        messages: [{ role: "system", content: liveJudgeSystem(people) }, { role: "user", content: liveJudgePrompt({ tpl: b.tpl || {}, glossary: { people } }, (b.groups || []) as JudgeApiGroup[], (b.lines || []) as JudgeApiLine[], (b.ctx || []) as JudgeApiLine[]) }],
        response_format: jsonFormat("live_speakers", LIVE_JUDGE_SCHEMA),
      }, ctl.signal);
      return send(res, 200, { result: JSON.parse(r.content), usage: [{ model, usage: r.usage }] });
    }

    if (p === "/creator") {
      // X-Relay-Job 只有上游是能续传的中转(CREATOR_RESUME=1)时才转发
      const b = await readBody(req, CREATOR_MAX), job = o.creatorResume ? req.headers["x-relay-job"] : undefined;
      const extra: Record<string, string> = typeof job === "string" && job ? { "X-Relay-Job": job } : {};
      let body: unknown;
      if (b.resume) {
        if (!o.creatorResume) throw new HttpError(400, "resume is not available on this deployment");
        if (!extra["X-Relay-Job"]) throw new HttpError(400, "resume needs X-Relay-Job");
        body = { relay_resume: true };
      } else {
        const model = await checkModel("ct", b.model), files: string[] = b.files || [];
        const att = (fs?: string[]) => (fs && fs.length ? `\n\n(Attached: ${fs.join(", ")})` : "");
        // 前几轮对话原样带上(和原来客户端拼的一样)
        const past = ((b.past || []) as { role: string; text: string; files?: string[] }[]).map((x) => x.role === "user"
          ? { role: "user", content: [{ type: "input_text", text: x.text + att(x.files) }] }
          : { role: "assistant", content: [{ type: "output_text", text: x.text }] });
        body = {
          model, reasoning: { effort: "medium" }, instructions: CREATOR_SYSTEM(b.uiLang === "en" ? "en" : "zh"), tools: [{ type: "web_search" }],
          input: [...past, { role: "user", content: [
            { type: "input_text", text: `${b.text || ""}${att(files)}\n\n---\nCurrent draft (JSON; may include the user's manual edits):\n${JSON.stringify(b.draft)}` },
            ...(b.parts || []),
          ] }],
          text: { format: { type: "json_schema", name: "template_turn", strict: true, schema: CREATOR_SCHEMA } },
          stream: true,
        };
      }
      const ctl = abortOnClose(res);
      const up = await upstream("/responses", body, extra, ctl.signal);
      res.writeHead(200, { "Content-Type": up.headers.get("content-type") || "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
      if (!up.body) return res.end();
      const s = Readable.fromWeb(up.body as never);
      s.on("error", () => res.destroy());
      s.pipe(res);
      return;
    }

    throw new HttpError(404, "not found");
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    try { await route(req, res); }
    catch (e) {
      const st = e instanceof HttpError ? e.status : 502;
      if (!(e instanceof HttpError)) console.error(req.method, req.url, (e as Error).message);
      if (res.headersSent) { res.destroy(); return; }
      send(res, st, { error: (e as Error).message || "error", ...(e instanceof HttpError ? e.extra : undefined) });
    }
  }
  return { handle, userOf, models, realtimeKey, asrMode };
}

export function createApp(o: ServerOpts): Server {
  const { handle, userOf, models, realtimeKey, asrMode } = core(o);
  const server = createServer((req, res) => void handle(req, res));

  // ---------- /asr(relay 模式):WebSocket 转发到 Realtime,session.update 里的识别模型改成查询参数里的 ----------
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * MB });
  const reject = (sock: Duplex, status: number, msg: string) => { sock.end(`HTTP/1.1 ${status} ${msg}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(msg)}\r\n\r\n${msg}`); };
  server.on("upgrade", (req, sock, head) => {
    void (async () => {
      const url = new URL(req.url || "/", "http://x");
      if (url.pathname !== "/asr" || asrMode !== "relay") return reject(sock, 404, "Not Found");
      if (!userOf(req)) return reject(sock, 401, "Unauthorized");
      const model = url.searchParams.get("model");
      if (!model || !(await models()).models.asr.includes(model)) return reject(sock, 400, "Bad Request");
      const key = await realtimeKey();
      wss.handleUpgrade(req, sock, head, (client) => relay(client, model, key));
    })().catch((e) => { console.error("asr upgrade:", (e as Error).message); reject(sock, 500, "Internal Server Error"); });
  });
  function relay(client: WebSocket, model: string, key: string) {
    const maxQueued = 16 * MB, maxFrames = 1024;
    const up = new WebSocket(wsBase(o.realtimeApi) + "/realtime?intent=transcription", {
      headers: key ? { Authorization: "Bearer " + key } : {}, handshakeTimeout: 10_000, maxPayload: 16 * MB,
    });
    const buf: [RawData, boolean][] = [];
    let queued = 0;
    const size = (data: RawData | string) => typeof data === "string" ? Buffer.byteLength(data) : Array.isArray(data) ? data.reduce((n, x) => n + x.byteLength, 0) : data.byteLength;
    const clear = () => { buf.length = 0; queued = 0; };
    const overloaded = () => {
      clear();
      if (client.readyState === WebSocket.OPEN) client.close(1013, "relay busy");
      up.terminate();
    };
    const closeCode = (c: number) => (c >= 1000 && c <= 4999 && c !== 1004 && c !== 1005 && c !== 1006 && c !== 1015 ? c : 1011);
    const force = (data: RawData, bin: boolean): [RawData | string, boolean] => {
      // 二进制帧是 PCM16 音频(asrBinary):客户端省掉逐帧 base64 和 JSON,这里包成 append 再给上游
      if (bin) return [JSON.stringify({ type: "input_audio_buffer.append", audio: (Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)).toString("base64") }), false];
      try {
        const msg = JSON.parse(data.toString());
        if (msg && msg.type === "session.update" && msg.session) {
          const s = msg.session; s.audio ??= {}; s.audio.input ??= {}; s.audio.input.transcription ??= {};
          s.audio.input.transcription.model = model;
          return [JSON.stringify(msg), false];
        }
      } catch { /* 不是 JSON 就原样转 */ }
      return [data, bin];
    };
    const sendUp = (d: RawData, b: boolean) => {
      const frame = force(d, b);
      if (up.bufferedAmount + size(frame[0]) > maxQueued) { overloaded(); return false; }
      up.send(...sendArgs(frame)); return true;
    };
    client.on("message", (data, bin) => {
      if (client.readyState !== WebSocket.OPEN) return;
      if (up.readyState === WebSocket.OPEN) sendUp(data, bin);
      else if (up.readyState === WebSocket.CONNECTING) {
        if (buf.length >= maxFrames || queued + size(data) > maxQueued) return overloaded();
        queued += size(data); buf.push([data, bin]);
      }
    });
    up.on("open", () => {
      for (const [d, b] of buf) { if (!sendUp(d, b)) break; }
      clear();
    });
    up.on("message", (data, bin) => {
      if (client.readyState !== WebSocket.OPEN) return;
      if (client.bufferedAmount + size(data) > maxQueued) return overloaded();
      client.send(data, { binary: bin });
    });
    up.on("close", (c, r) => { if (client.readyState <= WebSocket.OPEN) client.close(closeCode(c), r.toString().slice(0, 120)); });
    up.on("unexpected-response", (_req, r) => { if (client.readyState <= WebSocket.OPEN) client.close(r.statusCode === 401 || r.statusCode === 403 ? 4001 : 1011, `upstream ${r.statusCode}`); up.terminate(); });
    up.on("error", (e) => { if (client.readyState <= WebSocket.OPEN) client.close(1011, e.message.slice(0, 120)); });
    client.on("close", () => { clear(); if (up.readyState === WebSocket.CONNECTING) up.terminate(); else if (up.readyState === WebSocket.OPEN) up.close(); });
    client.on("error", () => up.terminate());
  }
  const sendArgs = ([d, bin]: [RawData | string, boolean]): [RawData | string, { binary: boolean }] => [d, { binary: bin }];
  server.on("close", () => { for (const c of wss.clients) c.terminate(); });
  return server;
}
