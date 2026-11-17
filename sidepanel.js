const state = {
  artists: [],
  records: {},
  settings: { ...PT.DEFAULT_SETTINGS },
  root: null,
  rootLabel: "",
  busy: false,
  filter: "",
};

const HELP_TEXT = `点一次「更新跟踪」就会做这些事，不用自己去改 Powerful Pixiv Downloader：

1. 读取跟踪名单里每位作者自己文件夹中的 pixiv-tracker.json。
2. 每成功保存一个文件，立刻把作品 ID 写进这位作者的记录。删掉不喜欢的图之后，记录还在，下次只跟更新的，不会把删掉的再下回来。
3. 新文件保存到你选中的下载目录里的画师文件夹，例如目录叫 pixiv，就进 pixiv/画师文件夹/，不会出现在 pixiv 旁边。
4. 只帮你打开「自动开始下载」，好让这次抓取自己开始。

记录文件就在对应作者文件夹里，文件名是 pixiv-tracker.json。换电脑时复制整个下载目录，在新浏览器里再选一次这个目录即可。

下面这些插件改不了，只需要做一次：

1. 安装 Powerful Pixiv Downloader，并加载本跟踪插件。
2. 在本插件里选择下载根目录。这个目录要和 Chrome 的默认下载位置是同一个文件夹。
3. 打开 Chrome 的下载设置，关闭「下载前询问每个文件的保存位置」。
4. 浏览器里登录 Pixiv。

如果某位作者还没有用户 ID，点「匹配未填 ID」，或在作者主页点「加入跟踪」。`;

const $ = (id) => document.getElementById(id);

function openHelp() {
  $("helpText").value = HELP_TEXT;
  $("helpModal").classList.remove("hidden");
}

function closeHelp() {
  $("helpModal").classList.add("hidden");
}

let rematchArtistId = "";

function openRematch(artistId) {
  const artist = state.artists.find((item) => item.id === artistId);
  if (!artist) return;
  rematchArtistId = artistId;
  $("rematchTitle").textContent = `更新匹配：${artist.folder || artist.userName || "作者"}`;
  $("rematchInput").value = artist.userId ? `https://www.pixiv.net/users/${artist.userId}` : "";
  $("rematchModal").classList.remove("hidden");
  $("rematchInput").focus();
}

function closeRematch() {
  rematchArtistId = "";
  $("rematchModal").classList.add("hidden");
}

async function submitRematch() {
  const artist = state.artists.find((item) => item.id === rematchArtistId);
  if (!artist) return;
  const parsed = PT.parseUserInput($("rematchInput").value);
  if (!parsed?.userId) throw new Error("请粘贴作者主页链接，或填写用户 ID。");
  const user = await resolveInput(parsed.userId);
  await addArtistFromUser(user, artist.folder);
  closeRematch();
  log(`已把文件夹 ${artist.folder} 改绑到 ${user.userName}（ID ${user.userId}）。`);
}

async function trackFromWork(user, work) {
  await addArtistFromUser(user);
  const artist = state.artists.find((item) => item.userId === user.userId) || state.artists.find((item) => item.folder === user.userName);
  if (!artist) return;
  if (work.kind === "novels") artist.downloadNovels = true;
  const record = PT.setTrackStart(state.records[artist.folder] || PT.normalizeRecord(null, artist), work.kind, work);
  state.records[artist.folder] = await writeArtistRecord(artist, record);
  await persistLibrary();
  render();
  log(`${artist.userName} 的追踪起点已设为作品 ${work.id}。下次更新会从这篇本身开始下载，更早的不会下载。`);
  const data = await chrome.storage.local.get("job");
  const pendingStarts = (data.job?.pendingStarts || []).filter(
    (item) => !(item.user?.userId === user.userId && item.work?.id === work.id)
  );
  await PT.saveJob({ ...(data.job || {}), pendingStarts });
}

function log(line) {
  const box = $("log");
  const stamp = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  box.textContent = `[${stamp}] ${line}\n${box.textContent}`.slice(0, 6000);
}

async function persistCache() {
  state.artists.forEach((artist) => {
    const rec = state.records[artist.folder];
    if (!rec) return;
    Object.assign(rec, PT.artistPrefs(artist, rec));
  });
  await PT.saveArtists(state.artists);
  await PT.saveRecords(state.records);
  await PT.saveSettings(state.settings);
  await chrome.storage.local.set({ rootLabel: state.rootLabel });
}

