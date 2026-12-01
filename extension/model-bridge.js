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
          fragments: cards.map(card => card.outerHTML),
        };
      } catch (error) {
        return { error: `Invalid card selector: ${error?.message ?? error}` };
      }
    },

    reorderCards(cardSelector, scores) {
      try {
        const cards = [...document.querySelectorAll(cardSelector)].map((card, index) => ({
          card,
          score: scores[index],
          text: (card.innerText ?? card.textContent ?? '').trim(),
        }));
        if (scores.length !== cards.length || scores.some(score => !Number.isFinite(score))) {
          throw new Error(`Expected ${cards.length} finite scores, received ${scores.length}.`);
        }
        const markers = cards.map(() => document.createComment('oi-kit-card'));
        cards.forEach(({ card }, index) => card.replaceWith(markers[index]));
        const sorted = cards.slice().sort((left, right) => left.score - right.score);
        markers.forEach((marker, index) => marker.replaceWith(sorted[index].card));
        return {
          cardSelector,
          count: sorted.length,
          scores: sorted.map(({ score }) => score),
          texts: sorted.map(({ text }) => text),
        };
      } catch (error) {
        return { error: `Could not reorder cards: ${error?.message ?? error}` };
      }
    },
  };
})();
