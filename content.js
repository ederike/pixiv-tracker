(() => {
  let records = {};
  const owners = new Map();
  const mounts = new Map();
  const sources = new WeakMap();
  let viewer;
  let picker;
  let timer;
  let generation = 0;
  const dock = document.createElement("div");
  dock.id = "pixiv-tracker-dock";
  const notice = document.createElement("div");
  notice.id = "pixiv-tracker-notice";
  notice.setAttribute("role", "status");
  const connect = document.createElement("button");
  connect.id = "pixiv-tracker-connect";
  connect.type = "button";
  connect.hidden = true;
  connect.textContent = "已存本机 · 连接文件夹";
  connect.title = "打开侧栏，连接后同步选择并删除仍被取消的文件";
  connect.onclick = async (event) => {
    if (!event.isTrusted) return;
    try {
      // Preserve the user gesture required by chrome.sidePanel.open.
      const reply = await chrome.runtime.sendMessage({ action: "connectFolder" });
      if (!reply?.ok) throw new Error();
    } catch {
      toast("请点浏览器工具栏的 Pixiv 跟踪图标，再点顶部的「连接文件夹」。");
    }
  };
  document.body.append(dock, notice, connect);

  const icons = {
    add: "M12 5v14M5 12h14",
    start: "M5 21V4q4-3 8 0t7 0v10q-3 3-7 0t-8 0",
    skip: "M5 12h14M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0",
    pages: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
    trash: "M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7",
    check: "M4 12l5 5L20 6",
    saved: "M4 7v13h16V7M7 11l5 4 5-4M12 15V3",
    wait: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0",
    user: "M12 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 20a6 6 0 0 1 12 0M18 7v8M14 11h8",
  };

  function toast(message) {
    notice.textContent = message;
    clearTimeout(notice.timeout);
    notice.timeout = setTimeout(() => { notice.textContent = ""; }, 3800);
  }

  function refresh() {
    owners.clear();
    for (const rec of Object.values(records)) {
      for (const kind of PT.KINDS) {
        const b = rec[kind];
        for (const id of [...b.scope.ids, ...b.pending, ...b.scope.exclude, ...Object.keys(b.pages || {})]) {
          if (!owners.has(kind + id)) owners.set(kind + id, rec.userId);
        }
        for (const id of [...b.catalog, ...b.ids]) owners.set(kind + id, rec.userId);
      }
    }
    const info = viewer?.info;
    if (info) {
      const rec = records[info.uid];
      if (rec?.revision !== info.revision) viewer.info = {
        ...info, ...PT.pageState(rec?.illusts, info.id, info.count), revision: rec?.revision || "",
        managed: Object.keys(rec?.illusts.details[info.id]?.files || {}).map(Number),
      };
    }
    generation++;
    schedule();
  }

  function button(icon, label, title, action, tone = "") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pt-button " + tone;
    btn.title = title;
    btn.setAttribute("aria-label", title);
    btn.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[icon]}"/></svg>`;
    const text = document.createElement("span");
    text.textContent = label;
    btn.append(text);
    btn.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!event.isTrusted || btn.disabled) return;
      const source = sources.get(btn.parentElement);
      const current = () => btn.isConnected && source && source.key === generation + location.href + (source.anchor?.href || "");
      if (!current()) {
        schedule();
        return;
      }
      btn.disabled = true;
      try {
        await action(current);
      } catch (error) {
        toast(error.message);
      } finally {
        btn.disabled = false;
      }
    });
    return btn;
  }

  function artistActions(uid, group) {
    const rec = records[uid];
    const active = rec?.enabled;
    if (active) {
      group.append(button("check", "已跟踪", "已跟踪，点击取消作者跟踪并删除作品", async () => {
        const files = PT.trackedFiles(rec).reduce((sum, item) => sum + item.count, 0);
        if (!confirm(`取消跟踪「${rec.userName}」并删除 ${files} 个受管文件？将清除该作者的订阅和历史，无法撤销。`)) return;
        const result = await PT.request("unfollow", { uid, revision: rec.revision });
        toast(result.unmanaged ? "已取消，未接管的旧文件未删除。" : "已取消作者跟踪");
      }, "pt-on"));
    } else {
      const paused = rec && !PT.onlyExclusions(rec);
      const label = paused ? "恢复跟踪" : "跟踪作者";
      group.append(button("user", label, label, async () => {
        const user = await PT.request("subscribe", { uid });
        toast(`已跟踪 ${user.name}`);
      }, paused ? "pt-wait" : "pt-extra"));
    }
  }

  function getPages(id, uid) {
    // Cards never trigger metadata requests until the user opens the picker.
    if (viewer?.id !== id) return PT.request("pageInfo", { id, uid });
    const view = viewer;
    if (view.info && view.info.thumbs?.length) return Promise.resolve(view.info);
    view.loading ||= PT.request("pageInfo", { id, uid }).then((info) => {
      view.info = info;
      if (viewer === view) schedule();
      return info;
    }).finally(() => { view.loading = null; });
    return view.loading;
  }

  async function savePages(info, selected) {
    const { id, uid, revision, count } = info;
    const keep = new Set(selected);
    const removed = info.managed.filter((n) => !keep.has(n)).length;
    if (removed > 1 && !confirm(`将删除作品 #${id} 的 ${removed} 张本地图片。确定继续？`)) return false;
    const result = await PT.request("pages", { id, uid, count, selected, revision, confirmed: removed > 1 });
    if (viewer?.id === id) {
      viewer.info = { ...info, ...result, thumbs: info.thumbs };
      clearTimeout(timer);
      renderPage();
    }
    const message = result.selected.length ? `已选 ${result.selected.length} 张，已存 ${result.saved.length} 张，待下载 ${result.pending.length} 张`
      : "已取消此作品，后续更新会跳过";
    const unmanaged = result.unmanaged ? `，有 ${result.unmanaged} 张旧文件未接管` : "";
    if (result.deferred) return true;
    toast((result.cleanup.length ? `有 ${result.cleanup.length} 张待清理，请重新打开选图重试` : message) + unmanaged);
    return true;
  }

  function openPicker(info) {
    picker?.close();
    notice.textContent = "";
    const { id, count, selected, saved, cleanup } = info;
    const url = location.href;
    const dialog = picker = document.createElement("dialog");
    dialog.id = "pixiv-tracker-images";
    dialog.setAttribute("aria-labelledby", "pt-image-title");
    dialog.innerHTML = `
      <header>
        <div><strong id="pt-image-title">选图 · #${id}</strong><p class="pt-caption"></p></div>
        <button data-close aria-label="关闭选图">×</button>
      </header>
      <div class="pt-ranges">
        <input type="text" aria-label="跟踪的图片编号" autocomplete="off" placeholder="输入编号或点缩略图，例如 1, 3-5, 27">
        <button data-all>全选</button><button data-none>清空</button>
      </div>
      <div class="pt-filter">
        <label><input type="checkbox"> 只看已选</label>
        <select aria-label="浏览图片编号"></select>
        <span>第 1 张对应 p000</span>
      </div>
      <div class="pt-gallery"></div>
      <footer>
        <div aria-live="polite"><strong></strong><p class="pt-summary"></p><p class="pt-error" role="alert"></p></div>
        <button data-save>保存选择</button>
      </footer>`;
    const find = (query) => dialog.querySelector(query);
    const input = find("input");
    const filter = find("input[type=checkbox]");
    const jump = find("select");
    const gallery = find(".pt-gallery");
    const submit = find("[data-save]");
    const error = find(".pt-error");
    const original = new Set(selected);
    const completed = new Set(saved);
    const local = new Set(info.managed);
    const all = Array.from({ length: count }, (_, i) => i);
    const batch = 60;
    let chosen = new Set(selected);
    let busy = false;
    let offset = 0;
    const sorted = () => all.filter((n) => chosen.has(n));
    find(".pt-caption").textContent = [info.title, info.userName].filter(Boolean).join(" · ");

    function updateTile(tile, n) {
      const checked = chosen.has(n);
      const tag = checked ? completed.has(n) ? "已存" : "已选" : local.has(n) ? "将删除" : "";
      tile.setAttribute("aria-pressed", String(checked));
      tile.setAttribute("aria-label", `第 ${n + 1} 张${tag ? "，" + tag : ""}`);
      tile.classList.toggle("pt-removing", !checked && local.has(n));
      tile.querySelector("small").textContent = tag;
    }

    function draw() {
      const entries = filter.checked ? sorted() : all;
      offset = Math.max(0, Math.min(offset, Math.floor((entries.length - 1) / batch) * batch));
      jump.hidden = entries.length <= batch;
      jump.replaceChildren();
      for (let i = 0; i < entries.length; i += batch) {
        const last = entries[Math.min(entries.length, i + batch) - 1];
        jump.append(new Option(`第 ${entries[i] + 1} – ${last + 1} 张`, String(i), false, i === offset));
      }
      gallery.replaceChildren();
      if (!entries.length) gallery.textContent = "还没有选择图片";
      for (const n of entries.slice(offset, offset + batch)) {
        const tile = document.createElement("button");
        tile.innerHTML = `<img alt="" loading="lazy" decoding="async"><span>${n + 1}<small></small></span>`;
        const img = tile.firstElementChild;
        const thumb = info.thumbs?.[n];
        if (thumb && /^https:\/\/[is]\.pximg\.net\//.test(thumb)) {
          img.onerror = () => img.remove();
          img.src = thumb;
        } else img.remove();
        updateTile(tile, n);
        tile.onclick = (event) => {
          if (!event.isTrusted || busy) return;
          if (chosen.has(n)) chosen.delete(n);
          else chosen.add(n);
          update();
          if (filter.checked) draw();
          else updateTile(tile, n);
        };
        gallery.append(tile);
      }
    }

    function update(fromInput = false) {
      const pages = sorted();
      if (!fromInput) input.value = PT.formatPageRanges(pages);
      input.removeAttribute("aria-invalid");
      error.textContent = "";
      const kept = pages.filter((n) => completed.has(n)).length;
      const removed = info.managed.filter((n) => !chosen.has(n)).length;
      find("footer strong").textContent = `已选 ${pages.length} / ${count} 张`;
      find(".pt-summary").textContent = `已存 ${kept} 张 · 待下载 ${pages.length - kept} 张${removed ? " · 将清理 " + removed + " 张" : ""}`;
      const same = original.size === pages.length && pages.every((n) => original.has(n));
      submit.textContent = same && cleanup.length ? "重试清理" : removed ? `保存并删除 ${removed} 张` : !pages.length && selected.length ? "取消跟踪" : "保存选择";
      submit.classList.toggle("pt-removing", removed > 0);
      submit.disabled = same && !cleanup.length;
    }

    function replace(pages, fromInput) {
      chosen = new Set(pages);
      const next = filter.checked || !pages.length ? 0 : Math.floor(pages[0] / batch) * batch;
      update(fromInput);
      if (offset !== next || filter.checked || !gallery.childElementCount) {
        offset = next;
        draw();
        gallery.scrollTop = 0;
      } else {
        // Don't recreate or reload 60 thumbnails for each typed digit.
        [...gallery.children].forEach((tile, i) => updateTile(tile, offset + i));
      }
    }
    input.oninput = (event) => {
      if (!event.isTrusted || busy) return;
      try {
        replace(PT.parsePageRanges(input.value, count), true);
      } catch (e) {
        input.setAttribute("aria-invalid", "true");
        error.textContent = e.message;
        submit.disabled = true;
      }
    };
    find("[data-all]").onclick = (event) => {
      if (event.isTrusted && !busy) replace(all);
    };
    find("[data-none]").onclick = (event) => {
      if (!event.isTrusted || busy) return;
      if (filter.checked) {
        filter.checked = false;
        gallery.replaceChildren();
      }
      replace([]);
    };
    filter.onchange = () => { offset = 0; draw(); gallery.scrollTop = 0; };
    jump.onchange = () => { offset = Number(jump.value); draw(); gallery.scrollTop = 0; };
    find("[data-close]").onclick = () => dialog.close();
    submit.onclick = async (event) => {
      if (!event.isTrusted || busy || submit.disabled || location.href !== url) return;
      busy = true;
      dialog.inert = true;
      try {
        if (await savePages(info, sorted())) dialog.close();
      } catch (e) {
        error.textContent = e.message;
      } finally {
        busy = false;
        dialog.inert = false;
      }
    };
    dialog.addEventListener("cancel", (event) => { if (busy) event.preventDefault(); });
    dialog.onclose = () => {
      if (picker === dialog) picker = null;
      dialog.remove();
    };
    dialog.dataset.url = url;
    replace(selected);
    document.body.append(dialog);
    dialog.showModal();
  }

  function workActions({ kind, id }, group) {
    const live = kind === "illusts" && viewer?.id === id ? viewer.info : null;
    const uid = live?.uid || owners.get(kind + id);
    const rec = records[uid];
    const b = rec?.[kind];
    const excluded = b?.scope.exclude.includes(id);
    const saved = b?.ids.includes(id);
    const pending = b?.pending.includes(id);
    const wanted = !excluded && (saved || pending || (b && PT.wants(b, id)));
    const pages = kind === "illusts" ? live || PT.pageState(b, id) : null;
    const partial = pages?.partial;
    const multiple = pages?.count > 1;
    const dirty = excluded && Object.keys(b.details[id]?.files || {}).length;
    const started = b?.scope.mode === "from" && b.scope.fromId === id;
    const choose = (choice) => async () => {
      const files = Object.keys(b?.details[id]?.files || {}).length;
      if (choice === "cancel" && files > 1 &&
          !confirm(`将取消整件作品 #${id} 并删除本地 ${files} 张图片。确定继续？`)) return;
      let result = await PT.request(rec ? "work" : "subscribe", { uid, kind, id, choice });
      if (result?.review) {
        if (!confirm(`更改起点会取消 ${result.review} 件作品并删除对应文件，确定继续？`)) return;
        result = await PT.request("work", { uid: result.uid, revision: result.revision, kind, id, choice, confirmed: true });
      }
      if (result?.deferred) return;
      if (result?.unmanaged) return toast("已取消。旧文件尚未接管，可在设置中选择对应作品库。");
      toast(choice === "cancel" ? `#${id} 已取消，后续更新会跳过${result?.removed ? "，已清理 " + result.removed + " 个文件" : ""}` :
        choice === "from" ? `跟踪起点已设为 #${id}` : `已选择 #${id}，下次更新下载`);
    };

    if (pages && pages.count !== 1) {
      const caption = live && partial ? `选图 ${pages.selected.length}/${pages.count}` : partial ? `${pages.saved.length}/${pages.selected.length}` : "选图";
      const title = (partial ? `已选 ${pages.selected.length} / ${pages.count} 张，已存 ${pages.saved.length} 张，` : "") + "按图片选择跟踪";
      const tone = pages.cleanup.length ? "pt-danger" : partial ? (pages.pending.length ? "pt-wait" : "pt-on") : "pt-extra";
      const select = button("pages", caption, title, async (current) => {
        const info = await getPages(id, uid);
        if (current()) openPicker(info);
      }, tone + (partial ? " pt-partial" : ""));
      group.append(select);
    }
    if (partial) {
      group.append(button("trash", "取消整件", "取消整件作品并删除已跟踪的图片", choose("cancel"), "pt-extra"));
    } else if (wanted) {
      const label = (multiple ? "整件" : "") + (saved ? "已下载" : pending ? "待下载" : "已选");
      const title = multiple ? "取消整件作品并删除已跟踪的图片" :
        saved || b.details[id] ? "取消跟踪并删除本地文件" : "取消跟踪此作品";
      const cancel = button(saved ? "saved" : pending ? "wait" : "check", label, title, choose("cancel"),
        "pt-toggle " + (pending ? "pt-wait" : "pt-on"));
      cancel.insertAdjacentHTML("beforeend", `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icons.trash}"/></svg><span>${multiple ? "取消整件" : "取消"}</span>`);
      group.append(cancel);
    } else {
      group.append(button(excluded ? "skip" : "add", multiple ? (excluded ? "恢复整件" : "整件") : (excluded ? "恢复" : "自选"),
        multiple ? `跟踪整件作品，共 ${pages.count} 张` : excluded ? "已排除，点击重新选择" : "加入自选",
        choose("want"), excluded ? "pt-off" : "pt-extra"));
    }
    group.append(button("start", "从此", "从这件作品开始跟踪", choose("from"), started ? "pt-start" : "pt-extra"));
    if (dirty) group.append(button("trash", "重试", "重试清理本地文件", choose("cancel"), "pt-danger"));
    else if (!wanted && !excluded && !partial) group.append(button("skip", "排除", "排除此作品，以后不下载", choose("cancel"), "pt-extra"));
  }

  function actions(item) {
    const group = document.createElement("span");
    group.className = "pt-actions";
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", item.userId ? "作者订阅" : "作品跟踪");
    if (item.userId) artistActions(item.userId, group);
    else workActions(item, group);
    return group;
  }

  // Bind each control to its own Pixiv image, even in a virtualized reader.
  // Keep controls outside Pixiv links so zoom and navigation still work.
  const controls = new Map();
  const visible = new Set();
  let frame;
  function animate() {
    if (viewer && !frame) frame = requestAnimationFrame(drawCurrent);
  }
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting && viewer?.images.has(entry.target)) visible.add(entry.target);
      else visible.delete(entry.target);
    }
    animate();
  });

  function imagePage(img, id) {
    const source = img.currentSrc || img.src;
    const match = source.match(/^https:\/\/i\.pximg\.net\/[^?#]*\/(\d+)_p(\d+)(?:_[^/.?#]+)?\.\w+(?:[?#]|$)/);
    return match?.[1] === id ? Number(match[2]) : -1;
  }

  function clearControls() {
    for (const row of controls.values()) row.remove();
    controls.clear();
  }

  function imageControl(view, img, n, info) {
    const row = document.createElement("span");
    row.className = "pt-actions pt-image-control";
    sources.set(row, { key: generation + location.href, info, n });
    const chosen = info.selected.includes(n);
    const saved = info.saved.includes(n);
    const label = "第 " + (n + 1) + " 张";
    const title = chosen ? "取消" + label + (info.managed.includes(n) ? "并删除本地图片" : "") : "跟踪" + label;
    const toggle = button(saved ? "saved" : chosen ? "check" : "add",
      chosen ? (saved ? "已保存 " : "已跟踪 ") + label : title, title, async () => {
        if (viewer !== view || view.info !== info || !img.isConnected || imagePage(img, view.id) !== n) {
          schedule();
          return;
        }
        const selected = chosen ? info.selected.filter((p) => p !== n) : [...info.selected, n].sort((a, b) => a - b);
        await savePages(info, selected);
      }, chosen ? "pt-toggle " + (saved ? "pt-on" : "pt-wait") : "");
    toggle.setAttribute("aria-pressed", String(chosen));
    if (chosen) toggle.insertAdjacentHTML("beforeend",
      `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icons.trash}"/></svg><span>取消${label}</span>`);
    row.append(toggle);
    document.body.append(row);
    return row;
  }

  function drawCurrent() {
    frame = null;
    const view = viewer;
    if (!view) return;
    const route = PT.parseUserInput(location.href);
    if (route?.kind !== "illusts" || route.id !== view.id) {
      clearControls();
      schedule();
      return;
    }
    const info = view.info;
    const positions = new Map();
    for (const img of visible) {
      const n = view.images.get(img);
      if (!img.isConnected || n == null || imagePage(img, view.id) !== n) continue;
      const box = img.getBoundingClientRect();
      const right = Math.min(innerWidth, box.right);
      const top = Math.max(0, box.top);
      if (right - Math.max(0, box.left) < 170 || Math.min(innerHeight, box.bottom) - top < 72 || box.height < 150) continue;
      if (!info && !view.requested) {
        view.requested = true;
        getPages(view.id, owners.get("illusts" + view.id)).catch(() => {
          // Opening 选图 retries a failed preview.
        });
      }
      if (info?.count > 1 && n < info.count) positions.set(img, { n, top, right });
    }
    for (const [img, row] of controls) {
      const source = sources.get(row);
      if (positions.get(img)?.n === source.n && source.info === info && source.key === generation + location.href && row.isConnected) continue;
      row.remove();
      controls.delete(img);
    }
    for (const [img, { n, top, right }] of positions) {
      let row = controls.get(img);
      if (!row) {
        row = imageControl(view, img, n, info);
        controls.set(img, row);
      }
      row.style.top = Math.min(top + 12, innerHeight - 50) + "px";
      row.style.right = innerWidth - right + 12 + "px";
    }
  }

  function syncViewer(page) {
    if (viewer && (page?.kind !== "illusts" || viewer.id !== page.id)) {
      observer.disconnect();
      visible.clear();
      clearControls();
      viewer = null;
    }
    if (page?.kind !== "illusts") return;
    viewer ||= { id: page.id, images: new Map() };
    const images = new Map();
    for (const img of document.images) {
      if (img.closest("#pixiv-tracker-images, nav, [hidden], [aria-hidden=true]")) continue;
      const n = imagePage(img, page.id);
      if (n < 0) continue;
      images.set(img, n);
      if (!viewer.images.has(img)) observer.observe(img);
    }
    for (const img of viewer.images.keys()) {
      if (!images.has(img)) {
        observer.unobserve(img);
        visible.delete(img);
      }
    }
    viewer.images = images;
    animate();
  }

  // Pixiv links both the thumbnail and the title to the same work. Prefer the
  // text link. Place controls beside it, never inside a link or over an image.
  function renderPage() {
    timer = null;
    const page = PT.parseUserInput(location.href);
    const key = generation + location.href;
    if (picker && picker.dataset.url !== location.href) picker.close();
    syncViewer(page);
    const dockKey = key + "/" + (viewer?.info?.count || 0) + "/" + (viewer?.info?.revision || "");
    if (dock.dataset.key !== dockKey) {
      dock.dataset.key = dockKey;
      dock.replaceChildren();
      if (page) {
        const group = actions(page);
        sources.set(group, { key });
        dock.append(group);
      }
    }
    const cards = new Map();
    const links = document.querySelectorAll('a[href*="/users/"], a[href*="/artworks/"], a[href*="/novel/show.php"]');
    for (const anchor of links) {
      const item = PT.parseUserInput(anchor.href);
      if (!item || anchor.closest("nav, [hidden], [aria-hidden=true]")) continue;
      if (item.userId ? item.userId === page?.userId : item.kind === page?.kind && item.id === page?.id) continue;
      const media = !!anchor.querySelector("img, canvas, picture, video");
      const text = !!anchor.textContent.trim();
      if (!text && (item.userId || !media)) continue;
      const card = anchor.closest("li, article, [role=listitem]") || anchor.closest("figure") || document.body;
      if (!cards.has(card)) cards.set(card, new Map());
      const candidates = cards.get(card);
      const id = item.userId ? "author" + item.userId : item.kind + item.id;
      const rank = text && !media ? 3 : text ? 2 : 1;
      if ((candidates.get(id)?.rank || 0) < rank) candidates.set(id, { anchor, item, rank, card });
    }
    const wanted = new Map();
    for (const entries of cards.values()) {
      for (const row of entries.values()) wanted.set(row.anchor, row);
    }
    for (const [anchor, mount] of mounts) {
      if (wanted.has(anchor) && mount.group.isConnected && anchor.nextElementSibling === mount.group &&
          mount.key === key + anchor.href && mount.rank === wanted.get(anchor).rank) continue;
      mount.group.remove();
      mount.row.classList.remove("pt-title-line");
      mount.host.classList.remove("pt-host");
      mounts.delete(anchor);
    }
    for (const { anchor, item, rank, card } of wanted.values()) {
      const host = card === document.body ? anchor.parentElement : card;
      if (host !== document.body) host.classList.add("pt-host");
      if (mounts.has(anchor)) continue;
      const group = actions(item);
      sources.set(group, { anchor, key: key + anchor.href });
      const row = anchor.parentElement;
      if (rank === 3 && row.childElementCount === 1 && row !== document.body) row.classList.add("pt-title-line");
      if (rank < 3) group.classList.add("pt-below");
      anchor.after(group);
      mounts.set(anchor, { key: key + anchor.href, group, rank, host, row });
    }
  }

  function schedule() {
    if (!timer) timer = setTimeout(renderPage, 100);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    let changed = false;
    for (const [key, change] of Object.entries(changes)) {
      if (key === "libraryLocation") connect.hidden = !change.newValue?.pending;
      if (!key.startsWith("artist:")) continue;
      const uid = key.slice(7);
      if (change.newValue) records[uid] = PT.normalizeRecord(change.newValue);
      else delete records[uid];
      changed = true;
    }
    if (changed) refresh();
  });
  chrome.storage.local.get("libraryLocation").then(({ libraryLocation }) => {
    connect.hidden = !libraryLocation?.pending;
  });
  PT.readLibrary().then((data) => { records = data; refresh(); });
  new MutationObserver((changes) => {
    if (changes.some((c) => !dock.contains(c.target) && !picker?.contains(c.target) &&
      (c.type === "attributes" || c.type === "characterData" || [...c.addedNodes, ...c.removedNodes].some((node) =>
        node.nodeType === 1 && !node.classList.contains("pt-actions"))))) schedule();
  }).observe(document.body, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["href", "src", "srcset"] });
  window.addEventListener("scroll", animate, { capture: true, passive: true });
  window.addEventListener("resize", animate);
  window.addEventListener("load", (event) => {
    if (viewer && event.target instanceof HTMLImageElement && !picker?.contains(event.target)) schedule();
  }, true);
  window.addEventListener("popstate", schedule);
  window.navigation?.addEventListener("navigatesuccess", schedule);
})();