async function persistLibrary() {
  await persistCache();
  if (!state.root) return;
  await PT.writeIndex(state.root, state.artists);
}

async function writeArtistRecord(artist, record) {
  if (!state.root) throw new Error("请先选择下载目录。");
  const saved = await PT.ensureArtistFolder(state.root, artist, record);
  state.records[artist.folder] = saved.record;
  return saved.record;
}

function render() {
  $("rootLabel").textContent = state.rootLabel ? `下载目录：${state.rootLabel}` : "还没有选择下载目录";
  $("firstSyncLimit").value = state.settings.firstSyncLimit;
  $("updateBtn").disabled = state.busy;
  $("restoreOneBtn").disabled = state.busy;
  $("rescanBtn").disabled = state.busy;
  $("matchBtn").disabled = state.busy;
  $("pickRoot").disabled = state.busy;
  const noArtists = state.artists.length === 0;
  $("selectAll").disabled = state.busy || noArtists;
  $("selectIllusts").disabled = state.busy || noArtists;
  $("selectNovels").disabled = state.busy || noArtists;
  $("selectAll").textContent = allArtistsOn("enabled") ? "全不选" : "全选";
  $("selectIllusts").textContent = allArtistsOn("downloadIllusts") ? "全不选图片" : "全选图片";
  $("selectNovels").textContent = allArtistsOn("downloadNovels") ? "全不选小说" : "全选小说";

  const query = state.filter.trim().toLowerCase();
  const list = $("list");
  list.replaceChildren();
  const artists = state.artists.filter((artist) => {
    if (!query) return true;
    return `${artist.userName} ${artist.userId} ${artist.folder}`.toLowerCase().includes(query);
  });

  if (!artists.length) {
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = "跟踪名单是空的。选择已有下载目录，或添加一个作者。";
    list.append(empty);
    return;
  }

  for (const artist of artists) {
    const rec = state.records[artist.folder] || PT.EMPTY_RECORD();
    const stats = PT.recordStats(rec);
    const card = document.createElement("article");
    card.className = "card";
    card.innerHTML = `
      <div class="card-top">
        <button type="button" data-rematch="${escapeHtml(artist.id)}">更新匹配</button>
      </div>
      <header>
        <input type="checkbox" data-enable="${artist.id}" ${artist.enabled ? "checked" : ""} />
        ${artist.avatar ? `<img alt="" src="${escapeHtml(artist.avatar)}" />` : ""}
        <div>
          <h2>${escapeHtml(artist.userName || artist.folder || "未命名")}</h2>
          <div class="meta">${artist.userId ? `ID ${artist.userId}` : `<span class="warn">还没有用户 ID</span>`} · 文件夹 ${escapeHtml(artist.folder || "未设置")}</div>
        </div>
      </header>
      <div class="meta">插画追踪　最早 ${formatPublish(stats.illustEarliest)}　最新 ${formatPublish(stats.illustLatest)}</div>
      <div class="meta">小说追踪　最早 ${formatPublish(stats.novelEarliest)}　最新 ${formatPublish(stats.novelLatest)}</div>
      <div class="kind-options">
        <label><input type="checkbox" data-illust="${escapeHtml(artist.id)}" ${artist.downloadIllusts !== false ? "checked" : ""} /> 下载图片</label>
        <label><input type="checkbox" data-novel="${escapeHtml(artist.id)}" ${artist.downloadNovels === true ? "checked" : ""} /> 下载小说</label>
      </div>
      <div class="row">
        <button type="button" data-folder="${encodeURIComponent(artist.folder || "")}">打开文件夹</button>
        <button type="button" data-open="${artist.userId || ""}">打开主页</button>
        <button type="button" data-match="${artist.id}">匹配 ID</button>
        <button type="button" data-clear="${artist.id}">移除记录</button>
      </div>
    `;
    list.append(card);
  }
}

