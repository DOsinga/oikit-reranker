import { requestCardSelector, requestRanking, requestRefinement } from './model.js';
import initAgent, { refine_page, rerank_page } from './wasm/oikit.js';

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
const refinement = document.querySelector('#refinement');
const chatForm = document.querySelector('#chat-form');
const chatInput = document.querySelector('#chat-message');
const chatSubmit = chatForm.querySelector('[type="submit"]');
const chatCancel = document.querySelector('#chat-cancel');
const chatLog = document.querySelector('#chat-log');
const chatStatus = document.querySelector('#chat-status');
const MODEL_TIMEOUT = 60_000;
let request;
let rankedSearch;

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

async function extractCards({ target, url }, selector, signal) {
  signal.throwIfAborted();
  await ensureActivePage(target.tabId, url);
  const [{ result }] = await chrome.scripting.executeScript({
    target,
    func: (selector, url) => globalThis.rerankerModel.extractCards(selector, url),
    args: [selector, url],
  });
  signal.throwIfAborted();
  if (result?.error) throw new Error(result.error);
  return result;
}

function renderRanking(extraction, order) {
  const byId = new Map(extraction.results.map(result => [result.id, result.text]));
  const ranked = document.createDocumentFragment();
  for (const id of order) {
    const item = document.createElement('li');
    item.textContent = byId.get(id);
    ranked.append(item);
  }
  matches.replaceChildren(ranked);
}

function appendChatLine(speaker, text) {
  const line = document.createElement('p');
  const label = document.createElement('strong');
  label.textContent = `${speaker}: `;
  line.append(label, text);
  chatLog.append(line);
}

function clearChat() {
  rankedSearch = undefined;
  refinement.hidden = true;
  chatLog.replaceChildren();
  chatInput.value = '';
  chatStatus.textContent = '';
}

async function inspect(settings, signal) {
  status.textContent = 'Reading the page…';
  clearChat();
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
    const source = { target, url: snapshot.url };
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
        const result = await extractCards(source, selector, signal);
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

    renderRanking(extraction, order);
    rankedSearch = { settings, source, selector: diagnostics.cardSelector, extraction, order, history: [] };
    refinement.hidden = false;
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

chatForm.addEventListener('submit', async event => {
  event.preventDefault();
  const message = chatInput.value.trim();
  if (!rankedSearch || !message || submit.disabled) return;
  const { settings, source, selector, extraction, order, history } = rankedSearch;
  submit.disabled = chatSubmit.disabled = chatInput.readOnly = true;
  request = new AbortController();
  const { signal } = request;
  chatCancel.hidden = false;
  chatStatus.textContent = `Asking ${settings.model}…`;
  try {
    const outcome = await refine_page({
      async extractCards(selector) {
        return JSON.stringify(await extractCards(source, selector, signal));
      },
      async refineCards(input) {
        signal.throwIfAborted();
        return JSON.stringify(await requestRefinement(settings, JSON.parse(input), modelSignal(signal)));
      },
    }, JSON.stringify({ selector, extraction, order, history, message }));
    const { reply, order: updated } = JSON.parse(outcome);
    await ensureActivePage(source.target.tabId, source.url);
    signal.throwIfAborted();
    if (updated) {
      renderRanking(extraction, updated);
      rankedSearch.order = updated;
    }
    history.push({ question: message, reply });
    appendChatLine('You', message);
    appendChatLine('Assistant', reply);
    chatInput.value = '';
    chatStatus.textContent = updated ? 'Ranking updated. The source page is unchanged.' : '';
  } catch (error) {
    chatStatus.textContent = signal.aborted ? 'Follow-up cancelled.'
      : error?.name === 'TimeoutError' ? 'Follow-up timed out.'
      : `Follow-up failed: ${error?.message ?? error}`;
  } finally {
    request = undefined;
    chatCancel.hidden = true;
    submit.disabled = chatSubmit.disabled = chatInput.readOnly = false;
    chatInput.focus();
  }
});

chatCancel.addEventListener('click', () => request?.abort());
cancel.addEventListener('click', () => request?.abort());
window.addEventListener('pagehide', () => request?.abort());

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (submit.disabled) return;
  submit.disabled = chatSubmit.disabled = true;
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
    submit.disabled = chatSubmit.disabled = false;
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
