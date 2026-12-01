import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import init, { query_results, rerank_page } from '../dist/wasm/oikit.js';

await init({ module_or_path: await readFile(new URL('../dist/wasm/oikit_bg.wasm', import.meta.url)) });
const ul = { tag: 'ul', item_ids: [21, 22, 23], child_count: 4 };
const ol = { tag: 'ol', item_ids: [7, 8, 9], child_count: 3 };
const query = async (lists, replay = null) => JSON.parse(await query_results(JSON.stringify({ lists, replay })));

assert.deepEqual(await query([ul]), { shape: 'ul', item_ids: [21, 22, 23] });
assert.equal(await query([ul, ol]), null, 'multiple candidates are ambiguous');
assert.equal(await query([{ ...ul, child_count: 5 }]), null, 'reject weak field coverage');
assert.equal(await query([ol], 'ul'), null, 'reject a shape mismatch');
assert.deepEqual(await query([ul, ol], 'ol'), { shape: 'ol', item_ids: [7, 8, 9] });
await assert.rejects(() => query([{ ...ul, child_count: 101 }]));
await assert.rejects(() => query([{ ...ul, item_ids: ['not-an-id'] }]));
console.log('Packaged WASM: match, ambiguity, replay and malformed input checks passed.');

const cards = { query: 'trails', results: [{ id: 1, text: 'Pine Trail' }, { id: 2, text: 'Cedar Trail' }] };
const calls = [];
const host = {
  async selectCards() {
    calls.push('select');
    return 'main li';
  },
  async extractCards(selector) {
    assert.equal(selector, 'main li');
    calls.push('extract');
    return JSON.stringify(cards);
  },
  async rankCards(input) {
    assert.deepEqual(JSON.parse(input), cards);
    calls.push('rank');
    return '[2,1]';
  },
};
assert.deepEqual(JSON.parse(await rerank_page(host)), { extraction: cards, order: [2, 1] });
assert.deepEqual(calls, ['select', 'extract', 'rank', 'extract']);
await assert.rejects(() => rerank_page({ ...host, rankCards: async () => '[1,1]' }), /exactly once/);
let extractionCount = 0;
await assert.rejects(() => rerank_page({
  ...host,
  extractCards: async () => ++extractionCount === 1 ? JSON.stringify(cards) : JSON.stringify({ ...cards, query: 'parks' }),
}), /query or results changed/);
const noQuery = { ...cards, query: null };
assert.deepEqual(JSON.parse(await rerank_page({
  ...host,
  extractCards: async () => JSON.stringify(noQuery),
  rankCards: async () => assert.fail('ranking should not run without a query'),
})), { extraction: noQuery, order: null });
const timeout = new DOMException('timed out', 'TimeoutError');
await assert.rejects(() => rerank_page({
  ...host,
  selectCards: async () => { throw timeout; },
}), error => error === timeout);
const pageError = new Error('page inaccessible');
await assert.rejects(() => rerank_page({
  ...host,
  extractCards: async () => { throw pageError; },
}), error => error === pageError);
console.log('WASM agent: selector → extraction tool → rank → verify; missing queries, invalid outcomes, and browser errors handled.');
