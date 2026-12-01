import { requestRecipe } from './model.js';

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
  const url = new URL(value);
  return `${url.origin}/*`;
}

async function inspect(settings) {
  request?.abort();
  request = new AbortController();
  form.querySelector('button').disabled = true;
  status.textContent = 'Reading a reduced page snapshot…';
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
    if (!snapshot || !documentId) throw new Error('Could not capture the active document.');
    if (snapshot.error) throw new Error(snapshot.error);
    diagnostics = { ...diagnostics, snapshot: { url: snapshot.url, title: snapshot.title, candidateCount: snapshot.candidates.length, candidates: snapshot.candidates.map(candidate => ({ selector: candidate.selector, itemSelector: candidate.itemSelector, itemCount: candidate.itemCount })) } };
    showDebug(diagnostics);
    status.textContent = `Asking ${settings.model} to identify the result list…`;
    const recipe = await requestRecipe(settings, snapshot, request.signal);
    diagnostics = { ...diagnostics, recipe };
    showDebug(diagnostics);
    const currentTab = await activeTab();
    if (currentTab.id !== tabId || currentTab.url !== snapshot.url) {
      throw new Error(`The active page changed from ${snapshot.url} to ${currentTab.url ?? '(unknown URL)'}. Inspect again.`);
    }
    // Dynamic sites can replace the document while the model is responding.
    // Reinject the fixed extractor and apply the recipe to the current DOM.
    await chrome.scripting.executeScript({ target: { tabId }, files: ['model-bridge.js'] });
    const [{ result: extraction }] = await chrome.scripting.executeScript({
      target: { tabId }, func: value => globalThis.rerankerModel.extract(value), args: [recipe],
    });
    if (extraction?.error) throw new Error(extraction.error);
    if (!extraction?.results) throw new Error('The extractor returned no result data.');
    query.textContent = extraction.query ? `Detected query: ${extraction.query}` : 'No query detected.';
    for (const result of extraction.results) {
      const item = document.createElement('li');
      const link = document.createElement('a');
      link.href = result.url;
      link.textContent = result.title;
      link.target = '_blank';
      item.append(link);
      if (result.snippet) item.append(document.createTextNode(` — ${result.snippet}`));
      matches.append(item);
    }
    diagnostics = { ...diagnostics, extraction: { query: extraction.query, resultCount: extraction.results.length } };
    showDebug(diagnostics);
    status.textContent = `Extracted ${extraction.results.length} results using a validated model recipe.`;
  } catch (error) {
    const message = error?.message ?? String(error);
    diagnostics = { ...diagnostics, error: message };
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
    const origins = [originPattern(settings.endpoint)];
    if (!await chrome.permissions.request({ origins })) throw new Error('Provider access was not granted.');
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
