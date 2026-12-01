import assert from 'node:assert/strict';
import { parseRecipeResponse, validateRecipe } from '../extension/model.js';

const recipe = {
  containerSelector: 'main > ul',
  itemSelector: ':scope > li',
  titleSelector: 'h2',
  linkSelector: 'a[href]',
  snippetSelector: null,
  querySelector: 'h1',
};

assert.deepEqual(validateRecipe(recipe), recipe);
assert.deepEqual(parseRecipeResponse({ choices: [{ message: { content: JSON.stringify(recipe) } }] }), recipe);
assert.deepEqual(parseRecipeResponse({ choices: [{ message: { content: `\`\`\`json\n${JSON.stringify(recipe)}\n\`\`\`` } }] }), recipe);
assert.throws(() => validateRecipe({ ...recipe, executable: 'alert(1)' }), /Unknown recipe field/);
assert.throws(() => validateRecipe({ ...recipe, itemSelector: '' }), /Invalid itemSelector/);
assert.throws(() => parseRecipeResponse({ choices: [{ message: { content: 'not JSON' } }] }), /not valid JSON/);
console.log('Model recipe: valid JSON accepted; malformed and executable output rejected.');
