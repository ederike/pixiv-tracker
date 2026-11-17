var PT = globalThis.PT || (globalThis.PT = {});

PT.RECORD_FILE = "pixiv-tracker.json";
PT.INDEX_FILE = "pixiv-tracker-index.json";
PT.PPD_EXTENSION_HINT = "Powerful Pixiv Downloader";
PT.PIXIV_HOME = "https://www.pixiv.net/";
PT.PIXIV_NOVEL_HOME = "https://www.pixiv.net/novel/";
PT.FILE_NAME_RULE = "{id}_p{p_num}-{title}-{date}";
PT.NOVEL_NAME_RULE = "{follow_artwork}";

PT.artistNameRule = function artistNameRule(rootName) {
  const root = String(rootName || "").replace(/[\\/]/g, "").trim();
  if (!root) return "";
  return `${root}/{user}/${PT.FILE_NAME_RULE}`;
};

PT.DEFAULT_SETTINGS = {
  firstSyncLimit: 15,
  downloadIllusts: true,
  downloadNovels: false,
  recordOnDispatch: true,
  ppdWaitMs: 3 * 60 * 60 * 1000,
};

PT.DEFAULT_ARTIST = () => ({
  id: "",
  userId: "",
  userName: "",
  folder: "",
  avatar: "",
  enabled: true,
  downloadIllusts: true,
  downloadNovels: false,
  addedAt: Date.now(),
  lastCheckedAt: 0,
  lastError: "",
  lastNewCount: 0,
});

PT.EMPTY_BUCKET = () => ({
  latestId: "",
  ids: [],
  pending: [],
  published: {},
});

PT.EMPTY_RECORD = () => ({
  version: 1,
  userId: "",
  userName: "",
  folder: "",
  updatedAt: "",
  illusts: PT.EMPTY_BUCKET(),
  novels: PT.EMPTY_BUCKET(),
});
