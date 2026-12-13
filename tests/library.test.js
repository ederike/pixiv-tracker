const test = require("node:test");
const assert = require("node:assert/strict");
for (const moduleName of ["constants", "ids", "records", "storage", "fs", "library", "downloads"]) {
  require("../lib/" + moduleName + ".js");
}

function folder(name) {
  const entries = new Map();
  const get = (name, options, create) => {
    if (!entries.has(name)) {
      if (!options?.create) throw new DOMException("missing", "NotFoundError");
      entries.set(name, create());
    }
    return entries.get(name);
  };
  return {
    name, kind: "directory", entries: () => entries.entries(),
    async getDirectoryHandle(name, options) {
      return get(name, options, () => folder(name));
    },
    async getFileHandle(name, options) {
      return get(name, options, () => {
        let data = new Blob();
        return {
          name, kind: "file", getFile: async () => data,
          createWritable: async () => {
            let next;
            return { write: async (bytes) => { next = new Blob([bytes]); }, close: async () => { data = next; } };
          },
        };
      });
    },
    async removeEntry(name) { entries.delete(name); },
  };
}
async function put(dir, name, contents) {
  const file = await dir.getFileHandle(name, { create: true });
  const stream = await file.createWritable();
  await stream.write(contents);
  await stream.close();
}

test("an unindexed copy selects only pages actually present and groups them by UID", async () => {
  const root = folder("Portable");
  const old = await root.getDirectoryHandle("UID_123", { create: true });
  await put(old, "illust_79_uid_123_p000of1_2025-02-22_b20260101083000.jpg", "legacy");
  const dir = await root.getDirectoryHandle("画师_UID_456", { create: true });
  await put(dir, "2024-02-22_illust_97_画师_uid_456_p001of2_b20260101083000.jpg", "partial");
  await put(dir, "2024-02-22_illust_97_画师_uid_789_p000of2_b20260101083000.jpg", "wrong");
  await put(dir, "notes.txt", "untouched");
  const { data, files, skipped } = await PT.prepareLibrary(root, {}, PT.DEFAULT_SETTINGS);
  assert.equal(files, 2);
  assert.equal(skipped, 2);
  assert.equal(data.artists["456"].userName, "画师");
  assert.deepEqual(data.artists["123"].illusts.ids, ["79"]);
  assert.deepEqual(data.artists["456"].illusts.ids, ["97"]);
  assert.deepEqual(data.artists["456"].illusts.pending, []);
  assert.deepEqual(data.artists["456"].illusts.pages["97"], { count: 2, selected: [1] });
  assert.equal(data.artists["123"].illusts.scope.mode, "selected");
  assert.deepEqual(PT.planArtist(data.artists["123"], { illusts: ["79", "101"], novels: [] }, 15).plan, []);
  assert.deepEqual(PT.planArtist(data.artists["456"], { illusts: ["97", "101"], novels: [] }, 15).plan, []);
  assert.equal(data.artists["789"], undefined);
  assert.equal(await PT.readIndex(root), null);
});

test("file replaced after download cannot be deleted, even at equal length", async () => {
  const root = folder("Portable");
  const path = "Pixiv/画师_UID_123/2025-02-22_illust_79_画师_uid_123_p000of1_b20260101083000.jpg";
  const receipt = await PT.writePage(root, path, "data:image/jpeg,first", () => false);
  const [, folderName, name] = path.split("/");
  const dir = await root.getDirectoryHandle(folderName);
  await put(dir, name, "other");
  const rec = PT.normalizeRecord({ userId: "123", illusts: { ids: ["79"], details: { 79: { files: { 0: receipt } } } } });
  let saved;
  PT.openLibrary = async () => ({ root });
  PT.saveArtist = async (value) => { saved = structuredClone(value); };
  await assert.rejects(PT.cancelWorks(rec, [{ kind: "illusts", id: "79" }]), /无法核实/);
  assert.deepEqual(saved.illusts.scope.exclude, ["79"]);
  assert.ok(saved.illusts.details[79].files[0]);
  assert.equal(await (await (await dir.getFileHandle(name)).getFile()).text(), "other");
});

test("moving subscriptions does not carry local file or browser references into another root", () => {
  const old = PT.normalizeRecord({ userId: "123", illusts: {
    ids: ["12", "13"], scope: { mode: "selected", ids: ["12", "13"], exclude: ["13"] },
    details: { 12: { files: { 0: { downloadId: 99, absolute: "/old" } } } },
  } });
  const data = { artists: {} };
  PT.carrySubscriptions(data, { 123: old }, true);
  assert.deepEqual(data.artists["123"].illusts.ids, []);
  assert.deepEqual(data.artists["123"].illusts.pending, ["12"]);
  assert.deepEqual(data.artists["123"].illusts.scope.exclude, ["13"]);
  assert.doesNotMatch(JSON.stringify(data), /downloadId|absolute/);
  const keepDeleted = { artists: {} };
  PT.carrySubscriptions(keepDeleted, { 123: old });
  assert.deepEqual(keepDeleted.artists["123"].illusts.scope.exclude, ["12", "13"]);
  assert.deepEqual(keepDeleted.artists["123"].illusts.pending, []);
});

