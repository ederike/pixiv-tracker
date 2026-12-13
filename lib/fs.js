var PT = globalThis.PT || (globalThis.PT = {});

// Legacy recovery reads original metadata without rewriting it.
PT.readLegacy = async function readLegacy(dir, filename) {
  try {
    const handle = await dir.getFileHandle(filename);
    return JSON.parse(await (await handle.getFile()).text());
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw new Error(`无法读取 ${dir.name}/${filename}，请检查文件。`);
  }
};

PT.scanFolder = async function scanFolder(dir) {
  const scan = { illusts: [], novels: [], uncertain: [], incomplete: [], uid: "" };
  const groups = new Map();
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind !== "file" || name.startsWith(".") || name.startsWith("pixiv-tracker")) continue;
    const canonical = PT.parseDownloadName(name);
    const parsed = canonical || PT.parseWorkFile(name);
    if (!parsed || !(await handle.getFile()).size) continue;
    if (canonical) {
      if (scan.uid && scan.uid !== canonical.uid) throw new Error("统一文件名中有多个 UID，请按作者分开。");
      scan.uid = canonical.uid;
      const key = canonical.kind + canonical.id + ":" + canonical.batch + ":" + canonical.count;
      if (!groups.has(key)) groups.set(key, { ...canonical, pages: new Set() });
      groups.get(key).pages.add(canonical.page);
    } else if (parsed.id) {
      scan[parsed.kind].push(parsed.id);
    } else {
      scan.uncertain.push({ ...parsed, name });
    }
  }
  for (const group of groups.values()) {
    if (group.pages.size === group.count) scan[group.kind].push(group.id);
    else scan.incomplete.push(group);
  }
  for (const kind of PT.KINDS) scan[kind] = PT.uniqueIds(scan[kind]);
  return scan;
};

PT.confirmScan = function confirmScan(scan, catalog) {
  const verified = { illusts: [], novels: [], unknown: [] };
  for (const kind of PT.KINDS) {
    const known = new Set(catalog[kind]);
    for (const id of scan[kind]) {
      if (known.has(id)) verified[kind].push(id);
      else verified.unknown.push("#" + id);
    }
    for (const file of scan.uncertain.filter((f) => f.kind === kind)) {
      const matches = file.candidates.filter((id) => known.has(id));
      if (matches.length === 1) verified[kind].push(matches[0]);
      else verified.unknown.push(file.name);
    }
    verified[kind] = PT.uniqueIds(verified[kind]);
  }
  return verified;
};

PT.matchSelectedPages = function matchSelectedPages(scan, rec) {
  scan.incomplete = scan.incomplete.filter(({ kind, id, count, pages }) => {
    const rule = rec?.[kind].pages[id];
    if (rule?.count !== count || !rule.selected.every((p) => pages.has(p))) return true;
    scan[kind].push(id);
    return false;
  });
};

PT.restoreScanned = function restoreScanned(base, verified, { mode, retry }) {
  const rec = PT.normalizeRecord(base);
  for (const kind of PT.KINDS) {
    const bucket = rec[kind];
    const found = new Set(verified[kind]);
    const retrySet = new Set(retry[kind]);
    if (mode === "merge") {
      bucket.ids = PT.uniqueIds([...bucket.ids, ...found]);
    } else {
      const missing = bucket.ids.filter((id) => !found.has(id));
      bucket.scope.exclude = PT.uniqueIds([...bucket.scope.exclude, ...missing.filter((id) => !retrySet.has(id))]);
      bucket.ids = PT.uniqueIds(found);
      bucket.startId = "";
      bucket.details = { ...bucket.details };
      for (const id of missing) delete bucket.details[id];
      if (mode === "lock") {
        bucket.scope = { ...PT.EMPTY_SCOPE(), mode: "selected", ids: bucket.ids, exclude: bucket.scope.exclude };
        bucket.pending = [];
      } else {
        bucket.pending.push(...missing.filter((id) => retrySet.has(id)));
      }
    }
  }
  return PT.normalizeRecord(rec);
};

PT.portableRecord = function portableRecord(raw) {
  const rec = PT.normalizeRecord(raw);
  if (!rec.userId) throw new Error("备份中存在无效的作者 UID。");
  for (const kind of PT.KINDS) {
    // Local download handles are not portable and must never authorize deletion.
    const saved = new Set(rec[kind].ids);
    rec[kind].catalog = [];
    rec[kind].details = Object.fromEntries(Object.entries(rec[kind].details)
      .filter(([id]) => PT.isId(id) && (saved.has(id) || rec[kind].pending.includes(id)))
      .map(([id, detail]) => [id, { title: String(detail.title || ""), date: detail.date, count: detail.count,
        batch: detail.batch, tags: detail.tags || [], files: {}, historical: PT.pageState(rec[kind], id).saved }]));
  }
  rec.revision = "";
  return rec;
};

