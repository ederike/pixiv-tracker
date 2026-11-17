var PT = globalThis.PT || (globalThis.PT = {});

const DB_NAME = "pixiv-tracker";
const STORE = "handles";
const ROOT_KEY = "pixivRoot";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

PT.saveRootHandle = async function saveRootHandle(handle) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(handle, ROOT_KEY);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
};

PT.loadRootHandle = async function loadRootHandle() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).get(ROOT_KEY);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
};

PT.ensureHandlePermission = async function ensureHandlePermission(handle, mode = "readwrite") {
  if (!handle) return false;
  const query = await handle.queryPermission({ mode });
  if (query === "granted") return true;
  const req = await handle.requestPermission({ mode });
  return req === "granted";
};

PT.pickRootDirectory = async function pickRootDirectory() {
  const handle = await window.showDirectoryPicker({
    id: "pixiv-tracker-root",
    mode: "readwrite",
  });
  await PT.saveRootHandle(handle);
  await chrome.storage.local.set({ rootLabel: handle.name });
  return handle;
};

PT.pickArtistDirectory = async function pickArtistDirectory(startIn) {
  const options = {
    id: "pixiv-tracker-artist",
    mode: "readwrite",
  };
  try {
    return await window.showDirectoryPicker(startIn ? { ...options, startIn } : options);
  } catch (error) {
    if (error.name === "AbortError") throw error;
    return window.showDirectoryPicker(options);
  }
};

async function getSubdir(root, name, create = false) {
  return root.getDirectoryHandle(name, { create });
}

PT.readJsonFile = async function readJsonFile(dirHandle, filename) {
  try {
    const fileHandle = await dirHandle.getFileHandle(filename);
    const file = await fileHandle.getFile();
    const text = await file.text();
    return JSON.parse(text);
  } catch {
    return null;
  }
};

PT.writeJsonFile = async function writeJsonFile(dirHandle, filename, data) {
  const fileHandle = await dirHandle.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(JSON.stringify(data, null, 2) + "\n");
  await writable.close();
};

PT.listArtistDirs = async function listArtistDirs(root) {
  const dirs = [];
  for await (const [name, handle] of root.entries()) {
    if (handle.kind === "directory" && !name.startsWith(".")) {
      dirs.push({ name, handle });
    }
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, "zh"));
  return dirs;
};

PT.scanFolderWorkIds = async function scanFolderWorkIds(dirHandle) {
  const illusts = [];
  const novels = [];
  const publishedIllusts = {};
  const publishedNovels = {};
  for await (const [name, handle] of dirHandle.entries()) {
    if (handle.kind !== "file") continue;
    if (name === PT.RECORD_FILE) continue;
    const id = PT.extractWorkId(name);
    if (!id) continue;
    const publishedAt = PT.extractPublishAt(name);
    if (/\.(txt|epub)$/i.test(name)) {
      novels.push(id);
      if (publishedAt && !publishedNovels[id]) publishedNovels[id] = publishedAt;
    } else {
      illusts.push(id);
      if (publishedAt && !publishedIllusts[id]) publishedIllusts[id] = publishedAt;
    }
  }
  return {
    illusts: PT.uniqueIds(illusts),
    novels: PT.uniqueIds(novels),
    publishedIllusts,
    publishedNovels,
  };
};

PT.readFolderRecord = async function readFolderRecord(dirHandle, fallback) {
  const existing = await PT.readJsonFile(dirHandle, PT.RECORD_FILE);
  return PT.normalizeRecord(existing, fallback);
};

PT.deleteFolderRecord = async function deleteFolderRecord(root, folderName) {
  let dir;
  try {
    dir = await root.getDirectoryHandle(folderName);
  } catch (error) {
    if (error && error.name === "NotFoundError") return;
    throw error;
  }
  try {
    await dir.removeEntry(PT.RECORD_FILE);
  } catch (error) {
    if (error && error.name !== "NotFoundError") throw error;
  }
};

PT.writeFolderRecord = async function writeFolderRecord(dirHandle, record) {
  const rec = PT.normalizeRecord(record, { folder: dirHandle.name });
  rec.folder = rec.folder || dirHandle.name;
  rec.updatedAt = rec.updatedAt || new Date().toISOString();
  await PT.writeJsonFile(dirHandle, PT.RECORD_FILE, rec);
  return rec;
};

PT.bootstrapFolderRecord = async function bootstrapFolderRecord(dirHandle, fallback = {}) {
  const raw = await PT.readJsonFile(dirHandle, PT.RECORD_FILE);
  if (raw) {
    const trusted = PT.normalizeRecord(raw, { ...fallback, folder: dirHandle.name });
    trusted.folder = dirHandle.name;
    trusted.userName = trusted.userName || fallback.userName || dirHandle.name;
    trusted.userId = trusted.userId || fallback.userId || "";
    return trusted;
  }
  const scanned = await PT.scanFolderWorkIds(dirHandle);
  const merged = PT.addWorksToRecord(PT.EMPTY_RECORD(), scanned);
  merged.illusts = PT.notePublished(merged.illusts, scanned.publishedIllusts, { overwrite: false });
  merged.novels = PT.notePublished(merged.novels, scanned.publishedNovels, { overwrite: false });
  merged.folder = dirHandle.name;
  merged.userName = fallback.userName || dirHandle.name;
  merged.userId = fallback.userId || "";
  merged.updatedAt = new Date().toISOString();
  await PT.writeFolderRecord(dirHandle, merged);
  return merged;
};

