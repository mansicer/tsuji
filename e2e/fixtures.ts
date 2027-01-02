// 端到端测试的公共部分:预置两个会话、假的识别 WebSocket、假的 Tsuji 服务器接口(/api/*),以及常用操作
import type { Page } from "@playwright/test";

export { test, expect } from "@playwright/test";

declare global {
  interface Window {
    __t: any; __ws: any; __wss: any[]; __reqs: string[]; __done: number; __delay: number; __srv: { templates: Record<string, any> };
    __cfg?: Record<string, unknown>; __api: string[]; __tokens: any[]; __tplSent: boolean[]; __tplCache: Record<string, unknown>;
  }
}

/** 会话 A(当前,有一句旧版存在 localStorage 的字幕)和会话 B。只在第一次加载时写入,刷新后保留页面自己存的数据 */
function seed() {
  if (sessionStorage.getItem("seeded")) return;
  sessionStorage.setItem("seeded", "1");
  const now = Date.now();
  const sess = (id: string, name: string, dt: number) => ({ id, name, tplId: "general", source: "ja", target: "zh-Hans", settings: { asrModel: "gpt-transcribe" }, createdAt: now - dt, updatedAt: now - dt, count: 0 });
  localStorage.setItem("jls.sessMigrated", "1");
  localStorage.setItem("jls.sessions", JSON.stringify([sess("sA", "A", 0), sess("sB", "B", 1000)]));
  localStorage.setItem("jls.curSession", "sA");
  localStorage.setItem("jls.view", "live");
  localStorage.setItem("jls.slines.sA", JSON.stringify([{ id: 1, raw: "旧", src: "旧", tgt: "旧译", t: now - 60000, done: true }]));
}

/** 服务器上的模板(按页面会话存在 sessionStorage,刷新后还在,和真服务器一样) */
export const srvTemplates = (page: Page) => page.evaluate(() => Object.values(JSON.parse(sessionStorage.getItem("srv.templates") || "{}")) as any[]);

/**
 * 换一种部署的 /config(在 openApp 之前调用),例如 { asrMode: "token" }、{ serverTemplates: false }。
 * password:这个部署要密码登录(/config 先回 401 + login,POST /login 密码对了才放行,登录状态存 sessionStorage)
 */
export const useConfig = (page: Page, extra: Record<string, unknown>) => page.addInitScript((x) => { window.__cfg = x; }, extra);

/**
 * 假 WebSocket(测试里用 emit 推识别结果;记下 url 和子协议)和假的服务器接口:
 * /api/config(按 useConfig 改);/api/login、/api/logout;/api/asr/token(token 模式,请求记在 __tokens);/api/templates 增删查(存 sessionStorage);/api/translate 延迟 __delay 毫秒,译文为 "T:" + 原文,并记一条翻译记忆;
 * 和真服务器一样缓存 tplHash(/config 带 tplHash: true,只带哈希又没缓存时回 409),__tplSent 记每个翻译请求带没带模板全文。
 * __api 记每个接口请求(「方法 路径」);__reqs 里记每个翻译请求:按服务器的拼法写出上下文(「原文 → 译文」)和新句
 */
