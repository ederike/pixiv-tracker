// Optional headless smoke test. Uses only synthetic records and a temporary browser profile.
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");

async function smoke() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || chromium.executablePath(), headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 355, height: 830 } });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route(/^https?:/, (route) => route.abort());
    await page.addInitScript(() => {
      const files = (pages) => Object.fromEntries(pages.map((page) => [page, { complete: true }]));
      const local = {
        "artist:123": {
          userName: "样例画师", userId: "123", revision: "fixture", enabled: true, downloadIllusts: true,
          illusts: { ids: ["81", "83"], pending: ["82"],
            pages: { 81: { count: 260, selected: [1, 14, 259] }, 82: { count: 10, selected: [0, 4, 5] } },
            details: {
              81: { count: 260, title: "四季拾光", files: files([1, 14, 259]) },
              82: { count: 10, title: "潮汐", historical: [4], files: {} },
              83: { count: 1, title: "海岸", files: files([0]) },
            },
            scope: { mode: "selected",
            ids: ["81"], exclude: ["85"], ranges: [{ start: "2024-10-10", end: "2024-10-31" }] } },
        },
        "artist:456": { userName: "Another Artist", userId: "456", downloadNovels: true },
      };
      const listeners = [];
      window.chrome ||= {};
      chrome.storage = { local: {
        get: async () => structuredClone(local),
        set: async (patch) => {
          Object.assign(local, structuredClone(patch));
          for (const l of listeners) l(Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, { newValue: v }])), "local");
        },
      }, onChanged: { addListener: (fn) => listeners.push(fn) } };
      chrome.runtime = { sendMessage: async (msg) => {
        window.lastMessage = msg;
        if (msg.action === "protocol") return { ok: true, result: PT.PROTOCOL };
        if (msg.action === "scope") {
          const key = "artist:" + msg.uid;
          const rec = structuredClone(local[key]);
          for (const [kind, scope] of Object.entries(msg.scopes)) rec[kind].scope = scope;
          await chrome.storage.local.set({ [key]: rec });
        }
        return { ok: true };
      } };
    });
    const source = process.env.PT_EXTENSION_DIR || path.resolve(__dirname, "..");
    await page.goto(pathToFileURL(path.join(source, "sidepanel.html")).href);
    await page.locator(".card").first().waitFor();
    const fits = async () => {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(await page.evaluate(() => document.getElementById("modalContent").scrollWidth <= document.getElementById("modalContent").clientWidth), true);
    };
    await fits();
    assert.match(await page.locator("#imageStats").textContent(), /已选 7 张 · 已存 5 张 · 待下 2 张/);
    if (process.env.PREVIEW_DIR) await page.screenshot({ path: path.join(process.env.PREVIEW_DIR, "overview.png") });
    await page.getByText("跟踪范围", { exact: true }).first().click();
    await page.getByText("＋ 添加日期段").first().click();
    await page.locator("#edit-illusts .range").last().locator("input").first().fill("2025-01-01");
    await page.locator("#edit-illusts .range").last().locator("input").last().fill("2025-01-31");
    await page.locator("#edit-illusts .ids").fill("81，99");
    await fits();
    if (process.env.PREVIEW_DIR) await page.screenshot({ path: path.join(process.env.PREVIEW_DIR, "scope.png") });
    await page.locator("#confirm").click();
    await page.getByText(/2 段日期/).waitFor();
    await page.getByText("作品管理").first().click();
    const work = page.locator('#modalContent [data-id="81"]');
    assert.match(await work.textContent(), /已选 3\/260 张 · 已存 3 张/);
    await page.locator("#workFilter").fill("四季");
    const link = work.getByRole("link", { name: /打开作品选图/ });
    assert.equal(await link.getAttribute("href"), "https://www.pixiv.net/artworks/81");
    assert.equal(await link.getAttribute("target"), "_blank");
    assert.equal(await page.locator("#pageGrid, [data-choice=pages]").count(), 0);
    await page.setViewportSize({ width: 310, height: 630 });
    await fits();
    await page.locator("#workFilter").fill("已排除");
    assert.equal(await page.locator("#modalContent section:visible").count(), 1);
    await page.getByText("恢复选择").click();
    await page.waitForFunction(() => window.lastMessage.action === "work");
    assert.equal((await page.evaluate(() => window.lastMessage)).choice, "want");
    await page.setViewportSize({ width: 310, height: 630 });
    await fits();
    await page.locator("#settingsToggle").click();
    await page.getByText("选择作品库").last().waitFor();
    await fits();
    if (process.env.PREVIEW_DIR) await page.screenshot({ path: path.join(process.env.PREVIEW_DIR, "settings.png") });
    await page.locator("#firstSyncLimit").fill("0");
    await page.locator("#confirm").click();
    await page.waitForFunction(() => !document.querySelector("dialog").open && !state.busy);
    await page.locator("#updateBtn").click();
    assert.equal((await page.evaluate(() => window.lastMessage)).action, "update");
    await page.evaluate(() => chrome.storage.local.set({ progress: {
      stage: "downloading", started: Date.now(), artistCount: 1, checked: 1, saved: 0, failed: 0,
      total: 1, imageSaved: 3, imageTotal: 5, current: "#81",
    } }));
    assert.match(await page.locator("#imageLabel").textContent(), /已保存 3\/5 张/);
    assert.equal(await page.locator("#imageProgress").evaluate((bar) => bar.position), 0.6);
    await page.evaluate(() => chrome.storage.local.set({
      libraryLocation: { name: "pixiv", pending: { 123: ["illusts:81"] } },
    }));
    await page.locator("#connectFolder").waitFor();
    assert.equal(await page.locator("#library").evaluate((node) => node.open), false);
    await fits();
    assert.match(await page.locator("#folderMessage").textContent(), /pixiv/);
    assert.deepEqual(errors, []);
    console.log("Panel and settings at 355px and 310px, per-image stats, artwork links and restore passed.");
  } finally {
    await browser.close();
  }
}

smoke().catch((error) => { console.error(error); process.exitCode = 1; });
