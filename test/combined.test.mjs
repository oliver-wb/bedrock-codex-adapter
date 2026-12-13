import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { WebSocket, WebSocketServer } from 'ws';
import { createCombinedGateway } from '../src/combined.mjs';

const token = 'separate-local-gateway-token-for-testing';
const headers = { authorization: 'Bearer sample-chatgpt-credential', 'chatgpt-account-id': 'test-account',
  'x-gateway-key': 'Bearer ' + token, 'openai-beta': 'test-beta', cookie: 'private' };
const catalog = { models: [{ slug: 'gpt-6.2-sol' }, { slug: 'global.openai.gpt-6.2-sol' }] };

async function backend(t) {
  const requests = [], frames = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const data of req) body += data;
    requests.push({ path: req.url, headers: req.headers, body: JSON.parse(body) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: example\n\n');
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (ws, req) => {
    requests.push({ path: req.url, headers: req.headers });
    ws.on('message', data => { frames.push(JSON.parse(data)); ws.send(data.toString()); });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    for (const ws of sockets.clients) ws.terminate();
    sockets.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { url: 'http://127.0.0.1:' + server.address().port, requests, frames };
}

async function setup(t) {
  const chatgpt = await backend(t), bedrock = await backend(t);
  const gateway = createCombinedGateway({ token, catalog, chatgptBase: chatgpt.url + '/backend-api/codex', bedrockBase: bedrock.url + '/v1' });
  const port = await gateway.listen();
  t.after(() => gateway.close());
  return { port, chatgpt, bedrock };
}

function checkHeaders(upstream, destination) {
  assert.equal(upstream['x-gateway-key'], undefined);
  assert.equal(upstream.cookie, undefined);
  if (destination === 'chatgpt') {
    assert.equal(upstream.authorization, headers.authorization);
    assert.equal(upstream['chatgpt-account-id'], 'test-account');
    assert.equal(upstream['openai-beta'], 'test-beta');
  } else {
    assert.equal(upstream.authorization, 'Bearer ' + token);
    assert.equal(upstream['chatgpt-account-id'], undefined);
    assert.equal(upstream['openai-beta'], undefined);
  }
}

test('one catalog routes HTTP fallback to the selected destination with isolated credentials', async t => {
  const { port, chatgpt, bedrock } = await setup(t);
  const base = 'http://127.0.0.1:' + port + '/v1';
  const listed = await fetch(base + '/models?client_version=1', { headers: { 'X-Gateway-Key': token } });
  assert.deepEqual(await listed.json(), catalog);
  for (const [i, backend] of [chatgpt, bedrock].entries()) {
    const body = { model: catalog.models[i].slug, input: 'content', service_tier: 'default' };
    const response = await fetch(base + '/responses', { method: 'POST', headers: { ...headers, 'content-encoding': 'gzip' }, body: gzipSync(JSON.stringify(body)) });
    assert.equal(response.status, 200); assert.equal(await response.text(), 'data: example\n\n');
    assert.deepEqual(backend.requests[0].body, body);
    assert.equal(backend.requests[0].path, i ? '/v1/responses' : '/backend-api/codex/responses');
    checkHeaders(backend.requests[0].headers, i ? 'bedrock' : 'chatgpt');
  }
  for (const [credentials, model, status] of [[{ authorization: headers.authorization }, 'gpt-6.2-sol', 401],
    [{ ...headers, origin: 'https://example.com' }, 'gpt-6.2-sol', 401], [{ 'x-gateway-key': token }, 'gpt-6.2-sol', 401],
    [headers, 'unregistered', 400]]) {
    const r = await fetch(base + '/responses', { method: 'POST', headers: credentials, body: JSON.stringify({ model }) });
    assert.equal(r.status, status);
  }
  assert.equal(chatgpt.requests.length, 1); assert.equal(bedrock.requests.length, 1);
});

test('pins WebSocket continuations to one backend and rejects cross-route frames', async t => {
  const { port, chatgpt, bedrock } = await setup(t);
  for (const [index, destination] of [chatgpt, bedrock].entries()) {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/v1/responses', { headers });
    await once(ws, 'open');
    const send = async body => {
      const answer = once(ws, 'message');
      ws.send(JSON.stringify({ type: 'response.create', ...body }));
      return JSON.parse((await answer)[0]);
    };
    assert.equal((await send({ model: catalog.models[index].slug })).model, catalog.models[index].slug);
    assert.equal((await send({ previous_response_id: 'first', input: [] })).previous_response_id, 'first');
    assert.equal(destination.requests.length, 1);
    checkHeaders(destination.requests[0].headers, index ? 'bedrock' : 'chatgpt');
    const closed = once(ws, 'close');
    assert.equal((await send({ model: catalog.models[1-index].slug, previous_response_id: 'first' })).status, 409);
    await closed;
    assert.equal(destination.frames.length, 2);
  }
});
