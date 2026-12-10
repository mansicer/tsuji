// 服务器上的模板存储:自托管用文件(DATA_DIR),Vercel 用 Upstash Redis(REST,每个用户一个 hash)
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type Tpl = Record<string, unknown> & { id: string };
export interface TemplateStore {
  list(user: string): Promise<Tpl[]>;
  put(user: string, tp: Tpl): Promise<void>;
  del(user: string, id: string): Promise<void>;
}
export interface RedisCfg { url: string; token: string }

const userHash = (user: string) => createHash("sha256").update(user).digest("hex").slice(0, 16);

/** DATA_DIR/users/<sha256(user) 前 16 位>/templates.json,写临时文件再改名 */
export function fileStore(dataDir: string): TemplateStore {
  const file = (user: string) => join(dataDir, "users", userHash(user), "templates.json");
  async function load(user: string): Promise<Tpl[]> {
    try { const j = JSON.parse(await readFile(file(user), "utf8")); return Array.isArray(j.templates) ? j.templates : []; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  }
  // 同一用户的写入排队,免得两个并发请求互相覆盖
  const queues = new Map<string, Promise<unknown>>();
  function edit(user: string, fn: (list: Tpl[]) => void): Promise<void> {
    const run = (queues.get(user) || Promise.resolve()).catch(() => {}).then(async () => {
      const list = await load(user), f = file(user);
      fn(list);
      await mkdir(join(f, ".."), { recursive: true });
      const tmp = `${f}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(tmp, JSON.stringify({ templates: list }));
      await rename(tmp, f);
    });
    queues.set(user, run);
    return run;
  }
  return {
    list: load,
    put: (user, tp) => edit(user, (list) => { const i = list.findIndex((x) => x.id === tp.id); if (i >= 0) list[i] = tp; else list.push(tp); }),
    del: (user, id) => edit(user, (list) => { const i = list.findIndex((x) => x.id === id); if (i >= 0) list.splice(i, 1); }),
  };
}

/** Upstash Redis REST:键 tsuji:tpl:<sha256(user) 前 16 位>,字段 = 模板 id,值 = 模板 JSON */
export function redisStore(cfg: RedisCfg): TemplateStore {
  async function cmd(...args: string[]): Promise<unknown> {
    const r = await fetch(cfg.url.replace(/\/$/, ""), { method: "POST", headers: { Authorization: "Bearer " + cfg.token, "Content-Type": "application/json" }, body: JSON.stringify(args) });
    const j = (await r.json().catch(() => ({}))) as { result?: unknown; error?: string };
    if (!r.ok || j.error) throw new Error("redis: " + (j.error || `HTTP ${r.status}`));
    return j.result;
  }
  const key = (user: string) => "tsuji:tpl:" + userHash(user);
  return {
    async list(user) {
      const flat = ((await cmd("HGETALL", key(user))) || []) as string[], out: Tpl[] = [];
      for (let i = 1; i < flat.length; i += 2) { try { out.push(JSON.parse(flat[i])); } catch { /* 坏数据跳过 */ } }
      // hash 不保证顺序,按更新时间排
      return out.sort((a, b) => (Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0));
    },
    async put(user, tp) { await cmd("HSET", key(user), tp.id, JSON.stringify(tp)); },
    async del(user, id) { await cmd("HDEL", key(user), id); },
  };
}

/** 环境变量里的 Redis:Vercel 的 KV_* 或 Upstash 的 UPSTASH_REDIS_REST_* */
export function redisFromEnv(env: NodeJS.ProcessEnv): RedisCfg | undefined {
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL, token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url, token } : undefined;
}
