(() => {
  const REMOVED_ELEMENTS = 'script, style, noscript, iframe, object, embed, svg, canvas';
  const SEARCH_FIELDS = 'input[type="search"], input[role="searchbox"], textarea[role="searchbox"], [role="search"] input[type="text"], [role="search"] input:not([type]), [role="search"] textarea';
  const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible';
  const state = globalThis.rerankerState ??= {};

  function findQuery(cards) {
    const main = cards[0].closest('main, [role="main"]');
    const scope = main && cards.every(card => main.contains(card)) ? main : document;
    // Prefer a submitted query stated in a results heading over an in-progress edit.
    const headlines = [...scope.querySelectorAll('h1, h2, [role="heading"]')]
      .filter(heading => visible(heading) && !cards.some(card => card.contains(heading)))
      .map(heading => heading.innerText.trim().match(/^\s*(?:(?:search\s+)?results\s+for|you\s+searched\s+for)\s*:?\s+(.+)$/i)?.[1])
      .filter(Boolean)
      .map(text => text.replace(/^(?:“(.*)”|"(.*)")$/, (_, curly, straight) => curly ?? straight).trim());
    const queries = root => [...root.querySelectorAll(SEARCH_FIELDS)]
      .filter(field => ['search', 'text', 'textarea'].includes(field.type) && visible(field) && !cards.some(card => card.contains(field)))
      .map(field => field.value.trim());
    const local = headlines.length || scope === document ? [] : queries(scope);
    const distinct = [...new Set((headlines.length ? headlines : local.length ? local : queries(document)).filter(Boolean))];
    return distinct.length === 1 ? distinct[0] : null;
  }

  function readCards(cards) {
    return cards.map((card, index) => ({ id: index + 1, text: card.innerText?.trim() ?? '' }));
  }

  globalThis.rerankerModel = {
    capture() {
      const root = document.documentElement;
      if (!root) return { error: 'Page has no inspectable document.' };
      const clone = root.cloneNode(true);
      clone.querySelectorAll(REMOVED_ELEMENTS).forEach(element => element.remove());
      return { url: location.href, title: document.title, html: clone.outerHTML };
    },

    extractCards(cardSelector) {
      if (state.prepared?.cardSelector === cardSelector
          && state.prepared.cards.every(card => card.isConnected)
          && state.prepared.markers.every(marker => marker.isConnected)) {
        // Keep IDs tied to the original nodes, but re-read page data for WASM's stale check.
        const { cards } = state.prepared;
        return {
          query: findQuery(cards),
          results: readCards(cards),
        };
      }
      state.prepared?.markers.forEach(marker => marker.remove());
      let cards;
      try {
        cards = [...document.querySelectorAll(cardSelector)].filter(visible);
      } catch (error) {
        return { error: `Invalid card selector: ${error?.message ?? error}` };
      }
      if (!cards.length) return { error: 'The selector matched no visible result cards.' };
      const results = readCards(cards);
      if (results.some(result => !result.text)) return { error: 'Some result cards have no readable text.' };
      const markers = cards.map(() => document.createComment('oi-kit-card'));
      cards.forEach((card, index) => card.before(markers[index]));
      const extraction = { query: findQuery(cards), results };
      state.prepared = { cardSelector, cards, markers };
      return extraction;
    },

    reorderCards(order) {
      const prepared = state.prepared;
      if (!prepared) return { error: 'No result cards have been prepared.' };
      if (prepared.cards.some(card => !card.isConnected) || prepared.markers.some(marker => !marker.isConnected)) {
        return { error: 'The page changed while the cards were being ranked.' };
      }
      const expected = prepared.cards.map((_, index) => index + 1);
      if (!Array.isArray(order) || order.length !== expected.length
          || [...order].sort((left, right) => left - right).some((id, index) => id !== expected[index])) {
        return { error: 'The ranking is not a permutation of the result-card IDs.' };
      }
      const ranked = order.map(id => prepared.cards[id - 1]);
      if (ranked.every((card, index) => prepared.markers[index].nextSibling === card)) {
        return { count: ranked.length, changed: false };
      }
      prepared.cards.forEach(card => card.remove());
      prepared.markers.forEach((marker, index) => marker.after(ranked[index]));
      return { count: ranked.length, changed: true };
    },
  };
})();
