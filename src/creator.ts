// ---------- 创建 / 编辑模板(和 GPT 对话) ----------
import { store } from "./storage";
import { getUiLang, t } from "./i18n";
import { parseGlossary, glossaryText, type GlossEntry } from "./glossary";
import { readResponseStream, partialJsonString } from "./sse";
import { WEB_SEARCH_PER_CALL, type Usage } from "./cost";
import { state, cfg, type Template, type View } from "./state";
import * as api from "./api";
import { errText } from "./errors";
import { $, el, flashBtn } from "./dom";

/** 草稿 = 模板里可编辑的字段(没有 id / voices) */
export interface Draft { name: string; source: string; target: string; description: string; style: string; asrPrompt: string; spkNotes?: string; glossary: string }
/** 对话里的一条:note 是界面提示,不发给 GPT */
export interface CreatorMsg { role: "user" | "ai" | "note"; text: string; files?: string[] }
/** scope:保存到服务器还是只存本机(内置模板的修改只存本机) */
export interface Creator { editId: string | null; draft: Draft | null; msgs: CreatorMsg[]; scope?: "server" | "local"; pending?: { id: string; model: string; startedAt: number } }

/** 留在 main.ts(模板、会话、设置、费用)的函数,启动时注入 */
export interface CreatorDeps {
  show: (v: View) => void;
  newSession: (tplId: string) => void;
  putTemplate: (tp: Template) => boolean | Promise<boolean>;
  newId: () => string;
  applySettings: () => void;
  addMtCost: (model: string, u: Usage | undefined, extra?: number) => void;
}
let deps: CreatorDeps;

