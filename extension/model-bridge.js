(() => {
  const REMOVED_ELEMENTS = 'script, style, noscript, iframe, object, embed, svg, canvas';
  const MAX_CARDS = 50;
  const MAX_CARD_TEXT = 800;
  const MAX_QUERY = 300;
  const SEARCH_FIELDS = 'input[type="search"], input[role="searchbox"], textarea[role="searchbox"], [role="search"] input[type="text"], [role="search"] input:not([type]), [role="search"] textarea';
  const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible';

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
    return distinct.length === 1 && distinct[0].length <= MAX_QUERY ? distinct[0] : null;
  }

  globalThis.rerankerModel = {
    capture() {
      const root = document.documentElement;
      if (!root) return { error: 'Page has no inspectable document.' };
      const clone = root.cloneNode(true);
      clone.querySelectorAll(REMOVED_ELEMENTS).forEach(element => element.remove());
      return { url: location.href, title: document.title, html: clone.outerHTML };
    },

    extractCards(cardSelector, expectedUrl) {
      if (location.href !== expectedUrl) return { error: 'The active page changed. Inspect again.' };
      let cards;
      try {
        cards = [...document.querySelectorAll(cardSelector)].filter(visible);
      } catch (error) {
        return { error: `Invalid card selector: ${error?.message ?? error}` };
      }
      if (!cards.length) return { error: 'The selector matched no visible result cards.' };
      if (cards.length > MAX_CARDS) return { error: `More than ${MAX_CARDS} result cards matched; this version cannot rank the entire list.` };
      const results = cards.map((card, index) => ({
        id: index + 1,
        text: card.innerText?.trim().slice(0, MAX_CARD_TEXT) ?? '',
      }));
      if (results.some(result => !result.text)) return { error: 'Some result cards have no readable text.' };
      return { query: findQuery(cards), results };
    },
  };
})();
