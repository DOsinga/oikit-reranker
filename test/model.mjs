import assert from 'node:assert/strict';
import { parseCardSelectorResponse, providerError, validateCardSelector } from '../extension/model.js';

assert.deepEqual(validateCardSelector({ cardSelector: '[data-testid="property-card"]' }), {
  cardSelector: '[data-testid="property-card"]',
});
assert.deepEqual(parseCardSelectorResponse({ choices: [{ message: { content: '{"cardSelector":"article.result"}' } }] }), {
  cardSelector: 'article.result',
});
assert.throws(() => validateCardSelector({ cardSelector: 'article', titleSelector: 'h2' }), /only cardSelector/);
assert.throws(() => validateCardSelector({ cardSelector: '' }), /Invalid cardSelector/);
assert.throws(() => parseCardSelectorResponse({ choices: [{ message: { content: 'not json' } }] }), /valid JSON/);
assert.equal(
  providerError(400, '{"error":{"message":"Insufficient credits","code":402}}').message,
  'Provider request failed (400): {"error":{"message":"Insufficient credits","code":402}}',
);
console.log('Model card selector: valid JSON accepted; provider errors preserved; malformed output rejected.');
