import { complete } from './transport.js';
import initAgent, { RankingSession } from './wasm/oikit.js';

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

function modelSignal(signal) {
  return AbortSignal.any([signal, AbortSignal.timeout(MODEL_TIMEOUT)]);
}

async function extractCards({ target }, selector, signal) {
  signal.throwIfAborted();
  const [{ result }] = await chrome.scripting.executeScript({
    target,
    func: selector => globalThis.rerankerModel.extractCards(selector),
    args: [selector],
  });
  signal.throwIfAborted();
  if (result?.error) throw new Error(result.error);
  return result;
}

async function reorderCards({ target }, order) {
  const [{ result }] = await chrome.scripting.executeScript({
    target,
    func: order => globalThis.rerankerModel.reorderCards(order),
    args: [order],
  });
  if (result?.error) throw new Error(result.error);
  return result.changed;
}

function sameOrder(left, right) {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

const repairNotice = 'The model returned an imperfect ranking; any omitted results were added at the end in page order.';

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
  rankedSearch?.session.free();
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
  let session;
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
    const source = { target };
    diagnostics.snapshot = { url: snapshot.url, title: snapshot.title, htmlLength: snapshot.html.length };
    showDebug(diagnostics);

    try {
      await initAgent();
    } catch (error) {
      throw new Error(`Could not initialize oi-kit/WASM: ${error?.message ?? error}`, { cause: error });
    }
    signal.throwIfAborted();

    session = new RankingSession(settings.model);
    const outcome = await session.rank({
      complete(step, body) {
        if (step === 'rank') {
          const extraction = diagnostics.extraction;
          query.textContent = `Search query: ${extraction.query}`;
          phase = 'Ranking';
          status.textContent = `Asking ${settings.model} to rank ${extraction.results.length} results…`;
        } else {
          status.textContent = `Asking ${settings.model} for the card selector…`;
        }
        return complete(settings, body, modelSignal(signal));
      },
      async extractCards(selector) {
        const result = await extractCards(source, selector, signal);
        if (!diagnostics.extraction) {
          diagnostics.cardSelector = selector;
          diagnostics.extraction = result;
          showDebug(diagnostics);
        }
        return JSON.stringify(result);
      },
    }, JSON.stringify(snapshot));
    const { extraction, order, repaired } = JSON.parse(outcome);
    signal.throwIfAborted();

    const moved = await reorderCards(source, order);
    renderRanking(extraction, order);
    rankedSearch = { settings, source, extraction, session, order };
    session = undefined;
    refinement.hidden = false;
    diagnostics.order = order;
    diagnostics.repaired = repaired;
    showDebug(diagnostics);
    if (!extraction.query) {
      status.textContent = 'No clear search query detected. Tell the assistant what to prioritize.';
    } else {
      const summary = moved
        ? `Ranked ${order.length} results. The source page was reordered.`
        : `Order unchanged for ${order.length} results.`;
      status.textContent = repaired ? `${summary} ${repairNotice}` : summary;
    }
  } catch (error) {
    const message = error?.message ?? String(error);
    diagnostics.error = message;
    showDebug(diagnostics, !signal.aborted);
    status.textContent = signal.aborted ? `${phase} cancelled.`
      : error?.name === 'TimeoutError' ? `${phase} timed out.`
      : `${phase} failed: ${message}`;
  } finally {
    session?.free();
  }
}

chatForm.addEventListener('submit', async event => {
  event.preventDefault();
  const message = chatInput.value.trim();
  if (!rankedSearch || !message || submit.disabled) return;
  const { settings, source, extraction, session } = rankedSearch;
  submit.disabled = chatSubmit.disabled = chatInput.readOnly = true;
  request = new AbortController();
  const { signal } = request;
  chatCancel.hidden = false;
  chatStatus.textContent = `Asking ${settings.model}…`;
  try {
    const outcome = await session.refine({
      async extractCards(selector) {
        return JSON.stringify(await extractCards(source, selector, signal));
      },
      complete(_, body) {
        return complete(settings, body, modelSignal(signal));
      },
    }, message);
    const { reply, order, repaired } = JSON.parse(outcome);
    signal.throwIfAborted();
    const changed = order && !sameOrder(order, rankedSearch.order);
    let moved = false;
    if (changed) {
      moved = await reorderCards(source, order);
      renderRanking(extraction, order);
      rankedSearch.order = order;
    }
    appendChatLine('You', message);
    appendChatLine('Assistant', reply);
    chatInput.value = '';
    const summary = !order ? '' : moved ? 'Ranking updated. The source page was reordered.'
      : changed ? 'Ranking updated.' : 'Order unchanged.';
    chatStatus.textContent = repaired ? `${summary} ${repairNotice}` : summary;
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
