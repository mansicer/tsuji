// 字幕记录的持久化。localStorage 每个站点只有约 5 MB,会话多了会写满,所以存 IndexedDB。
// 每个会话按 100 行一块存成 lb:<会话>:<块号>(块号补零到 4 位,键的顺序就是块的顺序),保存时只写内容变了的块:
// 收音中每次保存通常只写最后一块,不再整场重写。更早的版本整场存一个 lines:<会话>,读的时候照样认,下次写入时同一个事务里换成块、删掉旧键。
// 启动时只读当前会话;其他会话切换、导出、翻译写回时 ensureLoaded 再读。读进来的会话 get 同步返回。写入失败交给 onError 提示用户。

import type { Basis } from "./spk/judge";
import type { NameSrc } from "./spk/live-schedule";

/** 存储里的一行字幕(字段见 main.ts 的 saveLines) */
export interface SavedLine {
  id: number; raw?: string; src?: string; tgt?: string; t?: number; done?: boolean;
  /** 文件会话:在媒体里的起止毫秒 */
  s?: number; e?: number;
  /** 实时会话:音频时钟上的起止毫秒(Line.aStart / aEnd) */
  as?: number; ae?: number;
  /** 说话人:名字、颜色序号、GPT 判定依据 */
  k?: string; kc?: number; kb?: Basis;
  /** 实时说话人(Line.lspk):组号、名字、名字来源、余弦 */
  lg?: number | null; ln?: string | null; ls?: NameSrc | null; lc?: number;
  /** 很早的版本把原文 / 译文存成 ja / zh */
  ja?: string; zh?: string;
  [k: string]: unknown;
}

/** 键值存储后端:IndexedDB,不可用时退回 localStorage */
export interface KV {
  entries(prefix: string): Promise<[string, unknown][]>;
  put(key: string, value: unknown): Promise<unknown>;
  del(key: string): Promise<unknown>;
  /** 一起写入和删除:要么全成,要么全不成(换块格式时新块写成之前旧键不能先删) */
  batch(puts: [string, unknown][], dels: string[]): Promise<unknown>;
}

export const BLOCK = 100;
const OLD = "lines:";
export const blockKey = (id: string, n: number): string => `lb:${id}:${String(n).padStart(4, "0")}`;
const blockPrefix = (id: string): string => `lb:${id}:`;

/** 后端里现在存着什么:每块的内容(按块号,可能有空洞),以及还有没有旧格式的 lines:<会话> */
interface Disk { blocks: (SavedLine[] | undefined)[]; old: boolean }
/** lines:内存里的字幕(undefined = 还没读);disk:后端的样子(undefined = 还不知道,写之前先读) */
interface Rec { lines?: SavedLine[]; disk?: Disk }

export class LineStore {
  private recs = new Map<string, Rec>();
  private loading = new Map<string, Promise<void>>();
  /** 写入排队:每次写的时候再和后端比,连着几次保存只有第一次真写 */
  private q: Promise<unknown> = Promise.resolve();
  constructor(private kv: KV, private onError: (e: unknown) => void) {}

  /** 启动时:读入当前会话,顺便确认后端能用(不能用就抛错,换下一种存储) */
  async load(id?: string | null): Promise<void> { await (id ? this.ensureLoaded(id) : this.kv.entries(blockPrefix("\uffff"))); }

  /** 读入一个会话的字幕(读过就直接返回)。读失败会抛错,不标记为已读,免得之后的保存盖掉后端里的旧字幕 */
  ensureLoaded(id: string): Promise<void> {
    if (this.loaded(id)) return Promise.resolve();
    let p = this.loading.get(id);
    if (!p) {
      p = this.read(id).then(({ disk, lines }) => { const r = this.rec(id); r.disk ??= disk; r.lines ??= lines; }) // 读的时候已经 set 过就以 set 的为准
        .finally(() => this.loading.delete(id));
      this.loading.set(id, p);
    }
    return p;
  }
  loaded(id: string): boolean { return !!this.recs.get(id)?.lines; }
  has(id: string): boolean { return !!this.recs.get(id)?.lines?.length; }
  /** 返回副本:调用方改数组不会让缓存和后端悄悄分叉。没读入的会话返回空数组 */
  get(id: string): SavedLine[] { return [...(this.recs.get(id)?.lines || [])]; }

