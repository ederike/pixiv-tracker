const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

function harness() {
  const data = {};
  const downloads = [];
  const deleted = [];
  let handler;
  let lock = false;
  const chrome = {
    runtime: {
      id: "tracker",
      getURL: (file) => "chrome-extension://tracker/" + file,
      onMessage: { addListener: (fn) => { handler = fn; } },
    },
    sidePanel: { setPanelBehavior: async () => {} },
    storage: { local: {
      get: async () => structuredClone(data),
      set: async (patch) => Object.assign(data, structuredClone(patch)),
      remove: async (keys) => { for (const key of keys) delete data[key]; },
    } },
    downloads: {
      download: async ({ filename }) => {
        const id = downloads.length;
        downloads.push({ id, filename: "/Downloads/" + filename, byExtensionId: "tracker",
          state: "complete", exists: true, fileSize: 25, startTime: new Date().toISOString() });
        return id;
      },
      search: async ({ id }) => downloads[id] ? [downloads[id]] : [],
      removeFile: async (id) => { deleted.push(id); downloads[id].exists = false; },
    },
  };
  const context = vm.createContext({
    chrome, crypto, URL, console, setTimeout, AbortSignal,
    navigator: { locks: {
      request: async (_, __, task) => {
        if (lock) return task(null);
        lock = true;
        try { return await task(true); } finally { lock = false; }
      },
    } },
  });
  function load(file) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), context, { filename: file });
  }
  context.importScripts = (...files) => files.forEach(load);
  load("background.js");
  const PT = context.PT;
  PT.fetchUser = async (userId) => ({ userId, userName: "same_name" });
  PT.fetchUserWorks = async () => ({ illusts: ["79"], novels: [] });
  PT.fetchDownload = async () => ({
    title: "test", date: "2025-02-22", published: "2025-02-22", tags: [],
    sources: [0, 1].map((page) => ({ ext: "jpg", url: "https://i.pximg.net/example_p" + page + ".jpg" })),
  });
  const send = async (action, extra) => {
    const response = await new Promise((resolve) => handler({ action, ...extra }, {}, resolve));
    if (!response.ok) throw new Error(response.error);
    return response.result;
  };
  return { send, chrome, data, downloads, deleted, PT };
}

test("one click persists a plan, reports browser rejection, retries and only then counts success", async () => {
  const { send, chrome, data, downloads } = harness();
  await send("subscribe", { uid: "123" });
  const download = chrome.downloads.download;
  chrome.downloads.download = async () => { throw new Error("browser blocked"); };
  await send("update");
  assert.equal(data.progress.failed, 1);
  assert.equal(data.progress.saved, 0);
  assert.equal(data.progress.stage, "warning");
  assert.deepEqual(data["artist:123"].illusts.ids, []);
  assert.deepEqual(data["artist:123"].illusts.pending, ["79"]);
  assert.equal(data["artist:123"].illusts.latestId, "");
  chrome.downloads.download = download;
  await send("update");
  assert.equal(data.progress.saved, 1);
  assert.equal(data.progress.stage, "complete");
  assert.equal(data["artist:123"].illusts.latestId, "79");
  assert.equal(downloads.length, 2);
  downloads[0].exists = false; // external deletion does not undo a confirmed save
  await send("update");
  assert.equal(downloads.length, 2);
});

test("one interrupted page does not complete the work, retry downloads only missing page", async () => {
  const { send, chrome, data, downloads } = harness();
  await send("subscribe", { uid: "123" });
  const download = chrome.downloads.download;
  chrome.downloads.download = async (options) => {
    const id = await download(options);
    if (id === 1) downloads[id].state = "interrupted";
    return id;
  };
  await send("update");
  assert.equal(data.progress.saved, 0);
  assert.equal(data["artist:123"].illusts.details["79"].files[0].complete, true);
  assert.deepEqual(data["artist:123"].illusts.pending, ["79"]);
  await send("update");
  assert.equal(data.progress.saved, 1);
  assert.equal(downloads.length, 3);
  assert.match(downloads[2].filename, /_p001of2_/);
});

test("delete permanently excludes the latest work until it is explicitly chosen again", async () => {
  const { send, data, deleted, downloads } = harness();
  const work = { uid: "123", id: "79", kind: "illusts" };
  await send("subscribe", { uid: "123" });
  await send("update");
  await send("work", { ...work, choice: "delete" });
  assert.deepEqual(deleted, [0, 1]);
  assert.deepEqual(data["artist:123"].illusts.scope.exclude, ["79"]);
  await send("update");
  assert.equal(data.progress.total, 0);
  assert.equal(downloads.length, 2);
  await send("work", { ...work, choice: "want" });
  await send("update");
  assert.equal(downloads.length, 4);
});