PT.indexFromArtists = function indexFromArtists(artists) {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    artists: artists.map((artist) => ({
      userId: artist.userId || "",
      userName: artist.userName || "",
      folder: artist.folder || "",
      avatar: artist.avatar || "",
      ...PT.artistPrefs(artist),
    })),
  };
};

PT.writeIndex = async function writeIndex(root, artists) {
  await PT.writeJsonFile(root, PT.INDEX_FILE, PT.indexFromArtists(artists));
};

PT.restoreArtistDir = async function restoreArtistDir(dirHandle, extra = {}, options = {}) {
  const name = dirHandle.name;
  const fromIndex = extra || {};
  const force = options.force === true;
  const raw = await PT.readJsonFile(dirHandle, PT.RECORD_FILE);

  if (raw) {
    const rec = PT.normalizeRecord(raw, { ...fromIndex, folder: name, userName: fromIndex.userName || name });
    if (rec.tracked === false && !fromIndex.folder && !force) return null;
    rec.folder = name;
    rec.userId = rec.userId || fromIndex.userId || "";
    rec.userName = rec.userName || fromIndex.userName || name;
    Object.assign(rec, PT.artistPrefs(fromIndex, rec));
    if (force) rec.tracked = true;
    const needsTimes = !Object.keys(rec.illusts.published || {}).length && !Object.keys(rec.novels.published || {}).length;
    let wrote = false;
    if (needsTimes) {
      const scanned = await PT.scanFolderWorkIds(dirHandle);
      rec.illusts = PT.notePublished(rec.illusts, scanned.publishedIllusts, { overwrite: false });
      rec.novels = PT.notePublished(rec.novels, scanned.publishedNovels, { overwrite: false });
      if (Object.keys(rec.illusts.published).length || Object.keys(rec.novels.published).length) {
        await PT.writeFolderRecord(dirHandle, rec);
        wrote = true;
      }
    }
    if (force && !wrote) await PT.writeFolderRecord(dirHandle, rec);
    return { artist: PT.artistFromRecord(rec, fromIndex), record: rec };
  }

  const scanned = await PT.scanFolderWorkIds(dirHandle);
  if (!scanned.illusts.length && !scanned.novels.length) {
    if (force) throw new Error(`「${name}」里没有记录文件，也没有作品文件。`);
    return null;
  }
  const rec = await PT.bootstrapFolderRecord(dirHandle, {
    folder: name,
    userName: fromIndex.userName || name,
    userId: fromIndex.userId || "",
  });
  return { artist: PT.artistFromRecord(rec, fromIndex), record: rec };
};

PT.mergeRestoredArtists = function mergeRestoredArtists(artists, previousArtists = []) {
  const previousByFolder = new Map(
    (previousArtists || []).filter((item) => item?.folder).map((item) => [item.folder, item])
  );
  return artists.map((artist) => {
    const prev = previousByFolder.get(artist.folder);
    if (!prev) return { ...artist, ...PT.artistPrefs(artist) };
    return {
      ...artist,
      id: prev.id || artist.id,
      ...PT.artistPrefs(prev, artist),
      lastCheckedAt: prev.lastCheckedAt || artist.lastCheckedAt || 0,
      lastNewCount: prev.lastNewCount || artist.lastNewCount || 0,
      lastError: prev.lastError || artist.lastError || "",
      avatar: artist.avatar || prev.avatar || "",
    };
  });
};

PT.restoreLibrary = async function restoreLibrary(root, previousArtists = []) {
  const index = (await PT.readJsonFile(root, PT.INDEX_FILE)) || { artists: [] };
  const indexByFolder = new Map();
  for (const item of index.artists || []) {
    if (item?.folder) indexByFolder.set(item.folder, item);
  }

  const artists = [];
  const records = {};
  const seenFolders = new Set();
  const dirs = await PT.listArtistDirs(root);

  for (const { name, handle } of dirs) {
    const restored = await PT.restoreArtistDir(handle, indexByFolder.get(name) || {});
    if (!restored) continue;
    records[name] = restored.record;
    artists.push(restored.artist);
    seenFolders.add(name);
  }

  for (const item of index.artists || []) {
    if (!item?.folder || seenFolders.has(item.folder)) continue;
    artists.push({
      ...PT.DEFAULT_ARTIST(),
      ...item,
      folder: item.folder,
      userName: item.userName || item.folder,
      ...PT.artistPrefs(item),
    });
  }

  const merged = PT.mergeRestoredArtists(artists, previousArtists);
  merged.forEach((artist) => {
    if (!artist.id) artist.id = `${artist.userId || "folder"}:${artist.folder}`;
  });

  await PT.writeIndex(root, merged);
  return { artists: merged, records, rootLabel: root.name };
};

PT.ensureArtistFolder = async function ensureArtistFolder(root, artist, record) {
  const dir = await getSubdir(root, artist.folder, true);
  const rec = PT.normalizeRecord(record, {
    folder: artist.folder,
    userId: artist.userId,
    userName: artist.userName,
  });
  rec.folder = artist.folder;
  rec.userId = artist.userId || rec.userId;
  rec.userName = artist.userName || rec.userName;
  Object.assign(rec, PT.artistPrefs(artist, rec));
  await PT.writeFolderRecord(dir, rec);
  return { dir, record: rec };
};
