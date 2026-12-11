// 字幕存储:从 localStorage 迁到 IndexedDB、和旧版数据合并、写满时提示、存储全被禁用时照常可用
import { test, expect, openApp, reload, start, say, translated, lines, lineKeys, storedLines } from "./fixtures";

test("subtitles saved by the old version move to IndexedDB", async ({ page }) => {
  await openApp(page);
  expect(await lines(page)).toEqual([["旧", "旧译"]]);
  expect(await lineKeys(page, "sA")).toEqual(["lb:sA:0000"]);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes("lines")))).toEqual([]);
});

test("other sessions load when exported or opened; an old one-key session turns into blocks on its next save", async ({ page }) => {
  await openApp(page);
  // 更早的版本把整场存成一个 lines:<会话>
  await page.evaluate(() => new Promise((r) => { const q = indexedDB.open("jls", 1); q.onsuccess = () => { const tx = q.result.transaction("files", "readwrite"); tx.objectStore("files").put([{ id: 1, raw: "B旧", src: "B旧", tgt: "B旧译", t: Date.now(), done: true }], "lines:sB"); tx.oncomplete = r; }; }));
  await reload(page);
  await page.click("#toHome");
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#sessList .card:has(h3:text-is('B')) .i-download")]);
  expect(await (await import("node:fs/promises")).readFile((await dl.path())!, "utf8")).toContain("B旧译");
  await page.click("#sessList .card:has(h3:text-is('B')) .btn.primary");
  await expect(page.locator("#title")).toHaveText("B");
  expect(await lines(page)).toEqual([["B旧", "B旧译"]]);
  expect(await lineKeys(page, "sB")).toEqual(["lines:sB"]); // 只读不改
  await start(page); await say(page, "Bの新しい文");
  await translated(page, 1);
  await page.click("#go");
  await expect.poll(() => lineKeys(page, "sB")).toEqual(["lb:sB:0000"]);
  expect((await storedLines(page, "sB")).map((l) => l.raw)).toEqual(["B旧", "Bの新しい文"]);
});

test("lines the old version wrote after migration are appended", async ({ page }) => {
  await openApp(page);
  await page.evaluate(() => localStorage.setItem("jls.slines.sA", JSON.stringify([{ id: 1, raw: "旧版", src: "旧版", tgt: "旧版译", t: Date.now(), done: true }])));
  await reload(page);
  expect(await page.evaluate(() => window.__t.lines.map((l: any) => [l.id, l.raw]))).toEqual([[1, "旧"], [2, "旧版"]]);
  expect(await page.evaluate(() => localStorage.getItem("jls.slines.sA"))).toBeNull();
});

test("a full IndexedDB shows a warning and keeps the line on screen", async ({ page }) => {
  await openApp(page);
  await page.evaluate(() => { IDBObjectStore.prototype.put = function () { throw new DOMException("full", "QuotaExceededError"); }; });
  await start(page); await say(page, "テスト");
  await translated(page, 1);
  await expect(page.locator("#partial")).toContainText("storage is full");
  expect((await lines(page)).some(([raw]: string[]) => raw.includes("テスト"))).toBe(true);
});

test("the app still starts with localStorage and IndexedDB both disabled", async ({ page }) => {
  const errors = await openApp(page, () => {
    const deny = () => { throw new DOMException("denied", "SecurityError"); };
    Object.defineProperty(window, "localStorage", { get: deny, configurable: true });
    // 预置数据靠 sessionStorage 判断是否已写过;这里让它直接跳过
    Object.defineProperty(window, "sessionStorage", { value: { getItem: () => "1", setItem() {} }, configurable: true });
    Object.defineProperty(window, "indexedDB", { get: deny, configurable: true });
  });
  expect(errors).toEqual([]);
  await expect(page.locator("#sessList")).toBeAttached();
});
