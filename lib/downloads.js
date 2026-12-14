var PT = globalThis.PT || (globalThis.PT = {});

PT.fetchDownload = async function fetchDownload(uid, kind, id) {
  const novel = kind === "novels";
  const path = `/ajax/${novel ? "novel" : "illust"}/${id}`;
  const work = await PT.pixivAjax(path);
  if (String(work?.userId) !== uid || String(work.id || work.illustId || work.novelId) !== id) {
    throw new Error("作品与作者 UID 不符，已跳过。");
  }
  const date = PT.publishDay(work.createDate);
  if (!date) throw new Error("未取得作品发布日期。");
  const title = work.title || work.illustTitle || work.novelTitle || "";
  const tags = (work.tags?.tags || []).map((tag) => tag.tag).filter(Boolean);
  const sources = [];
  if (novel) {
    if (!work.content) throw new Error("小说正文不可用。");
    const text = `${title}\n${work.userName} · UID ${uid}\n${PT.workUrl(kind, id)}\n\n${work.content}`;
    sources.push({ url: "data:text/plain;charset=utf-8," + encodeURIComponent(text), ext: "txt" });
  } else {
    let urls;
    if (Number(work.illustType) === 2) {
      const zip = await PT.pixivAjax(path + "/ugoira_meta");
      urls = [zip.originalSrc];
    } else if (Number(work.pageCount) === 1 && work.urls?.original) {
      urls = [work.urls.original];
    } else {
      const pages = await PT.pixivAjax(path + "/pages");
      if (!pages.length || pages.length !== Number(work.pageCount)) throw new Error("原图页数不完整。");
      urls = pages.map((page) => page.urls.original);
    }
    for (const url of urls) {
      const parsed = new URL(url);
      const ext = parsed.pathname.split(".").pop().toLowerCase();
      if (parsed.origin !== "https://i.pximg.net" || !/^(jpg|jpeg|png|gif|webp|avif|zip)$/.test(ext)) {
        throw new Error("无法验证原图地址或格式。");
      }
      sources.push({ url, ext });
    }
  }
  return { title, tags, date, published: work.createDate, userName: work.userName, sources };
};

function matchesReceipt(item, receipt) {
  const path = item?.filename?.replaceAll("\\", "/").normalize("NFC") || "";
  return item?.byExtensionId === chrome.runtime.id && item.id === receipt.downloadId &&
    (!receipt.startTime || item.startTime === receipt.startTime) &&
    (!receipt.absolute || path === receipt.absolute.normalize("NFC")) &&
    (path.endsWith("/" + receipt.path) || path.replace(/ \(\d+\)(?=\.[^.]+$)/, "").endsWith("/" + receipt.path));
}

PT.verifyReceipt = function verifyReceipt(item, receipt) {
  if (!matchesReceipt(item, receipt) || item.state !== "complete" || item.exists === false ||
      !(item.fileSize > 0 || (item.fileSize < 0 && item.bytesReceived > 0)) ||
      /text\/html|application\/json/i.test(item.mime || "")) return false;
  return true;
};

