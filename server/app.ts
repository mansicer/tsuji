// Tsuji 服务器:浏览器的所有模型请求(识别、翻译、摘要、说话人判定、模板创建)都经这里转发到上游,
// 上游地址和 key、模型列表、提示词都在服务器上;另外按用户存「放在服务器上」的模板。接口见 docs/server-api.md
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { judgeSpeakers, type JudgeInput } from "../src/spk/judge";
import type { GlossEntry } from "../src/glossary";
import { translateMessages, toGlossary, TRANSLATE_FORMAT, type TranslateReq, type TranslateTpl } from "../src/shared/translate";
import { makeRecap } from "../src/shared/recap";
import { CREATOR_SCHEMA, CREATOR_SYSTEM } from "../src/shared/creator";
import { LIVE_JUDGE_SCHEMA, liveJudgePrompt, liveJudgeSystem, type JudgeApiGroup, type JudgeApiLine } from "../src/shared/live-judge-prompt";

export interface ServerOpts {
  dataDir: string;
  textApi: string; textKeyFile?: string;
  realtimeApi: string; realtimeKeyFile?: string;
  userHeader: string; defaultUser?: string;
  modelsFile?: string;
}
type Role = "asr" | "mt" | "ct";
interface ModelCfg { models: Record<Role, string[]>; defaults: { asr: string; mt: string; ct: string; mtEffort: string } }
/** 和 index.html 里的选项一致;MODELS_FILE 可覆盖 */
export const MODELS: ModelCfg = {
  models: { asr: ["gpt-live-transcribe", "gpt-transcribe"], mt: ["gpt-6-luna", "gpt-6.1-sol"], ct: ["gpt-6.1-sol", "gpt-6-luna"] },
  defaults: { asr: "gpt-live-transcribe", mt: "gpt-6-luna", ct: "gpt-6.1-sol", mtEffort: "medium" },
};
const MB = 1048576, BODY_MAX = 2 * MB, CREATOR_MAX = 64 * MB, TRANSLATE_TIMEOUT = 30_000;
type Usage = Record<string, unknown>;
type UsageItem = { model: string; usage: Usage | undefined };

export function optsFromEnv(env = process.env): ServerOpts {
  return {
    dataDir: env.DATA_DIR || "./data",
    textApi: env.TEXT_API || "https://api.openai.com/v1", textKeyFile: env.TEXT_API_KEY_FILE || undefined,
    realtimeApi: env.REALTIME_API || "https://api.openai.com/v1", realtimeKeyFile: env.REALTIME_API_KEY_FILE || undefined,
    userHeader: env.USER_HEADER || "Remote-User", defaultUser: env.DEFAULT_USER || undefined,
    modelsFile: env.MODELS_FILE || undefined,
  };
}

/** 带状态码的错误,handler 外层统一转成 { error } */
class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }

