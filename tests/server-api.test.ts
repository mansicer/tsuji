// Tsuji 服务器:起一个假上游(HTTP + Realtime WebSocket),逐个接口验证转发、提示词、usage 和权限
import { EXAMPLES } from "../src/shared/examples";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { createApp } from "../server/app";
import { tplCache, tplHash } from "../server/tplcache";
import { tplCanon } from "../src/shared/translate";
import { SYSTEM } from "../src/prompts";
import { parseGlossary } from "../src/glossary";

interface Seen { path: string; headers: IncomingMessage["headers"]; body: any }
let seen: Seen[] = [];
let reply: (s: Seen, res: ServerResponse) => void;
const USAGE = { prompt_tokens: 10, completion_tokens: 5, billed_to: "chatgpt_subscription" };
const chatJson = (res: ServerResponse, content: unknown) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }], usage: USAGE })); };

let up: Server, wssUp: WebSocketServer, app: Server, base: string, dir: string;
const upMsgs: string[] = [];
let upHeaders: IncomingMessage["headers"] = {};

beforeAll(async () => {
  up = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => { const s = { path: req.url!, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString() || "{}") }; seen.push(s); reply(s, res); });
  });
  wssUp = new WebSocketServer({ server: up });
  wssUp.on("connection", (ws, req) => {
    upHeaders = req.headers;
    ws.on("message", (d) => { upMsgs.push(d.toString()); ws.send(JSON.stringify({ type: "echo", n: upMsgs.length })); });
  });
  await new Promise<void>((r) => up.listen(0, "127.0.0.1", r));
  const upBase = `http://127.0.0.1:${(up.address() as AddressInfo).port}/v1`;
  dir = await mkdtemp(join(tmpdir(), "tsuji-srv-"));
  await writeFile(join(dir, "key"), "sk-test\n");
  app = createApp({ dataDir: join(dir, "data"), textApi: upBase, textKeyFile: join(dir, "key"), realtimeApi: upBase, realtimeKeyFile: join(dir, "key"), userHeader: "Remote-User", creatorResume: true });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
afterAll(async () => {
  app.close(); wssUp.close(); up.close();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => { seen = []; reply = (_s, res) => chatJson(res, {}); });

const as = (user: string | null): Record<string, string> => (user ? { "Remote-User": user } : {});
const post = (path: string, body: unknown, user: string | null = "alice", extra: Record<string, string> = {}) =>
  fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...as(user), ...extra }, body: JSON.stringify(body) });
const sse = (txt: string) => txt.split("\n\n").filter((c) => c.startsWith("data:")).map((c) => JSON.parse(c.slice(5)));

describe("config 和权限", () => {
  it("GET /config 返回用户、模型和默认值", async () => {
    const r = await fetch(base + "/config", { headers: as("alice") });
    const j = await r.json();
    expect(j.user).toBe("alice");
    expect(j.defaults).toEqual({ asr: "gpt-live-transcribe", mt: "gpt-6-luna", ct: "gpt-6.1-sol", mtEffort: "medium" });
    expect(j.models.asr).toContain("gpt-transcribe");
    expect(j.asrBinary).toBe(true); // /asr 收二进制音频帧
  });
  it("没有用户头时 401", async () => {
    expect((await fetch(base + "/config")).status).toBe(401);
    expect((await post("/translate", {}, null)).status).toBe(401);
  });
});

