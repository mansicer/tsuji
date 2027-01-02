// 模板创建页:草稿编辑、和 GPT 对话(假的服务器 /creator,转回 Responses 流)、附件、刷新恢复、保存 / 保存并开始 / 从设置编辑 / 放弃
import { test, expect, openApp, reload, srvTemplates, useConfig, openSession } from "./fixtures";

function fakeResponses() {
  const real = window.fetch;
  (window as any).__resp = [];
  window.fetch = async (url: any, opt: any) => {
    if (!String(url).includes("/api/creator")) return real(url, opt);
    (window as any).__resp.push(JSON.parse(String(opt.body)));
    const out = { reply: "Found it https://example.com/x", template: { name: "GPT名", source: "ja", target: "zh-Hans", description: "D", style: "S", asrPrompt: "A", spkNotes: "N",
      speakers: [{ text: "山田", reading: "やまだ", translation: "山田", notes: "host" }], terms: [{ text: "語", reading: "ご", translation: "词", notes: "" }, { text: "語2", reading: "", translation: "词2", notes: "" }] } };
    const json = JSON.stringify(out);
    const evs = [
      { type: "response.output_item.added", item: { type: "web_search_call" } },
      { type: "response.output_item.done", item: { type: "web_search_call", action: { query: "q" } } },
      { type: "response.output_text.delta", delta: json },
      { type: "response.completed", response: { output: [{ type: "web_search_call" }, { type: "message", content: [{ text: json }] }], usage: { input_tokens: 10, output_tokens: 10 } } },
    ];
    const body = evs.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("");
    await new Promise((r) => setTimeout(r, 300));
    return new Response(body, { status: 200 });
  };
}

