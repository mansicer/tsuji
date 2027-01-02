// Vercel 部署形态:密码登录、环境变量里的 key、Redis 模板、token 模式识别、预解析的 body、/api 前缀
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { createApp, createHandler, optsFromEnv, stripApiPrefix, type ServerOpts } from "../server/app";
import { signSession, sessionKey, COOKIE } from "../server/auth";
import { redisStore } from "../server/store";
import { EXAMPLES } from "../src/shared/examples";

interface Seen { path: string; headers: IncomingMessage["headers"]; body: any }
let seen: Seen[] = [];
let reply: (s: Seen, res: ServerResponse) => void;
const json = (res: ServerResponse, obj: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };

// 假上游:OpenAI(/v1/...)和 Upstash REST(根路径,body 是命令数组)共用一个
const hashes = new Map<string, Map<string, string>>();
const strings = new Map<string, string>();
function redis(cmd: string[]): unknown {
  const [op, key, ...rest] = cmd;
  if (op === "GET") return strings.get(key) ?? null;
  if (op === "SET") { strings.set(key, rest[0]); return "OK"; }
  const h = hashes.get(key) || new Map<string, string>();
  hashes.set(key, h);
  if (op === "HSET") { h.set(rest[0], rest[1]); return 1; }
  if (op === "HDEL") return h.delete(rest[0]) ? 1 : 0;
  if (op === "HGETALL") return [...h].flat();
  throw new Error("unknown " + op);
}
let up: Server, upBase: string, dir: string;
const servers: Server[] = [];
beforeAll(async () => {
  up = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const s = { path: req.url!, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString() || "{}") };
      seen.push(s);
      if (s.path === "/redis") return req.headers.authorization === "Bearer rt" ? json(res, { result: redis(s.body) }) : json(res, { error: "unauthorized" }, 401);
      reply(s, res);
    });
  });
  await new Promise<void>((r) => up.listen(0, "127.0.0.1", r));
  upBase = `http://127.0.0.1:${(up.address() as AddressInfo).port}`;
  dir = await mkdtemp(join(tmpdir(), "tsuji-vercel-"));
});
afterAll(async () => { for (const s of servers) s.close(); up.close(); await rm(dir, { recursive: true, force: true }); });
beforeEach(() => { seen = []; reply = (_s, res) => json(res, { choices: [{ message: { content: "{}" } }] }); });