describe("模板", () => {
  it("增改删,按用户隔离", async () => {
    const put = (u: string, id: string, b: unknown) => fetch(base + "/templates/" + id, { method: "PUT", headers: as(u), body: JSON.stringify(b) });
    const EX = new Set(EXAMPLES.map((e) => e.id)); // 第一次列模板时加进来的示例模板在下一个用例里测
    const list = async (u: string) => (await (await fetch(base + "/templates", { headers: as(u) })).json()).templates.filter((t: any) => !EX.has(t.id));
    const r = await (await put("alice", "t1", { name: "A", source: "ja", target: "zh-Hans", glossary: "" })).json();
    expect(r.template).toMatchObject({ id: "t1", name: "A", scope: "server" });
    expect(typeof r.template.updatedAt).toBe("number");
    await put("alice", "t1", { name: "A2", updatedAt: 5 });
    await put("bob", "t9", { name: "B" });
    expect(await list("alice")).toEqual([{ name: "A2", updatedAt: 5, id: "t1", scope: "server" }]);
    expect((await list("bob")).map((t: any) => t.id)).toEqual(["t9"]);
    expect((await fetch(base + "/templates/t1", { method: "DELETE", headers: as("alice") })).status).toBe(200);
    expect(await list("alice")).toEqual([]);
    expect((await fetch(base + "/templates")).status).toBe(401);
  });
  it("示例模板:第一次列模板时加进来,之后是普通模板(能改能删),删掉的不自动加回,可以恢复", async () => {
    const h = as("dave"), ids = async () => (await (await fetch(base + "/templates", { headers: h })).json()).templates.map((t: any) => t.id).sort();
    const all = EXAMPLES.map((e) => e.id).sort();
    const first = (await (await fetch(base + "/templates", { headers: h })).json()).templates;
    expect(first.map((t: any) => t.id).sort()).toEqual(all);
    expect(first.every((t: any) => t.scope === "server" && typeof t.updatedAt === "number" && t.glossary)).toBe(true);
    // 改一个、删一个
    await fetch(base + "/templates/" + all[0], { method: "PUT", headers: h, body: JSON.stringify({ name: "mine" }) });
    await fetch(base + "/templates/" + all[1], { method: "DELETE", headers: h });
    expect(await ids()).toEqual([all[0]]);
    // 恢复:补上删掉的,改过的不动
    const back = (await (await fetch(base + "/templates/examples", { method: "POST", headers: h })).json()).templates;
    expect(back.map((t: any) => t.id).sort()).toEqual(all);
    expect(back.find((t: any) => t.id === all[0]).name).toBe("mine");
    // 先存过模板、还没列过的用户,第一次列时也会加上示例
    await fetch(base + "/templates/own", { method: "PUT", headers: as("erin"), body: JSON.stringify({ name: "own" }) });
    expect((await (await fetch(base + "/templates", { headers: as("erin") })).json()).templates.map((t: any) => t.id).sort()).toEqual([...all, "own"].sort());
  });
});

describe("/translate", () => {
  const tpl = { name: "Show", source: "ja", target: "zh-Hans", description: "bg", style: "st", asrPrompt: "", glossary: "@羊宮 | ようみや | 羊宫\n用語 | | 术语" };
  it("提示词和原客户端一致,usage 原样带回", async () => {
    reply = (_s, res) => chatJson(res, { items: [{ id: 3, src: "a", tgt: "b" }], memory: { add: ["n"], drop: [] } });
    const r = await post("/translate", { model: "gpt-6-luna", effort: "low", tpl, memo: ["old"], context: [{ src: "x", tgt: "y" }], segments: [{ id: 3, asr: "あ" }] });
    const j = await r.json();
    expect(j).toEqual({ items: [{ id: 3, src: "a", tgt: "b" }], memory: { add: ["n"], drop: [] }, usage: [{ model: "gpt-6-luna", usage: USAGE }] });
    const b = seen[0].body;
    expect(seen[0].path).toBe("/v1/chat/completions");
    expect(seen[0].headers.authorization).toBe("Bearer sk-test");
    expect(b.model).toBe("gpt-6-luna"); expect(b.reasoning_effort).toBe("low");
    expect(b.messages[0].content).toBe(SYSTEM({ tpl, glossary: parseGlossary(tpl.glossary) }, "Japanese", "Simplified Chinese"));
    expect(b.messages[1].content).toBe(`Running notes:\n[1] old\n\nRecent context (already translated, reference only):\nx → y\n\nNew ASR segments:\n[{"id":3,"asr":"あ"}]`);
    expect(b.response_format.json_schema.name).toBe("subtitles");
  });
  it("不在列表里的模型 400,上游错误透传", async () => {
    expect((await post("/translate", { model: "gpt-evil", tpl, memo: [], context: [], segments: [] })).status).toBe(400);
    expect(seen.length).toBe(0);
    reply = (_s, res) => { res.writeHead(429); res.end("slow down"); };
    const r = await post("/translate", { model: "gpt-6-luna", tpl, memo: [], context: [], segments: [] });
    expect(r.status).toBe(429); expect((await r.json()).error).toBe("slow down");
  });
  it("tplHash:带全文时缓存,之后只带哈希用缓存;没缓存 409;按用户分开;哈希对不上不缓存", async () => {
    expect((await (await fetch(base + "/config", { headers: as("alice") })).json()).tplHash).toBe(true);
    const tp2 = { ...tpl, glossary: "其他 | | 别的" }, h = tplHash(tp2), seg = { memo: [], context: [], segments: [{ id: 1, asr: "x" }] };
    const miss = await post("/translate", { model: "gpt-6-luna", tplHash: h, ...seg });
    expect(miss.status).toBe(409); expect(await miss.json()).toEqual({ error: "template needed", needTpl: true });
    expect(seen.length).toBe(0);
    expect((await post("/translate", { model: "gpt-6-luna", tpl: tp2, tplHash: h, ...seg })).status).toBe(200);
    expect((await post("/translate", { model: "gpt-6-luna", tplHash: h, ...seg })).status).toBe(200);
    expect(seen[1].body.messages[0].content).toBe(seen[0].body.messages[0].content);
    expect(seen[1].body.messages[0].content).toContain("别的");
    expect((await post("/translate", { model: "gpt-6-luna", tplHash: h, ...seg }, "bob")).status).toBe(409);
    // 哈希对不上:这次照用 tpl,但不按这个哈希缓存
    expect((await post("/translate", { model: "gpt-6-luna", tpl, tplHash: "f".repeat(64), ...seg })).status).toBe(200);
    expect((await post("/translate", { model: "gpt-6-luna", tplHash: "f".repeat(64), ...seg })).status).toBe(409);
  });
  it("tplHash:每个用户最多 20 条,最久没用的先淘汰", async () => {
    const seg = { memo: [], context: [], segments: [] }, hs: string[] = [];
    for (let i = 0; i < 21; i++) { const t = { ...tpl, name: "n" + i }, h = tplHash(t); hs.push(h); expect((await post("/translate", { model: "gpt-6-luna", tpl: t, tplHash: h, ...seg }, "carol")).status).toBe(200); }
    expect((await post("/translate", { model: "gpt-6-luna", tplHash: hs[0], ...seg }, "carol")).status).toBe(409);
    expect((await post("/translate", { model: "gpt-6-luna", tplHash: hs[1], ...seg }, "carol")).status).toBe(200);
  });
});

