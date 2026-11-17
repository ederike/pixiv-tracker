var PT = globalThis.PT || (globalThis.PT = {});

PT.pickBool = function pickBool(...values) {
  const defaultValue = values[values.length - 1];
  for (let i = 0; i < values.length - 1; i += 1) {
    if (typeof values[i] === "boolean") return values[i];
  }
  return defaultValue;
};

PT.artistPrefs = function artistPrefs(...sources) {
  return {
    enabled: PT.pickBool(...sources.map((src) => src && src.enabled), true),
    downloadIllusts: PT.pickBool(...sources.map((src) => src && src.downloadIllusts), true),
    downloadNovels: PT.pickBool(...sources.map((src) => src && src.downloadNovels), false),
  };
};

PT.normalizeRecord = function normalizeRecord(raw, fallback = {}) {
  const rec = PT.EMPTY_RECORD();
  const src = raw && typeof raw === "object" ? raw : {};
  rec.userId = String(src.userId || fallback.userId || "");
  rec.userName = String(src.userName || fallback.userName || "");
  rec.folder = String(src.folder || fallback.folder || "");
  rec.updatedAt = String(src.updatedAt || "");
  rec.tracked = src.tracked !== false;
  Object.assign(rec, PT.artistPrefs(src, fallback));
  rec.illusts = PT.mergeBucket(src.illusts, src.illusts?.ids);
  rec.novels = PT.mergeBucket(src.novels, src.novels?.ids);
  rec.version = 1;
  return rec;
};

PT.recordStats = function recordStats(record) {
  const rec = PT.normalizeRecord(record);
  const illusts = PT.publishRange(rec.illusts);
  const novels = PT.publishRange(rec.novels);
  return {
    illustEarliest: rec.illusts.trackFromPublishAt || illusts.earliest,
    illustLatest: illusts.latest,
    novelEarliest: rec.novels.trackFromPublishAt || novels.earliest,
    novelLatest: novels.latest,
  };
};

PT.setTrackStart = function setTrackStart(record, kind, work) {
  const rec = PT.normalizeRecord(record);
  const key = kind === "novels" ? "novels" : "illusts";
  const id = String(work.id || "");
  rec[key].ids = rec[key].ids.filter((item) => item !== id);
  rec[key].pending = (rec[key].pending || []).filter((item) => item !== id);
  if (rec[key].published) delete rec[key].published[id];
  if (rec[key].latestId === id) rec[key].latestId = PT.maxId(rec[key].ids);
  rec[key].trackFromId = id;
  rec[key].trackFromPublishAt = work.publishAt || "";
  rec.updatedAt = new Date().toISOString();
  return rec;
};

PT.addWorksToRecord = function addWorksToRecord(record, { illusts = [], novels = [] } = {}) {
  const rec = PT.normalizeRecord(record);
  rec.illusts = PT.mergeBucket(rec.illusts, illusts);
  rec.novels = PT.mergeBucket(rec.novels, novels);
  rec.updatedAt = new Date().toISOString();
  return rec;
};

PT.queuePending = function queuePending(record, { illusts = [], novels = [] } = {}) {
  const rec = PT.normalizeRecord(record);
  rec.illusts.pending = PT.uniqueIds([...(rec.illusts.pending || []), ...illusts]).filter(
    (id) => !rec.illusts.ids.includes(id)
  );
  rec.novels.pending = PT.uniqueIds([...(rec.novels.pending || []), ...novels]).filter(
    (id) => !rec.novels.ids.includes(id)
  );
  rec.updatedAt = new Date().toISOString();
  return rec;
};

PT.commitSaved = function commitSaved(record, kind, ids, times) {
  const rec = PT.normalizeRecord(record);
  const key = kind === "novels" ? "novels" : "illusts";
  rec[key] = PT.notePublished(PT.mergeBucket(rec[key], ids), times, {
    overwrite: true,
    onlyExisting: true,
  });
  rec.updatedAt = new Date().toISOString();
  return rec;
};

