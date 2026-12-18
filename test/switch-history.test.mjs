import test from 'node:test';
import assert from 'node:assert/strict';
import { SwitchHistory, filterReasoning } from '../src/switch-history.mjs';

test('uses streamed output when completion omits output and honors replacement tool declarations', () => {
  const state = new SwitchHistory(4096);
  const user = { role: 'user', content: 'start' };
  const reply = { role: 'assistant', content: 'hello' };
  state.prepare({ input: [{ type: 'additional_tools', tools: ['original'] }, user] }, false, 100);
  for (const item of [{ type: 'reasoning', encrypted_content: 'opaque' }, reply]) {
    state.observe({ type: 'response.output_item.done', item }, 100);
  }
  state.observe({ type: 'response.completed', response: { id: 'a', output: [] } }, 100);
  const replacement = { type: 'additional_tools', tools: [] };
  const next = { previous_response_id: 'a', input: [replacement, user] };
  state.prepare(next, true, 100);
  assert.deepEqual(next, { input: [replacement, user, reply, user] });
});

test('failed or oversized responses cannot be used as a partial transcript', () => {
  for (const type of ['response.completed', 'response.failed', 'response.incomplete', 'error']) {
    const state = new SwitchHistory(100);
    state.prepare({ input: 'hello' }, false, 60);
    state.observe({ type, response: { id: 'a', output: [{ role: 'assistant', content: 'hi' }] } },
      type === 'response.completed' ? 60 : 10);
    assert.throws(() => state.prepare({ previous_response_id: 'a', input: 'next' }, true, 10), /full conversation/);
  }
});

test('non-reasoning fields and unknown formats pass through without rewriting', () => {
  const frame = { input: [{ type: 'reasoning', summary: [] },
    { type: 'reasoning', encrypted_content: 'unrecognized' },
    { type: 'message', content: 'rsn_text' }, { type: 'function_call_output', output: 'gAAAA-text' }] };
  const original = structuredClone(frame);
  for (const backend of ['bedrock', 'chatgpt']) {
    assert.equal(filterReasoning(frame, backend), false);
    assert.deepEqual(frame, original);
  }
});
