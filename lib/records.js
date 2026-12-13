var PT = globalThis.PT || (globalThis.PT = {});

PT.artistPrefs = function artistPrefs(...sources) {
  const prefs = {};
  for (const key of ["enabled", "downloadIllusts", "downloadNovels"]) {
    const source = sources.find((item) => typeof item?.[key] === "boolean");
    prefs[key] = source ? source[key] : key !== "downloadNovels";
  }
  return prefs;
};

PT.publishDay = function publishDay(time) {
  const ms = Date.parse(time || "");
  if (!Number.isFinite(ms)) return "";
  return new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
};

function validDay(day) {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && PT.publishDay(day) === day;
}

// Only the UI is one-based. File names, selection lists and receipts all use
// Pixiv's zero-based page number. A work may intentionally contain gaps.
PT.validPageCount = (count) => Number.isInteger(count) && count > 0 && count <= 10000;
PT.pageNumbers = function pageNumbers(list, count) {
  if (!PT.validPageCount(count) || !Array.isArray(list) ||
      list.some((p) => !Number.isInteger(p) || p < 0 || p >= count)) {
    throw new Error("图片编号超出作品范围，请重新打开选图。");
  }
  return [...new Set(list)].sort((a, b) => a - b);
};

PT.parsePageRanges = function parsePageRanges(text, count) {
  const pages = new Set();
  const compact = String(text).normalize("NFKC").trim().replace(/\s*[-–—~至]\s*/g, "-");
  for (const item of compact.split(/[\s,、;]+/).filter(Boolean)) {
    const match = item.match(/^(\d+)(?:-(\d+))?$/);
    if (!match) throw new Error("请填写图片编号，例如 1, 3-5, 27。");
    const start = Number(match[1]), end = Number(match[2] || match[1]);
    if (!PT.validPageCount(count) || start < 1 || start > end || end > count) {
      throw new Error(`编号须在 1 到 ${count} 之间，起点不能大于终点。`);
    }
    for (let p = start - 1; p < end; p++) pages.add(p);
  }
  return PT.pageNumbers([...pages], count);
};

PT.formatPageRanges = function formatPageRanges(pages) {
  const numbers = [...new Set(pages)].sort((a, b) => a - b);
  const ranges = [];
  for (let i = 0; i < numbers.length; i++) {
    const start = numbers[i] + 1;
    while (numbers[i + 1] === numbers[i] + 1) i++;
    const end = numbers[i] + 1;
    ranges.push(start === end ? String(start) : `${start}-${end}`);
  }
  return ranges.join(", ");
};

PT.normalizeScope = function normalizeScope(scope = {}) {
  const mode = scope.mode ?? "new";
  if (!["new", "selected", "from"].includes(mode)) throw new Error("无法识别跟踪模式。");
  const fromId = mode === "from" ? String(scope.fromId || "") : "";
  if (mode === "from" && !PT.isId(fromId)) throw new Error("请填写起点作品 ID。");
  const ranges = [];
  if (mode === "selected") {
    for (const { start, end } of scope.ranges || []) {
      if (!validDay(start) || !validDay(end) || start > end) {
        throw new Error("请填完整起止日期，结束日期不能早于开始日期。");
      }
      ranges.push({ start, end });
    }
  }
  return { mode, ids: PT.uniqueIds(scope.ids), ranges, exclude: PT.uniqueIds(scope.exclude), fromId };
};

function normalizeBucket(bucket = {}) {
  // A legacy latestId without supporting history is never evidence of a save.
  const ids = PT.uniqueIds(bucket.ids);
  const saved = new Set(ids);
  const scope = PT.normalizeScope(bucket.scope || (bucket.trackFromId
    ? { mode: "from", fromId: bucket.trackFromId } : {}));
  const exclude = new Set(scope.exclude);
  const pending = PT.uniqueIds(bucket.pending).filter((id) => !saved.has(id) && !exclude.has(id));
  const published = {};
  for (const id of Object.keys(bucket.published || {}).filter(PT.isId)) {
    const time = bucket.published?.[id];
    if (time && PT.publishDay(time)) published[id] = time;
  }
  const catalog = PT.uniqueIds(bucket.catalog);
  const details = bucket.details || {};
  const pages = {};
  for (const [id, rule] of Object.entries(bucket.pages || {})) {
    if (!PT.isId(id) || !rule) throw new Error("作品的选图记录无效。");
    const selected = PT.pageNumbers(rule.selected, rule.count);
    if (!selected.length || (details[id]?.count && rule.count !== details[id].count)) {
      throw new Error(`#${id} 的选图范围与页数不符，请核对作品库。`);
    }
    pages[id] = { count: rule.count, selected };
  }
  const counts = Object.fromEntries(Object.entries(bucket.counts || {}).filter(([id, count]) =>
    PT.isId(id) && PT.validPageCount(count)));
  const startId = PT.isId(bucket.startId) ? String(bucket.startId) : "";
  return { scope, ids, pending, latestId: ids.at(-1) || "", published, details, startId, catalog, pages, counts };
}