const base = (o: Partial<ServerOpts> = {}): ServerOpts => ({ textApi: upBase + "/v1", realtimeApi: upBase + "/v1", userHeader: "Remote-User", ...o });
async function start(o: Partial<ServerOpts>): Promise<string> {
  const s = createApp(base(o));
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
const jpost = (url: string, body: unknown, headers: Record<string, string> = {}) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("没配置登录方式", () => {
  it("没密码、没用户头、没默认用户:401 并带 setup:true", async () => {
    const r = await fetch((await start({})) + "/config");
    expect(r.status).toBe(401);
    expect(await r.json()).toMatchObject({ setup: true, error: expect.stringContaining("ACCESS_PASSWORD") });
  });
});

describe("密码登录", () => {
  let url: string;
  beforeAll(async () => { url = await start({ accessPassword: "hunter2", authSecret: "s3cret" }); });
  const cfg = (headers: Record<string, string> = {}) => fetch(url + "/config", { headers });

  it("没登录时 401 并带 login:true", async () => {
    const r = await cfg();
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: "not logged in", login: true });
  });
  it("密码错 401,至少等约 500 ms", async () => {
    const t = Date.now(), r = await jpost(url + "/login", { password: "nope" });
    expect(r.status).toBe(401); expect(Date.now() - t).toBeGreaterThanOrEqual(450);
    expect(r.headers.get("set-cookie")).toBeNull();
    expect((await jpost(url + "/login", {})).status).toBe(401);
  });
  it("密码对:发 cookie,之后的请求按 name 认人;logout 清掉", async () => {
    const r = await jpost(url + "/login", { password: "hunter2", name: "  Kana  " });
    expect(await r.json()).toEqual({ user: "Kana" });
    const sc = r.headers.get("set-cookie")!;
    expect(sc).toMatch(/^tsuji_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
    const cookie = sc.split(";")[0];
    const j = await (await cfg({ cookie })).json();
    expect(j).toMatchObject({ user: "Kana", login: true, asrMode: "relay", serverTemplates: false, creatorResume: false });
    const out = await jpost(url + "/logout", {}, { cookie });
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
  });
  it("没给名字时是 default;https 时 cookie 带 Secure", async () => {
    const r = await jpost(url + "/login", { password: "hunter2" }, { "X-Forwarded-Proto": "https" });
    expect(await r.json()).toEqual({ user: "default" });
    expect(r.headers.get("set-cookie")).toContain("; Secure");
  });
  it("过期或被改过的 cookie 不认,密码模式不信任用户头", async () => {
    const key = sessionKey("hunter2", "s3cret");
    const expired = signSession(key, "old", Date.now() - 31 * 86400_000);
    expect((await cfg({ cookie: `${COOKIE}=${expired}` })).status).toBe(401);
    const good = signSession(key, "kana");
    const tampered = good.replace(/^[^.]+/, Buffer.from("admin").toString("base64url"));
    expect((await cfg({ cookie: `${COOKIE}=${tampered}` })).status).toBe(401);
    expect((await cfg({ cookie: `${COOKIE}=${signSession("other-key", "kana")}` })).status).toBe(401);
    expect((await (await cfg({ cookie: `${COOKIE}=${good}` })).json()).user).toBe("kana");
    expect((await (await cfg({ cookie: `${COOKIE}=${good}`, "Remote-User": "alice" })).json()).user).toBe("kana");
    expect((await cfg({ "Remote-User": "alice" })).status).toBe(401);
  });
  it("没设 ACCESS_PASSWORD 时 /login 404,401 不带 login", async () => {
    const u = await start({});
    expect((await jpost(u + "/login", { password: "x" })).status).toBe(404);
    expect(await (await fetch(u + "/config")).json()).toMatchObject({ setup: true });
  });
});

describe("环境变量", () => {
  it("用户头必须显式配置，默认用户和密码模式不会被头覆盖", async () => {
    const h = { "Remote-User": "alice" };
    const unconfigured = await start(optsFromEnv({}));
    expect((await fetch(unconfigured + "/config", { headers: h })).status).toBe(401);
    const proxy = await start({ userHeader: optsFromEnv({ USER_HEADER: "Remote-User" }).userHeader });
    expect((await (await fetch(proxy + "/config", { headers: h })).json()).user).toBe("alice");
    const dev = await start({ defaultUser: "dev" });
    expect((await (await fetch(dev + "/config", { headers: h })).json()).user).toBe("dev");
  });
  it("OPENAI_API_KEY 兜底,TEXT_/REALTIME_API_KEY 覆盖,Vercel 上默认 token 模式且不用文件存储", () => {
    const a = optsFromEnv({ OPENAI_API_KEY: "sk-o", REALTIME_API_KEY: "sk-r" });
    expect(a).toMatchObject({ textKey: "sk-o", realtimeKey: "sk-r", asrMode: "relay", dataDir: "./data", creatorResume: false, redis: undefined });
    const v = optsFromEnv({ VERCEL: "1", OPENAI_API_KEY: "sk-o", TEXT_API_KEY: "sk-t", KV_REST_API_URL: "https://kv", KV_REST_API_TOKEN: "t", CREATOR_RESUME: "1", ACCESS_PASSWORD: "p" });
    expect(v).toMatchObject({ textKey: "sk-t", realtimeKey: "sk-o", asrMode: "token", dataDir: undefined, redis: { url: "https://kv", token: "t" }, creatorResume: true, accessPassword: "p" });
    expect(optsFromEnv({ VERCEL: "1", ASR_MODE: "relay", UPSTASH_REDIS_REST_URL: "u", UPSTASH_REDIS_REST_TOKEN: "k" })).toMatchObject({ asrMode: "relay", redis: { url: "u", token: "k" } });
  });
  it("key 文件优先于环境变量,没有文件时用环境变量", async () => {
    await writeFile(join(dir, "k"), "sk-file\n");
    const post = (u: string) => jpost(u + "/translate", { model: "gpt-6-luna", tpl: {}, memo: [], context: [], segments: [] }, { "Remote-User": "a" });
    await post(await start({ textKey: "sk-env", textKeyFile: join(dir, "k") }));
    await post(await start({ textKey: "sk-env" }));
    expect(seen.map((s) => s.headers.authorization)).toEqual(["Bearer sk-file", "Bearer sk-env"]);
  });
});