test("wrong download owner, filename, empty file or HTML never count as saved", async () => {
  const { send, chrome, downloads, data } = harness();
  const download = chrome.downloads.download;
  for (const patch of [{ byExtensionId: "other" }, { filename: "/Downloads/wrong.jpg" }, { fileSize: 0 }, { mime: "text/html" }]) {
    chrome.downloads.download = async (options) => {
      const id = await download(options);
      Object.assign(downloads[id], patch);
      return id;
    };
    const uid = String(1000 + downloads.length);
    await send("subscribe", { uid });
    await send("update");
    assert.equal(data["artist:" + uid].illusts.ids.length, 0);
    assert.equal(data["artist:" + uid].illusts.pending.length, 1);
  }
});

test("refuses to remove unverified files even if the UID is the same", async () => {
  const { send, downloads, deleted, data } = harness();
  await send("subscribe", { uid: "123" });
  await send("update");
  downloads[0].byExtensionId = "not-this-extension";
  downloads[1].filename = "/Downloads/something-else.jpg";
  await assert.rejects(send("work", { uid: "123", kind: "illusts", id: "79", choice: "delete" }), /无法核实/);
  assert.deepEqual(deleted, []);
  assert.deepEqual(data["artist:123"].illusts.scope.exclude, ["79"]);
});

test("artist identity never uses display name, and a work must belong to the selected UID", async () => {
  const { PT, send, data } = harness();
  PT.fetchWorkOwner = async () => ({ userId: "123" });
  await send("subscribe", { uid: "456" });
  await send("subscribe", { id: "79", kind: "illusts" });
  assert.equal(data["artist:123"].illusts.scope.mode, "selected");
  assert.deepEqual(data["artist:123"].illusts.scope.ids, ["79"]);
  assert.equal(data["artist:456"].illusts.scope.mode, "new");
  await assert.rejects(send("subscribe", { uid: "456", id: "79", kind: "illusts" }), /不属于/);
});

test("stop keeps queue and concurrent updates are rejected", async () => {
  const { PT, send, data } = harness();
  await send("subscribe", { uid: "123" });
  let release;
  PT.fetchUserWorks = () => new Promise((resolve) => { release = resolve; });
  const running = send("update");
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(send("update"), /正在更新/);
  await send("stop");
  release({ illusts: ["79"], novels: [] });
  await running;
  assert.equal(data.progress.stage, "paused");
  assert.deepEqual(data["artist:123"].illusts.pending, ["79"]);
  assert.deepEqual(data["artist:123"].illusts.ids, []);
});

test("a failed date service cannot broaden the subscription or block an explicit ID", async () => {
  const { PT, send, data } = harness();
  await send("subscribe", { uid: "123" });
  const rec = await PT.readArtist("123");
  rec.illusts.scope = { mode: "selected", ids: ["79"], exclude: [], ranges: [{ start: "2025-01-01", end: "2025-02-01" }] };
  await PT.saveArtist(rec);
  PT.fetchUserWorks = async () => ({ illusts: ["79", "80"], novels: [] });
  PT.fetchPublishTimes = async () => { throw new Error("no date metadata"); };
  await send("update");
  assert.equal(data.progress.stage, "warning");
  assert.equal(data.progress.total, 1);
  assert.deepEqual(data["artist:123"].illusts.ids, ["79"]);
});

test("correcting a wrong destination lets a later update retry instead of reusing the bad receipt", async () => {
  const { chrome, send, data, downloads } = harness();
  await send("subscribe", { uid: "123" });
  const download = chrome.downloads.download;
  chrome.downloads.download = async (options) => {
    const id = await download(options);
    if (id === 0) downloads[id].filename = "/wrong-folder/image.jpg";
    return id;
  };
  await send("update");
  assert.equal(data.progress.saved, 0);
  await send("update");
  assert.equal(data.progress.saved, 1);
  assert.equal(downloads.length, 3);
});

test("direct cancel removes the explicit selection without requiring an already saved file", async () => {
  const { PT, send, data, deleted } = harness();
  PT.fetchWorkOwner = async () => ({ userId: "123" });
  await send("subscribe", { id: "79", kind: "illusts" });
  await send("work", { uid: "123", id: "79", kind: "illusts", choice: "cancel" });
  await send("update");
  assert.deepEqual(deleted, []);
  assert.deepEqual(data["artist:123"].illusts.scope.ids, []);
  assert.deepEqual(data["artist:123"].illusts.scope.exclude, ["79"]);
  assert.equal(data.progress.total, 0);
});