PT.normalizeRecord = function normalizeRecord(raw, fallback = {}) {
  const src = raw || {};
  if (src.version > 2) throw new Error("记录由更高版本创建，请升级插件。");
  const userId = String(src.userId || fallback.userId || "");
  return {
    version: 2,
    userId: PT.isId(userId) ? userId : "",
    userName: String(src.userName || fallback.userName || ""),
    avatar: String(src.avatar || fallback.avatar || ""),
    revision: src.revision || "",
    lastChecked: src.lastChecked || 0,
    ...PT.artistPrefs(src, fallback),
    illusts: normalizeBucket(src.illusts),
    novels: normalizeBucket(src.novels),
  };
};

function isSelected(scope, id, time) {
  if (scope.mode === "new") return true;
  if (scope.mode === "from") return Number(id) >= Number(scope.fromId);
  const day = PT.publishDay(time);
  return !!day && scope.ranges.some(({ start, end }) => start <= day && day <= end);
}

PT.setScope = function setScope(record, kind, scope) {
  const rec = PT.normalizeRecord(record);
  const bucket = rec[kind];
  const oldMode = bucket.scope.mode;
  bucket.scope = PT.normalizeScope(scope);
  if (bucket.scope.mode !== oldMode) bucket.startId = "";
  const explicit = new Set(bucket.scope.ids);
  bucket.pending = bucket.pending.filter((id) =>
    explicit.has(id) || ((bucket.scope.mode !== "new" || oldMode === "new") && isSelected(bucket.scope, id, bucket.published[id])));
  rec[kind] = normalizeBucket(bucket);
  return rec;
};

// The lower bound is fixed once. Newer successful downloads can never skip a
// failed work or push it outside the initial window.
PT.initializeWindow = function initializeWindow(bucket, allIds, limit = 15) {
  if (bucket.scope.mode !== "new" || bucket.startId || !allIds.length) return;
  const sorted = PT.uniqueIds(allIds).reverse();
  const history = new Set(bucket.ids);
  const latest = sorted.find((id) => history.has(id));
  bucket.startId = latest ? String(Number(latest) + 1) :
    limit > 0 ? sorted[Math.min(limit, sorted.length) - 1] : "1";
};

PT.wants = function wants(bucket, id) {
  const scope = bucket.scope;
  if (scope.exclude.includes(id)) return false;
  if (scope.ids.includes(id)) return true;
  if (scope.mode === "new") return bucket.pending.includes(id) || (!!bucket.startId && Number(id) >= Number(bucket.startId));
  return isSelected(scope, id, bucket.published[id]);
};

PT.pageState = function pageState(bucket, id, total) {
  const rule = bucket?.pages?.[id];
  const detail = bucket?.details?.[id];
  const count = total ?? rule?.count ?? detail?.count ?? bucket?.counts?.[id] ?? 0;
  if (!PT.validPageCount(count)) return { count: 0, selected: [], saved: [], pending: [], cleanup: [], partial: false };
  const excluded = bucket?.scope.exclude.includes(id);
  const recorded = bucket?.ids.includes(id);
  const wanted = bucket && !excluded && (recorded || bucket.pending.includes(id) || PT.wants(bucket, id));
  const selected = !wanted ? [] : rule ? [...rule.selected] : Array.from({ length: count }, (_, p) => p);
  const chosen = new Set(selected);
  const files = detail?.files || {};
  // Legacy backups establish historical saves, never local deletion rights.
  const historical = new Set(detail?.historical || []);
  const implicit = recorded && !Object.keys(files).length && !historical.size;
  const saved = [], pending = [];
  for (const page of selected) {
    (implicit || historical.has(page) || files[page]?.complete ? saved : pending).push(page);
  }
  const cleanup = Object.keys(files).map(Number).filter((page) => !chosen.has(page));
  return { count, selected, saved, pending, cleanup, partial: selected.length > 0 && selected.length < count };
};

PT.imageStats = function imageStats(bucket) {
  const stats = { saved: 0, selected: 0, pending: 0, cleanup: 0, unknown: 0 };
  const ids = new Set([...bucket.ids, ...bucket.pending, ...bucket.scope.ids, ...Object.keys(bucket.details)]);
  for (const id of ids) {
    const state = PT.pageState(bucket, id);
    if (!state.count && !bucket.scope.exclude.includes(id)) stats.unknown++;
    for (const key of ["saved", "selected", "pending", "cleanup"]) stats[key] += state[key].length;
  }
  return stats;
};

