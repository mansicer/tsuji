// 收音中断和识别连接的恢复:iOS 后台静音 / Android 音轨结束后自动重开麦克风并在字幕里记一行「已中断」;
// 识别连接断开后指数退避重连、online 时立即重连、发送缓冲积压时主动重连
import type { Page } from "@playwright/test";
import { test, expect, openApp, start, say, translated, reload } from "./fixtures";

/** 记下每次 getUserMedia 拿到的流和参数;visibilityState 改成可控的(window.__vis) */
function hooks() {
  const w = window as any, md = navigator.mediaDevices, real = md.getUserMedia.bind(md);
  w.__gum = []; w.__gumArgs = []; w.__vis = "visible";
  md.getUserMedia = async (c?: MediaStreamConstraints) => { w.__gumArgs.push(JSON.stringify(c)); const s = await real(c); w.__gum.push(s); return s; };
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => w.__vis });
  Object.defineProperty(document, "hidden", { configurable: true, get: () => w.__vis !== "visible" });
}
const gums = (page: Page) => page.evaluate(() => (window as any).__gum.length as number);
const setVis = (page: Page, v: string) => page.evaluate((x) => { (window as any).__vis = x; document.dispatchEvent(new Event("visibilitychange")); }, v);
/** 当前音轨:muted 改成 true 并发 mute(系统暂停了麦克风,iOS 的假帧这里还在送,所以靠 muted 判断) */
const muteTrack = (page: Page) => page.evaluate(() => {
  const g = (window as any).__gum, tr = g[g.length - 1].getAudioTracks()[0];
  Object.defineProperty(tr, "muted", { configurable: true, get: () => true });
  tr.dispatchEvent(new Event("mute"));
});
const clock = (page: Page) => page.evaluate(() => window.__t.liveAudio.now() as number);

test("iOS-style background mute: a note row records the gap, the mic is re-acquired, the connection is kept", async ({ page }) => {
  const errors = await openApp(page, hooks);
  await start(page);
  await page.waitForFunction(() => window.__t.liveAudio.now() > 500);
  await setVis(page, "hidden");
  await muteTrack(page);
  await page.waitForTimeout(1500);
  expect(await gums(page)).toBe(1); // 后台不重开
  await setVis(page, "visible");
  await page.waitForTimeout(2500);
  expect(await gums(page)).toBe(1); // 先等系统自己 unmute
  await page.waitForFunction(() => (window as any).__gum.length === 2, null, { timeout: 10_000 }); // 等够 5 秒还静音:重开
  const args = await page.evaluate(() => (window as any).__gumArgs);
  expect(args[1]).toBe(args[0]); // 同样的参数
  const row = page.locator("#log .gap");
  await expect(row).toHaveCount(1, { timeout: 5000 });
  await expect(row).toHaveText(/^Interrupted \d\d:\d\d:\d\d–\d\d:\d\d:\d\d$/);
  const c = await clock(page);
  await page.waitForFunction((x) => window.__t.liveAudio.now() > x + 300, c); // 音频又在走
  expect(await page.evaluate(() => [window.__wss.length, window.__ws.readyState])).toEqual([1, 1]); // 识别连接没断,接着用
  const g = await page.evaluate(() => JSON.parse(localStorage.getItem("jls.sessions")!)[0].gaps);
  expect(g).toHaveLength(1);
  expect(g[0].t1 - g[0].t0).toBeGreaterThan(5000);
  expect(g[0].after).toBe(1); // 之前只有一行旧字幕
  await say(page, "後");
  await translated(page, 1);
  await page.click("#go");
  // 刷新后提示行还在,而且在中断后的那一行前面
  await reload(page);
  await expect(page.locator("#log .gap")).toHaveCount(1);
  const order = await page.evaluate(() => [...document.querySelectorAll("#log > *")].map((e) => e.classList.contains("gap") ? "gap" : e.classList.contains("row") ? e.querySelector(".src")!.textContent : "sep"));
  expect(order).toEqual(["旧", "gap", "後", "sep"]);
  expect(errors).toEqual([]);
});

