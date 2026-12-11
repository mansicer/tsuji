// 不同部署方式(docs/server-api.md「Deployment modes」):密码登录、识别直连 OpenAI(token 模式)、没有服务器模板
import { test, expect, openApp, reload, useConfig, start, say, translated, lines } from "./fixtures";

test("password login: 401 shows the login dialog, signing in makes the app usable, sign out returns to it", async ({ page }) => {
  await useConfig(page, { password: "pw" });
  const errors = await openApp(page);
  await expect(page.locator("#login")).toBeVisible();
  await page.fill("#loginPw", "nope");
  await page.click("#loginGo");
  await expect(page.locator("#loginErr")).toHaveText("Wrong password.");
  await page.fill("#loginPw", "pw");
  await page.fill("#loginName", "alice");
  await page.click("#loginGo");
  await expect(page.locator("#login")).toBeHidden();
  expect(await page.evaluate(() => window.__api.filter((x) => x === "GET /config").length)).toBe(2); // 登录后重新取配置
  expect(await page.evaluate(() => localStorage.getItem("jls.loginName"))).toBe("alice");
  await page.click("#openSettings");
  await expect(page.locator("#logoutBox")).toBeVisible();
  await expect(page.locator("#whoami")).toHaveText("Signed in as alice");
  await page.click("#closeSettings");
  await start(page); await say(page, "テスト");
  await translated(page, 1);
  expect(await lines(page)).toContainEqual(["テスト", "T:テスト"]);
  await page.click("#go");
  await page.click("#openSettings");
  await page.click("#logout");
  await page.waitForFunction(() => window.__t);
  await expect(page.locator("#login")).toBeVisible();
  await expect(page.locator("#loginName")).toHaveValue("alice");
  expect(errors).toEqual([]);
});

test("self-hosted: no login dialog and no sign-out", async ({ page }) => {
  await openApp(page);
  await page.click("#openSettings");
  await expect(page.locator("#logoutBox")).toBeHidden();
  await expect(page.locator("#login")).toBeHidden();
});

test("token mode: the browser gets a client secret and connects to OpenAI with it, a fresh one per reconnect", async ({ page }) => {
  await useConfig(page, { asrMode: "token" });
  const errors = await openApp(page);
  await page.waitForFunction(() => window.__api.includes("GET /config"));
  await start(page);
  const ws = await page.evaluate(() => ({ url: window.__ws.url, protocols: window.__ws.protocols, sent: window.__ws.sent.map((m: string) => JSON.parse(m).type) }));
  expect(ws.url).toBe("wss://api.openai.com/v1/realtime?intent=transcription");
  expect(ws.protocols).toEqual(["realtime", "openai-insecure-api-key.ek_test1"]);
  expect(ws.sent).not.toContain("session.update"); // 配置在令牌里,不发自己的模型
  const tok = await page.evaluate(() => window.__tokens[0]);
  expect(tok.model).toBe("gpt-transcribe"); // 会话 A 的设置
  expect(tok.session.type).toBe("transcription");
  expect(tok.session.audio.input.format).toEqual({ type: "audio/pcm", rate: 24000 });
  await say(page, "テスト");
  await translated(page, 1);
  expect(await lines(page)).toContainEqual(["テスト", "T:テスト"]);
  // 断线重连:再要一个新令牌
  await page.evaluate(() => { const w = window.__ws; w.readyState = 3; w.onclose({ code: 1006, reason: "" }); });
  await page.waitForFunction(() => window.__wss.length === 2 && window.__ws.readyState === 1);
  expect(await page.evaluate(() => [window.__tokens.length, window.__ws.protocols[1]])).toEqual([2, "openai-insecure-api-key.ek_test2"]);
  await page.click("#go");
  expect(errors).toEqual([]);
});

test("relay mode still sends session.update over the server's /asr", async ({ page }) => {
  await openApp(page);
  await start(page);
  const ws = await page.evaluate(() => ({ url: window.__ws.url, protocols: window.__ws.protocols, first: JSON.parse(window.__ws.sent[0]) }));
  expect(ws.url).toMatch(/\/api\/asr\?model=gpt-transcribe$/);
  expect(ws.protocols).toEqual([]);
  expect(ws.first.type).toBe("session.update");
  expect(ws.first.session.audio.input.transcription.model).toBe("gpt-transcribe");
  expect(await page.evaluate(() => window.__tokens.length)).toBe(0);
});

