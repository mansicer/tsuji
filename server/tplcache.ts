// /translate 的模板缓存(tplHash → 模板,见 docs/server-api.md):只在内存里,按用户分开,按最近使用淘汰。
// 丢了(重启、Vercel 换实例、被淘汰)没关系:服务器回 409,客户端补传全文
import { createHash } from "node:crypto";
import { tplCanon, type TranslateTpl } from "../src/shared/translate";

/** 客户端算的同一个哈希:SHA-256(tplCanon(tpl)) 的 hex */
export const tplHash = (t: TranslateTpl) => createHash("sha256").update(tplCanon(t)).digest("hex");

/** perUser:每个用户最多几条;maxChars:全部模板文字加起来的上限(模板最大约 BODY_MAX,按大小比按条数更能控住内存) */
export function tplCache(perUser = 20, maxChars = 32 * 1048576) {
  const users = new Map<string, Map<string, { tpl: TranslateTpl; n: number }>>(); // 两层都按插入顺序 = 最近使用在后
  let total = 0;
  const touch = (user: string) => { const m = users.get(user) || new Map(); users.delete(user); users.set(user, m); return m; };
  const drop = (user: string, m: Map<string, { n: number }>, h: string) => { total -= m.get(h)!.n; m.delete(h); if (!m.size) users.delete(user); };
  return {
    get(user: string, h: string): TranslateTpl | undefined {
      const e = users.get(user)?.get(h);
      if (!e) return;
      const m = touch(user); m.delete(h); m.set(h, e);
      return e.tpl;
    },
    put(user: string, h: string, tpl: TranslateTpl): void {
      const m = touch(user);
      if (m.has(h)) drop(user, m, h);
      users.set(user, m); // drop 可能把空的用户删了
      // Keep only the fields represented by the canonical hash/size accounting.
      const { name, source, target, description, style, asrPrompt, glossary } = tpl;
      const cached = { name, source, target, description, style, asrPrompt, glossary };
      const n = tplCanon(cached).length; m.set(h, { tpl: cached, n }); total += n;
      if (m.size > perUser) drop(user, m, m.keys().next().value!);
      while (total > maxChars && users.size) { const [u, um] = users.entries().next().value!; drop(u, um, um.keys().next().value!); }
    },
    size: () => ({ users: users.size, entries: [...users.values()].reduce((a, m) => a + m.size, 0), chars: total }),
  };
}