function formatPublish(value) {
  const ms = Date.parse(value || "");
  if (!Number.isFinite(ms)) return "无";
  const text = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(ms));
  return text.replace(/\//g, "-");
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function connectRoot(handle, announce = true) {
  const ok = await PT.ensureHandlePermission(handle);
  if (!ok) throw new Error("没有这个目录的读写权限。");
  state.root = handle;
  state.rootLabel = handle.name;
  const restored = await PT.restoreLibrary(handle, state.artists);
  state.artists = restored.artists;
  state.records = restored.records;
  await persistCache();
  if (announce) {
    const missing = state.artists.filter((artist) => !artist.userId).length;
    log(`已从「${handle.name}」恢复 ${state.artists.length} 个作者。已有记录文件的会从最新水位继续。${missing ? `还有 ${missing} 个没有用户 ID，点「匹配未填 ID」。` : ""}`);
  }
  render();
  await consumePendingTracks();
}

async function ensureRoot() {
  if (state.root) {
    const ok = await PT.ensureHandlePermission(state.root);
    if (ok) return state.root;
    state.root = null;
  }
  const saved = await PT.loadRootHandle();
  if (saved) {
    const ok = await PT.ensureHandlePermission(saved);
    if (!ok) throw new Error("没有这个目录的读写权限。");
    state.root = saved;
    state.rootLabel = saved.name;
    await chrome.storage.local.set({ rootLabel: state.rootLabel });
    return state.root;
  }
  throw new Error("请先选择下载目录。换电脑时选中复制过来的那个文件夹即可。");
}

const CONTENT_FILES = [
  "lib/constants.js",
  "lib/ids.js",
  "lib/records.js",
  "lib/pixiv.js",
  "lib/ppd.js",
  "content.js",
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForTabComplete(tabId) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const timer = setTimeout(finish, 20000);
    function onUpdated(id, info) {
      if (id === tabId && info.status === "complete") finish();
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === "complete" && !tab.discarded) finish();
    }).catch(finish);
  });
}

async function pingTab(tabId) {
  try {
    await askTab(tabId, { type: "ping" });
    return true;
  } catch {
    return false;
  }
}

async function injectTracker(tabId) {
  await chrome.scripting.insertCSS({ target: { tabId }, files: ["content.css"] }).catch(() => {});
  await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
}

async function pixivTab() {
  const tabs = await chrome.tabs.query({ url: ["https://www.pixiv.net/*", "https://pixiv.net/*"] });
  let tab = tabs.find((item) => item.active && !item.discarded) || tabs.find((item) => !item.discarded);
  if (!tab) {
    tab = await chrome.tabs.create({ url: "https://www.pixiv.net/", active: true });
  } else if (tab.discarded) {
    tab = await chrome.tabs.update(tab.id, { active: true, url: "https://www.pixiv.net/" });
  } else {
    await chrome.tabs.update(tab.id, { active: true });
  }
  await waitForTabComplete(tab.id);
  if (await pingTab(tab.id)) return tab.id;
  try {
    await injectTracker(tab.id);
  } catch (error) {
    console.error(error);
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (await pingTab(tab.id)) return tab.id;
    await sleep(300);
  }
  await chrome.tabs.reload(tab.id);
  await waitForTabComplete(tab.id);
  for (let attempt = 0; attempt < 15; attempt += 1) {
    if (await pingTab(tab.id)) return tab.id;
    await sleep(400);
  }
  throw new Error("无法连接 Pixiv 页面。请打开 https://www.pixiv.net/ 并刷新后再匹配。");
}

function askTab(tabId, message) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      const err = chrome.runtime.lastError;
      if (err) {
        reject(new Error(err.message));
        return;
      }
      if (!response?.ok) {
        reject(new Error(response?.error || "Pixiv 页面没有响应"));
        return;
      }
      resolve(response.result);
    });
  });
}

async function addArtistFromUser(user, folderName) {
  await ensureRoot();
  const folder = (folderName || user.userName || user.userId).trim();
  let artist =
    state.artists.find((item) => item.folder === folder) ||
    state.artists.find((item) => item.userId && item.userId === user.userId);
  if (!artist) {
    artist = {
      ...PT.DEFAULT_ARTIST(),
      id: PT.uid(),
      userId: user.userId,
      userName: user.userName,
      folder,
      avatar: user.avatar || "",
    };
    state.artists.unshift(artist);
  } else {
    artist.userId = user.userId || artist.userId;
    artist.userName = user.userName || artist.userName;
    artist.avatar = user.avatar || artist.avatar;
    artist.folder = artist.folder || folder;
  }
  const record = PT.normalizeRecord(state.records[artist.folder], artist);
  record.userId = artist.userId;
  record.userName = artist.userName;
  record.folder = artist.folder;
  Object.assign(record, PT.artistPrefs(artist, record));
  state.records[artist.folder] = await writeArtistRecord(artist, record);
  await persistLibrary();
  log(`已跟踪 ${artist.userName}，记录文件在 ${artist.folder}/${PT.RECORD_FILE}`);
  render();
}

