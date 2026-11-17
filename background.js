importScripts(
  "lib/constants.js",
  "lib/ids.js",
  "lib/records.js",
  "lib/storage.js"
);

const JOB_TAB_KEY = "jobTabId";
const PPD_EXTENSION_ID = "dkndmhgdcmjdmkdonmbgjpijejdcilfh";

let watch = null;

chrome.downloads.onChanged.addListener((delta) => {
  if (!watch || delta.state?.current !== "complete") return;
  chrome.downloads.search({ id: delta.id }).then((items) => {
    if (items[0]) noteDownload(items[0]);
  }).catch(() => {});
});

function enableSidePanel() {
  if (!chrome.sidePanel?.setPanelBehavior) return;
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((error) => {
    console.error(error);
  });
}

enableSidePanel();

chrome.runtime.onInstalled.addListener(enableSidePanel);
chrome.runtime.onStartup.addListener(enableSidePanel);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "ppd-tick" || message.type === "track-user" || message.type === "track-from-work") {
    chrome.runtime.sendMessage(message).catch(() => {});
    if (message.type === "track-user") queueTrack(message.user);
    if (message.type === "track-from-work") queueTrackStart(message);
    sendResponse({ ok: true });
    return false;
  }
  if (message.type === "check-update") {
    checkUpdate(message.payload)
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }
  if (message.type === "download-plan") {
    downloadPlan(message.payload)
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }
  return false;
});

function candidateIds(allIds, bucket, limit) {
  const recorded = new Set(bucket.ids || []);
  const fresh = (allIds || []).filter((id) => !recorded.has(id));
  if (bucket.trackFromId) {
    const floor = PT.idNum(bucket.trackFromId);
    return fresh.filter((id) => PT.idNum(id) >= floor);
  }
  if (bucket.latestId) return fresh.filter((id) => PT.newerThan(id, bucket.latestId));
  return fresh.slice(0, limit);
}

async function queueTrack(user) {
  const state = await PT.loadState();
  const pending = state.job.pendingTracks || [];
  if (pending.some((item) => item.userId === user.userId)) return;
  pending.push(user);
  await PT.saveJob({ ...state.job, pendingTracks: pending });
}

async function queueTrackStart(message) {
  const state = await PT.loadState();
  const pendingStarts = state.job.pendingStarts || [];
  pendingStarts.push({ user: message.user, work: message.work });
  await PT.saveJob({ ...state.job, pendingStarts });
}

function emit(type, detail) {
  chrome.runtime.sendMessage({ type, detail }).catch(() => {});
}

async function checkUpdate(payload) {
  const artists = (payload.artists || []).filter((artist) => artist.enabled && artist.userId && artist.folder);
  const records = payload.records || {};
  const settings = { ...PT.DEFAULT_SETTINGS, ...(payload.settings || {}) };
  if (!artists.length) throw new Error("没有可更新的作者。请先填好用户 ID，并勾选要跟踪的人。");

  emit("job-log", "正在打开 Pixiv…");
  const tabId = await openFreshTab(PT.PIXIV_HOME);
  await pingTab(tabId);

  const plan = [];
  for (const artist of artists) {
    emit("job-log", `检查 ${artist.userName || artist.folder}…`);
    const works = await callTab(tabId, { type: "fetch-works", userId: artist.userId });
    const record = records[artist.folder] || PT.normalizeRecord(null, artist);
    const missingIllusts = record.illusts.ids.filter((id) => !record.illusts.published?.[id]);
    const missingNovels = record.novels.ids.filter((id) => !record.novels.published?.[id]);
    const limit = Math.max(Number(settings.firstSyncLimit) || 15, 1);
    const candidateIllusts = candidateIds(works.illusts, record.illusts, limit);
    const candidateNovels = candidateIds(works.novels, record.novels, limit);
    const published = await callTab(tabId, {
      type: "fetch-publish",
      userId: artist.userId,
      illustIds: PT.uniqueIds([...missingIllusts, ...candidateIllusts]),
      novelIds: PT.uniqueIds([...missingNovels, ...candidateNovels]),
    });
    works.publish = published;
    const fresh = PT.filterNewWorks(works, record, {
      ...settings,
      downloadIllusts: artist.downloadIllusts !== false,
      downloadNovels: artist.downloadNovels === true,
    });
    plan.push({
      folder: artist.folder,
      userId: artist.userId,
      userName: artist.userName,
      illusts: fresh.illusts,
      novels: fresh.novels,
      published,
    });
    emit("job-log", `${artist.userName || artist.folder}：新插画 ${fresh.illusts.length}，新小说 ${fresh.novels.length}`);
  }
  return { plan };
}

function beginWatch(assignments) {
  watch = { ids: {}, saved: {}, startedAt: Date.now() - 5000 };
  for (const item of assignments || []) {
    if (!item?.id || !item.folder) continue;
    watch.ids[String(item.id)] = {
      folder: item.folder,
      kind: item.kind === "novels" ? "novels" : "illusts",
    };
  }
}