test.use({ viewport: { width: 390, height: 800 } });
test("building a template by chat, then saving, editing and discarding it", async ({ page }) => {
  await page.addInitScript(fakeResponses);
  const errors = await openApp(page);
  await page.click("#toTpl");
  await page.click("#newTpl");
  await expect(page.locator("#viewCreate")).toBeVisible();
  await expect(page.locator("#chatLog .msg.note")).toHaveCount(1);
  await page.click("#tabDraft");
  await expect(page.locator("#panes")).toHaveAttribute("data-tab", "draft");
  await page.click("#dSave"); // 没名字:不保存
  await expect(page.locator("#viewCreate")).toBeVisible();
  await page.fill("#dName", "手写");
  await page.click("#gToggle");
  await expect(page.locator("#dGlossText")).toBeVisible();
  await page.fill("#dGlossText", "佐藤 | さとう | 佐藤 | x\n");
  await page.click("#gToggle");
  await expect(page.locator("#gTableBox")).toBeVisible();
  expect(JSON.parse((await page.evaluate(() => localStorage.getItem("jls.creator")))!).draft.name).toBe("手写");
  await page.click("#tabChat");
  await page.setInputFiles("#attachFile", { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
  await expect(page.locator("#attachList .fileChip")).toHaveCount(1);
  await page.fill("#chatInput", "做一个模板");
  await page.press("#chatInput", "Control+Enter");
  await expect(page.locator("#thinking")).toBeVisible();
  await expect(page.locator("#chatLog .msg.ai a")).toHaveAttribute("href", "https://example.com/x");
  await expect(page.locator("#chatSend")).toBeEnabled();
  await expect(page.locator("#attachList .fileChip")).toHaveCount(0);
  const req = await page.evaluate(() => (window as any).__resp[0]);
  expect(req.text).toBe("做一个模板");
  expect(req.files).toEqual(["notes.txt"]);
  expect(req.parts[0].text).toContain("hello");
  expect(req.draft.name).toBe("手写");
  await expect(page.locator("#dName")).toHaveValue("GPT名");
  await expect(page.locator("#tabDraft")).toContainText("3");
  await reload(page);
  await expect(page.locator("#viewCreate")).toBeVisible();
  await expect(page.locator("#chatLog .msg.ai")).toHaveCount(1);
  await page.click("#tabDraft");
  await expect(page.locator("#dServer")).toBeChecked(); // 新模板默认存服务器
  await page.uncheck("#dServer");
  await page.click("#dSave");
  await expect(page.locator("#viewTpl")).toBeVisible();
  const card = page.locator(".card", { hasText: "GPT名" });
  await expect(card).toHaveCount(1);
  await card.locator("button.i-edit").click();
  await expect(page.locator("#title")).toHaveText("Edit template");
  await page.click("#tabDraft");
  await page.fill("#dDesc", "改过");
  await page.click("#dSaveStart");
  await expect(page.locator("#viewLive")).toBeVisible();
  const tpls = await page.evaluate(() => JSON.parse(localStorage.getItem("jls.templates")!));
  expect(tpls.filter((x: any) => x.name === "GPT名")).toHaveLength(1);
  expect(tpls.find((x: any) => x.name === "GPT名").description).toBe("改过");
  await page.click("#openSettings");
  await page.click("#editCurTpl");
  await expect(page.locator("#viewCreate")).toBeVisible();
  await page.click("#tabDraft");
  await expect(page.locator("#dName")).toHaveValue("GPT名");
  await page.click("#dDiscard"); await page.click("#dDiscard");
  await expect(page.locator("#viewTpl")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("jls.creator"))).toBeNull();
  expect(errors).toEqual([]);
});

test("a new template is saved on the server or only on this device, and can be moved", async ({ page }) => {
  const errors = await openApp(page);
  const local = () => page.evaluate(() => JSON.parse(localStorage.getItem("jls.templates") || "[]").map((x: any) => x.name));
  const make = async (name: string, server: boolean) => {
    if (await page.locator("#toTpl").isVisible()) await page.click("#toTpl");
    await page.click("#newTpl"); await page.click("#tabDraft");
    await page.fill("#dName", name);
    if (!server) await page.uncheck("#dServer");
    await page.click("#dSave");
    await expect(page.locator("#viewTpl")).toBeVisible();
  };
  await make("云端", true);
  await make("本机", false);
  await expect.poll(async () => (await srvTemplates(page)).map((x) => x.name)).toEqual(["云端"]);
  expect((await srvTemplates(page))[0].scope).toBe("server");
  expect(await local()).toEqual(["本机"]);
  await expect(page.locator(".card", { hasText: "云端" }).locator(".tag.scope")).toHaveText("Server");
  await expect(page.locator(".card", { hasText: "本机" }).locator(".tag.scope")).toHaveText("This device");
  // 刷新后服务器上的模板从接口取回;复制沿用原来的位置
  await page.evaluate(() => localStorage.removeItem("jls.srvTemplates"));
  await reload(page);
  await expect(page.locator(".card", { hasText: "云端" })).toHaveCount(1);
  await page.locator(".card", { hasText: "云端" }).locator("button.i-copy").click();
  await expect.poll(async () => (await srvTemplates(page)).length).toBe(2);
  // 编辑时改位置:从服务器搬到本机
  await page.locator(".card", { hasText: "云端" }).first().locator("button.i-edit").click();
  await page.click("#tabDraft");
  await expect(page.locator("#dServer")).toBeChecked();
  await page.uncheck("#dServer");
  await page.click("#dSave");
  await expect.poll(async () => (await srvTemplates(page)).map((x) => x.name)).not.toContain("云端");
  expect(await local()).toEqual(["本机", "云端"]);
  expect(errors).toEqual([]);
});

test("discarding a draft aborts its active creator request", async ({ page }) => {
  await page.addInitScript(() => {
    const real = window.fetch;
    (window as any).__creatorAborted = false;
    (window as any).__creatorStarted = false;
    window.fetch = async (url, opt) => {
      if (!String(url).includes("/api/creator")) return real(url, opt);
      (window as any).__creatorStarted = true;
      return new Promise<Response>((_resolve, reject) => {
        opt?.signal?.addEventListener("abort", () => {
          (window as any).__creatorAborted = true;
          reject(new DOMException("aborted", "AbortError"));
        }, { once: true });
      });
    };
  });
  await openApp(page);
  await page.click("#toTpl"); await page.click("#newTpl");
  await page.fill("#chatInput", "old draft"); await page.click("#chatSend");
  await page.waitForFunction(() => (window as any).__creatorStarted);
  await page.click("#tabDraft"); await page.click("#dDiscard"); await page.click("#dDiscard");
  await page.waitForFunction(() => (window as any).__creatorAborted);
  await page.click("#newTpl");
  await expect(page.locator("#chatLog .msg.note")).toHaveCount(1);
  await expect(page.locator("#chatSend")).toBeEnabled();
});

const moveFixture = {
  id: "move-test", name: "Move fixture", source: "ja", target: "en",
  description: "Original description", style: "", asrPrompt: "", spkNotes: "", glossary: "",
  voices: { Example: { v: "AAAAAA==", d: 3, alts: [{ v: "AAAAAA==", d: 1, src: "live" }] } },
  updatedAt: 100,
};
const localMoves = (page: import("@playwright/test").Page) => page.evaluate(() => JSON.parse(localStorage.getItem("jls.templates") || "[]"));
async function openMove(page: import("@playwright/test").Page, server: boolean) {
  await openApp(page);
  await page.evaluate(({ tp, server }) => {
    if (server) sessionStorage.setItem("srv.templates", JSON.stringify({ [tp.id]: { ...tp, scope: "server" } }));
    else localStorage.setItem("jls.templates", JSON.stringify([tp]));
  }, { tp: moveFixture, server });
  await reload(page);
  await page.click("#toTpl");
  await expect(page.locator(".card", { hasText: moveFixture.name })).toHaveCount(1);
}
async function editMove(page: import("@playwright/test").Page) {
  await page.locator(".card", { hasText: moveFixture.name }).locator("button.i-edit").click();
  await page.click("#tabDraft");
}

for (const malformed of [false, true]) {
  test(`a ${malformed ? "malformed upload acknowledgement" : "rejected template upload"} preserves the complete local original across reload`, async ({ page }) => {
    await openMove(page, false);
    await page.evaluate((malformed) => {
      const real = window.fetch;
      window.fetch = async (url, opt) => /\/templates\/move-test(?:\/checked)?$/.test(String(url)) && opt?.method === "PUT"
        ? malformed ? new Response("{}", { status: 200 }) : new Response(JSON.stringify({ error: "upload rejected" }), { status: 503 })
        : real(url, opt);
    }, malformed);
    await editMove(page);
    await page.check("#dServer");
    await page.click("#dSave");
    await expect(page.locator("#partial")).toContainText("Could not save the template on the server");
    expect(await localMoves(page)).toEqual([moveFixture]);
    expect(await srvTemplates(page)).toEqual([]);
    await reload(page);
    if (!(await page.locator("#viewTpl").isVisible())) await page.click("#toTpl");
    await expect(page.locator(".card", { hasText: moveFixture.name }).locator(".tag.scope")).toHaveText("This device");
    expect(await localMoves(page)).toEqual([moveFixture]);
  });
}

test("a full local template store prevents deleting the remote original", async ({ page }) => {
  await openMove(page, true);
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "jls.templates") throw new DOMException("full", "QuotaExceededError");
      return set.call(this, key, value);
    };
  });
  await editMove(page);
  await page.uncheck("#dServer");
  await page.click("#dSave");
  await expect(page.locator("#partial")).toContainText("storage is full");
  expect(await page.evaluate(() => window.__api.filter((x) => x.startsWith("DELETE /templates/move-test")))).toEqual([]);
  expect(await srvTemplates(page)).toEqual([{ ...moveFixture, scope: "server" }]);
  await reload(page);
  if (!(await page.locator("#viewTpl").isVisible())) await page.click("#toTpl");
  await expect(page.locator(".card", { hasText: moveFixture.name }).locator(".tag.scope")).toHaveText("Server");
  expect(await srvTemplates(page)).toEqual([{ ...moveFixture, scope: "server" }]);
});