// creator = { editId, draft: 模板字段, msgs: [{role, text}] };存本地,刷新不丢。每轮请求带上最近 CREATOR_TURNS 轮对话和当前草稿
const CREATOR_TURNS = 10;
export let creator: Creator = store.json("creator", null) || { editId: null, draft: null, msgs: [] };
let creatorBusy = false, glossTextMode = false;
const savingCreators = new WeakSet<Creator>();
let activeTurn: AbortController | null = null;
function cancelTurn() { activeTurn?.abort(); activeTurn = null; }
function saveCreator() { store.set("creator", JSON.stringify(creator)); }
function blankDraft(): Draft { return { name: "", source: "ja", target: getUiLang() === "zh" ? "zh-Hans" : "en", description: "", style: "", asrPrompt: "", spkNotes: "", glossary: "" }; }
/** 打开创建页:tp 为 null 时新建,否则编辑该模板(从模板列表和设置面板调用) */
export function openCreator(tp: Template | null): void {
  cancelTurn();
  const d = tp ? { name: tp.name, source: tp.source, target: tp.target, description: tp.description || "", style: tp.style || "", asrPrompt: tp.asrPrompt || "", spkNotes: tp.spkNotes || "", glossary: tp.glossary || "" } : blankDraft();
  creator = { editId: tp ? tp.id : null, scope: tp ? tp.scope || "local" : "server", draft: d, msgs: [{ role: "note", text: tp ? t("create.welcomeEdit", { name: tp.name }) : t("create.welcome") }] };
  creatorBusy = false;
  attachments = []; renderAttachments();
  saveCreator(); glossTextMode = false; setTab("chat"); deps.show("create");
}
function setTab(tab: "chat" | "draft") { $("#panes").dataset.tab = tab; $("#tabChat").classList.toggle("on", tab === "chat"); $("#tabDraft").classList.toggle("on", tab === "draft"); }
function linkify(text: string) {
  const frag = document.createDocumentFragment();
  // 把 [标题](链接) 和裸链接变成可点的链接,其余按纯文本
  const re = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s)）」\]]+)/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    frag.append(text.slice(last, m.index));
    const href = m[2] || m[3];
    frag.append(el("a", { href, target: "_blank", rel: "noopener", textContent: m[1] || href }));
    last = re.lastIndex;
  }
  frag.append(text.slice(last));
  return frag;
}
function renderChat() {
  const log = $("#chatLog");
  log.replaceChildren(...creator.msgs.map((m) => { const b = el("div", { className: "msg " + m.role }); b.append(linkify(m.text.replace(/\*\*(.+?)\*\*/g, "$1")));
    if (m.files && m.files.length) b.append(el("div", { className: "files" }, ...m.files.map((n) => el("span", { textContent: n }))));
    return b; }));
  if (creatorBusy) log.append(el("div", { className: "msg ai", id: "liveReply", hidden: true }), el("div", { className: "msg note", id: "thinking", textContent: t("create.thinking", { st: t("create.stStart"), s: 0 }) }));
  log.scrollTop = log.scrollHeight;
  $("#chatSend").disabled = creatorBusy; $("#chatAttach").disabled = creatorBusy;
}
function renderDraft() {
  const d = creator.draft!;
  $("#dSave").disabled = $("#dSaveStart").disabled = savingCreators.has(creator);
  $("#dName").value = d.name; $("#dSource").value = d.source; $("#dTarget").value = d.target;
  $("#dServer").checked = creatorScope() === "server"; $("#dServerBox").hidden = !api.caps.serverTemplates; // 部署没有服务器模板时全存本机
  $("#dDesc").value = d.description; $("#dStyle").value = d.style; $("#dAsr").value = d.asrPrompt; $("#dSpkNotes").value = d.spkNotes || ""; $("#dGlossText").value = d.glossary;
  renderGlossTable();
}
function renderGlossTable() {
  const g = parseGlossary(creator.draft!.glossary);
  $("#gTitle").textContent = t("draft.gloss", { p: g.people.length, n: g.terms.length });
  $("#tabDraft").textContent = t("create.tabDraft", { n: g.people.length + g.terms.length });
  const tr = (e: GlossEntry, sp: boolean) => el("tr", {}, el("td", {}, e.src, sp ? el("span", { className: "tag", textContent: t("draft.speaker") }) : null), el("td", { textContent: e.reading }), el("td", { textContent: e.tgt }), el("td", { textContent: e.notes }));
  $("#gBody").replaceChildren(...g.people.map((e) => tr(e, true)), ...g.terms.map((e) => tr(e, false)));
  $("#gTableBox").hidden = glossTextMode; $("#dGlossText").hidden = !glossTextMode;
  $("#gToggle").textContent = t(glossTextMode ? "draft.viewTable" : "draft.editText");
}
/** 没记 scope 的旧草稿:编辑已有模板按它现在的位置,新建默认存服务器 */
function creatorScope(): "server" | "local" { return !api.caps.serverTemplates ? "local" : creator.scope || (creator.editId ? "local" : "server"); }
/** show("create") 时调用 */
export function renderCreator(): void {
  if (!creator.draft) creator.draft = blankDraft();
  renderChat(); renderDraft();
  if (creator.pending && !creatorBusy) {
    deps.applySettings();
    if (Date.now() - creator.pending.startedAt > 3600_000) {
      delete creator.pending; saveCreator();
    } else if (!api.caps.creatorResume) { // 服务器不能续读:刷新前没跑完的这一轮丢了,请用户重发
      delete creator.pending; creator.msgs.push({ role: "note", text: t("create.lost") }); saveCreator(); renderChat();
    } else {
      void runTurn({ body: null, model: creator.pending.model, jobId: creator.pending.id, files: [], startedAt: creator.pending.startedAt, startedOnServer: true, initStatus: t("create.stResume") });
    }
  }
}
function draftForGPT() {
  const d = creator.draft!, g = parseGlossary(d.glossary);
  const ent = (e: GlossEntry) => ({ text: e.src, reading: e.reading, translation: e.tgt, notes: e.notes });
  return { name: d.name, source: d.source, target: d.target, description: d.description, style: d.style, asrPrompt: d.asrPrompt, spkNotes: d.spkNotes || "", speakers: g.people.map(ent), terms: g.terms.map(ent) };
}
// 附件:课件、论文等随本轮消息发给服务器(再转给 Responses API)(PDF/Office 用 input_file,图片用 input_image,纯文本直接读出)
const ATTACH_MAX_MB = 40;
let attachments: { name: string; size: number; part: api.AttachPart }[] = []; // {name, size, part}
const TEXT_EXT = /\.(txt|md|csv|srt|vtt|tex|html|json)$/i;
function readFile(f: File, asText: boolean) {
  return new Promise<string>((ok, bad) => { const r = new FileReader(); r.onload = () => ok(r.result as string); r.onerror = () => bad(r.error); asText ? r.readAsText(f) : r.readAsDataURL(f); });
}
async function addAttachments(files: File[]) {
  for (const f of files) {
    const total = attachments.reduce((a, x) => a + x.size, 0) + f.size;
    if (total > ATTACH_MAX_MB * 1048576) { creator.msgs.push({ role: "note", text: t("create.attachTooBig", { m: ATTACH_MAX_MB }) }); renderChat(); break; }
    try {
      let part: api.AttachPart;
      if (TEXT_EXT.test(f.name)) part = { type: "input_text", text: `File: ${f.name}\n\n${await readFile(f, true)}` };
      else if (f.type.startsWith("image/")) part = { type: "input_image", image_url: await readFile(f, false) };
      else part = { type: "input_file", filename: f.name, file_data: await readFile(f, false) };
      attachments.push({ name: f.name, size: f.size, part });
    } catch { creator.msgs.push({ role: "note", text: t("create.attachRead", { name: f.name }) }); renderChat(); }
  }
  renderAttachments();
}
function renderAttachments() {
  $("#attachList").replaceChildren(...attachments.map((a, i) => el("span", { className: "fileChip", title: a.name },
    el("span", { textContent: a.name }),
    el("button", { textContent: "×", title: t("create.attachRemove"), ariaLabel: t("create.attachRemove"), onclick: () => { attachments.splice(i, 1); renderAttachments(); } }))));
}
function newJobId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, "");
  let s = "";
  while (s.length < 24) s += Math.random().toString(36).slice(2);
  return s.slice(0, 24);
}
function waitVisible(signal: AbortSignal): Promise<void> {
  if (signal.aborted || typeof document === "undefined" || document.visibilityState !== "hidden") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { document.removeEventListener("visibilitychange", onVis); signal.removeEventListener("abort", done); resolve(); };
    const onVis = () => { if (document.visibilityState === "visible") done(); };
    document.addEventListener("visibilitychange", onVis);
    signal.addEventListener("abort", done, { once: true });
  });
}
async function runTurn(opts: {
  body: api.CreatorReq | null; model: string; jobId: string;
  files: typeof attachments; startedAt: number; startedOnServer: boolean; initStatus?: string;
}) {
  const { body, model, jobId, files, startedAt } = opts;
  let { startedOnServer } = opts;
  cancelTurn();
  const ctl = activeTurn = new AbortController();
  let settled = false; // 这一轮已经有结果:之后 pending 被删掉也不算取消
  const cancelled = () => ctl.signal.aborted || (!settled && creator.pending?.id !== jobId);
  creator.pending = { id: jobId, model, startedAt }; saveCreator();
  creatorBusy = true; renderChat();
  let status = opts.initStatus || t("create.stStart");
  const showStatus = () => { if (cancelled()) return; const n = $("#thinking"); if (n) n.textContent = t("create.thinking", { st: status, s: Math.round((Date.now() - startedAt) / 1000) }); };
  const tick = setInterval(showStatus, 1000);
  showStatus();
  let searchN = 0;
  // 流式:边收边显示检索进度、回复正文和已整理的条目数
  const onStream = (ev: any /* Responses API 的流事件,原样 JSON(同 sse.ts) */, buf: string) => {
    if (cancelled()) return;
    if (ev.type === "response.output_item.added" && ev.item.type === "web_search_call") status = t("create.stSearch", { n: ++searchN });
    else if (ev.type === "response.output_item.done" && ev.item.type === "web_search_call" && ev.item.action && ev.item.action.query) status = t("create.stSearched", { q: ev.item.action.query });
    else if (ev.type === "response.output_text.delta") {
      const reply = partialJsonString(buf, "reply"), n = (buf.match(/"text"\s*:/g) || []).length;
      status = n ? t("create.stDraft", { n }) : t("create.stWriting");
      const b = $("#liveReply");
      if (b && reply) { b.hidden = false; b.replaceChildren(linkify(reply.replace(/\*\*(.+?)\*\*/g, "$1"))); const log = $("#chatLog"); if (log.scrollHeight - log.scrollTop - log.clientHeight < 80) log.scrollTop = log.scrollHeight; }
    } else return;
    showStatus();
  };
  const call = async () => {
    const maxTry = api.caps.creatorResume ? 6 : 1; // 不能续读时重试会重新提交(重复计费),只试一次
    for (let attempt = 0; ; attempt++) {
      searchN = 0;
      const b = $("#liveReply"); if (b) { b.hidden = true; b.replaceChildren(); }
      try {
        // 服务器已经收到过这一轮:续读同一个任务(断线、刷新后),不重新提交
        const res = await api.creator(startedOnServer || !body ? { resume: true } : body, jobId, ctl.signal);
        startedOnServer = true;
        return await readResponseStream(res, onStream);
      } catch (e) {
        if (cancelled()) return null;
        const err = e as Error & { status?: number; fatal?: boolean };
        if (!err.status && !err.fatal && attempt < maxTry - 1) {
          status = t("create.stReconnect"); showStatus();
          await waitVisible(ctl.signal);
          if (cancelled()) return null;
          await new Promise((r) => setTimeout(r, Math.min(2000 * (attempt + 1), 8000)));
          if (cancelled()) return null;
          continue;
        }
        throw e;
      }
    }
  };
  try {
    const d = await call();
    if (!d || cancelled()) return;
    const searches = (d.output || []).filter((o: any /* response.output 里的一项,原样 JSON */) => o.type === "web_search_call").length;
    settled = true;
    deps.addMtCost(model, d.usage, searches * WEB_SEARCH_PER_CALL);
    const msg = (d.output || []).find((o: any /* 同上 */) => o.type === "message");
    const out = JSON.parse(((msg && msg.content) || []).map((c: { text?: string }) => c.text || "").join(""));
    const tp = out.template;
    creator.draft = { name: tp.name, source: tp.source, target: tp.target, description: tp.description, style: tp.style, asrPrompt: tp.asrPrompt, spkNotes: tp.spkNotes, glossary: glossaryText(tp.speakers, tp.terms) };
    creator.msgs.push({ role: "ai", text: out.reply });
    creator.msgs.push({ role: "note", text: t("create.updated", { p: tp.speakers.length, n: tp.terms.length }) });
    delete creator.pending;
  } catch (e) {
    if (cancelled()) return;
    console.error(e);
    settled = true; delete creator.pending;
    creator.msgs.push({ role: "note", text: t("create.err", { m: errText(e) }) });
    if (files.length && !attachments.length) { attachments = files; renderAttachments(); } // 失败时把附件放回去,方便重发
  } finally {
    clearInterval(tick);
    if (activeTurn === ctl) activeTurn = null;
    if (!cancelled()) {
      creatorBusy = false; saveCreator();
      if (state.view === "create") { renderChat(); renderDraft(); }
    }
  }
}
async function creatorSend() {
  const typed = $("#chatInput").value.trim();
  if ((!typed && !attachments.length) || creatorBusy) return;
  const text = typed || t("create.attachOnly");
  const files = attachments;
  deps.applySettings();
  creator.msgs.push({ role: "user", text, files: files.map((a) => a.name) }); $("#chatInput").value = ""; saveCreator();
  attachments = []; renderAttachments();
  const model = cfg.ctModel;
  // 前几轮对话原样带上(不用 previous_response_id:订阅转发等不存记录的接口不支持);提示词和草稿的拼法在服务器上
  const past = creator.msgs.slice(0, -1).filter((m): m is CreatorMsg & { role: "user" | "ai" } => m.role === "user" || m.role === "ai").slice(-CREATOR_TURNS * 2)
    .map((m) => ({ role: m.role, text: m.text, ...(m.files && m.files.length ? { files: m.files } : {}) }));
  const body: api.CreatorReq = {
    model, uiLang: getUiLang() === "zh" ? "zh" : "en", text, files: files.map((a) => a.name), parts: files.map((a) => a.part), past, draft: draftForGPT(),
  };
  await runTurn({ body, model, jobId: newJobId(), files, startedAt: Date.now(), startedOnServer: false });
}
async function saveDraft() {
  const own = creator, d = own.draft!;
  if (!d.name.trim()) { setTab("draft"); $("#dName").focus(); flashBtn($("#dSave"), t("draft.needName")); return null; }
  if (savingCreators.has(own)) return null;
  const id = own.editId || deps.newId(), scope = creatorScope(), snapshot = JSON.stringify(d);
  savingCreators.add(own); $("#dSave").disabled = $("#dSaveStart").disabled = true;
  try {
    if (!(await deps.putTemplate({ ...d, name: d.name.trim(), id, scope }))) return null;
    // 搬迁等待网络时可能已经离开编辑页或开始另一个草稿，不能替用户跳回旧操作。
    if (creator !== own || state.view !== "create" || creatorScope() !== scope || JSON.stringify(own.draft) !== snapshot) return null;
    own.editId = id; saveCreator();
    return id;
  } finally {
    savingCreators.delete(own);
    if (creator === own) $("#dSave").disabled = $("#dSaveStart").disabled = false;
  }
}
/** main.ts 启动时调用一次(在原来这段代码的位置):注入依赖、绑定创建页的按钮和输入框 */
export function initCreator(d: CreatorDeps): void {
  deps = d;
  $("#tabChat").onclick = () => setTab("chat");
  $("#tabDraft").onclick = () => setTab("draft");
  $("#gToggle").onclick = () => { glossTextMode = !glossTextMode; renderGlossTable(); };
  // 草稿手动修改随时存;下一轮对话会把当前草稿一起发给 GPT
  for (const [sel, key] of [["#dName", "name"], ["#dSource", "source"], ["#dTarget", "target"], ["#dDesc", "description"], ["#dStyle", "style"], ["#dAsr", "asrPrompt"], ["#dSpkNotes", "spkNotes"], ["#dGlossText", "glossary"]] as const) {
    $(sel).addEventListener("input", () => { creator.draft![key] = $(sel).value; saveCreator(); if (key === "glossary") renderGlossTable(); });
    $(sel).addEventListener("change", () => { creator.draft![key] = $(sel).value; saveCreator(); });
  }
  $("#dServer").onchange = () => { creator.scope = $("#dServer").checked ? "server" : "local"; saveCreator(); };
  $("#chatAttach").onclick = () => $("#attachFile").click();
  $("#attachFile").onchange = async (e: Event) => { const inp = e.target as HTMLInputElement; await addAttachments([...inp.files!]); inp.value = ""; };
  $("#chatSend").onclick = creatorSend;
  $("#chatInput").addEventListener("keydown", (e: KeyboardEvent) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) creatorSend(); });
  $("#dSave").onclick = async () => { if (await saveDraft()) deps.show("tpl"); };
  $("#dSaveStart").onclick = async () => { const id = await saveDraft(); if (id) { deps.newSession(id); deps.show("live"); } };
  $("#dDiscard").onclick = (e: Event) => {
    const b = e.target as HTMLElement;
    if (!b.dataset.armed) { b.dataset.armed = "1"; flashBtn(b, t("confirm.again")); setTimeout(() => delete b.dataset.armed, 2000); return; }
    cancelTurn();
    attachments = []; renderAttachments();
    creatorBusy = false;
    creator = { editId: null, draft: null, msgs: [] }; store.set("creator", null); deps.show("tpl");
  };
}
