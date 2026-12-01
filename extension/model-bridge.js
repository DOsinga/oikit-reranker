(() => {
  const REMOVED_ELEMENTS = 'script, style, noscript, iframe, object, embed, svg, canvas';

  globalThis.rerankerModel = {
    capture() {
      const root = document.documentElement;
      if (!root) return { error: 'Page has no inspectable document.' };
      const clone = root.cloneNode(true);
      clone.querySelectorAll(REMOVED_ELEMENTS).forEach(element => element.remove());
      return { url: location.href, title: document.title, html: clone.outerHTML };
    },

    extractCards(cardSelector) {
      try {
        const cards = [...document.querySelectorAll(cardSelector)];
        return {
          cardSelector,
          count: cards.length,
          texts: cards.map(card => (card.innerText ?? card.textContent ?? '').trim()),
        };
      } catch (error) {
        return { error: `Invalid card selector: ${error?.message ?? error}` };
      }
    },
  };
})();