describe("模板存储", () => {
  it("checked template mutations require the same authenticated user even if the login cookie changes", async () => {
    const u = await start({ accessPassword: "fixture-password", authSecret: "fixture-secret", dataDir: join(dir, "checked") });
    const login = async (name: string) => (await jpost(u + "/login", { password: "fixture-password", name })).headers.get("set-cookie")!.split(";")[0];
    const alice = await login("Alice/愛"), bob = await login("Bob");
    const account = (name: string) => ({ "X-Tsuji-Expected-User": encodeURIComponent(JSON.stringify(name)) });
    const write = (cookie: string, expected: Record<string, string>, name: string) =>
      fetch(u + "/templates/shared/checked", { method: "PUT", headers: { cookie, ...expected }, body: JSON.stringify({ name }) });
    const del = (cookie: string, expected: Record<string, string>) =>
      fetch(u + "/templates/shared/checked", { method: "DELETE", headers: { cookie, ...expected } });
    const get = async (cookie: string) =>
      (await (await fetch(u + "/templates", { headers: { cookie } })).json()).templates.find((t: any) => t.id === "shared");
    expect((await (await fetch(u + "/config", { headers: { cookie: alice } })).json()).templateUserGuard).toBe(true);
    expect((await write(alice, account("Alice/愛"), "Alice template")).status).toBe(200);
    expect((await write(bob, account("Bob"), "Bob template")).status).toBe(200);
    expect((await write(bob, account("Alice/愛"), "wrong account")).status).toBe(409);
    expect((await del(bob, account("Alice/愛"))).status).toBe(409);
    expect((await del(bob, {})).status).toBe(409);
    expect((await del("", account("Alice/愛"))).status).toBe(401);
    expect((await get(alice)).name).toBe("Alice template");
    expect((await get(bob)).name).toBe("Bob template");
    expect((await del(alice, account("Alice/愛"))).status).toBe(200);
    expect(await get(alice)).toBeUndefined();
    expect((await get(bob)).name).toBe("Bob template");
  });
  it("Redis:每个用户一个 hash,增改删,按用户隔离", async () => {
    const u = await start({ redis: { url: upBase + "/redis", token: "rt" }, dataDir: join(dir, "unused") });
    const h = (user: string) => ({ "Remote-User": user });
    const put = (user: string, id: string, b: unknown) => fetch(u + "/templates/" + id, { method: "PUT", headers: h(user), body: JSON.stringify(b) });
    const EX = new Set(EXAMPLES.map((e) => e.id)); // 第一次列模板时加进来的示例模板另外测
    const list = async (user: string) => (await (await fetch(u + "/templates", { headers: h(user) })).json()).templates.filter((t: any) => !EX.has(t.id));
    await put("alice", "t1", { name: "A", updatedAt: 2 });
    await put("alice", "t0", { name: "Z", updatedAt: 1 });
    await put("alice", "t1", { name: "A2", updatedAt: 3 });
    await put("bob", "t9", { name: "B" });
    expect(await list("alice")).toEqual([{ name: "Z", updatedAt: 1, id: "t0", scope: "server" }, { name: "A2", updatedAt: 3, id: "t1", scope: "server" }]);
    expect((await list("bob")).map((t: any) => t.id)).toEqual(["t9"]);
    expect([...hashes.keys()].every((k) => /^tsuji:tpl:[0-9a-f]{16}$/.test(k))).toBe(true);
    expect((await fetch(u + "/templates/t0", { method: "DELETE", headers: h("alice") })).status).toBe(200);
    expect((await list("alice")).map((t: any) => t.id)).toEqual(["t1"]);
    expect((await (await fetch(u + "/config", { headers: h("alice") })).json()).serverTemplates).toBe(true);
  });
  it("Redis:示例模板只加一次,标记存在 tsuji:seeded:<用户>", async () => {
    const u = await start({ redis: { url: upBase + "/redis", token: "rt" } }), h = { "Remote-User": "carol" };
    const ids = async () => (await (await fetch(u + "/templates", { headers: h })).json()).templates.map((t: any) => t.id).sort();
    expect(await ids()).toEqual(EXAMPLES.map((e) => e.id).sort());
    await fetch(u + "/templates/" + EXAMPLES[0].id, { method: "DELETE", headers: h });
    expect(await ids()).toEqual([EXAMPLES[1].id]);
    expect([...strings.keys()].some((k) => /^tsuji:seeded:[0-9a-f]{16}$/.test(k))).toBe(true);
  });
  it("Redis 报错时抛出", async () => {
    await expect(redisStore({ url: upBase + "/redis", token: "bad" }).list("x")).rejects.toThrow("redis: unauthorized");
  });
  it("没有存储时:GET 404,PUT/DELETE 409,说明原因", async () => {
    const u = await start({}), h = { "Remote-User": "a" };
    const g = await fetch(u + "/templates", { headers: h });
    expect(g.status).toBe(404); expect((await g.json()).error).toContain("KV_REST_API_URL");
    expect((await fetch(u + "/templates/t1", { method: "PUT", headers: h, body: "{}" })).status).toBe(409);
    expect((await fetch(u + "/templates/t1", { method: "DELETE", headers: h })).status).toBe(409);
  });
});

