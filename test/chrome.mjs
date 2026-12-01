// Run against Chrome for Testing, using an isolated profile and a local fixture server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const executable = process.env.CHROME;
if (!executable) throw new Error('Set CHROME to the Chrome for Testing executable.');
const staticPage = await readFile(new URL('../extension/sample.html', import.meta.url));
const spaPage = await readFile(new URL('./spa.html', import.meta.url));
let providerRequests = 0;
const rankingRequests = [];
const chatRequests = [];
let chatReply = { reply: 'Pine Trail is now first.', order: [1, 3, 2] };
let holdChat = false;
let respondToChat;
let rankingOrder = [3, 1, 2];
let holdRanking = false;
let respondToRanking;
const server = createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/chat/completions') {
    providerRequests++;
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages, tools, tool_choice } = JSON.parse(body);
    const data = JSON.parse(messages[1].content);
    const respondMessage = message => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message }] }));
    };
    const respond = output => respondMessage({ content: JSON.stringify(output) });
    if (data.page) {
      assert.equal(tools[0].function.name, 'extract_cards');
      assert.equal(tool_choice.function.name, 'extract_cards');
      respondMessage({ content: null, tool_calls: [{
        id: 'card-detection', type: 'function',
        function: { name: 'extract_cards', arguments: JSON.stringify({ selector: 'main li' }) },
      }] });
    } else if ('order' in data) {
      chatRequests.push({ data, turns: messages.slice(2) });
      if (holdChat) respondToChat = () => respond(chatReply);
      else respond(chatReply);
    } else {
      rankingRequests.push({ prompt: messages[0].content, data });
      if (holdRanking) respondToRanking = () => respond({ order: rankingOrder });
      else respond({ order: rankingOrder });
    }
    return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(req.url.startsWith('/test/spa.html') ? spaPage : staticPage);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const profile = await mkdtemp(join(tmpdir(), 'oikit-chrome-'));