async function awaitFile(receipt, stop) {
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    const [item] = await chrome.downloads.search({ id: receipt.downloadId });
    if (item?.state === "complete") {
      if (!PT.verifyReceipt(item, receipt)) throw new Error("文件为空或保存路径有变，请核对下载设置。");
      receipt.complete = true;
      receipt.absolute = item.filename.replaceAll("\\", "/");
      receipt.startTime = item.startTime;
      receipt.bytes = item.fileSize;
      return;
    }
    if (!item || item.state === "interrupted") throw new Error(item?.error || "未找到下载记录。");
    if (stop() && item.byExtensionId === chrome.runtime.id) {
      await chrome.downloads.cancel(receipt.downloadId);
      throw new Error("已暂停，本页将在下次更新时重试。");
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("等待文件超时，保留下载任务供下次核对。");
}

async function verifiedLibraryPage(root, uid, kind, id, page, receipt) {
  if (!receipt.local || !receipt.hash) throw new Error("缺少可核对的文件记录。");
  const result = await PT.libraryFile(root, receipt.path, uid, kind, id, page);
  if (result.file.size !== receipt.bytes || await PT.fileDigest(result.file) !== receipt.hash) {
    throw new Error("本地文件已被替换，请先核对作品库。");
  }
  return result;
}

PT.downloadWork = async function downloadWork(rec, kind, id, batch, stop, report, root) {
  const bucket = rec[kind];
  if (!bucket.pending.includes(id) || bucket.scope.exclude.includes(id)) throw new Error("该作品已移出下载队列。");
  const { title, tags, date, published, sources, userName: author } = await PT.fetchDownload(rec.userId, kind, id);
  if (author && (!rec.userName || rec.userName === "UID_" + rec.userId)) rec.userName = author;
  bucket.published[id] = published;
  const count = sources.length;
  let detail = bucket.details[id];
  if (!PT.validPageCount(count) || (bucket.pages[id] && bucket.pages[id].count !== count) ||
      (detail && (detail.count !== count || (detail.date && detail.date !== date)))) {
    throw new Error("原作页数或日期变更，请在作品管理中核对。");
  }
  if (!detail?.batch) {
    detail = bucket.details[id] = { title, tags, count, date, batch, files: {}, historical: detail?.historical || [] };
    // Keep the intended batch/path stable even if the worker stops right
    // after writing the first page, before its receipt can be persisted.
    if (root) await PT.saveArtist(rec);
  }
  // Keep a partially downloaded set together across upgrades and artist renames.
  const prior = Object.values(detail.files).map((receipt) => PT.parseDownloadName(receipt.path)).find(Boolean);
  const userName = prior?.userName || rec.userName;
  const legacy = !!prior && !prior.userName;
  const selection = PT.pageState(bucket, id, count);
  const previous = new Set(detail.historical || []);
  await report(null, count, { planned: selection.pending.length, selected: selection.selected.length });
  for (const page of selection.selected) {
    if (stop()) throw new Error("更新已暂停。");
    if (previous.has(page)) continue;
    const { url, ext } = sources[page];
    let receipt = detail.files[page];
    if (receipt?.complete) {
      if (!root) continue;
      try {
        await verifiedLibraryPage(root, rec.userId, kind, id, page, receipt);
        continue;
      } catch (error) {
        if (error.name !== "NotFoundError") throw error;
        receipt = null;
      }
    }
    await report(page + 1, count, { saved: false, extra: !!detail.files[page]?.complete });
    if (receipt) {
      const [item] = await chrome.downloads.search({ id: receipt.downloadId });
      if (!item || item.state === "interrupted" || (item.state === "complete" && !PT.verifyReceipt(item, receipt))) receipt = null;
    }
    if (!receipt) {
      const path = PT.downloadPath({ kind, uid: rec.userId, userName, id, page, count, date, batch: detail.batch, ext, legacy });
      if (root) {
        detail.files[page] = await PT.writePage(root, path, url, stop);
        await PT.saveArtist(rec);
        await report(page + 1, count, { saved: true });
        continue;
      }
      const downloadId = await chrome.downloads.download({ url, filename: path, saveAs: false, conflictAction: "uniquify" });
      receipt = detail.files[page] = { downloadId, path, complete: false };
      await PT.saveArtist(rec);
    }
    await awaitFile(receipt, stop);
    await PT.saveArtist(rec);
    await report(page + 1, count, { saved: true });
  }
  PT.recordSaved(bucket, id);
  await PT.saveArtist(rec);
};

async function removeTrackedPage(root, uid, kind, id, page, receipt) {
  const parsed = PT.parseDownloadName(receipt.path);
  if (parsed?.uid !== uid || parsed.kind !== kind || parsed.id !== id || parsed.page !== Number(page)) return false;
  if (root) {
    try {
      const { dir, name } = await verifiedLibraryPage(root, uid, kind, id, page, receipt);
      await dir.removeEntry(name);
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
    return true;
  }
  if (receipt.local || !Number.isInteger(receipt.downloadId)) return false;
  const [item] = await chrome.downloads.search({ id: receipt.downloadId });
  if (!receipt.complete && item?.state === "interrupted" && item.byExtensionId === chrome.runtime.id) return true;
  if (!matchesReceipt(item, receipt)) return false;
  if (!receipt.complete && item.state === "in_progress") {
    await chrome.downloads.cancel(receipt.downloadId);
    return true;
  }
  if (receipt.complete && (!receipt.absolute || !receipt.startTime)) return false;
  if (item.exists === false) return true;
  if (!PT.verifyReceipt(item, receipt)) return false;
  await chrome.downloads.removeFile(receipt.downloadId);
  return true;
}

// Persist the decision before deleting. Failed receipts remain visible for a
// retry and an interrupted cleanup can never queue the excluded work again.
PT.cancelWorks = async function cancelWorks(record, works, { defer = false } = {}) {
  const rec = PT.normalizeRecord(record);
  let unmanaged = 0;
  for (const kind of PT.KINDS) {
    const bucket = rec[kind];
    const ids = new Set(works.filter((w) => w.kind === kind).map((w) => w.id));
    const keep = (id) => !ids.has(id);
    for (const id of bucket.ids) {
      if (ids.has(id) && !Object.keys(bucket.details[id]?.files || {}).length) unmanaged++;
    }
    bucket.scope.exclude = PT.uniqueIds([...bucket.scope.exclude, ...ids]);
    for (const id of ids) delete bucket.pages[id];
    bucket.scope.ids = bucket.scope.ids.filter(keep);
    bucket.pending = bucket.pending.filter(keep);
    bucket.ids = bucket.ids.filter(keep);
    bucket.latestId = bucket.ids.at(-1) || "";
  }
  const library = defer ? await PT.saveTracking(rec, works) : await PT.saveArtist(rec);
  if (library?.deferred) return { deferred: true, removed: 0, unmanaged };
  if (library?.synced) return { removed: library.removed, unmanaged };
  return defer ? cleanupTracking(rec, library, works, unmanaged) : PT.cleanupFiles(rec, library, works, unmanaged);
};

async function cleanupTracking(rec, library, works, unmanaged) {
  return PT.cleanupFiles(rec, library, works, unmanaged, () => PT.saveTracking(rec, works));
}

PT.cleanupFiles = async function cleanupFiles(rec, library, works, unmanaged, persist = PT.saveArtist) {
  let failed = 0;
  let changed = 0;
  let removed = 0;
  for (const { kind, id, keepPages } of works) {
    const detail = rec[kind].details[id];
    if (!detail) continue;
    for (const [page, receipt] of Object.entries(detail.files)) {
      if (keepPages?.has(Number(page))) continue;
      try {
        if (!await removeTrackedPage(library?.root, rec.userId, kind, id, page, receipt)) {
          failed++;
          continue;
        }
        delete detail.files[page];
        removed++;
      } catch (error) {
        if (error.name === "NotAllowedError" || error.name === "SecurityError") {
          if ((await persist(rec))?.deferred) return { removed, unmanaged, deferred: true };
          throw error;
        }
        failed++;
      }
    }
    if (!keepPages && !Object.keys(detail.files).length) delete rec[kind].details[id];
    changed++;
    if (changed % 25 === 0 && (await persist(rec))?.deferred) return { removed, unmanaged, deferred: true };
  }
  if (changed % 25 !== 0 && (await persist(rec))?.deferred) return { removed, unmanaged, deferred: true };
  if (failed) throw Object.assign(new Error(`选择已保存，${failed} 个文件无法核实或删除。请在作品管理中重试清理。`), { cleanupFailed: failed });
  return { removed, unmanaged };
};

// A page selection is a positive allow-list, independent of broad artist
// and date rules. Save it before any removal, even for a single page.
PT.selectPages = async function selectPages(rec, id, count, selected) {
  const bucket = rec.illusts;
  const before = PT.pageState(bucket, id, count);
  const keepPages = new Set(selected);
  if (!selected.length) {
    const unmanaged = before.saved.filter((p) => !bucket.details[id]?.files?.[p]).length;
    const result = await PT.cancelWorks(rec, [{ kind: "illusts", id }], { defer: true });
    return { ...result, unmanaged, record: await PT.readArtist(rec.userId) };
  }
  if (PT.onlyExclusions(rec)) rec.enabled = true;
  rec.downloadIllusts = true;
  bucket.scope.ids = PT.uniqueIds([...bucket.scope.ids, id]);
  bucket.scope.exclude = bucket.scope.exclude.filter((value) => value !== id);
  bucket.counts[id] = count;
  if (selected.length < count) bucket.pages[id] = { count, selected };
  else delete bucket.pages[id];
  const detail = bucket.details[id];
  const history = before.saved.filter((p) => !detail?.files?.[p]);
  const unmanaged = history.filter((p) => !keepPages.has(p)).length;
  if (history.length || detail?.historical) {
    bucket.details[id] ||= { count, files: {} };
    bucket.details[id].historical = history.filter((p) => keepPages.has(p));
  }
  bucket.ids = bucket.ids.filter((value) => value !== id);
  bucket.pending = bucket.pending.filter((value) => value !== id);
  if (PT.pageState(bucket, id).pending.length) bucket.pending = PT.uniqueIds([...bucket.pending, id]);
  else bucket.ids = PT.uniqueIds([...bucket.ids, id]);
  bucket.latestId = bucket.ids.at(-1) || "";
  const works = [{ kind: "illusts", id, keepPages }];
  const library = await PT.saveTracking(rec, works);
  if (library?.deferred) return { deferred: true, removed: 0, unmanaged, record: rec };
  if (library?.synced) return { removed: library.removed, unmanaged, record: library.data.artists[rec.userId] };
  const result = before.cleanup.length || Object.keys(detail?.files || {}).some((p) => !keepPages.has(Number(p)))
    ? await cleanupTracking(rec, library, works, unmanaged)
    : { removed: 0, unmanaged };
  return { ...result, record: rec };
};
