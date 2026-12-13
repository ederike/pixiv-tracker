function scopeEditor(kind, bucket) {
  const scope = bucket.scope;
  const options = [["new", "跟新作"], ["selected", "只订阅指定作品和日期"], ["from", "从某个作品 ID 起"]];
  return `<section id="edit-${kind}" class="block">
    <label>订阅方式
      <select class="mode">${options.map(([value, title]) =>
        `<option value="${value}" ${value === scope.mode ? "selected" : ""}>${title}</option>`).join("")}</select>
    </label>
    <p class="hint new">首次按设置选最近作品，之后保留起点并跟随新发布的作品。</p>
    <label class="from">起点 ID（含）<input type="text" inputmode="numeric" value="${esc(scope.fromId)}"></label>
    <div class="dates">
      <p>发布日期 <small>日本时间，包含起止两天</small></p>
      <div class="ranges"></div>
      <button class="add-range" type="button">＋ 添加日期段</button>
    </div>
    <label>指定作品 <small>与所选范围合并</small>
      <textarea class="ids" rows="3" placeholder="作品 ID 或链接，用逗号、空格或换行分隔">${scope.ids.join(", ")}</textarea>
    </label>
    <label>始终忽略 <small>优先于其他规则</small>
      <textarea class="exclude" rows="2" placeholder="填写不再下载的作品 ID">${scope.exclude.join(", ")}</textarea>
    </label>
    <p class="hint">历史作品不会重复下载。自选留空时不下载。移出范围的待下载项会清除。取消作品会删除对应的本地文件。</p>
    ${bucket.pending.length ? `<details><summary>待重试 ${bucket.pending.length} 件</summary><p>${bucket.pending.join("、")}</p></details>` : ""}
  </section>`;
}

function addRange(group, range = {}) {
  const row = document.createElement("div");
  row.className = "range";
  row.innerHTML = `<input type="date" aria-label="开始日期" value="${esc(range.start)}"> 至
    <input type="date" aria-label="结束日期" value="${esc(range.end)}">
    <button type="button" aria-label="移除日期段">×</button>`;
  row.querySelector("button").onclick = () => row.remove();
  group.querySelector(".ranges").append(row);
}

async function editScopes(artist) {
  const rec = artist;

  const html = `<select id="editKind" aria-label="作品类型">${PT.KINDS.map((kind) =>
    `<option value="${kind}">${labels[kind]}${artist[flags[kind]] ? "" : "（未勾选下载）"}</option>`).join("")}</select>
    ${PT.KINDS.map((kind) => scopeEditor(kind, rec[kind])).join("")}`;
  const next = await dialog(`跟踪范围 · ${artist.userName}`, html, "保存范围", () => {
    let updated = rec;
    for (const kind of PT.KINDS) {
      const group = $("edit-" + kind);
      try {
        const ranges = [...group.querySelectorAll(".range")].map((row) => {
          const [start, end] = row.querySelectorAll("input");
          return { start: start.value, end: end.value };
        });
        const scope = PT.normalizeScope({
          mode: group.querySelector(".mode").value,
          fromId: group.querySelector(".from input").value.trim(),
          ids: PT.parseWorkList(group.querySelector(".ids").value, kind),
          exclude: PT.parseWorkList(group.querySelector(".exclude").value, kind),
          ranges,
        });
        if (JSON.stringify(scope) !== JSON.stringify(rec[kind].scope)) updated = PT.setScope(updated, kind, scope);
      } catch (error) {
        $("editKind").value = kind;
        $("editKind").onchange();
        throw error;
      }
    }
    return updated;
  }, () => {
    const select = $("editKind");
    select.value = enabledKinds(artist)[0] || "illusts";
    select.onchange = () => {
      for (const kind of PT.KINDS) $("edit-" + kind).hidden = select.value !== kind;
    };
    select.onchange();
    for (const kind of PT.KINDS) {
      const group = $("edit-" + kind);
      const mode = group.querySelector(".mode");
      mode.onchange = () => {
        group.querySelector(".new").hidden = mode.value !== "new";
        group.querySelector(".dates").hidden = mode.value !== "selected";
        group.querySelector(".from").hidden = mode.value !== "from";
      };
      mode.onchange();
      group.querySelector(".add-range").onclick = () => addRange(group);
      rec[kind].scope.ranges.forEach((range) => addRange(group, range));
    }
  });
  if (!next) return;
  const leaving = PT.leavingScope(artist, next);
  if (leaving.length && !await dialog("确认缩小范围", `
    <p>将取消 ${leaving.length} 件作品，删除 ${leaving.reduce((n, item) => n + item.count, 0)} 个受管文件，并防止再次下载。</p>
    <p class="hint">${leaving.slice(0, 20).map((item) => "#" + item.id).join("、")}</p>`, "确认取消并删除")) return;
  const result = await PT.request("scope", {
    uid: artist.userId, revision: artist.revision, confirmed: !!leaving.length,
    scopes: Object.fromEntries(PT.KINDS.filter((kind) =>
      JSON.stringify(next[kind].scope) !== JSON.stringify(artist[kind].scope)).map((kind) => [kind, next[kind].scope])),
  });
  if (result?.unmanaged) return log("已修改范围，未接管的旧文件未删除。", true);
  log(`已保存「${artist.userName}」的订阅范围。`);
}

function workLink(kind, id) {
  return `<a href="${PT.workUrl(kind, id)}" target="_blank" rel="noopener">#${id}</a>`;
}