describe("识别 token 模式", () => {
  it("/asr/token 强制模型、带 key,返回 value / expires_at / url", async () => {
    reply = (_s, res) => json(res, { value: "ek_123", expires_at: 1900000000, session: { type: "transcription" } });
    const u = await start({ asrMode: "token", realtimeKey: "sk-rt", textKey: "sk-text" });
    const session = { type: "transcription", audio: { input: { format: { type: "audio/pcm", rate: 24000 }, transcription: { model: "gpt-live-transcribe", language: "ja" }, turn_detection: { type: "server_vad" } } }, model: "gpt-evil" };
    const r = await jpost(u + "/asr/token", { model: "gpt-transcribe", session }, { "Remote-User": "a" });
    expect(await r.json()).toEqual({ value: "ek_123", expires_at: 1900000000, url: upBase.replace("http", "ws") + "/v1/realtime?intent=transcription" });
    const s = seen[0];
    expect(s.path).toBe("/v1/realtime/client_secrets");
    expect(s.headers.authorization).toBe("Bearer sk-rt");
    expect(s.body.expires_after.anchor).toBe("created_at");
    expect(s.body.session).toEqual({ type: "transcription", audio: { input: { format: { type: "audio/pcm", rate: 24000 }, transcription: { model: "gpt-transcribe", language: "ja" }, turn_detection: { type: "server_vad" } } } });
  });
  it("模型不在列表 400,上游错误透传,没登录 401", async () => {
    const u = await start({ asrMode: "token" });
    expect((await jpost(u + "/asr/token", { model: "gpt-evil", session: {} }, { "Remote-User": "a" })).status).toBe(400);
    reply = (_s, res) => { res.writeHead(401); res.end("bad key"); };
    const r = await jpost(u + "/asr/token", { model: "gpt-transcribe" }, { "Remote-User": "a" });
    expect(r.status).toBe(401); expect((await r.json()).error).toBe("bad key");
    expect((await jpost(u + "/asr/token", { model: "gpt-transcribe" })).status).toBe(401);
  });
  it("token 模式下 /asr 握手 404;relay 模式下 /asr/token 404", async () => {
    const t = await start({ asrMode: "token", defaultUser: "dev" });
    const code = await new Promise<number>((r) => new WebSocket(t.replace("http", "ws") + "/asr?model=gpt-transcribe").on("unexpected-response", (_q, res) => r(res.statusCode!)));
    expect(code).toBe(404);
    const rl = await start({ defaultUser: "dev" });
    expect((await jpost(rl + "/asr/token", { model: "gpt-transcribe" })).status).toBe(404);
    expect((await (await fetch(t + "/config")).json()).asrMode).toBe("token");
  });
});