test("connecting a partial copy reports missing files without changing historical decisions", async () => {
  const root = folder("copy");
  const old = await root.getDirectoryHandle("UID_123", { create: true });
  const name = "illust_79_uid_123_p000of1_2025-02-22_b20260101083000.jpg";
  await put(old, name, "legacy");
  const { data } = await PT.prepareLibrary(root, {}, PT.DEFAULT_SETTINGS);
  data.revision = "original";
  await put(root, PT.LIBRARY_FILE, JSON.stringify(data));
  assert.equal((await PT.prepareLibrary(root)).files, 1);
  await old.removeEntry(name);
  const preview = await PT.prepareLibrary(root);
  assert.equal(preview.missing, 1);
  assert.deepEqual(preview.data.artists["123"].illusts.ids, ["79"]);
  assert.equal(preview.data.revision, "original");
});

test("invalid content and mismatched relative paths are rejected", async () => {
  const root = folder("test");
  await assert.rejects(PT.writePage(root, "Pixiv/a/b.jpg", "data:text/html,error", () => false), /无效/);
  await assert.rejects(PT.libraryFile(root, "../UID_123/illust_79_uid_123_p000of1_2025-02-22_b20260101083000.jpg", "123", "illusts", "79", "0"), /不一致/);
});

test("restoring a partial set after a move verifies earlier pages before marking the work complete", async (t) => {
  const root = folder("resumed");
  const dir = await root.getDirectoryHandle("画师_UID_456", { create: true });
  const first = "2024-02-22_illust_97_画师_uid_456_p000of2_b20260101083000.jpg";
  await put(dir, first, "original");
  const { data } = await PT.prepareLibrary(root, {}, PT.DEFAULT_SETTINGS);
  const interrupted = PT.normalizeRecord({ userId: "456", userName: "画师", illusts: { pending: ["97"] } });
  PT.carrySubscriptions(data, { 456: interrupted });
  const artist = data.artists["456"];
  assert.deepEqual(artist.illusts.pending, ["97"]);
  t.mock.method(PT, "fetchDownload", async () => ({
    sources: [0, 1].map((page) => ({ ext: "jpg", url: "data:image/jpeg,page-" + page })),
    date: "2024-02-22", published: "2024-02-22",
  }));
  t.mock.method(PT, "saveArtist", async () => {});
  const resume = () => PT.downloadWork(artist, "illusts", "97", "20261212121515", () => false, async () => {}, root);
  await put(dir, first, "replaced");
  await assert.rejects(resume(), /替换/);
  assert.deepEqual(artist.illusts.ids, []);
  await dir.removeEntry(first);
  await resume();
  assert.deepEqual(artist.illusts.ids, ["97"]);
  assert.equal(await (await (await dir.getFileHandle(first)).getFile()).text(), "page-0");
  assert.equal(await (await (await dir.getFileHandle(first.replace("p000", "p001"))).getFile()).text(), "page-1");
});

test("both index versions accept empty libraries and reject incomplete or newer indexes without rewriting", async () => {
  const root = folder("pixiv");
  const data = { id: "library", revision: "revision", artists: {}, settings: { firstSyncLimit: 15 } };
  for (const version of [1, 2]) {
    const index = { ...data, format: "pixiv-tracker/library-" + version };
    await put(root, PT.LIBRARY_FILE, JSON.stringify(index));
    assert.deepEqual(await PT.readIndex(root), index);
  }
  for (const [text, message] of [
    ["", /JSON/], ["{", /JSON/], ["{}", /字段/],
    [JSON.stringify({ ...data, format: "pixiv-tracker/library-3" }), /请更新/],
  ]) {
    await put(root, PT.LIBRARY_FILE, text);
    await assert.rejects(PT.attachLibrary(root, data), message);
    assert.equal(await (await (await root.getFileHandle(PT.LIBRARY_FILE)).getFile()).text(), text);
  }
});

test("a new page refuses to send subscriptions to a stale background worker", async (t) => {
  const actions = [];
  global.chrome = { runtime: { sendMessage: async ({ action }) => {
    actions.push(action);
    return { ok: false, error: "请重新加载 Pixiv 页面。" };
  } } };
  t.after(() => { delete global.chrome; });
  await assert.rejects(PT.request("subscribe", { uid: "123" }), /重新加载 Pixiv 跟踪/);
  assert.deepEqual(actions, ["protocol"]);
});
