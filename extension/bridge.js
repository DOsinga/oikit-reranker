// Reinjectable after navigation; isolated-world state never touches the DOM.
(() => {
  if (globalThis.rerankerSpike) return;
  let current;
  globalThis.rerankerSpike = {
    capture() {
      current = { ...snapshotResultLists(document), token: Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-"), url: location.href };
      return { token: current.token, lists: current.lists };
    },
    resolve(token, ids) {
      if (current?.token !== token || location.href !== current.url) return null;
      const fresh = snapshotResultLists(document);
      if (JSON.stringify(fresh.lists) !== JSON.stringify(current.lists)) return null;
      for (const [id, old] of current.refs) {
        const latest = fresh.refs.get(id);
        if (latest?.item !== old.item || latest.heading !== old.heading) return null;
      }
      const matches = ids.map(id => current.refs.get(id));
      if (matches.some(match => !match)) return null;
      return matches.map(({ heading }) => heading.textContent.slice(0, 160).trim());
    },
  };
})();
