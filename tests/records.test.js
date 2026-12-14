const test = require("node:test");
const assert = require("node:assert/strict");
for (const name of ["constants", "ids", "records", "fs", "matching", "pixiv", "downloads"]) require("../lib/" + name + ".js");
const rec = (overrides = {}) => PT.normalizeRecord({ userId: "123", ...overrides });
const works = (ids) => ({ illusts: ids, novels: [] });
const plan = (record, ids, limit = 15) => PT.planArtist(record, works(ids), limit).plan.map((w) => w.id);

test("a 32-character hash between the artwork ID and page never becomes the ID", () => {
  const source = "https://i.pximg.net/img-master/img/2026/01/01/00/00/00/123456789-0123456789abcdef0123456789abcdef_p0_master1200.jpg";
  for (const page of [0, 1, 12]) {
    const path = PT.pixivImagePath(source.replace("_p0_", "_p" + page + "_"));
    assert.deepEqual(PT.imageIdentity(path), { id: "123456789", page });
  }
});

test("reader image identities accept versioned paths and ignore IDs in query parameters", () => {
  const parse = (url) => PT.imageIdentity(PT.pixivImagePath(url));
  const id = "123456789";
  for (const file of [id + "_p12_master1200.jpg", id + "-ab01_p12.png", id + "_p12-v2.jpg.webp"]) {
    assert.deepEqual(parse("https://i.pximg.net/c/600x1200/img-master/img/" + file + "?version=2"), { id, page: 12 });
  }
  assert.deepEqual(parse("//i-f.pximg.net/img-original/img/" + id + "_ugoira0.jpg"), { id, page: 0 });
  assert.equal(parse("https://i.pximg.net/avatar.jpg?file=/" + id + "_p12.jpg"), null);
  assert.equal(parse("https://i.pximg.net.example.org/" + id + "_p12.jpg"), null);
  assert.equal(parse("https://i.pximg.net/" + id + "_p12x.jpg"), null);
});

test("multiple date intervals, exact IDs and exclusions form a bounded subscription", () => {
  const r = rec({ illusts: {
    scope: { mode: "selected", ids: ["1", "77"], exclude: ["3"], ranges: [
      { start: "2024-03-01", end: "2024-03-03" }, { start: "2025-01-02", end: "2025-01-02" },
    ] },
    published: { 2: "2024-02-29T15:00:00Z", 3: "2024-03-03", 4: "2024-03-03T15:00:00Z", 5: "2025-01-02T14:59:59Z" },
  } });
  const p = PT.planArtist(r, works(["1", "2", "3", "4", "5", "6"]), 1);
  assert.deepEqual(p.plan.map((w) => w.id), ["5", "2", "1"]);
  assert.equal(p.warnings.length, 2);
  assert.deepEqual(r.illusts.pending, ["1", "2", "5", "77"]);
  assert.equal(r.illusts.latestId, "");
  assert.throws(() => PT.normalizeScope({ mode: "selected", ranges: [{ start: "2025-02-29", end: "2025-03-01" }] }));
  assert.throws(() => PT.normalizeScope({ mode: "selected", ranges: [{ start: "2025-02-28", end: "2025-02-01" }] }));
  const next = PT.setScope(r, "illusts", { mode: "selected", ids: ["1"] });
  assert.deepEqual(next.illusts.pending, ["1"]);
});

test("empty custom selection never falls back to new and novel IDs do not collide", () => {
  const r = rec({ downloadNovels: true, illusts: { ids: ["7"], scope: { mode: "selected" } } });
  const { plan } = PT.planArtist(r, { illusts: ["7", "8"], novels: ["7"] }, 15);
  assert.deepEqual(plan, [{ uid: "123", kind: "novels", id: "7" }]);
});

test("blocked first run keeps the same selection even when new work arrives", () => {
  const r = rec({ illusts: { latestId: "999" } });
  assert.deepEqual(plan(r, ["2", "3", "4"], 2), ["4", "3"]);
  assert.equal(r.illusts.latestId, "");
  const reloaded = PT.normalizeRecord(JSON.parse(JSON.stringify(r)));
  assert.deepEqual(plan(reloaded, ["2", "3", "4", "5"], 2), ["5", "4", "3"]);
  assert.deepEqual(plan(rec(), ["2", "3", "4"], 0), ["4", "3", "2"]);
  reloaded.illusts.details["5"] = { count: 1, files: { 0: { complete: true } } };
  PT.recordSaved(reloaded.illusts, "5");
  assert.deepEqual(plan(reloaded, ["2", "3", "4", "5"]), ["4", "3"]);
  const excluded = PT.chooseWork(reloaded, "illusts", "5", "exclude");
  assert.deepEqual(plan(excluded, ["2", "3", "4", "5", "6"]), ["6", "4", "3"]);
});