// Pregrant only the loopback mock origin in a temporary copy; no permission
// prompt automation or changes to the shipped extension are needed.
const packed = join(profile, 'extension');
await cp(fileURLToPath(new URL('../dist', import.meta.url)), packed, { recursive: true });
const manifestPath = join(packed, 'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath));
manifest.host_permissions = ['http://localhost/*'];
await writeFile(manifestPath, JSON.stringify(manifest));
const chrome = spawn(executable, [
  `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
  '--no-first-run', '--no-default-browser-check', 'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const exited = new Promise(resolve => { chrome.once('error', resolve); chrome.once('exit', resolve); });

let id = 0, buffer = '';
const pending = new Map();
chrome.stdio[3].on('error', () => {}); // A failed Chrome launch is reported as a CDP timeout.
chrome.stdio[4].setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  for (let end; (end = buffer.indexOf('\0')) !== -1;) {
    const response = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    pending.get(response.id)?.(response);
  }
});

function cdp(method, params, sessionId) {
  const requestId = ++id;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`Timed out: ${method}`));
    }, 8000);
    pending.set(requestId, response => {
      clearTimeout(timeout);
      pending.delete(requestId);
      if (response.error) reject(new Error(`${method}: ${response.error.message}`));
      else resolve(response.result);
    });
    chrome.stdio[3].write(JSON.stringify({ id: requestId, method, params, sessionId }) + '\0');
  });
}

async function until(description, predicate) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const value = await predicate();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function attach(targetId) {
  return (await cdp('Target.attachToTarget', { targetId, flatten: true })).sessionId;
}

async function evaluate(session, expression) {
  const { result, exceptionDetails } = await cdp('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, userGesture: true,
  }, session);
  if (exceptionDetails) throw new Error(result.description ?? exceptionDetails.text);
  return result.value;
}

try {
  const { id: extensionId } = await cdp('Extensions.loadUnpacked', {
    path: packed,
  });
  const { targetId } = await cdp('Target.createTarget', { url: `${base}/` });
  const page = await attach(targetId);
  await until('static fixture', () => evaluate(page, `document.querySelector('main li')?.textContent`));
  await cdp('Page.bringToFront', {}, page);
  // Wait for unpacked-extension registration before triggering the action.
  const workerTarget = await until('extension worker', async () => {
    const { targetInfos } = await cdp('Target.getTargets');
    return targetInfos.find(info => info.url === `chrome-extension://${extensionId}/worker.js`);
  });
  const worker = await attach(workerTarget.targetId);
  await until('action listener', () => evaluate(worker, 'globalThis.chrome?.action?.onClicked.hasListeners()'));
  const { targetInfos: tabs } = await cdp('Target.getTargets', { filter: [{ type: 'tab' }] });
  const tabTarget = tabs.find(info => info.url === `${base}/`);
  assert.ok(tabTarget, 'Could not locate fixture tab target');

  const findPanel = async () => {
    const { targetInfos } = await cdp('Target.getTargets');
    return targetInfos.find(info => info.url === `chrome-extension://${extensionId}/panel.html`);
  };
  const openPanel = async () => {
    await cdp('Extensions.triggerAction', { id: extensionId, targetId: tabTarget.targetId });
    const panelTarget = await until('toolbar action to open the real side panel', findPanel);
    return attach(panelTarget.targetId);
  };
  let panel = await openPanel();
  const text = selector => `document.querySelector(${JSON.stringify(selector)})?.textContent`;
  const click = selector => `document.querySelector(${JSON.stringify(selector)}).click()`;
  const extract = async () => evaluate(panel, `(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['model-bridge.js'] });
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (selector, url) => globalThis.rerankerModel.extractCards(selector, url),
      args: ['main li', tab.url],
    });
    return result;
  })()`);

  const snapshot = await evaluate(panel, `(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['model-bridge.js'] });
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => globalThis.rerankerModel.capture() });
    return result;
  })()`);
  assert.match(snapshot.html, /Pine Trail/);
  assert.doesNotMatch(snapshot.html, /<script/i);

  const cardTexts = extraction => extraction.results.map(result => result.text);
  await evaluate(page, `document.querySelector('input[type=search]').value = 'unsubmitted edit'`);
  let extraction = await extract();
  assert.equal(extraction.query, 'trails');
  const original = ['Pine Trail', 'Cedar Trail\nSponsored', 'Birch Trail'];
  assert.deepEqual(cardTexts(extraction), original);
  const submitRank = () => evaluate(panel, `
    document.querySelector('#endpoint').value = ${JSON.stringify(`http://localhost:${server.address().port}/chat/completions`)};
    document.querySelector('#model').value = 'fixture-model';
    document.querySelector('#settings').requestSubmit();
  `);
  const panelStatus = () => evaluate(panel, text('#status'));
  const liveOrder = () => evaluate(page, `[...document.querySelectorAll('main li')].map(card => card.innerText.trim())`);
  const ranked = () => evaluate(panel, `[...document.querySelectorAll('#matches li')].map(li => li.textContent)`);
  // Disable WASM instantiation until the first submission fails. A JS-only
  // fallback would contact the mock model and fail these assertions.
  await evaluate(panel, `
    globalThis.restoreWasm = (() => {
      const { instantiate, instantiateStreaming } = WebAssembly;
      WebAssembly.instantiate = WebAssembly.instantiateStreaming = async () => { throw new Error('WASM blocked by fixture'); };
      return () => Object.assign(WebAssembly, { instantiate, instantiateStreaming });
    })();
    true;
  `);
  await submitRank();
  await until('WASM initialization failure', async () => (await panelStatus()).includes('Could not initialize oi-kit/WASM'));
  assert.equal(providerRequests, 0);
  assert.deepEqual(await ranked(), []);
  await evaluate(panel, 'restoreWasm(); true');
  await submitRank();
  await until('a rendered ranking', async () => (await panelStatus()).startsWith('Ranked 3'));
  assert.match(rankingRequests[0].prompt, /prefer comparable organic results/);
  assert.deepEqual(rankingRequests[0].data, extraction);
  assert.deepEqual(await ranked(), [original[2], original[0], original[1]]);
  assert.deepEqual(await liveOrder(),
    [original[2], original[0], original[1]]);
  assert.deepEqual(cardTexts(await extract()), original);

  const sendChat = message => evaluate(panel, `
    document.querySelector('#chat-message').value = ${JSON.stringify(message)};
    document.querySelector('#chat-form').requestSubmit();
  `);
  const chatStatus = () => evaluate(panel, text('#chat-status'));
  const transcript = () => evaluate(panel, `[...document.querySelectorAll('#chat-log p')].map(line => line.textContent)`);
  assert.equal(await evaluate(panel, `document.querySelector('#refinement').hidden`), false);
  await sendChat('Put Pine first.');
  await until('updated ranking from chat', async () => (await chatStatus()).startsWith('Ranking updated'));
  assert.deepEqual(chatRequests[0].data, { ...extraction, order: [3, 1, 2] });
  assert.deepEqual(chatRequests[0].turns, [{ role: 'user', content: 'Put Pine first.' }]);
  const refinedOrder = [original[0], original[2], original[1]];
  assert.deepEqual(await ranked(), refinedOrder);
  assert.deepEqual(await liveOrder(), refinedOrder);
  assert.deepEqual(await transcript(), ['You: Put Pine first.', 'Assistant: Pine Trail is now first.']);

  chatReply = { reply: '<em>There are three trails.</em>', order: null };
  await sendChat('How many trails are there?');
  await until('answer-only follow-up', async () => (await transcript()).length === 4);
  assert.deepEqual(chatRequests[1].data, { ...extraction, order: [1, 3, 2] });
  assert.deepEqual(chatRequests[1].turns, [
    { role: 'user', content: 'Put Pine first.' },
    { role: 'assistant', content: 'Pine Trail is now first.' },
    { role: 'user', content: 'How many trails are there?' },
  ]);
  assert.equal((await transcript()).at(-1), 'Assistant: <em>There are three trails.</em>');
  assert.equal(await evaluate(panel, `document.querySelector('#chat-log em') === null`), true);
  assert.deepEqual(await ranked(), refinedOrder);
  assert.deepEqual(cardTexts(await extract()), original);

  chatReply = { reply: 'Pine is still first.', order: [1, 3, 3, 99] };
  await sendChat('Keep Pine first.');
  await until('unchanged and repaired chat ranking', async () => (await chatStatus()).startsWith('Order unchanged.')
    && (await chatStatus()).includes('imperfect ranking'));
  assert.deepEqual(await ranked(), refinedOrder);
  assert.deepEqual(await liveOrder(), refinedOrder);
  assert.equal((await transcript()).at(-1), 'Assistant: Pine is still first.');

  chatReply = { reply: 'This must not render.', order: [99] };
  await sendChat('Try an invalid ranking.');
  await until('invalid chat order to be rejected', async () => (await chatStatus()).includes('any known result IDs'));
  assert.deepEqual(await ranked(), refinedOrder);
  assert.equal((await transcript()).length, 6);

  chatReply = { reply: 'This must not render.', order: [2, 1, 3] };
  holdChat = true;
  await sendChat('Show the original list.');
  await until('pending chat response', () => respondToChat);
  await evaluate(page, `document.querySelector('main h1').textContent = 'Search results for “parks”'`);
  respondToChat();
  respondToChat = undefined;
  holdChat = false;
  await until('stale chat response to be rejected', async () => (await chatStatus()).includes('query or results changed'));
  assert.deepEqual(await ranked(), refinedOrder);
  assert.equal((await transcript()).length, 6);
  const chatCount = chatRequests.length;
  await sendChat('Try again after the search changed.');
  await until('stale page to block chat', async () => (await chatStatus()).includes('query or results changed'));
  assert.equal(chatRequests.length, chatCount);
  await evaluate(page, `document.querySelector('main h1').textContent = 'Search results for “trails”'`);

  rankingOrder = [3, 3, 99];
  await submitRank();
  await until('a repaired initial ranking', async () => (await panelStatus()).startsWith('Ranked 3')
    && (await panelStatus()).includes('imperfect ranking'));
  const repairedOrder = [original[2], original[0], original[1]];
  assert.deepEqual(await ranked(), repairedOrder);
  assert.deepEqual(await liveOrder(), repairedOrder);
  assert.deepEqual(await transcript(), []);

  await evaluate(page, `
    globalThis.cardMutations = 0;
    new MutationObserver(records => { globalThis.cardMutations += records.length; })
      .observe(document.querySelector('main ul'), { childList: true });
  `);
  rankingOrder = [3, 1, 2];
  await submitRank();
  await until('an unchanged initial ranking', async () => (await panelStatus()) === 'Order unchanged for 3 results.');
  assert.deepEqual(await ranked(), repairedOrder);
  assert.deepEqual(await liveOrder(), repairedOrder);
  assert.equal(await evaluate(page, 'globalThis.cardMutations'), 0);

  holdRanking = true;
  await submitRank();
  await until('pending ranking', () => respondToRanking);
  await evaluate(page, `document.querySelector('main h1').textContent = 'Search results for “parks”'`);
  respondToRanking();
  respondToRanking = undefined;
  holdRanking = false;
  await until('stale ranking to be rejected', async () => (await panelStatus()).includes('query or results changed'));
  assert.deepEqual(await ranked(), []);

  holdRanking = true;
  await submitRank();
  await until('pending ranking to cancel', () => respondToRanking);
  await evaluate(panel, click('#cancel'));
  await until('cancelled ranking', async () => (await panelStatus()) === 'Ranking cancelled.');
  respondToRanking();
  respondToRanking = undefined;
  holdRanking = false;
  assert.deepEqual(await ranked(), []);

  const longQuery = 'long query '.repeat(40).trim();
  const manyCards = Array.from({ length: 60 }, (_, index) => index === 0 ? 'long card '.repeat(100).trim() : `Card ${index + 1}`);
  await evaluate(page, `
    document.querySelector('main h1').textContent = ${JSON.stringify(`Search results for “${longQuery}”`)};
    const list = document.querySelector('main ul');
    list.replaceChildren(...${JSON.stringify(manyCards)}.map(text => {
      const card = document.createElement('li');
      card.textContent = text;
      return card;
    }));
  `);
  rankingOrder = manyCards.map((_, index) => manyCards.length - index);
  await submitRank();
  await until('ranking of every matched card', async () => (await panelStatus()).startsWith('Ranked 60'));
  assert.equal(rankingRequests.at(-1).data.query, longQuery);
  assert.deepEqual(cardTexts(rankingRequests.at(-1).data), manyCards);
  assert.deepEqual(await ranked(), manyCards.toReversed());

  await cdp('Page.navigate', { url: `${base}/test/spa.html` }, page);
  const waitForPanelDisabled = () => until('panel disabled after navigation', async () => {
    return evaluate(worker, `(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return (await chrome.sidePanel.getOptions({ tabId: tab.id })).enabled === false;
    })()`);
  });
  await waitForPanelDisabled();
  await until('client-rendered fixture', async () => await evaluate(page, text('li')) === 'Apple');

  await until('old panel to close', async () => !await findPanel());
  panel = await openPanel();
  extraction = await extract();
  assert.deepEqual(cardTexts(extraction), ['Apple', 'Pear', 'Plum']);
  assert.equal(extraction.query, null);
  const expectRefinementWithoutQuery = async () => {
    const beforeRanking = rankingRequests.length;
    const beforeInspection = providerRequests;
    await submitRank();
    await until('chat to be ready without a query', async () => providerRequests > beforeInspection
      && (await panelStatus()).includes('No clear search query'));
    assert.equal(await evaluate(panel, `document.querySelector('#refinement').hidden`), false);
    assert.deepEqual(await ranked(), ['Apple', 'Pear', 'Plum']);
    assert.deepEqual(await transcript(), []);
    assert.equal(rankingRequests.length, beforeRanking);
    chatReply = { reply: 'Pear is now first.', order: [2, 1, 3] };
    await sendChat('Prefer pear.');
    await until('a refined ranking from the chat message', async () => (await chatStatus()).startsWith('Ranking updated'));
    assert.deepEqual(chatRequests.at(-1).data, { ...extraction, order: [1, 2, 3] });
    assert.deepEqual(chatRequests.at(-1).turns, [{ role: 'user', content: 'Prefer pear.' }]);
    assert.deepEqual(await ranked(), ['Pear', 'Apple', 'Plum']);
    assert.deepEqual(cardTexts(await extract()), ['Apple', 'Pear', 'Plum']);
  };
  await expectRefinementWithoutQuery();
  await evaluate(page, `
    document.querySelector('main').insertAdjacentHTML('afterbegin', '<input type="search" value="stale"><input type="search" hidden value="ignore">');
    document.querySelector('input[type=search]').value = 'fruit';
  `);
  assert.equal((await extract()).query, 'fruit');
  await evaluate(page, `document.querySelector('main').insertAdjacentHTML('afterbegin', '<input type="search" value="vegetables">')`);
  assert.equal((await extract()).query, null);
  await expectRefinementWithoutQuery();
  await evaluate(page, click('button'));
  assert.equal(await evaluate(page, text('li')), 'Blueberry');
  await waitForPanelDisabled();
  await until('old panel to close after SPA navigation', async () => !await findPanel());
  panel = await openPanel();
  extraction = await extract();
  assert.deepEqual(cardTexts(extraction), ['Blueberry', 'Raspberry', 'Strawberry']);
  console.log('Chrome: panel loaded oi-kit/WASM and displayed an initial ranking and multi-turn refinements, rejected invalid/stale rankings, supported cancellation, enabled chat without a clear query, and reopened after navigation.');
} finally {
  chrome.kill();
  await exited;
  server.close();
  await rm(profile, { recursive: true, force: true });
}
