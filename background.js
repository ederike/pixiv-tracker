importScripts("lib/constants.js", "lib/ids.js", "lib/records.js", "lib/storage.js", "lib/library.js", "lib/pixiv.js", "lib/downloads.js");

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
let running = false;
let stopping = false;

function pageInfo(rec, meta) {
  const { id, count, uid } = meta;
  const detail = rec?.illusts.details[id];
  return { ...PT.pageState(rec?.illusts, id, count), uid, id, revision: rec?.revision || "",
    title: meta.title || detail?.title || "", userName: meta.userName || rec?.userName || "",
    thumbs: meta.thumbs || [], managed: Object.keys(detail?.files || {}).map(Number) };
}

async function pageAction({ action, id, uid, count, selected, revision, confirmed, previews = true }) {
  const edit = action === "pages";
  if (!PT.isId(id) || (uid && !PT.isId(uid)) || (edit && !uid)) throw new Error("作品或作者编号无效。");
  let rec = uid && await PT.readArtist(uid);
  const localCount = PT.pageState(rec?.illusts, id).count;
  let meta;
  if (!edit || !localCount) {
    try {
      meta = await PT.pageMetadata(id, !edit && previews);
    } catch (error) {
      if (!localCount) throw error;
    }
  }
  meta ||= { uid, id, count: localCount };
  if (uid && meta.uid !== uid) throw new Error("作品不属于该作者，请核对作品链接。");
  rec ||= await PT.readArtist(meta.uid);
  const known = PT.pageState(rec?.illusts, id).count;
  if (known && known !== meta.count) throw new Error("作品页数已变化，请先核对原作。");
  if (!edit) return { ...pageInfo(rec, meta), paths: meta.paths, animated: meta.animated };
  if (count !== meta.count || revision !== (rec?.revision || "")) throw new Error("选图记录已变化，请重新打开选图。");
  const pages = PT.pageNumbers(selected, count);
  const keep = new Set(pages);
  const removing = pageInfo(rec, meta).managed.filter((p) => !keep.has(p));
  if (removing.length > 1 && !confirmed) throw new Error("请先确认批量删除文件。");
  if (!rec) {
    rec = PT.normalizeRecord({ userId: meta.uid, userName: meta.userName,
      enabled: !!pages.length, illusts: { scope: { mode: "selected" } } });
  }
  if (meta.published) rec.illusts.published[id] = meta.published;
  const { record, removed, unmanaged, deferred } = await PT.selectPages(rec, id, count, pages);
  return { ...pageInfo(record, meta), removed, unmanaged, deferred };
}

async function subscribe({ uid, kind, id, choice = "want" }) {
  if (kind) {
    if (!PT.KINDS.includes(kind) || !PT.isId(id)) throw new Error("无效的作品。");
    const owner = await PT.fetchWorkOwner(kind, id);
    if (uid && owner.userId !== uid) throw new Error("作品不属于此作者，请在作品详情页操作。");
    uid = owner.userId;
  }
  if (!PT.isId(uid)) throw new Error("请输入作者 UID 或作品链接。");
  let rec = await PT.readArtist(uid);
  if (!rec) {
    rec = PT.normalizeRecord(await PT.fetchUser(uid));
    if (kind) {
      rec.enabled = !["cancel", "exclude", "delete"].includes(choice);
      rec.downloadIllusts = kind === "illusts";
      rec.downloadNovels = kind === "novels";
      rec[kind].scope.mode = "selected";
    }
  }
  if (kind && ["cancel", "exclude", "delete"].includes(choice)) {
    return PT.cancelWorks(rec, [{ kind, id }], { defer: true });
  }
  if (kind) {
    const next = PT.chooseWork(rec, kind, id, choice);
    const leaving = choice === "from" ? PT.leavingScope(rec, next) : [];
    if (leaving.length) return { review: leaving.length, uid, revision: rec.revision };
    rec = next;
  }
  if (!kind) {
    if (PT.onlyExclusions(rec)) {
      rec.downloadIllusts = true;
      rec.illusts.scope.mode = "new";
    }
    rec.enabled = true;
  }
  const library = await PT.saveTracking(rec);
  return { uid, name: rec.userName, deferred: library?.deferred };
}

