import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket } from 'ws';

const config = JSON.parse(readFileSync(join(homedir(), '.config/bedrock-codex-adapter/config.json'), 'utf8'));
const token = readFileSync(config.token_file, 'utf8').trim();
const model = process.argv.includes('--model') ? process.argv[process.argv.indexOf('--model') + 1] : 'global.openai.gpt-6.1-sol';
const tier = process.argv.includes('--service-tier') ? process.argv[process.argv.indexOf('--service-tier') + 1] : 'ultrafast';
const ws = new WebSocket(`ws://127.0.0.1:${config.port}/v1/responses`, { headers: { authorization: `Bearer ${token}` } });
await once(ws, 'open');
async function response(payload) {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error('Response timed out')), 45000);
    let firstText = null;
    let text = '';
    function finish(error, value) {
      clearTimeout(timeout);
      ws.off('message', onMessage);
      ws.off('error', onError);
      ws.off('close', onClose);
      if (error) reject(error);
      else resolve(value);
    }
    const onError = error => finish(error);
    const onClose = () => finish(new Error('Socket closed before completion'));
    function onMessage(data) {
      const event = JSON.parse(data);
      if (event.type === 'error') return finish(new Error(JSON.stringify(event.error)));
      if (event.type === 'response.output_text.delta') {
        firstText ??= performance.now() - started;
        text += event.delta;
      }
      if (event.type === 'response.failed' || event.type === 'response.incomplete') {
        return finish(new Error(JSON.stringify(event.response?.error ?? event.type)));
      }
      if (event.type === 'response.completed') {
        finish(null, {
          response: event.response, text,
          total_ms: Math.round(performance.now() - started),
          first_text_ms: firstText === null ? null : Math.round(firstText),
        });
      }
    }
    ws.on('message', onMessage);
    ws.once('error', onError);
    ws.once('close', onClose);
    ws.send(JSON.stringify(payload));
  });
}
try {
  const common = {
    type: 'response.create', model,
    store: false, service_tier: tier, reasoning: { effort: 'low' },
    max_output_tokens: 256,
    tools: [{
      type: 'function', name: 'adapter_probe', description: 'Return the test value.',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      strict: true,
    }],
  };
  const first = await response({
    ...common, input: [{ role: 'user', content: 'Call adapter_probe once.' }],
    tool_choice: { type: 'function', name: 'adapter_probe' },
  });
  const call = first.response.output.find(item => item.type === 'function_call');
  assert.equal(call?.name, 'adapter_probe');
  assert.equal(first.response.service_tier, tier);
  const second = await response({
    ...common, previous_response_id: first.response.id, tool_choice: 'none',
    input: [
      { type: 'function_call_output', call_id: call.call_id, output: '42' },
      { role: 'user', content: 'Reply with exactly the value from the tool.' },
    ],
  });
  assert.equal(second.text.trim(), '42');
  assert.equal(second.response.service_tier, tier);
  const summarize = item => ({
    response_id: item.response.id, status: item.response.status,
    service_tier: item.response.service_tier, usage: item.response.usage,
    total_ms: item.total_ms, first_text_ms: item.first_text_ms,
  });
  const report = { model, requested_tier: tier, at: new Date().toISOString(), passed: true, same_socket: true, tool_call: summarize(first), continuation: summarize(second) };
  mkdirSync('test-results', { recursive: true });
  writeFileSync(`test-results/live-smoke-${model.replace(/[^a-zA-Z0-9.-]/g, '_')}-${tier}.json`, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally {
  ws.close();
}