export function createApp(o: ServerOpts): Server {
  // key 每次请求时读(换 key 不用重启),不打日志
  const readKey = async (f?: string) => (f ? (await readFile(f, "utf8")).trim() : "");
  async function models(): Promise<ModelCfg> {
    if (!o.modelsFile) return MODELS;
    const j = JSON.parse(await readFile(o.modelsFile, "utf8"));
    return { models: { ...MODELS.models, ...j.models }, defaults: { ...MODELS.defaults, ...j.defaults } };
  }
  async function checkModel(role: Role, m: unknown): Promise<string> {
    if (typeof m !== "string" || !(await models()).models[role].includes(m)) throw new HttpError(400, `model not allowed: ${String(m)}`);
    return m;
  }
  function userOf(req: IncomingMessage): string | null {
    const h = req.headers[o.userHeader.toLowerCase()];
    const u = (Array.isArray(h) ? h[0] : h)?.trim();
    return u || o.defaultUser || null;
  }

  // ---------- 上游 ----------
  async function upstream(path: string, body: unknown, extra: Record<string, string> = {}, signal?: AbortSignal): Promise<Response> {
    const key = await readKey(o.textKeyFile);
    const res = await fetch(o.textApi.replace(/\/$/, "") + path, {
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
  /** Chat Completions 一次调用,返回 message.content 和 usage */
  async function chat(body: Record<string, unknown>, signal?: AbortSignal): Promise<{ content: string; usage: Usage | undefined }> {
    const d = await (await upstream("/chat/completions", body, {}, signal)).json();
    return { content: d.choices[0].message.content, usage: d.usage };
  }
  const jsonFormat = (name: string, schema: object) => ({ type: "json_schema", json_schema: { name, strict: true, schema } });

  // ---------- 模板存储:DATA_DIR/users/<sha256(user) 前 16 位>/templates.json,写临时文件再改名 ----------
  const tplFile = (user: string) => join(o.dataDir, "users", createHash("sha256").update(user).digest("hex").slice(0, 16), "templates.json");
  async function loadTpls(user: string): Promise<Record<string, unknown>[]> {
    try { const j = JSON.parse(await readFile(tplFile(user), "utf8")); return Array.isArray(j.templates) ? j.templates : []; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  }
  // 同一用户的写入排队,免得两个并发请求互相覆盖
  const queues = new Map<string, Promise<unknown>>();
  function editTpls<T>(user: string, fn: (list: Record<string, unknown>[]) => T): Promise<T> {
    const run = (queues.get(user) || Promise.resolve()).catch(() => {}).then(async () => {
      const list = await loadTpls(user), out = fn(list), f = tplFile(user);
      await mkdir(join(f, ".."), { recursive: true });
      const tmp = `${f}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(tmp, JSON.stringify({ templates: list }));
      await rename(tmp, f);
      return out;
    });
    queues.set(user, run);
    return run;
  }

  // ---------- HTTP ----------
  function readBody(req: IncomingMessage, limit: number): Promise<any> {
    return new Promise((ok, bad) => {
      const chunks: Buffer[] = []; let n = 0;
      req.on("data", (c: Buffer) => { n += c.length; if (n > limit) { bad(new HttpError(413, "body too large")); req.destroy(); } else chunks.push(c); });
      req.on("end", () => { try { ok(n ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch { bad(new HttpError(400, "invalid JSON")); } });
      req.on("error", bad);
    });
  }
  const send = (res: ServerResponse, status: number, obj: unknown) => { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };
  /** 客户端断开时中止上游请求 */
  const abortOnClose = (res: ServerResponse) => { const c = new AbortController(); res.on("close", () => { if (!res.writableFinished) c.abort(); }); return c; };

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url || "/", "http://x"), p = url.pathname, m = req.method || "GET";
    const user = userOf(req);
    if (!user) throw new HttpError(401, "not logged in");

    if (p === "/config" && m === "GET") { const c = await models(); return send(res, 200, { user, models: c.models, defaults: c.defaults }); }

    if (p === "/templates" && m === "GET") return send(res, 200, { templates: await loadTpls(user) });
    const tm = p.match(/^\/templates\/([^/]+)$/);
    if (tm) {
      const id = decodeURIComponent(tm[1]);
      if (!id || id.length > 200) throw new HttpError(400, "bad id");
      if (m === "PUT") {
        const b = await readBody(req, BODY_MAX);
        if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "template must be an object");
        const tp = { ...b, id, scope: "server", updatedAt: typeof b.updatedAt === "number" ? b.updatedAt : Date.now() };
        await editTpls(user, (list) => { const i = list.findIndex((x) => x.id === id); if (i >= 0) list[i] = tp; else list.push(tp); });
        return send(res, 200, { template: tp });
      }
      if (m === "DELETE") {
        await editTpls(user, (list) => { const i = list.findIndex((x) => x.id === id); if (i >= 0) list.splice(i, 1); });
        return send(res, 200, { ok: true });
      }
    }

    if (m !== "POST") throw new HttpError(404, "not found");

    if (p === "/translate") {
      const b = await readBody(req, BODY_MAX), model = await checkModel("mt", b.model);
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
      const b = await readBody(req, CREATOR_MAX), job = req.headers["x-relay-job"];
      const extra: Record<string, string> = typeof job === "string" && job ? { "X-Relay-Job": job } : {};
      let body: unknown;
      if (b.resume) {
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

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      const st = e instanceof HttpError ? e.status : 502;
      if (!(e instanceof HttpError)) console.error(req.method, req.url, (e as Error).message);
      if (res.headersSent) { res.destroy(); return; }
      send(res, st, { error: (e as Error).message || "error" });
    });
  });

  // ---------- /asr:WebSocket 转发到 Realtime,session.update 里的识别模型改成查询参数里的 ----------
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * MB });
  const reject = (sock: Duplex, status: number, msg: string) => { sock.end(`HTTP/1.1 ${status} ${msg}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(msg)}\r\n\r\n${msg}`); };
  server.on("upgrade", (req, sock, head) => {
    void (async () => {
      const url = new URL(req.url || "/", "http://x");
      if (url.pathname !== "/asr") return reject(sock, 404, "Not Found");
      if (!userOf(req)) return reject(sock, 401, "Unauthorized");
      const model = url.searchParams.get("model");
      if (!model || !(await models()).models.asr.includes(model)) return reject(sock, 400, "Bad Request");
      const key = await readKey(o.realtimeKeyFile);
      wss.handleUpgrade(req, sock, head, (client) => relay(client, model, key));
    })().catch((e) => { console.error("asr upgrade:", (e as Error).message); reject(sock, 500, "Internal Server Error"); });
  });
  function relay(client: WebSocket, model: string, key: string) {
    const up = new WebSocket(o.realtimeApi.replace(/\/$/, "").replace(/^http/, "ws") + "/realtime?intent=transcription", { headers: key ? { Authorization: "Bearer " + key } : {} });
    const buf: [RawData, boolean][] = [];
    const closeCode = (c: number) => (c >= 1000 && c <= 4999 && c !== 1004 && c !== 1005 && c !== 1006 && c !== 1015 ? c : 1011);
    const force = (data: RawData, bin: boolean): [RawData | string, boolean] => {
      if (bin) return [data, bin];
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
    client.on("message", (data, bin) => { if (up.readyState === WebSocket.OPEN) up.send(...sendArgs(force(data, bin))); else buf.push([data, bin]); });
    up.on("open", () => { for (const [d, b] of buf.splice(0)) up.send(...sendArgs(force(d, b))); });
    up.on("message", (data, bin) => { if (client.readyState === WebSocket.OPEN) client.send(data, { binary: bin }); });
    up.on("close", (c, r) => { if (client.readyState <= WebSocket.OPEN) client.close(closeCode(c), r.toString().slice(0, 120)); });
    up.on("unexpected-response", (_req, r) => { if (client.readyState <= WebSocket.OPEN) client.close(r.statusCode === 401 || r.statusCode === 403 ? 4001 : 1011, `upstream ${r.statusCode}`); up.terminate(); });
    up.on("error", (e) => { if (client.readyState <= WebSocket.OPEN) client.close(1011, e.message.slice(0, 120)); });
    client.on("close", () => { if (up.readyState === WebSocket.CONNECTING) up.terminate(); else if (up.readyState === WebSocket.OPEN) up.close(); });
    client.on("error", () => up.terminate());
  }
  const sendArgs = ([d, bin]: [RawData | string, boolean]): [RawData | string, { binary: boolean }] => [d, { binary: bin }];
  server.on("close", () => { for (const c of wss.clients) c.terminate(); });
  return server;
}
