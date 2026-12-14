var PT = globalThis.PT || (globalThis.PT = {});

PT.LIBRARY_FILE = "pixiv-tracker-library.json";
PT.LIBRARY_FORMAT = "pixiv-tracker/library-2";

// The browser-only handle lives in IndexedDB. The portable index contains
// neither machine-specific paths nor chrome.downloads identifiers.
PT.libraryHandle = async function libraryHandle(id, directory) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open("pixiv-tracker-libraries", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("directories");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("directories", directory ? "readwrite" : "readonly");
      const store = tx.objectStore("directories");
      const req = directory ? store.put(directory, id) : store.get(id);
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
};

PT.readIndex = async function readIndex(root) {
  let handle;
  try {
    handle = await root.getFileHandle(PT.LIBRARY_FILE);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
  const text = await (await handle.getFile()).text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("作品库索引为空或 JSON 不完整。请等待同步完成后重新载入，仍失败请检查备份。未覆盖原文件。");
  }
  if (/^pixiv-tracker\/library-\d+$/.test(data?.format) &&
      !["pixiv-tracker/library-1", PT.LIBRARY_FORMAT].includes(data.format)) {
    throw new Error("当前扩展不支持此作品库版本，请更新并重新加载扩展。未覆盖原文件。");
  }
  if (!["pixiv-tracker/library-1", PT.LIBRARY_FORMAT].includes(data?.format) ||
      typeof data.id !== "string" || !data.id || typeof data.revision !== "string" || !data.revision ||
      !data.artists || typeof data.artists !== "object" || Array.isArray(data.artists)) {
    throw new Error("作品库索引格式或必要字段有误，请检查目录和备份。未覆盖原文件。");
  }
  return data;
};

async function writeIndex(root, data) {
  // Older writers must reject this format instead of dropping per-page rules.
  data.format = PT.LIBRARY_FORMAT;
  data.revision = crypto.randomUUID();
  const handle = await root.getFileHandle(PT.LIBRARY_FILE, { create: true });
  const stream = await handle.createWritable();
  try {
    await stream.write(JSON.stringify(data));
    await stream.close();
  } catch (error) {
    await stream.abort().catch(() => {});
    throw error;
  }
  return { id: data.id, revision: data.revision, name: root.name };
}

function folderError(message) {
  return Object.assign(new Error(message), { name: "NotAllowedError" });
}

PT.accessError = (error) => error.name === "NotAllowedError" || error.name === "SecurityError";

PT.openLibrary = async function openLibrary({ prompt = false, refresh = false, sync = false } = {}) {
  const { libraryLocation: location } = await chrome.storage.local.get("libraryLocation");
  if (!location) return null;
  if (location.pending && !sync) throw folderError("选择已保存在本机，请点「连接文件夹」同步。");
  const root = await PT.libraryHandle(location.id);
  const options = { mode: "readwrite" };
  if (!root) throw folderError("找不到上次的文件夹，请点「选择原文件夹」。");
  const permission = root.queryPermission ? await root.queryPermission(options) : "granted";
  if (permission !== "granted" &&
      !(prompt && permission === "prompt" && await root.requestPermission(options) === "granted")) {
    throw folderError(permission === "denied" ? "Chrome 已拒绝访问，请检查文件编辑权限或选择原文件夹。" :
      "Chrome 暂时无法读写文件夹，请点「连接文件夹」并选择允许。");
  }
  const data = await PT.readIndex(root);
  if (data?.id !== location.id) throw new Error("作品库已移走或索引已更换。请重新选择目录。");
  if (data.revision !== location.revision) {
    if (location.pending) throw new Error("文件夹中的索引已变化。本机选择已保留，未覆盖索引或删除文件。请核对后选择原文件夹。");
    if (!refresh) throw new Error("作品库已在其他位置更新，请在设置中重新载入。");
    await installCache(root, data);
  }
  return { root, data, pending: location.pending };
};

// All subscription edits go through this write path under PT.exclusive.
// Commit the portable state first, then publish it to open tabs.
PT.commitChanges = async function commitChanges(patch, removed = []) {
  const active = await PT.openLibrary();
  if (active) {
    const { root, data } = active;
    for (const [key, value] of Object.entries(patch)) {
      if (key.startsWith("artist:")) data.artists[value.userId] = value;
      if (key === "settings") data.settings = { firstSyncLimit: value.firstSyncLimit };
    }
    for (const uid of removed) delete data.artists[uid];
    patch = { ...patch, libraryLocation: await writeIndex(root, data) };
  }
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
  if (removed.length) await chrome.storage.local.remove(removed.map((uid) => "artist:" + uid));
  return active;
};

