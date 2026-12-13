import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { createAdapter } from '../src/adapter.mjs';

const token = 'local-test-token-that-is-long-enough-123456';
const auth = { authorization: `Bearer ${token}` };

async function fixture(t, handle, readModelCatalog) {
  const requests = [], signed = [], logs = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const data of req) body += data;
    requests.push({ path: req.url, headers: req.headers, body });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'test-request' });
    res.write('data: {"type":"response.created"}\n\n');
    res.end('data: {"type":"response.completed"}\n\n');
  });
  const wss = new WebSocketServer({ server, perMessageDeflate: false });
  wss.on('connection', (ws, req) => {
    requests.push({ path: req.url, headers: req.headers, websocket: true });
    ws.on('message', data => handle(ws, JSON.parse(data)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const adapter = createAdapter({
    token, readModelCatalog, upstreamBaseUrl: `http://127.0.0.1:${server.address().port}/openai/v1`,
    modelAliases: { 'gpt-6.1-sol': 'global.openai.gpt-6.1-sol' },
    sign: async (url, method, body, headers) => {
      signed.push({ url: url.href, method, size: body.length });
      return { ...headers, host: url.host, authorization: 'upstream-signed' };
    },
    log: e => logs.push(e),
  });
  const port = await adapter.listen();
  t.after(async () => {
    await adapter.close();
    for (const ws of wss.clients) ws.terminate();
    await new Promise(resolve => wss.close(resolve));
    await new Promise(resolve => server.close(resolve));
  });
  return { adapter, port, requests, signed, logs };
}

test('authenticates locally, rejects browser origins, and restricts routes', async t => {
  const { port, requests } = await fixture(t, () => {});
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/health`)).status, 401);
  assert.equal((await fetch(`${base}/health`, { headers: { ...auth, origin: 'https://example.com' } })).status, 401);
  assert.equal((await fetch(`${base}/v1/arbitrary`, { headers: auth })).status, 404);
  const health = await (await fetch(`${base}/health`, { headers: auth })).json();
  assert.equal(health.ok, true);
  assert.equal(requests.length, 0);
});

test('serves the provider catalog locally with gateway authentication', async t => {
  const catalog = JSON.stringify({ models: [{ slug: 'global.openai.gpt-6.2-astra' }] });
  let available = true;
  const { port, requests } = await fixture(t, () => {}, () => {
    if (!available) throw new Error('missing file');
    return catalog;
  });
  const url = `http://127.0.0.1:${port}/v1/models?client_version=0.169.1`;
  const headers = { 'X-Gateway-Key': `Bearer ${token}` };
  assert.equal((await fetch(url)).status, 401);
  const result = await fetch(url, { headers });
  assert.equal(result.status, 200);
  assert.equal(await result.text(), catalog);
  available = false;
  assert.equal((await fetch(url, { headers })).status, 503);
  assert.equal(requests.length, 0);
});

test('authenticates signed-in clients with a separate gateway key over HTTP and WebSocket', async t => {
  const { port, requests, logs } = await fixture(t, () => {});
  const base = `http://127.0.0.1:${port}`;
  const identity = { authorization: 'Bearer test-chatgpt-credential', 'chatgpt-account-id': 'test-account-id' };
  const headers = { ...identity, 'X-Gateway-Key': `Bearer ${token}` };
  for (const invalid of [identity, { ...auth, 'X-Gateway-Key': 'wrong' }, { ...headers, origin: 'https://example.com' }]) {
    assert.equal((await fetch(`${base}/health`, { headers: invalid })).status, 401);
    const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/responses`, { headers: invalid });
    await assert.rejects(once(socket, 'open'), /401/);
  }
  assert.equal(requests.length, 0);
  assert.equal((await fetch(`${base}/health`, { headers: { ...identity, 'X-Gateway-Key': token } })).status, 200);
  const reply = await fetch(`${base}/v1/responses`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'gpt-6.1-sol', stream: true }),
  });
  assert.equal(reply.status, 200);
  await reply.text();
  const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/responses`, { headers });
  await once(socket, 'open');
  socket.close();
  await once(socket, 'close');
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.headers.authorization, 'upstream-signed');
    assert.equal(request.headers['x-gateway-key'], undefined);
    assert.equal(request.headers['chatgpt-account-id'], undefined);
  }
  for (const credential of [token, identity.authorization, identity['chatgpt-account-id']]) {
    assert.equal(JSON.stringify(logs).includes(credential), false);
  }
});

test('keeps one upstream socket for a tool-call continuation and preserves events', async t => {
  const messages = [];
  const { port, requests, signed, adapter, logs } = await fixture(t, (ws, message) => {
    messages.push(message);
    if (messages.length === 1) {
      ws.send(JSON.stringify({ type: 'response.completed', response: {
        id: 'resp_first', service_tier: 'ultrafast',
        output: [{ type: 'function_call', name: 'lookup', call_id: 'call_1', arguments: '{}' }],
        usage: { input_tokens: 4, output_tokens: 3 },
      } }));
    } else {
      ws.send(JSON.stringify({ type: 'response.output_text.delta', delta: 'tool result accepted' }));
      ws.send(JSON.stringify({ type: 'response.completed', response: {
        id: 'resp_second', service_tier: 'ultrafast', usage: { input_tokens: 10, output_tokens: 4 },
      } }));
    }
  });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/responses`, { headers: auth });
  await once(ws, 'open');
  let response = once(ws, 'message');
  ws.send(JSON.stringify({ type: 'response.create', model: 'gpt-6.1-sol', service_tier: 'ultrafast', input: 'private prompt' }));
  const first = JSON.parse((await response)[0]);
  assert.equal(first.response.output[0].call_id, 'call_1');
  response = once(ws, 'message');
  ws.send(JSON.stringify({
    type: 'response.create', previous_response_id: 'resp_first', service_tier: 'default',
    input: [{ type: 'function_call_output', call_id: 'call_1', output: 'private result' }],
  }));
  assert.equal(JSON.parse((await response)[0]).delta, 'tool result accepted');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/openai/v1/responses');
  assert.equal(requests[0].headers.authorization, 'upstream-signed');
  assert.equal(signed.length, 1);
  assert.equal(signed[0].method, 'GET');
  assert.equal(messages[0].service_tier, 'ultrafast');
  assert.equal(messages[0].model, 'global.openai.gpt-6.1-sol');
  assert.equal(messages[1].service_tier, 'default');
  assert.equal(messages[1].input[0].output, 'private result');
  assert.equal(adapter.stats.continuations, 1);
  assert.equal(JSON.stringify(logs).includes('private'), false);
  ws.close();
  await once(ws, 'close');
});

test('streams HTTP fallback and signs only the upstream request', async t => {
  const { port, requests, signed } = await fixture(t, () => {});
  const res = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'global.openai.gpt-6.1-sol', stream: true, input: 'test' }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-request-id'), 'test-request');
  assert.equal(await res.text(), 'data: {"type":"response.created"}\n\ndata: {"type":"response.completed"}\n\n');
  assert.equal(requests[0].headers.authorization, 'upstream-signed');
  assert.equal(JSON.parse(requests[0].body).service_tier, 'default');
  assert.equal(signed[0].method, 'POST');
});

test('fails a broken upstream connection without replaying the request', async t => {
  let count = 0;
  const { port } = await fixture(t, ws => { count++; ws.terminate(); });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/responses`, { headers: auth });
  await once(ws, 'open');
  const closed = once(ws, 'close');
  ws.send(JSON.stringify({ type: 'response.create', input: 'do not replay' }));
  await closed;
  assert.equal(count, 1);
});

