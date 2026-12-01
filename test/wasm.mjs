import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import init, { query_results } from '../dist/wasm/oikit.js';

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
