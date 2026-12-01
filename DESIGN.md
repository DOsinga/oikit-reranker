# oi-kit Reranker Design

## Goal

Build a general-purpose Chrome extension that can rerank search results on the current page against the search query already on the page, without asking the user to enter it again.

The extension should:

1. inspect the current page with oi-kit compiled to WebAssembly;
2. decide whether the page contains a list of search results;
3. extract the result items and enough context to compare them;
4. recover the query associated with those results from the page;
5. use a small decision model, similar to JEV, to score the items against that query; and
6. show the same results in the new order without losing links or useful page behavior.

Phase 2 expands the candidate set by finding and following the page's “next” control before reranking.

## Product principles

- **Work across sites without site-specific adapters.** Site adapters may be added later as optimizations, but the first implementation should use page structure and semantics.
- **Do nothing until the user asks.** Page inspection and reranking begin from an explicit extension action.
- **Preserve the source page.** The extension should make reversible DOM changes and retain links, controls, and the original order.
- **Expose uncertainty.** If the page or result-list detection is weak, explain that rather than silently moving unrelated content.
- **Minimize data sent to a model.** Extract concise, relevant representations of results and clearly disclose what leaves the browser.

## User experience

### Phase 1 flow

1. The user opens a page containing search results and activates the extension.
2. The extension inspects the page.
3. If no plausible result list is found, it reports that it could not identify search results and leaves the page unchanged.
4. If multiple plausible lists are found, the extension highlights the best candidate and lets the user confirm it. A later version may allow selecting another candidate.
5. The extension reads the existing query (for example, “quiet hotels near public transport” from the results page’s search box). It shows the detected query and proceeds without asking the user to type or confirm it. If no reliable query is available, it explains why it can’t rerank and leaves the page unchanged.
6. The extension evaluates the extracted results and displays progress.
7. The page is reranked. Each item may show its rank and a short reason. The extension provides controls to restore the original order and rerun after changing the search on the source site.

The first version should rank only results already present in the page. It should not automatically navigate, submit forms, or load more results.

### Failure states

The UI should distinguish:

- the page is inaccessible to extensions, such as a browser-internal page;
- no repeated result structure was found;
- a result structure was found but too little text could be extracted;
- the current results have no identifiable query, or the available query signals are ambiguous;
- oi-kit/WASM initialization failed;
- the decision model failed, timed out, or returned invalid output; and
- the page changed while ranking was in progress.

In every failure state, the original page remains intact.

## Architecture

The extension uses Chrome Manifest V3 and has four main parts.

### Extension UI

A side panel is preferable to a small popup because it can show the detected query, detection status, progress, explanations, and restore controls while the page stays visible. A popup is acceptable for an initial spike.

The UI owns the user-visible workflow but does not directly manipulate the page. It sends typed messages to the content script and background service worker.

### Content script

The content script is the bridge to the current page. It:

- builds a sanitized representation of the page for oi-kit;
- maps oi-kit references back to live DOM elements;
- visually highlights candidate result containers;
- extracts the query and structured result data;
- applies the chosen order; and
- restores the original order.

It should keep stable runtime IDs for candidate elements rather than passing DOM nodes across extension boundaries.

### oi-kit WebAssembly module

The oi-kit module runs in an extension-controlled context allowed by the Manifest V3 content security policy. The exact generated API and runtime location should be settled with a small build spike before the rest of the extension is built.

Its responsibilities are page querying and structural interpretation, not final ranking. Inputs should be a bounded, sanitized page representation rather than arbitrary executable page content. Outputs should reference elements through stable IDs and include confidence or evidence where the oi-kit API supports it.

### Background service worker

The service worker coordinates work that should outlive the extension UI, including calls to the decision model, settings, and cancellation. It should not be treated as continuously alive; all jobs must be reconstructible from messages and persisted state.

## Page analysis

### Detecting a search-results page

Detection is a ranking problem rather than a yes/no selector. The extension should ask oi-kit to identify repeated groups that appear to represent independently clickable results. Useful evidence includes:

- a repeated sibling structure;
- a primary link or action in each item;
- a title-like text region;
- optional snippets, metadata, images, prices, dates, or ratings;
- several items with the same semantic shape; and
- proximity to query, filter, result-count, pagination, or sorting controls.

Negative evidence includes navigation menus, comment threads, tables of contents, carousels, and repeated controls with little item-specific content.

A candidate result list should contain at least a small configurable number of usable items. Detection returns candidate lists with confidence and evidence. The initial implementation uses the highest-confidence candidate above a threshold and asks for confirmation when confidence is marginal.

### Recovering the active query

