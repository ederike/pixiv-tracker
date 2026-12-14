var PT = globalThis.PT || (globalThis.PT = {});

PT.isId = (value) => /^[1-9]\d{0,11}$/.test(String(value ?? ""));

// Match the asset itself across Pixiv's resize prefixes, CDN hosts and
// changing query strings. Never use a query parameter to identify a page.
PT.pixivImagePath = function pixivImagePath(url) {
  if (typeof url !== "string") return "";
  const path = url.match(/^(?:https:)?\/\/(?:[\w-]+\.)+pximg\.net(\/[^?#\s]*)/i)?.[1];
  if (!path) return "";
  try {
    return decodeURI(path).replace(/^\/c\/[^/]+\//, "/");
  } catch {
    return "";
  }
};

PT.imageIdentity = function imageIdentity(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const match = name.match(/^([1-9]\d{0,11})(?:[-_][\w-]+?)?_(?:p(\d+)|ugoira\d+)(?=[_.-]|$)/i);
  if (!match) return null;
  return { id: match[1], page: Number(match[2] || 0) };
};

PT.uniqueIds = function uniqueIds(values) {
  if (values != null && typeof values === "string") throw new Error("作品 ID 列表格式有误。");
  const ids = new Set();
  for (const value of values || []) {
    const id = String(value).trim();
    if (PT.isId(id)) ids.add(id);
  }
  return [...ids].sort((a, b) => Number(a) - Number(b));
};

PT.parseUserInput = function parseUserInput(text) {
  const raw = String(text || "").trim();
  if (PT.isId(raw)) return { userId: raw };
  const prefixed = raw.match(/^(pid|illust|novel)[:：\s]+(\d+)$/i);
  if (prefixed && PT.isId(prefixed[2])) {
    return { kind: /^novel$/i.test(prefixed[1]) ? "novels" : "illusts", id: prefixed[2] };
  }
  let url;
  try {
    url = new URL(raw.replace(/^(?=(?:www\.)?pixiv\.net\/)/i, "https://"));
  } catch {
    return null;
  }
  if (!/^(www\.)?pixiv\.net$/i.test(url.hostname)) return null;
  const path = url.pathname.replace(/^\/[a-z]{2}\//i, "/");
  const match = path.match(/^\/(users|artworks)\/(\d+)(?:\/|$)/);
  if (match && PT.isId(match[2])) {
    return match[1] === "users" ? { userId: match[2] } : { kind: "illusts", id: match[2] };
  }
  const novel = path === "/novel/show.php";
  const id = url.searchParams.get(novel ? "id" : "illust_id");
  if (PT.isId(id) && (novel || path === "/member_illust.php")) {
    return { kind: novel ? "novels" : "illusts", id };
  }
  return null;
};

PT.parseWorkList = function parseWorkList(text, kind) {
  const tokens = String(text).trim().split(/[\s,，、;；]+/).filter(Boolean);
  return PT.uniqueIds(tokens.map((token) => {
    if (PT.isId(token)) return token;
    const parsed = PT.parseUserInput(token);
    if (parsed?.kind === kind) return parsed.id;
    throw new Error(`无法识别「${token}」，请填写本类别的作品 ID 或链接。`);
  }));
};

PT.workUrl = (kind, id) => kind === "novels"
  ? `https://www.pixiv.net/novel/show.php?id=${id}`
  : `https://www.pixiv.net/artworks/${id}`;

// Only explicit markers are proof of a work. Other numbers are hints for
// cross-checking against a verified artist's catalog, never a binding by name.
PT.parseWorkFile = function parseWorkFile(filename) {
  const name = String(filename || "").split(/[\\/]/).pop().normalize("NFKC");
  const kind = /\.(txt|epub|pdf|html?)$/i.test(name) ? "novels" : "illusts";
  if (kind === "illusts" && !/\.(jpe?g|png|webp|gif|avif|bmp|jxl|zip|webm|mp4|apng)$/i.test(name)) return null;
  const stem = name.replace(/\.[^.]+$/, "");
  const markers = [
    /(?:^|\D)([1-9]\d{0,11})[_ -]p\d+(?!\d)/ig,
    /(?:^|[^a-z])(?:pid|illust(?:[_ -]?id)?|artworks?|novel(?:[_ -]?id)?|作品ID)[#_:= -]*([1-9]\d{0,11})(?!\d)/ig,
    /(?:^|[^\d])([1-9]\d{5,11})-20\d\d-\d\d-\d\d(?!\d)/g,
  ];
  const explicit = PT.uniqueIds(markers.flatMap((re) => [...stem.matchAll(re)].map((m) => m[1])));
  if (explicit.length === 1) return { kind, id: explicit[0], candidates: [] };
  const plain = [...stem.matchAll(/\d+/g)].map((m) => m[0]).filter((id) =>
    id.length >= 6 && !/^(?:19|20)\d\d(?:0[1-9]|1[012])(?:0[1-9]|[12]\d|3[01])$/.test(id)
  );
  return { kind, id: "", candidates: explicit.length ? explicit : PT.uniqueIds(plain) };
};

// Keep names readable on macOS and Windows. The numeric UID remains the identity.
PT.fileArtistName = function fileArtistName(value) {
  const cleaned = String(value || "").normalize("NFC")
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*\u202a-\u202e\u2066-\u2069]+/g, "_")
    .replace(/\s+/g, " ").replace(/^[ .]+/, "");
  return [...cleaned].slice(0, 32).join("").replace(/[ .]+$/, "") || "未命名";
};

PT.downloadPath = function downloadPath({ kind, id, uid, userName, page, count, date, batch, ext, legacy = false }) {
  const label = kind === "novels" ? "novel" : "illust";
  const pageNo = String(page).padStart(3, "0");
  const name = PT.fileArtistName(userName);
  const path = legacy
    ? `Pixiv/UID_${uid}/${label}_${id}_uid_${uid}_p${pageNo}of${count}_${date}_b${batch}.${ext}`
    : `Pixiv/${name}_UID_${uid}/${date}_${label}_${id}_${name}_uid_${uid}_p${pageNo}of${count}_b${batch}.${ext}`;
  const parsed = PT.parseDownloadName(path);
  if (!parsed || parsed.uid !== uid || parsed.kind !== kind || parsed.id !== id) throw new Error("文件名参数无效。");
  return path;
};

PT.parseDownloadName = function parseDownloadName(filename) {
  const name = String(filename).split(/[\\/]/).pop().normalize("NFC").replace(/ \(\d+\)(?=\.[^.]+$)/, "");
  const modern = name.match(/^(\d{4}-\d{2}-\d{2})_(illust|novel)_(\d+)_(.+)_uid_(\d+)_p(\d{3,})of(\d+)_b(\d{14})\.(\w+)$/);
  const legacy = !modern && name.match(/^(illust|novel)_(\d+)_uid_(\d+)_p(\d{3,})of(\d+)_(\d{4}-\d{2}-\d{2})_b(\d{14})\.(\w+)$/);
  if (!modern && !legacy) return null;
  const [, date, label, id, userName, uid, page, count, batch, ext] = modern ||
    [null, legacy[6], legacy[1], legacy[2], "", legacy[3], legacy[4], legacy[5], legacy[7], legacy[8]];
  if (!PT.isId(id) || !PT.isId(uid) || Number(page) >= Number(count) || Number(count) > 10000 ||
      !/^(jpg|jpeg|png|webp|gif|zip|avif|txt)$/.test(ext) ||
      (label === "novel") !== (ext === "txt") || PT.publishDay(date) !== date) return null;
  return { kind: label === "novel" ? "novels" : "illusts", id, uid, page: Number(page), count: Number(count),
    date, batch, ext, ...(userName ? { userName } : {}) };
};