async function resolveInput(text) {
  const parsed = PT.parseUserInput(text);
  if (!parsed) throw new Error("请输入作者主页、用户 ID 或用户名。");
  const tabId = await pixivTab();
  if (parsed.userId) return askTab(tabId, { type: "fetch-user", userId: parsed.userId });
  if (parsed.artworkId) {
    throw new Error("这是作品链接。请打开作者主页，或直接填用户 ID。");
  }
  const users = await askTab(tabId, { type: "search-users", nick: parsed.nick });
  const exact = users.find((user) => user.userName === parsed.nick) || users[0];
  if (!exact) throw new Error(`没有搜到「${parsed.nick}」。请改用用户 ID。`);
  return exact;
}

async function updateTracking() {
  await ensureRoot();
  await reloadFromDisk();
  state.busy = true;
  render();
  log("开始检查更新。只下载追踪范围里最新发表时间之后的作品。");

  const checked = await chrome.runtime.sendMessage({
    type: "check-update",
    payload: {
      artists: state.artists,
      records: state.records,
      settings: state.settings,
    },
  });
  if (!checked?.ok) throw new Error(checked?.error || "检查失败");

  const plan = checked.result.plan || [];
  const illustIds = PT.uniqueIds(plan.flatMap((item) => item.illusts));
  const novelIds = PT.uniqueIds(plan.flatMap((item) => item.novels));
  for (const item of plan) {
    const artist = state.artists.find((entry) => entry.folder === item.folder);
    if (!artist) continue;
    const record = PT.applyPublishTimes(state.records[item.folder] || PT.normalizeRecord(null, artist), item.published);
    state.records[item.folder] = await writeArtistRecord(artist, item.illusts.length || item.novels.length ? PT.queuePending(record, item) : record);
    rememberPublishTimes(item.published);
  }

  let savedWorks = [];
  if (illustIds.length || novelIds.length) {
    log(`准备下载 ${illustIds.length + novelIds.length} 个新作品。每保存成功一张，就写入对应作者的记录。`);
    const assignments = plan.flatMap((item) => [
      ...item.illusts.map((id) => ({ id, folder: item.folder, kind: "illusts" })),
      ...item.novels.map((id) => ({ id, folder: item.folder, kind: "novels" })),
    ]);
    const saved = await chrome.runtime.sendMessage({
      type: "download-plan",
      payload: {
        illustIds,
        novelIds,
        settings: state.settings,
        artists: state.artists,
        assignments,
        rootName: state.root?.name || "",
      },
    });
    if (!saved?.ok) throw new Error(saved?.error || "下载失败");
    savedWorks = saved.result?.saved || [];
  }

  await commitSavedBatch(savedWorks);
  await settleWrites();
  await new Promise((resolve) => setTimeout(resolve, 400));
  await settleWrites();

  let pendingLeft = 0;
  for (const item of plan) {
    const artist = state.artists.find((entry) => entry.folder === item.folder);
    if (!artist) continue;
    artist.lastCheckedAt = Date.now();
    artist.lastError = "";
    const record = state.records[item.folder];
    pendingLeft += (record?.illusts?.pending?.length || 0) + (record?.novels?.pending?.length || 0);
  }
  await persistLibrary();
  if (!illustIds.length && !novelIds.length) {
    log("没有比记录更新的作品。");
  } else if (!savedWorks.length) {
    log("下载阶段结束，但没有看到新文件保存成功。这些作品还留在记录的待重试里，下次会再试。已经删掉的旧图不会因此重新下载。");
  } else if (pendingLeft) {
    log(`已写入 ${savedWorks.length} 个作品。还有 ${pendingLeft} 个没保存成功，下次更新会重试。`);
  } else {
    log(`已写入 ${savedWorks.length} 个作品。之后删掉不喜欢的图片，记录仍会留着。`);
  }
  state.busy = false;
  render();
}

