// 和 Tsuji 服务器通信(接口见 docs/server-api.md)。浏览器不直接连 OpenAI:上游地址、密钥、模型列表和提示词都在服务器上
import type { Template } from "./state";
import type { Usage } from "./cost";
import type { MemoOps } from "./memo";
import type { GlossEntry } from "./glossary";
import type { JudgeInput, JudgeOutput } from "./spk/judge";
import type { JudgeApiGroup, JudgeApiLine } from "./spk/live-judge";
import { store } from "./storage";
import { toBase64 } from "./audio";

/** 接口前缀:构建时由 VITE_API 决定,默认同站的 /api(反向代理去掉前缀后转给服务器) */
export const API_BASE: string = (import.meta.env.VITE_API || "/api").replace(/\/+$/, "");
/** 每个文本接口都带回上游的 usage(原样),客户端按模型估算费用 */
export type UsageList = { model: string; usage: Usage }[];
export interface ServerConfig {
  user: string;
  models: { asr: string[]; mt: string[]; ct: string[] };
  defaults: { asr: string; mt: string; ct: string; mtEffort: string };
  /** 部署方式(见 docs/server-api.md「Deployment modes」);旧服务器没有这些字段,按自托管处理 */
  asrMode?: "relay" | "token"; serverTemplates?: boolean; login?: boolean; creatorResume?: boolean;
  /** relay 的 /asr 收二进制 PCM16 帧(旧服务器没有,只认 JSON 的 append) */
  asrBinary?: boolean;
  /** 服务器缓存翻译模板,/translate 可以只带 tplHash(旧服务器没有,一直发全文) */
  tplHash?: boolean;
  /** 模板写入/删除可以携带提交时的账户，服务器核对当前已认证身份。 */
  templateUserGuard?: boolean;
}
/** 服务器的能力:取到 /config 后更新并存本机,刷新后在 /config 回来之前也按上次的来 */
export interface Caps { asrMode: "relay" | "token"; serverTemplates: boolean; login: boolean; creatorResume: boolean; asrBinary: boolean; tplHash: boolean; templateUserGuard: boolean }
export const caps: Caps = { asrMode: "relay", serverTemplates: true, login: false, creatorResume: true, asrBinary: false, tplHash: false, templateUserGuard: false, ...(store.json("srvCaps", {}) as Partial<Caps>) };
function setCaps(c: ServerConfig): void {
  Object.assign(caps, { asrMode: c.asrMode === "token" ? "token" : "relay", serverTemplates: c.serverTemplates !== false, login: !!c.login, creatorResume: c.creatorResume !== false, asrBinary: !!c.asrBinary, tplHash: !!c.tplHash, templateUserGuard: !!c.templateUserGuard });
  store.set("srvCaps", JSON.stringify(caps));
}
/** 服务器返回的错误:status 是 HTTP 状态(401 = 没登录);login = 这个部署可以用密码登录(该弹登录框) */
export class ApiError extends Error {
  status: number; login: boolean; setup: boolean;
  /** login:要用访问密码登录;setup:服务器没配置任何登录方式(没设 ACCESS_PASSWORD,前面也没有登录代理) */
  constructor(status: number, msg: string, login = false, setup = false) { super(`${status}: ${msg}`); this.status = status; this.login = login; this.setup = setup; }
}
type Fetch = typeof fetch;

async function fail(res: Response): Promise<ApiError> {
  const txt = await res.text().catch(() => "");
  let msg = txt, login = false, setup = false;
  try { const j = JSON.parse(txt); if (j && typeof j.error === "string") msg = j.error; login = res.status === 401 && !!(j && j.login); setup = res.status === 401 && !!(j && j.setup); } catch {}
  return new ApiError(res.status, msg.slice(0, 300), login, setup);
}
/** 任何请求得到「401 + login」时调用(main.ts 弹登录框) */
let onLogin: (() => void) | null = null;
export function setLoginHandler(fn: () => void): void { onLogin = fn; }
async function call(path: string, init: RequestInit = {}, f: Fetch = fetch): Promise<Response> {
  const res = await f(API_BASE + path, { ...init, headers: { "Content-Type": "application/json", ...(init.headers as Record<string, string> | undefined) } });
  if (!res.ok) {
    const e = await fail(res);
    if (e.login && onLogin) onLogin();
    throw e;
  }
  return res;
}
async function json<T>(path: string, init?: RequestInit, f?: Fetch): Promise<T> { return (await call(path, init, f)).json(); }
const post = (body: unknown, signal?: AbortSignal): RequestInit => ({ method: "POST", body: JSON.stringify(body), signal });

