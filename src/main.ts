import "./style.css";
import { ASR_MODEL, MT_MODEL, CT_MODEL, VAD, BUILD } from "./config";
import { EXAMPLES } from "./shared/examples";
import * as api from "./api";
import { errText } from "./errors";
import { parseGlossary } from "./glossary";
import { fmtClock, subtitleFile } from "./subtitle";
import { LineStore, mergeLegacy } from "./linestore";
import { store, storageFailed, setStorageWarn, idb, lsKV } from "./storage";
import { toBase64, CHUNK, Agc, sigStep, type Block, type GainCfg } from "./audio";
import workletUrl from "./audio-worklet.ts?worker&url";
import { getUiLang, setUiLang, t, LANGS, TARGETS, srcName, tgtName, CJK } from "./i18n";
import { extractPcm, splitTimed, concatAudio } from "./media";
import { asrPrompt, keywords } from "./prompts";
import { asrCost, mtCost } from "./cost";
import { state, cfg, lines, type Line, type Session, type Template, type View, type Gap } from "./state";
import type { KV } from "./linestore";
import type { Usage } from "./cost";
import type { ExtractCallbacks } from "./media";
import { $, el, flash, flashBtn, download } from "./dom";
import { initSessions, saveSessions, saveSessionsSoon, flushSessions, sget, sset, sessTemplate, newSession, useSession, switchSession, refreshTemplate, migrateToSessions, fileName, renderSessions } from "./sessions";
import { initTranslate, pumpTranslate, loadMemo, setMemo, tplText } from "./translate";
import { creator, openCreator, renderCreator, initCreator } from "./creator";
import { liveAudio, lineAudio, PAUSE } from "./live-audio";
import { initRecord, recBegin, recEnd, recUi } from "./live-record";
import { initSpeaker, spkOn, spkPrefix, paintSpk, spkPanel, spkAuto, spkAfterFile, spkRunning, spkNow, spkBtnUi } from "./speaker-ui";
import * as spkEngine from "./spk/engine";
import { startLiveJudge, stopLiveJudge } from "./spk/live-judge";
import { initLiveSpk, liveSpk, liveSpkStart, liveSpkStop, liveSpkSession, liveSpkFlush, liveSpkToggle, liveSpkClear, liveSpkPrefix, paintLive, liveSpkDebug, liveSpkStats } from "./spk/live";

// ---------- 小工具 ----------
// 存储写满 / 被禁用时的提示文案(节流在 storage.ts)
setStorageWarn((kind) => flash(t(kind === "full" ? "flash.storage" : "flash.storageOff")));

// 模型说明:服务器给的模型不在文案里时不显示说明
function modelDesc(k: string): string { const s = t(k); return s === k ? "" : s; }
function showModelHints() { $("#asrModelHint").textContent = modelDesc("asrDesc." + $("#asrModel").value); $("#mtModelHint").textContent = modelDesc("mtDesc." + $("#mtModel").value); $("#ctModelHint").textContent = [modelDesc("ctDesc." + $("#ctModel").value), t("set.ctModelHint")].filter(Boolean).join(getUiLang() === "zh" ? "" : " "); }
// 默认模型:启动时换成服务器 /config 给的;取不到就用 config.ts 里的
const DEF = { asr: ASR_MODEL, mt: MT_MODEL, ct: CT_MODEL, mtEffort: "medium" };
function fillModels(c: api.ServerConfig): void {
  for (const [sel, list] of [["#asrModel", c.models.asr], ["#mtModel", c.models.mt], ["#ctModel", c.models.ct]] as const) {
    if (!list || !list.length) continue;
    const s = $(sel), v = s.value;
    s.replaceChildren(...list.map((m) => el("option", { value: m, textContent: m })));
    s.value = v;
  }
  Object.assign(DEF, c.defaults || {});
}
// ---------- 登录(caps.login:部署用访问密码登录;自托管由反代登录,不显示) ----------
let srvUser = "";
function showAccount(): void { $("#logoutBox").hidden = !api.caps.login; $("#whoami").textContent = srvUser ? t("set.whoami", { name: srvUser }) : ""; }
/** 任何请求得到 401 + login 时弹出;已经开着就不动 */
function showLogin(): void {
  if (!$("#login").hidden) return;
  $("#loginErr").hidden = true; $("#loginName").value = store.get("loginName", ""); $("#login").hidden = false; $("#loginPw").focus();
}
/** 取服务器配置(模型列表、部署能力),再同步服务器模板(先要知道这个部署有没有) */
async function loadConfig(): Promise<void> {
  try {
    const c = await api.getConfig();
    srvUser = c.user || ""; fillModels(c); showAccount(); $("#srvWarn").hidden = true;
    if (!api.caps.serverTemplates) addLocalExamples(); // 有服务器模板的部署由服务器在第一次列模板时加
    if (!state.running && !fileJob.active) loadSettings(); else showModelHints();
    if (state.view === "tpl") renderHome();
  } catch (e) {
    console.warn("server config unavailable", e);
    const err = e as api.ApiError;
    if (err.login) return; // 登录框已经弹出,登录后再取
    // 取不到配置时页面上一直留着说明(以前只闪一下提示,看起来像能用):没配置登录方式 / 没有权限 / 连不上服务器
    $("#srvWarnText").textContent = err.setup ? t("srv.setup") : err.status === 401 ? t("status.authBad") : t("srv.down");
    $("#srvWarn").hidden = false;
  }
  void syncTemplates();
}

// 滑动条刻度:每项列出带数字的主刻度,默认值高亮;点刻度直接跳到该值
// 同源嵌入页可提供默认字幕大小。保留会话里手动设置的字号和独立页面的默认值。
const embeddedSize = Number(window.frameElement?.getAttribute("data-subtitle-size"));
const defaultSubtitleSize = Number.isInteger(embeddedSize) && embeddedSize >= 16 && embeddedSize <= 40 ? embeddedSize : 24;
const TICKS: Record<string, number[]> = {
  maxGain: [1, 10, 20, 30, 40, 50], agcTarget: [2, 8, 14, 20, 25], vad: [0.05, 0.2, 0.4, 0.6, 0.9],
  silence: [200, 600, 1000, 1500, 2000], maxTurn: [3, 8, 15, 20, 25, 30], prefix: [0, 300, 500, 750, 1000], tgtSize: [...new Set([16, defaultSubtitleSize, 32, 40])].sort((a, b) => a - b),
};
const TICK_DEF: Record<string, number> = { tgtSize: defaultSubtitleSize }; // 不在收音设置里的滑动条的默认值
function buildTicks() {
  for (const [id, marks] of Object.entries(TICKS)) {
    const r = $("#" + id), min = Number(r.min), max = Number(r.max), def = TICK_DEF[id] ?? AUDIO_DEFAULTS[id];
    const box = el("div", { className: "ticks", ariaHidden: "true" }, ...marks.map((v) => el("span", {
      className: v === def ? "def" : "", textContent: String(v), style: `left:${((v - min) / (max - min)) * 100}%`,
      onclick: (e: Event) => { e.preventDefault(); r.value = v; r.dispatchEvent(new Event("input", { bubbles: true })); },
    })));
    r.after(box);
    // 数值标放进标签第一行(名称右侧)
    const head = r.closest("label").querySelector("span");
    const row = el("span", { className: "rhead" }); head.replaceWith(row); row.append(head, el("output", { className: "rv", id: "rv-" + id }));
  }
}
// 每个滑动条标签右侧显示当前值(带单位),和填充色一起刷新
const RANGE_UNIT: Record<string, string> = { maxGain: "u.x", silence: "u.ms", prefix: "u.ms", maxTurn: "u.s", tgtSize: "u.px" };
function updateRangeFill() {
  document.querySelectorAll<HTMLInputElement>("input[type=range]").forEach((r) => {
    r.style.setProperty("--p", ((+r.value - +r.min) / (+r.max - +r.min)) * 100 + "%");
    const o = document.getElementById("rv-" + r.id), v = String(Number(Number(r.value).toFixed(2)));
    if (o) { o.textContent = RANGE_UNIT[r.id] ? t(RANGE_UNIT[r.id], { v }) : v; o.classList.toggle("changed", TICKS[r.id] && Number(r.value) !== (TICK_DEF[r.id] ?? AUDIO_DEFAULTS[r.id])); }
  });
}

// ---------- 界面语言 ----------
setUiLang(store.get("uiLang", /^zh/i.test(navigator.language || "") ? "zh" : "en"));
function applyI18n() {
  document.documentElement.lang = getUiLang() === "zh" ? "zh-CN" : "en";
  document.title = t("app");
  document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((n) => (n.textContent = t(n.dataset.i18n!)));
  document.querySelectorAll<HTMLInputElement>("[data-i18n-ph]").forEach((n) => (n.placeholder = t(n.dataset.i18nPh!)));
  fillLangSelects();
  document.querySelectorAll<HTMLElement>("section.sess h3").forEach((h) => (h.dataset.chip = t("set.sessChip")));
  $("#buildVer").textContent = t("set.ver", { v: BUILD });
  showAccount();
}

function fillLangSelects() {
  document.querySelectorAll<HTMLSelectElement>("select.srcLangs").forEach((s) => { const v = s.value; s.replaceChildren(...Object.keys(LANGS).map((c) => el("option", { value: c, textContent: srcName(c) }))); if (v) s.value = v; });
  document.querySelectorAll<HTMLSelectElement>("select.tgtLangs").forEach((s) => { const v = s.value; s.replaceChildren(...Object.keys(TARGETS).map((c) => el("option", { value: c, textContent: tgtName(c) }))); if (v) s.value = v; });
}

