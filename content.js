const buttonId = "pixiv-tracker-follow-btn";

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handle(message)
    .then((result) => sendResponse({ ok: true, result }))
    .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
  return true;
});

async function inlineAvatar(user) {
  if (!user?.avatar || String(user.avatar).startsWith("data:")) return user;
  try {
    user.avatar = await Promise.race([
      PT.avatarDataUrl(user.avatar),
      new Promise((resolve) => setTimeout(() => resolve(PT.normalizeAvatar(user.avatar)), 4000)),
    ]);
  } catch {
    user.avatar = PT.normalizeAvatar(user.avatar);
  }
  return user;
}

async function handle(message) {
  switch (message.type) {
    case "ping":
      return { href: location.href, ppd: PT.detectPpd() };
    case "fetch-user":
      return inlineAvatar(await PT.fetchUser(message.userId));
    case "avatar-data":
      return PT.avatarDataUrl(message.url);
    case "fetch-works":
      return PT.fetchUserWorks(message.userId);
    case "fetch-publish":
      return PT.fetchPublishMap(message.userId, message.illustIds, message.novelIds);
    case "search-users": {
      const users = await PT.searchUsers(message.nick);
      return Promise.all(users.map((user) => inlineAvatar(user)));
    }
    case "page-user":
      return { userId: PT.currentPageUserId() };
    case "apply-ppd":
      PT._saveRoot = message.rootName || "";
      PT._pendingArtists = message.artists || [];
      return PT.applyPpdPreset(PT._pendingArtists, PT._saveRoot);
    case "crawl-ids":
      PT._saveRoot = message.rootName || PT._saveRoot || "";
      PT._pendingArtists = message.artists || PT._pendingArtists || [];
      return PT.crawlByIdWithPpd(message.ids || [], message.kind);
    case "wait-ppd":
      return PT.waitPpdFinished(message.timeoutMs || PT.DEFAULT_SETTINGS.ppdWaitMs, (tick) => {
        chrome.runtime.sendMessage({ type: "ppd-tick", tick }).catch(() => {});
      });
    default:
      return { ignored: true };
  }
}

function mountFollowButton() {
  const userId = PT.currentPageUserId();
  const existing = document.getElementById(buttonId);
  if (!userId) {
    existing?.remove();
    return;
  }
  if (existing?.dataset.userId === userId) return;
  existing?.remove();

  const btn = document.createElement("button");
  btn.id = buttonId;
  btn.type = "button";
  btn.dataset.userId = userId;
  btn.textContent = "加入跟踪";
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    btn.textContent = "读取中…";
    try {
      const user = await PT.fetchUser(userId);
      await chrome.runtime.sendMessage({ type: "track-user", user });
      btn.textContent = "已加入跟踪";
    } catch (error) {
      btn.disabled = false;
      btn.textContent = "加入失败";
      btn.title = error.message || String(error);
    }
  });
  document.body.append(btn);
}

function workFromAnchor(anchor) {
  const href = anchor.href || "";
  const artwork = href.match(/\/artworks\/(\d+)/);
  if (artwork) return { id: artwork[1], kind: "illusts" };
  const novel = href.match(/novel\/show\.php\?id=(\d+)/);
  if (novel) return { id: novel[1], kind: "novels" };
  return null;
}

function mountStartButtons() {
  const onUserPage = /\/users\/\d+/.test(location.pathname) && !location.pathname.includes("/bookmarks");
  if (!onUserPage) {
    document.querySelectorAll(".pixiv-tracker-from-here").forEach((button) => button.remove());
    return;
  }
  document.querySelectorAll('a[href*="/artworks/"], a[href*="/novel/show.php"]').forEach((anchor) => {
    const work = workFromAnchor(anchor);
    if (!work || anchor.querySelector(".pixiv-tracker-from-here")) return;
    anchor.classList.add("pixiv-tracker-work");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "pixiv-tracker-from-here";
    button.textContent = "从此项开始跟踪";
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      startFromWork(work, button);
    });
    anchor.append(button);
  });
}

async function startFromWork(work, button) {
  button.disabled = true;
  const previous = button.textContent;
  button.textContent = "设置中…";
  try {
    const userId = PT.currentPageUserId();
    if (!userId) throw new Error("没有找到作者 ID");
    const user = await PT.fetchUser(userId);
    const published = await PT.fetchPublishMap(
      userId,
      work.kind === "novels" ? [] : [work.id],
      work.kind === "novels" ? [work.id] : []
    );
    const publishAt = published.illusts?.[work.id] || published.novels?.[work.id] || "";
    await chrome.runtime.sendMessage({
      type: "track-from-work",
      user,
      work: { id: work.id, kind: work.kind, publishAt },
    });
    button.textContent = "已设为起点";
  } catch (error) {
    button.disabled = false;
    button.textContent = previous;
    button.title = error.message || String(error);
  }
}

try {
  mountFollowButton();
  mountStartButtons();
} catch (error) {
  console.error(error);
}
window.addEventListener("popstate", () => setTimeout(mountFollowButton, 300));
setInterval(() => {
  try {
    mountFollowButton();
    mountStartButtons();
  } catch (error) {
    console.error(error);
  }
}, 2000);
