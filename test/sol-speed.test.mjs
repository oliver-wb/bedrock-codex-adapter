import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { createAdapter } from '../src/adapter.mjs';
import { createCombinedGateway } from '../src/combined.mjs';
import { bedrockSolSpeedCheck } from '../src/sol-speed.mjs';

const globalSol = 'global.openai.gpt-6.2-sol';
const usSol = 'us.openai.gpt-6.2-sol';
const chatgptSol = 'gpt-6.2-sol';
const astra = 'global.openai.gpt-6.2-astra';
const token = 'local-test-token-for-speed-verification';

test('Sol speed checks use the picker probe results for the current profile and region', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sol-tiers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const check = bedrockSolSpeedCheck(dir, { profile: 'default', region: 'us-east-1' });
  const path = join(dir, 'combined-tier-results.json');
  const report = { region: 'us-east-1', profile: 'default', unavailable: { [globalSol]: ['priority', 'ultrafast'] } };
  check(globalSol, 'ultrafast');
  writeFileSync(path, JSON.stringify(report));
  for (const tier of ['fast', 'priority', 'ultrafast']) assert.throws(() => check(globalSol, tier), /Choose Standard/);
  for (const tier of [undefined, 'default']) check(globalSol, tier);
  for (const model of [usSol, chatgptSol, astra]) check(model, 'ultrafast');
  for (const change of [{ profile: 'other' }, { region: 'us-west-2' }, { unavailable: {} }]) {
    writeFileSync(path, JSON.stringify({ ...report, ...change }));
    check(globalSol, 'ultrafast');
  }
});

test('Sol requests are checked before inference across both transports and routes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sol-transport-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const unavailable = Object.fromEntries([globalSol, usSol].map(slug => [slug, ['priority', 'ultrafast']]));
  writeFileSync(join(dir, 'combined-tier-results.json'), JSON.stringify({ region: 'us-east-1', profile: 'default', unavailable }));
  const validateServiceTier = bedrockSolSpeedCheck(dir, {});
  const requests = [];
  const upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.end('ok');
  });
  const sockets = new WebSocketServer({ server: upstream });
  sockets.on('connection', socket => socket.on('message', data => {
    requests.push(JSON.parse(data));
    socket.send(JSON.stringify({ type: 'response.completed' }));
  }));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const upstreamUrl = 'http://127.0.0.1:' + upstream.address().port;
  const adapter = createAdapter({ token, upstreamBaseUrl: upstreamUrl, sign: async () => ({}),
    modelAliases: { [chatgptSol]: globalSol }, validateServiceTier });
  const adapterPort = await adapter.listen();
  const gateway = createCombinedGateway({ token, validateServiceTier, bedrockBase: 'http://127.0.0.1:' + adapterPort + '/v1',
    chatgptBase: upstreamUrl, catalog: { models: [globalSol, usSol, chatgptSol, astra].map(slug => ({ slug })) } });
  const gatewayPort = await gateway.listen();
  t.after(async () => {
    await gateway.close(); await adapter.close();
    sockets.close(); upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  });

  const headers = { authorization: 'Bearer signed-in-test-account', 'x-gateway-key': token };
  async function post(port, body) {
    return fetch(`http://127.0.0.1:${port}/v1/responses`, { method: 'POST', headers, body: JSON.stringify(body) });
  }
  async function socketAt(port) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/responses`, { headers });
    await once(ws, 'open');
    return ws;
  }
  async function frame(ws, body, binary = false) {
    const answer = once(ws, 'message');
    ws.send(JSON.stringify({ type: 'response.create', ...body }), { binary });
    return JSON.parse((await answer)[0]);
  }
  for (const port of [gatewayPort, adapterPort]) {
    for (const model of [globalSol, usSol]) {
      for (const tier of ['priority', 'ultrafast']) {
        const res = await post(port, { model, service_tier: tier });
        assert.equal(res.status, 400);
        assert.match((await res.json()).error.message, /Choose Standard/);
      }
    }
    const ws = await socketAt(port);
    const rejection = await frame(ws, { model: usSol, service_tier: 'ultrafast' });
    assert.equal(rejection.status, 400);
    assert.match(rejection.error.message, /High reasoning/);
    if (port === gatewayPort) assert.equal(adapter.stats.websocket_connections, 0);
    ws.terminate();
    assert.equal(requests.length, 0);
  }
  const direct = await socketAt(adapterPort);
  assert.equal((await frame(direct, { model: chatgptSol, service_tier: 'fast' }, true)).status, 400);
  assert.equal((await frame(direct, { model: globalSol, reasoning: { effort: 'high' } })).type, 'response.completed');
  assert.equal((await frame(direct, { previous_response_id: 'r', service_tier: 'ultrafast' })).status, 400);
  direct.terminate();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].service_tier, 'default');
  assert.equal(requests[0].reasoning.effort, 'high');
  const ws = await socketAt(gatewayPort);
  assert.equal((await frame(ws, { model: usSol, service_tier: 'default' })).type, 'response.completed');
  assert.equal((await frame(ws, { previous_response_id: 'r', service_tier: 'priority' })).status, 400);
  ws.terminate();
  for (const model of [chatgptSol, astra]) {
    const res = await post(gatewayPort, { model, service_tier: 'ultrafast' });
    assert.equal(await res.text(), 'ok');
  }
  assert.deepEqual(requests.map(row => row.model), [globalSol, usSol, chatgptSol, astra]);
});
