(() => {
  if (globalThis.rerankerModel) return;
  const MAX_HTML = 60_000;
  const MAX_RESULTS = 100;
  const text = element => (element?.innerText ?? element?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const select = (root, selector) => {
    if (!selector) return null;
    try { return root.querySelector(selector); } catch { throw new Error(`Invalid selector: ${selector}`); }
  };

  globalThis.rerankerModel = {
    capture() {
      const root = document.querySelector('main, [role="main"]') ?? document.body;
      if (!root) throw new Error('Page has no inspectable body.');
      const clone = root.cloneNode(true);
      clone.querySelectorAll('script, style, noscript, iframe, object, embed, svg, canvas').forEach(node => node.remove());
      clone.querySelectorAll('*').forEach(node => {
        for (const attribute of [...node.attributes]) {
          if (attribute.name.startsWith('on') || ['style', 'srcset'].includes(attribute.name)) node.removeAttribute(attribute.name);
        }
      });
      const html = clone.outerHTML;
      return {
        url: location.href,
        title: document.title.slice(0, 300),
        html: html.slice(0, MAX_HTML),
        truncated: html.length > MAX_HTML,
      };
    },

    extract(recipe) {
      const container = select(document, recipe.containerSelector);
      if (!container) {
        const landmarks = [...document.querySelectorAll('main, [role="main"], section, ul, ol')]
          .slice(0, 12)
          .map(element => `${element.localName}${element.id ? `#${element.id}` : ''}${[...element.classList].slice(0, 3).map(name => `.${name}`).join('')}`);
        throw new Error(`Container selector did not match: ${JSON.stringify(recipe.containerSelector)}. Visible structural candidates: ${landmarks.join(', ') || '(none)'}.`);
      }
      let items;
      try { items = [...container.querySelectorAll(recipe.itemSelector)]; } catch { throw new Error('Recipe item selector is invalid.'); }
      if (items.length < 2 || items.length > MAX_RESULTS) throw new Error(`Recipe matched ${items.length} items; expected 2–${MAX_RESULTS}.`);
      const results = items.map((item, index) => {
        const title = text(select(item, recipe.titleSelector)).slice(0, 300);
        const link = select(item, recipe.linkSelector);
        if (!title || !(link instanceof HTMLAnchorElement) || !link.href) throw new Error(`Recipe could not extract result ${index + 1}.`);
        return {
          id: `result-${index + 1}`,
          originalIndex: index,
          title,
          url: link.href,
          snippet: text(select(item, recipe.snippetSelector)).slice(0, 800),
        };
      });
      const queryElement = select(document, recipe.querySelector);
      const query = (queryElement instanceof HTMLInputElement || queryElement instanceof HTMLTextAreaElement
        ? queryElement.value : text(queryElement)).slice(0, 500).trim();
      return { query, results };
    },
  };
})();
