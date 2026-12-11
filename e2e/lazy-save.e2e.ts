// 长时间收音的负担:旧字幕淡出用 .recent 而不是 :has;字幕防抖 1 秒、按块只写变了的,会话列表 30 秒写一次,停止、页面隐藏、切走、导出时立刻写;费用 30 秒写一次
import type { Page } from "@playwright/test";
import { test, expect, openApp, reload, start, say, translated, lineKeys, storedLines } from "./fixtures";

/** IndexedDB 里存的某个会话的字幕(原文) */
const stored = async (page: Page, id: string) => (await storedLines(page, id)).map((l) => l.raw);
/** 每个字幕行:[原文, 是否 .recent, 译文的不透明度] */
const rows = (page: Page) => page.$$eval("#log .row", (rs) => rs.map((r) => [r.querySelector(".src")!.textContent, r.classList.contains("recent"), getComputedStyle(r.querySelector(".tgt")!).opacity]));
const savedCount = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("jls.sessions")!).find((s: any) => s.id === "sA").count);
const hide = (page: Page) => page.evaluate(() => { Object.defineProperty(document, "hidden", { value: true, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); });

test("only the newest two rows stay bright, through new lines, a merge and a reload", async ({ page }) => {
  await openApp(page);
  // 预置的一行:恢复后只有它一行,是最新的
  expect(await rows(page)).toEqual([["旧", true, "1"]]);
  await start(page);
  for (const x of ["これは一番目の文です", "これは二番目の文です", "これは三番目の文です"]) { await say(page, x); await page.waitForTimeout(50); }
  await translated(page, 1);
  await page.waitForFunction(() => window.__t.lines.every((l: any) => l.done));
  expect(await rows(page)).toEqual([["旧", false, "0.62"], ["これは一番目の文です", false, "0.62"], ["これは二番目の文です", true, "1"], ["これは三番目の文です", true, "1"]]);
  // 碎句并进上一条:行数不变,标记不乱
  await say(page, "はい");
  await page.waitForFunction(() => window.__t.lines.length === 4 && window.__t.lines.every((l: any) => l.done));
  expect((await rows(page)).map((r) => r.slice(1))).toEqual([[false, "0.62"], [false, "0.62"], [true, "1"], [true, "1"]]);
  await page.click("#go");
  await reload(page);
  expect((await rows(page)).map((r) => r.slice(1))).toEqual([[false, "0.62"], [false, "0.62"], [true, "1"], [true, "1"]]);
});

test("lines are saved a second after they settle; the session count and cost wait until hide", async ({ page }) => {
  await openApp(page);
  const cost0 = await page.evaluate(() => localStorage.getItem("jls.costAsr"));
  await start(page);
  await say(page, "保存のテストです");
  await translated(page, 1);
  // 字幕防抖 1 秒就写(只写最后一块);会话列表和费用还没写
  await expect.poll(() => stored(page, "sA")).toEqual(["旧", "保存のテストです"]);
  await page.waitForTimeout(500); // 收音一会儿,识别费用在涨
  expect(await savedCount(page)).toBe(1);
  expect(await page.evaluate(() => localStorage.getItem("jls.costAsr"))).toBe(cost0);
  await hide(page);
  await expect.poll(() => stored(page, "sA")).toEqual(["旧", "保存のテストです"]);
  expect(await savedCount(page)).toBe(2);
  expect(Number(await page.evaluate(() => localStorage.getItem("jls.costAsr")))).toBeGreaterThan(Number(cost0 || 0));
});

test("stopping writes at once; the home list and export see the new lines", async ({ page }) => {
  await openApp(page);
  await start(page);
  await say(page, "停止のテストです");
  await translated(page, 1);
  await page.click("#go");
  await expect.poll(() => stored(page, "sA")).toEqual(["旧", "停止のテストです"]);
  expect(await savedCount(page)).toBe(2);
  // 不停止就回首页:条数已经是新的,导出里有刚出的一句
  await start(page);
  await say(page, "首页のテストです");
  await translated(page, 2);
  await page.click("#toHome");
  await expect(page.locator("#sessList .card:has(h3:text-is('A')) .when")).toContainText("3");
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#sessList .card:has(h3:text-is('A')) .i-download")]);
  const text = await (await import("node:fs/promises")).readFile((await dl.path())!, "utf8");
  expect(text).toContain("T:首页のテストです");
  expect(await lineKeys(page, "sA")).toEqual(["lb:sA:0000"]);
});

test("following the newest line scrolls once per frame, and catches up when a hidden page is shown again", async ({ page }) => {
  await openApp(page);
  await start(page);
  const pos = () => page.evaluate(() => { const m = document.querySelector("#log")!; return [m.scrollTop, m.scrollHeight - m.clientHeight]; });
  const burst = (tag: string) => page.evaluate((t) => { for (let i = 0; i < 30; i++) window.__ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: t + i, transcript: `${t} これは${i}番目の文です` }); }, tag);
  // 一次来 30 句:同一个任务里还没滚(不再每句强制排版),下一帧滚到底
  const top = await page.evaluate(() => {
    for (let i = 0; i < 30; i++) window.__ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "a" + i, transcript: `a これは${i}番目の文です` });
    return document.querySelector("#log")!.scrollTop;
  });
  expect(top).toBe(0);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  const [t1, max1] = await pos();
  expect(max1).toBeGreaterThan(0);
  expect(t1).toBe(max1);
  // 后台时 rAF 不跑:回到前台立刻补上滚动
  await page.evaluate(() => { window.requestAnimationFrame = () => 1; }); // 排上了但不跑
  await burst("b");
  const [t2, max2] = await pos();
  expect(t2).toBeLessThan(max2);
  await page.evaluate(() => { Object.defineProperty(document, "hidden", { value: false, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); });
  const [t3, max3] = await pos();
  expect(t3).toBe(max3);
});