/** 发出的帧:文本帧给 type,二进制帧给 "bin:<字节数>" */
const frames = (page: import("@playwright/test").Page) => page.evaluate(() => window.__ws.sent.map((m: any) => typeof m === "string" ? JSON.parse(m).type : "bin:" + m.byteLength));
const waitAudio = (page: import("@playwright/test").Page) => page.waitForFunction(() => window.__ws.sent.length >= 4);

test("relay with asrBinary: audio goes out as raw PCM16 binary frames, control events stay JSON", async ({ page }) => {
  await useConfig(page, { asrBinary: true });
  const errors = await openApp(page);
  await page.waitForFunction(() => window.__api.includes("GET /config"));
  await start(page); await waitAudio(page);
  const f = await frames(page);
  expect(f[0]).toBe("session.update");
  expect(f.slice(1).every((x: string) => x === "bin:4800")).toBe(true); // 100 ms @ 24 kHz × 2 字节
  // AudioWorklet 每 100 ms 交一块:2 秒内约 20 帧(不再按 128 帧的渲染量子发)
  const n0 = (await frames(page)).length; await page.waitForTimeout(2000);
  const per2s = (await frames(page)).length - n0;
  expect(per2s).toBeGreaterThanOrEqual(15); expect(per2s).toBeLessThanOrEqual(25);
  const bins = await page.evaluate(() => window.__ws.sent.filter((m: any) => typeof m !== "string").map((m: any) => [m instanceof Int16Array && m.length === 2400, m.some((v: number) => v !== 0)]));
  expect(bins.every((x: boolean[]) => x[0])).toBe(true); expect(bins.some((x: boolean[]) => x[1])).toBe(true); // 假麦克风每秒响一下:有不是静音的块
  await page.click("#go");
  expect(errors).toEqual([]);
});

test("relay without asrBinary (older server) and token mode keep sending JSON append events", async ({ page }) => {
  await openApp(page);
  await start(page); await waitAudio(page);
  expect((await frames(page)).slice(1).every((x: string) => x === "input_audio_buffer.append")).toBe(true);
  await page.click("#go");
  await useConfig(page, { asrMode: "token", asrBinary: true });
  await page.reload(); await page.waitForFunction(() => window.__api.includes("GET /config"));
  await start(page); await waitAudio(page);
  expect((await frames(page)).every((x: string) => x === "input_audio_buffer.append")).toBe(true);
});

test("without server templates: no save-on-server option, no scope badges, no template requests", async ({ page }) => {
  await useConfig(page, { serverTemplates: false });
  const errors = await openApp(page);
  await page.waitForFunction(() => window.__api.includes("GET /config"));
  await page.click("#toTpl");
  await page.click("#newTpl");
  await expect(page.locator("#dServerBox")).toBeHidden();
  await page.fill("#dName", "本机模板");
  await page.click("#dSave");
  await expect(page.locator("#tplList .card:has(h3:has-text('本机模板'))")).toBeVisible();
  await expect(page.locator("#tplList .tag.scope")).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("jls.templates") || "[]").map((x: any) => x.name))).toContain("本机模板");
  expect(await page.evaluate(() => window.__api.filter((x) => x.includes("/templates")))).toEqual([]);
  expect(errors).toEqual([]);
});

test("without creator resume: one attempt, no X-Relay-Job header", async ({ page }) => {
  await useConfig(page, { creatorResume: false });
  await page.addInitScript(() => {
    const real = window.fetch; (window as any).__creator = [];
    window.fetch = async (url: any, opt: any) => {
      if (!String(url).includes("/api/creator")) return real(url, opt);
      (window as any).__creator.push(opt.headers);
      throw new TypeError("network down"); // 能续读时会重试,这里不该
    };
  });
  await openApp(page);
  await page.waitForFunction(() => window.__api.includes("GET /config"));
  await page.click("#toTpl");
  await page.click("#newTpl");
  await page.fill("#chatInput", "做一个模板");
  await page.click("#chatSend");
  await expect(page.locator("#chatLog .msg.note").last()).toContainText(/网络连接失败|Network error/); // 原始错误(network down)只进控制台
  const calls = await page.evaluate(() => (window as any).__creator);
  expect(calls.length).toBe(1);
  expect(Object.keys(calls[0]).map((k) => k.toLowerCase())).not.toContain("x-relay-job");
});