async function reloadFromDisk() {
  const restored = await PT.restoreLibrary(state.root, state.artists);
  state.records = restored.records;
  state.artists = restored.artists;
  await persistCache();
  render();
}

async function restoreOneFolder() {
  await ensureRoot();
  const handle = await PT.pickArtistDirectory(state.root);
  if (await handle.isSameEntry(state.root)) {
    throw new Error("请选择根目录下的某一个作者文件夹，不要选整个下载目录。");
  }

  let dirHandle = handle;
  try {
    const underRoot = await state.root.getDirectoryHandle(handle.name);
    if (!(await underRoot.isSameEntry(handle))) {
      throw new Error(`请选择下载目录「${state.root.name}」里的作者文件夹。`);
    }
    dirHandle = underRoot;
  } catch (error) {
    if (error.name === "NotFoundError") {
      throw new Error(`下载目录「${state.root.name}」里没有叫「${handle.name}」的作者文件夹。`);
    }
    throw error;
  }

  state.busy = true;
  render();
  const local =
    state.artists.find((item) => item.folder === dirHandle.name) ||
    {};
  const restored = await PT.restoreArtistDir(dirHandle, local, { force: true });
  if (!restored) throw new Error(`无法从「${dirHandle.name}」恢复作者。`);

  const artist = restored.artist;
  if (!artist.id) artist.id = local.id || `${artist.userId || "folder"}:${artist.folder}`;
  const existingIndex = state.artists.findIndex((item) => item.folder === artist.folder);
  if (existingIndex >= 0) {
    const existing = state.artists[existingIndex];
    state.artists[existingIndex] = { ...existing, ...artist, id: existing.id };
  } else {
    state.artists.unshift(artist);
  }
  state.records[artist.folder] = restored.record;
  await persistLibrary();
  log(`已把「${artist.userName || artist.folder}」加进跟踪名单。`);
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizePath(path) {
  return String(path || "").replace(/\\/g, "/").normalize("NFC");
}

function pathHasFolder(path, folder) {
  const parts = normalizePath(path).split("/").filter(Boolean);
  const folderN = String(folder || "").normalize("NFC");
  return parts.some((part) => part.normalize("NFC") === folderN);
}

async function searchDownloads(query) {
  try {
    return await chrome.downloads.search(query);
  } catch {
    return [];
  }
}

async function findDownloadInFolder(folder, names = []) {
  const queries = [
    { filenameRegex: escapeRegex(folder), orderBy: ["-startTime"], limit: 1000 },
    { filenameRegex: escapeRegex(folder), limit: 1000 },
    { orderBy: ["-startTime"], limit: 1000 },
  ];
  for (const name of names) {
    if (!name || name === PT.RECORD_FILE) continue;
    queries.unshift({ filenameRegex: `${escapeRegex(name)}$`, limit: 100 });
  }
  for (const query of queries) {
    const items = await searchDownloads(query);
    const match =
      items.find((item) => item.filename && item.exists !== false && pathHasFolder(item.filename, folder)) ||
      items.find((item) => item.filename && pathHasFolder(item.filename, folder));
    if (match) return match;
  }
  return null;
}

async function listArtistFileNames(folder) {
  if (!state.root) return [];
  try {
    const dir = await state.root.getDirectoryHandle(folder);
    const names = [];
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === "file") names.push(name);
      if (names.length >= 40) break;
    }
    return names;
  } catch {
    return [];
  }
}

function waitForDownload(id, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(onChanged);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error("打开文件夹超时。")), timeoutMs);
    function onChanged(delta) {
      if (delta.id !== id) return;
      if (delta.state?.current === "complete") finish();
      if (delta.state?.current === "interrupted") finish(new Error("无法创建用于打开文件夹的临时文件。"));
    }
    chrome.downloads.onChanged.addListener(onChanged);
    chrome.downloads.search({ id }).then((items) => {
      if (items[0]?.state === "complete") finish();
    }).catch(() => {});
  });
}

async function markerInArtistFolder(folder, marker) {
  try {
    const dir = await state.root.getDirectoryHandle(folder);
    await dir.getFileHandle(marker);
    return dir;
  } catch {
    return null;
  }
}

