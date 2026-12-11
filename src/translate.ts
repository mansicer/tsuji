// 翻译流水线(服务器 /translate,提示词在服务器上拼)和按会话存的翻译记忆。
// 队列 queue / 上下文 history、生成代数(sessKey / curGen)、renderLine、延迟和费用显示都还在 main.ts(别的功能也用),
// 启动时由 initTranslate 注入
import { applyMemo, type MemoOps } from "./memo";
import { patchTranslations } from "./linestore";
import { store } from "./storage";
import { t } from "./i18n";
import * as api from "./api";
import type { Usage } from "./cost";
import { state, cfg, lines, type Line, type Session } from "./state";
import { $, el, flash } from "./dom";
import { tplCanon } from "./shared/translate";

export interface TranslateDeps {
  /** 待翻译的行(识别、文件处理往里放) */
  queue: Line[];
  /** 已翻译的行,取最近几条作上下文 */
  history: Line[];
  sessKey(ss?: Session | null): string;
  curGen(key: string): number;
  renderLine(line: Line, merge?: boolean): void;
  addMtCost(model: string, u: Usage | null | undefined, extra?: number): void;
  lat: { mt: number; mtAvg: number };
  mtHist: number[];
  diag: { err: number };
  showLat(): void;
}
let queue: Line[], history: Line[];
let sessKey: TranslateDeps["sessKey"], curGen: TranslateDeps["curGen"], renderLine: TranslateDeps["renderLine"];
let addMtCost: TranslateDeps["addMtCost"], lat: TranslateDeps["lat"], mtHist: number[], diag: TranslateDeps["diag"], showLat: TranslateDeps["showLat"];
export function initTranslate(deps: TranslateDeps): void {
  ({ queue, history, sessKey, curGen, renderLine, addMtCost, lat, mtHist, diag, showLat } = deps);
}

// 翻译记忆(见 memo.ts):按会话存,随字幕一起清空
export function loadMemo(): void { state.memo = state.curSess ? store.json("smemo." + state.curSess.id, []) : []; renderMemo(); }
export function getMemo(ss: Session): string[] { return ss === state.curSess ? state.memo : store.json("smemo." + ss.id, []); }
export function setMemo(next: string[], ss = state.curSess): void {
  if (ss) store.set("smemo." + ss.id, next.length ? JSON.stringify(next) : null);
  if (ss === state.curSess) { state.memo = next; renderMemo(); }
}
export function renderMemo(): void {
  $("#memoSum").textContent = t("rec.memo", { n: state.memo.length });
  $("#memoList").replaceChildren(...(state.memo.length ? state.memo.map((m) => el("li", { textContent: m })) : [el("li", { className: "empty", textContent: t("rec.memoEmpty") })]));
}

