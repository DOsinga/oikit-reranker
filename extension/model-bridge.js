(() => {
  const MAX_RESULTS = 100;
  const MAX_CANDIDATES = 12;
  const MAX_SAMPLE_HTML = 4_000;
  const text = element => (element?.innerText ?? element?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const select = (root, selector) => {
    if (!selector) return null;
    try { return root.querySelector(selector); } catch { throw new Error(`Invalid selector: ${selector}`); }
  };
  const unique = selector => {
    try { return document.querySelectorAll(selector).length === 1; } catch { return false; }
  };
  const selectorFor = element => {
    if (element.id) {
      const selector = `#${CSS.escape(element.id)}`;
      if (unique(selector)) return selector;
    }
    for (const name of ['data-testid', 'role']) {
      const value = element.getAttribute(name);
      if (value) {
        const selector = `[${name}="${CSS.escape(value)}"]`;
        if (unique(selector)) return selector;
      }
    }
    const parts = [];
    for (let node = element; node && node !== document.body; node = node.parentElement) {
      let part = node.localName;
      const testId = node.getAttribute('data-testid');
      const role = node.getAttribute('role');
      if (testId) part += `[data-testid="${CSS.escape(testId)}"]`;
      else if (role) part += `[role="${CSS.escape(role)}"]`;
      const siblings = node.parentElement ? [...node.parentElement.children].filter(child => child.localName === node.localName) : [];
      if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
      parts.unshift(part);
      const selector = parts.join(' > ');
      if (unique(selector)) return selector;
    }
    return parts.join(' > ');
  };
  const sample = element => {
    const clone = element.cloneNode(true);
    clone.querySelectorAll('script, style, noscript, iframe, object, embed, svg, canvas').forEach(node => node.remove());
    for (const node of [clone, ...clone.querySelectorAll('*')]) {
      for (const attribute of [...node.attributes]) {
        if (!['id', 'role', 'data-testid', 'name', 'href', 'aria-label'].includes(attribute.name)) node.removeAttribute(attribute.name);
        else if (attribute.value.length > 500) node.setAttribute(attribute.name, attribute.value.slice(0, 500));
      }
    }
    return clone.outerHTML.slice(0, MAX_SAMPLE_HTML);
  };

  globalThis.rerankerModel = {
    version: 2,
    capture() {
      const root = document.querySelector('main, [role="main"]') ?? document.body;
      if (!root) return { error: 'Page has no inspectable body.' };
      const candidates = [...root.querySelectorAll('*')].map(element => {
        const children = [...element.children];
        if (children.length < 2 || children.length > MAX_RESULTS) return null;
        const linked = children.filter(child => child.querySelector('a[href]'));
        if (linked.length / children.length < 0.6) return null;
        const repeatedTags = Math.max(...Object.values(children.reduce((counts, child) => {
          counts[child.localName] = (counts[child.localName] ?? 0) + 1;
          return counts;
        }, {})));
        const score = (element.getAttribute('role') === 'list' ? 1000 : 0)
          + (/list|results/i.test(element.getAttribute('data-testid') ?? '') ? 500 : 0)
          + (element.id ? 100 : 0) + repeatedTags + linked.length;
        return {
          score,
          selector: selectorFor(element),
          itemCount: children.length,
          samples: children.filter(child => child.querySelector('a[href]')).slice(0, 3).map(sample),
        };
      }).filter(Boolean).sort((a, b) => b.score - a.score).slice(0, MAX_CANDIDATES)
        .map(({ score, ...candidate }) => candidate);
      const queryControls = [...document.querySelectorAll('input[type="search"], input[name], [role="search"] input, h1')]
        .slice(0, 12).map(element => ({ selector: selectorFor(element), value: (element.value ?? text(element)).slice(0, 300) }));
      return { url: location.href, title: document.title.slice(0, 300), candidates, queryControls };
    },

    extract(recipe) {
      try {
        const container = select(document, recipe.containerSelector);
        if (!container) throw new Error(`Container selector did not match: ${JSON.stringify(recipe.containerSelector)}.`);
        let items;
        try { items = [...container.querySelectorAll(recipe.itemSelector)]; } catch { throw new Error(`Invalid item selector: ${JSON.stringify(recipe.itemSelector)}.`); }
        if (items.length < 2 || items.length > MAX_RESULTS) throw new Error(`Recipe matched ${items.length} items; expected 2–${MAX_RESULTS}.`);
        const results = items.map((item, index) => {
          const title = text(select(item, recipe.titleSelector)).slice(0, 300);
          const link = select(item, recipe.linkSelector);
          if (!title || !(link instanceof HTMLAnchorElement) || !link.href) throw new Error(`Recipe could not extract result ${index + 1}.`);
          return { id: `result-${index + 1}`, originalIndex: index, title, url: link.href, snippet: text(select(item, recipe.snippetSelector)).slice(0, 800) };
        });
        const queryElement = select(document, recipe.querySelector);
        const query = (queryElement instanceof HTMLInputElement || queryElement instanceof HTMLTextAreaElement
          ? queryElement.value : text(queryElement)).slice(0, 500).trim();
        return { query, results };
      } catch (error) {
        return { error: error?.message ?? String(error) };
      }
    },
  };
})();