test("Android-style ended track: the mic is re-acquired right away and audio flows again", async ({ page }) => {
  const errors = await openApp(page, hooks);
  await start(page);
  await page.waitForFunction(() => window.__t.liveAudio.now() > 500);
  await page.evaluate(() => { const g = (window as any).__gum, tr = g[0].getAudioTracks()[0]; tr.stop(); tr.dispatchEvent(new Event("ended")); });
  await page.waitForFunction(() => (window as any).__gum.length === 2, null, { timeout: 3000 });
  const c = await clock(page);
  await page.waitForFunction((x) => window.__t.liveAudio.now() > x + 300, c);
  await expect(page.locator("#go.stop")).toBeVisible();
  expect(errors).toEqual([]);
});

test("ASR reconnect backs off exponentially and reconnects at once when the network comes back", async ({ page }) => {
  await openApp(page);
  await start(page);
  const drop = () => page.evaluate(() => { const w = window.__ws; w.readyState = 3; w.onclose({ code: 1006, reason: "" }); });
  const t0 = Date.now();
  await drop();
  await expect(page.locator("#status")).toHaveText("Connection lost, reconnecting");
  await page.waitForFunction(() => window.__wss.length === 2 && window.__ws.readyState === 1);
  expect(Date.now() - t0).toBeGreaterThan(1300); // 第一次等 1.5 秒
  await drop(); // 刚连上又断:下一次等 3 秒
  await page.waitForTimeout(1800);
  expect(await page.evaluate(() => window.__wss.length)).toBe(2);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForFunction(() => window.__wss.length === 3 && window.__ws.readyState === 1, null, { timeout: 1000 });
  await expect(page.locator("#status")).toHaveText("Listening");
});

test("a send backlog of more than ~3 s of audio for ~3 s closes the connection and reconnects", async ({ page }) => {
  await openApp(page);
  await start(page);
  await page.evaluate(() => { window.__ws.bufferedAmount = 1e8; });
  await page.waitForTimeout(1500);
  expect(await page.evaluate(() => window.__wss.length)).toBe(1); // 短暂积压不算
  await page.waitForFunction(() => window.__wss.length === 2 && window.__ws.readyState === 1, null, { timeout: 8000 });
  expect(await page.evaluate(() => window.__wss[0].readyState)).toBe(3);
});

test("stopping during microphone permission closes the late stream", async ({ page }) => {
  await openApp(page, () => {
    const w = window as any, media = navigator.mediaDevices, real = media.getUserMedia.bind(media);
    media.getUserMedia = async (cfg) => {
      await new Promise<void>((resolve) => { w.__allowMic = resolve; });
      const ms = await real(cfg); w.__lateStream = ms; return ms;
    };
  });
  await page.click("#go");
  await page.waitForFunction(() => !!(window as any).__allowMic);
  await page.click("#go");
  await page.evaluate(() => (window as any).__allowMic());
  await page.waitForFunction(() => (window as any).__lateStream?.getTracks().every((t: MediaStreamTrack) => t.readyState === "ended"));
  await expect(page.locator("#go.stop")).toHaveCount(0);
  expect(await page.evaluate(() => window.__wss.length)).toBe(0);
});

test("failed worklet setup releases the acquired microphone", async ({ page }) => {
  await openApp(page, () => {
    const w = window as any, media = navigator.mediaDevices, real = media.getUserMedia.bind(media);
    media.getUserMedia = async (cfg) => { const ms = await real(cfg); w.__failedStream = ms; return ms; };
    AudioWorklet.prototype.addModule = async () => { throw new Error("test worklet failure"); };
  });
  await page.click("#go");
  await page.waitForFunction(() => (window as any).__failedStream?.getTracks().every((t: MediaStreamTrack) => t.readyState === "ended"));
  await expect(page.locator("#go.stop")).toHaveCount(0);
  expect(await page.evaluate(() => window.__wss.length)).toBe(0);
});
