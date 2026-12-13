var PT = globalThis.PT || (globalThis.PT = {});

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(selector, timeoutMs = 15000, root = document) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const el = root.querySelector(selector);
    if (el) return el;
    await sleep(150);
  }
  return null;
}

function visible(el) {
  if (!el) return false;
  const st = getComputedStyle(el);
  return st.display !== "none" && st.visibility !== "hidden" && st.opacity !== "0";
}

PT.dismissPpdDialogs = function dismissPpdDialogs() {
  document.querySelectorAll(".xz_msg_box .btn").forEach((btn) => {
    const text = (btn.textContent || "").trim();
    if (!text || /确定|知道了|OK|关闭|好的/.test(text)) {
      btn.click();
    }
  });
};

PT.detectPpd = function detectPpd() {
  return Boolean(
    document.getElementById("rightButtonContainer") ||
      document.getElementById("openSettingsPanelBtn") ||
      document.querySelector(".centerWrap")
  );
};

function formField(name) {
  return document.querySelector(`form.settingForm [name="${name}"], .centerWrap [name="${name}"]`);
}

function setPpdText(name, value) {
  const el = formField(name);
  if (!el) return false;
  if (el.value === value) return true;
  el.focus();
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return el.value === value;
}

function setPpdCheck(name, want) {
  const el = formField(name);
  if (!el || el.type !== "checkbox") return false;
  if (el.checked === want) return true;
  el.checked = want;
  el.dispatchEvent(new Event("click", { bubbles: true }));
  if (el.checked !== want) el.checked = want;
  return el.checked === want;
}

