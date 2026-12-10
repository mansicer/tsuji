// translate.ts:模板哈希覆盖全部进提示词的字段、只发一次模板(409 补传)、超时和失败重试一次(会话被清空时不重试、不重复计费)
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config", () => ({ VAD: 0.2 }));
vi.mock("../src/dom", () => ({ $: () => ({ textContent: "", replaceChildren() {} }), el: () => ({}), flash: vi.fn() }));
vi.mock("../src/api", async (orig) => ({ ...(await orig<typeof import("../src/api")>()), translate: vi.fn() }));

import * as api from "../src/api";
import { cfg, lines, state, type Line } from "../src/state";
import { initTranslate, pumpTranslate, sendBatch, tplHashOf, mtTimeout } from "../src/translate";
import { tplHash } from "../server/tplcache";

const tr = api.translate as unknown as ReturnType<typeof vi.fn>;
const TPL = { name: "Show", source: "ja", target: "zh-Hans", description: "bg", style: "st", asrPrompt: "ap", glossary: "@羊宮 | ようみや | 羊宫" };
const ok = (b: any) => ({ items: b.segments.map((s: any) => ({ id: s.id, src: s.asr, tgt: "T:" + s.asr })), memory: { add: [], drop: [] }, usage: [{ model: b.model, usage: { prompt_tokens: 1, completion_tokens: 1 } }] });
const body = { model: "m", memo: [], context: [], segments: [{ id: 1, asr: "a" }] };

describe("模板哈希", () => {
  it("和服务器算法一致;任何一个进提示词的字段变了哈希都变", async () => {
    const h = await tplHashOf(TPL);
    expect(h).toMatch(/^[0-9a-f]{64}$/); expect(h).toBe(tplHash(TPL));
    expect(await tplHashOf({ ...TPL })).toBe(h);
    for (const k of Object.keys(TPL) as (keyof typeof TPL)[]) expect(await tplHashOf({ ...TPL, [k]: TPL[k] + "x" }), k).not.toBe(h);
    expect(await tplHashOf({ ...TPL, glossary: TPL.glossary + "\n用語 | | 术语" })).not.toBe(h);
  });
});

