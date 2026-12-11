import { describe, expect, it } from "vitest";
import { LineStore, patchTranslations, mergeLegacy, blockKey, type KV, type SavedLine } from "../src/linestore";

/** 内存里的 KV:记下每次 batch 写了哪些键、删了哪些键;fail 时整批失败(和 IndexedDB 事务一样不留半截) */
function memKV(init: Record<string, unknown> = {}) {
  const data = new Map(Object.entries(init));
  const kv: KV & { data: Map<string, unknown>; fail: boolean; log: { puts: string[]; dels: string[] }[]; reads: string[] } = {
    data, fail: false, log: [], reads: [],
    async entries(prefix) { kv.reads.push(prefix); return [...data].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)); },
    async put(k, v) { data.set(k, v); },
    async del(k) { data.delete(k); },
    async batch(puts, dels) {
      if (kv.fail) throw new DOMException("full", "QuotaExceededError");
      kv.log.push({ puts: puts.map(([k]) => k), dels: [...dels] });
      for (const [k, v] of puts) data.set(k, structuredClone(v));
      for (const k of dels) data.delete(k);
    },
  };
  return kv;
}
const mk = (n: number, from = 1): SavedLine[] => Array.from({ length: n }, (_, i) => ({ id: from + i, raw: "r" + (from + i), t: 1000 + from + i, done: true }));
const keys = (kv: ReturnType<typeof memKV>) => [...kv.data.keys()].filter((k) => k.startsWith("lb:") || k.startsWith("lines:")).sort();

describe("LineStore", () => {
  it("splits a session into blocks of 100 lines", async () => {
    for (const [n, blocks] of [[100, 1], [101, 2], [250, 3]] as const) {
      const kv = memKV(), st = new LineStore(kv, () => {});
      expect(await st.set("s1", mk(n))).toBe(true);
      expect(keys(kv)).toEqual(Array.from({ length: blocks }, (_, i) => blockKey("s1", i)));
      expect((kv.data.get(blockKey("s1", blocks - 1)) as SavedLine[]).length).toBe(n - (blocks - 1) * 100);
      const again = new LineStore(kv, () => {});
      await again.load("s1");
      expect(again.get("s1")).toEqual(mk(n));
    }
    expect(blockKey("s1", 2)).toBe("lb:s1:0002");
  });

  it("only writes the block that changed: appending, translating a line, or nothing new", async () => {
    const kv = memKV(), st = new LineStore(kv, () => {});
    await st.set("s1", mk(250));
    kv.log.length = 0;
    // 每次保存调用方都给全新的对象(main.ts 的 saveLines),按内容比
    await st.set("s1", [...mk(250), ...mk(1, 251)].map((l) => ({ ...l })));
    expect(kv.log).toEqual([{ puts: [blockKey("s1", 2)], dels: [] }]);
    const edited = mk(251).map((l) => (l.id === 5 ? { ...l, tgt: "T" } : { ...l }));
    await st.set("s1", edited);
    expect(kv.log[1]).toEqual({ puts: [blockKey("s1", 0)], dels: [] });
    await st.set("s1", edited.map((l) => ({ ...l })));
    expect(kv.log).toHaveLength(2); // 没变就不写
    // 填满第三块,再来一行开出第四块:只写新的一块
    await st.set("s1", [...edited, ...mk(49, 252)]);
    await st.set("s1", [...edited, ...mk(50, 252)]);
    expect(kv.log[3]).toEqual({ puts: [blockKey("s1", 3)], dels: [] });
  });

  it("deletes trailing blocks when lines go away, and everything on delete", async () => {
    const kv = memKV(), st = new LineStore(kv, () => {});
    await st.set("s1", mk(201));
    await st.set("s1", mk(200)); // 合并掉最后一行
    expect(keys(kv)).toEqual([blockKey("s1", 0), blockKey("s1", 1)]);
    expect(kv.log[1]).toEqual({ puts: [], dels: [blockKey("s1", 2)] });
    await st.set("s1", [...mk(149), ...mk(1, 151)]); // 删中间一行:第二块重写、长度变短
    expect((kv.data.get(blockKey("s1", 1)) as SavedLine[]).length).toBe(50);
    await st.set("s1", null);
    expect(keys(kv)).toEqual([]);
    expect(st.has("s1")).toBe(false);
    expect(st.get("s1")).toEqual([]);
  });

  it("deletes the blocks of a session that was never loaded", async () => {
    const kv = memKV({ [blockKey("s2", 0)]: mk(100), [blockKey("s2", 1)]: mk(3, 101), "lines:s2": mk(1), "lines:s20": mk(1) });
    const st = new LineStore(kv, () => {});
    await st.load("s1");
    expect(st.loaded("s2")).toBe(false);
    await st.set("s2", null);
    expect(keys(kv)).toEqual(["lines:s20"]);
  });

  it("migrates the old one-key format on the first write, in the same batch", async () => {
    const kv = memKV({ "lines:s1": mk(120), "lines:s10": mk(2), "s1": "media blob", "spk:s1": {} });
    const st = new LineStore(kv, () => {});
    await st.load("s1");
    expect(st.get("s1")).toEqual(mk(120));
    expect(kv.log).toEqual([]); // 只读不写:不再写的会话一直用旧键
    await st.set("s1", [...mk(120), ...mk(1, 121)]);
    expect(kv.log).toEqual([{ puts: [blockKey("s1", 0), blockKey("s1", 1)], dels: ["lines:s1"] }]);
    expect(keys(kv)).toEqual([blockKey("s1", 0), blockKey("s1", 1), "lines:s10"]);
    const again = new LineStore(kv, () => {});
    await again.load("s1");
    expect(again.get("s1")).toEqual(mk(121));
  });

  it("prefers blocks when an old key was left behind", async () => {
    const kv = memKV({ "lines:s1": mk(1), [blockKey("s1", 0)]: mk(2) });
    const st = new LineStore(kv, () => {});
    await st.load("s1");
    expect(st.get("s1")).toEqual(mk(2));
    await st.set("s1", mk(2));
    expect(kv.log).toEqual([{ puts: [], dels: ["lines:s1"] }]);
  });

  it("keeps the old data when a write fails, reports it, and retries the same blocks next time", async () => {
    const kv = memKV({ "lines:s1": mk(120) }), errors: unknown[] = [];
    const st = new LineStore(kv, (e) => errors.push(e));
    await st.load("s1");
    kv.fail = true;
    expect(await st.set("s1", mk(130))).toBe(false);
    expect(errors).toHaveLength(1);
    expect(keys(kv)).toEqual(["lines:s1"]);
    expect(kv.data.get("lines:s1")).toEqual(mk(120));
    expect(st.get("s1")).toEqual(mk(130)); // 页面上的还在,之后能再保存
    kv.fail = false;
    expect(await st.set("s1", mk(131))).toBe(true);
    expect(kv.log).toEqual([{ puts: [blockKey("s1", 0), blockKey("s1", 1)], dels: ["lines:s1"] }]);
    // 在已有块上失败:下次和失败前的内容比,照样重写那一块
    kv.fail = true;
    await st.set("s1", mk(132));
    kv.fail = false;
    await st.set("s1", mk(132));
    expect(kv.log[1]).toEqual({ puts: [blockKey("s1", 1)], dels: [] });
    expect(kv.data.get(blockKey("s1", 1))).toEqual(mk(32, 101));
  });

  it("loads only the current session at startup; others on ensureLoaded", async () => {
    const kv = memKV({ [blockKey("s1", 0)]: mk(1), [blockKey("s2", 0)]: mk(2), "lines:s3": mk(3) });
    const st = new LineStore(kv, () => {});
    await st.load("s1");
    expect(kv.reads.some((p) => p.includes("s2") || p.includes("s3"))).toBe(false);
    expect([st.loaded("s1"), st.loaded("s2")]).toEqual([true, false]);
    expect(st.get("s2")).toEqual([]);
    await Promise.all([st.ensureLoaded("s2"), st.ensureLoaded("s2"), st.ensureLoaded("s3")]);
    expect(st.get("s2")).toEqual(mk(2));
    expect(st.get("s3")).toEqual(mk(3));
    const n = kv.reads.length;
    await st.ensureLoaded("s2");
    expect(kv.reads.length).toBe(n);
  });

  it("a failed load is not marked loaded, so a later save can't blank the stored lines", async () => {
    const kv = memKV({ [blockKey("s2", 0)]: mk(2) });
    const st = new LineStore(kv, () => {});
    const entries = kv.entries;
    kv.entries = async () => { throw new Error("read failed"); };
    await expect(st.ensureLoaded("s2")).rejects.toThrow("read failed");
    expect(st.loaded("s2")).toBe(false);
    kv.entries = entries;
    await st.ensureLoaded("s2");
    expect(st.get("s2")).toEqual(mk(2));
  });

  it("a set while loading wins over what was read", async () => {
    const kv = memKV({ [blockKey("s2", 0)]: mk(2) });
    const st = new LineStore(kv, () => {});
    const p = st.ensureLoaded("s2");
    await st.set("s2", mk(3));
    await p;
    expect(st.get("s2")).toEqual(mk(3));
  });

  it("load without a session just checks the backend", async () => {
    const kv = memKV();
    kv.entries = async () => { throw new Error("denied"); };
    await expect(new LineStore(kv, () => {}).load(null)).rejects.toThrow("denied");
  });

  it("hands out copies, so callers can't mutate the cache", async () => {
    const st = new LineStore(memKV(), () => {});
    const arr: SavedLine[] = [{ id: 1 }];
    await st.set("s1", arr);
    arr.push({ id: 2 });
    st.get("s1").push({ id: 3 });
    expect(st.get("s1")).toEqual([{ id: 1 }]);
  });
});

