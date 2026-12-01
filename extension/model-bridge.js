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

    sortCardsAlphabetically(cardSelector) {
      try {
        const cards = [...document.querySelectorAll(cardSelector)];
        const markers = cards.map(() => document.createComment('oi-kit-card'));
        cards.forEach((card, index) => card.replaceWith(markers[index]));
        const sorted = cards.slice().sort((left, right) => {
          const leftText = (left.innerText ?? left.textContent ?? '').trim();
          const rightText = (right.innerText ?? right.textContent ?? '').trim();
          return leftText.localeCompare(rightText, undefined, { sensitivity: 'base', numeric: true });
        });
        markers.forEach((marker, index) => marker.replaceWith(sorted[index]));
        return {
          cardSelector,
          count: sorted.length,
          texts: sorted.map(card => (card.innerText ?? card.textContent ?? '').trim()),
        };
      } catch (error) {
        return { error: `Could not reorder cards: ${error?.message ?? error}` };
      }
    },
  };
})();