test("scope reduction previews the exact affected works before removing only those files", async () => {
  const { PT, send, data, deleted } = harness();
  PT.fetchUserWorks = async () => ({ illusts: ["79", "78"], novels: [] });
  await send("subscribe", { uid: "123" });
  await send("update");
  const change = { uid: "123", revision: data["artist:123"].revision, scopes: { illusts: { mode: "selected", ids: ["78"] } } };
  assert.equal((await send("scope", change)).review, 1);
  assert.deepEqual(deleted, []);
  await send("scope", { ...change, confirmed: true });
  assert.deepEqual(deleted, [0, 1]);
  assert.deepEqual(data["artist:123"].illusts.ids, ["78"]);
  await assert.rejects(send("scope", { ...change, confirmed: true }), /变化/);
  await send("update");
  assert.equal(data.progress.total, 0);
});

test("unfollow clears all managed pages, never those belonging to another artist", async () => {
  const { PT, send, data, deleted } = harness();
  PT.fetchUserWorks = async (uid) => ({ illusts: [uid + "99"], novels: [] });
  for (const uid of ["123", "456"]) await send("subscribe", { uid });
  await send("update");
  await send("unfollow", { uid: "123", revision: data["artist:123"].revision });
  assert.deepEqual(deleted, [0, 1]);
  assert.equal(data["artist:123"], undefined);
  assert.deepEqual(data["artist:456"].illusts.ids, ["45699"]);
});

test("cancelling a blocked multi-page work removes saved pages and clears remaining retries", async () => {
  const { send, chrome, data, downloads, deleted } = harness();
  await send("subscribe", { uid: "123" });
  const download = chrome.downloads.download;
  chrome.downloads.download = async (options) => {
    const id = await download(options);
    if (id === 1) downloads[id].state = "interrupted";
    return id;
  };
  await send("update");
  await send("work", { uid: "123", kind: "illusts", id: "79", choice: "cancel" });
  assert.deepEqual(deleted, [0]);
  assert.deepEqual(data["artist:123"].illusts.pending, []);
  assert.deepEqual(data["artist:123"].illusts.details, {});
  await send("update");
  assert.equal(data.progress.total, 0);
});

test("excluding one work before subscribing never prevents choosing another work", async () => {
  const { send, data, PT } = harness();
  PT.fetchWorkOwner = async () => ({ userId: "123" });
  PT.fetchUserWorks = async () => ({ illusts: ["78", "79", "80"], novels: [] });
  await send("subscribe", { id: "78", kind: "illusts", choice: "cancel" });
  await send("subscribe", { id: "79", kind: "illusts" });
  await send("update");
  assert.deepEqual(data["artist:123"].illusts.ids, ["79"]);
  assert.deepEqual(data["artist:123"].illusts.scope.exclude, ["78"]);
});

test("a 300-image work keeps exactly the selected pages across edits, cancellations and updates", async () => {
  const { PT, send, downloads, deleted, data } = harness();
  PT.pixivAjax = async (path) => path.endsWith("/pages")
    ? Array.from({ length: 300 }, (_, i) => ({ urls: { small: "https://i.pximg.net/79_p" + i + ".jpg" } }))
    : { id: "79", userId: "123", userName: "Artist", title: "Work", pageCount: 300, createDate: "2025-02-22" };
  PT.fetchDownload = async () => ({ date: "2025-02-22", published: "2025-02-22", tags: [], title: "Work",
    sources: Array.from({ length: 300 }, (_, i) => ({ ext: "jpg", url: "https://i.pximg.net/79_p" + i + ".jpg" })) });
  const info = () => send("pageInfo", { id: "79" });
  const set = (row, selected, confirmed = false) => send("pages", {
    id: row.id, uid: row.uid, count: row.count, revision: row.revision, selected, confirmed,
  });
  const initial = await info();
  assert.equal(initial.thumbs.length, 300);
  const next = await set(initial, [0, 2, 299]);
  assert.deepEqual([...next.pending], [0, 2, 299]);
  await assert.rejects(set(initial, [0]), /变化/);
  await send("update");
  assert.equal(data.progress.imageSaved, 3);
  assert.equal(data.progress.imageTotal, 3);
  assert.deepEqual(downloads.map((d) => PT.parseDownloadName(d.filename).page), [0, 2, 299]);
  const saved = await info();
  assert.deepEqual([...saved.saved], [0, 2, 299]);
  await assert.rejects(set(saved, [2]), /确认/);
  await assert.rejects(set(saved, [300]), /超出/);
  const reduced = await set(saved, [0, 299]);
  assert.deepEqual(deleted, [1]);
  await send("update");
  assert.equal(downloads.length, 3);
  assert.deepEqual([...reduced.saved], [0, 299]);
  await set(await info(), [0, 8, 299]);
  await send("update");
  assert.equal(downloads.length, 4);
  assert.equal(PT.parseDownloadName(downloads[3].filename).page, 8);
  await set(await info(), [], true);
  await send("update");
  assert.equal(data.progress.total, 0);
  assert.equal(deleted.length, 4);
  assert.deepEqual(data["artist:123"].illusts.scope.exclude, ["79"]);
});

