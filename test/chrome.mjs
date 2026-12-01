// Run against Chrome for Testing, using an isolated profile and a local fixture server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const executable = process.env.CHROME;
if (!executable) throw new Error('Set CHROME to the Chrome for Testing executable.');
const staticPage = await readFile(new URL('../extension/sample.html', import.meta.url));
const spaPage = await readFile(new URL('./spa.html', import.meta.url));
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(req.url.startsWith('/test/spa.html') ? spaPage : staticPage);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const profile = await mkdtemp(join(tmpdir(), 'oikit-chrome-'));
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
    expression, returnByValue: true, awaitPromise: true,
  }, session);
  if (exceptionDetails) throw new Error(result.description ?? exceptionDetails.text);
  return result.value;
}

try {
  const { id: extensionId } = await cdp('Extensions.loadUnpacked', {
    path: fileURLToPath(new URL('../dist', import.meta.url)),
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
  await until('action listener', () => evaluate(worker, 'chrome.action?.onClicked.hasListeners()'));
  const { targetInfos: tabs } = await cdp('Target.getTargets', { filter: [{ type: 'tab' }] });
  const tabTarget = tabs.find(info => info.url === `${base}/`);
  assert.ok(tabTarget, 'Could not locate fixture tab target');


  await cdp('Extensions.triggerAction', { id: extensionId, targetId: tabTarget.targetId });
  const panelTarget = await until('toolbar action to open the real side panel', async () => {
    const { targetInfos } = await cdp('Target.getTargets');
    return targetInfos.find(info => info.url === `chrome-extension://${extensionId}/panel.html`);
  });
  let panel = await attach(panelTarget.targetId);
  const text = selector => `document.querySelector(${JSON.stringify(selector)})?.textContent`;
  const click = selector => `document.querySelector(${JSON.stringify(selector)}).click()`;
  const prepare = async () => evaluate(panel, `(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['model-bridge.js'] });
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: selector => globalThis.rerankerModel.prepareCards(selector),
      args: ['main li'],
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

  let prepared = await prepare();
  assert.deepEqual(prepared.fragments.map(html => html.replace(/<[^>]+>/g, '')), ['Pine Trail', 'Cedar Trail', 'Birch Trail']);
  const reordered = await evaluate(panel, `(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (runId, scores) => globalThis.rerankerModel.reorderCards(runId, scores),
      args: [${JSON.stringify(prepared.runId)}, [1, 2, 3]],
    });
    return result;
  })()`);
  assert.deepEqual(reordered.texts, ['Birch Trail', 'Cedar Trail', 'Pine Trail']);
  assert.deepEqual(await evaluate(page, `[...document.querySelectorAll('main li')].map(card => card.textContent)`), reordered.texts);

  await cdp('Page.navigate', { url: `${base}/test/spa.html` }, page);
  await until('panel disabled after navigation', async () => {
    return evaluate(worker, `(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return (await chrome.sidePanel.getOptions({ tabId: tab.id })).enabled === false;
    })()`);
  });
  await until('client-rendered fixture', async () => await evaluate(page, text('li')) === 'Apple');

  await cdp('Extensions.triggerAction', { id: extensionId, targetId: tabTarget.targetId });
  const reopenedPanelTarget = await until('toolbar action to reopen the panel for the new page', async () => {
    const { targetInfos } = await cdp('Target.getTargets');
    return targetInfos.find(info => info.url === `chrome-extension://${extensionId}/panel.html`);
  });
  panel = await attach(reopenedPanelTarget.targetId);
  prepared = await prepare();
  assert.deepEqual(prepared.fragments.map(html => html.replace(/<[^>]+>/g, '')), ['Apple', 'Pear', 'Plum']);
  await evaluate(page, click('button'));
  assert.equal(await evaluate(page, text('li')), 'Blueberry');
  prepared = await prepare();
  assert.deepEqual(prepared.fragments.map(html => html.replace(/<[^>]+>/g, '')), ['Blueberry', 'Raspberry', 'Strawberry']);
  console.log('Chrome: action opened the side panel, captured sanitized HTML, and printed matched card text.');
} finally {
  chrome.kill();
  await exited;
  server.close();
  await rm(profile, { recursive: true, force: true });
}