describe("sendBatch", () => {
  beforeEach(() => { tr.mockReset(); });
  it("服务器不支持 tplHash:每次都带全文,不带哈希", async () => {
    api.caps.tplHash = false;
    const send = vi.fn(async (b: any) => ok(b));
    await sendBatch(body, { ...TPL, name: "old" }, undefined, send); await sendBatch(body, { ...TPL, name: "old" }, undefined, send);
    for (const [b] of send.mock.calls) { expect(b.tpl).toBeTruthy(); expect(b.tplHash).toBeUndefined(); }
  });
  it("第一批带全文和哈希,之后只带哈希;409 时带全文重发同一批;别的错误照抛", async () => {
    api.caps.tplHash = true;
    const tp = { ...TPL, name: "s1" }, h = await tplHashOf(tp);
    const send = vi.fn(async (b: any) => ok(b));
    await sendBatch(body, tp, undefined, send); await sendBatch(body, tp, undefined, send);
    expect(send.mock.calls[0][0]).toMatchObject({ tpl: tp, tplHash: h });
    expect(send.mock.calls[1][0].tplHash).toBe(h); expect(send.mock.calls[1][0].tpl).toBeUndefined();
    // 服务器丢了缓存
    send.mockReset();
    send.mockImplementationOnce(async () => { throw new api.ApiError(409, "template needed"); }).mockImplementation(async (b: any) => ok(b));
    const r = await sendBatch(body, tp, undefined, send);
    expect(r.items[0].tgt).toBe("T:a");
    expect(send.mock.calls.map(([b]) => !!b.tpl)).toEqual([false, true]);
    expect(send.mock.calls[1][0].segments).toEqual(body.segments);
    // 换了模板(例如会话语言变了):新哈希,又带全文
    send.mockClear();
    await sendBatch(body, { ...tp, target: "en" }, undefined, send);
    expect(send.mock.calls[0][0].tpl.target).toBe("en");
    send.mockReset(); send.mockImplementation(async () => { throw new api.ApiError(400, "bad"); });
    await expect(sendBatch(body, tp, undefined, send)).rejects.toThrow("bad");
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("pumpTranslate 超时和重试", () => {
  let gen = 0;
  const addMtCost = vi.fn(), renderLine = vi.fn();
  const queue: Line[] = [], history: Line[] = [];
  const line = (id: number): Line => ({ id, raw: "r" + id, src: "", tgt: "", t: 0 } as unknown as Line);
  const run = async (n = 1) => { const ls = Array.from({ length: n }, (_, i) => line(i + 1)); lines.splice(0, lines.length, ...ls); queue.push(...ls); await pumpTranslate(); await vi.waitFor(() => expect(state.translating).toBe(false)); return ls; };
  beforeEach(() => {
    vi.useRealTimers(); tr.mockReset(); addMtCost.mockReset(); renderLine.mockReset(); gen = 0; queue.length = history.length = 0;
    api.caps.tplHash = false;
    Object.assign(cfg, { tpl: { id: "t1", ...TPL }, mtModel: "m", mtEffort: "medium" });
    initTranslate({ queue, history, sessKey: () => "k", curGen: () => gen, renderLine, addMtCost, lat: { mt: 0, mtAvg: 0 }, mtHist: [], diag: { err: 0 }, showLat() {} });
  });
  it("超时按推理强度:high 35 秒,其余 15 秒", () => {
    expect(mtTimeout("high")).toBe(35000); expect(mtTimeout("medium")).toBe(15000); expect(mtTimeout("")).toBe(15000);
  });
  it("超时中止后重试一次成功:译文写上,只按成功那次计费", async () => {
    vi.useFakeTimers();
    tr.mockImplementationOnce((_b: any, signal: AbortSignal) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")))))
      .mockImplementation(async (b: any) => ok(b));
    const ls = Array.from({ length: 2 }, (_, i) => line(i + 1)); lines.splice(0, lines.length, ...ls); queue.push(...ls);
    const p = pumpTranslate();
    await vi.advanceTimersByTimeAsync(14999); expect(tr).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); await p;
    expect(tr).toHaveBeenCalledTimes(2);
    expect(tr.mock.calls[1][0]).toEqual(tr.mock.calls[0][0]); // 同一批、同一份请求
    expect(ls.map((l) => l.tgt)).toEqual(["T:r1", "T:r2"]); expect(ls.some((l) => l.failed)).toBe(false);
    expect(addMtCost).toHaveBeenCalledTimes(1);
  });
  it("两次都失败才标失败", async () => {
    tr.mockRejectedValue(new TypeError("Failed to fetch"));
    const ls = await run(2);
    expect(tr).toHaveBeenCalledTimes(2);
    expect(ls.every((l) => l.failed)).toBe(true); expect(addMtCost).not.toHaveBeenCalled();
  });
  it("4xx 不重试", async () => {
    tr.mockRejectedValue(new api.ApiError(400, "model not allowed"));
    const ls = await run();
    expect(tr).toHaveBeenCalledTimes(1); expect(ls[0].failed).toBe(true);
  });
  it("失败时会话已被清空:不重试,也不动页面上的行", async () => {
    tr.mockImplementation(async () => { gen++; throw new TypeError("Failed to fetch"); });
    const ls = await run();
    expect(tr).toHaveBeenCalledTimes(1); expect(ls[0].failed).toBeUndefined(); expect(renderLine).not.toHaveBeenCalled();
  });
  it("重试途中会话被清空:重试的结果不写回", async () => {
    tr.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockImplementation(async (b: any) => { gen++; return ok(b); });
    const ls = await run();
    expect(tr).toHaveBeenCalledTimes(2); expect(ls[0].tgt).toBe(""); expect(renderLine).not.toHaveBeenCalled();
    expect(addMtCost).toHaveBeenCalledTimes(1); // 回来的 usage 照算(请求确实做了)
  });
});
