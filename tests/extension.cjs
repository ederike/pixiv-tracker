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
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
