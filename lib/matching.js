var PT = globalThis.PT || (globalThis.PT = {});

// One work lookup proposes a UID. Its public catalog then checks every
// distinct marked ID, so a folder with mixed authors cannot win by majority.
PT.identifyAuthor = async function identifyAuthor(scan, getOwner, getCatalog) {
  const strong = PT.KINDS.flatMap((kind) => scan[kind].map((id) => ({ kind, id })));
  const hints = scan.uncertain.filter((file) => file.candidates.length === 1)
    .map(({ kind, candidates }) => ({ kind, id: candidates[0] }));
  const samples = strong.length ? strong : hints;
  if (!samples.length) throw new Error("没有可用的作品 ID。请粘贴任一作品链接或作者主页。");
  let user;
  let sample;
  let lastError;
  for (sample of samples.slice(-3).reverse()) {
    try {
      user = await getOwner(sample);
      if (PT.isId(user?.userId)) break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!PT.isId(user?.userId)) throw lastError || new Error("作品不可访问，无法核对作者。");
  const catalog = await getCatalog(user.userId);
  const sets = { illusts: new Set(catalog.illusts), novels: new Set(catalog.novels) };
  const conflicts = strong.filter(({ kind, id }) => !sets[kind].has(id));
  const verified = strong.length - conflicts.length;
  const automatic = verified >= 2 && !conflicts.length;
  let reason = `${verified} 件不同作品与该作者的作品列表一致。`;
  if (conflicts.length) reason = `有 ${conflicts.length} 件作品不在此作者列表，可能混入其他作者或作品已下架。`;
  else if (!strong.length) reason = `仅从文件名数字 ${sample.id} 推测，请检查作品后确认。`;
  else if (!automatic) reason = "仅有一件可核对的作品，请确认。";
  return { user, sample, automatic, reason, conflicts, catalog };
};