describe("tplCache", () => {
  it("按用户最近使用淘汰;总字数超上限时淘汰最久没用的用户的最旧一条", () => {
    const c = tplCache(2, 3 * tplCanon({ name: "a" }).length);
    c.put("u", "1", { name: "a" }); c.put("u", "2", { name: "b" });
    expect(c.get("u", "1")).toEqual({ name: "a" }); // 1 变成最近用过
    c.put("u", "3", { name: "c" });
    expect(c.get("u", "2")).toBeUndefined(); expect(c.get("u", "1")).toBeTruthy();
    expect(c.get("v", "1")).toBeUndefined(); // 按用户分开
    c.put("v", "9", { name: "z" }); // 总数到 3 条,刚好不超
    expect(c.size()).toEqual({ users: 2, entries: 3, chars: 3 * tplCanon({ name: "a" }).length });
    c.put("w", "8", { name: "y" }); // 超了:最久没用的是 u,删 u 最旧的(3,因为 1 刚用过)
    expect(c.get("u", "3")).toBeUndefined(); expect(c.get("u", "1")).toBeTruthy(); expect(c.get("w", "8")).toBeTruthy();
    c.put("u", "1", { name: "a" }); // 重复放同一个哈希不重复计数
    expect(c.size().entries).toBe(3);
  });
  it("缓存只保留计入哈希的模板字段", () => {
    const c = tplCache(20, 100);
    const original = { name: "a", extra: "x".repeat(1000) };
    c.put("u", tplHash(original), original);
    expect(c.get("u", tplHash(original))).toEqual({ name: "a" });
    expect(c.get("u", tplHash(original))).not.toHaveProperty("extra");
    expect(c.size().chars).toBe(tplCanon(original).length);
  });
  it("服务器哈希和浏览器 crypto.subtle 算的一致", async () => {
    const t = { name: "Show", source: "ja", target: "zh-Hans", glossary: "a | | b", description: "含 emoji 😀 和引号 \"" };
    const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(tplCanon(t))));
    expect(tplHash(t)).toBe(Array.from(d, (x) => x.toString(16).padStart(2, "0")).join(""));
  });
});