async function delayMove(page: import("@playwright/test").Page) {
  await page.evaluate(() => {
    const real = window.fetch;
    window.fetch = async (url, opt) => {
      if (/\/templates\/move-test(?:\/checked)?$/.test(String(url)) && opt?.method === "PUT" && !(window as any).__finishMove) {
        await new Promise<void>((resolve) => { (window as any).__finishMove = resolve; });
      }
      return real(url, opt);
    };
  });
}
const waitMove = (page: import("@playwright/test").Page) => page.waitForFunction(() => typeof (window as any).__finishMove === "function");
const finishMove = (page: import("@playwright/test").Page) => page.evaluate(() => (window as any).__finishMove());

test("a successful move preserves voices in both directions and Save and Start waits for the upload", async ({ page }) => {
  await openMove(page, false);
  await delayMove(page);
  await editMove(page);
  await page.fill("#dDesc", "Current draft");
  await page.check("#dServer");
  await page.click("#dSaveStart");
  await waitMove(page);
  // 未确认目的地时，旧副本仍在；也没有提前开始新会话。
  expect(await localMoves(page)).toEqual([moveFixture]);
  expect(await srvTemplates(page)).toEqual([]);
  await expect(page.locator("#viewCreate")).toBeVisible();
  await finishMove(page);
  await expect(page.locator("#viewLive")).toBeVisible();
  expect(await localMoves(page)).toEqual([]);
  const saved = (await srvTemplates(page))[0];
  expect(saved).toMatchObject({ ...moveFixture, description: "Current draft", scope: "server", updatedAt: expect.any(Number) });
  await page.click("#toTpl");
  await editMove(page);
  await page.uncheck("#dServer");
  await page.click("#dSave");
  await expect(page.locator("#viewTpl")).toBeVisible();
  await expect.poll(() => srvTemplates(page)).toEqual([]);
  const { scope, ...localCopy } = saved;
  expect(await localMoves(page)).toEqual([{ ...localCopy, updatedAt: expect.any(Number) }]);
  await reload(page);
  await expect(page.locator(".card", { hasText: moveFixture.name }).locator(".tag.scope")).toHaveText("This device");
});