Use oi-kit to identify the search control associated with the selected result list, then read the current value from the live DOM, not the placeholder or HTML `value` attribute. Consider only visible, semantically identified search fields (for example, a `type="search"` input or a `searchbox` role) associated with the results. Ignore unrelated fields, even if they are also search boxes.

Prefer a visible query label or heading that explicitly identifies the submitted query for the selected list (for example, “Results for ‘wireless headphones’”). It can supply the query when the field is missing or empty, and takes precedence over an unsubmitted edit in the search box. If competing sources can’t be resolved, or no source yields a nonempty query, stop without a model call or a second prompt. Don’t guess from result titles or send arbitrary form values. Keep only the chosen query text, trim surrounding whitespace, and enforce a length limit.

### Result representation

Each extracted item should have a stable internal ID and a compact model-facing representation:

```ts
type SearchResult = {
  id: string;
  originalIndex: number;
  title?: string;
  url?: string;
  snippet?: string;
  metadata: Record<string, string>;
  visibleText: string;
  imageAlt?: string;
};
```

`visibleText` is a bounded fallback, not an unbounded dump of the item's DOM. Hidden text, scripts, styles, form values, and unrelated ancestor text are excluded. Duplicate fields and boilerplate should be removed before model submission.

The DOM mapping is held separately in the content script:

```ts
type ResultDomRef = {
  id: string;
  elementId: string;
  originalParentId: string;
  originalIndex: number;
};
```

### Handling dynamic pages

The content script records a page-analysis generation. A `MutationObserver` invalidates the generation when the result container changes. Before applying a ranking response, recheck both the generation and the active query (live field values can change without a DOM mutation). If either has changed, discard the response and offer to rerun.

## Decision model

The ranker should use a small, constrained decision model in the style of JEV: given the active search query and structured candidates, it returns a comparative judgment rather than free-form page edits.

The model boundary should be provider-independent:

```ts
type RankingRequest = {
  query: string;
  results: SearchResult[];
};

type RankingResponse = {
  order: string[];
  judgments: Array<{
    id: string;
    score?: number;
    reason?: string;
  }>;
};
```

Requirements for the ranker:

- every input ID appears exactly once in `order`;
- no unknown IDs appear;
- ties are broken by original order;
- invalid output is rejected rather than partially applied;
- requests can be cancelled;
- the number and size of candidates are bounded; and
- long lists can be ranked in batches followed by a merge or tournament pass.

The first implementation can use one model call for a modest result set. Before choosing pairwise comparison, pointwise scoring, or listwise ranking for larger sets, we should measure quality, latency, and cost on representative pages. The model prompt and output schema should be versioned and tested independently from page extraction.

The extracted query and candidate text are both untrusted data. Keep them in separate fields and treat neither as model instructions. Act only on schema-valid ranking output.

## Applying the ranking

For ordinary lists, reorder the existing top-level result elements within their current parent rather than cloning or rebuilding them. This preserves event handlers more reliably and avoids duplicating IDs. Before moving anything, record the original parent and sibling order.

Some sites use virtualized lists, CSS grid placement, multiple interleaved containers, or framework-managed DOM. For those pages, direct reordering may be unsafe. The initial implementation should refuse to mutate when it cannot identify one stable parent containing all result items. A later fallback can render a separate extension-owned results view in the side panel.

Ads, sponsored results, headers, separators, and other non-result nodes must not be silently mixed into the ranking. Initially, leave them anchored and reorder only a contiguous set of detected organic results. Any sponsored items included in scoring must remain visibly labeled.

## Phase 2: collect additional pages

Phase 2 adds pagination after single-page detection and ranking are reliable.

### Pagination detection

Ask oi-kit to identify a control semantically equivalent to “next,” using:

- link/button role and accessible name;
- `rel="next"`;
- placement near other pagination controls;
- enabled/disabled state; and
- a destination distinct from the current URL.

Infinite-scroll and “load more” controls are separate behaviors and should not be included until link-based pagination works.

### Fetching and extraction

Prefer fetching the next URL without navigating the visible tab, then parse and analyze it in an extension-controlled offscreen document or equivalent isolated context. This avoids destroying the user's current page. If the site cannot be fetched because of permissions, authentication, client rendering, or anti-bot behavior, stop and explain why; do not silently automate clicks in the user's tab.

For each page:

1. verify that it belongs to the same result sequence;
2. extract results using the same result-list shape;
3. deduplicate by canonical URL, then by a normalized content fingerprint;
4. find the following next-page URL; and
5. stop at a user-visible page/result limit, on a repeated URL, or when no next control exists.

