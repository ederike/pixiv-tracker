// Run with a Chromium build that supports loading unpacked extensions.
const { chromium } = require("playwright");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs/promises");
const assert = require("node:assert/strict");

(async () => {
  const root = process.env.PT_EXTENSION_DIR || path.resolve(__dirname, "..");
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "pt-smoke-"));
  const extension = path.join(temp, "unpacked");
  for (const file of ["manifest.json", "sidepanel.html", "sidepanel.js", "sidepanel.css", "content.js", "content.css",
    "lib", "icons", "rules.json", "background.js"]) {
    await fs.cp(path.join(root, file), path.join(extension, file), { recursive: true });
  }
  const downloads = path.join(temp, "downloads");
  const profileDir = path.join(temp, "profile", "Default");
  await fs.mkdir(downloads);
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(path.join(profileDir, "Preferences"), JSON.stringify({
    download: { default_directory: downloads, prompt_for_download: false, directory_upgrade: true },
  }));
  const browser = await chromium.launchPersistentContext(path.join(temp, "profile"), {
    headless: true,
    executablePath: process.env.CHROME_PATH || chromium.executablePath(),
    downloadsPath: downloads,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  try {
    const worker = browser.serviceWorkers()[0] || await browser.waitForEvent("serviceworker", { timeout: 5000 });
    assert.equal(new URL(worker.url()).pathname, "/background.js");
    const page = await browser.newPage();
    await worker.evaluate(() => {
      PT.pixivAjax = async (url) => {
        if (url.includes("profile/all")) return { illusts: { 90001: null } };
        if (url.includes("/user/")) return { userId: "88001", name: "模拟测试" };
        throw new Error("offline test");
      };
    });
    await page.goto(new URL("/sidepanel.html", worker.url()).href);
    await page.locator("#addInput").fill("88001");
    await page.locator("#addForm button").click();
    await page.locator(".card").waitFor({ timeout: 3500 });
    await page.locator("#updateBtn").click();
    await page.getByText(/失败 1/).waitFor({ timeout: 3500 });
    const rec = await worker.evaluate(() => PT.readArtist("88001"));
    assert.deepEqual(rec.illusts.pending, ["90001"]);
    assert.deepEqual(rec.illusts.ids, []);
    console.log("MV3 loaded. Real storage and messaging retained an offline work.");
    // Playwright normally changes download names to GUIDs. Use Chrome's own
    // filename handling inside the isolated profile and its temporary folder.
    const session = await browser.newCDPSession(page);
    await session.send("Browser.setDownloadBehavior", { behavior: "default" });
    await worker.evaluate(async () => {
      PT.pixivAjax = async (url) => {
        if (url.includes("profile/all")) return { novels: { 90002: null } };
        return { id: "90002", userId: "88001", title: "Fixture", userName: "Test",
          createDate: "2026-06-15", content: "local smoke test" };
      };
      const rec = await PT.readArtist("88001");
      rec.downloadNovels = true;
      rec.downloadIllusts = false;
      await PT.saveArtist(rec);
    });
    await page.evaluate(() => PT.request("update"));
    const result = await worker.evaluate(() => chrome.storage.local.get(["artist:88001", "progress"]));
    const novel = result["artist:88001"].novels;
    assert.deepEqual(novel.ids, ["90002"], JSON.stringify(result.progress));
    const receipt = novel.details["90002"].files[0];
    assert.equal(await fs.realpath(receipt.absolute), await fs.realpath(path.join(downloads, receipt.path)));
    assert.match(receipt.path, /^Pixiv\/模拟测试_UID_88001\/2026-06-15_novel_90002_模拟测试_uid_88001_p000of1_b/);
    assert.match(await fs.readFile(receipt.absolute, "utf8"), /local smoke test/);
    await page.evaluate(() => PT.request("work", { uid: "88001", kind: "novels", id: "90002", choice: "delete" }));
    await assert.rejects(fs.stat(receipt.absolute), { code: "ENOENT" });
    await page.evaluate(() => PT.request("update"));
    const final = await worker.evaluate(() => chrome.storage.local.get(["artist:88001", "progress"]));
    assert.equal(final.progress.total, 0);
    assert.deepEqual(final["artist:88001"].novels.scope.exclude, ["90002"]);
    console.log("Native Chrome download, filename, exclusion and test file deletion passed.");
    await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      window.showDirectoryPicker = () => root.getDirectoryHandle("Test Library", { create: true });
    });
    page.setDefaultTimeout(6000);
    await page.locator("#settingsToggle").click();
    await page.locator('[data-library="choose"]').click();
    assert.equal(await page.locator("#carry").isChecked(), false);
    await page.locator("#carry").check();
    await page.getByText("创建并连接", { exact: true }).click();
    await page.getByText("Test Library · 已连接").waitFor();
    const managed = await page.evaluate(async () => {
      await PT.request("work", { uid: "88001", kind: "novels", id: "90002", choice: "want" });
      const artist = await PT.readArtist("88001");
      artist.novels.scope = PT.normalizeScope({ mode: "selected", ids: ["90002"], exclude: ["90003"],
        ranges: [{ start: "2026-06-01", end: "2026-06-30" }] });
      await PT.saveArtist(artist);
      await PT.request("update");
      const { root, data } = await PT.openLibrary();
      const file = data.artists["88001"].novels.details["90002"]?.files[0];
      if (!file) throw new Error(JSON.stringify(await chrome.storage.local.get("progress")));
      const content = await (await PT.libraryFile(root, file.path, "88001", "novels", "90002", 0)).file.text();
      return { data, file, content };
    });
    assert.match(managed.content, /local smoke test/);
    assert.match(managed.file.path, /^模拟测试_UID_88001\/2026-06-15_novel_/);
    assert.equal(managed.file.hash.length, 64);
    assert.doesNotMatch(JSON.stringify(managed.data), /downloadId|absolute|Test Library/);
    // A second folder and an empty browser cache simulate another computer.
    await page.evaluate(async () => {
      const parent = await navigator.storage.getDirectory();
      const target = await parent.getDirectoryHandle("Moved Library", { create: true });
      const { root } = await PT.openLibrary();
      async function copy(src, dest) {
        for await (const [name, handle] of src.entries()) {
          if (handle.kind === "directory") {
            await copy(handle, await dest.getDirectoryHandle(name, { create: true }));
          } else {
            const out = await (await dest.getFileHandle(name, { create: true })).createWritable();
            await out.write(await handle.getFile());
            await out.close();
          }
        }
      }
      await copy(root, target);
      await chrome.storage.local.clear();
    });
    await page.reload();
    await page.evaluate(async () => {
      const parent = await navigator.storage.getDirectory();
      window.showDirectoryPicker = () => parent.getDirectoryHandle("Moved Library");
    });
    await page.locator("#settingsToggle").click();
    await page.locator('[data-library="choose"]').click();
    await page.getByText("在目录中找到 1 个已记录的文件。").waitFor();
    await page.locator("#confirm").click();
    await page.getByText("Moved Library · 已连接").waitFor();
    const restored = await worker.evaluate(() => PT.readArtist("88001"));
    assert.deepEqual(restored.novels.scope, managed.data.artists["88001"].novels.scope);
    assert.deepEqual(restored.illusts.pending, ["90001"]);
    await page.evaluate(() => PT.request("update"));
    assert.equal((await worker.evaluate(() => chrome.storage.local.get("progress"))).progress.total, 0);
    await page.evaluate(async () => {
      await PT.request("work", { uid: "88001", kind: "novels", id: "90002", choice: "cancel" });
      await PT.request("update");
    });
    const after = await page.evaluate(async (path) => {
      const { root, data } = await PT.openLibrary();
      const original = await (await navigator.storage.getDirectory()).getDirectoryHandle("Test Library");
      const exists = async (dir) => {
        try {
          await PT.libraryFile(dir, path, "88001", "novels", "90002", 0);
          return true;
        } catch (e) {
          if (e.name !== "NotFoundError") throw e;
          return false;
        }
      };
      return [await exists(original), await exists(root), data.artists["88001"].novels.scope.exclude];
    }, managed.file.path);
    assert.deepEqual(after, [true, false, ["90002", "90003"]]);
    console.log("Portable folder, real IndexedDB handles, relocation, and delete in the connected copy only passed.");
    await worker.evaluate(() => {
      PT.pixivAjax = async (url) => {
        if (url.includes("profile/all")) return { illusts: { 99001: null } };
        if (url.endsWith("/pages")) return [];
        return { id: "99001", userId: "99000", userName: "Fixture", pageCount: 300, createDate: "2026-06-15" };
      };
      PT.fetchDownload = async () => ({ title: "Album", date: "2026-06-15", published: "2026-06-15",
        sources: Array.from({ length: 300 }, (_, i) => ({ ext: "jpg", url: "data:image/jpeg,fixture" + i })) });
    });
    const disk = await page.evaluate(async () => {
      const id = "99001", uid = "99000";
      async function choose(selected) {
        const { revision, count } = await PT.request("pageInfo", { id, uid });
        await PT.request("pages", { id, uid, selected, revision, count });
        await PT.request("update");
        const { data, root } = await PT.openLibrary();
        const files = [];
        for await (const name of (await root.getDirectoryHandle("Fixture_UID_99000")).keys()) {
          files.push(PT.parseDownloadName(name).page);
        }
        return [files.sort((a,b) => a-b), data.artists[uid].illusts.pages[id].selected,
          (await chrome.storage.local.get("progress")).progress.imageSaved];
      }
      return [await choose([0, 45, 299]), await choose([45, 299]), await choose([45, 98, 299])];
    });
    assert.deepEqual(disk, [[[0,45,299],[0,45,299],3], [[45,299],[45,299],0], [[45,98,299],[45,98,299],1]]);
    console.log("Selected pages, actual library files and incremental image counts agree.");

    // Use real files in the isolated Chrome profile. Simulate the worker
    // losing read/write permission after finishing an update from a start ID.
    await page.evaluate(async () => {
      const id = "99001", uid = "99000";
      window.work = (choice) => PT.request("work", { uid, id, kind: "illusts", choice });
      window.select = async (selected) => {
        const { count, revision } = await PT.request("pageInfo", { uid, id });
        return PT.request("pages", { id, uid, selected, count, revision, confirmed: true });
      };
      await work("from");
      await PT.request("update");
      const { root } = await PT.openLibrary();
      window.filePages = async () => {
        const files = [];
        for await (const name of (await root.getDirectoryHandle("Fixture_UID_99000")).keys()) {
          files.push(PT.parseDownloadName(name).page);
        }
        return files.sort((a, b) => a - b);
      };
    });
    assert.deepEqual(await page.evaluate(async () => {
      await select([45, 299]);
      const removed = await filePages();
      await select([45, 98, 299]);
      const beforeUpdate = await filePages();
      await PT.request("update");
      return [removed, beforeUpdate, await filePages()];
    }), [[45,299], [45,299], [45,98,299]]);
    await worker.evaluate(() => {
      self.originalHandle = PT.libraryHandle;
      PT.libraryHandle = async () => ({ queryPermission: async () => "prompt" });
    });
    assert.deepEqual(await page.evaluate(async () => {
      const first = await select([45, 299]);
      const cancel = await work("cancel");
      const restore = await work("want");
      const last = await select([98, 299]);
      return [first.deferred, cancel.deferred, restore.deferred, last.selected, await filePages()];
    }), [true, true, true, [98,299], [45,98,299]]);
    await page.locator("#connectFolder").waitFor();
    await worker.evaluate(() => { PT.libraryHandle = self.originalHandle; });
    await page.evaluate(() => {
      const handle = PT.libraryHandle;
      window.prompts = 0;
      PT.libraryHandle = async (...args) => {
        const dir = await handle(...args);
        dir.queryPermission = async () => prompts ? "granted" : "prompt";
        dir.requestPermission = async () => {
          if (!navigator.userActivation.isActive) throw new Error("Missing user gesture");
          prompts++;
          return "granted";
        };
        return dir;
      };
    });
    await page.locator("#connectFolder").click();
    await page.locator("#folderAccess").waitFor({ state: "hidden" });
    await page.waitForFunction(() => !state.busy);
    assert.deepEqual(await page.evaluate(async () => {
      const { data } = await PT.openLibrary();
      const bucket = data.artists["99000"].illusts;
      const connected = await filePages();
      await PT.request("update");
      return [bucket.scope.fromId, bucket.pages["99001"].selected, connected, await filePages()];
    }), ["99001", [98,299], [98,299], [98,299]]);
    assert.equal(await page.evaluate(() => prompts), 1);
    console.log("From-ID tracking, immediate deletion, delayed re-download and offline changes across reconnect passed.");

    const loseAccess = () => worker.evaluate(() => {
      PT.libraryHandle = async () => ({ queryPermission: async () => "prompt" });
    });
    const restoreAccess = () => worker.evaluate(() => { PT.libraryHandle = self.originalHandle; });
    await loseAccess();
    assert.equal(await page.evaluate(async () => (await select([299])).deferred), true);
    await restoreAccess();
    // The first edit after permission returns re-selects 98. Flushing the
    // queue before applying it would wrongly delete both files.
    assert.deepEqual(await page.evaluate(async () => {
      const result = await select([98]);
      const { data } = await PT.openLibrary();
      const artist = data.artists["99000"];
      return [await filePages(), result.saved, result.revision === artist.revision,
        artist.illusts.pages["99001"].selected, artist.illusts.scope.fromId, prompts];
    }), [[98], [98], true, [98], "99001", 1]);
    await loseAccess();
    await page.evaluate(() => select([98, 299]));
    await restoreAccess();
    await page.evaluate(() => PT.request("resumeLibrary"));
    await page.locator("#folderAccess").waitFor({ state: "hidden" });
    assert.deepEqual(await page.evaluate(async () =>
      (await PT.openLibrary()).data.artists["99000"].illusts.pages["99001"].selected), [98, 299]);
    console.log("Permission recovery on edit and on tab return preserves re-selected files without prompts.");

    // Simulate Chrome's permission UI only in the dedicated extension tab.
    await browser.addInitScript(() => {
      if (location.hash !== "#access") return;
      window.prompts = 0;
      FileSystemDirectoryHandle.prototype.queryPermission = async () => prompts ? "granted" : "prompt";
      FileSystemDirectoryHandle.prototype.requestPermission = async ({ mode }) => {
        if (!navigator.userActivation.isActive || mode !== "readwrite") throw new Error("Missing click or wrong mode");
        prompts++;
        return "granted";
      };
      window.showDirectoryPicker = () => { throw new Error("Should reuse the stored folder"); };
    });
    await loseAccess();
    await page.evaluate(() => select([98]));
    const [access] = await Promise.all([browser.waitForEvent("page"), page.locator("#accessLink").click()]);
    access.setDefaultTimeout(4500);
    await access.locator("#connectFolder").waitFor();
    assert.equal(new URL(access.url()).hash, "#access");
    assert.match(await access.locator("#folderMessage").textContent(), /每次访问都允许/);
    assert.equal(await access.evaluate(() => prompts), 0);
    await restoreAccess();
    await access.locator("#connectFolder").click();
    await access.getByText(/当前可读写/).waitFor();
    assert.equal(await access.evaluate(() => prompts), 1);
    await page.locator("#folderAccess").waitFor({ state: "hidden" });
    await access.close();
    console.log("A foreground permission tab reuses the IndexedDB handle and synchronizes the panel.");

    // Exercise the installed content script and worker together, including
    // single-image works both inside and outside the author's starting ID.
    await worker.evaluate(() => {
      self.lookups = [];
      const slowLookup = new Promise((resolve) => { self.finishLookup = resolve; });
      PT.pixivAjax = async (path) => {
        const id = path.split("/")[3];
        lookups.push(path);
        if (id === "99103" && lookups.filter((url) => url === path).length === 1) throw new Error("offline");
        if (id === "99105") await slowLookup;
        if (id === "99106") {
          if (path.endsWith("/pages")) return ["cover", "second", "last"].map((name) =>
            ({ urls: { regular: "https://i.pximg.net/img-master/" + name + ".webp?size=900" } }));
          return { id, userId: "99100", pageCount: 3, urls: { regular: "https://i.pximg.net/img-master/cover.webp" } };
        }
        if (id === "99107") return { id, userId: "99100", pageCount: 1, illustType: 2 };
        if (id === "123456789") return { id, userId: "99108", userName: "Fixture", pageCount: 3 };
        return { id, userId: "99100", userName: "Test", pageCount: id === "99104" ? 3 : 1 };
      };
    });
    const pixiv = await browser.newPage();
    pixiv.setDefaultTimeout(5000);
    await pixiv.route("**/*", (route) => {
      if (route.request().resourceType() === "image") {
        return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="80"/>' });
      }
      const id = route.request().url().split("/").pop();
      return route.fulfill({ contentType: "text/html", body: `<!doctype html><meta charset="utf-8">
        <style>img {display:block;width:128px;height:80px}</style>
        <img id="art" src="https://i.pximg.net/img-master/img/${id}_p0_master1200.jpg">
        <img src="https://i.pximg.net/img-master/img/99999_p0_master1200.jpg">` });
    });
    const go = (id) => pixiv.goto("https://www.pixiv.net/artworks/" + id);
    const buttons = pixiv.locator(".pt-image-control button");
    const checked = (state) => pixiv.locator('.pt-image-control button[aria-pressed="' + state + '"]');
    await go(99101);
    await checked(false).click();
    await checked(true).click();
    await checked(false).waitFor();
    assert.equal(await buttons.count(), 1);
    assert.deepEqual(await worker.evaluate(async () => (await PT.readArtist("99100")).illusts.scope.exclude), ["99101"]);
    await go(99102);
    await checked(false).waitFor();
    await pixiv.locator('#pixiv-tracker-dock button[title="从这件作品开始跟踪"]').click();
    await checked(true).waitFor();
    await go(99103);
    await buttons.waitFor();
    await checked(true).waitFor(); // failed metadata lookup retries without opening the picker
    await checked(true).click();
    await checked(false).waitFor();
    await checked(false).click();
    await checked(true).waitFor();
    assert.equal(await worker.evaluate(async () => (await PT.readArtist("99100")).illusts.scope.fromId), "99102");
    await go(99101);
    await checked(false).click(); // restore an excluded work below the starting ID
    await checked(true).waitFor();
    await go(99104);
    await checked(true).waitFor();
    await pixiv.evaluate(() => {
      const art = document.getElementById("art");
      art.insertAdjacentHTML("afterend", '<img id="lazy" data-src="https://i.pximg.net/img-original/99104_p1.png">' +
        '<a href="https://i.pximg.net/img-original/99104_p2.png"><img src="data:,"></a>');
    });
    await pixiv.waitForFunction(() => document.querySelectorAll(".pt-image-control.pt-compact").length === 3);
    await pixiv.getByRole("button", { name: "取消第 2 张", exact: true }).click();
    await pixiv.getByRole("button", { name: "跟踪第 2 张", exact: true }).waitFor();
    assert.deepEqual(await worker.evaluate(async () =>
      (await PT.readArtist("99100")).illusts.pages["99104"].selected), [0, 2]);
    assert.equal(await worker.evaluate(() => lookups.some((path) => path.endsWith("/pages"))), false);
    await pixiv.locator("#lazy").evaluate((img) => { img.dataset.src = "https://i.pximg.net/img-original/99999_p1.png"; });
    await pixiv.waitForFunction(() => document.querySelectorAll(".pt-image-control").length === 2);
    await go(99105);
    await buttons.click();
    await worker.evaluate(() => self.finishLookup());
    await checked(true).waitFor();
    assert.equal(await worker.evaluate(async () =>
      (await PT.readArtist("99100")).illusts.scope.exclude.includes("99105")), false);
    await loseAccess();
    await checked(true).click();
    const [fromPixiv] = await Promise.all([browser.waitForEvent("page", { timeout: 5000 }),
      pixiv.locator("#pixiv-tracker-connect").click()]);
    await fromPixiv.locator("#connectFolder").waitFor({ timeout: 5000 });
    assert.equal(new URL(fromPixiv.url()).hash, "#access");
    await restoreAccess();
    await fromPixiv.locator("#connectFolder").click();
    await pixiv.locator("#pixiv-tracker-connect").waitFor({ state: "hidden" });
    await fromPixiv.close();

    await go(99106);
    await checked(true).waitFor();
    await pixiv.evaluate(() => {
      document.body.querySelector("#art").outerHTML = '<main><figure>' +
        '<img src="https://i.pximg.net/c/800x800/img-master/last.webp?size=720">' +
        '<img src="https://i.pximg.net/img-master/cover.webp">' +
        '<img id="unknown" src="data:,">' +
        '<a href="/artworks/99999"><img src="https://i.pximg.net/img-master/second.webp"></a>' +
        '</figure></main>';
    });
    await pixiv.getByRole("button", { name: "取消第 3 张", exact: true }).click();
    await pixiv.getByRole("button", { name: "跟踪第 3 张", exact: true }).waitFor();
    assert.deepEqual(await worker.evaluate(async () =>
      (await PT.readArtist("99100")).illusts.pages["99106"].selected), [0, 1]);
    assert.equal(await buttons.count(), 3);
    await pixiv.getByRole("button", { name: "选择这件作品要跟踪的图片" }).click();
    await pixiv.locator("#pixiv-tracker-images [data-close]").click();
    await pixiv.locator("#unknown").evaluate((img) => { img.dataset.pageIndex = "1"; });
    await pixiv.getByRole("button", { name: "取消第 2 张", exact: true }).waitFor();
    assert.equal(await worker.evaluate(() => lookups.filter((url) => url === "/ajax/illust/99106/pages").length), 1);
    await go(99107);
    await checked(true).waitFor();
    await pixiv.evaluate(() => {
      document.querySelector("#art").outerHTML = '<main><figure style="visibility:hidden"><canvas width="400" height="300"></canvas></figure></main>';
    });
    await buttons.waitFor({ state: "detached" });
    await pixiv.locator("figure").evaluate((figure) => { figure.style.visibility = "visible"; });
    await checked(true).waitFor();
    assert.equal(await buttons.count(), 1);
    await pixiv.locator("canvas").evaluate((canvas) => {
      canvas.outerHTML = '<div id="backdrop" style="width:400px;height:300px"></div>';
    });
    await buttons.waitFor({ state: "detached" });
    await pixiv.locator("#backdrop").evaluate((elem) => {
      elem.style.backgroundImage = 'url("https://i.pximg.net/img-master/99107-v2_p0_master1200.jpg")';
    });
    await checked(true).waitFor();
    await pixiv.locator("#backdrop").evaluate((elem) => { elem.style.backgroundImage = "none"; });
    await buttons.waitFor({ state: "detached" });
    console.log("Non-sequential URL matching, safe picker fallback and late reader visibility passed.");

    // Model a multi-page reader with a 32-character hash before each page
    // marker. No images or metadata are fetched from Pixiv.
    await pixiv.evaluate((source) => {
      history.pushState(null, "", "/artworks/123456789");
      const figure = document.querySelector("figure");
      figure.replaceChildren();
      for (const n of [0, 1, 2]) {
        const img = document.createElement("img");
        img.style.cssText = "width:360px;height:160px;margin-bottom:8px";
        img.dataset.src = source.replace("_p0_", "_p" + n + "_");
        figure.append(img);
      }
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, "https://i.pximg.net/img-master/img/2026/01/01/00/00/00/123456789-0123456789abcdef0123456789abcdef_p0_master1200.jpg");
    await pixiv.waitForFunction(() => document.querySelectorAll('.pt-image-control button[aria-pressed="false"]').length === 3);
    const imageButton = (name) => pixiv.getByRole("button", { name, exact: true });
    for (let n = 1; n <= 3; n++) {
      const box = await pixiv.locator("figure img").nth(n - 1).boundingBox();
      const btn = await imageButton("跟踪第 " + n + " 张").boundingBox();
      assert.ok(Math.abs(box.x + box.width - btn.x - btn.width - 12) < 2 && Math.abs(btn.y - box.y - 12) < 2);
    }
    await imageButton("跟踪第 1 张").click();
    await imageButton("取消第 1 张").waitFor();
    await imageButton("跟踪第 3 张").click();
    await imageButton("取消第 3 张").waitFor();
    await imageButton("取消第 1 张").click();
    await imageButton("跟踪第 1 张").waitFor();
    assert.deepEqual(await worker.evaluate(async () =>
      (await PT.readArtist("99108")).illusts.pages["123456789"].selected), [2]);
    console.log("Hashed Pixiv filenames preserve top-right controls and independent page selections.");
    await pixiv.close();
    console.log("Single images, start IDs, exclusions, transient errors and small lazy-loaded pages passed.");
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
