var PT = globalThis.PT || (globalThis.PT = {});

// Only one writer may modify a subscription or dispatch downloads at a time.
// Short UI actions fail fast instead of applying stale edits after a batch.
PT.exclusive = function exclusive(task) {
  return navigator.locks.request("pixiv-tracker-writer", { ifAvailable: true }, (lock) => {
    if (!lock) throw new Error("正在更新，请先暂停并等待当前文件处理完毕。");
    return task();
  });
};

PT.readLibrary = async function readLibrary() {
  const keys = chrome.storage.local.getKeys ? await chrome.storage.local.getKeys() : null;
  const data = await chrome.storage.local.get(keys?.filter((key) => key.startsWith("artist:")) ?? null);
  const records = {};
  for (const [key, value] of Object.entries(data)) {
    if (!key.startsWith("artist:")) continue;
    const record = PT.normalizeRecord(value);
    if (key === "artist:" + record.userId) records[record.userId] = record;
  }
  return records;
};

PT.readArtist = async function readArtist(uid) {
  const key = "artist:" + uid;
  const raw = (await chrome.storage.local.get(key))[key];
  return raw && PT.normalizeRecord(raw);
};

PT.saveArtist = async function saveArtist(record) {
  if (!PT.isId(record.userId)) throw new Error("作者 UID 无效。");
  record.revision = crypto.randomUUID();
  return PT.commitChanges({ ["artist:" + record.userId]: record });
};

PT.saveEdit = (original, edit) => PT.exclusive(async () => {
  const current = await PT.readArtist(original.userId);
  if (!current || original.revision !== current.revision) throw new Error("订阅已变化，请重新打开后再操作。");
  await PT.saveArtist(edit(current));
});

// Unpacked updates can leave an older worker running with a newer panel.
// Check before the panel can create an index that the worker cannot read.
PT.PROTOCOL = "library-2/pages-2";
let compatible = false;
PT.checkBackground = async function checkBackground() {
  if (compatible) return;
  const reply = await chrome.runtime.sendMessage({ action: "protocol" });
  if (!reply?.ok || reply.result !== PT.PROTOCOL) {
    throw new Error("扩展后台与页面版本不一致。请在 chrome://extensions 重新加载 Pixiv 跟踪，再刷新 Pixiv 页面并重开侧栏。");
  }
  compatible = true;
};

PT.request = async function request(action, payload = {}) {
  await PT.checkBackground();
  const reply = await chrome.runtime.sendMessage({ action, ...payload });
  if (!reply?.ok) throw new Error(reply?.error || "扩展没有响应，请刷新页面。");
  return reply.result;
};
