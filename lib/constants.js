var PT = globalThis.PT || (globalThis.PT = {});

PT.KINDS = ["illusts", "novels"];
PT.FLAGS = { illusts: "downloadIllusts", novels: "downloadNovels" };
PT.LABELS = { illusts: "图片", novels: "小说" };
PT.DEFAULT_SETTINGS = { firstSyncLimit: 15 };
PT.EMPTY_SCOPE = () => ({ mode: "new", ids: [], ranges: [], exclude: [], fromId: "" });
PT.RECORD_FILE = "pixiv-tracker.json";
PT.INDEX_FILE = "pixiv-tracker-index.json";
