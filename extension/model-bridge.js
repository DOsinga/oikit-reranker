(() => {
  const REMOVED_ELEMENTS = 'script, style, noscript, iframe, object, embed, svg, canvas';
  const state = globalThis.rerankerState ??= { runs: new Map() };

  globalThis.rerankerModel = {
    capture() {
      const root = document.documentElement;
      if (!root) return { error: 'Page has no inspectable document.' };
      const clone = root.cloneNode(true);
      clone.querySelectorAll(REMOVED_ELEMENTS).forEach(element => element.remove());
      return { url: location.href, title: document.title, html: clone.outerHTML };
    },

    prepareCards(cardSelector) {
      try {
        const cards = [...document.querySelectorAll(cardSelector)];
        const markers = cards.map(() => document.createComment('oi-kit-card'));
        cards.forEach((card, index) => card.before(markers[index]));
        const runId = crypto.randomUUID();
        state.runs.set(runId, {
          cardSelector,
          cards,
          markers,
          texts: cards.map(card => (card.innerText ?? card.textContent ?? '').trim()),
        });
        return { runId, fragments: cards.map(card => card.outerHTML) };
      } catch (error) {
        return { error: `Invalid card selector: ${error?.message ?? error}` };
      }
    },

    reorderCards(runId, scores) {
      try {
        const run = state.runs.get(runId);
        if (!run) throw new Error('The prepared cards are no longer available.');
        if (!Array.isArray(scores) || scores.length !== run.cards.length || scores.some(score => !Number.isFinite(score))) {
          throw new Error(`Expected ${run.cards.length} finite scores, received ${scores?.length ?? 0}.`);
        }
        if (run.cards.some(card => !card.isConnected) || run.markers.some(marker => !marker.isConnected)) {
          throw new Error('The page changed while the cards were being scored.');
        }
        const sorted = run.cards.map((card, index) => ({
          card,
          score: scores[index],
          text: run.texts[index],
        })).sort((left, right) => right.score - left.score);
        run.cards.forEach(card => card.remove());
        run.markers.forEach((marker, index) => marker.replaceWith(sorted[index].card));
        state.runs.delete(runId);
        return {
          cardSelector: run.cardSelector,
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