PT.planArtist = function planArtist(rec, catalog, firstSyncLimit) {
  const plan = [];
  const warnings = [];
  for (const kind of PT.KINDS) {
    if (!rec[PT.FLAGS[kind]]) continue;
    const bucket = rec[kind];
    const { scope } = bucket;
    const list = PT.uniqueIds(catalog[kind]).reverse();
    bucket.catalog = [...list].reverse();
    PT.initializeWindow(bucket, list, firstSyncLimit);
    const saved = new Set(bucket.ids);
    const excluded = new Set(scope.exclude);
    const explicit = new Set(scope.ids);
    const previous = new Set(bucket.pending);
    const available = new Set(list);
    const missing = PT.uniqueIds([...explicit, ...previous]).filter((id) =>
      !available.has(id) && !saved.has(id) && !excluded.has(id));
    if (missing.length) warnings.push(`${PT.LABELS[kind]} ${missing.slice(0, 6).join("、")} 等 ${missing.length} 件不在作者公开列表内`);
    let unknown = 0;
    const fresh = list.filter((id) => {
      if (saved.has(id) || excluded.has(id)) return false;
      if (explicit.has(id)) return true;
      if (scope.mode === "new") return previous.has(id) || Number(id) >= Number(bucket.startId);
      if (scope.ranges.length && !bucket.published[id]) unknown++;
      return isSelected(scope, id, bucket.published[id]);
    });
    if (unknown) warnings.push(`${unknown} 件${PT.LABELS[kind]}缺少发布日期，暂不选择`);
    bucket.pending = PT.uniqueIds([...fresh, ...missing]);
    for (const id of fresh) plan.push({ uid: rec.userId, kind, id });
  }
  rec.lastChecked = Date.now();
  return { plan, warnings };
};

PT.onlyExclusions = function onlyExclusions(rec) {
  return !rec.enabled && PT.KINDS.some((key) => rec[key].scope.exclude.length) &&
    PT.KINDS.every((key) => {
      const b = rec[key];
      return !b.ids.length && !b.pending.length && !b.scope.ids.length && !b.scope.ranges.length &&
        !b.scope.fromId && !b.startId;
    });
};

PT.chooseWork = function chooseWork(record, kind, id, action) {
  const rec = PT.normalizeRecord(record);
  const bucket = rec[kind];
  const scope = bucket.scope;
  if (action === "exclude") {
    scope.exclude = PT.uniqueIds([...scope.exclude, id]);
    scope.ids = scope.ids.filter((work) => work !== id);
    bucket.pending = bucket.pending.filter((work) => work !== id);
  } else if (action === "want" || action === "from") {
    if (PT.onlyExclusions(rec)) rec.enabled = true;
    scope.exclude = scope.exclude.filter((work) => work !== id);
    if (action === "from") {
      rec[PT.FLAGS[kind]] = true;
      return PT.setScope(rec, kind, { ...scope, mode: "from", fromId: id });
    }
    rec[PT.FLAGS[kind]] = true;
    scope.ids = PT.uniqueIds([...scope.ids, id]);
  } else throw new Error("未知作品操作。");
  return rec;
};

PT.recordSaved = function recordSaved(bucket, id) {
  const detail = bucket.details[id];
  const state = PT.pageState(bucket, id);
  if (!detail?.count || !state.selected.length || state.pending.length) {
    throw new Error("作品尚未全部保存。");
  }
  bucket.ids = PT.uniqueIds([...bucket.ids, id]);
  bucket.latestId = bucket.ids.at(-1);
  bucket.pending = bucket.pending.filter((work) => work !== id);
};

PT.trackedFiles = function trackedFiles(record) {
  const works = [];
  for (const kind of PT.KINDS) {
    const bucket = record[kind];
    for (const id of PT.uniqueIds([...bucket.ids, ...Object.keys(bucket.details)])) {
      const count = Object.keys(bucket.details[id]?.files || {}).length;
      works.push({ kind, id, count });
    }
  }
  return works;
};

PT.leavingScope = function leavingScope(before, after) {
  return PT.trackedFiles(before).filter(({ kind, id }) => {
    const old = before[kind];
    const next = after[kind];
    if (old.scope.exclude.includes(id)) return false;
    if (next.scope.exclude.includes(id)) return true;
    if (next.scope.mode === "new" && old.scope.mode !== "new") return false;
    if (next.scope.ranges.length && !next.published[id]) return false;
    // Older downloads may predate the "new works" window. They still belong
    // in the preview when switching to an explicitly bounded selection.
    const bounded = old.scope.mode === "new" && next.scope.mode !== "new";
    return (bounded || PT.wants(old, id)) && !PT.wants(next, id);
  });
};
