const path = require("node:path");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");

const source = process.env.PT_EXTENSION_DIR || path.resolve(__dirname, "..");
const card = (work, user, title, name) => `
  <li><figure style="margin:0"><a class="thumb" href="/artworks/${work}"><picture></picture></a></figure>
  <div class="title"><a href="/artworks/${work}">${title}</a></div>
  <div class="user"><a class="avatar" href="/users/${user}"><picture></picture></a>
  <a href="/users/${user}">${name}</a></div></li>`;

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || chromium.executablePath() });
  try {
    const page = await browser.newPage({ viewport: { width: 690, height: 322 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.setDefaultTimeout(3000);
    await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: `
      <!doctype html><meta charset="utf-8"><style>
        body{background:#212124;color:#fafafa;font:14px system-ui;margin:24px}
        li{list-style:none;width:198px}
        ul{display:flex;gap:24px;padding:0}
        .thumb,picture{display:block;width:198px;height:198px;border-radius:9px}
        picture{background:radial-gradient(circle at 68% 34%,#fbf5ca 0 9%,transparent 9.5%),
        linear-gradient(152deg,transparent 61%,#1e565e 61.3%), linear-gradient(214deg,transparent 59%,#467b87 59.3%),
        linear-gradient(#70a7c5,#f6eacb)}
        li:nth-child(2) picture{filter:hue-rotate(90deg)}
        li:nth-child(3) picture{filter:hue-rotate(155deg)}
        a{color:inherit;text-decoration:none;line-height:22px}
        .avatar picture{height:22px;width:22px;border-radius:50%}
        .title{font-size:15px;font-weight:700;margin:7px 0 3px;overflow:hidden;white-space:nowrap}
        .title a{display:block;overflow:hidden;text-overflow:ellipsis}
        .user{display:flex;gap:4px;align-items:center;color:#c3c5cf}
      </style><ul>${card(81, 123, "山与海", "样例画师")}${card(82, 456, "紫色的落日", "Artist")}${card(85, 123, "暮色", "样例画师")}</ul>` }));
    await page.route("https://i.pximg.net/**", (route) => {
      // Thumbnail fixtures never reach Pixiv. Vary the palette by page number.
      const n = Number(route.request().url().match(/_p(\d+)/)?.[1] || 0);
      const hue = (200 + n * 43) % 360;
      route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
        <rect width="100" height="100" fill="hsl(${hue},45%,77%)"/>
        <circle cx="${30 + (n * 31) % 50}" cy="26" r="12" fill="#fff6cc"/>
        <path d="M0 45L90 100H0Z" fill="hsl(${hue},35%,43%)"/>
        <path d="M100 38L0 100H100Z" fill="hsl(${hue},40%,29%)"/>
      </svg>` });
    });
    await page.goto("https://www.pixiv.net/");
    await page.evaluate(() => {
      window.messages = [];
      chrome.storage = {
        local: { get: async () => ({
          "artist:123": { userId: "123", userName: "样例画师", illusts: { ids: ["81"], scope: { exclude: ["85"] } } },
        }) }, onChanged: { addListener: (fn) => { window.publish = fn; } },
      };
      const info = {
        id: "82", uid: "456", title: "紫色的落日", userName: "Artist", count: 137, revision: "",
        selected: [], saved: [], managed: [], pending: [], cleanup: [], partial: false,
        thumbs: Array.from({ length: 137 }, (_, i) => "https://i.pximg.net/img-master/82_p" + i + "_square1200.jpg"),
      };
      let revision = 0;
      window.setSelection = (selected, saved) => {
        info.selected = selected;
        info.saved = saved;
        info.managed = saved;
        info.pending = selected.filter((n) => !saved.includes(n));
        info.partial = !!selected.length && selected.length < info.count;
        info.revision = "r" + ++revision;
        const files = Object.fromEntries(saved.map((n) => [n, { complete: true }]));
        const artist = { userId: info.uid, revision: info.revision, illusts: {
          scope: { mode: "selected", ids: ["82"] },
          pages: { 82: { count: info.count, selected } },
          ids: info.pending.length ? [] : ["82"], pending: info.pending.length ? ["82"] : [],
          details: { 82: { count: info.count, files } },
        } };
        publish({ "artist:456": { newValue: artist } }, "local");
      };
      chrome.runtime = { sendMessage: async (msg) => {
        if (msg.action === "protocol") return { ok: true, result: PT.PROTOCOL };
        messages.push(msg);
        if (msg.action === "pageInfo") return { ok: true, result: structuredClone(info) };
        if (msg.action === "pages") {
          if (msg.revision !== info.revision) return { ok: false, error: "订阅已变化" };
          setSelection(msg.selected, info.saved.filter((n) => msg.selected.includes(n)));
          return { ok: true, result: { ...structuredClone(info), thumbs: null } };
        }
        return { ok: true };
      } };
    });
    const bounds = () => page.locator("picture").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()));
    const before = await bounds();
    await page.addStyleTag({ path: path.join(source, "content.css") });
    const manifest = JSON.parse(fs.readFileSync(path.join(source, "manifest.json"), "utf8"));
    for (const file of manifest.content_scripts[0].js) {
      await page.addScriptTag({ path: path.join(source, file) });
    }
    await page.waitForFunction(() => document.querySelectorAll(".pt-actions").length === 6);
    assert.equal(await page.locator("a .pt-button, .thumb .pt-button, .avatar .pt-button, #pixiv-tracker-menu").count(), 0);
    assert.deepEqual(await bounds(), before);
    const middle = page.locator("li").nth(1);
    assert.equal(await middle.locator(".pt-button").first().evaluate((el) => getComputedStyle(el).opacity), "0");
    await middle.hover();
    assert.equal(await middle.locator(".pt-button").first().evaluate((el) => Number(getComputedStyle(el).opacity) > 0), true);
    const overlap = await page.evaluate(() => {
      const images = [...document.querySelectorAll("picture")].map((el) => el.getBoundingClientRect());
      return [...document.querySelectorAll(".pt-button")].some((btn) => {
        const box = btn.getBoundingClientRect();
        return images.some((r) => box.left < r.right && box.right > r.left && box.bottom > r.top && box.top < r.bottom);
      });
    });
    assert.equal(overlap, false);
    if (process.env.PREVIEW_DIR) await page.screenshot({ path: path.join(process.env.PREVIEW_DIR, "cards.png") });
    await middle.getByRole("button", { name: "加入自选" }).click();
    await middle.getByRole("button", { name: "从这件作品开始跟踪" }).click();
    await middle.getByRole("button", { name: "排除此作品", exact: false }).click();
    await page.locator("li").first().getByRole("button", { name: "取消跟踪并删除本地文件" }).click();
    await page.locator("li").last().getByRole("button", { name: "已排除，点击重新选择" }).click();
    assert.deepEqual(await page.evaluate(() => messages.map((m) => [m.choice, m.id])), [
      ["want", "82"], ["from", "82"], ["cancel", "82"], ["cancel", "81"], ["want", "85"],
    ]);
    await page.evaluate(() => {
      document.querySelector(".title a").href = "/artworks/700";
      document.querySelector(".thumb").href = "/artworks/700";
    });
    await page.locator("li").first().hover();
    await page.locator("li").first().getByRole("button", { name: "加入自选" }).click();
    assert.equal(await page.evaluate(() => messages.at(-1).id), "700");
    await page.evaluate(() => {
      history.pushState(null, "", "/users/123");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.locator("#pixiv-tracker-dock .pt-button").waitFor();
    assert.equal(await page.locator('button[title*="取消作者"]').count(), 1);
    await page.setViewportSize({ width: 880, height: 710 });
    await middle.hover();
    await middle.getByRole("button", { name: "按图片选择跟踪" }).click();
    const picker = page.locator("#pixiv-tracker-images");
    const input = picker.getByRole("textbox");
    await input.fill("1, 138");
    assert.equal(await picker.locator("[data-save]").isDisabled(), true);
    await input.fill("1, 4-5");
    await picker.locator("select").selectOption("120");
    await picker.getByRole("button", { name: "第 125 张", exact: true }).click();
    await picker.getByRole("checkbox").check();
    assert.equal(await picker.locator(".pt-gallery button").count(), 4);
    await picker.getByRole("button", { name: "保存选择" }).click();
    await picker.waitFor({ state: "detached" });
    const lastChange = () => page.evaluate(() => messages.findLast((msg) => msg.action === "pages"));
    assert.deepEqual((await lastChange()).selected, [0, 3, 4, 124]);
    await middle.locator(".pt-partial").waitFor();
    await page.evaluate(() => setSelection([0, 3, 4, 124], [0, 4, 124]));
    await middle.getByRole("button", { name: /已选 4 .*已存 3/ }).click();
    await picker.getByRole("button", { name: "第 3 张", exact: true }).click();
    await picker.getByRole("button", { name: "第 5 张，已存" }).click();
    await page.waitForFunction(() => document.querySelector(".pt-gallery img")?.naturalWidth > 0);
    assert.equal(await picker.locator(".pt-gallery").evaluate((grid) =>
      grid.scrollHeight > grid.clientHeight && [...grid.children].every((tile) =>
        tile.clientHeight > tile.querySelector("img").clientHeight && tile.clientHeight >= tile.scrollHeight - 1)), true);
    if (process.env.PREVIEW_DIR) await page.screenshot({ path: path.join(process.env.PREVIEW_DIR, "images.png") });
    await picker.locator("[data-none]").click();
    let warning;
    page.once("dialog", async (dialog) => { warning = dialog.message(); await dialog.dismiss(); });
    await picker.locator("[data-save]").click();
    assert.match(warning, /3 张/);
    assert.equal((await lastChange()).revision, "");
    await picker.locator("[data-close]").click();

    // The direct button follows the visible original, even with a non-contiguous
    // virtualized DOM and unrelated recommendation thumbnails.
    await page.evaluate(() => {
      document.querySelector("ul").remove();
      history.pushState(null, "", "/artworks/82");
      for (const file of ["82_p0", "82_p124", "222_p3"]) {
        const img = document.createElement("img");
        img.src = "https://i.pximg.net/img-master/img/" + file + "_master1200.jpg";
        img.style.cssText = "display:block;width:620px;height:620px;margin:0 0 90px";
        document.body.append(img);
      }
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    const current = page.locator(".pt-image-control");
    await current.getByRole("button", { name: "取消第 1 张并删除本地图片" }).waitFor();
    await page.evaluate(() => window.scrollTo(0, 710));
    await current.getByRole("button", { name: "取消第 125 张并删除本地图片" }).waitFor();
    await page.evaluate(() => window.scrollTo(0, 350));
    await current.getByRole("button", { name: "取消第 1 张并删除本地图片" }).waitFor();
    assert.equal(await current.count(), 2);
    if (process.env.PREVIEW_DIR) await page.screenshot({ path: path.join(process.env.PREVIEW_DIR, "current.png") });
    await current.getByRole("button", { name: "取消第 125 张并删除本地图片" }).click();
    assert.deepEqual((await lastChange()).selected, [0, 3, 4]);
    await current.getByRole("button", { name: "跟踪第 125 张" }).click();
    assert.deepEqual((await lastChange()).selected, [0, 3, 4, 124]);
    await page.evaluate(() => window.scrollTo(0, 1420));
    await current.waitFor({ state: "detached" });
    await page.locator("#pixiv-tracker-dock .pt-partial").click();
    await picker.waitFor();
    await page.evaluate(() => {
      history.pushState(null, "", "/novel/show.php?id=82");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await picker.waitFor({ state: "detached" });
    assert.equal(await page.locator("#pixiv-tracker-dock .pt-partial").count(), 0);
    assert.equal(await page.evaluate(() => messages.filter((m) => m.action === "pageInfo").length), 3);
    await page.evaluate(() => publish({ libraryLocation: { newValue: { pending: { 456: [] } } } }, "local"));
    const connect = page.locator("#pixiv-tracker-connect");
    await connect.click();
    assert.equal(await page.evaluate(() => messages.at(-1).action), "connectFolder");
    await page.evaluate(() => publish({ libraryLocation: { newValue: {} } }, "local"));
    assert.equal(await connect.isVisible(), false);
    assert.deepEqual(errors, []);
    console.log("Card deduplication, layout, 137-image selection, deletion review, visible page controls and SPA updates passed.");
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