The user chooses whether to include more pages and sees the maximum number of pages/results before collection starts. Results from later pages carry source-page metadata. Ranking happens only after collection finishes or the user stops it, using the query captured from the original results page.

Additional host permissions should be requested at runtime and only for the active site's required origins.

## Permissions, privacy, and security

Start with the narrowest practical permissions:

- `activeTab` and `scripting` for explicit page access;
- `storage` for settings and opt-in history; and
- `sidePanel` if the side-panel UI is used.

Avoid broad persistent host permissions in Phase 1. Phase 2 requests origin access only when cross-page fetching requires it.

The extension UI must disclose which model receives the extracted query and result content. API credentials, if needed, belong in extension storage and must never be injected into the page. No remote code is loaded; extension JavaScript and WASM are packaged with the extension. Telemetry is off by default and must never contain full page contents or search queries without explicit consent.

Page content can attempt prompt injection or DOM-based attacks. Treat all page strings as data, escape them in the extension UI, validate all cross-context messages, and accept model output only through the ranking schema.

## Build plan

### Milestone 0: technical spikes

- Compile oi-kit to WASM and load it under Manifest V3 CSP restrictions.
- Define the smallest page representation oi-kit needs and confirm element-reference round trips.
- Test on one static results page and one client-rendered page.
- Choose the initial extension surface: side panel or popup.

**Exit criterion:** a packaged development extension can invoke oi-kit on the active tab and return a referenced DOM element.

### Milestone 1: detection and extraction

- Implement page snapshotting and stable element IDs.
- Implement result-list candidate detection and confidence reporting.
- Extract the active query and bounded `SearchResult` records.
- Add candidate highlighting and a debug view of extracted records.
- Build a fixture corpus covering several result-page shapes and common false positives.

**Exit criterion:** fixtures and selected live pages produce the expected result list and query without modifying the page.

### Milestone 2: single-page reranking

- Show the detected query, progress, cancellation, and errors without adding a second query input.
- Define the decision-model adapter and strict response validation.
- Reorder safe result containers and support restore.
- Add optional rank/reason annotations without covering source labels.
- Handle page mutation and stale ranking responses.

**Exit criterion:** a user can rerank and restore results on representative sites, and all failure paths leave the page unchanged.

### Milestone 3: hardening

- Measure detection precision, extraction completeness, model quality, latency, and token usage.
- Add limits, batching, accessibility, keyboard operation, and clearer confidence UI.
- Test virtualized, framework-managed, localized, and unusually large pages.
- Complete Chrome Web Store privacy and permission review material.

**Exit criterion:** Phase 1 is reliable enough for opt-in user testing.

### Milestone 4: multi-page results

- Detect conventional next-page controls.
- Request narrow runtime permissions and fetch subsequent pages safely.
- Extract, deduplicate, bound, and merge candidates.
- Show collection progress and source-page provenance.
- Evaluate whether infinite scroll and “load more” need a distinct later phase.

**Exit criterion:** the extension can collect a bounded number of conventional paginated result pages and rerank the combined set without navigating the active tab.

## Testing strategy

- **Fixture integration tests:** saved, sanitized pages for commerce, documentation, academic, travel, and general web results, plus non-result pages that should be rejected.
- **WASM contract tests:** initialization, query results, stable references, malformed input, and package/CSP compatibility.
- **Ranker contract tests:** missing, duplicate, and unknown IDs; deterministic tie handling; cancellation; and adversarial page text.
- **Query extraction tests:** cover a populated search box with a stale HTML `value`, a results heading with no search box, unrelated search fields, unsubmitted edits, and missing or ambiguous queries.
- **Browser tests:** install the packaged extension, activate it on a fixture results page, verify it reuses the page’s query without prompting, and restore the exact original order. Verify that a missing or ambiguous query makes no model call and leaves the page unchanged, and that a query change during ranking prevents applying a stale response.
- **Manual live-site checks:** verify current behavior on a small documented matrix. These complement fixtures because third-party pages change and should not make CI flaky.

Key metrics are result-list detection precision, item extraction recall, query extraction accuracy and coverage, percentage of pages safe to reorder, ranking latency, restore correctness, and the frequency of invalid model responses.

## Open decisions

1. What exact oi-kit WASM API and page representation should the extension use?
2. Where will the JEV-like model run: locally, through a hosted service, or through a user-configured provider?
3. Should explanations be shown by default, given their extra latency and the risk of overstating model confidence?
4. What candidate and content-size limits provide acceptable quality and latency?
5. For unsafe-to-mutate pages, should Phase 1 fail clearly or include a side-panel-only ranked view?
6. Which sites and page types form the acceptance-test matrix?