function savedList() {
  if (!watch) return [];
  return Object.entries(watch.saved).map(([id, info]) => ({ id, ...info }));
}

function noteDownload(item) {
  if (!watch || !item || item.state !== "complete") return;
  const started = item.startTime ? Date.parse(item.startTime) : 0;
  if (started && started < watch.startedAt) return;
  const owner = `${item.byExtensionId || ""} ${item.byExtensionName || ""}`;
  if (owner.trim() && !owner.includes(PPD_EXTENSION_ID) && !/pixiv/i.test(owner)) return;
  const filename = item.filename || item.url || "";
  const id = matchWatchedId(filename, watch.ids);
  if (!id || watch.saved[id]) return;
  watch.saved[id] = watch.ids[id];
  emit("file-saved", { id, ...watch.ids[id], filename });
}

function matchWatchedId(filename, ids) {
  const base = String(filename).split(/[/\\]/).pop() || "";
  const extracted = PT.extractWorkId(base);
  if (extracted && ids[extracted]) return extracted;
  for (const id of Object.keys(ids)) {
    const pattern = new RegExp(`(?:^|\\D)${id}(?:\\D|$)`);
    if (pattern.test(base)) return id;
  }
  return "";
}

async function collectFinished() {
  if (!watch) return;
  const items = await chrome.downloads.search({
    state: "complete",
    limit: 200,
    orderBy: ["-startTime"],
  });
  items.forEach(noteDownload);
}

async function downloadPlan(payload) {
  const settings = { ...PT.DEFAULT_SETTINGS, ...(payload.settings || {}) };
  const illustIds = PT.uniqueIds(payload.illustIds || []);
  const novelIds = PT.uniqueIds(payload.novelIds || []);
  if (!illustIds.length && !novelIds.length) return { downloaded: false, saved: [] };

  beginWatch(payload.assignments);
  const artists = payload.artists || [];
  const rootName = payload.rootName || "";
  try {
  if (illustIds.length) {
    emit("job-log", `交给 PPD 下载 ${illustIds.length} 个插画/漫画…`);
    const tabId = await openFreshTab(PT.PIXIV_HOME);
    await pingTab(tabId);
    const preset = await callTab(tabId, { type: "apply-ppd", artists, rootName });
    emit("job-log", `保存到 ${preset.naming}`);
    await callTab(tabId, { type: "crawl-ids", kind: "illusts", ids: illustIds, artists, rootName });
    await callTab(tabId, { type: "wait-ppd", timeoutMs: settings.ppdWaitMs });
    await collectFinished();
    emit("job-log", "插画下载阶段结束。");
  }

  if (novelIds.length) {
    emit("job-log", `交给 PPD 下载 ${novelIds.length} 篇小说…`);
    const tabId = await openFreshTab(PT.PIXIV_NOVEL_HOME);
    await pingTab(tabId);
    if (!illustIds.length) {
      const preset = await callTab(tabId, { type: "apply-ppd", artists, rootName });
      emit("job-log", `保存到 ${preset.naming}`);
    }
    await callTab(tabId, { type: "crawl-ids", kind: "novels", ids: novelIds, artists, rootName });
    await callTab(tabId, { type: "wait-ppd", timeoutMs: settings.ppdWaitMs });
    await collectFinished();
    emit("job-log", "小说下载阶段结束。");
  }
  return { downloaded: true, saved: savedList() };
  } finally {
    watch = null;
  }
}

async function openFreshTab(url) {
  const stored = await chrome.storage.session.get(JOB_TAB_KEY).catch(() => ({}));
  const previousId = stored[JOB_TAB_KEY];
  const tab = await chrome.tabs.create({ url, active: true });
  await chrome.storage.session.set({ [JOB_TAB_KEY]: tab.id }).catch(() => {});
  await waitComplete(tab.id);
  if (previousId && previousId !== tab.id) {
    chrome.tabs.remove(previousId).catch(() => {});
  }
  return tab.id;
}

function waitComplete(tabId) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    }, 20000);
    function onUpdated(id, info) {
      if (id === tabId && info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        setTimeout(resolve, 1200);
      }
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

async function pingTab(tabId) {
  let lastError = null;
  for (let i = 0; i < 20; i += 1) {
    try {
      const res = await callTab(tabId, { type: "ping" });
      if (!res.ppd && i > 8) {
        throw new Error("这个 Pixiv 标签页里没有 Powerful Pixiv Downloader。请安装它，然后刷新该页面。");
      }
      if (res.ppd) return res;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw lastError || new Error("无法连接 Pixiv 页面。");
}

function callTab(tabId, message) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      const err = chrome.runtime.lastError;
      if (err) {
        reject(new Error(err.message));
        return;
      }
      if (!response?.ok) {
        reject(new Error(response?.error || "页面脚本没有返回结果"));
        return;
      }
      resolve(response.result);
    });
  });
}