async function revealFolderWithTempFile(folder) {
  const rootName = state.root?.name || "";
  const marker = "pixiv-tracker-open.txt";
  const url = chrome.runtime.getURL("open-folder.txt");
  const candidates = [];
  if (rootName) candidates.push(`${rootName}/${folder}/${marker}`);
  candidates.push(`${folder}/${marker}`);

  let lastError = null;
  for (const filename of candidates) {
    let id = null;
    try {
      id = await chrome.downloads.download({
        url,
        filename,
        conflictAction: "overwrite",
        saveAs: false,
      });
      await waitForDownload(id);
      const dir = await markerInArtistFolder(folder, marker);
      if (!dir) {
        chrome.downloads.erase({ id }).catch(() => {});
        continue;
      }
      await chrome.downloads.show(id);
      try {
        await dir.removeEntry(marker);
      } catch {
        // 已经打开文件夹即可
      }
      chrome.downloads.erase({ id }).catch(() => {});
      return;
    } catch (error) {
      lastError = error;
      if (id != null) chrome.downloads.erase({ id }).catch(() => {});
    }
  }
  throw lastError || new Error(`打不开「${folder}」文件夹。请确认 Chrome 的默认下载位置和插件选择的目录一致。`);
}

async function openArtistFolder(folder) {
  if (!folder) throw new Error("这个作者还没有文件夹名。");
  await ensureRoot();
  try {
    await state.root.getDirectoryHandle(folder);
  } catch {
    throw new Error(`下载目录里找不到「${folder}」文件夹。`);
  }
  const names = await listArtistFileNames(folder);
  const found = await findDownloadInFolder(folder, names);
  if (found?.id) {
    try {
      await chrome.downloads.show(found.id);
      return;
    } catch {
      // 下载记录失效时改用临时文件打开
    }
  }
  await revealFolderWithTempFile(folder);
}

async function clearArtistRecord(artistId) {
  const artist = state.artists.find((item) => item.id === artistId);
  if (!artist) return;
  await ensureRoot();
  if (artist.folder) {
    await PT.deleteFolderRecord(state.root, artist.folder);
    delete state.records[artist.folder];
  }
  state.artists = state.artists.filter((item) => item.id !== artistId);
  await persistLibrary();
  log(`已停止跟踪 ${artist.userName || artist.folder}，记录文件已删除。图片都还在。想重新跟踪时，点「单文件夹恢复」选这个作者文件夹。`);
  render();
}

function artistFlagOn(artist, key) {
  if (key === "downloadNovels") return artist.downloadNovels === true;
  return artist[key] !== false;
}

function allArtistsOn(key) {
  return state.artists.length > 0 && state.artists.every((artist) => artistFlagOn(artist, key));
}

async function toggleAllArtists(key) {
  const next = !allArtistsOn(key);
  state.artists.forEach((artist) => {
    artist[key] = next;
    if (state.records[artist.folder]) {
      Object.assign(state.records[artist.folder], PT.artistPrefs(artist));
    }
  });
  await persistLibrary();
  render();
}

function readSettingsFromForm() {
  state.settings.firstSyncLimit = Number($("firstSyncLimit").value) || 0;
}

async function consumePendingTracks() {
  const data = await chrome.storage.local.get("job");
  const pending = data.job?.pendingTracks || [];
  if (!pending.length || !state.root) return;
  for (const user of pending) {
    try {
      await addArtistFromUser(user);
    } catch (error) {
      log(error.message);
    }
  }
  await PT.saveJob({ ...(data.job || {}), pendingTracks: [] });
}

async function consumePendingStarts() {
  const data = await chrome.storage.local.get("job");
  const pending = data.job?.pendingStarts || [];
  if (!pending.length || !state.root) return;
  for (const item of pending) {
    try {
      await trackFromWork(item.user, item.work);
    } catch (error) {
      log(error.message);
    }
  }
  await PT.saveJob({ ...(data.job || {}), pendingStarts: [] });
}

async function init() {
  const cached = await PT.loadState();
  state.artists = cached.artists;
  state.records = cached.records;
  state.settings = cached.settings;
  state.rootLabel = cached.rootLabel;
  render();
  try {
    const handle = await PT.loadRootHandle();
    if (handle) await connectRoot(handle, false);
    await consumePendingTracks();
    await consumePendingStarts();
    await applyDownloadDefaults();
    refreshRemoteAvatars().catch((error) => log(error.message));
  } catch (error) {
    log(error.message);
  }
}

