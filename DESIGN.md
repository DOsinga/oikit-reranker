# oi-kit Reranker Design

## Goal

Build a general-purpose Chrome extension that can rerank search results on the current page according to a criterion supplied by the user.

The extension should:

1. inspect the current page with oi-kit compiled to WebAssembly;
2. decide whether the page contains a list of search results;
3. extract the result items and enough context to compare them;
4. ask the user what they care about;
5. use a small decision model, similar to JEV, to score the items against that criterion; and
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
2. The extension begins inspecting the page while the side panel asks for the criterion.
3. If no plausible result list is found, it reports that it could not identify search results and leaves the page unchanged.
4. If multiple plausible lists are found, the extension highlights the best candidate and lets the user confirm it. A later version may allow selecting another candidate.
5. The extension asks for a criterion, for example:
   - “Best laptop for travel and software development under $1,500”
   - “Most relevant papers for evaluating retrieval systems”
   - “Hotels that are quiet and close to public transport”
6. The extension evaluates the extracted results and displays progress.
7. The page is reranked. Each item may show its rank and a short reason. The extension provides controls to restore the original order and rerun with a different criterion.

The first version should rank only results already present in the page. It should not automatically navigate, submit forms, or load more results.

### Failure states

The UI should distinguish:

- the page is inaccessible to extensions, such as a browser-internal page;
- no repeated result structure was found;
- a result structure was found but too little text could be extracted;
- oi-kit/WASM initialization failed;
- the decision model failed, timed out, or returned invalid output; and
- the page changed while ranking was in progress.

In every failure state, the original page remains intact.

## Architecture

The extension uses Chrome Manifest V3 and has four main parts.

### Extension UI

The side panel is the required extension surface. It holds the criterion, detection status, progress, explanations, restore controls, and the extension-owned combined-results view needed in Phase 2. Asking for the criterion can proceed in parallel with page detection.

The side panel owns the user-visible workflow and model calls while it is open, but does not directly manipulate the page. It sends typed messages to the content script. Model requests are cancelled if the panel closes; Phase 1 does not promise that an interrupted ranking job can resume.

### Content script

The content script is the bridge to the current page. It:

- builds a sanitized representation of the page for oi-kit;
- maps oi-kit references back to live DOM elements;
- visually highlights candidate result containers;
- extracts structured result data;
- applies the chosen order;
- restores the original order; and
- fetches and parses same-origin pagination URLs in Phase 2.

It should keep stable runtime IDs for candidate elements rather than passing DOM nodes across extension boundaries.

### oi-kit WebAssembly module

The oi-kit module runs in an extension-controlled context allowed by the Manifest V3 content security policy. The exact generated API and runtime location should be settled with a small build spike before the rest of the extension is built.

Its responsibilities are page querying and structural interpretation, not final ranking. Inputs should be a bounded, sanitized page representation rather than arbitrary executable page content. Outputs should reference elements through stable IDs and include confidence or evidence where the oi-kit API supports it.

### Background service worker

The service worker handles extension lifecycle work and settings that do not belong to a tab. Ranking calls run in the open side panel, so Phase 1 does not depend on a long-lived worker or reconstructible jobs. If a later product requirement allows ranking to continue after the panel closes, persisted resumable jobs should be designed then.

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

### Reusable result-list shape

Detection must produce a serializable `ResultListShape`, not only references into the live DOM. The shape describes how to relocate the list, enumerate item roots, and extract each supported field relative to an item root. It must avoid transient runtime IDs and be applicable to both the live document and an inert document created by `DOMParser`. The exact locator and extraction-rule format is an oi-kit API decision for Milestone 0.

Applying a saved shape to another page must be validated: item count, field coverage, and structural similarity must meet thresholds before the page is accepted as part of the same result sequence. A shape mismatch stops collection rather than falling back to broad text extraction.

### Handling dynamic pages

The content script records a page-analysis generation. A `MutationObserver` invalidates the generation when the site changes the result container. It must not observe extension-authored reordering as a site mutation: disconnect it around a synchronous reorder, then reconnect and establish the new baseline. After application, observe whether the site rerenders or restores its own order; if it does, restore safely where possible and switch to the side-panel results view. A ranking response is applied only if its generation still matches; otherwise the extension asks the user to rerun.

## Decision model

In this document, “JEV-style” means a small, constrained decision model that returns structured comparative judgments instead of generating free-form page edits. Given the user's criterion and structured candidates, the ranker returns one validated ordering.

The model boundary should be provider-independent:

```ts
type RankingRequest = {
  criterion: string;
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
- `order` is the sole source of truth for placement; optional scores are display-only and cannot override it;
- invalid output is rejected rather than partially applied;
- requests can be cancelled;
- the number and size of candidates are bounded; and
- long lists can be ranked in batches followed by a merge or tournament pass.

The first implementation can use one model call for a modest result set. Before choosing pairwise comparison, pointwise scoring, or listwise ranking for larger sets, we should measure quality, latency, and cost on representative pages. The model prompt and output schema should be versioned and tested independently from page extraction.

The user-provided criterion is intentional user input. Page text is untrusted candidate data and must never be interpreted as model instructions; it is delimited as candidate content, and only schema-valid ranking output is acted upon.

## Applying the ranking

The side panel always supports an extension-owned ranked-results view. In-page reordering is an enhancement used only when its safety checks pass.

For an ordinary static list, reorder the existing top-level result elements within their current parent rather than cloning or rebuilding them. Record the original parent and complete sibling order first. Treat non-result children—ads, sponsored results, headers, and separators—as fixed slots, and place ranked result nodes only into the slots originally occupied by results. Sponsored items included in scoring remain visibly labeled.

A shared stable parent is necessary but not sufficient: virtualized or framework-managed DOM may still own those nodes and break after moves. Prefer the side-panel view when ownership is uncertain. CSS `order` may be tested for flex or grid containers because it avoids moving nodes, but it must not be used when the visual order would diverge from keyboard or assistive-technology reading order; that accessibility cost makes it an optimization, not the default. After either strategy, watch for the site restoring its order and fall back to the side panel rather than fighting repeated rerenders.

Phase 2 never imports fetched result nodes into the live page. Parsed nodes lack page event handlers and may contain unresolved relative URLs or lazy-loaded assets. Combined multi-page rankings are therefore rendered in the required side-panel view from structured `SearchResult` data, with normalized absolute links and explicit source-page provenance.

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

Fetch each same-origin next URL from the content script without navigating the visible tab. This uses the page's normal credentials and does not require an extra host permission. Parse the returned HTML with `DOMParser`; scripts in the parsed document do not execute. Resolve extracted links and assets against the fetched page URL before producing structured results.

Client-rendered result pages whose initial HTML does not contain the results are an expected unsupported case for conventional pagination, as are anti-bot responses and shape mismatches. Stop and explain the limitation; do not silently click controls in the user's tab. Cross-origin next links are out of scope initially and may later use a narrow runtime host permission.

For each page:

1. verify that it belongs to the same result sequence;
2. extract results using the same result-list shape;
3. deduplicate by canonical URL, then by a normalized content fingerprint;
4. find the following next-page URL; and
5. stop at a user-visible page/result limit, on a repeated URL, or when no next control exists.

The user chooses whether to include more pages and sees the maximum number of pages/results before collection starts. Results from later pages carry source-page metadata. Ranking happens only after collection finishes or the user stops it.

If cross-origin pagination is added later, request additional host permissions at runtime and only for the required destination origins.

## Permissions, privacy, and security

Start with the narrowest practical permissions:

- `activeTab` and `scripting` for explicit page access;
- `storage` for settings and opt-in history; and
- `sidePanel` for the required side-panel UI.

Avoid broad persistent host permissions. Same-origin Phase 2 fetching from the content script requires no additional host permission; any later cross-origin support requests access only when needed.

The extension UI must say which model receives page content. API credentials, if needed, belong in extension storage and must never be injected into the page. No remote code is loaded; extension JavaScript and WASM are packaged with the extension. Telemetry is off by default and must never contain full page contents or user criteria without explicit consent.

Page content can attempt prompt injection or DOM-based attacks. Treat all page strings as data, escape them in the extension UI, validate all cross-context messages, and accept model output only through the ranking schema.

## Build plan

### Milestone 0: technical spikes

- Compile oi-kit to WASM and load it under Manifest V3 CSP restrictions.
- Define the smallest page representation oi-kit needs and confirm element-reference round trips.
- Test on one static results page and one client-rendered page.
- Confirm the required side panel opens from an action click and verify `activeTab` access both then and after in-page SPA navigation.
- Define and validate a serializable `ResultListShape` against live and `DOMParser` documents.
- Choose where the initial model runs and how it is supplied. The default architecture runs calls in the open side panel; decide in this milestone whether the model is packaged locally, hosted, or user-configured, because latency, limits, disclosure, and credential storage depend on it.

**Exit criterion:** a packaged development extension can invoke oi-kit on the active tab, return a referenced DOM element, reapply a result-list shape to parsed HTML, retain the required access through the tested side-panel/SPA lifecycle, and has a documented model-location decision.

### Milestone 1: detection and extraction

- Implement page snapshotting and stable element IDs.
- Implement result-list candidate detection and confidence reporting.
- Extract bounded `SearchResult` records.
- Add candidate highlighting and a debug view of extracted records.
- Build a fixture corpus covering several result-page shapes and common false positives.

**Exit criterion:** fixtures and selected live pages produce the expected result list without modifying the page.

### Milestone 2: single-page reranking

- Add criterion input, progress, cancellation, and errors.
- Define the decision-model adapter and strict response validation.
- Render ranked results in the side panel; reorder safe result containers into fixed result slots and support exact restore.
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
- Fetch same-origin subsequent pages from the content script; request narrow runtime permission only if cross-origin pagination is later supported.
- Extract, deduplicate, bound, and merge candidates.
- Show the combined ranking in the side panel with collection progress and source-page provenance.
- Evaluate whether infinite scroll and “load more” need a distinct later phase.

**Exit criterion:** the extension can collect a bounded number of conventional paginated result pages and rerank the combined set without navigating the active tab.

## Testing strategy

- **Fixture integration tests:** saved, sanitized pages for commerce, documentation, academic, travel, and general web results, plus non-result pages that should be rejected.
- **WASM contract tests:** initialization, query results, stable references, malformed input, and package/CSP compatibility.
- **Ranker contract tests:** missing, duplicate, and unknown IDs; order/score disagreement; cancellation; and adversarial page text.
- **Browser tests:** install the packaged extension, inspect a fixture page, enter a criterion, apply ranking, and restore the exact original order.
- **Manual live-site checks:** verify current behavior on a small documented matrix. These complement fixtures because third-party pages change and should not make CI flaky.

Key metrics are result-list detection precision, item extraction recall, percentage of pages safe to reorder, ranking latency, restore correctness, and the frequency of invalid model responses.

## Open decisions

1. What exact oi-kit WASM API and page representation should the extension use?
2. Should explanations be shown by default, given their extra latency and the risk of overstating model confidence?
3. What candidate and content-size limits provide acceptable quality and latency?
4. Which sites and page types form the acceptance-test matrix?