export async function getConfig(): Promise<ServerConfig> { const c = await json<ServerConfig>("/config"); setCaps(c); return c; }

// ---------- 登录(只有用密码登录的部署才有,见 caps.login) ----------
/** name:显示名;服务器上的模板按它分开存 */
export async function login(password: string, name?: string): Promise<{ user: string }> { return json("/login", post({ password, ...(name ? { name } : {}) })); }
export async function logout(): Promise<void> { await call("/logout", { method: "POST" }); }

// ---------- 模板(存在服务器上的,按用户) ----------
export async function listTemplates(): Promise<Template[]> { return (await json<{ templates: Template[] }>("/templates")).templates || []; }
function expectedUserHeader(user?: string): Record<string, string> {
  return user === undefined ? {} : { "X-Tsuji-Expected-User": encodeURIComponent(JSON.stringify(user)) };
}
export async function putTemplate(tp: Template, user?: string): Promise<Template> { return (await json<{ template: Template }>("/templates/" + encodeURIComponent(tp.id) + (user === undefined ? "" : "/checked"), { method: "PUT", headers: expectedUserHeader(user), body: JSON.stringify(tp) })).template; }
/** 恢复示例模板(补上缺的),返回补完后的列表 */
export async function restoreExamples(): Promise<Template[]> { return (await json<{ templates: Template[] }>("/templates/examples", { method: "POST" })).templates || []; }
export async function deleteTemplate(id: string, user?: string): Promise<void> { await call("/templates/" + encodeURIComponent(id) + (user === undefined ? "" : "/checked"), { method: "DELETE", headers: expectedUserHeader(user) }); }

// ---------- 翻译 ----------
export type TplText = Pick<Template, "name" | "source" | "target" | "description" | "style" | "asrPrompt" | "glossary">;
export interface TranslateReq {
  /** tplHash:见 docs/server-api.md;服务器已确认过这个哈希时不带 tpl,没缓存会回 409 needTpl */
  model: string; effort?: string; tpl?: TplText; tplHash?: string; memo: string[];
  context: { src: string; tgt: string }[]; segments: { id: number; asr: string }[];
}
export interface TranslateRes { items: { id: number; src: string; tgt: string }[]; memory: Partial<MemoOps>; usage: UsageList }
export const translate = (body: TranslateReq, signal?: AbortSignal): Promise<TranslateRes> => json("/translate", post(body, signal));

// ---------- 摘要(SSE) ----------
export type RecapEvent =
  | { type: "step"; kind: "part"; i: number; n: number }
  | { type: "step"; kind: "merge"; n: number }
  | { type: "done"; text: string; usage: UsageList }
  | { type: "error"; error: string };
/** 逐个读出服务器推来的 data: 行(一行一个 JSON) */
export async function* readSse<T>(res: Response): AsyncGenerator<T> {
  const reader = res.body!.getReader(), dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    buf += done ? dec.decode() + "\n\n" : dec.decode(value, { stream: true }); // 结束时补个分隔,最后一条没有空行也能读出
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
      const data = chunk.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
      if (!data || data === "[DONE]") continue;
      try { yield JSON.parse(data) as T; } catch {}
    }
    if (done) return;
  }
}
export async function* recap(body: { model: string; tpl: TplText; rows: string[]; budget?: number }): AsyncGenerator<RecapEvent> {
  yield* readSse<RecapEvent>(await call("/recap", post(body)));
}