describe("/creator", () => {
  it("SSE 原样转发,带上 X-Relay-Job;resume 发 relay_resume", async () => {
    const stream = 'data: {"type":"response.output_text.delta","delta":"{"}\n\ndata: {"type":"response.completed","response":{"output":[]}}\n\n';
    reply = (_s, res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write(stream.slice(0, 20)); setTimeout(() => res.end(stream.slice(20)), 20); };
    const r = await post("/creator", { model: "gpt-6.1-sol", uiLang: "en", text: "hi", files: ["a.pdf"], parts: [{ type: "input_text", text: "P" }], past: [{ role: "user", text: "u0" }, { role: "ai", text: "a0" }], draft: { name: "d" } }, "alice", { "X-Relay-Job": "job1" });
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    expect(await r.text()).toBe(stream);
    const s = seen[0];
    expect(s.path).toBe("/v1/responses"); expect(s.headers["x-relay-job"]).toBe("job1");
    expect(s.body.stream).toBe(true); expect(s.body.instructions).toContain("written in English");
    expect(s.body.text.format.name).toBe("template_turn"); expect(s.body.tools).toEqual([{ type: "web_search" }]);
    expect(s.body.input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "u0" }] },
      { role: "assistant", content: [{ type: "output_text", text: "a0" }] },
      { role: "user", content: [{ type: "input_text", text: 'hi\n\n(Attached: a.pdf)\n\n---\nCurrent draft (JSON; may include the user\'s manual edits):\n{"name":"d"}' }, { type: "input_text", text: "P" }] },
    ]);
    seen = [];
    await (await post("/creator", { resume: true }, "alice", { "X-Relay-Job": "job1" })).text();
    expect(seen[0].body).toEqual({ relay_resume: true }); expect(seen[0].headers["x-relay-job"]).toBe("job1");
  });
});

describe("说话人", () => {
  it("/speakers/judge 跑 judgeSpeakers,lines 写成数组", async () => {
    reply = (_s, res) => chatJson(res, { groups: [{ group: "G1", name: "Aki", evidence: [1] }], lines: [{ id: 1, who: "Aki", basis: "self_intro" }] });
    const input = { lines: [{ id: 1, s: 0, e: 1, text: "Aki です", voice: [[0, 1]] }], groups: [{ k: 0, name: "", dur: 10 }], description: "", spkNotes: "", people: [{ src: "Aki", reading: "", tgt: "", notes: "" }], share: 0.6 };
    const j = await (await post("/speakers/judge", { model: "gpt-6.1-sol", input })).json();
    expect(j.output).toEqual({ groups: [{ k: 0, name: "Aki", evidence: [1] }], lines: [[1, { who: "Aki", basis: "self_intro" }]] });
    expect(j.usage).toEqual([{ model: "gpt-6.1-sol", usage: USAGE }]);
    expect(seen[0].body.reasoning_effort).toBe("medium"); expect(seen[0].body.response_format.json_schema.name).toBe("speakers");
  });
  it("/speakers/live 拼提示词,结果原样返回", async () => {
    reply = (_s, res) => chatJson(res, { groups: [{ id: "A", name: "Aki", evidence: "intro" }] });
    const j = await (await post("/speakers/live", { model: "gpt-6-luna", effort: "low", tpl: { description: "bg", spkNotes: "" }, people: [], groups: [{ id: 0, letter: "A", name: null, src: null, dur: 5 }], lines: [{ id: 1, text: "Aki です", g: 0, aStart: 0 }], ctx: [] })).json();
    expect(j.result).toEqual({ groups: [{ id: "A", name: "Aki", evidence: "intro" }] });
    const b = seen[0].body;
    expect(b.reasoning_effort).toBe("low"); expect(b.response_format.json_schema.name).toBe("live_speakers");
    expect(b.messages[0].content).toContain("There is no known people list");
    expect(b.messages[1].content).toContain("New lines:\n[A] Aki です");
  });
});

describe("/recap", () => {
  it("分段时依次发 step 事件,最后 done 带全部 usage", async () => {
    let n = 0;
    reply = (_s, res) => chatJson(res, "note" + ++n);
    const rows = Array.from({ length: 40 }, (_, i) => `0:${i} | 原文テキスト${i} | 译文${i}`);
    const r = await post("/recap", { model: "gpt-6.1-sol", tpl: { name: "Show", target: "en", glossary: "" }, rows, budget: 200 });
    const evs = sse(await r.text());
    const steps = evs.filter((e) => e.type === "step");
    expect(steps[0]).toEqual({ type: "step", kind: "part", i: 1, n: steps.length - 1 });
    expect(steps.at(-1)).toEqual({ type: "step", kind: "merge", n: steps.length - 1 });
    const done = evs.at(-1);
    expect(done.type).toBe("done"); expect(done.text).toBe("note" + n); expect(done.usage.length).toBe(n);
  });
  it("上游出错时发 error 事件", async () => {
    reply = (_s, res) => { res.writeHead(500); res.end("boom"); };
    const evs = sse(await (await post("/recap", { model: "gpt-6.1-sol", tpl: {}, rows: ["a"] })).text());
    expect(evs).toEqual([{ type: "error", error: "boom" }]);
  });
});

