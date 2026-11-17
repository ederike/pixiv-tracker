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
    headers: {
      accept: "application/json",
    },
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error("Pixiv 未登录或拒绝访问，请先在这个标签页登录。");
  }
  const json = await res.json();
  if (json.error) {
    throw new Error(json.message || "Pixiv API 返回错误");
  }
  return json.body;
};

PT.fetchUser = async function fetchUser(userId) {
  const body = await PT.pixivAjax(`/ajax/user/${userId}?full=1`);
  return {
    userId: String(body.userId || userId),
    userName: body.name || "",
    avatar: PT.normalizeAvatar(body.image || body.imageBig || ""),
    comment: body.comment || "",
  };
};

function readCreateDate(work) {
  if (!work || typeof work !== "object") return "";
  return work.createDate || work.uploadDate || work.create_date || "";
}

PT.fetchPublishMap = async function fetchPublishMap(userId, illustIds, novelIds) {
  const illusts = await fetchKindPublishTimes(userId, "illusts", illustIds);
  const novels = await fetchKindPublishTimes(userId, "novels", novelIds);
  return { illusts, novels };
};

async function fetchKindPublishTimes(userId, kind, ids) {
  const list = PT.uniqueIds(ids || []);
  const published = {};
  const size = 40;
  for (let index = 0; index < list.length; index += size) {
    const slice = list.slice(index, index + size);
    const query = slice.map((id) => `ids[]=${encodeURIComponent(id)}`).join("&");
    try {
      const body = await PT.pixivAjax(`/ajax/user/${userId}/${kind}?${query}`);
      const works = body.works || body;
      const workList = Array.isArray(works) ? works : Object.values(works || {});
      for (const work of workList) {
        const id = String(work?.id || "");
        const time = readCreateDate(work);
        if (id && time) published[id] = time;
      }
    } catch (error) {
      console.error(error);
    }
    if (index + size < list.length) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return published;
}

PT.fetchUserWorks = async function fetchUserWorks(userId) {
  const body = await PT.pixivAjax(`/ajax/user/${userId}/profile/all`);
  const illusts = PT.uniqueIds([
    ...Object.keys(body.illusts || {}),
    ...Object.keys(body.manga || {}),
  ]).reverse();
  const novels = PT.uniqueIds(Object.keys(body.novels || {})).reverse();
  illusts.sort((a, b) => PT.idNum(b) - PT.idNum(a));
  novels.sort((a, b) => PT.idNum(b) - PT.idNum(a));
  return { illusts, novels };
};

PT.searchUsers = async function searchUsers(nick) {
  const q = encodeURIComponent(nick);
  const tries = [
    `/ajax/search/users?word=${q}&s_mode=s_usr`,
    `/ajax/search/users?nick=${q}&s_mode=s_usr`,
  ];
  let lastError = null;
  for (const path of tries) {
    try {
      const body = await PT.pixivAjax(path);
      const list =
        body.users ||
        body.user ||
        body.data ||
        body.body?.users ||
        [];
      const users = Array.isArray(list) ? list : [];
      return users
        .map((u) => ({
          userId: String(u.userId || u.id || ""),
          userName: u.name || u.userName || "",
          avatar: PT.normalizeAvatar(u.image || u.profileImageUrl || u.imageBig || ""),
        }))
        .filter((u) => u.userId);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("搜索用户失败");
};

PT.avatarDataUrl = async function avatarDataUrl(url) {
  const normalized = PT.normalizeAvatar(url);
  if (!normalized || normalized.startsWith("data:")) return normalized;
  const response = await fetch(normalized);
  if (!response.ok) return normalized;
  const blob = await response.blob();
  return await new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || normalized));
    reader.onerror = () => resolve(normalized);
    reader.readAsDataURL(blob);
  });
};

PT.currentPageUserId = function currentPageUserId() {
  const m = location.pathname.match(/\/users\/(\d+)/);
  return m ? m[1] : "";
};