for (const action of ["edit", "delete"] as const) {
  test(`a delayed template upload cannot undo a newer local ${action}`, async ({ page }) => {
    await openMove(page, false);
    await delayMove(page);
    await editMove(page);
    await page.check("#dServer");
    await page.click("#dSave");
    await waitMove(page);
    await page.click("#toTpl");
    const card = page.locator(".card", { hasText: moveFixture.name });
    if (action === "edit") {
      await editMove(page);
      await expect(page.locator("#dServer")).not.toBeChecked();
      await page.fill("#dDesc", "Newer local edit");
      await page.click("#dSave");
      await expect(page.locator("#viewTpl")).toBeVisible();
    } else {
      await card.locator("button.i-trash").click();
      await card.locator("button.i-trash").click();
      await expect(card).toHaveCount(0);
    }
    expect(await page.evaluate(() => window.__api.filter((x) => x.startsWith("DELETE /templates/move-test")))).toEqual([]);
    await finishMove(page);
    await expect.poll(() => page.evaluate(() => window.__api.filter((x) => /\/templates\/move-test(?:\/checked)?$/.test(x)))).toEqual(["PUT /templates/move-test/checked", "DELETE /templates/move-test/checked"]);
    await expect.poll(() => srvTemplates(page)).toEqual([]);
    await reload(page);
    expect(await localMoves(page)).toEqual(action === "edit" ? [{ ...moveFixture, description: "Newer local edit", updatedAt: expect.any(Number) }] : []);
    await expect(card).toHaveCount(action === "edit" ? 1 : 0);
  });
}

test("a delayed first upload cannot overwrite a newer server move", async ({ page }) => {
  await openMove(page, false);
  await delayMove(page);
  await editMove(page);
  await page.check("#dServer");
  await page.click("#dSave");
  await waitMove(page);
  await page.click("#toTpl");
  await editMove(page);
  await page.fill("#dDesc", "Newer server edit");
  await page.check("#dServer");
  await page.click("#dSaveStart");
  expect(await localMoves(page)).toEqual([moveFixture]);
  await finishMove(page);
  await expect(page.locator("#viewLive")).toBeVisible();
  expect(await localMoves(page)).toEqual([]);
  expect(await srvTemplates(page)).toEqual([{ ...moveFixture, description: "Newer server edit", scope: "server", updatedAt: expect.any(Number) }]);
});