// Only explicit tracking edits may be staged. Never fall back to the
// default downloads folder, and never treat a changed index as a permission loss.
PT.saveTracking = async function saveTracking(rec, works = []) {
  try {
    return await PT.saveArtist(rec);
  } catch (error) {
    if (!PT.accessError(error)) throw error;
    const { libraryLocation: location } = await chrome.storage.local.get("libraryLocation");
    if (!location) throw error;
    const pending = location.pending || {};
    const targets = new Set(pending[rec.userId]);
    for (const { kind, id } of works) targets.add(kind + ":" + id);
    pending[rec.userId] = [...targets];
    await chrome.storage.local.set({ ["artist:" + rec.userId]: rec, libraryLocation: { ...location, pending } });
    // A queued edit doesn't mean permission is still missing. Merge the new
    // decision first so restoring access never deletes a re-selected page.
    if (location.pending) {
      try {
        const library = await PT.syncLibrary();
        return { ...library, synced: true };
      } catch (error) {
        if (!PT.accessError(error)) throw error;
      }
    }
    return { deferred: true };
  }
};

// Called under the writer lock. Persist the final selection before removing
// anything. A page reselected while disconnected must keep its original file.
PT.syncLibrary = async function syncLibrary(options = {}) {
  const active = await PT.openLibrary({ ...options, sync: true });
  if (!active?.pending) return active;
  const { data, root, pending } = active;
  const cleanup = [];
  for (const [uid, targets] of Object.entries(pending)) {
    const rec = await PT.readArtist(uid);
    if (!rec || rec.userId !== uid) throw new Error("找不到待同步的作者记录，已停止写入。");
    data.artists[uid] = rec;
    const works = [];
    for (const target of targets) {
      const [kind, id] = target.split(":");
      const bucket = rec[kind];
      if (bucket.scope.exclude.includes(id)) works.push({ kind, id });
      else if (bucket.pages[id]) works.push({ kind, id, keepPages: new Set(bucket.pages[id].selected) });
    }
    if (works.length) cleanup.push({ rec, works });
  }
  // Keep the queue across interruption until the receipts are committed.
  const persist = async (rec) => {
    const patch = {};
    if (rec) {
      const latest = await PT.readIndex(root);
      if (latest?.id !== data.id || latest.revision !== data.revision) {
        throw new Error("同步时索引已变化，已停止清理。");
      }
      rec.revision = crypto.randomUUID();
      patch["artist:" + rec.userId] = rec;
    }
    const location = await writeIndex(root, data);
    await chrome.storage.local.set({ ...patch, libraryLocation: { ...location, pending } });
  };
  await persist();
  let failures = 0;
  let removed = 0;
  for (const { rec, works } of cleanup) {
    try {
      const result = await PT.cleanupFiles(rec, active, works, 0, persist);
      removed += result.removed;
    } catch (error) {
      if (!error.cleanupFailed) throw error;
      failures += error.cleanupFailed;
    }
  }
  await chrome.storage.local.set({ libraryLocation: { id: data.id, name: root.name, revision: data.revision } });
  if (failures) throw new Error(`已同步选择，${failures} 个文件未能安全删除，请在作品管理中核对。`);
  return { root, data, removed };
};

function cleanLibraryRecord(raw) {
  const rec = PT.normalizeRecord(raw);
  if (!rec.userId) throw new Error("作品库含无效 UID。");
  for (const kind of PT.KINDS) {
    for (const detail of Object.values(rec[kind].details)) {
      // Never allow a copied library to address the new browser's download history.
      detail.files = Object.fromEntries(Object.entries(detail.files || {}).filter(([, f]) =>
        f.local === true && typeof f.path === "string" && !f.absolute && f.downloadId == null));
    }
  }
  return rec;
}