// ---------- 说话人 ----------
/** 文件会话的 GPT 判定。lines 是 Map,经 JSON 传过来可能是 [id, v] 数组或以 id 为键的对象,都还原成 Map */
export async function judgeSpeakers(model: string, input: JudgeInput): Promise<{ output: JudgeOutput; usage: UsageList }> {
  const r = await json<{ output: any; usage: UsageList }>("/speakers/judge", post({ model, input })); // any:JSON 里的 Map 形状不定
  const l = r.output.lines;
  const lines: JudgeOutput["lines"] = l instanceof Map ? l : new Map(Array.isArray(l) ? l : Object.entries(l || {}).map(([k, v]) => [Number(k), v as any]));
  return { output: { groups: r.output.groups || [], lines }, usage: r.usage || [] };
}
export interface LiveJudgeReq {
  model: string; effort: string;
  tpl: { description: string; spkNotes: string; source?: string };
  people: GlossEntry[]; groups: JudgeApiGroup[]; lines: JudgeApiLine[]; ctx: JudgeApiLine[];
}
/** 实时说话人判定;f 可换成假的(单元测试) */
export const liveJudge = (body: LiveJudgeReq, signal?: AbortSignal, f?: Fetch): Promise<{ result: unknown; usage: UsageList }> => json("/speakers/live", post(body, signal), f);

// ---------- 创建模板(Responses 流原样转回,给 readResponseStream) ----------
export type AttachPart = { type: "input_text"; text: string } | { type: "input_image"; image_url: string } | { type: "input_file"; filename: string; file_data: string };
export interface CreatorReq {
  model: string; uiLang: "zh" | "en"; text: string; files: string[]; parts: AttachPart[];
  past: { role: "user" | "ai"; text: string; files?: string[] }[];
  draft: unknown;
}
/** jobId:服务器按它保存任务,断线后用 resume 接着读同一个任务;服务器不支持续读(caps.creatorResume = false)时不带任务号 */
export function creator(body: CreatorReq | { resume: true }, jobId: string, signal?: AbortSignal): Promise<Response> {
  return call("/creator", { method: "POST", headers: caps.creatorResume ? { "X-Relay-Job": jobId } : {}, body: JSON.stringify(body), signal });
}

// ---------- 识别(WebSocket) ----------
// relay:连服务器的 /asr,服务器转发到 Realtime。token:向服务器要一个短时的 client secret,浏览器直连 OpenAI(音频不经服务器,API 密钥不出服务器)
export interface AsrToken { value: string; expires_at: number; url: string }
/** session = 本来要在 session.update 里发的转写配置;服务器按白名单定模型 */
export const asrToken = (model: string, session: unknown): Promise<AsrToken> => json("/asr/token", post({ model, session }));
/** 每条连接用的会话配置,用来判断改设置时要不要重连(token 模式) */
const asrSess = new WeakMap<WebSocket, string>();
/** 按二进制帧送音频的连接:打开时就定下,中途 /config 变了也不换格式 */
const asrBin = new WeakSet<WebSocket>();
/** 打开识别连接。token 模式每次(重)连都要新令牌,配置在令牌里,不再发 session.update(也不发自己的模型) */
export async function openAsr(model: string, session: unknown): Promise<WebSocket> {
  if (caps.asrMode !== "token") {
    const ws = new WebSocket(asrUrl(model)); // 连上后由 updateAsr 发 session.update
    if (caps.asrBinary) asrBin.add(ws);
    return ws;
  }
  const tk = await asrToken(model, session);
  const ws = new WebSocket(tk.url, ["realtime", "openai-insecure-api-key." + tk.value]);
  asrSess.set(ws, JSON.stringify(session));
  return ws;
}
/** 连上时和收音中改了识别设置时调用。relay:发 session.update;token:配置和令牌里的不同就断开,onclose 会拿新令牌重连 */
export function updateAsr(ws: WebSocket, session: unknown): void {
  if (caps.asrMode !== "token") ws.send(JSON.stringify({ type: "session.update", session }));
  else if (asrSess.get(ws) !== JSON.stringify(session)) ws.close();
}
/** 送一块 24 kHz PCM16:relay 且服务器支持时直接发二进制(不逐帧 base64 + JSON),否则发 append 事件。返回这一块占的发送缓冲字节数 */
export function sendAudio(ws: WebSocket, pcm: Int16Array): number {
  if (asrBin.has(ws)) { ws.send(pcm as Int16Array<ArrayBuffer>); return pcm.byteLength; } // Resampler.chunk 的块各有自己的 ArrayBuffer
  const m = JSON.stringify({ type: "input_audio_buffer.append", audio: toBase64(pcm) });
  ws.send(m); return m.length;
}
export function asrUrl(model: string): string {
  const u = new URL(API_BASE + "/asr", location.href);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.searchParams.set("model", model);
  return u.href;
}
