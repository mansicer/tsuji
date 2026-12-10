// 长时间收音的负担:旧字幕淡出用 .recent 而不是 :has;字幕和会话列表防抖保存,停止、页面隐藏、切走、导出时立刻写;费用 30 秒写一次
import type { Page } from "@playwright/test";
import { test, expect, openApp, reload, start, say, translated, idbKeys } from "./fixtures";

/** IndexedDB 里存的某个会话的字幕(原文) */
const stored = (page: Page, id: string) =>
  page.evaluate((k) => new Promise<string[]>((r) => {
    const q = indexedDB.open("jls", 1);
    q.onsuccess = () => { const g = q.result.transaction("files").objectStore("files").get(k); g.onsuccess = () => r((g.result || []).map((l: any) => l.raw)); };
  }), "lines:" + id);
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

test("lines and the session count are written on hide, not after every line", async ({ page }) => {
  await openApp(page);
  const cost0 = await page.evaluate(() => localStorage.getItem("jls.costAsr"));
  await start(page);
  await say(page, "保存のテストです");
  await translated(page, 1);
  await page.waitForTimeout(1500); // 收音一会儿,识别费用在涨
  // 还在防抖里:存储没变
  expect(await stored(page, "sA")).toEqual(["旧"]);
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
  expect(await idbKeys(page)).toContain("lines:sA");
});
