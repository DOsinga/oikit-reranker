import assert from 'node:assert/strict';
import { parseCardSelectorResponse, validateCardSelector } from '../extension/model.js';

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