async function setPpdUserAlias(userId, folderName) {
  const wrap = document.querySelector(".setUserNameWrap");
  if (!wrap || !userId || !folderName) return false;
  const existingName = wrap.querySelector(`input[data-nameInput="${userId}"]`);
  if (existingName) {
    if (existingName.value !== folderName) {
      existingName.value = folderName;
      existingName.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return true;
  }
  wrap.querySelector(".showAdd")?.click();
  await sleep(40);
  const uidInput = wrap.querySelector(".addUidInput");
  const nameInput = wrap.querySelector(".addNameInput");
  if (!uidInput || !nameInput) return false;
  uidInput.value = String(userId);
  nameInput.value = folderName;
  wrap.querySelector("button.add")?.click();
  await sleep(60);
  PT.dismissPpdDialogs();
  return true;
}

PT.readPpdNameRule = function readPpdNameRule() {
  const field = formField("userSetName");
  return field && field.value ? field.value.trim() : "";
};

PT.applyPpdPreset = async function applyPpdPreset(artists, rootName) {
  if (!PT.detectPpd()) {
    throw new Error("未检测到 Powerful Pixiv Downloader。请先安装它，然后刷新 Pixiv 页面。");
  }
  const opened = await PT.openPpdPanel();
  if (!opened) throw new Error("打不开 Powerful Pixiv Downloader 的面板。请刷新 Pixiv 页面后再更新。");

  const namingRule = PT.artistNameRule(rootName);
  if (!namingRule) {
    throw new Error("还没有选择 pixiv 下载目录，无法把文件保存进画师文件夹。");
  }
  const namingOk = setPpdText("userSetName", namingRule);
  setPpdText("userSetNameForNovel", PT.NOVEL_NAME_RULE);
  if (!namingOk) {
    throw new Error("没能写入 PPD 的命名规则。请刷新 Pixiv 页面后再更新。");
  }

  let aliasCount = 0;
  for (const artist of artists || []) {
    if (!artist.userId || !artist.folder) continue;
    if (await setPpdUserAlias(artist.userId, artist.folder)) aliasCount += 1;
  }
  setPpdCheck("autoStartDownload", true);
  setPpdCheck("autoStartDownloadForQuickDownload", true);
  PT.dismissPpdDialogs();
  return { naming: namingRule, aliasCount };
};

PT.openPpdPanel = async function openPpdPanel() {
  const panel = document.querySelector(".centerWrap");
  if (panel && visible(panel) && document.getElementById("crawlById")) return true;
  const opener = document.getElementById("openSettingsPanelBtn");
  if (opener) opener.click();
  const btn = await waitFor("#crawlById, #crawlUserList, button[id='startCrawling']", 8000);
  return Boolean(btn);
};

async function fillCurrentInput(value) {
  const wrap = await waitFor(".XZInputWrap", 8000);
  if (!wrap) throw new Error("没有出现 Powerful Pixiv Downloader 的输入框。");
  const field = wrap.querySelector("textarea.XZInput, input.XZInput");
  if (!field) throw new Error("找不到 PPD 输入框。");
  field.focus();
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  field.dispatchEvent(new Event("change", { bubbles: true }));
  await sleep(80);
  const submit = wrap.querySelector("#xzInputSubmitBtn") || wrap.querySelector(".XZInputButton:not(.cancel)");
  if (!submit) throw new Error("找不到 PPD 提交按钮。");
  submit.click();
}

PT.ppdLogText = function ppdLogText() {
  const nodes = document.querySelectorAll("#logWrap, .logWrapFlag");
  return Array.from(nodes)
    .map((n) => n.innerText || "")
    .join("\n");
};

PT.freshLogText = function freshLogText(log, baseline) {
  const text = String(log || "");
  const base = String(baseline || "");
  if (!base) return text;
  if (text.startsWith(base)) return text.slice(base.length);
  const at = text.indexOf(base);
  if (at > 0) return text.slice(0, at);
  return text;
};

PT.ppdFreshStatus = function ppdFreshStatus(fresh) {
  const text = String(fresh || "");
  if (!text) return null;
  if (/停止下载|停止抓取/.test(text)) return "stopped";
  if (/下载完毕|没有文件可以下载/.test(text)) return "complete";
  if (/抓取结果为零|没有符合条件的作品/.test(text)) return "empty";
  return null;
};

PT.waitPpdFinished = async function waitPpdFinished(timeoutMs, onTick, options = {}) {
  if (typeof PT._ppdLogBaseline !== "string") PT._ppdLogBaseline = PT.ppdLogText();
  const startedAt = Date.now();
  const limit = Math.max(0, Number(timeoutMs) || 0);
  while (Date.now() - startedAt < limit) {
    PT.dismissPpdDialogs();
    const log = PT.ppdLogText();
    const fresh = PT.freshLogText(log, PT._ppdLogBaseline);
    const hint = PT.ppdFreshStatus(fresh);
    if (hint) return hint;
    if (onTick) onTick({ elapsed: Date.now() - startedAt, logTail: fresh.slice(-400) });
    await sleep(800);
  }
  if (options.softTimeout) return "pending";
  throw new Error("等待 Powerful Pixiv Downloader 完成超时。");
};

PT.crawlByIdWithPpd = async function crawlByIdWithPpd(ids, kind) {
  if (!ids.length) return "empty";
  if (!PT.detectPpd()) {
    throw new Error("未检测到 Powerful Pixiv Downloader。请安装该扩展并刷新当前 Pixiv 标签页。");
  }

  const wantNovel = kind === "novels";
  const onNovelHome = location.pathname.startsWith("/novel");
  if (wantNovel !== onNovelHome) {
    throw new Error(wantNovel ? "当前不在小说首页，无法抓取小说。" : "当前不在插画首页，无法抓取插画。");
  }

  const opened = await PT.openPpdPanel();
  if (!opened) throw new Error("无法打开 PPD 面板。请确认已刷新 Pixiv 页面。");
  await PT.applyPpdPreset(PT._pendingArtists || [], PT._saveRoot || "");

  const btn = document.getElementById("crawlById");
  if (!btn) throw new Error("找不到 PPD 的「抓取作品列表」按钮。请打开 Pixiv 首页。");
  PT._ppdLogBaseline = PT.ppdLogText();
  btn.click();
  await sleep(250);
  await fillCurrentInput(ids.join("\n"));
  return "started";
};

PT.crawlUserListWithPpd = async function crawlUserListWithPpd(userIds, perUser = -1) {
  if (!userIds.length) return "empty";
  if (!PT.detectPpd()) {
    throw new Error("未检测到 Powerful Pixiv Downloader。请安装该扩展并刷新当前 Pixiv 标签页。");
  }
  const opened = await PT.openPpdPanel();
  if (!opened) throw new Error("无法打开 PPD 面板。");
  const btn = document.getElementById("crawlUserList");
  if (!btn) throw new Error("找不到 PPD 的「抓取用户列表」按钮。请打开 Pixiv 首页。");
  btn.click();
  await sleep(250);
  await fillCurrentInput(userIds.join("\n"));
  await sleep(400);
  await fillCurrentInput(String(perUser));
  return "started";
};
