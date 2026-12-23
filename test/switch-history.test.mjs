import test from 'node:test';
import assert from 'node:assert/strict';
import { SwitchHistory, filterReasoning } from '../src/switch-history.mjs';

test('uses streamed output when completion omits output and honors replacement tool declarations', () => {
  const state = new SwitchHistory();
  const user = { role: 'user', content: 'start' };
  const reply = { role: 'assistant', content: 'hello' };
  state.prepare({ input: [{ type: 'additional_tools', tools: ['original'] }, user] }, false);
  for (const item of [{ type: 'reasoning', encrypted_content: 'opaque' }, reply]) {
    state.observe({ type: 'response.output_item.done', item });
  }
  state.observe({ type: 'response.completed', response: { id: 'a', output: [] } });
  const replacement = { type: 'additional_tools', tools: [] };
  const next = { previous_response_id: 'a', input: [replacement, user] };
  state.prepare(next, true);
  assert.deepEqual(next, { input: [replacement, user, reply, user] });
});

test('unsuccessful responses cannot be used as a partial transcript', () => {
  for (const type of ['response.cancelled', 'response.failed', 'response.incomplete', 'error']) {
    const state = new SwitchHistory();
    state.prepare({ input: 'hello' }, false);
    state.observe({ type, response: { id: 'a', output: [{ role: 'assistant', content: 'hi' }] } });
    assert.throws(() => state.prepare({ previous_response_id: 'a', input: 'next' }, true), /full conversation/);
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