async function applyDownloadDefaults() {
  const data = await chrome.storage.local.get("downloadDefaultsV2");
  let changed = false;
  state.artists.forEach((artist) => {
    const prefs = PT.artistPrefs(artist);
    if (artist.enabled !== prefs.enabled) {
      artist.enabled = prefs.enabled;
      changed = true;
    }
    if (artist.downloadIllusts !== prefs.downloadIllusts) {
      artist.downloadIllusts = prefs.downloadIllusts;
      changed = true;
    }
    if (typeof artist.downloadNovels !== "boolean") {
      artist.downloadNovels = data.downloadDefaultsV2 ? prefs.downloadNovels : false;
      changed = true;
    }
  });
  if (!data.downloadDefaultsV2) {
    await chrome.storage.local.set({ downloadDefaultsV2: true });
    changed = true;
  }
  if (!changed) return;
  if (state.root) await persistLibrary();
  else await PT.saveArtists(state.artists);
  render();
}

async function refreshRemoteAvatars() {
  const pending = state.artists.filter((artist) => String(artist.avatar || "").startsWith("http"));
  if (!pending.length) return;
  const tabs = await chrome.tabs.query({ url: "https://www.pixiv.net/*" });
  if (!tabs[0]) return;
  let changed = false;
  for (const artist of pending) {
    try {
      const dataUrl = await askTab(tabs[0].id, { type: "avatar-data", url: artist.avatar });
      if (typeof dataUrl === "string" && dataUrl.startsWith("data:")) {
        artist.avatar = dataUrl;
        changed = true;
      }
    } catch {
      artist.avatar = PT.normalizeAvatar(artist.avatar);
    }
  }
  if (changed) {
    await persistLibrary();
    render();
  }
}