// ---------- 翻译(OpenAI Chat Completions) ----------
export async function pumpTranslate(): Promise<void> {
  if (state.translating || !queue.length) return;
  state.translating = true;
  const batch = queue.splice(0, 6);
  const tplId = cfg.tpl.id, ss = state.curSess, key = sessKey(ss), gen = curGen(key);
  try {
    const mtStart = performance.now(), model = cfg.mtModel, tpl = tplText(), ms = mtTimeout(cfg.mtEffort);
    const body = {
      model, ...(cfg.mtEffort ? { effort: cfg.mtEffort } : {}), memo: state.memo,
      context: history.slice(-8).map((l) => ({ src: l.src, tgt: l.tgt })), segments: batch.map((l) => ({ id: l.id, asr: l.raw })),
    };
    const attempt = () => { const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), ms); return sendBatch(body, tpl, ctl.signal).finally(() => clearTimeout(timer)); };
    // 失败重试一次(同一批、同一份请求);会话被清空或当前会话换了模板时结果用不上,不重试。超时中止的那次没有 usage,不计费
    const data = await attempt().catch((e) => {
      if (!retriable(e) || curGen(key) !== gen || (ss === state.curSess && cfg.tpl.id !== tplId)) throw e;
      console.warn(e); return attempt();
    });
    for (const u of data.usage || []) addMtCost(u.model || model, u.usage);
    lat.mt = performance.now() - mtStart; mtHist.push(lat.mt); if (mtHist.length > 10) mtHist.shift();
    lat.mtAvg = mtHist.reduce((a, b) => a + b, 0) / mtHist.length; showLat();
    const out: { items?: { id: number; src: string; tgt: string }[]; memory?: Partial<MemoOps> } = data, items = out.items || [];
    if (curGen(key) !== gen) return; // 翻译途中这个会话被清空、重新处理或删除了
    if (ss !== state.curSess || !lines.includes(batch[0])) { // 翻译途中切走了会话:结果写回原会话,别混进当前会话的上下文
      if (ss) setMemo(applyMemo(getMemo(ss), out.memory), ss);
      if (ss !== state.curSess) { // 那个会话没读进来的话先读,再改了写回(读失败、读的途中会话被删或清空就不写)
        if (await state.lineStore.ensureLoaded(key).then(() => curGen(key) === gen, () => false)) state.lineStore.set(key, patchTranslations(state.lineStore.get(key), items));
        return;
      }
      const byId = new Map(items.map((it) => [it.id, it])); // 又切回来了:页面上的行是从存储重建的,按 id 对上
      for (const l of lines) { const it = byId.get(l.id); if (it) { l.src = it.src.trim(); l.tgt = it.tgt.trim(); renderLine(l); if (l.src) history.push(l); } }
      return;
    }
    if (cfg.tpl.id !== tplId) return; // 翻译途中换了模板,这批行已经不在页面上
    setMemo(applyMemo(state.memo, out.memory), ss);
    const byId = new Map(items.map((it) => [it.id, it]));
    for (const l of batch) {
      const it = byId.get(l.id);
      if (it) { l.src = it.src.trim(); l.tgt = it.tgt.trim(); }
      renderLine(l);
      if (l.src) history.push(l);
    }
  } catch (e: any) { // 可能是 AbortError、网络错误或上面抛的 Error,只读 name / message
    console.error(e);
    flash(t("flash.mt") + (e.name === "AbortError" ? t("flash.timeout") : e.message)); diag.err++;
    if (ss === state.curSess && curGen(key) === gen && cfg.tpl.id === tplId) for (const l of batch) { l.tgt = ""; l.failed = true; renderLine(l); }
  } finally {
    state.translating = false;
    pumpTranslate();
  }
}
/** 单次请求超时:服务器上游超时 30 秒;high 推理本来就慢,按原来的 35 秒,其余 15 秒没回来多半是卡住了,重试比干等快 */
export const mtTimeout = (effort: string): number => (effort === "high" ? 35000 : 15000);
/** 超时、网络错误、5xx、429 值得重试;其余 4xx(模型不允许、没登录)重试也一样 */
export const retriable = (e: unknown): boolean => !(e instanceof api.ApiError) || e.status >= 500 || e.status === 408 || e.status === 429;

/** 服务器确认收过全文的模板哈希:之后同一哈希只发哈希(页面刷新后清空,第一批总带全文) */
const tplAcked = new Set<string>();
let lastCanon = "", lastHash = "";
/** 模板哈希 = SHA-256(tplCanon) 的 hex;没有 crypto.subtle(非 https 的局域网地址)时为 "",照旧每批发全文 */
export async function tplHashOf(tpl: api.TplText): Promise<string> {
  const c = tplCanon(tpl);
  if (c === lastCanon) return lastHash;
  if (!globalThis.crypto?.subtle) return "";
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(c)));
  lastCanon = c; lastHash = Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
  return lastHash;
}
/** 发一批:服务器支持(caps.tplHash)且确认过这个哈希时不带 tpl;服务器回 409(没缓存:重启、换实例、被淘汰)就带全文重发同一批 */
export async function sendBatch(body: Omit<api.TranslateReq, "tpl" | "tplHash">, tpl: api.TplText, signal?: AbortSignal, send = api.translate): Promise<api.TranslateRes> {
  const h = api.caps.tplHash ? await tplHashOf(tpl) : "";
  const go = (full: boolean) => send({ ...body, ...(h ? { tplHash: h } : {}), ...(full ? { tpl } : {}) }, signal);
  if (h && tplAcked.has(h)) {
    try { return await go(false); }
    catch (e) { if (!(e instanceof api.ApiError && e.status === 409)) throw e; tplAcked.delete(h); }
  }
  const r = await go(true);
  if (h) tplAcked.add(h);
  return r;
}
/** 发给服务器的模板文字部分(语言按当前会话) */
export function tplText(): api.TplText {
  const tp = cfg.tpl;
  return { name: tp.name, source: tp.source, target: tp.target, description: tp.description || "", style: tp.style || "", asrPrompt: tp.asrPrompt || "", glossary: tp.glossary || "" };
}
