import init, { query_results } from './wasm/oikit.js';

const inspect = document.querySelector('#inspect');
const replay = document.querySelector('#replay');
const status = document.querySelector('#status');
const matches = document.querySelector('#matches');
const replayStatus = document.querySelector('#replay-status');
let ready, shape;

async function query(lists, replayTag = null) {
  ready ??= init().catch(error => { ready = undefined; throw error; });
  await ready;
  const match = JSON.parse(await query_results(JSON.stringify({ lists, replay: replayTag })));
  if (match === null) return null;
  if (!['ol', 'ul'].includes(match.shape) || !Array.isArray(match.item_ids) ||
      match.item_ids.length < 3 || match.item_ids.length > 100 ||
      new Set(match.item_ids).size !== match.item_ids.length ||
      match.item_ids.some(id => !Number.isSafeInteger(id) || id < 1)) {
    throw new Error('Invalid oi-kit tool output.');
  }
  return match;
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id == null) throw new Error('No active tab.');
  return tab.id;
}

async function runInspection() {
  inspect.disabled = replay.disabled = true;
  shape = undefined;
  matches.replaceChildren();
  replayStatus.textContent = '';
  status.textContent = 'Inspecting…';
  try {
    const id = await activeTab();
    const target = { tabId: id };
    await chrome.scripting.executeScript({ target, files: ['snapshot.js', 'bridge.js'] });
    const [{ result: snapshot, documentId }] = await chrome.scripting.executeScript({
      target, func: () => globalThis.rerankerSpike.capture(),
    });
    if (!snapshot?.token || !Array.isArray(snapshot.lists) || !documentId) {
      throw new Error('Could not capture the active document.');
    }
    const match = await query(snapshot.lists);
    if (!match) {
      status.textContent = 'No unique result list matched the spike rule.';
      return;
    }
    const [{ result: titles }] = await chrome.scripting.executeScript({
      target: { tabId: id, documentIds: [documentId] },
      func: (token, ids) => globalThis.rerankerSpike?.resolve(token, ids),
      args: [snapshot.token, match.item_ids],
    });
    if (id !== await activeTab() || !Array.isArray(titles) ||
        titles.length !== match.item_ids.length || titles.some(title => typeof title !== 'string')) {
      throw new Error('The source page changed. Inspect again.');
    }
    for (const title of titles) {
      const entry = document.createElement('li');
      entry.textContent = title || '(Untitled)';
      matches.append(entry);
    }
    shape = match.shape;
    status.textContent = `Resolved ${titles.length} live DOM references through oi-kit.`;
  } catch (error) {
    status.textContent = `Inspection failed: ${error?.message ?? error}`;
  } finally {
    inspect.disabled = false;
    replay.disabled = shape === undefined;
  }
}

inspect.addEventListener('click', runInspection);
replay.addEventListener('click', async () => {
  inspect.disabled = replay.disabled = true;
  try {
    const response = await fetch(chrome.runtime.getURL('sample.html'));
    if (!response.ok) throw new Error('Missing packaged replay fixture.');
    const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
    // Round-trip the portable tag, not the first document's element IDs.
    const match = await query(snapshotResultLists(doc).lists, shape);
    replayStatus.textContent = match
      ? `Replayed ${shape} shape on parsed HTML: ${match.item_ids.length} results.`
      : `No unique ${shape} match in parsed HTML.`;
  } catch (error) {
    replayStatus.textContent = `Replay failed: ${error?.message ?? error}`;
  } finally {
    inspect.disabled = replay.disabled = false;
  }
});
void runInspection();