test("restoring a missing historical ID is explicit even below a later saved ID", () => {
  const r = rec({ illusts: { ids: ["8", "9", "10"], latestId: "999" } });
  const next = PT.restoreScanned(r, works(["9"]), { mode: "rebuild", retry: { illusts: ["8"], novels: [] } });
  assert.deepEqual(next.illusts.ids, ["9"]);
  assert.equal(next.illusts.latestId, "9");
  assert.deepEqual(next.illusts.scope.exclude, ["10"]);
  assert.deepEqual(plan(next, ["7", "8", "9", "10", "11"]), ["11", "8"]);
  assert.deepEqual(plan(r, ["7", "8", "9", "10", "11"]), ["11"]);
  const locked = PT.restoreScanned(r, works(["9"]), { mode: "lock", retry: {} });
  assert.deepEqual(plan(locked, ["9", "11"]), []);
});

test("scope migration preserves saved history including start item", () => {
  const r = rec({ version: 1, illusts: { ids: ["3"], trackFromId: "3", latestId: "10" } });
  assert.deepEqual(plan(r, ["2", "3", "4"]), ["4"]);
  assert.deepEqual(r.illusts.ids, ["3"]);
  assert.throws(() => PT.normalizeRecord({ version: 3 }));
});

test("work links are typed, names and misleading URLs are rejected", () => {
  assert.equal(PT.parseUserInput("相同的画师名"), null);
  assert.equal(PT.parseUserInput("https://notpixiv.net/artworks/345"), null);
  assert.deepEqual(PT.parseUserInput("https://www.pixiv.net/zh/users/123/artworks"), { userId: "123" });
  assert.deepEqual(PT.parseUserInput("https://www.pixiv.net/novel/show.php?id=345"), { kind: "novels", id: "345" });
  assert.deepEqual(PT.parseWorkList("12，345  https://www.pixiv.net/artworks/345", "illusts"), ["12", "345"]);
  assert.throws(() => PT.parseWorkList("https://www.pixiv.net/users/345", "illusts"));
});

test("legacy recovery checks the proposed UID against all marked works", async () => {
  const scan = { illusts: ["345", "567"], novels: [], uncertain: [] };
  const owner = async () => ({ userId: "123" });
  const mismatch = await PT.identifyAuthor(scan, owner, async () => works(["567"]));
  assert.equal(mismatch.automatic, false);
  assert.equal(mismatch.conflicts.length, 1);
  assert.equal((await PT.identifyAuthor(scan, owner, async () => works(["345", "567"]))).automatic, true);
  const numbers = PT.parseWorkFile("某人 20241201 1234567-7654321.png");
  assert.deepEqual(numbers.candidates, ["1234567", "7654321"]);
  const both = PT.confirmScan({ ...works([]), uncertain: [numbers] }, works(numbers.candidates));
  assert.deepEqual(both.illusts, []);
  assert.equal(PT.parseWorkFile("12345678_p0-title.png").id, "12345678");
  assert.equal(PT.parseWorkFile("PID_12345678.txt").kind, "novels");
  assert.equal(PT.parseWorkFile("12345678_p0.png.crdownload"), null);
});

test("canonical filenames round-trip including UID, batch and complete multi-page groups", async () => {
  const base = { uid: "123", userName: "山田", id: "234", kind: "illusts", page: 0, count: 2, batch: "20261212120405", date: "2026-02-10", ext: "jpg" };
  const name = (args) => PT.downloadPath({ ...base, ...args }).split("/").pop();
  assert.deepEqual(PT.parseDownloadName(name()), base);
  const names = [name(), "234.png.crdownload"];
  const dir = { async *entries() {
    for (const n of names) yield [n, { kind: "file", getFile: async () => ({ size: 100 }) }];
  } };
  assert.deepEqual((await PT.scanFolder(dir)).illusts, []);
  names.push(name({ page: 1 }));
  assert.deepEqual((await PT.scanFolder(dir)).illusts, ["234"]);
  names.push(name({ uid: "567" }));
  await assert.rejects(PT.scanFolder(dir), /多个 UID/);
});