async function installCache(root, data) {
  const previous = await PT.readLibrary();
  const current = await chrome.storage.local.get(["libraryLocation", "settings"]);
  const limit = data.settings?.firstSyncLimit;
  const patch = { progress: null, settings: { firstSyncLimit: Number.isInteger(limit) && limit >= 0 && limit <= 500 ? limit : 15 } };
  if (root && !current.libraryLocation) {
    patch.defaultLibrary = { artists: { ...previous }, settings: current.settings || PT.DEFAULT_SETTINGS };
  }
  for (const [uid, raw] of Object.entries(data.artists)) {
    const rec = root ? cleanLibraryRecord(raw) : PT.normalizeRecord(raw);
    if (!rec.userId || uid !== rec.userId) throw new Error("索引中的作者 UID 不一致。");
    patch["artist:" + uid] = rec;
    delete previous[uid];
  }
  if (root) await PT.libraryHandle(data.id, root);
  patch.libraryLocation = root ? { id: data.id, revision: data.revision, name: root.name } : null;
  await chrome.storage.local.set(patch);
  const obsolete = Object.keys(previous).map((uid) => "artist:" + uid);
  if (obsolete.length) await chrome.storage.local.remove(obsolete);
}

PT.useDefaultLibrary = async function useDefaultLibrary() {
  const { defaultLibrary, libraryLocation } = await chrome.storage.local.get(["defaultLibrary", "libraryLocation"]);
  if (libraryLocation?.pending) throw new Error("请先连接原文件夹，同步本机选择后再切换。");
  await installCache(null, defaultLibrary || { artists: {} });
};

PT.attachLibrary = async function attachLibrary(root, prepared) {
  const existing = await PT.readIndex(root);
  const { libraryLocation } = await chrome.storage.local.get("libraryLocation");
  if (libraryLocation?.pending) {
    if (existing?.id !== libraryLocation.id || existing.revision !== libraryLocation.revision) {
      throw new Error("请选择原文件夹并核对索引版本。本机选择尚未同步，未切换作品库。");
    }
    await PT.libraryHandle(existing.id, root);
    return PT.syncLibrary();
  }
  if (!prepared) throw new Error("作品库已变化，请重试。");
  if (existing) {
    if (existing.id !== prepared.id || existing.revision !== prepared.revision) throw new Error("预览后作品库已变化，请重新选择。");
    await installCache(root, existing);
    return;
  }
  if (prepared.revision) throw new Error("原作品库索引已丢失，请检查目录。");
  await writeIndex(root, prepared);
  await installCache(root, prepared);
};

PT.fileDigest = async function fileDigest(blob) {
  const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return [...new Uint8Array(hash)].map((n) => n.toString(16).padStart(2, "0")).join("");
};

PT.libraryFile = async function libraryFile(root, path, uid, kind, id, page) {
  const parts = path.split("/");
  const parsed = PT.parseDownloadName(path);
  if (parts.length !== 2 || !parsed || parsed.uid !== uid || parsed.kind !== kind ||
      parsed.id !== id || parsed.page !== Number(page) ||
      !(parts[0] === "UID_" + uid || parts[0].endsWith("_UID_" + uid))) {
    throw new Error("作品与文件路径不一致。");
  }
  const dir = await root.getDirectoryHandle(parts[0]);
  const file = await (await dir.getFileHandle(parts[1])).getFile();
  return { dir, name: parts[1], file };
};

PT.writePage = async function writePage(root, path, url, stop) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error(`下载请求失败（HTTP ${response.status}）。`);
  const blob = await response.blob();
  if (!blob.size || /text\/html|application\/json/i.test(blob.type)) throw new Error("返回的文件内容无效。");
  const hash = await PT.fileDigest(blob);
  const [, folder, base] = path.split("/");
  const dir = await root.getDirectoryHandle(folder, { create: true });
  for (let i = 0; i < 1000; i++) {
    if (stop()) throw new Error("下载已暂停。");
    const name = i ? base.replace(/\.[^.]+$/, ` (${i})$&`) : base;
    const receipt = { local: true, complete: true, path: folder + "/" + name, bytes: blob.size, hash };
    try {
      const old = await (await dir.getFileHandle(name)).getFile();
      if (old.size === blob.size && await PT.fileDigest(old) === hash) return receipt;
      continue;
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
    const handle = await dir.getFileHandle(name, { create: true });
    const stream = await handle.createWritable();
    try {
      await stream.write(blob);
      await stream.close();
    } catch (error) {
      await stream.abort().catch(() => {});
      throw error;
    }
    const saved = await handle.getFile();
    if (saved.size !== blob.size || await PT.fileDigest(saved) !== hash) throw new Error("文件写入校验失败。");
    return receipt;
  }
  throw new Error("同名文件过多。");
};