async function planArtist(rec, limit) {
  const works = await PT.fetchUserWorks(rec.userId);
  const needDates = (kind) => {
    const bucket = rec[kind];
    if (!rec[PT.FLAGS[kind]] || !bucket.scope.ranges.length) return [];
    return works[kind].filter((id) => !bucket.published[id]);
  };
  const warnings = [];
  for (const kind of PT.KINDS) {
    const ids = needDates(kind);
    if (!ids.length) continue;
    try {
      const dates = await PT.fetchPublishTimes(rec.userId, kind, ids, () => stopping);
      Object.assign(rec[kind].published, dates);
    } catch (error) {
      warnings.push(`${PT.LABELS[kind]}日期查询失败，仍会处理指定的作品。${error.message}`);
    }
  }
  const result = PT.planArtist(rec, works, limit);
  result.warnings.push(...warnings);
  await PT.saveArtist(rec);
  return result;
}

async function updateAll() {
  const library = await PT.syncLibrary();
  const records = await PT.readLibrary();
  const artists = Object.values(records).filter((a) => a.enabled && (a.downloadIllusts || a.downloadNovels));
  if (!artists.length) throw new Error("还没有启用的订阅，请先添加作者或作品。");
  const { settings } = await chrome.storage.local.get("settings");
  const limit = settings?.firstSyncLimit ?? 15;
  const batch = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  const progress = {
    batch, stage: "checking", artistCount: artists.length, checked: 0,
    total: 0, saved: 0, failed: 0, imageTotal: 0, imageSaved: 0, errors: [], current: "", started: Date.now(),
  };
  const save = () => chrome.storage.local.set({ progress });
  const warn = (message) => {
    progress.errors.unshift(message);
    progress.errors.length = Math.min(50, progress.errors.length);
  };
  const plan = [];
  running = true;
  stopping = false;
  try {
    for (const rec of artists) {
      if (stopping) break;
      progress.current = rec.userName;
      await save();
      try {
        const result = await planArtist(rec, limit);
        for (const work of result.plan) plan.push(work);
        result.warnings.forEach((message) => warn(`${rec.userName} · ${message}`));
      } catch (error) {
        warn(`${rec.userName} · ${error.message}`);
      }
      progress.total = plan.length;
      progress.checked++;
    }
    progress.stage = "downloading";
    for (const { uid, kind, id } of plan) {
      if (stopping) break;
      const rec = records[uid];
      const label = `${rec.userName} · ${PT.LABELS[kind]} #${id}`;
      progress.current = label;
      await save();
      try {
        await PT.downloadWork(rec, kind, id, batch, () => stopping, async (page, count, image) => {
          if (kind === "illusts") {
            progress.imageTotal += image?.planned || (image?.extra ? 1 : 0);
            if (image?.saved) progress.imageSaved++;
          }
          if (page) progress.current = `${label} · 第 ${page} 张 / 共 ${count} 张`;
          await save();
        }, library?.root);
        progress.saved++;
      } catch (error) {
        if (stopping) break;
        progress.failed++;
        warn(`${label} · ${error.message}`);
        records[uid] = await PT.readArtist(uid);
      }
    }
    progress.stage = stopping ? "paused" : progress.errors.length ? "warning" : "complete";
  } catch (error) {
    warn(error.message);
    progress.stage = "paused";
  } finally {
    running = false;
    progress.current = "";
    progress.finished = Date.now();
    await save();
  }
}

