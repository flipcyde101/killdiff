import assert from 'node:assert/strict';
import http from 'node:http';
import { createProxyServer } from './src/proxy/server.js';
import { KvStore } from './src/store.js';

let observedPath = '';
const upstream = http.createServer((request, response) => {
  observedPath = request.url ?? '';
  request.resume();
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end('{}');
});
await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const address = upstream.address();
if (!address || typeof address === 'string') throw new Error('No loopback address');
const store = new KvStore(':memory:');
const proxy = await createProxyServer({
  store,
  port: 0,
  heal: false,
  defaultSessionId: 'synthetic-route-probe',
  upstreamOpenAi: `http://127.0.0.1:${address.port}/relay`,
  upstreamOpenAiIsClientBase: true,
});

try {
  const response = await fetch(`${proxy.url}/v1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"model":"synthetic-probe","input":"hello"}',
  });
  await response.text();
  console.log(`Incoming path: /v1; upstream path: ${observedPath}; status: ${response.status}`);
  assert.equal(observedPath, '/relay/');
} finally {
  await proxy.close();
  store.close();
  await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
}
