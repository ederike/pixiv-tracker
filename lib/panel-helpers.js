function exportLibrary() {
  const backup = {
    format: "pixiv-tracker/3",
    settings: state.settings,
    artists: Object.values(state.records).map(PT.portableRecord),
  };
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" }));
  link.download = "pixiv-tracker-" + new Date().toISOString().slice(0, 10) + ".json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

async function importLibrary(file) {
  const data = JSON.parse(await file.text());
  if (!["pixiv-tracker/2", "pixiv-tracker/3"].includes(data.format) || !Array.isArray(data.artists)) throw new Error("请使用跟踪插件导出的 JSON 备份。");
  const incoming = data.artists.map(PT.portableRecord);
  const overlap = incoming.filter((a) => state.records[a.userId]);
  const answer = await dialog("导入订阅备份", `<p>备份含 ${incoming.length} 位作者，其中 ${overlap.length} 位已在本机。默认只添加新作者。不会删除或下载文件。</p>
    <label class="check"><input type="checkbox" id="replace">用备份替换重复作者的范围和历史</label>
    <p class="hint">替换会丢失该作者的本机删除凭据。导入后历史作品仍会跳过。</p>`,
    "导入", () => ({ replace: $("replace").checked }));
  if (!answer) return;
  await PT.exclusive(async () => {
    const existing = await PT.readLibrary();
    const patch = {};
    for (const rec of incoming) {
      if (existing[rec.userId] && !answer.replace) continue;
      rec.revision = crypto.randomUUID();
      patch["artist:" + rec.userId] = rec;
    }
    const limit = data.settings?.firstSyncLimit;
    if (Number.isInteger(limit) && limit >= 0 && limit <= 500) patch.settings = { firstSyncLimit: limit };
    await PT.commitChanges(patch);
  });
  log("备份已导入。");
}

async function inputOwner(folder, explanation) {
  const parsed = await dialog(`核对「${folder}」`, `
    <p class="warn">${esc(explanation)}</p>
    <label>指定作者<input id="manualOwner" type="text" placeholder="主页、UID 或该作者的作品链接"></label>`,
    "核对", () => {
      const input = PT.parseUserInput($("manualOwner").value);
      if (!input) throw new Error("请输入有效的 Pixiv 链接或 UID。");
      return input;
    });
  if (!parsed) return "";
  return parsed.userId || (await PT.request("owner", parsed)).userId;
}

async function restoreFolder(dir, indexEntry, targetUid) {
  const scan = await PT.scanFolder(dir);
  const raw = await PT.readLegacy(dir, PT.RECORD_FILE);
  let uid = scan.uid || targetUid;
  let reason = scan.uid ? "文件名含统一 UID。" : "按所选作者的作品列表核对。";
  let catalog;
  if (targetUid && scan.uid && targetUid !== scan.uid) throw new Error("该文件夹的 UID 属于其他作者。");
  if (!uid) {
    try {
      const result = await PT.identifyAuthor(scan,
        (work) => PT.request("owner", work), (uid) => PT.request("catalog", { uid }));
      uid = result.user.userId;
      catalog = result.catalog;
      reason = result.reason;
      if (result.conflicts.length) throw new Error(reason);
    } catch (error) {
      uid = await inputOwner(dir.name, error.message);
      if (!uid) return;
      catalog = null;
    }
  }
  const user = await PT.request("user", { uid });
  catalog ||= await PT.request("catalog", { uid });
  const current = state.records[uid];
  PT.matchSelectedPages(scan, current);
  const verified = PT.confirmScan(scan, catalog);
  const legacyUid = String(raw?.userId || indexEntry?.userId || "");
  const mismatch = legacyUid && legacyUid !== uid;
  const base = current || PT.normalizeRecord(mismatch ? null : raw, user);
  if (!current) {
    Object.assign(base, { userId: uid, userName: user.userName, avatar: user.avatar });
    if (!mismatch) Object.assign(base, PT.artistPrefs(indexEntry, raw, base));
    if (!indexEntry && !raw && verified.novels.length) base.downloadNovels = true;
    for (const kind of PT.KINDS) {
      const available = new Set(catalog[kind]);
      base[kind].ids = base[kind].ids.filter((id) => available.has(id));
      base[kind].pending = base[kind].pending.filter((id) => available.has(id));
      base[kind].details = {};
    }
  }
  const unknown = [...verified.unknown, ...scan.incomplete.map((g) => `#${g.id} 缺页`)];
  const differences = PT.KINDS.map((kind) => {
    const found = new Set(verified[kind]);
    const missing = base[kind].ids.filter((id) => !found.has(id));
    return `<div class="block"><h3>${labels[kind]} · 识别 ${found.size} 件，历史缺少 ${missing.length} 件</h3>
      <details><summary>已识别作品</summary><p>${verified[kind].join("、") || "无"}</p></details>
      ${missing.length ? `<details><summary>勾选需要重试的缺失作品</summary>
        <div class="missing">${missing.map((id) => `<label class="check"><input type="checkbox" value="${id}" data-retry="${kind}">#${id}</label>`).join("")}</div>
      </details>` : ""}</div>`;
  }).join("");
  const html = `<h3><a href="https://www.pixiv.net/users/${uid}" target="_blank" rel="noopener">${esc(user.userName)} · UID ${uid} ↗</a></h3>
    <p>${esc(reason)}${mismatch ? " 旧 UID 不符，旧订阅不会导入。" : ""}</p>
    ${differences}
    ${unknown.length ? `<details class="warn"><summary>已跳过 ${unknown.length} 项</summary><p>${unknown.slice(0, 30).map(esc).join("<br>")}</p></details>` : ""}
    <select id="restoreMode">
      ${current ? '<option value="merge">只补录，保留历史和范围</option>' : ""}
      <option value="rebuild">重算历史，保留原范围或跟新作</option>
      <option value="lock">重算并只订阅识别到的作品</option>
    </select>
    <p class="hint">仅「重算历史」模式接受重试勾选，仍受范围约束。重算会将其余缺失项排除。只读目录，不删除文件。</p>`;
  const options = await dialog(`恢复 · ${dir.name}`, html, "确认恢复", () => {
    const mode = $("restoreMode").value;
    const retry = {};
    for (const kind of PT.KINDS) {
      retry[kind] = [...document.querySelectorAll(`[data-retry="${kind}"]:checked`)].map((el) => el.value);
      if (retry[kind].length && mode !== "rebuild") throw new Error("要补下勾选的作品，请使用「重算历史」。");
    }
    if (!verified.illusts.length && !verified.novels.length && !base.illusts.ids.length && !base.novels.ids.length) {
      throw new Error("没有可核对的作品，请通过 UID 或作品链接添加。");
    }
    return { mode, retry };
  });
  if (!options) return;
  const next = PT.restoreScanned(base, verified, options);
  await PT.exclusive(async () => {
    const actual = await PT.readArtist(uid);
    if (actual?.revision !== current?.revision) throw new Error("订阅已变化，请重新恢复。");
    await PT.saveArtist(next);
  });
  state.records[uid] = next;
  log(`已恢复 ${user.userName}，跳过 ${unknown.length} 项。`);
}

async function pickFolder(all, uid) {
  const dir = await window.showDirectoryPicker({ mode: "read" });
  if (!all) return restoreFolder(dir, null, uid);
  const index = await PT.readLegacy(dir, PT.INDEX_FILE);
  const errors = [];
  for await (const [name, child] of dir.entries()) {
    if (child.kind !== "directory" || name.startsWith(".")) continue;
    try {
      await restoreFolder(child, index?.artists?.find((a) => a.folder === name));
    } catch (error) {
      errors.push(`${name} · ${error.message}`);
    }
  }
  if (errors.length) log(errors.join("\n"), true);
}

function libraryLabel() {
  if (state.location) return state.location.name + (state.disconnected || state.location.pending ? " · 待连接" : " · 已连接");
  for (const rec of Object.values(state.records)) {
    for (const kind of PT.KINDS) {
      for (const detail of Object.values(rec[kind].details)) {
        const file = Object.values(detail.files).find((f) => f.absolute && f.absolute.includes("/Pixiv/"));
        if (file) return file.absolute.slice(0, file.absolute.lastIndexOf("/Pixiv/") + 6);
      }
    }
  }
  return "Chrome 默认下载目录 / Pixiv";
}

function libraryHint() {
  if (!state.location) return "默认模式的记录保存在这台设备。选择作品库后，文件和订阅索引会一起保存在所选目录。";
  return "作者文件夹直接保存在这里。Chrome 只提供目录名，点「定位目录」可在系统选择器查看路径。换机时连同 pixiv-tracker-library.json 一起复制。";
}

async function selectLibrary() {
  const root = await window.showDirectoryPicker({ id: "pixiv-tracker", mode: "readwrite" });
  if (/^(?:.*_)?UID_\d+$/.test(root.name)) throw new Error("请选择包含所有作者文件夹的上一级目录。");
  log("正在核对作品库索引与目录结构…");
  if (state.location?.pending) {
    await PT.exclusive(() => PT.attachLibrary(root));
    await loadPanel();
    log("原文件夹已连接，选择已同步。");
    return;
  }
  const { data, indexed, files, skipped, missing } = await PT.prepareLibrary(root, state.records, state.settings);
  const artists = Object.values(data.artists);
  const count = artists.reduce((n, a) => n + a.illusts.ids.length + a.novels.ids.length, 0);
  const absent = indexed ? 0 : Object.values(state.records).reduce((total, rec) =>
    total + PT.KINDS.reduce((n, kind) => n + rec[kind].ids.filter((id) =>
      !data.artists[rec.userId]?.[kind].details[id] && !rec[kind].scope.exclude.includes(id)).length, 0), 0);
  const choice = await dialog(indexed ? "连接已有作品库" : "创建作品库", `
    <h3>${esc(root.name)}</h3>
    <p>${indexed ? "已找到随库索引" : "将建立随库索引"} · ${artists.length} 位作者，${count} 件作品。</p>
    ${indexed ? `<p>在目录中找到 ${files} 个已记录的文件。</p>` : ""}
    ${missing ? `<p class="warn">缺少索引中的 ${missing} 个文件。若复制未完成，请取消并补齐后再连接。继续连接将保留保存历史，不会自动补下缺失文件。</p>` : ""}
    ${!indexed && (files || skipped) ? `<p>识别到 ${files} 个规范文件，跳过 ${skipped} 个无法确认的文件。没有订阅记录的作者只选择已识别的作品。</p>` : ""}
    ${!indexed && Object.keys(state.records).length ? `<label class="check"><input type="checkbox" id="carry">沿用当前订阅、排除名单和待下载项</label>
      ${absent ? `<div id="missingChoice" hidden><p class="hint">当前记录中有 ${absent} 件已保存作品未在新库找到。默认排除，以免重下手动删除的作品。迁移时建议先复制文件。</p>
        <label class="check"><input type="checkbox" id="retryMissing">将这些作品按范围重新排队</label></div>` : ""}` : ""}
    <p class="hint">切换后只显示所选库的记录。原库不变。作品库会管理规范文件，取消跟踪时会删除对应的受管文件。</p>`,
    indexed ? "连接" : "创建并连接", () => ({ carry: !!$("carry")?.checked, retry: !!$("retryMissing")?.checked }), () => {
      if ($("missingChoice")) $("carry").onchange = () => { $("missingChoice").hidden = !$("carry").checked; };
    });
  if (!choice) return;
  await PT.exclusive(async () => {
    if (choice.carry) PT.carrySubscriptions(data, await PT.readLibrary(), choice.retry);
    await PT.attachLibrary(root, data);
  });
  state.disconnected = false;
  await loadPanel();
  log(`已连接作品库「${root.name}」，共 ${Object.keys(state.records).length} 位作者。`);
}

async function reloadLibrary() {
  await PT.exclusive(() => PT.syncLibrary({ prompt: true, refresh: true }));
  state.disconnected = false;
  await loadPanel();
  log("文件夹已连接，跟踪选择已同步。");
}

async function locateLibrary(artist) {
  const library = await PT.openLibrary({ prompt: true });
  if (!library) return chrome.downloads.showDefaultFolder();
  let startIn = library.root;
  if (artist) {
    const folder = `${PT.fileArtistName(artist.userName)}_UID_${artist.userId}`;
    const paths = new Set([folder]);
    for (const kind of PT.KINDS) {
      for (const detail of Object.values(artist[kind].details)) {
        for (const file of Object.values(detail.files)) if (file.local) paths.add(file.path.split("/")[0]);
      }
    }
    for (const name of paths) {
      try {
        startIn = await library.root.getDirectoryHandle(name);
        break;
      } catch (error) {
        if (error.name !== "NotFoundError") throw error;
      }
    }
  }
  // This picker is for revealing the system location only. Changing roots
  // requires using the dedicated "选择作品库" flow.
  await window.showDirectoryPicker({ startIn, mode: "read", id: "pixiv-locate" });
  log("仅定位目录，未切换作品库。");
}
