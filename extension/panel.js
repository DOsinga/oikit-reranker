import { requestCardSelector } from './model.js';

const form = document.querySelector('#settings');
const endpoint = document.querySelector('#endpoint');
const model = document.querySelector('#model');
const apiKey = document.querySelector('#api-key');
const status = document.querySelector('#status');
const query = document.querySelector('#query');
const matches = document.querySelector('#matches');
const debugDetails = document.querySelector('#debug-details');
const debug = document.querySelector('#debug');
let request;

function showDebug(value, open = false) {
  debug.textContent = JSON.stringify(value, null, 2);
  debugDetails.open = open;
  console.debug('oi-kit reranker', value);
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id == null) throw new Error('No active tab.');
  return tab;
}

function originPattern(value) {
  return `${new URL(value).origin}/*`;
}

function scoreCards(fragments) {
  const parser = new DOMParser();
  const ranked = fragments.map((html, index) => ({
    index,
    text: parser.parseFromString(html, 'text/html').body.textContent.trim(),
  })).sort((left, right) =>
    left.text.localeCompare(right.text, undefined, { sensitivity: 'base', numeric: true }));
  const scores = Array(fragments.length);
  ranked.forEach(({ index }, rank) => { scores[index] = fragments.length - rank; });
  return scores;
}

async function inspect(settings) {
  request?.abort();
  request = new AbortController();
  form.querySelector('button').disabled = true;
  status.textContent = 'Reading the page…';
  query.textContent = '';
  matches.replaceChildren();
  let diagnostics = { provider: { endpoint: settings.endpoint, model: settings.model } };
  showDebug(diagnostics);
  try {
    const initialTab = await activeTab();
    const tabId = initialTab.id;
    await chrome.scripting.executeScript({ target: { tabId }, files: ['model-bridge.js'] });
    const [{ result: snapshot, documentId }] = await chrome.scripting.executeScript({
      target: { tabId }, func: () => globalThis.rerankerModel.capture(),
    });
    if (snapshot?.error) throw new Error(snapshot.error);
    if (!snapshot?.html) throw new Error('Could not capture the active document.');
    diagnostics.snapshot = { url: snapshot.url, title: snapshot.title, htmlLength: snapshot.html.length };
    showDebug(diagnostics);

    status.textContent = `Asking ${settings.model} for the card selector…`;
    const { cardSelector } = await requestCardSelector(settings, snapshot, request.signal);
    diagnostics.cardSelector = cardSelector;
    showDebug(diagnostics);

    const target = { tabId, documentIds: [documentId] };
    await chrome.scripting.executeScript({ target, files: ['model-bridge.js'] });
    const [{ result: prepared }] = await chrome.scripting.executeScript({
      target, func: selector => globalThis.rerankerModel.prepareCards(selector), args: [cardSelector],
    });
    if (prepared?.error) throw new Error(prepared.error);
    const scores = scoreCards(prepared.fragments);
    const [{ result: extraction }] = await chrome.scripting.executeScript({
      target, func: (runId, values) => globalThis.rerankerModel.reorderCards(runId, values), args: [prepared.runId, scores],
    });
    if (extraction?.error) throw new Error(extraction.error);
    diagnostics.extraction = extraction;
    showDebug(diagnostics, true);
    status.textContent = `Reordered ${extraction.count} cards alphabetically. Card text is in Debug information.`;
  } catch (error) {
    const message = error?.message ?? String(error);
    diagnostics.error = message;
    showDebug(diagnostics, true);
    console.error('oi-kit reranker inspection failed', error, diagnostics);
    status.textContent = error?.name === 'AbortError' ? 'Inspection cancelled.' : `Inspection failed: ${message}`;
  } finally {
    form.querySelector('button').disabled = false;
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const settings = { endpoint: endpoint.value.trim(), model: model.value.trim(), apiKey: apiKey.value };
  try {
    if (!await chrome.permissions.request({ origins: [originPattern(settings.endpoint)] })) throw new Error('Provider access was not granted.');
    await chrome.storage.local.set({ provider: settings });
    await inspect(settings);
  } catch (error) {
    status.textContent = `Configuration failed: ${error?.message ?? error}`;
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
