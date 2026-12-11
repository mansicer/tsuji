import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// engine.ts 的 Worker 生命周期:闲置卸载、重新占用取消卸载、文件分析期间不卸载、模型字节转移给 Worker
vi.stubGlobal("location", { href: "http://localhost/" });
type Msg = { id: number; op: string; buf?: Uint8Array; pcm?: Float32Array };
class FakeWorker {
  static all: FakeWorker[] = [];
  /** 收到 embed 时先不回,测试里手动放行 */
  static holdEmbed = false;
  sent: Msg[] = []; sentLen: number[] = []; terminated = false; parked: Msg[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null; onerror = null; onmessageerror = null;
  constructor() { FakeWorker.all.push(this); }
  postMessage(m: Msg, tr: Transferable[] = []) {
    const copy = structuredClone(m, { transfer: tr }) as Msg; // 和浏览器一样:转移后发送方的 buffer 被清空
    this.sent.push(copy); this.sentLen.push(m.buf ? m.buf.byteLength : -1); // 转移后读到的发送方长度
    if (copy.op === "embed" && FakeWorker.holdEmbed) this.parked.push(copy); else this.reply(copy);
  }
  reply(m: Msg) { Promise.resolve().then(() => this.onmessage?.({ data: { id: m.id, ...(m.op === "embed" ? { vec: new Float32Array(192) } : {}) } })); }
  terminate() { this.terminated = true; }
}
let E: typeof import("../src/spk/engine");
const fetches: string[] = [];
beforeEach(async () => {
  vi.useFakeTimers(); vi.resetModules(); FakeWorker.all = []; FakeWorker.holdEmbed = false; fetches.length = 0;
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("fetch", vi.fn(async (u: string) => { fetches.push(u); return new Response(new Uint8Array(1000), { headers: { "content-length": "1000" } }); }));
  E = await import("../src/spk/engine");
});
afterEach(() => { vi.useRealTimers(); });
const live = () => FakeWorker.all.filter((w) => !w.terminated);

describe("spk engine worker lifecycle", () => {
  it("模型字节转移给 Worker(发送方 byteLength 变 0),进度照常", async () => {
    const pct: number[] = [];
    await E.loadModel((p) => pct.push(p));
    const w = FakeWorker.all[0], i = w.sent.findIndex((m) => m.op === "load");
    expect(w.sent[i].buf!.byteLength).toBe(1000); // Worker 收到完整字节
    expect(w.sentLen[i]).toBe(0); // 发送方的 buffer 在 postMessage 后已被转走(没复制)
    expect(pct.at(-1)).toBe(1);
  });
  it("没人占用:闲置 IDLE_MS 后卸掉 Worker,下次重新加载", async () => {
    const rel = E.holdEngine();
    await E.loadModel(); await E.embed(new Float32Array(16000));
    rel();
    await vi.advanceTimersByTimeAsync(E.IDLE_MS - 1);
    expect(live().length).toBe(1); expect(E.engineLoaded()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(live().length).toBe(0); expect(E.engineLoaded()).toBe(false);
    await E.embed(new Float32Array(16000)); // 自动重新加载
    expect(FakeWorker.all.length).toBe(2); expect(fetches.length).toBe(2);
  });
  it("闲置期间重新占用:取消卸载,不重新加载", async () => {
    let rel = E.holdEngine(); await E.loadModel(); rel();
    await vi.advanceTimersByTimeAsync(E.IDLE_MS / 2);
    rel = E.holdEngine();
    await vi.advanceTimersByTimeAsync(E.IDLE_MS * 2);
    expect(live().length).toBe(1);
    await E.embed(new Float32Array(16000));
    expect(FakeWorker.all.length).toBe(1); expect(fetches.length).toBe(1);
    rel(); rel(); // 重复释放无害
    await vi.advanceTimersByTimeAsync(E.IDLE_MS);
    expect(live().length).toBe(0);
  });
  it("另一方(文件分析)还占着:实时那边释放了也不卸载", async () => {
    const liveRel = E.holdEngine(), fileRel = E.holdEngine();
    await E.loadModel(); liveRel();
    await vi.advanceTimersByTimeAsync(E.IDLE_MS * 3);
    expect(live().length).toBe(1);
    fileRel();
    await vi.advanceTimersByTimeAsync(E.IDLE_MS);
    expect(live().length).toBe(0);
  });
  it("声纹还在算:不卸载,算完再计时", async () => {
    const rel = E.holdEngine(); await E.loadModel();
    FakeWorker.holdEmbed = true;
    const p = E.embed(new Float32Array(16000));
    await vi.advanceTimersByTimeAsync(0);
    rel();
    await vi.advanceTimersByTimeAsync(E.IDLE_MS * 2);
    const w = FakeWorker.all[0]; expect(w.terminated).toBe(false);
    w.reply(w.parked.shift()!); await p;
    await vi.advanceTimersByTimeAsync(E.IDLE_MS);
    expect(w.terminated).toBe(true);
  });
});
