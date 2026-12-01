export async function complete(settings, body, signal) {
  const endpoint = new URL(settings.endpoint);
  const isLoopback = endpoint.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(endpoint.hostname);
  if (endpoint.protocol !== 'https:' && !isLoopback) throw new Error('Provider endpoint must use HTTPS.');
  const response = await fetch(endpoint, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
    },
    body,
  });
  if (!response.ok) {
    const detail = (await response.text()).trim();
    throw new Error(`Provider request failed (${response.status})${detail ? `: ${detail}` : '.'}`);
  }
  const payload = await response.text();
  signal.throwIfAborted();
  return payload;
}