$("settingsToggle").addEventListener("click", () => $("settings").classList.toggle("hidden"));
$("helpOpen").addEventListener("click", openHelp);
$("helpOpenSettings").addEventListener("click", openHelp);
$("helpClose").addEventListener("click", closeHelp);
$("rematchCancel").addEventListener("click", closeRematch);
$("rematchModal").addEventListener("click", (event) => {
  if (event.target.id === "rematchModal") closeRematch();
});
$("rematchForm").addEventListener("submit", (event) => {
  event.preventDefault();
  submitRematch().catch((error) => log(error.message));
});
$("helpModal").addEventListener("click", (event) => {
  if (event.target.id === "helpModal") closeHelp();
});
$("pickRoot").addEventListener("click", async () => {
  try {
    const handle = await PT.pickRootDirectory();
    await connectRoot(handle);
  } catch (error) {
    if (error.name !== "AbortError") log(error.message);
  }
});
$("restoreOneBtn").addEventListener("click", async () => {
  try {
    await restoreOneFolder();
  } catch (error) {
    if (error.name !== "AbortError") log(error.message);
  } finally {
    state.busy = false;
    render();
  }
});
$("rescanBtn").addEventListener("click", async () => {
  try {
    await ensureRoot();
    await connectRoot(state.root);
  } catch (error) {
    log(error.message);
  }
});
$("matchBtn").addEventListener("click", async () => {
  try {
    await ensureRoot();
    const pending = state.artists.filter((artist) => artist.enabled && !artist.userId);
    if (!pending.length) {
      log("所有作者都已经有用户 ID。");
      return;
    }
    state.busy = true;
    render();
    for (const artist of pending) {
      try {
        const user = await resolveInput(artist.folder || artist.userName);
        await addArtistFromUser(user, artist.folder);
      } catch (error) {
        log(`${artist.folder}：${error.message}`);
      }
    }
  } catch (error) {
    log(error.message);
  } finally {
    state.busy = false;
    render();
  }
});
$("updateBtn").addEventListener("click", async () => {
  try {
    readSettingsFromForm();
    await persistCache();
    await updateTracking();
  } catch (error) {
    state.busy = false;
    log(error.message);
    render();
  }
});
$("addForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("addInput");
  try {
    readSettingsFromForm();
    const user = await resolveInput(input.value);
    await addArtistFromUser(user);
    input.value = "";
  } catch (error) {
    log(error.message);
  }
});
$("filterInput").addEventListener("input", (event) => {
  state.filter = event.target.value;
  render();
});
$("selectAll").addEventListener("click", () => toggleAllArtists("enabled"));
$("selectIllusts").addEventListener("click", () => toggleAllArtists("downloadIllusts"));
$("selectNovels").addEventListener("click", () => toggleAllArtists("downloadNovels"));
$("settings").addEventListener("change", async () => {
  readSettingsFromForm();
  await PT.saveSettings(state.settings);
});
$("list").addEventListener("click", async (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  if (button.dataset.rematch) {
    openRematch(button.dataset.rematch);
    return;
  }
  if (button.dataset.folder) {
    let folder = button.dataset.folder;
    try {
      folder = decodeURIComponent(folder);
    } catch {
      // 文件夹名本身就能用
    }
    openArtistFolder(folder).catch((error) => log(error.message));
    return;
  }
  if (button.dataset.open) {
    chrome.tabs.create({ url: `https://www.pixiv.net/users/${button.dataset.open}` });
    return;
  }
  if (button.dataset.clear) {
    clearArtistRecord(button.dataset.clear).catch((error) => log(error.message));
    return;
  }
  if (button.dataset.match) {
    const artist = state.artists.find((item) => item.id === button.dataset.match);
    if (!artist) return;
    try {
      const user = await resolveInput(artist.userId || artist.userName || artist.folder);
      await addArtistFromUser(user, artist.folder);
    } catch (error) {
      log(error.message);
    }
  }
});
$("list").addEventListener("change", async (event) => {
  const input = event.target;
  const artistId = input.dataset.enable || input.dataset.illust || input.dataset.novel;
  if (!artistId) return;
  const artist = state.artists.find((item) => item.id === artistId);
  if (!artist) return;
  if (input.dataset.enable) artist.enabled = input.checked;
  if (input.dataset.illust) artist.downloadIllusts = input.checked;
  if (input.dataset.novel) artist.downloadNovels = input.checked;
  if (state.records[artist.folder]) {
    Object.assign(state.records[artist.folder], PT.artistPrefs(artist));
  }
  await persistLibrary();
  render();
});

const publishLookup = { illusts: {}, novels: {} };

function rememberPublishTimes(published) {
  Object.assign(publishLookup.illusts, published?.illusts || {});
  Object.assign(publishLookup.novels, published?.novels || {});
}

const writeQueues = new Map();

function enqueueWrite(folder, task) {
  const prev = writeQueues.get(folder) || Promise.resolve();
  const next = prev.then(task).catch((error) => log(error.message));
  writeQueues.set(folder, next);
  return next;
}

async function settleWrites() {
  await Promise.all([...writeQueues.values()]);
}

async function commitSavedWork(detail) {
  if (!state.root || !detail?.id || !detail.folder) return;
  const artist = state.artists.find((entry) => entry.folder === detail.folder);
  if (!artist) return;
  const kind = detail.kind === "novels" ? "novels" : "illusts";
  const current = state.records[detail.folder] || PT.normalizeRecord(null, artist);
  const time = publishLookup[kind]?.[String(detail.id)];
  if (current[kind].ids.includes(String(detail.id)) && (!time || current[kind].published?.[detail.id] === time)) return;
  const record = PT.commitSaved(current, kind, [detail.id], time ? { [detail.id]: time } : {});
  state.records[detail.folder] = await writeArtistRecord(artist, record);
  log(`已记录 ${detail.folder} / ${detail.id}`);
}

function commitSavedBatch(list) {
  return Promise.all((list || []).map((detail) => enqueueWrite(detail.folder, () => commitSavedWork(detail))));
}

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "job-log") log(message.detail);
  if (message.type === "ppd-tick") return;
  if (message.type === "file-saved") {
    enqueueWrite(message.detail?.folder, () => commitSavedWork(message.detail));
  }
  if (message.type === "track-user" && state.root) {
    addArtistFromUser(message.user).catch((error) => log(error.message));
  }
  if (message.type === "track-from-work" && state.root) {
    trackFromWork(message.user, message.work).catch((error) => log(error.message));
  }
});

init();