PT.applyPublishTimes = function applyPublishTimes(record, published) {
  const rec = PT.normalizeRecord(record);
  rec.illusts = PT.notePublished(rec.illusts, published?.illusts, {
    overwrite: true,
    onlyExisting: true,
  });
  rec.novels = PT.notePublished(rec.novels, published?.novels, {
    overwrite: true,
    onlyExisting: true,
  });
  rec.updatedAt = new Date().toISOString();
  return rec;
};

PT.confirmPending = function confirmPending(record) {
  const rec = PT.normalizeRecord(record);
  rec.illusts = PT.mergeBucket(rec.illusts, rec.illusts.pending);
  rec.novels = PT.mergeBucket(rec.novels, rec.novels.pending);
  rec.illusts.pending = [];
  rec.novels.pending = [];
  rec.updatedAt = new Date().toISOString();
  return rec;
};

PT.hasWatermark = function hasWatermark(bucket) {
  return Boolean(bucket?.latestId) || (bucket?.ids || []).length > 0;
};

PT.filterNewWorks = function filterNewWorks(works, record, settings) {
  const rec = PT.normalizeRecord(record);
  const firstSyncLimit = Math.max(0, Number(settings?.firstSyncLimit) || 0);

  const illustSource = (works.illusts || []).slice().sort((a, b) => PT.idNum(b) - PT.idNum(a));
  const novelSource = (works.novels || []).slice().sort((a, b) => PT.idNum(b) - PT.idNum(a));

  const take = (list, bucket, kind, enabled) => {
    if (!enabled) return [];
    const recorded = new Set(bucket.ids);
    const range = PT.publishRange(bucket);
    const watermarked = PT.hasWatermark(bucket) || Number.isFinite(range.latestMs);
    const times = works.publish?.[kind] || {};
    if (bucket.trackFromId || bucket.trackFromPublishAt) {
      const floorId = PT.idNum(bucket.trackFromId);
      const floorTime = Date.parse(bucket.trackFromPublishAt || "");
      return list.filter((id) => {
        if (String(id) === String(bucket.trackFromId)) return !recorded.has(id);
        if (recorded.has(id)) return false;
        if (floorId && PT.idNum(id) < floorId) return false;
        const publishedMs = Date.parse(times[id] || "");
        if (Number.isFinite(floorTime) && Number.isFinite(publishedMs) && publishedMs < floorTime) return false;
        return true;
      });
    }
    let picked = list.filter((id) => {
      if (recorded.has(id)) return false;
      const publishedMs = Date.parse(times[id] || "");
      if (Number.isFinite(range.earliestMs) && Number.isFinite(publishedMs) && publishedMs < range.earliestMs) {
        return false;
      }
      if (Number.isFinite(range.latestMs) && Number.isFinite(publishedMs)) {
        return publishedMs > range.latestMs;
      }
      if (watermarked) return PT.newerThan(id, bucket.latestId);
      return true;
    });
    if (!watermarked && firstSyncLimit > 0) {
      picked = picked
        .slice()
        .sort((a, b) => {
          const left = Date.parse(times[a] || "") || 0;
          const right = Date.parse(times[b] || "") || 0;
          return right - left || PT.idNum(b) - PT.idNum(a);
        })
        .slice(0, firstSyncLimit);
    }
    return picked;
  };

  return {
    illusts: take(illustSource, rec.illusts, "illusts", settings?.downloadIllusts !== false),
    novels: take(novelSource, rec.novels, "novels", settings?.downloadNovels === true),
  };
};

PT.artistFromRecord = function artistFromRecord(record, extra = {}) {
  const rec = PT.normalizeRecord(record, extra);
  return {
    ...PT.DEFAULT_ARTIST(),
    ...extra,
    userId: rec.userId || extra.userId || "",
    userName: rec.userName || extra.userName || rec.folder || extra.folder || "",
    folder: rec.folder || extra.folder || "",
    ...PT.artistPrefs(extra, rec),
  };
};