describe("/asr", () => {
  const open = (q: string, user: string | null = "alice") => new WebSocket(base.replace("http", "ws") + "/asr" + q, { headers: as(user) });
  it("转发两个方向,强制识别模型,上游打开前的消息先缓存", async () => {
    upMsgs.length = 0;
    const ws = open("?model=gpt-transcribe");
    const got: any[] = [];
    ws.on("message", (d) => got.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.on("open", r));
    ws.send(JSON.stringify({ type: "session.update", session: { type: "transcription", audio: { input: { transcription: { model: "gpt-live-transcribe", language: "ja" } } } } }));
    ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: "AAA" }));
    await new Promise<void>((r) => { const t = setInterval(() => { if (got.length >= 2) { clearInterval(t); r(); } }, 10); });
    expect(upHeaders.authorization).toBe("Bearer sk-test");
    expect(JSON.parse(upMsgs[0]).session.audio.input.transcription).toEqual({ model: "gpt-transcribe", language: "ja" });
    expect(JSON.parse(upMsgs[1])).toEqual({ type: "input_audio_buffer.append", audio: "AAA" });
    expect(got).toEqual([{ type: "echo", n: 1 }, { type: "echo", n: 2 }]);
    const closed = new Promise((r) => ws.on("close", r));
    for (const c of wssUp.clients) c.close(1000, "bye");
    await closed;
  });
  it("二进制帧当 PCM16 音频包成 append 转给上游,文本帧照旧原样转", async () => {
    upMsgs.length = 0;
    const ws = open("?model=gpt-transcribe");
    await new Promise((r) => ws.on("open", r));
    const pcm = Int16Array.from([0, 1, -1, 32767, -32768]);
    ws.send(pcm, { binary: true }); // 上游可能还没连上:先缓存的也要包
    ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
    await new Promise<void>((r) => { const t = setInterval(() => { if (upMsgs.length >= 2) { clearInterval(t); r(); } }, 10); });
    ws.send(new Uint8Array([1, 2, 3, 4]), { binary: true }); // 上游已连上后直接转的
    await new Promise<void>((r) => { const t = setInterval(() => { if (upMsgs.length >= 3) { clearInterval(t); r(); } }, 10); });
    expect(JSON.parse(upMsgs[0])).toEqual({ type: "input_audio_buffer.append", audio: Buffer.from(pcm.buffer).toString("base64") });
    expect(JSON.parse(upMsgs[1])).toEqual({ type: "input_audio_buffer.commit" });
    expect(JSON.parse(upMsgs[2])).toEqual({ type: "input_audio_buffer.append", audio: "AQIDBA==" });
    const closed = new Promise((r) => ws.on("close", r));
    for (const c of wssUp.clients) c.close(1000, "bye");
    await closed;
  });
  it("等待上游时限制积压帧数并关闭中转", async () => {
    const waiting = createServer();
    const sockets = new Set<import("node:stream").Duplex>();
    waiting.on("upgrade", (_req, socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    await new Promise<void>((r) => waiting.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(waiting.address() as AddressInfo).port}`;
    const relay = createApp({ textApi: origin, realtimeApi: origin, userHeader: "Remote-User" });
    await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
    const ws = new WebSocket(`ws://127.0.0.1:${(relay.address() as AddressInfo).port}/asr?model=gpt-transcribe`, { headers: as("alice") });
    try {
      await new Promise<void>((r, e) => { ws.once("open", r); ws.once("error", e); });
      const closed = new Promise<number>((r) => ws.once("close", r));
      for (let i = 0; i < 1025; i++) ws.send("x");
      expect(await closed).toBe(1013);
    } finally {
      ws.terminate(); relay.close(); for (const s of sockets) s.destroy(); waiting.close();
    }
  });
  it("模型不对或没登录时拒绝握手", async () => {
    const fail = (ws: WebSocket) => new Promise<number>((r) => ws.on("unexpected-response", (_q, res) => r(res.statusCode!)));
    expect(await fail(open("?model=gpt-evil"))).toBe(400);
    expect(await fail(open("?model=gpt-transcribe", null))).toBe(401);
  });
});