test("服务器没配置登录方式:页面上一直留着说明,不弹登录框", async ({ page }) => {
  await page.addInitScript(() => {
    const real = window.fetch;
    window.fetch = async (url: any, opt: any) => String(url).includes("/api/config") ? new Response(JSON.stringify({ error: "server not configured", setup: true }), { status: 401 }) : real(url, opt);
  });
  await page.goto("./");
  await expect(page.locator("#srvWarn")).toBeVisible();
  await expect(page.locator("#srvWarnText")).toContainText(/尚未完成设置|not set up yet/);
  await expect(page.locator("#srvWarnText")).not.toContainText("ACCESS_PASSWORD"); // 配置步骤写在 README,不给使用者看
  await expect(page.locator("#login")).toBeHidden();
});

test("没有内置模板:示例模板能删,删了不自动加回,可以恢复;删光后有提示", async ({ page }) => {
  await useConfig(page, { serverTemplates: false });
  await openApp(page);
  await page.waitForFunction(() => window.__api.includes("GET /config"));
  await page.click("#toTpl");
  const cards = page.locator("#tplList .card");
  await expect(cards).toHaveCount(2); // 只有两个示例,没有内置的通用模板
  await expect(page.locator("#tplList .tag", { hasText: /Built-in|内置/ })).toHaveCount(0);
  const del = cards.filter({ hasText: "MyGO" }).locator(".btn.i-trash");
  await del.click(); await del.click();
  await expect(cards).toHaveCount(1);
  await reload(page); // 刷新后还停在模板页
  await page.waitForFunction(() => window.__api.includes("GET /config"));
  await expect(cards).toHaveCount(1);
  const del2 = cards.locator(".btn.i-trash");
  await del2.click(); await del2.click();
  await expect(cards).toHaveCount(0);
  await expect(page.locator("#tplList .hint")).toBeVisible();
  await resetAll(page);
  await expect(cards).toHaveCount(2);
  await expect(page.locator("#tplList .hint")).toHaveCount(0);
});

/** 设置里的「重置到初始设置」:点两次才执行 */
async function resetAll(page: import("@playwright/test").Page) {
  await page.click("#openSettings");
  await page.click("#resetAll"); await page.click("#resetAll");
  await expect(page.locator("#resetAll")).toHaveText(/已重置|Reset done/);
  await page.click("#closeSettings");
}

test("重置到初始设置:设置回到默认,补回示例模板,自己的模板不动", async ({ page }) => {
  await useConfig(page, { serverTemplates: false });
  await openApp(page, () => { localStorage.setItem("jls.uiLang", "zh"); localStorage.setItem("jls.sessDefaults", JSON.stringify({ maxGain: "10", showSrc: "false" })); });
  await page.waitForFunction(() => window.__api.includes("GET /config"));
  await page.click("#toTpl");
  const cards = page.locator("#tplList .card");
  await expect(cards).toHaveCount(2);
  const del = cards.filter({ hasText: "MyGO" }).locator(".btn.i-trash");
  await del.click(); await del.click();
  await page.evaluate(() => { const t = JSON.parse(localStorage.getItem("jls.templates") || "[]"); t.push({ id: "mine", name: "Mine", source: "ja", target: "zh-Hans", description: "", style: "", asrPrompt: "", glossary: "" }); localStorage.setItem("jls.templates", JSON.stringify(t)); });
  await page.click("#openSettings");
  // 当前会话(假数据里的 sA)改两项设置
  await page.evaluate(() => { const g = document.querySelector<HTMLInputElement>("#maxGain")!; g.value = "10"; g.dispatchEvent(new Event("input")); const c = document.querySelector<HTMLInputElement>("#showSrc")!; c.checked = false; c.dispatchEvent(new Event("input")); });
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("jls.sessions") || "[]").find((x: any) => x.id === "sA").settings.maxGain)).toBe("10");
  await page.check("#showDiag");
  // 第一次点只是确认,什么都不变
  await page.click("#resetAll");
  expect(await page.evaluate(() => localStorage.getItem("jls.uiLang"))).toBe("zh");
  await page.click("#resetAll");
  await expect(page.locator("#maxGain")).toHaveValue("40");
  await expect(page.locator("#showSrc")).toBeChecked();
  await expect(page.locator("#showDiag")).not.toBeChecked();
  // 界面语言回到浏览器语言(测试浏览器是 en-US)
  expect(await page.evaluate(() => localStorage.getItem("jls.uiLang"))).toBe("en");
  await expect(page.locator("#resetAll")).toHaveText("Reset done");
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("jls.sessDefaults") || "{}"))).toEqual({});
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("jls.sessions") || "[]").find((x: any) => x.id === "sA").settings)).toEqual({});
  await page.click("#closeSettings"); // 设置是从模板页打开的,关掉后还在模板页
  await expect(cards.filter({ hasText: "MyGO" })).toHaveCount(1);
  await expect(cards.filter({ hasText: "Mine" })).toHaveCount(1);
});

