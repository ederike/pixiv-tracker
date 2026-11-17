var PT = globalThis.PT || (globalThis.PT = {});

PT.WORK_ID_PATTERNS = [
  /(?:^|[_\-])(\d{6,9})_p\d+/i,
  /_(\d{6,9})_p\d+/i,
  /(?:^|[_\-])(\d{6,9})-\d{4}-\d{2}-\d{2}/,
  /(\d{8,9})-\d{4}-\d{2}-\d{2}/,
];

PT.extractWorkId = function extractWorkId(filename) {
  const name = String(filename || "").split(/[\\/]/).pop() || "";
  if (name === PT.RECORD_FILE) return null;
  for (const re of PT.WORK_ID_PATTERNS) {
    const m = name.match(re);
    if (m && m[1]) return m[1];
  }
  return null;
};

PT.idNum = function idNum(id) {
  const n = Number.parseInt(String(id), 10);
  return Number.isFinite(n) ? n : 0;
};

PT.maxId = function maxId(ids) {
  let max = "";
  let maxN = 0;
  for (const id of ids || []) {
    const n = PT.idNum(id);
    if (n > maxN) {
      maxN = n;
      max = String(id);
    }
  }
  return max;
};

PT.newerThan = function newerThan(id, latestId) {
  if (!latestId) return true;
  return PT.idNum(id) > PT.idNum(latestId);
};

PT.uniqueIds = function uniqueIds(ids) {
  const seen = new Set();
  const out = [];
  for (const raw of ids || []) {
    const id = String(raw || "").trim();
    if (!/^\d{4,9}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  out.sort((a, b) => PT.idNum(a) - PT.idNum(b));
  return out;
};

PT.mergeBucket = function mergeBucket(bucket, extraIds) {
  const ids = PT.uniqueIds([...(bucket?.ids || []), ...(extraIds || [])]);
  const idSet = new Set(ids);
  const pending = PT.uniqueIds(bucket?.pending || []).filter((id) => !idSet.has(id));
  let latestId = bucket?.latestId || "";
  const max = PT.maxId(ids);
  if (PT.idNum(max) > PT.idNum(latestId)) latestId = max;
  const published = {};
  for (const [id, time] of Object.entries(bucket?.published || {})) {
    if (idSet.has(String(id)) && time) published[String(id)] = String(time);
  }
  return {
    latestId,
    ids,
    pending,
    published,
    trackFromId: bucket?.trackFromId || "",
    trackFromPublishAt: bucket?.trackFromPublishAt || "",
  };
};

PT.extractPublishAt = function extractPublishAt(filename) {
  const name = String(filename || "");
  const match = name.match(/(20\d{2}-\d{2}-\d{2})(?:[ T_](\d{2})[:.](\d{2})(?::(\d{2}))?)?/);
  if (!match) return "";
  const clock = match[2] ? `T${match[2]}:${match[3] || "00"}:${match[4] || "00"}` : "T00:00:00";
  return `${match[1]}${clock}+09:00`;
};

PT.notePublished = function notePublished(bucket, times, options = {}) {
  const next = PT.mergeBucket(bucket, bucket?.ids || []);
  const overwrite = options.overwrite === true;
  const onlyExisting = options.onlyExisting !== false;
  for (const [id, time] of Object.entries(times || {})) {
    if (!time) continue;
    if (onlyExisting && !next.ids.includes(String(id))) continue;
    if (!next.published[id] || overwrite) next.published[String(id)] = String(time);
  }
  return next;
};

PT.publishRange = function publishRange(bucket) {
  let earliest = "";
  let latest = "";
  let earliestMs = Infinity;
  let latestMs = -Infinity;
  for (const time of Object.values(bucket?.published || {})) {
    const ms = Date.parse(time);
    if (!Number.isFinite(ms)) continue;
    if (ms < earliestMs) {
      earliestMs = ms;
      earliest = time;
    }
    if (ms > latestMs) {
      latestMs = ms;
      latest = time;
    }
  }
  return { earliest, latest, earliestMs, latestMs };
};

PT.parseUserInput = function parseUserInput(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const userMatch = raw.match(/pixiv\.net\/(?:[a-z]{2}\/)?users\/(\d+)/i);
  if (userMatch) return { userId: userMatch[1] };
  const artwork = raw.match(/pixiv\.net\/(?:[a-z]{2}\/)?artworks\/(\d+)/i);
  if (artwork) return { artworkId: artwork[1] };
  if (/^\d+$/.test(raw)) return { userId: raw };
  return { nick: raw };
};