test('retains code-mode tool declarations by response lineage, honors changes, and isolates sockets', async t => {
  const messages = [];
  const { port, logs } = await fixture(t, (ws, message) => {
    messages.push(message);
    ws.send(JSON.stringify({
      type: 'response.completed',
      response: { id: `resp_${messages.length}`, service_tier: 'ultrafast', output: [] },
    }));
  });
  async function connect() {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/responses`, { headers: auth });
    await once(ws, 'open');
    return ws;
  }
  async function send(ws, body) {
    const reply = once(ws, 'message');
    ws.send(JSON.stringify({ type: 'response.create', model: 'gpt-6.1-sol', ...body }));
    await reply;
    return messages.at(-1);
  }
  const ws = await connect();
  const a = { type: 'additional_tools', id: 'tools_a', role: 'developer', tools: [{ name: 'exec', description: 'private schema' }] };
  const b = { ...a, id: 'tools_b', tools: [{ name: 'exec' }, { name: 'wait' }] };
  const cleared = { ...a, id: 'tools_empty', tools: [] };
  const result = { type: 'custom_tool_call_output', call_id: 'call_first', output: 'private result' };
  await send(ws, { input: [a, { role: 'user', content: 'private prompt' }] });
  assert.deepEqual((await send(ws, { previous_response_id: 'resp_1', input: [result] })).input, [a, result]);
  assert.deepEqual((await send(ws, { previous_response_id: 'resp_2', input: [b, result] })).input, [b, result]);
  assert.deepEqual((await send(ws, { previous_response_id: 'resp_3', input: [result] })).input, [b, result]);
  // Forks use their own ancestor, not whichever tool list arrived most recently.
  assert.deepEqual((await send(ws, { previous_response_id: 'resp_1', input: [result] })).input, [a, result]);
  assert.deepEqual((await send(ws, { previous_response_id: 'resp_5', input: [cleared] })).input, [cleared]);
  assert.deepEqual((await send(ws, { previous_response_id: 'resp_6', input: [result] })).input, [cleared, result]);
  assert.deepEqual((await send(ws, { input: [result] })).input, [result]);
  assert.deepEqual((await send(ws, { previous_response_id: 'unknown', input: [result] })).input, [result]);
  const other = await connect();
  assert.deepEqual((await send(other, { previous_response_id: 'resp_1', input: [result] })).input, [result]);
  assert.equal(JSON.stringify(logs).includes('private'), false);
  ws.close();
  other.close();
});

test('records upstream error events without swallowing or exposing their payload', async t => {
  const { port, adapter, logs } = await fixture(t, ws => ws.send(JSON.stringify({
    type: 'error', error: { code: 'invalid_request', message: 'private request information' },
  })));
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/responses`, { headers: auth });
  await once(ws, 'open');
  const reply = once(ws, 'message');
  ws.send(JSON.stringify({ type: 'response.create', input: 'test' }));
  assert.equal(JSON.parse((await reply)[0]).error.message, 'private request information');
  assert.equal(adapter.stats.failed_responses, 1);
  assert.equal(logs.find(entry => entry.event === 'response.error').code, 'invalid_request');
  assert.equal(JSON.stringify(logs).includes('private'), false);
  ws.close();
});
