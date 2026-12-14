var PT = globalThis.PT || (globalThis.PT = {});

PT.normalizeAvatar = function normalizeAvatar(url) {
  const text = String(url || "").trim();
  if (!text) return "";
  if (text.startsWith("//")) return `https:${text}`;
  if (text.startsWith("http://i.pximg.net/") || text.startsWith("http://s.pximg.net/")) {
    return `https://${text.slice("http://".length)}`;
  }
  return text;
};

PT.pixivAjax = async function pixivAjax(pathAndQuery) {
  const url = new URL(pathAndQuery, "https://www.pixiv.net");
  if (!url.searchParams.has("lang")) url.searchParams.set("lang", "zh");
  const res = await fetch(url.href, {
    credentials: "include",
    signal: AbortSignal.timeout(30000),
    headers: {
      accept: "application/json",
    },
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error("Pixiv 未登录或拒绝访问，请先在这个标签页登录。");
  }
  if (!res.ok) throw new Error(`Pixiv 请求失败（HTTP ${res.status}）。`);
  const json = await res.json();
  if (json.error) {
    throw new Error(json.message || "Pixiv API 返回错误");
  }
  return json.body;
};

PT.fetchUser = async function fetchUser(userId) {
  if (!PT.isId(userId)) throw new Error("用户 ID 无效。");
  const body = await PT.pixivAjax(`/ajax/user/${userId}?full=1`);
  if (body.userId && String(body.userId) !== String(userId)) throw new Error("用户 ID 不匹配。");
  return {
    userId: String(body.userId || userId),
    userName: body.name || "",
    avatar: PT.normalizeAvatar(body.image || body.imageBig || ""),
    comment: body.comment || "",
  };
};

PT.fetchWorkOwner = async function fetchWorkOwner(kind, id) {
  if (!PT.KINDS.includes(kind) || !PT.isId(id)) throw new Error("作品 ID 无效。");
  const path = kind === "novels" ? "novel" : "illust";
  const body = await PT.pixivAjax(`/ajax/${path}/${id}`);
  if (!PT.isId(body?.userId) || (body.id && String(body.id) !== String(id))) {
    throw new Error(`无法验证作品 ${id} 的作者。`);
  }
  return { userId: String(body.userId), userName: body.userName || "" };
};

PT.fetchPublishTimes = async function fetchPublishTimes(userId, kind, ids, stopped) {
  const list = PT.uniqueIds(ids || []);
  const published = {};
  const category = kind === "illusts" ? "&work_category=illustManga&is_first_page=0" : "";
  const size = 40;
  for (let index = 0; index < list.length; index += size) {
    if (stopped()) break;
    const slice = list.slice(index, index + size);
    const query = slice.map((id) => `ids[]=${encodeURIComponent(id)}`).join("&");
    const body = await PT.pixivAjax(`/ajax/user/${userId}/profile/${kind}?${query}${category}`);
    for (const work of Object.values(body.works || body)) {
      const id = String(work?.id || "");
      if (work?.userId && String(work.userId) !== String(userId)) continue;
      const time = work?.createDate || work?.create_date;
      if (slice.includes(id) && time && PT.publishDay(time)) published[id] = time;
    }
    if (index + size < list.length) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return published;
};

PT.fetchUserWorks = async function fetchUserWorks(userId) {
  const body = await PT.pixivAjax(`/ajax/user/${userId}/profile/all`);
  if (!body || (!body.illusts && !body.manga && !body.novels)) throw new Error("无法读取作者作品列表。");
  const illusts = PT.uniqueIds([
    ...Object.keys(body.illusts || {}),
    ...Object.keys(body.manga || {}),
  ]).reverse();
  const novels = PT.uniqueIds(Object.keys(body.novels || {})).reverse();
  return { illusts, novels };
};

// Keep only metadata and small preview URLs. Full-resolution sources are
// requested by the downloader after the user's page choices are persisted.
const pageCatalog = new Map();

// Some reader URLs carry no usable page marker. Only the paths are needed
// to match those elements, never signed parameters or the image bytes.
function pagePaths(urls) {
  return [...new Set(Object.values(urls || {}).map(PT.pixivImagePath)
    .filter((path) => path && !PT.imageIdentity(path)))];
}

PT.pageMetadata = async function pageMetadata(id, previews = true) {
  const thumb = (urls) => [urls?.small, urls?.thumb_mini, urls?.regular].find((url) =>
    typeof url === "string" && /^https:\/\/[is]\.pximg\.net\//.test(url)) || "";
  let meta = pageCatalog.get(id);
  if (!meta || meta.expires <= Date.now()) {
    const work = await PT.pixivAjax("/ajax/illust/" + id);
    const uid = String(work?.userId || "");
    const count = Number(work?.illustType) === 2 ? 1 : Number(work?.pageCount);
    if (String(work?.id || work?.illustId) !== id || !PT.isId(uid) || !PT.validPageCount(count)) {
      throw new Error("无法核对作品和图片数量。");
    }
    meta = { uid, id, count, title: work.title || work.illustTitle || "",
      userName: work.userName || "", published: work.createDate, thumbs: count === 1 ? [thumb(work.urls)] : [],
      animated: Number(work.illustType) === 2, paths: [pagePaths(work.urls)],
      expires: Date.now() + 5 * 60 * 1000 };
    if (pageCatalog.size >= 40) pageCatalog.delete(pageCatalog.keys().next().value);
    pageCatalog.set(id, meta);
  }
  if (previews && !meta.thumbs.length) {
    try {
      const rows = await PT.pixivAjax("/ajax/illust/" + id + "/pages");
      if (Array.isArray(rows) && rows.length === meta.count) {
        meta.thumbs = rows.map((row) => thumb(row.urls));
        const paths = rows.map((row) => pagePaths(row.urls));
        paths[0].push(...meta.paths[0]);
        meta.paths = paths;
      }
    } catch { /* Page numbers remain usable if previews are unavailable. */ }
  }
  return meta;
};
