import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { json } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';
import { WebSocket, WebSocketServer } from 'ws';
import { createAdapter } from '../src/adapter.mjs';
import { createCombinedGateway } from '../src/combined.mjs';

const chat = 'gpt-6.3-astra';
const bedrock = 'global.openai.gpt-6.3-astra';
const token = 'test-only-large-payload-gateway-key';
const headers = { 'x-gateway-key': token, authorization: 'Bearer test-login' };
const image = 'data:image/png;base64,' + 'A'.repeat(42 * 1024 * 1024);
const input = [{ role: 'user', content: [{ type: 'input_image', image_url: image }] }];

function describe(request) {
  return { model: request.model, bytes: request.input[0].content[0].image_url.length,
    count: request.input.length, parent: request.previous_response_id };
}

test('large image history over HTTP and WebSocket', { timeout: 30000 }, async t => {
  const provider = http.createServer(async (req, res) => {
    const request = await json(req);
    if (request.input === 'reject') {
      res.writeHead(413);
      return res.end('provider limit');
    }
    res.end(JSON.stringify(describe(request)));
  });
  const sockets = new WebSocketServer({ server: provider });
  sockets.on('connection', socket => socket.on('message', data => {
    const request = JSON.parse(data);
    socket.send(JSON.stringify({ type: 'response.completed', response: { id: 'first', output: [] },
      received: describe(request), padding: request.model === bedrock ? image : '' }));
  }));
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const chatgptBase = 'http://127.0.0.1:' + provider.address().port;
  const adapter = createAdapter({ token, upstreamBaseUrl: chatgptBase, sign: async () => ({}) });
  const bedrockBase = 'http://127.0.0.1:' + await adapter.listen() + '/v1';
  const gateway = createCombinedGateway({ token, chatgptBase, bedrockBase,
    catalog: { models: [chat, bedrock].map(slug => ({ slug })) } });
  const url = 'http://127.0.0.1:' + await gateway.listen() + '/v1/responses';
  t.after(async () => {
    await gateway.close();
    await adapter.close();
    sockets.close();
    provider.closeAllConnections();
    provider.close();
  });

  for (const model of [chat, bedrock]) {
    const body = JSON.stringify({ model, input });
    const compressed = model === bedrock;
    const result = await fetch(url, { method: 'POST', body: compressed ? gzipSync(body) : body,
      headers: compressed ? { ...headers, 'content-encoding': 'gzip' } : headers });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { model, bytes: image.length, count: 1 });
  }
  const rejected = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ model: bedrock, input: 'reject' }) });
  assert.equal(rejected.status, 413);
  assert.equal(await rejected.text(), 'provider limit');

  const client = new WebSocket(url.replace('http:', 'ws:'), { headers });
  t.after(() => client.terminate());
  await once(client, 'open');
  async function turn(frame) {
    const message = once(client, 'message', { signal: t.signal });
    client.send(JSON.stringify({ type: 'response.create', ...frame }));
    const [data] = await message;
    const { received, padding } = JSON.parse(data);
    assert.equal(padding?.length, frame.model === bedrock ? image.length : 0);
    return received;
  }
  assert.deepEqual(await turn({ model: chat, input }), { model: chat, bytes: image.length, count: 1 });
  assert.deepEqual(await turn({ model: bedrock, previous_response_id: 'first', input: 'continue' }),
    { model: bedrock, bytes: image.length, count: 2 });
});
