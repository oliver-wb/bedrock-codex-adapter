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
  const replies = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const data of req) chunks.push(data);
    const raw = Buffer.concat(chunks);
    if (req.url.startsWith('/backend-api/codex/images/')) {
      requests.push({ path: req.url, headers: req.headers, raw });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"data":[]}');
    }
    requests.push({ path: req.url, headers: req.headers, body: JSON.parse(raw) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: example\n\n');
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (ws, req) => {
    requests.push({ path: req.url, headers: req.headers });
    ws.on('message', data => { frames.push(JSON.parse(data)); for (const reply of replies.shift() ?? [JSON.parse(data)]) ws.send(JSON.stringify(reply)); });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    for (const ws of sockets.clients) ws.terminate();
    sockets.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { url: 'http://127.0.0.1:' + server.address().port, requests, frames, replies };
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

test('preserves same-route continuations and refuses a switch during an active response', async t => {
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

const models = catalog.models.map(m => m.slug);
const thought = (index, id) => ({ type: 'reasoning', id, summary: [],
  encrypted_content: index ? 'rsn_eyJ.example.signature' : 'gAAAA-example' });
const user = { type: 'message', role: 'user', content: 'Remember the color teal' };
const assistant = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] };
const tools = { type: 'additional_tools', tools: [{ name: 'lookup' }] };
const call = { type: 'custom_tool_call', name: 'lookup', call_id: 'abc', input: 'color' };
const result = { type: 'custom_tool_call_output', call_id: 'abc', output: 'teal' };
const done = (id, output) => ({ type: 'response.completed', response: { id, output } });

async function socket(t, port) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/v1/responses', { headers });
  t.after(() => ws.terminate());
  await once(ws, 'open');
  return async body => {
    const answer = once(ws, 'message');
    ws.send(JSON.stringify({ type: 'response.create', ...body }));
    return JSON.parse((await answer)[0]);
  };
}

for (const from of [0, 1]) {
  const to = 1 - from;
  const direction = from ? 'Bedrock to ChatGPT' : 'ChatGPT to Bedrock';
  test(direction + ': restored mixed history over a fresh socket and compressed HTTP', async t => {
    const { port, chatgpt, bedrock } = await setup(t);
    const destination = [chatgpt, bedrock][to];
    const local = thought(to, 'local');
    const opaque = { type: 'compaction', encrypted_content: 'opaque' };
    const input = [tools, user, thought(from, 'foreign'), call, result, local, assistant, opaque];
    const body = { model: models[to], input, include: ['reasoning.encrypted_content'], reasoning: { effort: 'high' } };
    const expected = { ...body, input: [tools, user, call, result, local, assistant, opaque] };
    const send = await socket(t, port);
    assert.deepEqual(await send(body), { type: 'response.create', ...expected });
    for (const path of ['/responses', '/responses/compact']) {
      const response = await fetch('http://127.0.0.1:' + port + '/v1' + path, {
        method: 'POST', headers: { ...headers, 'content-encoding': 'gzip' }, body: gzipSync(JSON.stringify(body)),
      });
      assert.equal(response.status, 200);
      await response.text();
      assert.deepEqual(destination.requests.at(-1).body, expected);
    }
  });

  test(direction + ': same socket can switch back, preserving tool history and credential isolation', async t => {
    const { port, chatgpt, bedrock } = await setup(t);
    const [source, destination] = from ? [bedrock, chatgpt] : [chatgpt, bedrock];
    const send = await socket(t, port);
    source.replies.push([done('r1', [thought(from, 'a'), call])], [done('r2', [assistant])]);
    destination.replies.push([done('r3', [thought(to, 'b'), assistant])]);
    await send({ model: models[from], input: [tools, user] });
    await send({ previous_response_id: 'r1', input: [result] });
    assert.equal(source.frames[1].previous_response_id, 'r1');
    const next = { role: 'user', content: 'Which color?' };
    const switched = await send({ model: models[to], previous_response_id: 'r2', input: [next] });
    assert.equal(switched.type, 'response.completed');
    assert.deepEqual(destination.frames[0].input, [tools, user, call, result, assistant, next]);
    assert.equal(destination.frames[0].previous_response_id, undefined);
    checkHeaders(destination.requests[0].headers, to ? 'bedrock' : 'chatgpt');
    const back = await send({ model: models[from], previous_response_id: 'r3', input: [tools, next] });
    assert.deepEqual(back.input, [tools, user, call, result, assistant, next, assistant, next]);
    assert.equal(back.previous_response_id, undefined);
    assert.equal(source.requests.length, 2);
    checkHeaders(source.requests[1].headers, from ? 'bedrock' : 'chatgpt');
  });
}

test('switch with an explicit transcript uses only the supplied branch', async t => {
  const { port, chatgpt, bedrock } = await setup(t);
  const send = await socket(t, port);
  chatgpt.replies.push([done('original', [thought(0, 'chat'), assistant])]);
  await send({ model: models[0], input: 'branch only' });
  const switched = await send({ model: models[1], input: [user, thought(0, 'chat'), assistant] });
  assert.deepEqual(switched.input, [user, assistant]);
  assert.equal(bedrock.frames.length, 1);
});

test('unknown and cross-socket response references never inherit cached history', async t => {
  const { port, chatgpt, bedrock } = await setup(t);
  const first = await socket(t, port), second = await socket(t, port);
  chatgpt.replies.push([done('private', [assistant])], [done('separate', [assistant])]);
  await first({ model: models[0], input: 'private' });
  await second({ model: models[0], input: 'separate' });
  const answer = await second({ model: models[1], previous_response_id: 'private', input: 'next' });
  assert.equal(answer.status, 409);
  assert.equal(bedrock.requests.length, 0);
});

test('image generation and edits use ChatGPT credentials and preserve the payload', async t => {
  const { port, chatgpt, bedrock } = await setup(t);
  const base = 'http://127.0.0.1:' + port + '/v1/images/';
  for (const [action, type, body] of [
    ['generations', 'application/json', Buffer.from('{"model":"gpt-image-2","prompt":"a leaf"}')],
    ['edits', 'multipart/form-data; boundary=test', Buffer.from('--test\r\nContent-Disposition: form-data; name="image"\r\n\r\n\xff\x00\r\n--test--\r\n', 'latin1')],
  ]) {
    const response = await fetch(base + action, { method: 'POST', headers: { ...headers, 'content-type': type }, body });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { data: [] });
    const request = chatgpt.requests.at(-1);
    assert.equal(request.path, '/backend-api/codex/images/' + action);
    assert.equal(request.headers['content-type'], type);
    assert.deepEqual(request.raw, body);
    checkHeaders(request.headers, 'chatgpt');
  }
  assert.equal(chatgpt.requests.length, 2);
  assert.equal(bedrock.requests.length, 0);
});

test('image routes require both credentials and reject other methods and paths', async t => {
  const { port, chatgpt, bedrock } = await setup(t);
  for (const [action, method, credentials, status] of [
    ['generations', 'POST', { authorization: headers.authorization }, 401],
    ['edits', 'POST', { 'x-gateway-key': token }, 401],
    ['generations', 'POST', { ...headers, authorization: 'Bearer ' + token }, 401],
    ['generations', 'GET', headers, 404],
    ['variations', 'POST', headers, 404],
  ]) {
    const response = await fetch('http://127.0.0.1:' + port + '/v1/images/' + action, { method, headers: credentials });
    assert.equal(response.status, status);
  }
  assert.equal(chatgpt.requests.length + bedrock.requests.length, 0);
});