describe("patchTranslations", () => {
  it("fills in returned lines by id and leaves the rest untouched", () => {
    const saved = [{ id: 1, raw: "x", done: false }, { id: 2, raw: "y", done: false }, { id: 3, src: "z", tgt: "Z", done: true }];
    const out = patchTranslations(saved, [{ id: 2, src: " y ", tgt: " Y " }]);
    expect(out).toEqual([{ id: 1, raw: "x", done: false }, { id: 2, raw: "y", src: "y", tgt: "Y", done: true }, saved[2]]);
    expect(saved[1].done).toBe(false);
  });
});

describe("mergeLegacy", () => {
  const cur = [{ id: 1, t: 100, raw: "a" }, { id: 2, t: 200, raw: "b" }];

  it("takes legacy lines as-is when there is nothing yet", () => {
    expect(mergeLegacy([], [{ id: 1, t: 1, raw: "x" }])).toEqual([{ id: 1, t: 1, raw: "x" }]);
  });

  it("appends lines written by the old version with ids continuing after the current ones", () => {
    const legacy = [{ id: 1, t: 300, raw: "c" }, { id: 2, t: 400, raw: "d" }];
    expect(mergeLegacy(cur, legacy)).toEqual([...cur, { id: 3, t: 300, raw: "c" }, { id: 4, t: 400, raw: "d" }]);
  });

  it("skips lines that are already there", () => {
    expect(mergeLegacy(cur, [{ id: 1, t: 100, raw: "a" }])).toBe(cur);
    expect(mergeLegacy(cur, [{ id: 1, t: 100, raw: "a" }, { id: 5, t: 500, raw: "e" }]).map((l) => l.id)).toEqual([1, 2, 3]);
  });
});