test("export never transfers any right to delete local files", () => {
  const r = rec({ illusts: { ids: ["7"], details: { 7: { files: { 0: { downloadId: 42, absolute: "/x" } } } } } });
  const b = PT.portableRecord(r);
  assert.deepEqual(b.illusts.details["7"].files, {});
  assert.equal(JSON.stringify(b).includes("downloadId"), false);
  assert.equal(r.illusts.details["7"].files[0].downloadId, 42);
});

test("source validation stops an owner mismatch, fetches all pages and supports novels", async () => {
  PT.pixivAjax = async () => ({ id: "5", userId: "999" });
  await assert.rejects(PT.fetchDownload("123", "illusts", "5"), /作者/);
  PT.pixivAjax = async (url) => url.endsWith("pages")
    ? [0, 1].map((page) => ({ urls: { original: "https://i.pximg.net/5_p" + page + ".png" } }))
    : { id: "5", userId: "123", createDate: "2026-03-03", pageCount: 2, content: "测试" };
  assert.equal((await PT.fetchDownload("123", "illusts", "5")).sources.length, 2);
  assert.match((await PT.fetchDownload("123", "novels", "5")).sources[0].url, /^data:text\/plain/);
});

test("profile date lookup accepts only requested works from the right artist", async () => {
  PT.pixivAjax = async (url) => {
    assert.match(url, /user\/123\/profile\/illusts\?ids\[\]=7&ids\[\]=8/);
    return { works: [
      { userId: 123, id: "7", createDate: "2024-03-01" },
      { userId: 222, id: "8", createDate: "2024-03-01" },
      { userId: 123, id: "9", createDate: "2024-03-01" },
    ] };
  };
  assert.deepEqual(await PT.fetchPublishTimes("123", "illusts", ["7", "8"], () => false), { 7: "2024-03-01" });
});

test("names are sanitized, dates sort first, old UID-only names and collision suffixes still parse", () => {
  const spec = { uid: "123", userName: "  山/田: A*? ", id: "77", kind: "novels", page: 0,
    count: 1, batch: "20261212120405", date: "2020-03-30", ext: "txt" };
  const path = PT.downloadPath(spec);
  assert.equal(path, "Pixiv/山_田_ A__UID_123/2020-03-30_novel_77_山_田_ A__uid_123_p000of1_b20261212120405.txt");
  assert.equal(PT.parseDownloadName(path.replace(".txt", " (1).txt")).uid, "123");
  assert.equal(PT.parseDownloadName(PT.downloadPath({ ...spec, userName: "画师_uid_999" })).uid, "123");
  const old = "Pixiv/UID_123/novel_77_uid_123_p000of1_2020-03-30_b20261212120405.txt";
  assert.equal(PT.downloadPath({ ...spec, legacy: true }), old);
  assert.equal(PT.parseDownloadName(old).id, "77");
  assert.equal(PT.parseDownloadName(old.replace("2020-03-30", "2020-02-30")), null);
  assert.ok(PT.downloadPath({ ...spec, userName: "🌸".repeat(200) }).split("/").every((part) => Buffer.byteLength(part) <= 255));
});

test("an explicit bounded selection also reviews saved files predating the new-work window", () => {
  const r = rec({ illusts: { ids: ["12", "14"], startId: "15" } });
  const selected = PT.setScope(r, "illusts", { mode: "selected", ids: ["14"] });
  assert.deepEqual(PT.leavingScope(r, selected).map((work) => work.id), ["12"]);
  assert.deepEqual(PT.leavingScope(r, r), []);
});

test("human page numbers round-trip and invalid ranges cannot enlarge the selection", () => {
  assert.deepEqual(PT.parsePageRanges("1，3 - 5、4  27", 300), [0,2,3,4,26]);
  assert.equal(PT.formatPageRanges([26,2,0,3,4]), "1, 3-5, 27");
  for (const text of ["-1","0","2-1","1-301","1.5","1x"]) assert.throws(() => PT.parsePageRanges(text,300));
  const r = rec({illusts:{ids:["79"],pages:{79:{count:300,selected:[2,5]}},details:{79:{count:300,
    files:{2:{complete:true},5:{complete:true}}}}}});
  const exported = PT.portableRecord(r);
  assert.deepEqual(PT.imageStats(exported.illusts),{saved:2,selected:2,pending:0,cleanup:0,unknown:0});
  assert.deepEqual(exported.illusts.details[79].files,{});
});