// Check a copied index only when explicitly connecting a directory. The
// update loop never scans the disk or infers a new scope from missing files.
async function checkCopy(root, data) {
  const expected = new Set();
  for (const raw of Object.values(data.artists)) {
    const rec = PT.normalizeRecord(raw);
    for (const kind of PT.KINDS) {
      for (const detail of Object.values(rec[kind].details)) {
        for (const receipt of Object.values(detail.files || {})) {
          if (receipt.local && receipt.path) expected.add(receipt.path.normalize("NFC"));
        }
      }
    }
  }
  const total = expected.size;
  const folders = new Set([...expected].map((path) => path.split("/")[0]));
  for await (const [folder, dir] of root.entries()) {
    if (dir.kind !== "directory" || !folders.has(folder.normalize("NFC"))) continue;
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === "file") expected.delete((folder + "/" + name).normalize("NFC"));
    }
  }
  return { files: total - expected.size, missing: expected.size };
}

// Without the portable index only unambiguous, canonical files can be managed.
PT.prepareLibrary = async function prepareLibrary(root, previous, settings) {
  const indexed = await PT.readIndex(root);
  if (indexed) return { data: indexed, indexed: true, ...await checkCopy(root, indexed) };
  const artists = {};
  let files = 0;
  let skipped = 0;
  for await (const [folder, dir] of root.entries()) {
    if (dir.kind !== "directory" || folder.startsWith(".")) continue;
    const uid = folder.match(/(?:^|_)UID_([1-9]\d{0,11})$/)?.[1];
    if (!uid) continue;
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind !== "file" || name.startsWith(".")) continue;
      const work = PT.parseDownloadName(name);
      if (!work || work.uid !== uid) { skipped++; continue; }
      const file = await handle.getFile();
      if (!file.size) { skipped++; continue; }
      const { kind, id, count, page, batch, date } = work;
      const rec = artists[uid] ||= PT.normalizeRecord({
        userId: uid, userName: work.userName || previous[uid]?.userName || folder.replace(/_UID_\d+$/, ""),
        downloadIllusts: false,
      });
      rec[PT.FLAGS[kind]] = true;
      const bucket = rec[kind];
      const detail = bucket.details[id] ||= { count, date, batch, files: {} };
      if (detail.batch !== batch || detail.count !== count || detail.files[page]) { skipped++; continue; }
      detail.files[page] = { path: folder + "/" + name, local: true, complete: true,
        bytes: file.size, hash: await PT.fileDigest(file) };
      bucket.published[id] = date;
      files++;
    }
  }
  for (const artist of Object.values(artists)) {
    for (const kind of PT.KINDS) {
      const bucket = artist[kind];
      // A set of files alone is not evidence of a subscription to future works.
      if (artist[PT.FLAGS[kind]]) {
        bucket.scope.mode = "selected";
        bucket.scope.ids = Object.keys(bucket.details);
      }
      for (const [id, detail] of Object.entries(bucket.details)) {
        const selected = Object.keys(detail.files).map(Number);
        if (selected.length < detail.count) bucket.pages[id] = { count: detail.count, selected };
        bucket.ids.push(id);
      }
    }
    artists[artist.userId] = PT.normalizeRecord(artist);
  }
  const data = { format: PT.LIBRARY_FORMAT, id: crypto.randomUUID(),
    settings: { firstSyncLimit: settings.firstSyncLimit }, artists };
  return { data, indexed: false, files, skipped };
};

PT.carrySubscriptions = function carrySubscriptions(data, previous, retryMissing = false) {
  for (const [uid, old] of Object.entries(previous)) {
    const disk = data.artists[uid];
    const rec = PT.normalizeRecord(old);
    for (const kind of PT.KINDS) {
      const bucket = rec[kind];
      const found = disk?.[kind];
      bucket.details = found?.details || {};
      const missing = bucket.ids.filter((id) => !bucket.details[id]);
      if (retryMissing) bucket.pending.push(...missing);
      else bucket.scope.exclude.push(...missing);
      bucket.pending.push(...(found?.pending || []));
      bucket.ids = found?.ids || [];
      for (const id of bucket.ids) {
        const rule = found.pages[id];
        // A previous interrupted transfer is the only evidence that other
        // pages were also requested. Otherwise keep the precise disk subset.
        if (!bucket.pages[id] && rule && !old[kind].pending.includes(id)) bucket.pages[id] = rule;
        const allowed = bucket.pages[id]?.selected;
        if (allowed ? allowed.some((p) => !bucket.details[id].files[p]) : rule) {
          bucket.pending.push(id);
        }
      }
      const pending = new Set(bucket.pending);
      bucket.ids = bucket.ids.filter((id) => !pending.has(id) ||
        PT.pageState({ ...bucket, pending: [] }, id).pending.length === 0);
      bucket.published = { ...bucket.published, ...found?.published };
    }
    rec.revision = crypto.randomUUID();
    data.artists[uid] = PT.normalizeRecord(rec);
  }
};