test("an old account's delayed save does not invalidate the new account template list", async ({ page }) => {
  await useConfig(page, { password: "pw" });
  await page.addInitScript((tp) => {
    sessionStorage.setItem("srv.user", "alice");
    sessionStorage.setItem("srv.templates", JSON.stringify({
      [tp.id]: { ...tp, scope: "server" }, other: { ...tp, id: "other", name: "Other fixture", scope: "server" },
    }));
  }, moveFixture);
  await openApp(page);
  await page.click("#toTpl");
  await expect(page.locator(".card", { hasText: moveFixture.name })).toHaveCount(1);
  await page.evaluate((tp) => {
    const real = window.fetch;
    window.fetch = async (url, opt) => {
      const path = String(url), method = opt?.method || "GET";
      if (/\/templates\/move-test(?:\/checked)?$/.test(path) && method === "PUT") {
        const res = await real(url, opt); // 旧账户的写入已完成，只延迟应答
        await new Promise<void>((resolve) => { (window as any).__finishOld = resolve; });
        return res;
      }
      if (/\/templates\/other(?:\/checked)?$/.test(path) && method === "PUT") {
        return new Response(JSON.stringify({ error: "login required", login: true }), { status: 401 });
      }
      if (path.endsWith("/templates") && method === "GET" && sessionStorage.getItem("srv.user") === "bob") {
        await new Promise<void>((resolve) => { (window as any).__finishList = resolve; });
        return new Response(JSON.stringify({ templates: [{ ...tp, id: "new-account", name: "New account template", scope: "server" }] }), { status: 200 });
      }
      return real(url, opt);
    };
  }, moveFixture);
  await editMove(page);
  await page.click("#dSave");
  await page.waitForFunction(() => typeof (window as any).__finishOld === "function");
  await expect(page.locator("#viewTpl")).toBeVisible();
  await page.locator(".card", { hasText: "Other fixture" }).locator("button.i-edit").click();
  await page.click("#tabDraft");
  await page.click("#dSave");
  await expect(page.locator("#login")).toBeVisible();
  await page.fill("#loginName", "bob");
  await page.fill("#loginPw", "pw");
  await page.click("#loginGo");
  await page.waitForFunction(() => typeof (window as any).__finishList === "function");
  await page.evaluate(async () => {
    (window as any).__finishOld();
    await new Promise((r) => setTimeout(r, 0));
    (window as any).__finishList();
  });
  await expect(page.locator(".card", { hasText: "New account template" })).toHaveCount(1);
  await expect(page.locator(".card", { hasText: moveFixture.name })).toHaveCount(0);
});

test("a queued template deletion cannot target a different account after a cookie change", async ({ page }) => {
  await openMove(page, false);
  await page.evaluate(() => {
    const real = window.fetch;
    window.fetch = async (url, opt) => {
      if (/\/templates\/move-test(?:\/checked)?$/.test(String(url)) && opt?.method === "PUT") {
        const res = await real(url, opt); // Alice (“test”) 已写入，响应延迟
        await new Promise<void>((resolve) => { (window as any).__finishMove = resolve; });
        return res;
      }
      return real(url, opt);
    };
  });
  await editMove(page);
  await page.check("#dServer");
  await page.click("#dSave");
  await waitMove(page);
  await page.click("#toTpl");
  const card = page.locator(".card", { hasText: moveFixture.name });
  await card.locator("button.i-trash").click();
  await card.locator("button.i-trash").click();
  await expect(card).toHaveCount(0);
  // 模拟其他标签页切换共享登录 cookie：当前页面还认为是 test，服务器实际看到 bob。
  const bob = { ...moveFixture, name: "Bob fixture", scope: "server" };
  await page.evaluate((bob) => {
    sessionStorage.setItem("srv.user", "bob");
    sessionStorage.setItem("srv.templates", JSON.stringify({ [bob.id]: bob }));
  }, bob);
  await finishMove(page);
  await expect(page.locator("#partial")).toContainText("Could not delete the template on the server");
  expect(await srvTemplates(page)).toEqual([bob]);
});

test("an old server cannot queue an overlapping template mutation", async ({ page }) => {
  await useConfig(page, { templateUserGuard: false });
  await openMove(page, false);
  await delayMove(page);
  await editMove(page);
  await page.check("#dServer");
  await page.click("#dSave");
  await waitMove(page);
  await page.click("#toTpl");
  await editMove(page);
  await page.fill("#dDesc", "Newer local edit");
  await page.click("#dSave");
  await expect(page.locator("#partial")).toContainText("Wait for the current template request");
  await expect(page.locator("#viewCreate")).toBeVisible();
  expect(await localMoves(page)).toEqual([moveFixture]);
  await finishMove(page);
  await expect.poll(() => srvTemplates(page)).toHaveLength(1);
  // 旧请求已完成后可以重新提交这次草稿，安全搬回本机。
  await page.click("#dSave");
  await expect(page.locator("#viewTpl")).toBeVisible();
  await expect.poll(() => srvTemplates(page)).toEqual([]);
  expect(await localMoves(page)).toEqual([{ ...moveFixture, description: "Newer local edit", updatedAt: expect.any(Number) }]);
});