function fakes() {
  window.__wss = []; window.__reqs = []; window.__done = 0; window.__delay = 1500; window.__api = []; window.__tokens = []; window.__tplSent = []; window.__tplCache = {};
  class FakeWS {
    readyState = 0; bufferedAmount = 0; sent: string[] = []; onopen: any; onmessage: any; onclose: any; url: string; protocols: string[];
    constructor(url: string, protocols?: string | string[]) { this.url = url; this.protocols = protocols == null ? [] : ([] as string[]).concat(protocols); window.__ws = this; window.__wss.push(this); setTimeout(() => { this.readyState = 1; this.onopen && this.onopen(); }, 50); }
    send(m: string) { this.sent.push(m); }
    close() { this.readyState = 3; }
    emit(m: unknown) { this.onmessage && this.onmessage({ data: JSON.stringify(m) }); }
  }
  (window as any).WebSocket = FakeWS;
  const store = () => JSON.parse(sessionStorage.getItem("srv.templates") || "{}");
  const ok = (x: unknown) => new Response(JSON.stringify(x), { status: 200, headers: { "Content-Type": "application/json" } });
  const real = window.fetch;
  window.fetch = async (url, opt) => {
    const u = new URL(String(url), location.href), path = u.pathname.replace(/^.*?\/api(?=\/)/, ""), method = (opt && opt.method) || "GET";
    if (!/\/api\//.test(u.pathname)) return real(url, opt);
    window.__api.push(method + " " + path);
    const { password, ...extra } = (window.__cfg || {}) as { password?: string };
    const err = (status: number, x: object) => new Response(JSON.stringify(x), { status, headers: { "Content-Type": "application/json" } });
    if (path === "/login") {
      const b = JSON.parse(String(opt!.body));
      if (b.password !== password) return err(401, { error: "wrong password", login: true });
      sessionStorage.setItem("srv.user", b.name || "default");
      return ok({ user: b.name || "default" });
    }
    if (path === "/logout") { sessionStorage.removeItem("srv.user"); return ok({ ok: true }); }
    if (password && !sessionStorage.getItem("srv.user")) return err(401, { error: "login required", login: true });
    if (path === "/config") return ok({ user: sessionStorage.getItem("srv.user") || "test", models: { asr: ["gpt-transcribe", "gpt-live-transcribe"], mt: ["gpt-6.1-sol", "gpt-6-luna"], ct: ["gpt-6.1-sol", "gpt-6-luna"] }, defaults: { asr: "gpt-live-transcribe", mt: "gpt-6-luna", ct: "gpt-6.1-sol", mtEffort: "medium" }, tplHash: true, templateUserGuard: true, ...(password ? { login: true } : {}), ...extra });
    if (path === "/asr/token") {
      window.__tokens.push(JSON.parse(String(opt!.body)));
      return ok({ value: "ek_test" + window.__tokens.length, expires_at: Math.floor(Date.now() / 1000) + 600, url: "wss://api.openai.com/v1/realtime?intent=transcription" });
    }
    if (path === "/templates") return ok({ templates: Object.values(store()) });
    if (path === "/templates/examples") { // 恢复示例模板:假服务器只放一份,够测按钮
      const all = store(); all["ex-demo"] ||= { id: "ex-demo", name: "Example", source: "ja", target: "zh-Hans", description: "", style: "", asrPrompt: "", glossary: "", scope: "server" };
      sessionStorage.setItem("srv.templates", JSON.stringify(all));
      return ok({ templates: Object.values(all) });
    }
    const m = path.match(/^\/templates\/([^/]+)(\/checked)?$/);
    if (m) {
      const id = decodeURIComponent(m[1]), all = store();
      const expected = new Headers(opt?.headers).get("X-Tsuji-Expected-User");
      if (m[2] && expected !== encodeURIComponent(JSON.stringify(sessionStorage.getItem("srv.user") || "test"))) return err(409, { error: "template account changed" });
      if (method === "PUT") all[id] = { ...JSON.parse(String(opt!.body)), scope: "server" }; else if (method === "DELETE") delete all[id];
      sessionStorage.setItem("srv.templates", JSON.stringify(all));
      return ok(method === "PUT" ? { template: all[id] } : { ok: true });
    }
    if (path === "/translate") {
      const b = JSON.parse(String(opt!.body)), segs = b.segments;
      window.__tplSent.push(!!b.tpl);
      if (b.tplHash && b.tpl) window.__tplCache[b.tplHash] = b.tpl;
      else if (b.tplHash && !window.__tplCache[b.tplHash]) return err(409, { error: "template needed", needTpl: true });
      window.__reqs.push("Recent context:\n" + (b.context.map((c: any) => `${c.src} → ${c.tgt}`).join("\n") || "(none)") + "\n\nNew ASR segments:\n" + JSON.stringify(segs));
      await new Promise((r) => setTimeout(r, window.__delay));
      window.__done++;
      return ok({ items: segs.map((s: any) => ({ id: s.id, src: s.asr, tgt: "T:" + s.asr })), memory: { add: ["note from " + segs[0].asr], drop: [] }, usage: [{ model: b.model, usage: { prompt_tokens: 1, completion_tokens: 1 } }] });
    }
    return real(url, opt); // 其他接口由各测试自己的假接口处理
  };
}

/** 打开页面并等应用启动。before 在预置数据之前注入(用来禁用存储等) */
export async function openApp(page: Page, before?: () => void) {
  if (before) await page.addInitScript(before);
  await page.addInitScript(seed);
  await page.addInitScript(fakes);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("./");
  await page.waitForFunction(() => window.__t, null, { timeout: 10_000 });
  return errors;
}

export async function reload(page: Page) {
  // 字幕防抖 1 秒才写;关页面时的 flush 赶不上卸载(IndexedDB 写到一半会被中止),先写完再刷新,和真人隔一会儿再刷新一样
  await page.evaluate(() => window.__t.flush());
  await page.reload();
  await page.waitForFunction(() => window.__t);
}

/** 开始收音并等假 WebSocket 连上 */
export async function start(page: Page) {
  await page.click("#go");
  await page.waitForFunction(() => window.__ws && window.__ws.readyState === 1);
}

/** 识别出一句(Realtime 的 completed 事件) */
export const say = (page: Page, text: string) =>
  page.evaluate((x) => window.__ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: x, transcript: x }), text);

