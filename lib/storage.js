var PT = globalThis.PT || (globalThis.PT = {});

PT.storageGet = async function storageGet(keys) {
  return chrome.storage.local.get(keys);
};

PT.storageSet = async function storageSet(obj) {
  return chrome.storage.local.set(obj);
};

PT.loadState = async function loadState() {
  const data = await PT.storageGet(["artists", "settings", "job", "records", "rootLabel"]);
  return {
    artists: Array.isArray(data.artists) ? data.artists : [],
    settings: { ...PT.DEFAULT_SETTINGS, ...(data.settings || {}) },
    job: data.job || { status: "idle", logs: [] },
    records: data.records && typeof data.records === "object" ? data.records : {},
    rootLabel: data.rootLabel || "",
  };
};

PT.saveArtists = async function saveArtists(artists) {
  await PT.storageSet({ artists });
};

PT.saveSettings = async function saveSettings(settings) {
  await PT.storageSet({ settings: { ...PT.DEFAULT_SETTINGS, ...settings } });
};

PT.saveRecords = async function saveRecords(records) {
  await PT.storageSet({ records });
};

PT.saveJob = async function saveJob(job) {
  await PT.storageSet({ job });
};

PT.uid = function uid() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
};