// 已识别好的合成质心作为会话 fixture：不用真实音频、模型或上游服务，走两种实际「保存声纹」按钮。
for (const file of [false, true]) {
  test(`a blocked ${file ? "file" : "live"} voice save does not report success and can be retried`, async ({ page }) => {
    await useConfig(page, { templateUserGuard: false });
    await openMove(page, true);
    await page.evaluate(async ({ id, file }) => {
      const sessions = JSON.parse(localStorage.getItem("jls.sessions") || "[]");
      const ss = sessions.find((s: any) => s.id === "sA");
      Object.assign(ss, { tplId: id, settings: { ...ss.settings, spkOn: "1" } });
      if (file) Object.assign(ss, { kind: "file", done: false, file: { name: "fixture.wav", size: 1, type: "audio/wav", duration: 7000 } });
      localStorage.setItem("jls.sessions", JSON.stringify(sessions));
      localStorage.setItem("jls.spkConsent", "1");
      const templates = JSON.parse(sessionStorage.getItem("srv.templates") || "{}");
      delete templates[id].voices;
      sessionStorage.setItem("srv.templates", JSON.stringify(templates));
      const cent = new Float32Array(192); cent[0] = 1;
      const emb = new Float32Array(3 * 192); [0, 1, 2].forEach((i) => emb.set(cent, i * 192));
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const rq = indexedDB.open("jls", 1);
        rq.onupgradeneeded = () => rq.result.createObjectStore("files");
        rq.onsuccess = () => resolve(rq.result); rq.onerror = () => reject(rq.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("files", "readwrite");
        const st = tx.objectStore("files");
        if (file) st.put({ n: 3, segs: new Float32Array([0, 2, 2.5, 4.5, 5, 7]), emb, cents: cent, names: ["RetrySpeaker"], llm: null }, "spk:sA");
        else st.put({ next: 1, groups: [{ id: 0, name: "RetrySpeaker", src: "manual", cent: btoa(String.fromCharCode(...new Uint8Array(cent.buffer))), dur: 6, n: 3 }] }, "lspk:sA");
        tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, { id: moveFixture.id, file });
    await page.reload(); await page.waitForFunction(() => window.__t);
    if (!(await page.locator("#viewTpl").isVisible())) await page.click("#toTpl");
    const card = page.locator("#viewTpl .card", { hasText: moveFixture.name });
    await expect(card).toHaveCount(1);
    await delayMove(page);
    await card.locator("button.i-edit").click();
    await page.click("#tabDraft");
    await page.fill("#dDesc", "Pending edit");
    await page.click("#dSave");
    await waitMove(page);
    await expect(page.locator("#viewTpl")).toBeVisible();
    await openSession(page, "A");
    if (file) {
      await page.click("#spkOpen");
      await expect(page.locator("#spkList .spkItem input")).toHaveValue("RetrySpeaker");
    } else {
      await expect(page.locator("#lspkSave")).toBeVisible();
      await page.click("#lspkSave");
    }
    const button = page.locator(file ? "#spkSaveVoices" : "#lspkSaveDo");
    const msg = page.locator(file ? "#spkMsg" : "#lspkInfo");
    await button.click();
    await expect(page.locator("#partial")).toContainText("Wait for the current template request");
    await expect(msg).not.toContainText("Saved to the template");
    await expect(button).toBeVisible();
    expect((await srvTemplates(page))[0].voices).toBeUndefined();
    await finishMove(page);
    await expect.poll(async () => (await srvTemplates(page))[0].description).toBe("Pending edit");
    await button.click();
    await expect(msg).toContainText("Saved to the template: RetrySpeaker");
    await expect.poll(async () => Object.keys((await srvTemplates(page))[0].voices || {})).toEqual(["RetrySpeaker"]);
    if (!file) await expect(page.locator("#lspkSaveBox")).toBeHidden();
  });
}