  /** 空数组或 null 表示删除。缓存立即更新(之后 get 就是这份);返回后端是否写成功 */
  set(id: string, lines: SavedLine[] | null): Promise<boolean> {
    this.rec(id).lines = lines ? [...lines] : [];
    const p = this.q.then(() => this.write(id)).then(() => true, (e) => (this.onError(e), false));
    this.q = p;
    return p;
  }

  private rec(id: string): Rec { let r = this.recs.get(id); if (!r) this.recs.set(id, (r = {})); return r; }
  /** 读后端:有块用块拼成整场,没有块才用旧格式 */
  private async read(id: string): Promise<{ disk: Disk; lines: SavedLine[] }> {
    const [bs, olds] = await Promise.all([this.kv.entries(blockPrefix(id)), this.kv.entries(OLD + id)]);
    const blocks: (SavedLine[] | undefined)[] = [];
    for (const [k, v] of bs) { const n = Number(k.slice(blockPrefix(id).length)); if (Number.isInteger(n) && n >= 0 && Array.isArray(v)) blocks[n] = v; }
    const old = olds.find(([k]) => k === OLD + id); // 前缀也会匹配到 lines:<id>xxx
    const have = blocks.filter(Boolean) as SavedLine[][];
    return { disk: { blocks, old: !!old }, lines: have.length ? have.flat() : old && Array.isArray(old[1]) ? old[1] : [] };
  }
  private async write(id: string): Promise<void> {
    const r = this.rec(id), d = (r.disk ??= (await this.read(id)).disk);
    const lines = r.lines || [], next: SavedLine[][] = [], puts: [string, unknown][] = [], dels: string[] = [];
    for (let i = 0; i * BLOCK < lines.length; i++) {
      const b = lines.slice(i * BLOCK, (i + 1) * BLOCK); next.push(b);
      if (!sameBlock(b, d.blocks[i])) puts.push([blockKey(id, i), b]);
    }
    for (let i = next.length; i < d.blocks.length; i++) if (d.blocks[i]) dels.push(blockKey(id, i)); // 行变少了:多出来的块删掉
    if (d.old) dels.push(OLD + id);
    if (!puts.length && !dels.length) return;
    await this.kv.batch(puts, dels);
    r.disk = { blocks: next, old: false }; // 写成功才更新;失败的话下次照旧和老内容比,会重写
  }
}

/** 同一块的内容没变:逐行逐字段比(不做序列化),只有对象字段(说话人依据等)才转 JSON 比 */
function sameBlock(a: SavedLine[], b: SavedLine[] | undefined): boolean {
  if (!b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && !sameLine(a[i], b[i])) return false;
  return true;
}
function sameLine(a: SavedLine, b: SavedLine): boolean {
  for (const k in a) { const x = a[k], y = b[k]; if (x !== y && !(typeof x === "object" && x && typeof y === "object" && y && JSON.stringify(x) === JSON.stringify(y))) return false; }
  for (const k in b) if (!(k in a) && b[k] !== undefined) return false; // 读回来的可能少了值为 undefined 的键(localStorage 走 JSON)
  return true;
}

/** 会话切走后才回来的翻译结果:按 id 写回那个会话存着的行 */
export function patchTranslations(saved: SavedLine[], items: { id: number; src: string; tgt: string }[]): SavedLine[] {
  const byId = new Map(items.map((it) => [it.id, it]));
  return saved.map((l) => {
    const it = byId.get(l.id);
    return it ? { ...l, src: it.src.trim(), tgt: it.tgt.trim(), done: true } : l;
  });
}

/**
 * 迁移后又用旧版记的字幕(旧版只认 localStorage):接在现有记录后面。
 * 旧版那边从 id 1 重新编号,所以 id 顺延;同一行(时间和原文都相同)已经有了就跳过
 */
export function mergeLegacy(current: SavedLine[], legacy: SavedLine[]): SavedLine[] {
  if (!current.length) return legacy;
  const key = (l: SavedLine) => `${l.t}|${l.raw}`;
  const seen = new Set(current.map(key));
  let next = current.reduce((m, l) => Math.max(m, l.id || 0), 0);
  const added = legacy.filter((l) => !seen.has(key(l))).map((l) => ({ ...l, id: ++next }));
  return added.length ? [...current, ...added] : current;
}
