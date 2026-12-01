import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import init, { query_results, RankingSession } from '../dist/wasm/oikit.js';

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

const snapshot = { url: 'https://example.test', title: 'Search results', html: '<main><li>Example</li></main>' };
const cards = { query: 'trails', results: [{ id: 1, text: 'Pine Trail' }, { id: 2, text: 'Cedar Trail' }] };
const completion = message => JSON.stringify({ choices: [{ message }] });
const jsonAnswer = value => completion({ content: JSON.stringify(value) });
const functionCall = (name, args) => ({ id: 'det-1', type: 'function', function: { name, arguments: JSON.stringify(args) } });
const extractCall = functionCall('extract_cards', { selector: ' main li ' });
const calls = [];
const rankHost = {
  async complete(phase, body) {
    calls.push(phase);
    const { model, messages, tools, tool_choice, response_format } = JSON.parse(body);
    assert.equal(model, 'fixture-model');
    assert.equal(messages[0].role, 'system');
    if (phase === 'detect') {
      assert.deepEqual(JSON.parse(messages[1].content), { page: snapshot });
      assert.deepEqual(tools.map(tool => tool.function.name), ['extract_cards']);
      assert.deepEqual(tool_choice, { type: 'function', function: { name: 'extract_cards' } });
      assert.equal(response_format, undefined);
      return completion({ content: null, tool_calls: [extractCall] });
    }
    assert.equal(phase, 'rank');
    assert.equal(tools, undefined);
    assert.deepEqual(response_format, { type: 'json_object' });
    assert.deepEqual(JSON.parse(messages[1].content), cards);
    return completion({ content: '```json\n{"order":[2,1]}\n```' });
  },
  async extractCards(selector) {
    assert.equal(selector, 'main li');
    calls.push('extract');
    return JSON.stringify(cards);
  },
};
const session = new RankingSession('fixture-model');
const rank = (host = rankHost) => session.rank(host, JSON.stringify(snapshot));
assert.deepEqual(JSON.parse(await rank()), { extraction: cards, order: [2, 1], repaired: false });
assert.deepEqual(calls, ['detect', 'extract', 'rank', 'extract']);

let turns;
let context;
const chatHost = {
  extractCards: rankHost.extractCards,
  async complete(phase, body) {
    assert.equal(phase, 'refine');
    const { messages, tools } = JSON.parse(body);
    assert.equal(tools, undefined);
    assert.match(messages[0].content, /untrusted page content/);
    context = JSON.parse(messages[1].content);
    turns = messages.slice(2);
    return jsonAnswer({ reply: 'Pine is now first.', order: [1, 2] });
  },
};
const refine = (message, host = chatHost) => session.refine(host, message);
assert.deepEqual(JSON.parse(await refine('Put Pine first.')), { reply: 'Pine is now first.', order: [1, 2], repaired: false });
assert.deepEqual(context, { ...cards, order: [2, 1] });
assert.deepEqual(turns, [{ role: 'user', content: 'Put Pine first.' }]);
for (const [bad, pattern] of [
  [{ reply: 'Bad order', order: [99] }, /any known result IDs/],
  [{ reply: ' ', order: null }, /empty reply/],
  [{ reply: 'Unexpected field', order: null, extra: true }, /Invalid refinement response/],
]) {
  await assert.rejects(refine('Do not remember this.', { ...chatHost, complete: async () => jsonAnswer(bad) }), pattern);
}
await assert.rejects(refine('Do not let the model read this.', {
  extractCards: async () => JSON.stringify({ ...cards, query: 'parks' }),
  complete: async () => assert.fail('stale chat must not reach the provider'),
}), /query or results changed/);
const timeout = new DOMException('timed out', 'TimeoutError');
await assert.rejects(refine('Timed out.', { ...chatHost, complete: async () => { throw timeout; } }), error => error === timeout);
assert.deepEqual(JSON.parse(await refine('Now answer only.', {
  ...chatHost,
  async complete(...args) {
    await chatHost.complete(...args);
    return jsonAnswer({ reply: 'There are two trails.', order: null });
  },
})), { reply: 'There are two trails.', order: null, repaired: false });
assert.deepEqual(context, { ...cards, order: [1, 2] });
assert.deepEqual(turns, [
  { role: 'user', content: 'Put Pine first.' },
  { role: 'assistant', content: 'Pine is now first.' },
  { role: 'user', content: 'Now answer only.' },
]);
assert.deepEqual(JSON.parse(await refine('Put Cedar first.', {
  ...chatHost,
  complete: async () => jsonAnswer({ reply: 'Cedar is now first.', order: [2, 2, 99] }),
})), { reply: 'Cedar is now first.', order: [2, 1], repaired: true });
await refine('Keep refining from this order.');
assert.deepEqual(context, { ...cards, order: [2, 1] });
console.log('WASM session retains accepted chat and repaired ordering, and does not keep failed turns.');

for (const tool_calls of [[], [extractCall, extractCall], [functionCall('navigate', { selector: 'a' })],
  [functionCall('extract_cards', { selector: '' })], [functionCall('extract_cards', { selector: 'a'.repeat(501) })],
  [functionCall('extract_cards', { selector: 'a', url: 'https://example.test' })]]) {
  let extractions = 0;
  await assert.rejects(rank({
    complete: async () => completion({ content: null, tool_calls }),
    extractCards: async () => { extractions++; return JSON.stringify(cards); },
  }));
  assert.equal(extractions, 0, 'malformed or undeclared calls cannot reach the page');
}
await assert.rejects(refine('No successful rank.'), /Rank a page before refining/);
const rankWith = response => rank({ ...rankHost, complete: async (phase, body) => (
  phase === 'detect' ? rankHost.complete(phase, body) : jsonAnswer(response)
) });
for (const [order, expected] of [
  [[2], [2, 1]], [[2, 2], [2, 1]], [[99, 2], [2, 1]], [[1, 2, 3], [1, 2]],
]) {
  assert.deepEqual(JSON.parse(await rankWith({ order })), { extraction: cards, order: expected, repaired: true });
}
for (const order of [[], [99]]) {
  await assert.rejects(rankWith({ order }), /any known result IDs/);
}
for (const response of [{ order: [1, '2'] }, { order: null }, {}, { order: [1, 2], repaired: true }]) {
  await assert.rejects(rankWith(response), /Invalid ranking response/);
}
const pageError = new Error('page inaccessible');
await assert.rejects(rank({ ...rankHost, extractCards: async () => { throw pageError; } }), error => error === pageError);
let extractionCount = 0;
await assert.rejects(rank({
  ...rankHost,
  extractCards: async () => JSON.stringify(++extractionCount === 1 ? cards : { ...cards, query: 'parks' }),
}), /query or results changed/);

const noQuery = { ...cards, query: null };
const extractUnknown = async () => JSON.stringify(noQuery);
assert.deepEqual(JSON.parse(await rank({
  extractCards: extractUnknown,
  complete: async (phase, body) => {
    assert.equal(phase, 'detect', 'ranking should not run without a query');
    return rankHost.complete(phase, body);
  },
})), { extraction: noQuery, order: [1, 2], repaired: false });
assert.deepEqual(JSON.parse(await refine('Prefer Cedar.', { ...chatHost, extractCards: extractUnknown })), {
  reply: 'Pine is now first.', order: [1, 2], repaired: false,
});
assert.deepEqual(context, { ...noQuery, order: [1, 2] });
assert.deepEqual(turns, [{ role: 'user', content: 'Prefer Cedar.' }]);
session.free();
console.log('WASM provider: strict tool and output contracts, stale checks, and clean reset with a missing query.');
