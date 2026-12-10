// 和 Tsuji 服务器通信(接口见 docs/server-api.md)。浏览器不直接连 OpenAI:上游地址、密钥、模型列表和提示词都在服务器上
import type { Template } from "./state";
import type { Usage } from "./cost";
import type { MemoOps } from "./memo";
import type { GlossEntry } from "./glossary";
import type { JudgeInput, JudgeOutput } from "./spk/judge";
import type { JudgeApiGroup, JudgeApiLine } from "./spk/live-judge";

/** 接口前缀:构建时由 VITE_API 决定,默认同站的 /api(反向代理去掉前缀后转给服务器) */
export const API_BASE: string = (import.meta.env.VITE_API || "/api").replace(/\/+$/, "");
/** 每个文本接口都带回上游的 usage(原样),客户端按模型估算费用 */
export type UsageList = { model: string; usage: Usage }[];
export interface ServerConfig {
  user: string;
  models: { asr: string[]; mt: string[]; ct: string[] };
  defaults: { asr: string; mt: string; ct: string; mtEffort: string };
}
/** 服务器返回的错误:status 是 HTTP 状态(401 = 没登录) */
export class ApiError extends Error {
  status: number;
  constructor(status: number, msg: string) { super(`${status}: ${msg}`); this.status = status; }
}
type Fetch = typeof fetch;

async function fail(res: Response): Promise<ApiError> {
  const txt = await res.text().catch(() => "");
  let msg = txt;
  try { const j = JSON.parse(txt); if (j && typeof j.error === "string") msg = j.error; } catch {}
  return new ApiError(res.status, msg.slice(0, 300));
}
async function call(path: string, init: RequestInit = {}, f: Fetch = fetch): Promise<Response> {
  const res = await f(API_BASE + path, { ...init, headers: { "Content-Type": "application/json", ...(init.headers as Record<string, string> | undefined) } });
  if (!res.ok) throw await fail(res);
  return res;
}
async function json<T>(path: string, init?: RequestInit, f?: Fetch): Promise<T> { return (await call(path, init, f)).json(); }
const post = (body: unknown, signal?: AbortSignal): RequestInit => ({ method: "POST", body: JSON.stringify(body), signal });

export const getConfig = (): Promise<ServerConfig> => json("/config");

// ---------- 模板(存在服务器上的,按用户) ----------
export async function listTemplates(): Promise<Template[]> { return (await json<{ templates: Template[] }>("/templates")).templates || []; }
export async function putTemplate(tp: Template): Promise<Template> { return (await json<{ template: Template }>("/templates/" + encodeURIComponent(tp.id), { method: "PUT", body: JSON.stringify(tp) })).template; }
export async function deleteTemplate(id: string): Promise<void> { await call("/templates/" + encodeURIComponent(id), { method: "DELETE" }); }

// ---------- 翻译 ----------
export type TplText = Pick<Template, "name" | "source" | "target" | "description" | "style" | "asrPrompt" | "glossary">;
export interface TranslateReq {
  model: string; effort?: string; tpl: TplText; memo: string[];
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
/** jobId:服务器按它保存任务,断线后用 resume 接着读同一个任务 */
export function creator(body: CreatorReq | { resume: true }, jobId: string): Promise<Response> {
  return call("/creator", { method: "POST", headers: { "X-Relay-Job": jobId }, body: JSON.stringify(body) });
}

// ---------- 识别(WebSocket,服务器转发到 Realtime) ----------
export function asrUrl(model: string): string {
  const u = new URL(API_BASE + "/asr", location.href);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.searchParams.set("model", model);
  return u.href;
}