describe("/creator 没有中转", () => {
  it("CREATOR_RESUME 没开时不转发 X-Relay-Job,resume 400", async () => {
    reply = (_s, res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end("data: {}\n\n"); };
    const u = await start({ defaultUser: "dev" });
    await (await jpost(u + "/creator", { model: "gpt-6.1-sol", text: "hi", draft: {} }, { "X-Relay-Job": "j1" })).text();
    expect(seen[0].headers["x-relay-job"]).toBeUndefined();
    expect((await jpost(u + "/creator", { resume: true }, { "X-Relay-Job": "j1" })).status).toBe(400);
  });
});

describe("Vercel 函数", () => {
  it("平台预解析的 JSON 对象和字符串同样按字节限制大小", async () => {
    const h = createHandler(base({ defaultUser: "dev" }));
    const body = { model: "gpt-6-luna", tpl: { name: "界".repeat(800000) } };
    for (const parsed of [body, JSON.stringify(body), Buffer.from(JSON.stringify(body))]) {
      const s = createServer((req, res) => { req.resume(); req.on("end", () => { (req as any).body = parsed; void h(req, res); }); });
      servers.push(s);
      await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
      const r = await jpost(`http://127.0.0.1:${(s.address() as AddressInfo).port}/translate`, {});
      expect(r.status).toBe(413);
    }
    expect(seen).toHaveLength(0);
  });
  it("createHandler 接受平台已解析好的 req.body(对象、字符串或 Buffer)", async () => {
    const h = createHandler(base({ defaultUser: "dev", textKey: "k" }));
    reply = (_s, res) => json(res, { choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, src: "a", tgt: "b" }], memory: { add: [], drop: [] } }) } }] });
    for (const body of [{ model: "gpt-6-luna", tpl: {}, memo: [], context: [], segments: [{ id: 1, asr: "a" }] }, '{"model":"gpt-6-luna","segments":[]}', Buffer.from('{"model":"gpt-6-luna"}')]) {
      // 模拟 Vercel:流已经读完,body 挂在 req 上
      const s = createServer((req, res) => { req.resume(); req.on("end", () => { (req as any).body = body; void h(req, res); }); });
      servers.push(s);
      await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
      const r = await jpost(`http://127.0.0.1:${(s.address() as AddressInfo).port}/translate`, { ignored: true });
      expect(r.status).toBe(200);
      expect((await r.json()).items).toEqual([{ id: 1, src: "a", tgt: "b" }]);
    }
    expect(seen.map((x) => x.body.model)).toEqual(["gpt-6-luna", "gpt-6-luna", "gpt-6-luna"]);
  });
  it("req.body 的 getter 抛错(JSON 坏了)时 400", async () => {
    const h = createHandler(base({ defaultUser: "dev" }));
    const s = createServer((req, res) => { Object.defineProperty(req, "body", { get() { throw new Error("Invalid JSON"); } }); void h(req, res); });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const r = await jpost(`http://127.0.0.1:${(s.address() as AddressInfo).port}/translate`, {});
    expect(r.status).toBe(400); expect((await r.json()).error).toBe("invalid JSON");
  });
  it("去掉 /api 前缀(原地址或改写后的 __path 两种)", () => {
    expect(stripApiPrefix("/api/config")).toBe("/config");
    expect(stripApiPrefix("/api/asr/token?x=1")).toBe("/asr/token?x=1");
    expect(stripApiPrefix("/api?__path=speakers/judge&x=1")).toBe("/speakers/judge?x=1");
    expect(stripApiPrefix("/api?__path=templates%2Fa%20b")).toBe("/templates/a%20b");
    expect(stripApiPrefix("/api")).toBe("/");
    expect(stripApiPrefix("/apix")).toBe("/apix");
  });
});