test("switching a saved whole work to a subset preserves remaining files and broader rules", async () => {
  const { PT, send, data, downloads, deleted } = harness();
  await send("subscribe", {uid:"123"});
  await send("update");
  const row = await send("pageInfo", { id:"79", uid:"123" });
  assert.deepEqual([...row.selected],[0,1]);
  await send("pages", { id:"79", uid:"123", count:2, selected:[1], revision:row.revision });
  await send("update");
  assert.equal(downloads.length,2);
  assert.deepEqual(deleted,[0]);
  assert.equal(data["artist:123"].illusts.scope.mode,"new");
  assert.deepEqual([...PT.pageState(data["artist:123"].illusts,"79").saved],[1]);
});

test("pending choices survive a changed index and cannot switch to a different folder", async () => {
  const { send, PT, data, deleted } = harness();
  await send("subscribe", { uid: "123" });
  const work = { uid: "123", id: "79", kind: "illusts" };
  PT.fetchWorkOwner = async () => ({ userId: "123" });
  data.libraryLocation = { id: "pixiv", revision: "first" };
  PT.libraryHandle = async () => ({ queryPermission: async () => "denied" });
  await send("work", { ...work, choice: "cancel" });
  assert.deepEqual(data.libraryLocation.pending, { 123: ["illusts:79"] });
  PT.libraryHandle = async () => ({ queryPermission: async () => "granted" });
  PT.readIndex = async () => ({ id: "pixiv", revision: "other" });
  await assert.rejects(send("resumeLibrary"), /索引已变化/);
  await assert.rejects(PT.syncLibrary({ refresh: true }), /索引已变化/);
  await assert.rejects(PT.useDefaultLibrary(), /先连接/);
  await assert.rejects(PT.attachLibrary({}, {}), /未切换/);
  assert.deepEqual(data["artist:123"].illusts.scope.exclude, ["79"]);
  assert.deepEqual(deleted, []);
});

test("permission checks never prompt in the background or require picking a granted folder again", async () => {
  const { PT, data, send } = harness();
  const prompts = [];
  let permission = "prompt";
  data.libraryLocation = { id: "library", revision: "first", pending: { 123: [] } };
  PT.libraryHandle = async () => ({
    queryPermission: async ({ mode }) => {
      assert.equal(mode, "readwrite");
      return permission;
    },
    requestPermission: async ({ mode }) => {
      prompts.push(mode);
      return permission = "granted";
    },
  });
  PT.readIndex = async () => ({ id: "library", revision: "first", artists: {} });
  await send("resumeLibrary");
  assert.deepEqual(data.libraryLocation.pending, { 123: [] });
  delete data.libraryLocation.pending;
  permission = "denied";
  await assert.rejects(PT.openLibrary({ prompt: true }), /拒绝/);
  assert.deepEqual(prompts, []);
  permission = "prompt";
  await PT.openLibrary({ prompt: true });
  await PT.openLibrary();
  await PT.openLibrary({ prompt: true });
  assert.deepEqual(prompts, ["readwrite"]);
});

test("inline controls load only metadata, then the picker adds previews without a duplicate lookup", async () => {
  const { send, PT } = harness();
  const calls = [];
  PT.pixivAjax = async (path) => {
    calls.push(path);
    if (path.endsWith("/pages")) return [{ urls: {} }, { urls: {} }];
    return { id: "79", userId: "123", pageCount: 2 };
  };
  const info = await send("pageInfo", { id: "79", previews: false });
  assert.equal(info.count, 2);
  assert.equal(info.thumbs.length, 0);
  assert.deepEqual(calls, ["/ajax/illust/79"]);
  assert.equal((await send("pageInfo", { id: "79" })).thumbs.length, 2);
  assert.deepEqual(calls, ["/ajax/illust/79", "/ajax/illust/79/pages"]);
});

test("permission loss between removing a page and saving its receipt does not block another edit", async () => {
  const { send, PT, data, deleted } = harness();
  await send("subscribe", { uid: "123" });
  await send("update");
  const work = { uid: "123", id: "79", count: 2 };
  const edit = (selected) => send("pages", { ...work, selected, revision: data["artist:123"].revision });
  const commit = PT.commitChanges;
  let calls = 0;
  PT.commitChanges = async (patch) => {
    if (++calls === 2) {
      data.libraryLocation = { id: "pixiv", revision: "first" };
      PT.libraryHandle = async () => ({ queryPermission: async () => "prompt" });
      throw Object.assign(new Error("lost"), { name: "NotAllowedError" });
    }
    return commit(patch);
  };
  assert.equal((await edit([0])).deferred, true);
  assert.deepEqual(deleted, [1]);
  assert.deepEqual(data.libraryLocation.pending, { 123: ["illusts:79"] });
  assert.deepEqual(Array.from((await edit([0, 1])).pending), [1]);
  assert.deepEqual(deleted, [1]);
});
