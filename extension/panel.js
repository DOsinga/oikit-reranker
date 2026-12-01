import { requestCardSelector, requestRanking } from './model.js';
import initAgent, { rerank_page } from './wasm/oikit.js';

const form = document.querySelector('#settings');
const endpoint = document.querySelector('#endpoint');
const model = document.querySelector('#model');
const apiKey = document.querySelector('#api-key');
const submit = form.querySelector('[type="submit"]');
const cancel = document.querySelector('#cancel');
const status = document.querySelector('#status');
const query = document.querySelector('#query');
const matches = document.querySelector('#matches');
const debugDetails = document.querySelector('#debug-details');
const debug = document.querySelector('#debug');
const MODEL_TIMEOUT = 60_000;
let request;

function showDebug(value, open = false) {
  debug.textContent = JSON.stringify(value, null, 2);
  debugDetails.open = open;
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id == null) throw new Error('No active tab.');
  return tab;
}

async function ensureActivePage(tabId, url) {
  const currentTab = await activeTab();
  if (currentTab.id !== tabId || currentTab.url !== url) throw new Error('The active page changed. Inspect again.');
}

function modelSignal(signal) {
  return AbortSignal.any([signal, AbortSignal.timeout(MODEL_TIMEOUT)]);
}

async function inspect(settings, signal) {
  status.textContent = 'Reading the page…';
  query.textContent = '';
  matches.replaceChildren();
  let phase = 'Inspection';
  const diagnostics = { provider: { endpoint: settings.endpoint, model: settings.model } };
  showDebug(diagnostics);
  try {
    const { id: tabId } = await activeTab();
    const [{ documentId }] = await chrome.scripting.executeScript({ target: { tabId }, files: ['model-bridge.js'] });
    const target = { tabId, documentIds: [documentId] };
    const [{ result: snapshot }] = await chrome.scripting.executeScript({
      target, func: () => globalThis.rerankerModel.capture(),
    });
    if (snapshot?.error) throw new Error(snapshot.error);
    if (!snapshot?.html) throw new Error('Could not capture the active document.');
    diagnostics.snapshot = { url: snapshot.url, title: snapshot.title, htmlLength: snapshot.html.length };
    showDebug(diagnostics);

    try {
      await initAgent();
    } catch (error) {
      throw new Error(`Could not initialize oi-kit/WASM: ${error?.message ?? error}`, { cause: error });
    }
    signal.throwIfAborted();

    // The agent decides when to call these capabilities and validates their
    // outputs. Chrome-specific access and provider settings stay in the panel.
    const outcome = await rerank_page({
      async selectCards() {
        signal.throwIfAborted();
        status.textContent = `Asking ${settings.model} for the card selector…`;
        const { cardSelector } = await requestCardSelector(settings, snapshot, modelSignal(signal));
        diagnostics.cardSelector = cardSelector;
        return cardSelector;
      },
      async extractCards(selector) {
        signal.throwIfAborted();
        await ensureActivePage(tabId, snapshot.url);
        const [{ result }] = await chrome.scripting.executeScript({
          target,
          func: (selector, url) => globalThis.rerankerModel.extractCards(selector, url),
          args: [selector, snapshot.url],
        });
        signal.throwIfAborted();
        if (result?.error) throw new Error(result.error);
        if (!diagnostics.extraction) {
          diagnostics.extraction = result;
          showDebug(diagnostics);
        }
        return JSON.stringify(result);
      },
      async rankCards(input) {
        signal.throwIfAborted();
        const extraction = JSON.parse(input);
        query.textContent = `Search query: ${extraction.query}`;
        phase = 'Ranking';
        status.textContent = `Asking ${settings.model} to rank ${extraction.results.length} results…`;
        return JSON.stringify(await requestRanking(settings, extraction, modelSignal(signal)));
      },
    });
    const { extraction, order } = JSON.parse(outcome);
    if (!order) {
      status.textContent = 'Could not identify a single search query. Results were not ranked.';
      return;
    }
    await ensureActivePage(tabId, snapshot.url);
    signal.throwIfAborted();

    const byId = new Map(extraction.results.map(result => [result.id, result]));
    const ranked = document.createDocumentFragment();
    for (const id of order) {
      const item = document.createElement('li');
      item.textContent = byId.get(id).text;
      ranked.append(item);
    }
    matches.replaceChildren(ranked);
    diagnostics.order = order;
    showDebug(diagnostics);
    status.textContent = `Ranked ${order.length} results. The source page is unchanged.`;
  } catch (error) {
    const message = error?.message ?? String(error);
    diagnostics.error = message;
    showDebug(diagnostics, !signal.aborted);
    status.textContent = signal.aborted ? `${phase} cancelled.`
      : error?.name === 'TimeoutError' ? `${phase} timed out.`
      : `${phase} failed: ${message}`;
  }
}

cancel.addEventListener('click', () => request?.abort());
window.addEventListener('pagehide', () => request?.abort());

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (submit.disabled) return;
  submit.disabled = true;
  const settings = { endpoint: endpoint.value.trim(), model: model.value.trim(), apiKey: apiKey.value };
  try {
    if (!await chrome.permissions.request({ origins: [`${new URL(settings.endpoint).origin}/*`] })) {
      throw new Error('Provider access was not granted.');
    }
    await chrome.storage.local.set({ provider: settings });
    request = new AbortController();
    cancel.hidden = false;
    await inspect(settings, request.signal);
  } catch (error) {
    status.textContent = `Configuration failed: ${error?.message ?? error}`;
  } finally {
    request = undefined;
    cancel.hidden = true;
    submit.disabled = false;
  }
});

const { provider } = await chrome.storage.local.get('provider');
if (provider) {
  endpoint.value = provider.endpoint ?? '';
  model.value = provider.model ?? '';
  apiKey.value = provider.apiKey ?? '';
} else {
  endpoint.value = 'https://openrouter.ai/api/v1/chat/completions';
  model.value = 'openai/gpt-6-luna';
}