// ---------- 模板 ----------
// 模板 = { id, name, source, target, description, style, asrPrompt, glossary(文本) }
// 没有内置模板,列表里全是普通模板。空模板(id general)不在列表里:模板页「不使用模板开始」用它,会话的模板被删掉时也退回它;
// 给它存声纹库时才存成一个普通模板(名字「通用模板」),以前改过通用模板的设备也一样,之后能删、能存服务器。
// 示例模板(shared/examples.ts)首次使用时加进用户的模板,之后就是普通模板:有服务器模板的部署由服务器加,没有的加在本机
const BLANK_ID = "general";
function blankTemplate(): Template { return { id: BLANK_ID, name: t("tpl.blank"), source: "ja", target: "zh-Hans", description: "", style: "", asrPrompt: "", glossary: "" }; }
/** 把本机还没有的示例模板加进本机模板。force = 用户点了「恢复示例模板」;否则只在第一次加(删掉的不再自动加回) */
function addLocalExamples(force = false): void {
  if (!force && store.get("examplesSeeded", null)) return;
  const have = new Set(allTemplates().map((x) => x.id)), now = Date.now();
  const add: Template[] = EXAMPLES.filter((e) => !have.has(e.id)).map((e, i) => ({ ...e, updatedAt: now + i }));
  if (add.length) store.set("templates", JSON.stringify(userTemplates().concat(add)));
  store.set("examplesSeeded", "1");
}
// 用户模板分两处:本机(localStorage templates)和服务器(本机缓存在 srvTemplates,启动时刷新)
function userTemplates(): Template[] { return store.json("templates", []); }
function srvTemplates(): Template[] { return api.caps.serverTemplates ? store.json("srvTemplates", []) : []; } // 部署没有服务器模板时全按本机处理
function setSrvTemplates(list: Template[]): boolean { return store.set("srvTemplates", JSON.stringify(list)); }
let srvGen = 0; // 本机改过服务器模板就加一:之前发出的列表请求结果作废,免得旧列表盖掉刚改的
function allTemplates(): Template[] {
  const local: Template[] = userTemplates().map((x) => ({ ...x, scope: "local" as const }));
  return local.concat(srvTemplates().filter((x) => !local.some((l) => l.id === x.id)).map((x) => ({ ...x, scope: "server" as const })));
}
/** 按 id 找模板;空模板没存过时也返回它(会话、声纹库都按 id 找) */
function getTemplate(id: string): Template | undefined { return allTemplates().find((x) => x.id === id) || (id === BLANK_ID ? blankTemplate() : undefined); }
// 同一模板的服务器写入/删除按用户操作顺序执行，避免搬迁中的慢 PUT 覆盖后来的删除。
const srvWrites = new Map<string, Promise<unknown>>();
let srvAccountGen = 0;
function invalidateServerWrites(): void { srvAccountGen++; srvGen++; srvUser = ""; srvWrites.clear(); }
/** 旧服务器没有按账户防止迟到请求的能力，不能排队发送。 */
function canMutateServer(id: string): boolean {
  if (srvUser && (!srvWrites.has(id) || api.caps.templateUserGuard)) return true;
  flash(t("flash.tplWait")); return false;
}
function queueServer<T>(id: string, run: (current: () => boolean, expectedUser?: string) => Promise<T>): Promise<T> {
  const tail = srvWrites.get(id);
  const user = srvUser, accountGen = srvAccountGen, expectedUser = api.caps.templateUserGuard ? user : undefined;
  const sameAccount = () => srvUser === user && srvAccountGen === accountGen;
  const current = () => sameAccount() && api.caps.serverTemplates && srvWrites.get(id) === next;
  const start = () => sameAccount() ? run(current, expectedUser) : Promise.reject(new Error("account changed"));
  // 没有前序请求时同步发出，兼容未支持账户核对的旧服务器；否则由服务器校验账户后才写入。
  const next = (tail ? tail.catch(() => {}).then(start) : start()).finally(() => { if (srvWrites.get(id) === next) srvWrites.delete(id); });
  srvWrites.set(id, next);
  return next;
}
/** 存模板:scope 没给就沿用原来的,新模板默认存本机。换位置时先确认目的地写成功，再删除原件。 */
function putTemplate(tp: Template): boolean | Promise<boolean> {
  const prev = getTemplate(tp.id), voices = tp.voices !== undefined ? tp.voices : prev && prev.voices; // 编辑模板时草稿里没有声纹库,沿用原来的
  const scope = !api.caps.serverTemplates ? "local" : tp.scope || (prev && prev.scope) || "local";
  const clean: Template = { ...(voices && Object.keys(voices).length ? { voices } : {}), id: tp.id, name: tp.name, source: tp.source, target: tp.target, description: tp.description || "", style: tp.style || "", asrPrompt: tp.asrPrompt || "", spkNotes: tp.spkNotes || "", glossary: tp.glossary || "", updatedAt: Date.now() };
  if (scope === "server") {
    if (!canMutateServer(tp.id)) return false;
    const remote: Template = { ...clean, scope: "server" };
    const local = userTemplates().find((x) => x.id === tp.id);
    srvGen++;
    if (local) {
      // 搬到服务器：PUT 成功之前保留完整的本机原件（包括草稿里没有的声纹）。
      const original = JSON.stringify(local);
      return queueServer(tp.id, async (current, expectedUser) => {
        const saved = await api.putTemplate(remote, expectedUser);
        if (!saved || saved.id !== tp.id || saved.scope !== "server") throw new Error("invalid template response");
        // 较新的操作（或另一个标签页改过本机副本）不能被迟到的回执删除。
        if (!current() || JSON.stringify(userTemplates().find((x) => x.id === tp.id)) !== original) return false;
        srvGen++;
        if (!setSrvTemplates(srvTemplates().filter((x) => x.id !== tp.id).concat(remote))) return false;
        if (!store.set("templates", JSON.stringify(userTemplates().filter((x) => x.id !== tp.id)))) return false;
        if (cfg.tpl && cfg.tpl.id === tp.id) refreshTemplate();
        if (state.view === "tpl") renderHome();
        if (state.view === "home") renderSessions();
        return true;
      }).catch((e) => { console.error(e); flash(t("flash.tplSave") + errText(e)); return false; });
    }
    setSrvTemplates(srvTemplates().filter((x) => x.id !== tp.id).concat(remote));
    void queueServer(tp.id, async (current, expectedUser) => { await api.putTemplate(remote, expectedUser); if (current()) srvGen++; })
      .catch((e) => { console.error(e); flash(t("flash.tplSave") + errText(e)); });
  } else {
    const remote = api.caps.serverTemplates && (srvTemplates().some((x) => x.id === tp.id) || srvWrites.has(tp.id));
    if (remote && !canMutateServer(tp.id)) return false;
    if (!store.set("templates", JSON.stringify(userTemplates().filter((x) => x.id !== tp.id).concat(clean)))) return false;
    if (remote) dropServer(tp.id);
  }
  if (cfg.tpl && cfg.tpl.id === tp.id) refreshTemplate();
  return true;
}
function dropServer(id: string): void {
  srvGen++; setSrvTemplates(srvTemplates().filter((x) => x.id !== id));
  void queueServer(id, async (current, expectedUser) => { await api.deleteTemplate(id, expectedUser); if (current()) srvGen++; })
    .catch((e) => { console.error(e); flash(t("flash.tplDel") + errText(e)); });
}
function removeTemplate(id: string): void {
  const remote = api.caps.serverTemplates && (srvTemplates().some((x) => x.id === id) || srvWrites.has(id));
  if (remote && !canMutateServer(id)) return;
  if (userTemplates().some((x) => x.id === id) && !store.set("templates", JSON.stringify(userTemplates().filter((x) => x.id !== id)))) return;
  if (remote) dropServer(id);
  if (cfg.tpl && cfg.tpl.id === id) refreshTemplate();
}
/** 启动时从服务器取模板列表;失败就继续用缓存 */
async function syncTemplates(): Promise<void> {
  if (!api.caps.serverTemplates) return;
  const g = srvGen;
  try {
    const list = await api.listTemplates();
    if (g !== srvGen) return;
    setSrvTemplates(list.map((x) => ({ ...x, scope: "server" })));
  } catch (e) { console.warn("server templates unavailable", e); return; }
  refreshTemplate();
  if (state.view === "tpl") renderHome();
  if (state.view === "home") renderSessions();
}
function newId() { return "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
// 收音参数默认值(和设置面板的控件 id 一一对应);和默认值相同就不落盘,以后改默认值设备会跟着变
const AUDIO_DEFAULTS: Record<string, string | number | boolean> = { gain: "auto", maxGain: 40, agcTarget: 14, vad: VAD, silence: 600, prefix: 300, maxTurn: 8, nr: "off", micAgc: true, micNs: false, micEc: false };
function saveAudioSettings() {
  for (const [id, d] of Object.entries(AUDIO_DEFAULTS)) { const e = $("#" + id), v = e.type === "checkbox" ? String(e.checked) : e.value; sset(id, v === String(d) ? null : v); }
}
// ---------- 会话 ----------
state.sessions = store.json("sessions", []); state.curSess = null; state.sessDefaults = store.json("sessDefaults", {});

function loadSettings() {
  $("#spkHint").hidden = !isFileSess(); $("#lspkHint").hidden = isFileSess(); // 实时会话也能开说话人识别
  $("#spkOn").checked = spkOn(); spkBtnUi();
  document.body.classList.toggle("nospk", !spkOn());
  $("#uiLang").value = getUiLang();
  $("#asrModel").value = sget("asrModel", DEF.asr);
  $("#mtModel").value = sget("mtModel", DEF.mt);
  $("#ctModel").value = store.get("ctModel", DEF.ct);
  $("#mtEffort").value = sget("mtEffort", DEF.mtEffort);
  for (const [id, d] of Object.entries(AUDIO_DEFAULTS)) { const e = $("#" + id), v = sget(id, String(d)); if (e.type === "checkbox") e.checked = v === "true"; else e.value = v; }
  $("#showSrc").checked = sget("showSrc", "1") === "1";
  $("#tgtSize").value = sget("tgtSize", String(defaultSubtitleSize));
  $("#showDiag").checked = store.get("showDiag", "") === "1";
  applySettings();
}
function applySettings() {
  if (!$("#asrModel").value) $("#asrModel").value = DEF.asr;
  cfg.asrModel = $("#asrModel").value;
  if (!$("#mtModel").value) $("#mtModel").value = DEF.mt; // 以前存过不在列表里的模型名
  cfg.mtModel = $("#mtModel").value;
  if (!$("#ctModel").value) $("#ctModel").value = DEF.ct;
  cfg.ctModel = $("#ctModel").value;
  cfg.mtEffort = $("#mtEffort").value;
  cfg.gain = $("#gain").value; cfg.maxGain = Number($("#maxGain").value) || 20; cfg.agcTarget = (Number($("#agcTarget").value) || 8) / 100;
  cfg.vad = Number($("#vad").value) || 0.3; cfg.prefix = Number($("#prefix").value) || 0; cfg.nr = $("#nr").value;
  cfg.micId = store.get("micId", "");
  cfg.mic = { autoGainControl: $("#micAgc").checked, noiseSuppression: $("#micNs").checked, echoCancellation: $("#micEc").checked };
  cfg.maxTurn = Number($("#maxTurn").value) || 8;
  cfg.silence = Math.max(200, Math.min(3000, parseInt($("#silence").value, 10) || 600));
  showModelHints();
  $("#maxGainV").textContent = t("v.maxGain", { v: cfg.maxGain });
  $("#agcTargetV").textContent = t("v.agcTarget", { v: $("#agcTarget").value });
  $("#vadV").textContent = t("v.vad", { v: Number(cfg.vad.toFixed(2)) });
  $("#maxTurnV").textContent = t("v.maxTurn", { v: cfg.maxTurn });
  $("#prefixV").textContent = t("v.prefix", { v: cfg.prefix });
  $("#silenceV").textContent = t("v.silence", { v: cfg.silence });
  document.body.classList.toggle("hidesrc", !$("#showSrc").checked);
  document.documentElement.style.setProperty("--tgt", $("#tgtSize").value + "px");
  updateRangeFill();
  // 和默认值相同就不落盘,之后更新页面默认值时会跟着换;会话级的项存进当前会话
  store.set("ctModel", $("#ctModel").value === DEF.ct ? null : $("#ctModel").value);
  for (const [id, d] of [["asrModel", DEF.asr], ["mtModel", DEF.mt], ["mtEffort", DEF.mtEffort], ["tgtSize", String(defaultSubtitleSize)]]) sset(id, $("#" + id).value === d ? null : $("#" + id).value);
  saveAudioSettings();
  sset("showSrc", $("#showSrc").checked ? null : "0");
  store.set("showDiag", $("#showDiag").checked ? "1" : null);
}

// ---------- 字幕列表 ----------
let follow = true;
function sessKey(ss: Session | null = state.curSess): string { return ss ? ss.id : "none"; }
// 会话的字幕被清空、重新处理或删除时加一。在途的翻译、防抖中的保存发现代数变了就丢弃,
// 免得旧结果按 id 写到新行上(重新处理会从 id 1 重新编号),或者把已删会话的数据写回存储
const linesGen = new Map<string, number>();
function curGen(key: string): number { return linesGen.get(key) || 0; }
function bumpGen(key: string): void { linesGen.set(key, curGen(key) + 1); }
function showEmptyHint() {
  if (isFileSess()) return;
  if (lines.length || $("#log").children.length) return;
  $("#log").append(el("div", { className: "empty", id: "emptyHint", textContent: t("live.empty") }));
}
// 最新两行加 .recent(更早的变淡,见 style.css)。从末尾往前走,碰到第三行以后第一个不带 .recent 的就停:
// 更早的行只会丢 .recent(改 className),不会多出来,所以每次只碰末尾几行
function markRecent(): void {
  let n = 0;
  for (let e = $("#log").lastElementChild; e; e = e.previousElementSibling) {
    if (!e.classList.contains("row")) continue;
    if (++n <= 2) e.classList.add("recent"); else if (e.classList.contains("recent")) e.classList.remove("recent"); else break;
  }
}
function addLine(id: number, raw: string): Line {
  const h = $("#emptyHint"); if (h) h.remove();
  const e = el("div", { className: "row pending" }, el("div", { className: "tgt", textContent: t("line.translating") }), el("div", { className: "src", textContent: raw }));
  $("#log").append(e); markRecent();
  const line: Line = { id, raw, src: raw, tgt: "", t: new Date(), el: e, done: false };
  e.onclick = () => { if (isFileSess() && line.ms != null) seekTo(line.ms); };
  lines.push(line);
  scrollEnd();
  saveLines();
  return line;
}
// 字幕存到本地(按会话分开,见 linestore.ts):刷新、误触下拉刷新、iOS 回收标签页之后打开还在。
// 一句要触发 2-3 次,防抖 1 秒;存储按 100 行一块只写变了的块(通常只有最后一块)。停止、切会话、导出、页面隐藏或关闭时 flushLines 立刻写
let saveLinesTimer: ReturnType<typeof setTimeout> | undefined, pendingSave: (() => void) | null = null, lastWrite: Promise<unknown> = Promise.resolve();
function saveLines() {
  clearTimeout(saveLinesTimer);
  const ss = state.curSess, key = sessKey(ss), gen = curGen(key);
  pendingSave = () => {
    pendingSave = null;
    if (curGen(key) !== gen || (ss && !state.sessions.includes(ss))) return; // 会话已删除(删当前会话时切换要先读下一个会话,中间可能还有保存)
    lastWrite = state.lineStore.set(key, lines.map((l) => ({ id: l.id, raw: l.raw, src: l.src, tgt: l.tgt, t: l.t.getTime(), done: l.done, ...(l.ms != null ? { s: l.ms, e: l.endMs } : {}), ...(l.aStart != null ? { as: l.aStart, ae: l.aEnd } : {}), ...(l.spk != null ? { k: l.spk, kc: l.spc, ...(l.spkBy ? { kb: l.spkBy } : {}) } : {}), ...(l.lspk ? { lg: l.lspk.g, ln: l.lspk.name, ls: l.lspk.src, lc: l.lspk.conf } : {}) })));
    if (ss) { ss.count = lines.length; ss.updatedAt = Date.now(); saveSessionsSoon(); }
  };
  saveLinesTimer = setTimeout(pendingSave, 1000);
}
/** 切换会话、关页面前:把还在防抖里的保存立刻写掉(lines 马上要被清空) */
function flushLines() { clearTimeout(saveLinesTimer); if (pendingSave) pendingSave(); flushSessions(); liveSpkFlush(); }
function cancelSave() { clearTimeout(saveLinesTimer); pendingSave = null; }
function restoreLines() {
  const saved = state.lineStore.get(sessKey()), gaps = (!isFileSess() && state.curSess && state.curSess.gaps) || [];
  if (!saved.length && !gaps.length) return showEmptyHint();
  for (const s of saved) {
    const line = addLine(s.id, s.raw as string);
    line.src = (s.src ?? s.ja ?? s.raw) as string; line.tgt = s.tgt ?? s.zh ?? ""; line.t = new Date(s.t as number);
    if (s.s != null) setLineTime(line, s.s, s.e as number);
    if (s.as != null) { line.aStart = s.as; line.aEnd = s.ae; }
    if (s.k != null) { line.spk = s.k; line.spc = s.kc; if (s.kb) line.spkBy = s.kb; paintSpk(line); }
    if (s.lg !== undefined) { line.lspk = { g: s.lg ?? null, name: s.ln ?? null, src: s.ls ?? null, conf: s.lc ?? 0 }; paintLive(line); }
    if (s.done) { line.done = true; renderLine(line, false); }
    else { line.el.className = "row"; line.el.querySelector(".tgt")!.textContent = t("line.unfinished"); }
    if (line.done && line.src) history.push(line);
    state.nextId = Math.max(state.nextId, s.id);
  }
  for (const g of gaps) { const next = lines.find((l) => l.id > g.after); $("#log").insertBefore(gapRow(g), next ? next.el : null); } // 放回中断时的位置
  if (saved.length) $("#log").append(el("div", { className: "empty sep", textContent: t("line.sep", { n: saved.length }) }));
  markRecent();
  cancelSave(); // 只是恢复显示,不算新的活动,别改会话的最后更新时间
}
// 超长的一条(几个人的话被并成一句)按句末标点分行显示,内容不变
function breakLong(s: string): string { return s.length > (CJK.test(s) ? 40 : 90) ? s.replace(/([。！？]+[」』）)]*|[.!?]+["')\]]*(?=\s))\s*(?=\S)/g, "$1\n") : s; }
// 只有几个字的碎句(「那……」「好。」「OK.」)且紧跟上一条,就并进上一条,少占一行
const MERGE_GAP_MS = 3000;
function isShort(s: string): boolean {
  const x = s.replace(/[\s。、！？!?,.，…「」『』()（）ー〜~"']/g, "");
  return CJK.test(x) ? x.length <= 4 : s.trim().split(/\s+/).filter(Boolean).length <= 2;
}
function tryMerge(line: Line): boolean {
  if (isFileSess()) return false; // 文件会话按说话人断句:不合并,免得把不同人的话拼成一行
  const i = lines.indexOf(line), prev = lines[i - 1];
  if (i < 1 || !prev.done || !prev.tgt || !prev.el.isConnected || prev.el.nextElementSibling !== line.el || prev.tgt.length > 60) return false; // 中间隔着「已中断」行就不并
  if (+line.t - +(prev.tEnd || prev.t) > MERGE_GAP_MS || !isShort(line.src)) return false;
  prev.src += " " + line.src; prev.tgt += " " + line.tgt; prev.raw += " " + line.raw; prev.tEnd = line.t;
  if (line.endMs != null) prev.endMs = line.endMs;
  if (line.aEnd != null && clockLines.has(prev)) { prev.aEnd = Math.max(prev.aEnd ?? 0, line.aEnd); lineAudio(prev); }
  prev.el.querySelector(".tgt")!.textContent = breakLong(prev.tgt);
  prev.el.querySelector(".src")!.textContent = breakLong(prev.src);
  line.el.remove(); lines.splice(i, 1); markRecent(); saveLines(); scrollEnd();
  return true;
}
function renderLine(line: Line, merge = true): void {
  line.done = true; saveLines();
  if (!line.tgt.trim()) line.tgt = "";
  if (!line.tgt && line.failed) { line.el.className = "row"; markRecent(); line.el.querySelector(".tgt")!.textContent = t("line.failed"); line.el.querySelector(".src")!.textContent = breakLong(line.src || line.raw); return; }
  if (!line.tgt) {
    diag.noise++; showLat();
    // 原始识别有实际内容(不只是标点/单个语气词)就别删,灰显原文
    if (/[\p{L}]{3,}/u.test(line.raw)) { line.src = line.raw; line.el.className = "row pending"; markRecent(); line.el.querySelector(".tgt")!.textContent = t("line.noise"); line.el.querySelector(".src")!.textContent = line.raw; return; }
    line.el.remove(); markRecent(); return;
  }
  if (merge && tryMerge(line)) return;
  line.el.className = "row"; markRecent();
  line.el.querySelector(".tgt")!.textContent = breakLong(line.tgt);
  line.el.querySelector(".src")!.textContent = breakLong(line.src);
  scrollEnd();
}
// 一句要调 2-3 次,每次读 scrollHeight 都强制同步排版:合并到下一帧只做一次(恢复会话时几百行也只排一次)。后台时 rAF 不跑,回到前台 scrollNow 立刻补上
let scrollRaf = 0;
function scrollEnd() { if (follow && !scrollRaf) scrollRaf = requestAnimationFrame(scrollNow); }
function scrollNow() { cancelAnimationFrame(scrollRaf); scrollRaf = 0; if (follow) { const m = $("#log"); m.scrollTop = m.scrollHeight; } }
// 底部栏变高(停止后出现「存入声纹库」「转成文件会话」等)时字幕区变矮:跟随中就重新滚到底,别让最新一句被挡住
new ResizeObserver(() => scrollNow()).observe(document.querySelector("footer")!); // 回调在排版之后、绘制之前:直接滚,不拖到下一帧
$("#log").addEventListener("scroll", () => {
  const m = $("#log");
  const atEnd = m.scrollHeight - m.scrollTop - m.clientHeight < 40;
  if (!atEnd && follow && userScrolled) setFollow(false);
});
let userScrolled = false;
$("#log").addEventListener("touchstart", () => (userScrolled = true), { passive: true });
$("#log").addEventListener("wheel", () => (userScrolled = true), { passive: true });
function setFollow(v: boolean): void { follow = v; const b = $("#follow"); b.textContent = b.title = t(v ? "live.follow" : "live.unfollow"); /* 窄屏只剩图标,title 当说明 */ b.classList.toggle("off", !v); if (v) { userScrolled = false; scrollNow(); } }
$("#follow").onclick = () => setFollow(!follow);

// ---------- 翻译(OpenAI Chat Completions) ----------
const queue: Line[] = [];
const history: Line[] = [];

// ---------- 识别(OpenAI Realtime 转写会话,WebSocket) ----------
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
const partial = new Map<string, string>();
// 流式模型:不支持 turn_detection,整段音频只在一个 item 里不断吐 delta,没有 completed。
// 所以客户端按句末标点切句;停顿 LIVE_IDLE_MS 没新 delta 就把剩下的也当一句,并 commit 一下让服务端开新 item。
const STREAMING_ASR = new Set(["gpt-live-transcribe", "gpt-realtime-whisper"]);
const LIVE_IDLE_MS = 2000;
let liveBuf = "", liveIdle: ReturnType<typeof setTimeout> | null = null, liveUncommitted = false;
function isStreamingAsr() { return STREAMING_ASR.has(cfg.asrModel); }
function sessionConfig() {
  const streaming = isStreamingAsr();
  const transcription: { model: string; language?: string; keywords?: string[]; prompt?: string } = { model: cfg.asrModel };
  const lang = (LANGS[cfg.tpl.source] || LANGS.auto).asr;
  if (lang) transcription.language = lang;
  // 实测 gpt-transcribe:关键词 + 提示一起给最准(只给提示时节目名写成片假名,都不给时羊宮妃那听成陽空ひな)
  const kw = keywords(cfg.glossary);
  if ((cfg.asrModel === "gpt-live-transcribe" || cfg.asrModel === "gpt-transcribe") && kw.length) transcription.keywords = kw;
  const prompt = asrPrompt(cfg);
  if (cfg.asrModel !== "gpt-realtime-whisper" && prompt) transcription.prompt = prompt; // whisper 两个都不收
  return { type: "transcription", audio: { input: {
    format: { type: "audio/pcm", rate: 24000 },
    transcription,
    noise_reduction: cfg.nr === "off" ? null : { type: cfg.nr },
    turn_detection: streaming ? null : { type: "server_vad", threshold: cfg.vad, prefix_padding_ms: cfg.prefix, silence_duration_ms: cfg.silence },
  } } };
}
// 本次收音(当前音频时钟)里出的行;恢复出来的行的 aStart / aEnd 是以前的时钟,合并时不能混用
let clockLines = new WeakSet<Line>();
// 只有标点/空白的碎片(比如 delta 开头单独一个「。」)不出行
const hasText = (s: string) => !!s && /[^\s。、！？!?,.，「」『』()（）…]/.test(s);
/** tm:这一句在音频时钟上的 [起, 止](VAD 事件给的);流式模型没有,走 emitGuessed */
function emitLine(text: string, tm?: [number, number]): void {
  if (!hasText(text)) return;
  const line = addLine(++state.nextId, text);
  [line.aStart, line.aEnd] = tm || liveAudio.guess()[0]; clockLines.add(line); // 不设 ms:那是文件会话的媒体时间
  diag.asr++; queue.push(line); lineAudio(line); pumpTranslate(); showLat();
}
/** 流式模型:同一批 delta 切出的几句一起按能量切分估时间,按字数分 */
function emitGuessed(texts: string[]): void {
  const ok = texts.filter(hasText); if (!ok.length) return;
  const tms = liveAudio.guess(ok.map((x) => x.replace(/\s/g, "").length));
  ok.forEach((x, i) => emitLine(x, tms[i]));
}
function liveDelta(delta: string): void {
  liveBuf += delta; liveUncommitted = true;
  // 日中文只按全角句末标点断句:半角 ! ? 常出现在节目名里(EXTEND STEP HOOOOPE!);其他语言按半角句末 + 空格
  const re = ["ja", "zh"].includes(cfg.tpl.source) ? /^[\s\S]*?[。！？]+[」』）)]*/ : /^[\s\S]*?(?:[。！？]+[」』）)]*|[.!?]+["')\]]*(?=\s))/;
  let m: RegExpMatchArray | null; const out: string[] = [];
  while ((m = liveBuf.match(re))) {
    out.push(m[0].trim());
    liveBuf = liveBuf.slice(m[0].length);
  }
  emitGuessed(out);
  liveBuf = liveBuf.replace(/^\s+/, "");
  $("#partial").textContent = liveBuf;
  clearTimeout(liveIdle ?? undefined);
  liveIdle = setTimeout(liveFlush, LIVE_IDLE_MS);
}
function liveFlush() {
  clearTimeout(liveIdle ?? undefined); liveIdle = null;
  const s = liveBuf.trim(); liveBuf = "";
  $("#partial").textContent = "";
  emitGuessed([s]);
  // 停顿时 commit,免得一整场都堆在同一个 item 里;commit 后的 completed 文本已经按 delta 出过了,忽略
  if (liveUncommitted && state.ws && state.ws.readyState === 1) { state.ws.send(JSON.stringify({ type: "input_audio_buffer.commit" })); liveUncommitted = false; }
}
let speechSince = 0, turnEndAt = 0;
// 实时延迟显示:翻译 = 请求往返;识别 = 云端判定一句结束(或强制断句)到出识别结果,流式模型没有句末信号所以不测
const lat = { asr: 0, mt: 0, mtAvg: 0 };
const mtHist: number[] = [];
const diag = { asr: 0, noise: 0, err: 0, deltas: 0 }; // 现场排障计数
function fmtS(ms: number): string { return ms ? t("sec", { s: (ms / 1000).toFixed(1) }) : "—"; }
// 信息栏每秒刷新:条目节点建一次,之后只改变了的文字和 class;条目增减时才重排
const ibNodes = new Map<string, { e: HTMLElement; k: HTMLElement; b: HTMLElement }>();
function setText(e: HTMLElement, v: string): void { if (e.textContent !== v) e.textContent = v; }
function setTitle(e: HTMLElement, v: string): void { if (e.title !== v) e.title = v; }
let latShownAt = 0;
/** 增益和识别费用都要每秒刷新信息栏:共用一个节流 */
function showLatThrottled(): void { if (performance.now() - latShownAt > 1000) showLat(); }
function showLat() {
  latShownAt = performance.now();
  const asr = isStreamingAsr() ? t("lat.stream") : fmtS(lat.asr);
  const gain = state.running && !micBroken ? agc.agcGain.toFixed(agc.agcGain < 10 ? 1 : 0) + "×" : "—";
  const item = (k: string, v: string | number, cls = "") => {
    let n = ibNodes.get(k);
    if (!n) { const kk = el("span", { className: "k" }), b = el("b"); n = { e: el("span", {}, kk, b), k: kk, b }; ibNodes.set(k, n); }
    setText(n.k, t(k)); setText(n.b, String(v)); if (n.e.className !== "ib " + cls) n.e.className = "ib " + cls;
    return n.e;
  };
  // 平时只显示待翻译、错误和费用;增益、耗时、说话人识别等在设置里打开「显示诊断信息」后才显示
  const dg = !!$("#showDiag").checked, live = dg && !isFileSess();
  const box = $("#ibItems"), items = [
    live ? item("ib.gain", gain) : null, live ? item("ib.asr", asr) : null, ...(dg ? spkItems(item) : []), dg ? item("ib.mt", fmtS(lat.mt)) : null, dg ? item("ib.avg", fmtS(lat.mtAvg)) : null,
    queue.length ? item("ib.queue", queue.length, "warn") : null,
    dg ? item("ib.lines", diag.asr) : null, dg ? item("ib.noise", diag.noise) : null, dg || diag.err ? item("ib.err", diag.err, diag.err ? "bad" : "") : null,
    item("ib.cost", "$" + cost.total().toFixed(cost.total() < 1 ? 3 : 2)),
  ].filter(Boolean) as HTMLElement[];
  if (items.length !== box.children.length || items.some((e, i) => box.children[i] !== e)) box.replaceChildren(...items);
  setTitle($("#signal"), t("ib.level"));
  showCost();
}
/** 实时说话人识别的性能(手机上看负担):声纹耗时、标签延迟,有积压 / 丢句时才显示;排在识别后面,手机窄屏不用横划就能看到 */
function spkItems(item: (k: string, v: string | number, cls?: string) => HTMLElement): (HTMLElement | null)[] {
  const s = isFileSess() ? null : liveSpkStats();
  if (!s) return [];
  const e = item("ib.spk", s.embedMs == null ? "—" : t("ms", { ms: Math.round(s.embedMs) }));
  setTitle(e, t("ib.spkTip", { where: s.kind ? t("ib." + s.kind) : "—" }));
  const l = item("ib.spkLag", s.lagMs == null ? "—" : fmtS(s.lagMs), s.lagMs != null && s.lagMs > 5000 ? "warn" : "");
  setTitle(l, t("ib.spkLagTip", { max: fmtS(s.lagMax) }));
  return [e, l, s.queue > 1 ? item("ib.spkQ", s.queue, "warn") : null, s.lost ? item("ib.spkLost", s.lost, "warn") : null];
}
// 费用估算(单价和计算见 cost.ts)
const cost = {
  asr: Number(store.get("costAsr", "0")) || 0, mt: Number(store.get("costMt", "0")) || 0,
  total() { return this.asr + this.mt; },
  save() { clearTimeout(this.timer); this.timer = undefined; store.set("costAsr", String(this.asr)); store.set("costMt", String(this.mt)); },
  // 识别费用每秒都在涨:先记在内存,30 秒写一次 localStorage;停止、页面隐藏或关闭时 flush
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
  later() { if (this.timer === undefined) this.timer = setTimeout(() => this.save(), 30_000); },
  flush() { if (this.timer !== undefined) this.save(); },
};
function showCost() {
  const usd = (v: number) => "$" + v.toFixed(v < 1 ? 3 : 2);
  setText($("#costOut"), t("cost", { a: usd(cost.asr), m: usd(cost.mt), t: usd(cost.total()) }));
}
function addAsrCost(seconds: number, model = cfg.asrModel): void {
  cost.asr += asrCost(seconds, model);
  cost.later(); showLatThrottled();
}
function addMtCost(model: string, u: Usage | null | undefined, extra = 0): void {
  const usd = mtCost(model, u, extra);
  if (usd === null) return; // 没有 usage 或 ChatGPT 订阅:不计费
  cost.mt += usd;
  cost.later(); showLat();
}
// 开着说话人识别时还在停顿处断句(PAUSE):一句里尽量只有一个人
setInterval(() => {
  if (!state.running || isStreamingAsr() || !speechSince || !state.ws || state.ws.readyState !== 1) return;
  const len = performance.now() - speechSince;
  if (len > cfg.maxTurn * 1000 || (spkOn() && len >= PAUSE.minTurn && liveAudio.paused())) {
    speechSince = performance.now();
    state.ws.send(JSON.stringify({ type: "input_audio_buffer.commit" })); liveAudio.forced();
  }
}, 100);
let asrGen = 0; // 每次连接 / 停止加一:令牌还没拿到时停止或重连,旧的结果作废
// 重连退避:1.5 秒起每次翻倍、最多 30 秒(断网时不再每 1.5 秒握手一次);连上并撑过 RETRY_OK 才回到 1.5 秒
const RETRY_MIN = 1500, RETRY_MAX = 30000, RETRY_OK = 10000;
let retryDelay = RETRY_MIN, wsOpenAt = 0;
function reconnectLater() {
  if (wsOpenAt && performance.now() - wsOpenAt > RETRY_OK) retryDelay = RETRY_MIN;
  wsOpenAt = 0;
  setStatus("status.reconnect", "err");
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => { reconnectTimer = undefined; if (state.running) connect(); }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, RETRY_MAX);
}
// 网络恢复:不等退避,马上重连
window.addEventListener("online", () => {
  if (!state.running || reconnectTimer === undefined) return;
  clearTimeout(reconnectTimer); reconnectTimer = undefined; connect();
});
// 连接看门狗:发送缓冲积压超过约 3 秒音频并持续 3 秒(半死的连接,只看 readyState 发现不了),丢掉积压、断开重连
const BACKLOG_CHUNKS = 30, BACKLOG_MS = 3000;
let backlogSince = 0;
function checkBacklog(ws: WebSocket, chunkBytes: number): void {
  if (!(ws.bufferedAmount > chunkBytes * BACKLOG_CHUNKS)) { backlogSince = 0; return; }
  if (!backlogSince) { backlogSince = performance.now(); return; }
  if (performance.now() - backlogSince < BACKLOG_MS) return;
  console.warn("asr backlog", ws.bufferedAmount);
  backlogSince = 0; state.ws = null; // onclose 看到 state.ws 换了就不再管它
  try { ws.close(); } catch {}
  reconnectLater();
}
/** 拿不到识别令牌(token 模式):没登录或请求有误就停,网络或服务器暂时出错就过一会儿重试 */
function asrFail(e: unknown, retry: () => void, giveUp: (msg: string) => void): void {
  console.warn("asr token", e);
  const st = (e as api.ApiError).status;
  if (st && st < 500 && st !== 429) giveUp(st === 401 ? t("status.authBad") : errText(e));
  else retry();
}
function connect() {
  setStatus("status.connecting", "warn");
  liveUncommitted = false; wsSending = false; speechSince = 0; backlogSince = 0; wsOpenAt = 0;
  const gen = ++asrGen;
  api.openAsr(cfg.asrModel, sessionConfig()).then((ws) => {
    if (gen !== asrGen || !state.running) { ws.close(); return; }
    bindWs(ws);
  }, (e) => {
    if (gen !== asrGen || !state.running) return;
    asrFail(e, reconnectLater,
      (msg) => { stop(); setStatus("status.paused", "err"); flash(t("flash.asr") + msg); });
  });
}
function bindWs(ws: WebSocket) {
  state.ws = ws; // relay:服务器转发到 Realtime;token:直连 OpenAI。密钥都在服务器上
  ws.onopen = () => { if (state.ws === ws) wsOpenAt = performance.now(); api.updateAsr(ws, sessionConfig()); setStatus("status.listening", "on"); showLat(); };
  ws.onmessage = (ev) => {
    let m: any; try { m = JSON.parse(ev.data); } catch { return; } // 服务端事件的 JSON,字段随 type 变
    const tm = isStreamingAsr() ? null : liveAudio.event(m); // item 起止时间(音频时钟)
    // 强制断句:持续噪声/背景音乐下 server VAD 一直认为在说话,一句话要等很久才出
    if (m.type === "input_audio_buffer.speech_started") speechSince = performance.now();
    else if (m.type === "input_audio_buffer.speech_stopped") { speechSince = 0; turnEndAt = performance.now(); }
    else if (m.type === "input_audio_buffer.committed" && !isStreamingAsr() && !turnEndAt) turnEndAt = performance.now(); // 强制断句
    if (m.type === "conversation.item.input_audio_transcription.completed" && !isStreamingAsr() && turnEndAt) { lat.asr = performance.now() - turnEndAt; turnEndAt = 0; showLat(); }
    if (m.type === "conversation.item.input_audio_transcription.delta") { diag.deltas++; if (diag.deltas % 10 === 1) showLat(); }
    if (m.type === "conversation.item.input_audio_transcription.delta" && isStreamingAsr()) {
      liveDelta(m.delta || "");
    } else if (m.type === "conversation.item.input_audio_transcription.completed" && isStreamingAsr()) {
      // 已经按 delta 切过句了
    } else if (m.type === "conversation.item.input_audio_transcription.delta") {
      const s = (partial.get(m.item_id) || "") + (m.delta || "");
      partial.set(m.item_id, s);
      $("#partial").textContent = s;
    } else if (m.type === "conversation.item.input_audio_transcription.completed") {
      partial.delete(m.item_id);
      $("#partial").textContent = "";
      const text = (m.transcript || "").trim();
      if (text) emitLine(text, tm || undefined);
    } else if (m.type === "error") {
      const msg = (m.error && (m.error.message || m.error.code)) || "?";
      console.error(m);
      flash(t("flash.asr") + errText(msg)); diag.err++; showLat();
      if (/api key|auth|unauthorized|invalid_api_key/i.test(msg)) { stop(); setStatus("status.authBad", "err"); }
    }
  };
  ws.onclose = (ev) => {
    if (!state.running || state.ws !== ws) return;
    console.warn("ws closed", ev.code, ev.reason);
    reconnectLater();
  };
  ws.onerror = () => {};
}
// 状态:key 是 I18N 键,extra 是附加的原样文字(增益倍数等)
let statusKey = "status.idle", statusKind = "", statusExtra = "";
function setStatus(key: string, kind?: string, extra = ""): void { statusKey = key; statusKind = kind || ""; statusExtra = extra; const s = $("#status"); s.textContent = t(key) + extra; s.className = "chip" + (kind ? " " + kind : ""); }

// ---------- 麦克风 → 24 kHz PCM16 ----------
let stream: MediaStream | null = null, actx: AudioContext | null = null, tap: AudioWorkletNode | null = null, wakeLock: WakeLockSentinel | null = null;
let micGen = 0, micStarting = false;
let pendingMic: { ctx: AudioContext; stream: MediaStream | null } | null = null;
function closeCapture(ctx: AudioContext | null, ms: MediaStream | null): void {
  ms?.getTracks().forEach((x) => x.stop());
  if (ctx && ctx.state !== "closed") ctx.close().catch(() => {});
}
function cancelCapture(): void {
  if (pendingMic) closeCapture(pendingMic.ctx, pendingMic.stream);
  pendingMic = null;
  closeCapture(actx, stream);
  stream = actx = tap = null;
}
// agc 只是 worklet 里 AGC 状态的镜像:信息栏显示倍数,重开麦克风时传回去接着用;停止时清零
let agc = new Agc();
const gainCfg = (): GainCfg => ({ gain: cfg.gain, maxGain: cfg.maxGain, agcTarget: cfg.agcTarget });
const sendGain = () => { if (tap) tap.port.postMessage(gainCfg()); }; // 收音中改增益:worklet 里的 AGC 马上用新值
// 信号格:放大后的音量分 5 格,只在格数变化时改 DOM
function setSignal(v: number): void {
  const n = sigStep(v), s = $("#signal");
  if (s.dataset.level !== String(n)) s.dataset.level = String(n);
}
let lastSampleAt = 0, wsSending = false; // wsSending:当前连接已经开始送音频(connAt 已记下)
/** worklet 每 100 ms 送来一块(已重采样、放大、转成 PCM16) */
function onBlock(b: Block): void {
  lastSampleAt = performance.now(); lastSampleWall = Date.now();
  if (gapFrom && !micProblem()) endGap(); // 静音的音轨也可能送全零的帧:音轨恢复了才算接上
  agc.agcGain = b.gain; agc.agcLevel = b.level;
  if (state.running && !micBroken) showLatThrottled(); // 信息栏上的倍数每秒最多刷新一次
  setSignal(b.rms * 4);
  const pcm = b.pcm, open = !!state.ws && state.ws.readyState === 1;
  if (open && !wsSending) { wsSending = true; liveAudio.begin(); } // 服务端的 audio_*_ms 从这一块算起
  liveAudio.push(pcm); // 不管连没连上都进缓冲,时钟不断
  if (open) { const ws = state.ws!; checkBacklog(ws, api.sendAudio(ws, pcm)); addAsrCost(CHUNK / 24000); }
}
async function startMic(gen: number): Promise<boolean> {
  // iOS Safari:AudioContext 要在点击的同步阶段建好并 resume(await 之后就不算用户手势了);
  // 也不能指定 24 kHz(和硬件采样率不一致时麦克风只出静音),统一用默认采样率再在 JS 里重采样
  const Ctx: typeof AudioContext = window.AudioContext || (window as any).webkitAudioContext;
  const ctx = new Ctx(), pending = { ctx, stream: null as MediaStream | null };
  pendingMic = pending;
  const current = () => gen === micGen;
  const resumed = ctx.resume().catch(() => {});
  const want = { channelCount: 1, ...cfg.mic }, micId = cfg.micId;
  try {
    try { pending.stream = await navigator.mediaDevices.getUserMedia({ audio: micId ? { ...want, deviceId: { exact: micId } } : want }); }
    catch (e) {
      if (!current()) return false;
      // 选定的麦克风拔掉了:退回系统默认,不让整个收音失败
      if (!micId || !["OverconstrainedError", "NotFoundError", "NotReadableError"].includes((e as Error).name)) throw e;
      pending.stream = await navigator.mediaDevices.getUserMedia({ audio: want });
      if (current()) flash(t("flash.micFallback"));
    }
    if (!current()) return false;
    listMics();
    await resumed;
    if (!current()) return false;
    ctx.resume().catch(() => {});
    await ctx.audioWorklet.addModule(workletUrl);
    if (!current()) return false;
    const ms = pending.stream, src = ctx.createMediaStreamSource(ms);
    const node = new AudioWorkletNode(ctx, "capture", { processorOptions: { cfg: gainCfg(), agc: { gain: agc.agcGain, level: agc.agcLevel } } });
    node.port.onmessage = (e) => { if (actx === ctx) onBlock(e.data); };
    const mute = ctx.createGain(); mute.gain.value = 0;
    src.connect(node); node.connect(mute); mute.connect(ctx.destination);
    watchCapture(ms, ctx);
    stream = ms; actx = ctx; tap = node;
    return true;
  } finally {
    if (pendingMic === pending) pendingMic = null;
    // A stopped/failed request still owns any stream that arrives after cancellation.
    if (actx !== ctx) closeCapture(ctx, pending.stream);
  }
}
// ---------- 收音中断 ----------
// iOS 页面隐藏时 WebKit 会把麦克风静音(WebKit bug 198307 / 226620),回到前台几秒后才 unmute 或干脆一直没声;
// 音频上下文会变成 suspended / interrupted;Android 上音轨可能直接结束。中断时记下起点,出声后在字幕里插一行「已中断 起–止」,
// 恢复由下面的麦克风看门狗做(回到前台给 MIC_GRACE 毫秒等系统自己 unmute,不行就重开麦克风)
const MIC_GRACE = 5000, GAP_MIN = 1500;
let gapFrom = 0, lastSampleWall = 0, visibleAt = 0;
function markGap(): void { if (state.running && !gapFrom) gapFrom = lastSampleWall || Date.now(); }
function watchCapture(ms: MediaStream, ctx: AudioContext): void {
  const tr = ms.getAudioTracks()[0], cur = () => state.running && stream === ms;
  if (tr) {
    tr.addEventListener("mute", () => { if (cur()) markGap(); });
    // Android:音轨结束就不会再回来,在前台时马上重开
    tr.addEventListener("ended", () => { if (!cur()) return; markGap(); if (document.visibilityState === "visible") restartMic(); });
  }
  ctx.addEventListener("statechange", () => {
    if (!state.running || actx !== ctx || ctx.state === "running") return;
    markGap();
    if (document.visibilityState === "visible") ctx.resume().catch(() => {});
  });
}
const hms = (ms: number) => new Date(ms).toTimeString().slice(0, 8);
function gapRow(g: Gap): HTMLElement { return el("div", { className: "empty sep gap", textContent: t("live.gap", { from: hms(g.t0), to: hms(g.t1) }) }); }
/** 音频又流进来了:够长的中断记进会话(after = 中断前最后一行的 id,恢复时按它放回原位),插一行提示 */
function endGap(): void {
  const t0 = gapFrom, ss = state.curSess; gapFrom = 0;
  if (!ss || Date.now() - t0 < GAP_MIN) return;
  const g: Gap = { t0, t1: Date.now(), after: state.nextId };
  (ss.gaps ||= []).push(g); saveSessions();
  const h = $("#emptyHint"); if (h) h.remove();
  $("#log").append(gapRow(g)); scrollEnd();
}
async function keepAwake() {
  try { wakeLock = await navigator.wakeLock.request("screen"); } catch {}
}
document.addEventListener("visibilitychange", () => {
  if (!state.running) return;
  if (document.visibilityState !== "visible") { if (micProblem()) markGap(); return; }
  visibleAt = performance.now(); keepAwake(); if (actx) actx.resume().catch(() => {});
});

async function start() {
  if (micStarting || state.running) return;
  applySettings();
  if (!window.isSecureContext || !navigator.mediaDevices) { setStatus("status.https", "err"); flash(t("flash.https")); return; }
  const gen = ++micGen;
  micStarting = true;
  $("#go").textContent = t("live.stop"); $("#go").classList.add("stop");
  try { if (!(await startMic(gen)) || gen !== micGen) return; }
  catch (e) {
    if (gen === micGen) {
      console.error(e); setStatus("status.noMic", "err"); flash(t("flash.mic") + errText(e));
      $("#go").textContent = t("live.start"); $("#go").classList.remove("stop");
    }
    return;
  } finally { if (gen === micGen) micStarting = false; }
  state.running = true; micBroken = false; lastSampleAt = performance.now(); retryDelay = RETRY_MIN; gapFrom = 0;
  $("#go").textContent = t("live.stop"); $("#go").classList.add("stop");
  keepAwake();
  connect();
  recBegin(stream); recUi();
  liveSpkStart(); // 说话人识别:模型在后台加载,字幕不等它
  startLiveJudge({ api: liveSpk, cfg: () => cfg, addMtCost }); // 说话人识别关着时 liveSpk() 为 null,循环空转
}
function stop() {
  micGen++; micStarting = micRestarting = false;
  state.running = false;
  speechSince = 0;
  clearTimeout(reconnectTimer); reconnectTimer = undefined; asrGen++;
  if (liveBuf) liveFlush();
  stopLiveJudge();
  liveSpkStop(); // 先把还在排队的句子的音频切出来
  liveAudio.stop(); wsSending = false; clockLines = new WeakSet();
  if (state.ws) { try { state.ws.close(); } catch {} state.ws = null; }
  recEnd(); // 先结束录音这一段,再停麦克风
  cancelCapture(); agc = new Agc();
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  $("#go").textContent = t("live.start"); $("#go").classList.remove("stop");
  setSignal(0); showLat();
  flushLines(); cost.flush();
  setStatus("status.stopped");
}
$("#go").onclick = () => (isFileSess() ? (fileJob.active ? filePause() : fileStart()) : state.running || micStarting ? stop() : start());
// iOS:音频上下文偶尔起不来(suspended),点一下屏幕任意处再试
document.addEventListener("touchend", () => {
  if (!state.running) return;
  if (micBroken) restartMic(); // 在点击里重建,iOS 才允许音频上下文启动
  else if (actx && actx.state !== "running") actx.resume().catch(() => {});
}, { passive: true });
// 麦克风看门狗:iOS 锁屏/切后台/来电后麦克风可能中断,页面却还显示收音中。
// 发现音轨结束、被静音、音频上下文没在跑或 2.5 秒没收到采样,就自动重开麦克风;重开不成功就提示点屏幕
let micBroken = false, micRestarting = false, lastRestartAt = 0;
function micProblem() {
  const tr = stream && stream.getAudioTracks()[0];
  if (!tr || tr.readyState === "ended") return "mic.ended";
  if (tr.muted) return "mic.muted";
  if (actx && actx.state !== "running") return "mic.ctx";
  if (performance.now() - lastSampleAt > 2500) return "mic.nodata";
  return "";
}
setInterval(() => {
  if (!state.running || micRestarting) return;
  const why = micProblem();
  if (why) markGap(); // 后台也记:iOS 隐藏时没有采样,起点是最后一块音频的时间
  if (document.visibilityState !== "visible") return;
  if (!why) { if (micBroken) { micBroken = false; setStatus("status.listening", "on"); } return; }
  micBroken = true;
  setStatus(why, "err", t("status.tapFix"));
  // 刚回到前台:先等系统自己恢复(unmute、上下文 resume),音轨结束了就不用等
  if (why !== "mic.ended" && performance.now() - visibleAt < MIC_GRACE) return;
  if (performance.now() - lastRestartAt > 4000) restartMic();
}, 1000);
async function restartMic() {
  if (micRestarting || !state.running) return;
  const gen = ++micGen;
  micRestarting = true; lastRestartAt = performance.now();
  try {
    recEnd(); // 流换了:旧段结束,新流上开新的一段
    cancelCapture();
    if (!(await startMic(gen)) || gen !== micGen || !state.running) return;
    lastSampleAt = performance.now();
    recBegin(stream);
    // 识别连接还开着就接着用;断了(或正在退避)就马上重连
    if (state.running && (!state.ws || state.ws.readyState > 1)) { clearTimeout(reconnectTimer); reconnectTimer = undefined; connect(); }
  } catch (e) {
    if (gen !== micGen || !state.running) return;
    console.error(e);
    setStatus("status.micCant", "err");
    if ((e as Error).name === "NotAllowedError") flash(t("flash.mic") + errText(e));
  } finally { if (gen === micGen) micRestarting = false; }
}

// ---------- 视图切换 ----------
function show(v: View): void {
  if (v === "live" && !state.curSess) v = "home";
  state.view = v; document.body.dataset.view = v;
  for (const [id, name] of [["#viewHome", "home"], ["#viewTpl", "tpl"], ["#viewLive", "live"], ["#viewCreate", "create"]]) $(id).hidden = v !== name;
  $("#toHome").hidden = v === "home"; $("#toTpl").hidden = v === "tpl";
  $("#title").textContent = v === "live" ? state.curSess!.name : v === "create" ? t(creator.editId ? "create.titleEdit" : "create.titleNew") : v === "tpl" ? t("tpl.title") : t("app");
  document.title = $("#title").textContent;
  if (v === "home") renderSessions();
  if (v === "tpl") renderHome();
  if (v === "live") { setupFileView(); showEmptyHint(); scrollNow(); }
  if (v !== "live") spkPanel(false);
  if (v === "create") renderCreator();
  store.set("view", v);
}
$("#toHome").onclick = () => show("home");
$("#toTpl").onclick = () => show("tpl");
$("#newSession").onclick = () => show("tpl");


// ---------- 文件翻译 ----------
// 浏览器内用 ffmpeg.wasm 提取音轨(边读边解,不把整个视频读进内存)→ 24 kHz 单声道 PCM → 按 FILE_SPEED 倍速送进实时转写
// 固定 gpt-transcribe + server VAD:每段都有 audio_start_ms / audio_end_ms,字幕能和视频精确对齐(以后声纹切片也靠它)
// 实测 4 倍速与 1 倍速识别结果一致,8 倍速开始丢字
const FILE_SPEED = 4, MEDIA_BASE = new Date(2000, 0, 1).getTime();
/** 文件处理任务的状态(位置、时间都是毫秒;items 按转写 item_id 记一段的起止) */
interface FileJob {
  active: boolean; phase: string; sid: string | null; pcm: Int16Array | null;
  pos: number; total: number; t0: number; from: number; ws: WebSocket | null;
  items: Record<string, { s?: number; e?: number }>; pending: number; lastEnd: number; speakFrom: number | null; lastEvt: number;
  err: string; extractPct: number; loadPct?: number;
  /** 强制断句时发 commit 的位置,按顺序对应之后的 committed 事件 */
  forcedAt: number[]; commitEnd: number | null; flushAt: number;
}
const fileJob: FileJob = { active: false, phase: "idle", sid: null, pcm: null, pos: 0, total: 0, t0: 0, from: 0, ws: null, items: {}, pending: 0, lastEnd: 0, speakFrom: null, lastEvt: 0, err: "", extractPct: 0, forcedAt: [], commitEnd: null, flushAt: 0 };
function isFileSess() { return !!(state.curSess && state.curSess.kind === "file"); }
function setLineTime(line: Line, s: number, e: number): void {
  line.ms = s; line.endMs = e; line.t = new Date(MEDIA_BASE + e);
  if (!line.el.querySelector(".tm")) line.el.prepend(el("div", { className: "tm", textContent: fmtClock(s) }));
}
async function loadLineStore() {
  for (const [kv, name] of [[idb, "IndexedDB"], [lsKV, "localStorage"]] as [KV, string][]) {
    const st = new LineStore(kv, storageFailed);
    try { await st.load(store.get("curSession", null)); state.lineStore = st; break; } catch (e) { console.warn(name + " unavailable for subtitles", e); } // 只先读当前会话,其他会话用到时再读
  }
  // 旧版存在 localStorage 的 slines.<id>:合并进新存储,写成功后再删,腾出空间。
  // 迁移后又用旧版记过字幕的话,两边都有,旧版那部分接在后面
  try {
    let changed = false;
    for (const k of Object.keys(localStorage).filter((k) => k.startsWith("jls.slines."))) {
      const id = k.slice("jls.slines.".length);
      let arr = null; try { arr = JSON.parse(localStorage.getItem(k)!); } catch {}
      await state.lineStore.ensureLoaded(id);
      const cur = state.lineStore.get(id), merged = Array.isArray(arr) ? mergeLegacy(cur, arr) : cur;
      if (merged.length !== cur.length) {
        if (!(await state.lineStore.set(id, merged))) continue;
        const ss = state.sessions.find((x) => x.id === id); if (ss) { ss.count = merged.length; changed = true; }
      }
      localStorage.removeItem(k);
    }
    if (changed) saveSessions();
  } catch (e) { console.warn("legacy subtitle migration skipped", e); }
}
let mediaLoadGen = 0, attachGen = 0;
let mediaUrl: string | null = null, pickFor: { tplId?: string; reattach?: string } | null = null;
// 先直接存 File;Safari 无痕模式等不让存 Blob 时,300 MB 以内改存 ArrayBuffer
async function storeMedia(id: string, f: File): Promise<boolean> {
  try { await idb.put(id, f); return true; } catch {}
  if (f.size > 300 * 1048576) return false;
  try { await idb.put(id, { name: f.name, type: f.type, buf: await f.arrayBuffer() }); return true; } catch { return false; }
}
async function loadMedia(id: string): Promise<File | null> {
  const v = await idb.get(id).catch(() => null);
  return v && v.buf ? new File([v.buf], v.name, { type: v.type }) : v || null;
}
function pickMedia(tplId: string): void { pickFor = { tplId }; $("#mediaFile").value = ""; $("#mediaFile").click(); }
$("#reattach").onclick = () => { pickFor = { reattach: state.curSess!.id }; $("#mediaFile").value = ""; $("#mediaFile").click(); };
// 新建文件会话(选文件、实时录音转文件共用);extra 覆盖默认字段
function newFileSession(tplId: string, f: File, extra: Partial<Session> = {}): Session {
  const ss = newSession(tplId);
  Object.assign(ss, { kind: "file", name: f.name.replace(/\.[^.]+$/, ""), file: { name: f.name, size: f.size, type: f.type, duration: 0 }, progress: 0, done: false }, extra);
  saveSessions(); return ss;
}
// 文件存进本地,切到这个会话
async function attachMedia(ss: Session, f: File): Promise<void> {
  const gen = ++attachGen;
  ss.file!.stored = await storeMedia(ss.id, f);
  if (!ss.file!.stored) flash(t("file.noStore"));
  saveSessions();
  if (gen !== attachGen || !(await switchSession(ss.id)) || gen !== attachGen) return;
  if (fileJob.active) filePause();
  mediaLoadGen++; fileGen++;
  state.mediaBlob = f; fileJob.sid = ss.id; fileJob.pcm = null; fileJob.total = fileJob.pos = 0;
  show("live");
  if (ss.done) spkAuto(ss);
}
$("#mediaFile").onchange = async () => {
  const f = $("#mediaFile").files[0]; if (!f || !pickFor) return;
  const ss = pickFor.reattach ? state.sessions.find((x) => x.id === pickFor!.reattach)! : newFileSession(pickFor.tplId!, f);
  pickFor = null;
  await attachMedia(ss, f);
};
async function setupFileView() {
  const gen = ++mediaLoadGen, on = isFileSess();
  $("#go").disabled = false;
  document.body.classList.toggle("filemode", on);
  $("#playerBox").hidden = $("#fileBar").hidden = !on;
  recUi();
  if (!on) { $("#go").textContent = t(state.running || micStarting ? "live.stop" : "live.start"); return; }
  const ss = state.curSess!;
  if (!state.mediaBlob || fileJob.sid !== ss.id) {
    state.mediaBlob = null; fileJob.sid = null; fileJob.pcm = null; fileJob.total = fileJob.pos = 0;
    $("#playerBox").hidden = true; $("#go").disabled = true;
    const blob = await loadMedia(ss.id);
    if (gen !== mediaLoadGen || state.curSess !== ss) return;
    state.mediaBlob = blob; fileJob.sid = ss.id;
    $("#go").disabled = false;
  }
  if (state.curSess !== ss) return;
  const p = $("#player");
  if (mediaUrl) URL.revokeObjectURL(mediaUrl);
  mediaUrl = state.mediaBlob ? URL.createObjectURL(state.mediaBlob) : null;
  if (mediaUrl) p.src = mediaUrl; else p.removeAttribute("src");
  $("#playerBox").classList.toggle("audio", /^audio\//.test(ss.file!.type) || /\.(mp3|m4a|wav|flac|ogg|opus|aac)$/i.test(ss.file!.name));
  $("#playerBox").hidden = !state.mediaBlob;
  $("#reattach").hidden = true; // 缺文件时主按钮就是「重新选择原文件」
  p.onloadedmetadata = () => { if (isFinite(p.duration) && !ss.file!.duration) { ss.file!.duration = p.duration * 1000; saveSessions(); fileProgress(); } };
  fileJob.phase = fileJob.active ? fileJob.phase : ss.done ? "done" : ss.progress ? "paused" : "idle";
  fileProgress();
}
// 播放时叠加当前字幕、高亮对应行
$("#player").ontimeupdate = () => {
  const ms = $("#player").currentTime * 1000;
  let cur: Line | null = null;
  for (const l of lines) { if (l.ms == null) continue; if (l.ms <= ms + 150 && ms <= l.endMs! + 400) cur = l; if (l.ms > ms + 150) break; }
  $("#ovl .ot").textContent = cur && cur.tgt ? spkPrefix(cur) + cur.tgt : ""; $("#ovl .os").textContent = cur ? cur.src : "";
  if (state.spkStopAt != null && ms >= state.spkStopAt) { state.spkStopAt = null; $("#player").pause(); }
  const prev = $("#log .row.active");
  if (cur && prev !== cur.el) { if (prev) prev.classList.remove("active"); cur.el.classList.add("active"); if (!$("#player").paused) cur.el.scrollIntoView({ block: "nearest", behavior: "smooth" }); }
  else if (!cur && prev) prev.classList.remove("active");
};
function seekTo(ms: number): void { const p = $("#player"); if (!p.src) return; state.spkStopAt = null; p.currentTime = ms / 1000; p.play().catch(() => {}); }
// extractPcm 的进度写进 fileJob,和文件翻译进度条共用
const pcmCb: ExtractCallbacks = {
  onPhase(ph) { fileJob.phase = ph; if (ph === "loading") fileJob.loadPct = 0; else fileJob.extractPct = 0; fileProgress(); },
  onLoad(p) { fileJob.loadPct = p; fileProgress(); },
  onExtract(p) { fileJob.extractPct = p; fileProgress(); },
};
// 按说话人断句时停顿 0.3 秒就断句(快速接话时换人处更容易断开),识别费用不变
function fileConfig() {
  const keep: [string, number] = [cfg.asrModel, cfg.silence]; cfg.asrModel = "gpt-transcribe"; cfg.silence = Math.min(cfg.silence, 300); // 短停顿就断句,便于区分说话人
  const c = sessionConfig(); [cfg.asrModel, cfg.silence] = keep; return c;
}
async function fileStart() {
  const ss = state.curSess!;
  applySettings();
  if (fileJob.sid !== ss.id) return; // this session is still loading its own media
  const blob = state.mediaBlob;
  if (!blob) { $("#reattach").click(); return; }
  if (ss.done && !$("#go").dataset.armed) { // 重新处理会清空字幕:先确认
    $("#go").dataset.armed = "1"; $("#go").textContent = t("file.redoSure");
    setTimeout(() => { delete $("#go").dataset.armed; setGoFile(); }, 3000); return;
  }
  delete $("#go").dataset.armed;
  if (ss.done) { // 重新处理:清空字幕从头来
    cancelSave(); bumpGen(sessKey()); lines.length = 0; history.length = 0; queue.length = 0; state.nextId = 0;
    $("#log").replaceChildren(); state.lineStore.set(sessKey(), null); ss.progress = 0; ss.done = false; ss.count = 0; saveSessions(); setMemo([]);
  }
  fileJob.active = true; fileJob.err = ""; setGoFile(); setStatus("status.processing", "on"); keepAwake();
  const gen = ++fileGen, current = () => gen === fileGen && fileJob.active && state.curSess === ss && state.mediaBlob === blob && fileJob.sid === ss.id;
  try {
    if (!fileJob.pcm) {
      const pcm = await extractPcm(blob, {
        onPhase: (p) => { if (current()) pcmCb.onPhase(p); },
        onLoad: (p) => { if (current()) pcmCb.onLoad(p); },
        onExtract: (p) => { if (current()) pcmCb.onExtract(p); },
      });
      if (!current()) return;
      fileJob.pcm = pcm;
    }
  } catch (e) { if (!current()) return; console.error(e); fileJob.active = false; fileJob.phase = "error"; fileJob.err = errText(e); setGoFile(); fileProgress(); setStatus("status.paused", "err"); return; }
  if (!current()) return;
  fileJob.total = fileJob.pcm!.length / 24; ss.file!.duration = fileJob.total; saveSessions();
  fileJob.from = fileJob.pos = Math.min(ss.progress || 0, fileJob.total); fileJob.items = {}; fileJob.pending = 0; fileJob.forcedAt = []; fileJob.commitEnd = null; fileJob.lastEnd = fileJob.from; fileJob.speakFrom = null; fileJob.phase = "run";
  fileConnect(ss);
}
let fileGen = 0; // 同 asrGen:暂停后马上继续时,上一次还没拿到的令牌作废
function fileConnect(ss: Session): void {
  const J = fileJob, c = fileConfig(), g = ++fileGen, stale = () => g !== fileGen || !J.active || state.curSess !== ss;
  api.openAsr("gpt-transcribe", c).then((ws2) => { // 文件固定用 gpt-transcribe(见 fileConfig)
    if (stale()) { ws2.close(); return; }
    fileBind(ws2, ss, c);
  }, (e) => {
    if (stale()) return;
    const pause = (msg: string) => { J.err = msg; filePause(true); };
    asrFail(e, () => pause(t("status.reconnect")), pause);
  });
}
function fileBind(ws2: WebSocket, ss: Session, c: ReturnType<typeof fileConfig>): void {
  const J = fileJob, off = J.from; // 转写会话里的 audio_*_ms 从本次连接开始送的第一帧算起
  J.ws = ws2;
  ws2.onopen = () => { api.updateAsr(ws2, c); J.t0 = performance.now(); J.lastEvt = performance.now(); filePump(ws2, ss); };
  ws2.onmessage = (ev) => {
    if (J.ws !== ws2 || !J.active || state.curSess !== ss) return;
    let m: any; try { m = JSON.parse(ev.data); } catch { return; } // 服务端事件的 JSON
    J.lastEvt = performance.now();
    if (m.type === "input_audio_buffer.speech_started") { (J.items[m.item_id] ||= {}).s = off + m.audio_start_ms; J.speakFrom = off + m.audio_start_ms; J.pending++; }
    else if (m.type === "input_audio_buffer.speech_stopped") { (J.items[m.item_id] ||= {}).e = off + m.audio_end_ms; J.speakFrom = null; }
    else if (m.type === "input_audio_buffer.committed") {
      // 强制断句的段没有 speech_stopped:结束时间用发 commit 时的位置;紧接着的下一段从这里开始
      const it = (J.items[m.item_id] ||= {});
      if (it.s == null) { it.s = J.commitEnd ?? J.lastEnd; J.pending++; }
      if (it.e == null) it.e = J.forcedAt.shift() ?? J.pos;
      J.commitEnd = it.e;
    }
    else if (m.type === "conversation.item.input_audio_transcription.delta") { $("#partial").textContent = (($("#partial").textContent || "") + (m.delta || "")).slice(-120); }
    else if (m.type === "conversation.item.input_audio_transcription.completed") {
      const it = J.items[m.item_id] || {}; delete J.items[m.item_id]; J.pending = Math.max(0, J.pending - 1);
      const s0 = it.s ?? J.lastEnd, e0 = Math.max(s0 + 300, it.e ?? J.pos);
      J.lastEnd = e0; $("#partial").textContent = "";
      emitTimed((m.transcript || "").trim(), s0, e0);
      if (state.curSess === ss) { ss.progress = Math.max(ss.progress || 0, e0); saveSessions(); }
    } else if (m.type === "error") {
      const msg = (m.error && (m.error.message || m.error.code)) || "?";
      console.error(m); diag.err++; showLat();
      if (/api key|auth|unauthorized|invalid_api_key/i.test(msg)) { J.err = t("status.authBad"); filePause(true); }
    }
    fileProgress();
  };
  ws2.onclose = () => { if (J.ws === ws2 && J.active && J.phase !== "finish") { J.err = t("status.reconnect"); filePause(true); } };
}
// 按 FILE_SPEED 倍速、每 100 ms 一帧送音频;一句超过「单句最长时长」就强制断句;送完后等最后几段识别和翻译收尾
function filePump(ws2: WebSocket, ss: Session): void {
  const J = fileJob, CHUNK_MS = 100, N = 2400;
  const tick = () => {
    if (!J.active || J.ws !== ws2 || ws2.readyState !== 1) return;
    // Never catch up by flooding the socket after a stalled/backgrounded tick.
    // Keep file audio in order and resume from the same cursor when the send queue drains.
    const target = Math.min(J.total, J.from + (performance.now() - J.t0) * FILE_SPEED, J.pos + CHUNK_MS * FILE_SPEED);
    const maxBuffered = 128 * 1024;
    while (J.pos < target && ws2.bufferedAmount < maxBuffered) {
      const i = Math.round(J.pos * 24), chunk = J.pcm!.subarray(i, Math.min(i + N, J.pcm!.length));
      if (!chunk.length) { J.pos = J.total; break; }
      ws2.send(JSON.stringify({ type: "input_audio_buffer.append", audio: toBase64(chunk) }));
      J.pos += CHUNK_MS; addAsrCost(CHUNK_MS / 1000, "gpt-transcribe");
      if (J.speakFrom != null && J.pos - J.speakFrom > cfg.maxTurn * 1000) { ws2.send(JSON.stringify({ type: "input_audio_buffer.commit" })); J.forcedAt.push(J.pos); J.speakFrom = J.pos; }
    }
    if (J.pos >= J.total) {
      if (J.phase === "run") { J.phase = "flush"; if (J.speakFrom != null) { ws2.send(JSON.stringify({ type: "input_audio_buffer.commit" })); J.forcedAt.push(J.pos); } J.flushAt = performance.now(); }
      const quiet = performance.now() - J.lastEvt > 4000;
      if ((J.pending === 0 && quiet || performance.now() - J.flushAt > 60000) && !queue.length && !state.translating) return fileFinish(ss);
    }
    fileProgress();
    setTimeout(tick, CHUNK_MS);
  };
  tick();
}
function emitTimed(text: string, s: number, e: number): void {
  if (!text || !/[^\s。、！？!?,.，「」『』()（）…]/.test(text)) return;
  // 一段里有几句就拆开,时间按字数比例分
  for (const p of splitTimed(text, s, e, ["ja", "zh"].includes(cfg.tpl.source))) {
    diag.asr++; const line = addLine(++state.nextId, p.text); setLineTime(line, Math.round(p.s), Math.round(p.e)); queue.push(line);
    const j = lines.findIndex((l) => l !== line && l.ms != null && l.ms > line.ms!);
    if (j >= 0) { lines.splice(lines.indexOf(line), 1); lines.splice(j, 0, line); line.el.classList.remove("recent"); lines[j + 1].el.before(line.el); markRecent(); }
  }
  pumpTranslate(); showLat(); saveLines();
}
function fileFinish(ss: Session): void {
  const J = fileJob;
  J.active = false; J.phase = "done"; try { J.ws && J.ws.close(); } catch {} J.ws = null;
  ss.done = true; ss.progress = J.total; saveSessions();
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  setGoFile(); setStatus("status.done", "on"); fileProgress();
  flushLines(); cost.flush();
  spkAfterFile(ss); // 开着说话人识别:自动识别;之前识别过:先按已有声纹结果标注新字幕,GPT 判定重做
}
function filePause(isErr?: boolean): void {
  fileGen++;
  const J = fileJob;
  J.active = false; try { J.ws && J.ws.close(); } catch {} J.ws = null;
  J.phase = isErr ? "error" : "paused";
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  setGoFile(); setStatus(isErr ? "status.paused" : "status.paused", isErr ? "err" : "warn"); fileProgress();
  flushLines(); cost.flush(); // 文件会话的「停止」
}
function setGoFile() {
  if (!isFileSess()) return;
  const ss = state.curSess!, g = $("#go");
  if (g.dataset.armed) return;
  g.textContent = t(fileJob.active ? "file.pause" : !state.mediaBlob ? "file.reattach" : ss.done ? "file.redo" : ss.progress ? "file.resume" : "file.start");
  g.classList.toggle("stop", fileJob.active);
  g.classList.toggle("redo", !fileJob.active && !!ss.done);
}
function fileProgress() {
  if (!isFileSess()) return;
  const ss = state.curSess!, J = fileJob, total = J.total || (ss.file && ss.file.duration) || 0;
  const done = lines.filter((l) => l.done).length, n = lines.length, pos = J.active ? J.pos : ss.progress || 0;
  let pct = total ? pos / total : 0, txt: string;
  const fill = $("#pfill"); fill.classList.toggle("busy", J.phase === "flush");
  if (J.phase === "loading") { txt = t("file.loading", { pct: Math.round((J.loadPct || 0) * 100) }); pct = J.loadPct || 0; }
  else if (J.phase === "extract") { txt = t("file.extract", { pct: Math.round(J.extractPct * 100) }); pct = J.extractPct; }
  else if (J.phase === "run") { const left = (total - pos) / FILE_SPEED + (n - done) * 400; txt = t("file.run", { pct: Math.round(pct * 100), pos: fmtClock(pos), total: fmtClock(total), speed: FILE_SPEED, eta: fmtClock(left), done, n }); }
  else if (J.phase === "flush") { txt = t("file.flush", { done, n }); pct = 1; }
  else if ((J.phase === "done" || ss.done) && spkRunning() && spkNow.msg) { txt = t("file.spk", { m: spkNow.msg }); pct = spkNow.p == null ? 1 : spkNow.p; fill.classList.toggle("busy", spkNow.p == null); }
  else if (J.phase === "done" || ss.done) { txt = t("file.done", { total: fmtClock(total), n }); pct = 1; }
  else if (J.phase === "error") txt = t("file.err", { m: J.err || "?" });
  else if (!state.mediaBlob) txt = t("file.missing");
  else if (ss.progress) txt = t("file.paused", { pos: fmtClock(pos), total: fmtClock(total), n });
  else txt = t("file.idle", { total: total ? fmtClock(total) : "—", speed: FILE_SPEED });
  fill.style.width = Math.round(Math.min(1, pct) * 1000) / 10 + "%";
  $("#pinfo").textContent = txt;
  $("#expSrt").hidden = $("#expVtt").hidden = !lines.some((l) => l.ms != null && l.done);
  setGoFile();
}
const makeSubs = (kind: "srt" | "vtt") => subtitleFile(kind, lines, $("#showSrc").checked, spkPrefix);
$("#expSrt").onclick = () => download(fileName(state.curSess!.name) + ".srt", makeSubs("srt"), "application/x-subrip");
$("#expVtt").onclick = () => download(fileName(state.curSess!.name) + ".vtt", makeSubs("vtt"), "text/vtt");


// ---------- 说话人识别(在 speaker-ui.ts) ----------
initSpeaker({ sget, sset, fileJob, pcmCb, fileProgress, isFileSess, seekTo, saveLines, getTemplate, putTemplate, applySettings, addMtCost, openSettings, onToggle: liveSpkToggle });
initLiveSpk({ saveLines, getTemplate, putTemplate, isFileSess, onStats: showLat });

// ---------- 模板列表 ----------
function renderHome() {
  const list = $("#tplList");
  const all = allTemplates();
  list.replaceChildren(...(all.length ? [] : [el("div", { className: "hint i-info", textContent: t("home.empty") })]));
  for (const tp of all) {
    const g = parseGlossary(tp.glossary);
    const h = el("h3", { textContent: tp.name });
    if (api.caps.serverTemplates) h.append(el("span", { className: "tag scope", textContent: t(tp.scope === "server" ? "card.server" : "card.local") }));
    if (state.curSess && state.curSess.tplId === tp.id) h.append(el("span", { className: "tag", textContent: t("card.current") }));
    const btn = (key: string, fn: () => void, primary: boolean, icon: string) => el("button", { className: "btn" + (primary ? " primary" : "") + " i-" + icon, textContent: t(key), onclick: fn });
    const btns = el("div", { className: "btns" },
      btn("card.open", () => { newSession(tp.id); show("live"); }, true, "play"),
      btn("card.file", () => pickMedia(tp.id), false, "film"),
      btn("card.edit", () => openCreator(tp), false, "edit"),
      btn("card.dup", () => { putTemplate({ ...tp, id: newId(), name: tp.name + t("card.copy") }); renderHome(); }, false, "copy"),
      btn("card.export", () => exportTemplate(tp), false, "download"));
    const del: HTMLButtonElement = btn("card.del", () => {
      if (!del.dataset.armed) { del.dataset.armed = "1"; del.textContent = t("confirm.again"); setTimeout(() => { delete del.dataset.armed; del.textContent = t("card.del"); }, 3000); return; }
      removeTemplate(tp.id); renderHome();
    }, false, "trash");
    btns.append(del);
    list.append(el("div", { className: "card" + (state.curSess && state.curSess.tplId === tp.id ? " current" : "") },
      h, el("div", { className: "meta", textContent: t("card.meta", { src: srcName(tp.source), tgt: tgtName(tp.target), p: g.people.length, n: g.terms.length }) }),
      tp.description ? el("div", { className: "meta desc", textContent: tp.description.slice(0, 120) + (tp.description.length > 120 ? "…" : "") }) : null, btns));
  }
}
function exportTemplate(tp: Template): void {
  const { id, name, source, target, description, style, asrPrompt, spkNotes, glossary, voices } = tp;
  download((name || "template").replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 60) + ".json",
    JSON.stringify({ format: "tsuji-template", version: 1, template: { id, name, source, target, description, style, asrPrompt, spkNotes, glossary, ...(voices ? { voices } : {}) } }, null, 2), "application/json");
}
$("#importTpl").onclick = () => $("#importFile").click();
/** 补回删掉的示例模板(改过的不动) */
async function restoreExamples(): Promise<void> {
  if (api.caps.serverTemplates) { srvGen++; setSrvTemplates((await api.restoreExamples()).map((x) => ({ ...x, scope: "server" }))); }
  else addLocalExamples(true);
  if (state.view === "tpl") renderHome();
}
/** 设置里的「重置到初始设置」:设置项回到默认(界面语言、麦克风、创建模板的模型、新会话的默认设置和当前会话的设置),补回示例模板。
 *  自己的模板、会话、字幕、其他会话的设置和费用记录都不动。点两次才执行 */
$("#resetAll").onclick = async () => {
  const b = $("#resetAll");
  if (!b.dataset.armed) { b.dataset.armed = "1"; b.textContent = t("confirm.again"); setTimeout(() => { delete b.dataset.armed; b.textContent = t("set.resetAll"); }, 3000); return; }
  delete b.dataset.armed;
  for (const k of ["uiLang", "micId", "ctModel", "showDiag"]) store.set(k, null);
  cfg.micId = "";
  state.sessDefaults = {}; store.set("sessDefaults", JSON.stringify({}));
  if (state.curSess) { state.curSess.settings = {}; saveSessions(); }
  loadSettings();
  $("#uiLang").value = /^zh/i.test(navigator.language || "") ? "zh" : "en";
  $("#uiLang").onchange!(new Event("change")); // 换界面语言并刷新所有文字
  if (state.running) restartMic(); // 换回系统默认麦克风
  try { await restoreExamples(); } catch (e) { console.error(e); flash(t("flash.resetFail") + errText(e)); return; }
  flashBtn(b, t("set.resetDone"));
};
$("#importFile").onchange = async (e: Event) => {
  const input = e.target as HTMLInputElement, f = input.files![0]; input.value = "";
  if (!f) return;
  try {
    const d = JSON.parse(await f.text()), tp = d.template || d;
    if (!tp.name || typeof tp.glossary !== "string") throw new Error();
    putTemplate({ ...tp, scope: tp.scope === "server" || d.scope === "server" ? "server" : "local", id: getTemplate(tp.id) ? newId() : tp.id || newId(), source: LANGS[tp.source] ? tp.source : "auto", target: TARGETS[tp.target] ? tp.target : "zh-Hans" });
    renderHome();
  } catch { alert(t("home.importFail")); }
};
$("#newTpl").onclick = () => openCreator(null);
$("#blankStart").onclick = () => { newSession(BLANK_ID); show("live"); };

// ---------- 创建 / 编辑模板(和 GPT 对话) ----------
initCreator({ show, newSession, putTemplate, newId, applySettings, addMtCost });

// ---------- 设置面板 ----------
function openSettings() { showCost(); listMics(); $("#settings").hidden = false; }
// 麦克风列表:授权前浏览器不给设备名,只能显示「麦克风 1/2…」
async function listMics() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  let devs: MediaDeviceInfo[] = [];
  try { devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput" && d.deviceId && !["default", "communications"].includes(d.deviceId)); } catch {}
  const sel = $("#micDev"), cur = store.get("micId", "");
  sel.replaceChildren(el("option", { value: "", textContent: t("opt.micDefault") }), ...devs.map((d, i) => el("option", { value: d.deviceId, textContent: d.label || t("opt.micN", { n: i + 1 }) })));
  if (cur && !devs.some((d) => d.deviceId === cur)) sel.append(el("option", { value: cur, textContent: t("opt.micMissing") }));
  sel.value = cur;
  $("#micDevHint").textContent = t(devs.length && devs.every((d) => d.label) ? "set.micDevHint" : "set.micDevNoLabel");
}
$("#micDev").onchange = () => { store.set("micId", $("#micDev").value || null); cfg.micId = $("#micDev").value; if (state.running) restartMic(); };
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener("devicechange", listMics);
$("#openSettings").onclick = openSettings;
$("#closeSettings").onclick = () => {
  applySettings();
  // 语言只改当前会话,不动模板
  if (state.curSess && ($("#srcLang").value !== state.curSess.source || $("#tgtLang").value !== state.curSess.target)) { state.curSess.source = $("#srcLang").value; state.curSess.target = $("#tgtLang").value; saveSessions(); refreshTemplate(); }
  $("#settings").hidden = true;
  if (state.running && state.ws && state.ws.readyState === 1) api.updateAsr(state.ws, sessionConfig());
  if (state.view === "home") renderSessions();
  if (state.view === "tpl") renderHome();
  if (state.view === "live") showEmptyHint();
};
$("#uiLang").onchange = () => {
  setUiLang($("#uiLang").value); store.set("uiLang", getUiLang());
  applyI18n(); applySettings(); listMics(); setStatus(statusKey, statusKind, statusExtra); setFollow(follow); showLat();
  $("#go").textContent = t(state.running || micStarting ? "live.stop" : "live.start");
  recUi(); refreshTemplate(); if (state.view === "home") renderSessions(); if (state.view === "tpl") renderHome();
};
["#asrModel", "#mtModel", "#ctModel"].forEach((s) => $(s).addEventListener("change", showModelHints));
$("#editCurTpl").onclick = () => { $("#settings").hidden = true; openCreator(sessTemplate(state.curSess) || cfg.tpl); };
["#showSrc", "#tgtSize"].forEach((s) => $(s).addEventListener("input", applySettings));
$("#showDiag").addEventListener("input", () => { applySettings(); showLat(); });
["#maxGain", "#agcTarget", "#vad", "#silence", "#prefix", "#maxTurn", "#gain"].forEach((s) => $(s).addEventListener("input", applySettings));
// 不放进 applySettings:启动时它比 tap 的声明先跑
["#maxGain", "#agcTarget", "#gain"].forEach((s) => $(s).addEventListener("input", sendGain));
$("#resetAudio").onclick = () => { for (const [id, d] of Object.entries(AUDIO_DEFAULTS)) { const e = $("#" + id); if (e.type === "checkbox") e.checked = d; else e.value = d; } applySettings(); sendGain(); };

function transcriptText() {
  return lines.filter((l) => l.src || l.tgt).map((l) => `[${l.ms != null ? fmtClock(l.ms) : l.t.toTimeString().slice(0, 8)}] ${l.ms != null ? "" : liveSpkPrefix(l)}${l.tgt}\n           ${l.src}`).join("\n");
}
$("#copyAll").onclick = async (e: MouseEvent) => {
  const b = e.target as HTMLElement;
  try { await navigator.clipboard.writeText(transcriptText()); flashBtn(b, t("rec.copied")); }
  catch { flashBtn(b, t("rec.copyFail")); }
};
$("#saveAll").onclick = () => download(fileName(state.curSess ? state.curSess.name : cfg.tpl.name) + ".txt", transcriptText());
$("#memoClear").onclick = (e: MouseEvent) => { setMemo([]); flashBtn(e.target as HTMLElement, t("rec.memoCleared")); };
$("#resetCost").onclick = (e: MouseEvent) => { cost.asr = cost.mt = 0; cost.save(); showLat(); flashBtn(e.target as HTMLElement, t("rec.costCleared")); };
let clearArmed = false;
$("#clearAll").onclick = (e: MouseEvent) => {
  const b = e.target as HTMLElement;
  if (!clearArmed) { clearArmed = true; b.textContent = t("confirm.again"); setTimeout(() => { clearArmed = false; b.textContent = t("rec.clear"); }, 3000); return; }
  lines.length = 0; history.length = 0; $("#log").replaceChildren(); clearArmed = false; b.textContent = t("rec.clear"); setMemo([]);
  cancelSave(); bumpGen(sessKey()); state.lineStore.set(sessKey(), null); if (state.curSess) { state.curSess.count = 0; delete state.curSess.gaps; saveSessions(); } showEmptyHint();
  liveSpkClear();
};
// 摘要:服务器分段、合并(超长时按行切成几段先写笔记),进度经 SSE 推回来
async function makeRecap(rows: string[], onStep: (msg: string) => void): Promise<string> {
  for await (const ev of api.recap({ model: cfg.ctModel, tpl: tplText(), rows })) {
    if (ev.type === "step") onStep(ev.kind === "part" ? t("rec.recapPart", { i: ev.i, n: ev.n }) : t("rec.recapMerge", { n: ev.n }));
    else if (ev.type === "error") throw new Error(ev.error);
    else if (ev.type === "done") { for (const u of ev.usage || []) addMtCost(u.model || cfg.ctModel, u.usage); return ev.text; }
  }
  throw new Error("stream ended early");
}
$("#recap").onclick = async (e: MouseEvent) => {
  const b = e.target as HTMLButtonElement;
  applySettings();
  const rows = lines.filter((l) => l.src).map((l) => `${l.ms != null ? fmtClock(l.ms) : l.t.toTimeString().slice(0, 5)} | ${l.src} | ${l.tgt}`); // 文件会话用视频内时间
  if (!rows.length) { $("#recapOut").textContent = t("rec.recapEmpty"); return; }
  b.disabled = true; $("#recapOut").textContent = t("rec.recapBusy");
  try { $("#recapOut").textContent = await makeRecap(rows, (m) => ($("#recapOut").textContent = m)); }
  catch (err) { console.error(err); $("#recapOut").textContent = t("rec.recapFail") + errText(err); }
  b.disabled = false;
};

// ---------- 启动 ----------
// init* 必须在下面第一个 await 之前调用:在那之前模块代码同步执行,点击等事件回调插不进来,不会用到还没注入依赖的模块
initSessions({ AUDIO_DEFAULTS, blankTemplate, allTemplates, getTemplate, loadSettings, stop, startingMic: () => micStarting, fileJob, filePause, flushLines, restoreLines, liveSpkSession, loadMemo, spkPanel, history, queue, sessionConfig, bumpGen, show });
// 录音转文件会话:同一模板、同样的语言
initRecord({ saveSessions, getStream: () => stream, audioNow: () => liveAudio.now(), openSession: (id) => void switchSession(id).then((ok) => ok && show("live")), toFileSession: async (live, f) => { const ss = newFileSession(live.tplId, f, { source: live.source, target: live.target, fromLive: live.id }); await attachMedia(ss, f); return ss; } });
initTranslate({ queue, history, sessKey, curGen, renderLine, addMtCost, lat, mtHist, diag, showLat });
// 旧版(单一节目,subs.html)的字幕记录复制到内置模板下。旧版页面和这里同源、共用存储,所以只复制不删除
if (store.get("lines", null) && !store.get("lines.hoooope-2026", null)) store.set("lines.hoooope-2026", store.get("lines", null));
buildTicks();
applyI18n();
// 服务器的模型列表和模板:不等,到了再刷新;取不到就用页面里的默认选项和本机缓存
api.setLoginHandler(showLogin);
$("#loginForm").onsubmit = async (e: Event) => {
  e.preventDefault();
  const b = $("#loginGo"), name = $("#loginName").value.trim();
  b.disabled = true; b.textContent = t("login.busy");
  try {
    invalidateServerWrites();
    await api.login($("#loginPw").value, name || undefined);
    store.set("loginName", name || null); $("#loginPw").value = ""; $("#login").hidden = true;
    await loadConfig();
  } catch (err) {
    $("#loginErr").textContent = (err as api.ApiError).status === 401 ? t("login.bad") : t("login.fail") + errText(err); $("#loginErr").hidden = false;
  } finally { b.disabled = false; b.textContent = t("login.go"); }
};
// 退出:服务器模板按名字存,本机缓存也清掉;刷新后 /config 401,弹登录框
$("#logout").onclick = async () => {
  if (state.running || micStarting) stop();
  invalidateServerWrites();
  await api.logout().catch((e) => console.warn(e));
  store.set("srvTemplates", null); store.set("srvCaps", null); location.reload();
};
$("#srvRetry").onclick = () => void loadConfig();
void loadConfig();
await loadLineStore();
migrateToSessions();
useSession(store.get("curSession", null));
setFollow(true);
setStatus("status.idle");
showLat();
show(["home", "tpl", "live", "create"].includes(store.get("view", "")) ? store.get("view", "") as View : "home");
// 收音中离开页面先确认(iOS 不一定弹,字幕反正已存本地)
window.addEventListener("beforeunload", (e) => { if (state.running) { e.preventDefault(); e.returnValue = ""; } });
// 切到后台 / 关页面前把防抖中的字幕写掉(iOS 回收后台标签页时不一定有 beforeunload)
window.addEventListener("pagehide", () => { flushLines(); cost.flush(); });
document.addEventListener("visibilitychange", () => { if (document.hidden) { flushLines(); cost.flush(); } else if (scrollRaf) scrollNow(); });
// 给端到端测试用的观察口(模块作用域里的状态外面看不到)
Object.assign(window, { __t: { get lines() { return lines; }, flush: () => (flushLines(), lastWrite), get spk() { return state.spk; }, liveAudio, concatAudio, spkEngine, lspk: liveSpkDebug, liveSpk, transcriptText, setPickFor: (v: typeof pickFor) => (pickFor = v), subtitleFile, fileConfig, sessionConfig, makeRecap } });
