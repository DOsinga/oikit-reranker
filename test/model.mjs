import assert from 'node:assert/strict';
import { parseCardSelectorResponse, parseRankingResponse, validateCardSelector } from '../extension/model.js';

assert.deepEqual(validateCardSelector({ cardSelector: '[data-testid="property-card"]' }), {
  cardSelector: '[data-testid="property-card"]',
});
assert.deepEqual(parseCardSelectorResponse({ choices: [{ message: { content: '{"cardSelector":"article.result"}' } }] }), {
  cardSelector: 'article.result',
});
assert.throws(() => validateCardSelector({ cardSelector: 'article', titleSelector: 'h2' }), /only cardSelector/);
assert.throws(() => validateCardSelector({ cardSelector: '' }), /Invalid cardSelector/);
assert.throws(() => parseCardSelectorResponse({ choices: [{ message: { content: 'not json' } }] }), /valid JSON/);
console.log('Model card selector: valid JSON accepted; extra fields and malformed output rejected.');

const ranking = value => ({ choices: [{ message: { content: JSON.stringify(value) } }] });
const ids = [1, 2, 3];
assert.deepEqual(parseRankingResponse(ranking({ order: [2, 3, 1] }), ids), [2, 3, 1]);
for (const order of [[1, 2], [1, 2, 2], [1, 2, 4], [1, 2, '3'], [1, 2, 3, 4]]) {
  assert.throws(() => parseRankingResponse(ranking({ order }), ids), /exactly once/);
}
assert.throws(() => parseRankingResponse(ranking({ order: [1, 2, 3], judgments: [] }), ids), /only an order array/);
assert.throws(() => parseRankingResponse(ranking({ order: '1, 2, 3' }), ids), /only an order array/);
console.log('Model ranking: exact permutations accepted; missing, duplicate, unknown, and wrong-type IDs rejected.');
