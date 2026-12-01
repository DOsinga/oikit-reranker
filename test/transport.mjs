import assert from 'node:assert/strict';
import { complete } from '../extension/transport.js';

const settings = { endpoint: 'https://provider.example/chat/completions', apiKey: 'fixture-key' };
const signal = new AbortController().signal;
const requestBody = '{"already":"serialized by WASM"}';
globalThis.fetch = async (url, options) => {
  assert.equal(url.href, settings.endpoint);
  assert.deepEqual(options, {
    method: 'POST', signal, body: requestBody,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fixture-key' },
  });
  return new Response('not parsed by the browser bridge');
};
assert.equal(await complete(settings, requestBody, signal), 'not parsed by the browser bridge');
globalThis.fetch = async () => assert.fail('unencrypted remote endpoints are not contacted');
await assert.rejects(complete({ ...settings, endpoint: 'http://provider.example' }, requestBody, signal), /use HTTPS/);
globalThis.fetch = async (_url, { headers }) => {
  assert.equal(headers.Authorization, undefined);
  return new Response('{"error":{"message":"Insufficient credits"}}', { status: 403 });
};
await assert.rejects(complete({ endpoint: 'http://localhost' }, requestBody, signal),
  /403.*Insufficient credits/);
console.log('Transport: forwards opaque bytes and cancellation, enforces HTTPS outside loopback, and reports HTTP errors.');