/** 等第 n 个翻译请求返回,再多等一会儿让页面更新完(字幕的保存防抖 1 秒,要看存储就 reload、停止或 __t.flush) */
export async function translated(page: Page, n: number) {
  await page.waitForFunction((k) => window.__done >= k, n);
  await page.waitForTimeout(800);
}

/** 等翻译请求已经发出(结果还没回来) */
export const requested = (page: Page, n: number) => page.waitForFunction((k) => window.__reqs.length >= k, n);

export async function openSession(page: Page, name: string) {
  await page.click("#toHome");
  await page.click(`#sessList .card:has(h3:text-is('${name}')) .btn.primary`);
  // 没读过的会话要先从 IndexedDB 读字幕,切换晚一点点:等进到这个会话的页面
  await page.waitForFunction((n) => document.body.dataset.view === "live" && document.querySelector("#title")!.textContent === n, name);
}

/** 删除会话(按钮点两次确认) */
export async function deleteSession(page: Page, name: string) {
  await page.click("#toHome");
  const b = `#sessList .card:has(h3:text-is('${name}')) .i-trash`;
  await page.click(b);
  await page.click(b);
}

export const lines = (page: Page) => page.evaluate(() => window.__t.lines.map((l: any) => [l.raw, l.tgt]));

/** IndexedDB 里 jls/files 的所有键 */
export const idbKeys = (page: Page) =>
  page.evaluate(() => new Promise<string[]>((r) => {
    const q = indexedDB.open("jls", 1);
    q.onsuccess = () => { const g = q.result.transaction("files").objectStore("files").getAllKeys(); g.onsuccess = () => r(g.result as string[]); };
  }));

/** IndexedDB 里某个会话的字幕键:lb:<id>:<块号>(每块 100 行),以及旧格式的 lines:<id> */
export const lineKeys = async (page: Page, id: string) => (await idbKeys(page)).filter((k) => k.startsWith(`lb:${id}:`) || k === "lines:" + id);

/** IndexedDB 里存的某个会话的字幕,按块拼成整场(没有块才看旧格式) */
export const storedLines = (page: Page, id: string) =>
  page.evaluate((id) => new Promise<any[]>((r) => {
    const q = indexedDB.open("jls", 1);
    q.onsuccess = () => {
      const st = q.result.transaction("files").objectStore("files"), g = st.getAll(IDBKeyRange.bound(`lb:${id}:`, `lb:${id}:\uffff`)), o = st.get("lines:" + id);
      o.onsuccess = () => r(g.result.length ? g.result.flat() : o.result || []);
    };
  }), id);

export const lastRequest = (page: Page) => page.evaluate(() => window.__reqs[window.__reqs.length - 1]);
