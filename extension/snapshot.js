// Shared by the side panel and the isolated-world bridge. Only structural data
// crosses into WASM; actual element references stay with the source document.
globalThis.snapshotResultLists = function (doc) {
  const refs = new Map();
  const lists = [];
  const mains = doc.querySelectorAll('main, [role="main"]');
  if (mains.length !== 1) return { lists, refs };
  const roots = mains[0].querySelectorAll('ul, ol');
  if (roots.length > 32) throw new Error('Too many lists for this spike.');
  for (const root of roots) {
    if (root.children.length > 100) throw new Error('List exceeds the spike size limit.');
    const item_ids = [];
    for (const item of root.children) {
      if (item.localName !== 'li') continue;
      const heading = item.querySelector('h2, h3, h4');
      const link = heading?.querySelector('a[href]') ?? heading?.closest('a[href]');
      if (!link || !item.contains(link)) continue;
      const id = refs.size + 1;
      refs.set(id, { item, heading });
      item_ids.push(id);
    }
    lists.push({ tag: root.localName, item_ids, child_count: root.children.length });
  }
  return { lists, refs };
};
