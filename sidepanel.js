const $ = (id) => document.getElementById(id);
const labels = PT.LABELS;
const flags = PT.FLAGS;
const accessTab = location.hash === "#access";
if (accessTab) {
  document.body.classList.add("access-tab");
  document.title = "作品库授权 · Pixiv 跟踪";
}
const state = {
  records: {},
  location: null,
  disconnected: false,
  accessIssue: "",
  busy: false,
  progress: null,
  settings: { ...PT.DEFAULT_SETTINGS },
};
function esc(text) {
  return String(text ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function log(message, warning = false) {
  const stamp = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  $("status").textContent = message;
  $("status").className = warning ? "warn" : "";
  $("status").title = message;
  $("log").textContent = `[${stamp}] ${message}\n${$("log").textContent}`.slice(0, 12000);
  if (warning) $("activity").open = true;
}

function enabledKinds(artist) {
  return PT.KINDS.filter((kind) => artist[flags[kind]]);
}

function scopeText(bucket) {
  const { mode, ranges, ids, fromId, exclude } = bucket.scope;
  const parts = [];
  if (mode === "new") parts.push(bucket.startId ? `跟新作 ≥ #${bucket.startId}` : "跟新作");
  if (mode === "from") parts.push(`从 #${fromId} 起`);
  if (ranges.length) parts.push(ranges.length === 1 ? `${ranges[0].start} 至 ${ranges[0].end}` : `${ranges.length} 段日期`);
  if (ids.length) parts.push(`指定 ${ids.length} 件`);
  if (!parts.length) parts.push("自选为空");
  if (exclude.length) parts.push(`忽略 ${exclude.length}`);
  return parts.join(" · ");
}

function dialog(title, html, confirm, read = () => true, setup) {
  const modal = $("modal");
  $("modalTitle").textContent = title;
  $("modalContent").innerHTML = html;
  $("modalError").textContent = "";
  $("confirm").textContent = confirm;
  $("confirm").disabled = false;
  $("cancel").hidden = !confirm;
  if (!confirm) $("confirm").textContent = "知道了";
  return new Promise((resolve) => {
    let result = null;
    modal.onclose = () => resolve(result);
    modal.oncancel = (event) => { if (modal.inert) event.preventDefault(); };
    $("cancel").onclick = () => modal.close();
    $("modalForm").onsubmit = async (event) => {
      event.preventDefault();
      if (modal.inert) return;
      const label = $("confirm").textContent;
      try {
        const value = read();
        if (value instanceof Promise) {
          modal.inert = true;
          $("confirm").textContent = "正在保存…";
          result = await value;
        } else result = value;
        modal.close();
      } catch (error) {
        $("modalError").textContent = error.message;
      } finally {
        modal.inert = false;
        $("confirm").textContent = label;
      }
    };
    setup?.();
    modal.showModal();
    $("modalContent").scrollTop = 0;
  });
}

function inProgress() {
  return ["checking", "downloading"].includes(state.progress?.stage);
}

function renderProgress() {
  const job = state.progress;
  $("stopBtn").hidden = !inProgress();
  $("updateBtn").disabled = state.busy || inProgress();
  $("progress").hidden = !job;
  const showImages = job?.imageTotal > 0;
  $("imageProgress").hidden = $("imageLabel").hidden = !showImages;
  if (showImages) {
    $("imageLabel").textContent = `本轮图片 · 已保存 ${job.imageSaved}/${job.imageTotal} 张`;
    $("imageProgress").max = job.imageTotal;
    $("imageProgress").value = job.imageSaved;
  }
  $("issues").hidden = !job?.errors?.length;
  $("errors").textContent = job?.errors?.join("\n") || "";
  if (!job) {
    $("progressLabel").textContent = "按订阅范围直接下载，排除项始终跳过";
    return;
  }
  const checked = `已检查 ${job.checked}/${job.artistCount} 位作者`;
  const completed = job.saved + job.failed;
  const checking = job.stage === "checking";
  const phases = { checking: "检查中", downloading: "下载中", complete: "已完成", warning: "有异常", paused: "已暂停" };
  const date = new Date(job.started).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  $("progressLabel").textContent = `${phases[job.stage]} · ${checked}${checking ? "" :
    ` · 已处理 ${completed}/${job.total} 件 · 成功 ${job.saved} · 失败 ${job.failed}`}\n${job.current || date}`;
  $("progress").max = (checking ? job.artistCount : job.total) || 1;
  $("progress").value = checking ? job.checked : job.total ? completed : job.stage === "complete" ? 1 : 0;
}

const bulkActions = [
  ["selectAll", "enabled", ""],
  ["selectIllusts", "downloadIllusts", "图片"],
  ["selectNovels", "downloadNovels", "小说"],
];

function filteredArtists() {
  const query = $("filterInput").value.trim().toLowerCase();
  return Object.values(state.records).filter((a) => `${a.userName} ${a.userId}`.toLowerCase().includes(query));
}

// Artist records are replaced after every storage write. Reuse counts for
// unchanged artists while filtering or downloading another artist's work.
const imageCounts = new WeakMap();
function imageSummary(bucket) {
  if (!imageCounts.has(bucket)) imageCounts.set(bucket, PT.imageStats(bucket));
  return imageCounts.get(bucket);
}

function imageText({ selected, saved, pending, cleanup, unknown }) {
  const parts = [`已选 ${selected} 张`, `已存 ${saved} 张`, `待下 ${pending} 张`];
  if (cleanup) parts.push(`待清理 ${cleanup} 张`);
  if (unknown) parts.push(`${unknown} 件张数待查`);
  return parts.join(" · ");
}

function renderAccess(connect) {
  const pending = !!state.location?.pending;
  $("folderAccess").hidden = !accessTab && (!state.location || !connect);
  if ($("folderAccess").hidden) return;
  $("accessLink").hidden = accessTab;
  $("closeAccess").hidden = !accessTab;
  $("connectFolder").hidden = $("pickOriginal").hidden = !connect || !state.location;
  $("connectFolder").disabled = $("pickOriginal").disabled = state.busy || inProgress();
  $("folderStatus").textContent = pending ? "选择已保存在本机" : "暂时无法访问文件夹";
  const name = state.location?.name;
  $("folderMessage").textContent = (accessTab ?
    `点「连接文件夹」，允许扩展读写「${name}」。如果 Chrome 提供「每次访问都允许」，请选择该项以减少重复授权。` :
    `要记住「${name}」的读写权限，请打开「长期授权」，在 Chrome 提示中选择「每次访问都允许」（如有）。`) +
    (pending ? "连接后会同步选择并删除仍被取消的文件。" : "");
  if (accessTab && state.accessIssue) {
    $("folderStatus").textContent = "作品库未能同步";
    $("folderMessage").textContent = state.accessIssue;
  } else if (accessTab && state.location && (state.busy || inProgress())) {
    $("folderStatus").textContent = "正在检查作品库";
    $("folderMessage").textContent = "请等待当前操作完成。";
  } else if (accessTab && (!state.location || !connect)) {
    $("folderStatus").textContent = state.location ? `「${name}」当前可读写` : "尚未选择作品库";
    $("folderMessage").textContent = state.location ?
      "当前无需重新授权。扩展无法判断授权期限。如果以后再次提示，请在此页连接并选择「每次访问都允许」（如有）。" :
      "请先在扩展侧栏的设置中选择作品库。";
  }
}

function render() {
  const connect = state.disconnected || !!state.location?.pending;
  renderAccess(connect);
  if (accessTab) return;
  $("rootLabel").textContent = libraryLabel();
  $("rootHint").textContent = libraryHint();
  $("chooseLibrary").textContent = state.location ? "更换作品库" : "选择作品库";
  $("reloadLibrary").hidden = !state.location;
  $("reloadLibrary").textContent = connect ? "连接文件夹" : "重新载入";
  const artists = Object.values(state.records);
  const buckets = artists.flatMap((a) => [a.illusts, a.novels]);
  const count = (fn) => buckets.reduce((sum, bucket) => sum + fn(bucket), 0);
  const stats = [["作者", artists.length], ["已存作品", count((b) => b.ids.length)],
    ["待下作品", count((b) => b.pending.length)], ["排除作品", count((b) => b.scope.exclude.length)]];
  $("stats").innerHTML = stats.map(([name, n]) => `<div><b>${n}</b><small>${name}</small></div>`).join("");
  const total = { selected: 0, saved: 0, pending: 0, cleanup: 0, unknown: 0 };
  for (const artist of artists) {
    const summary = imageSummary(artist.illusts);
    for (const key of Object.keys(total)) total[key] += summary[key];
  }
  $("imageStats").textContent = imageText(total);
  const filtered = filteredArtists();
  $("counts").textContent = `${artists.filter((a) => a.enabled).length} 位启用 · 显示 ${filtered.length} 位`;
  for (const [id, flag, name] of bulkActions) {
    $(id).textContent = (filtered.length && filtered.every((a) => a[flag]) ? "全不选" : "全选") + name;
  }
  const list = $("list");
  list.replaceChildren();
  if (!filtered.length) {
    list.innerHTML = `<p class="empty hint">${artists.length ? "没有匹配的作者" : "在 Pixiv 作者主页点「跟踪作者」，或将鼠标移到作品上点加号自选。"}</p>`;
  }
  for (const rec of filtered) {
    const card = document.createElement("article");
    card.className = "card";
    card.dataset.uid = rec.userId;
    const avatar = /^https:\/\/[is]\.pximg\.net\//.test(rec.avatar) ?
      `<img src="${esc(rec.avatar)}" alt="">` : esc([...rec.userName][0] || "P");
    const checkbox = (key, title) => `<label><input type="checkbox" data-flag="${key}" title="仅暂停或恢复更新，不删除作品" aria-label="${title || "启用作者更新"}" ${rec[key] ? "checked" : ""}>${title}</label>`;
    const pending = rec.illusts.pending.length + rec.novels.pending.length;
    card.innerHTML = `
      <div class="card-head">
        ${checkbox("enabled", "")}
        <div class="avatar">${avatar}</div>
        <div class="identity">
          <h3><a href="https://www.pixiv.net/users/${rec.userId}" target="_blank" rel="noopener">${esc(rec.userName || rec.userId)} ↗</a></h3>
          <div class="hint">UID ${rec.userId}</div>
        </div>
        <small class="${pending ? "warn" : rec.enabled ? "ok" : ""}">${!rec.enabled ? "已暂停" : pending ? pending + " 件待下载" : "跟踪中"}</small>
      </div>
      <div class="flags">${checkbox("downloadIllusts", "图片")}${checkbox("downloadNovels", "小说")}</div>
      <div class="scope-summary">${enabledKinds(rec).map((kind) => {
        const bucket = rec[kind];
        return `<div><span>${labels[kind]}</span>${esc(scopeText(bucket))}<br>
          <small>已存 ${bucket.ids.length} 件${bucket.latestId ? " · 最新 #" + bucket.latestId : ""}</small>
          ${kind === "illusts" ? `<small class="image-count">${imageText(imageSummary(bucket))}</small>` : ""}</div>`;
      }).join("") || "未选择作品类型"}</div>
      <div class="toolbar">
        <button data-action="scope">跟踪范围</button>
        <button data-action="works">作品管理</button>
        <button data-action="folder">打开目录</button>
      </div>
      <div class="tools">
        <button class="quiet" data-action="rebuild">从文件夹重算</button>
        <button class="quiet danger" data-action="clear">取消跟踪</button>
      </div>`;
    list.append(card);
  }
  document.querySelectorAll("main button:not(#stopBtn), main input:not(#filterInput), .topline button")
    .forEach((el) => { el.disabled = state.busy || inProgress(); });
  renderProgress();
}

async function run(task) {
  if (state.busy) return;
  state.busy = true;
  state.accessIssue = "";
  try {
    await PT.checkBackground();
    await task();
  } catch (error) {
    if (PT.accessError(error)) state.disconnected = true;
    else if (accessTab && error.name !== "AbortError") state.accessIssue = error.message;
    if (error.name !== "AbortError") log(error.message, true);
  } finally {
    state.busy = false;
    render();
  }
}

async function selectWork(rec) {
  const rows = [];
  for (const kind of PT.KINDS) {
    const b = rec[kind];
    const ids = PT.uniqueIds([...b.ids, ...b.pending, ...b.scope.ids, ...b.scope.exclude,
      ...Object.keys(b.details), ...Object.keys(b.pages || {})]);
    for (const id of ids.reverse()) {
      const detail = b.details[id];
      const excluded = b.scope.exclude.includes(id);
      const saved = b.ids.includes(id);
      const files = Object.values(detail?.files || {});
      const pages = kind === "illusts" ? PT.pageState(b, id) : null;
      const byPage = pages && pages.count !== 1;
      const mark = excluded && files.length ? "待清理" : excluded ? "已排除" : saved ? "已保存" : b.pending.includes(id) ? "待下载" : "已选";
      rows.push(`<section class="block" data-kind="${kind}" data-id="${id}">
        <div class="inline">${workLink(kind, id)}<small>${labels[kind]} · ${mark}${pages?.partial ? " · 部分选图" : ""}</small></div>
        <div>${esc(detail?.title)} <small>${esc(PT.publishDay(b.published[id]))}</small></div>
        ${pages?.count ? `<small>已选 ${pages.selected.length}/${pages.count} 张 · 已存 ${pages.saved.length} 张 · 待下 ${pages.pending.length} 张</small>` : ""}
        ${pages?.cleanup.length ? `<small class="warn">待清理 ${pages.cleanup.length} 张</small>` : ""}
        <div class="toolbar">
          ${byPage ? `<a href="${PT.workUrl(kind, id)}" target="_blank" rel="noopener">打开作品选图 ↗</a>` : ""}
          ${excluded ? '<button type="button" data-choice="want">恢复选择</button>' : ""}
          ${!excluded || files.length ? `<button type="button" class="danger" data-choice="cancel">${excluded ? "重试清理" : pages?.count > 1 ? "取消整件" : saved || files.length ? "取消跟踪并删除" : "取消跟踪"}</button>` : ""}
        </div>
      </section>`);
    }
  }
  let selection;
  await dialog(`作品管理 · ${rec.userName}`, rows.length ?
    `<input type="search" id="workFilter" placeholder="筛选 ID、标题、状态">${rows.join("")}` :
    '<p>还没有作品记录。可以先设置范围或在 Pixiv 页面上选择作品。</p>', "", () => true, () => {
    if (!$("workFilter")) return;
    const filter = () => {
      const query = $("workFilter").value.toLowerCase();
      $("modalContent").querySelectorAll(".block").forEach((row) => {
        row.hidden = !row.textContent.toLowerCase().includes(query);
      });
    };
    $("workFilter").oninput = filter;
    const actions = $("modalContent").querySelectorAll("[data-choice]");
    actions.forEach((btn) => {
      btn.onclick = async () => {
        const { kind, id } = btn.closest("section").dataset;
        const choice = btn.dataset.choice;
        const count = Object.keys(rec[kind].details[id]?.files || {}).length;
        if (choice === "cancel" && count > 1 && !confirm(`取消整件 #${id} 并删除 ${count} 个受管文件？`)) return;
        selection = { kind, id, choice };
        $("modal").close();
      };
    });
  });
  return selection;
}

async function workManager(rec) {
  const selection = await selectWork(rec);
  if (!selection) return;
  const { id, kind, choice } = selection;
  const result = await PT.request("work", { uid: rec.userId, id, kind, choice, revision: rec.revision });
  if (result?.deferred) return log("选择已保存在本机，连接文件夹后同步。");
  if (result?.unmanaged) return log("已取消，旧文件尚未接管，请选择对应作品库。", true);
  log(`#${id} ${choice === "cancel" ? "已取消跟踪" : "已恢复选择"}。`);
}

async function openFolder(rec) {
  if (state.location) return locateLibrary(rec);
  for (const kind of PT.KINDS) {
    for (const detail of Object.values(rec[kind].details).reverse()) {
      const file = Object.values(detail.files).find((f) => f.complete);
      if (!file) continue;
      const [item] = await chrome.downloads.search({ id: file.downloadId });
      if (item?.exists && item.byExtensionId === chrome.runtime.id && item.filename.replaceAll("\\", "/") === file.absolute) {
        chrome.downloads.show(file.downloadId);
        return;
      }
    }
  }
  chrome.downloads.showDefaultFolder();
  log("没有可定位的本机下载记录，已打开默认下载目录。");
}

async function clearArtist(rec) {
  const files = PT.trackedFiles(rec).reduce((sum, item) => sum + item.count, 0);
  if (!await dialog("取消作者跟踪", `<p>取消跟踪「${esc(rec.userName)}」，并删除 ${files} 个受管文件及该作者的订阅记录。此操作不可撤销。</p>
    <p class="hint">如需暂时停止下载，请取消作者旁的勾选。</p>`, "取消跟踪并删除")) return;
  const result = await PT.request("unfollow", { uid: rec.userId, revision: rec.revision });
  log(result?.unmanaged ? "已取消，未接管的旧文件未删除。" : "已取消作者跟踪。", !!result?.unmanaged);
}

async function editSettings() {
  let action;
  const limit = await dialog("下载设置", `
    <section class="stack">
      <h3>本地作品库</h3>
      <code>${esc(libraryLabel())}</code>
      <p class="hint">${esc(libraryHint())}</p>
      <div class="toolbar">
        <button type="button" data-library="choose">${state.location ? "更换作品库" : "选择作品库"}</button>
        <button type="button" data-library="locate">定位目录</button>
        ${state.location ? '<button type="button" data-library="reload">连接文件夹</button><a href="sidepanel.html#access" target="_blank" rel="noopener">长期授权 ↗</a><button type="button" data-library="default">切回默认目录</button>' : ""}
      </div>
    </section>
    <label>首次跟新作，每类取最近多少件
    <input type="number" min="0" max="500" id="firstSyncLimit" required value="${state.settings.firstSyncLimit}"></label>
    <p class="hint">0 表示全部。已固定的起点和自选范围不受影响。</p>
    <div class="block"><h3>统一文件名</h3><code>画师名_UID_123/2025-04-09_illust_987_画师名_uid_123_p000of3_b20260101083000.jpg</code>
    <p class="hint">发布日期、类型、作品 ID、作者名和 UID、页码及总页数、批次。</p></div>`,
    "保存", () => Number($("firstSyncLimit").value), () => {
      document.querySelectorAll("[data-library]").forEach((button) => {
        button.onclick = () => { action = button.dataset.library; $("modal").close(); };
      });
    });
  if (action === "choose") return selectLibrary();
  if (action === "locate") return locateLibrary();
  if (action === "reload") return reloadLibrary();
  if (action === "default") {
    if (await dialog("切回默认目录", "<p>恢复本机默认目录原有的订阅。当前作品库及其文件会保留。</p>", "切换")) {
      await PT.exclusive(PT.useDefaultLibrary);
      await loadPanel();
    }
    return;
  }
  if (limit !== null) await PT.exclusive(() => PT.commitChanges({ settings: { firstSyncLimit: limit } }));
}

$("settingsToggle").onclick = () => run(editSettings);
$("chooseLibrary").onclick = () => run(selectLibrary);
$("locateLibrary").onclick = () => run(() => locateLibrary());
$("connectFolder").onclick = $("reloadLibrary").onclick = () => run(reloadLibrary);
$("closeAccess").onclick = () => window.close();
$("pickOriginal").onclick = () => run(selectLibrary);
$("helpOpen").onclick = () => run(() => dialog("使用说明", `
  <p>登录 Pixiv 后，在设置中选择作品库。迁移时复制整库及索引，新设备重新选择这个目录即可。</p>
  <p>移到卡片上，点击标题旁的加号自选、旗帜设起点、减号排除。作者名旁的小人图标可订阅作者。</p>
  <p>打开 Pixiv 作品详情，点图片旁的「跟踪第 N 张」，或用「选图」批量选择。第 1 张对应文件的 p000。保存后会删除取消选择的受管图片，下次更新只下载勾选且未保存的图片。</p>
  <p>点已选作品的删除图标会立即取消跟踪并删除所有受管页，后续不再下载。取消作者或缩小范围时会先确认。取消勾选仅暂停更新。</p>
  <p>一键更新按范围下载，失败页留待重试。导出 JSON 可备份订阅，换设备时请一并复制作品库。</p>`, ""));
$("updateBtn").onclick = () => run(async () => {
  try {
    // Only a foreground click can ask Chrome to restore folder access.
    if (state.location) await PT.exclusive(() => PT.syncLibrary({ prompt: true }));
    state.disconnected = false;
    await PT.request("update");
  } finally {
    if (inProgress()) await PT.request("status");
  }
});
$("stopBtn").onclick = () => PT.request("stop").then(() => log("正在暂停，保留未完成的任务。")).catch((e) => log(e.message, true));
$("export").onclick = exportLibrary;
$("import").onclick = () => $("backup").click();
$("backup").onchange = (event) => {
  const file = event.target.files[0];
  if (file) run(() => importLibrary(file));
  event.target.value = "";
};
$("rescanBtn").onclick = () => run(() => pickFolder(true));
$("restoreOneBtn").onclick = () => run(() => pickFolder(false));
$("addForm").onsubmit = (event) => {
  event.preventDefault();
  run(async () => {
    const parsed = PT.parseUserInput($("addInput").value);
    if (!parsed) throw new Error("请填 UID、Pixiv 链接或 PID:作品编号。不能按昵称确定作者。");
    const result = await PT.request("subscribe", parsed.userId ? { uid: parsed.userId } : parsed);
    $("addInput").value = "";
    log(`已添加 ${result.name} · ${parsed.id ? "作品 #" + parsed.id : "UID " + result.uid}`);
  });
};
$("filterInput").oninput = render;
for (const [id, flag] of bulkActions) {
  $(id).onclick = () => run(() => PT.exclusive(async () => {
    const filtered = filteredArtists();
    const next = !filtered.every((a) => a[flag]);
    const records = await PT.readLibrary();
    const patch = {};
    for (const rec of filtered) {
      if (records[rec.userId]) patch["artist:" + rec.userId] = { ...records[rec.userId], [flag]: next, revision: crypto.randomUUID() };
    }
    await PT.commitChanges(patch);
  }));
}
$("list").onchange = (event) => {
  const { checked, dataset } = event.target;
  const rec = state.records[event.target.closest("article").dataset.uid];
  run(() => PT.saveEdit(rec, (current) => ({ ...current, [dataset.flag]: checked })));
};
$("list").onclick = (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  const rec = state.records[button.closest("article").dataset.uid];
  const actions = {
    scope: editScopes, works: workManager, clear: clearArtist,
    rebuild: (artist) => pickFolder(false, artist.userId), folder: openFolder,
  };
  run(() => actions[button.dataset.action](rec));
};

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  let redraw = false;
  for (const [key, change] of Object.entries(changes)) {
    if (key === "progress") {
      const active = inProgress();
      state.progress = change.newValue;
      if (active !== inProgress()) redraw = true;
    } else if (key === "libraryLocation") {
      state.location = change.newValue;
      state.disconnected = false;
      state.accessIssue = "";
      redraw = true;
    } else if (key === "settings") {
      state.settings = { ...PT.DEFAULT_SETTINGS, ...change.newValue };
    } else if (key.startsWith("artist:")) {
      if (change.newValue) state.records[key.slice(7)] = PT.normalizeRecord(change.newValue);
      else delete state.records[key.slice(7)];
      redraw = true;
    }
  }
  if (redraw) render();
  else renderProgress();
});

async function loadPanel() {
  const { settings, progress, libraryLocation } = await chrome.storage.local.get(["settings", "progress", "libraryLocation"]);
  state.location = libraryLocation || null;
  state.settings = { ...PT.DEFAULT_SETTINGS, ...settings };
  state.progress = progress;
  state.records = await PT.readLibrary();
}

async function restoreAccess() {
  if (!state.location || inProgress()) return;
  try {
    await PT.exclusive(() => PT.syncLibrary({ refresh: true }));
    state.disconnected = false;
  } catch (error) {
    state.disconnected = PT.accessError(error);
    if (!state.disconnected) {
      state.accessIssue = error.message;
      $("library").open = true;
      if (!accessTab) log(error.message, true);
    }
  }
}

window.addEventListener("focus", () => {
  if (state.disconnected || state.location?.pending) run(restoreAccess);
});
run(async () => {
  await PT.request("status");
  await loadPanel();
  await restoreAccess();
});