test("不使用模板开始:不用模板直接开一个会话;会话的模板被删掉后退回空模板", async ({ page }) => {
  await useConfig(page, { serverTemplates: false });
  await openApp(page);
  await page.waitForFunction(() => window.__api.includes("GET /config"));
  await page.click("#toTpl");
  await page.click("#blankStart");
  await expect(page.locator("#title")).toContainText(/通用模板|General/);
  const s = await page.evaluate(() => JSON.parse(localStorage.getItem("jls.sessions") || "[]"));
  expect(s[0].tplId).toBe("general");
  // 空模板不会因为开了会话就出现在模板列表里
  await page.click("#toTpl");
  await expect(page.locator("#tplList .card")).toHaveCount(2);
  // 用示例模板开会话,再把模板删掉:会话还能打开,模板退回空模板
  await page.locator("#tplList .card", { hasText: "MyGO" }).locator(".btn.primary").click();
  await page.click("#toTpl");
  const del = page.locator("#tplList .card", { hasText: "MyGO" }).locator(".btn.i-trash");
  await del.click(); await del.click();
  await expect(page.locator("#curTplName")).toContainText(/通用模板|General/);
  await reload(page);
  await expect(page.locator("#curTplName")).toContainText(/通用模板|General/);
});

test("以前改过通用模板的设备:改过的那份变成普通模板,能删", async ({ page }) => {
  await useConfig(page, { serverTemplates: false });
  await openApp(page, () => localStorage.setItem("jls.templates", JSON.stringify([{ id: "general", name: "我的通用", source: "en", target: "zh-Hans", description: "", style: "", asrPrompt: "", glossary: "" }])));
  await page.waitForFunction(() => window.__api.includes("GET /config"));
  await page.click("#toTpl");
  const card = page.locator("#tplList .card", { hasText: "我的通用" });
  await expect(card).toHaveCount(1);
  await expect(card.locator(".btn.i-trash")).toHaveCount(1);
});

test("有服务器模板时,重置时补回示例模板走服务器", async ({ page }) => {
  await openApp(page);
  await page.waitForFunction(() => window.__api.includes("GET /templates"));
  await page.click("#toTpl");
  await resetAll(page);
  await expect(page.locator("#tplList .card", { hasText: "Example" })).toHaveCount(1);
  expect(await page.evaluate(() => window.__api.includes("POST /templates/examples"))).toBe(true);
});

test("template is sent once per content: later batches carry only the hash, a lost cache costs one resend", async ({ page }) => {
  const errors = await openApp(page);
  await page.waitForFunction(() => window.__api.includes("GET /config"));
  await page.evaluate(() => { window.__delay = 100; });
  await start(page);
  await say(page, "一つ目"); await translated(page, 1);
  await say(page, "二つ目"); await translated(page, 2);
  expect(await page.evaluate(() => window.__tplSent)).toEqual([true, false]);
  await page.evaluate(() => { window.__tplCache = {}; }); // 服务器重启,缓存没了
  await say(page, "三つ目"); await translated(page, 3);
  expect(await page.evaluate(() => window.__tplSent)).toEqual([true, false, false, true]);
  expect((await lines(page)).at(-1)![1]).toContain("T:三つ目");
  expect(errors).toEqual([]);
});

test("old server without tplHash: every batch carries the full template", async ({ page }) => {
  await useConfig(page, { tplHash: false });
  await openApp(page);
  await page.waitForFunction(() => window.__api.includes("GET /config"));
  await page.evaluate(() => { window.__delay = 100; });
  await start(page);
  await say(page, "一つ目"); await translated(page, 1);
  await say(page, "二つ目"); await translated(page, 2);
  expect(await page.evaluate(() => window.__tplSent)).toEqual([true, true]);
});

test("信息栏:默认只显示待翻译、错误和费用,打开「显示诊断信息」后显示增益和耗时", async ({ page }) => {
  await openApp(page);
  await page.waitForFunction(() => window.__api.includes("GET /config"));
  const ib = page.locator("#ibItems");
  await expect(ib).toContainText("Spend");
  await expect(ib).not.toContainText("Gain");
  await expect(ib).not.toContainText("Translation");
  await page.click("#openSettings"); await page.check("#showDiag"); await page.click("#closeSettings");
  await expect(ib).toContainText("Gain");
  await expect(ib).toContainText("Translation");
  expect(await page.evaluate(() => localStorage.getItem("jls.showDiag"))).toBe("1");
});