async function handle(message, sender) {
  const { action, uid, kind, id } = message;
  if (action === "connectFolder" && sender.tab) {
    // A normal extension tab can show Chrome's full restore permission prompt.
    await chrome.tabs.create({ url: chrome.runtime.getURL("sidepanel.html#access") });
    return;
  }
  if (action === "resumeLibrary") {
    return PT.exclusive(async () => {
      const { libraryLocation } = await chrome.storage.local.get("libraryLocation");
      if (!libraryLocation?.pending) return;
      try {
        await PT.syncLibrary();
      } catch (error) {
        // The pending indicator is enough when permission still needs a click.
        if (!PT.accessError(error)) throw error;
      }
    });
  }
  if (action === "protocol") return PT.PROTOCOL;
  if (action === "pageInfo") return pageAction(message);
  if (action === "pages") return PT.exclusive(() => pageAction(message));
  if (action === "subscribe") return PT.exclusive(() => subscribe(message));
  if (action === "owner") return PT.fetchWorkOwner(kind, id);
  if (action === "unfollow" || action === "scope") {
    if (!PT.isId(uid)) throw new Error("作者 UID 无效。");
    return PT.exclusive(async () => {
      const rec = await PT.readArtist(uid);
      if (!rec || rec.revision !== message.revision) throw new Error("作者记录已变化，请重新核对。");
      if (action === "unfollow") {
        rec.enabled = false;
        const result = await PT.cancelWorks(rec, PT.trackedFiles(rec));
        await PT.commitChanges({}, [uid]);
        return result;
      }
      let next = rec;
      for (const key of PT.KINDS) {
        if (message.scopes[key]) next = PT.setScope(next, key, message.scopes[key]);
      }
      const leaving = PT.leavingScope(rec, next);
      if (leaving.length && !message.confirmed) return { review: leaving.length };
      return PT.cancelWorks(next, leaving);
    });
  }
  if (action === "work") {
    if (!PT.KINDS.includes(kind) || !PT.isId(id) || !PT.isId(uid)) throw new Error("无效作品。");
    return PT.exclusive(async () => {
      const record = await PT.readArtist(uid);
      if (!record) throw new Error("请先订阅作者。");
      const bucket = record[kind];
      if (![bucket.ids, bucket.pending, bucket.scope.ids, bucket.scope.exclude].some((list) => list.includes(id))) {
        const owner = await PT.fetchWorkOwner(kind, id);
        if (owner.userId !== uid) throw new Error("作者与作品不匹配。");
      }
      if (["cancel", "exclude", "delete"].includes(message.choice)) return PT.cancelWorks(record, [{ kind, id }], { defer: true });
      const next = PT.chooseWork(record, kind, id, message.choice);
      const leaving = message.choice === "from" ? PT.leavingScope(record, next) : [];
      if (leaving.length) {
        if (!message.confirmed || message.revision !== record.revision) {
          return { review: leaving.length, uid, revision: record.revision };
        }
        return PT.cancelWorks(next, leaving, { defer: true });
      }
      const library = await PT.saveTracking(next);
      return { deferred: library?.deferred };
    });
  }
  if (sender.tab && !sender.url?.startsWith(chrome.runtime.getURL(""))) throw new Error("请在侧栏管理。");
  switch (action) {
    case "update":
      return PT.exclusive(updateAll);
    case "stop":
    case "status": {
      if (action === "stop") stopping = true;
      const { progress } = await chrome.storage.local.get("progress");
      if (!running && ["checking", "downloading"].includes(progress?.stage)) {
        await chrome.storage.local.set({ progress: { ...progress, stage: "paused", current: "" } });
      }
      return;
    }
    case "catalog":
      if (!PT.isId(uid)) throw new Error("作者 UID 无效。");
      return PT.fetchUserWorks(uid);
    case "user":
      return PT.fetchUser(uid);
    default:
      throw new Error("请重新加载 Pixiv 页面。");
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message.action) return false;
  handle(message, sender)
    .then((result) => respond({ ok: true, result }))
    .catch((error) => respond({ ok: false, error: error.message || String(error) }));
  return true;
});
