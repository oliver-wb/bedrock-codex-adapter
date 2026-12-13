import test from 'node:test';
import assert from 'node:assert/strict';
import { ResponseHistory } from '../src/response-history.mjs';

const tools = { type: 'additional_tools', tools: [{ name: 'exec' }] };
const user = { role: 'user', content: 'Start' };
const call = { type: 'custom_tool_call', call_id: 'call_a', name: 'exec', input: 'test' };
const result = { type: 'custom_tool_call_output', call_id: 'call_a', output: '42' };

test('expands custom-call continuations exactly once, preserving IDs and current declarations', () => {
  const state = new ResponseHistory();
  state.prepare({ input: [tools, user] });
  state.complete({ id: 'first', output: [call] });
  const changed = { ...tools, tools: [{ name: 'exec' }, { name: 'wait' }] };
  const next = { previous_response_id: 'first', input: [changed, result], model: 'model', service_tier: 'ultrafast' };
  state.prepare(next);
  assert.deepEqual(next, { input: [changed, user, call, result], model: 'model', service_tier: 'ultrafast' });
  const secondCall = { ...call, call_id: 'call_b' };
  state.complete({ id: 'second', output: [secondCall] });
  const nextResult = { ...result, call_id: 'call_b' };
  const third = { previous_response_id: 'second', input: [changed, nextResult] };
  state.prepare(third);
  assert.deepEqual(third.input, [changed, user, call, result, secondCall, nextResult]);
  assert.equal(third.previous_response_id, undefined);
});

test('keeps forks, new conversations, and separate socket histories isolated', () => {
  const state = new ResponseHistory();
  state.prepare({ input: [user] });
  state.complete({ id: 'first', output: [call] });
  state.prepare({ previous_response_id: 'first', input: [result] });
  const branchOnly = { role: 'assistant', content: 'Only on branch A' };
  state.complete({ id: 'branch-a', output: [branchOnly] });
  const branchB = { previous_response_id: 'first', input: [result] };
  state.prepare(branchB);
  assert.deepEqual(branchB.input, [user, call, result]);
  const fresh = { input: 'New task' };
  state.prepare(fresh);
  assert.deepEqual(fresh, { input: 'New task' });
  state.complete({ id: 'fresh', output: [] });
  const subsequent = { previous_response_id: 'fresh', input: 'Continue' };
  state.prepare(subsequent);
  assert.equal(subsequent.previous_response_id, 'fresh');
  const unknown = { previous_response_id: 'first', input: [result] };
  new ResponseHistory().prepare(unknown);
  assert.equal(unknown.previous_response_id, 'first');
});

test('preserves native function-call continuation and does not commit failed attempts', () => {
  const state = new ResponseHistory();
  state.prepare({ input: [user] });
  state.complete({ id: 'first', output: [{ ...call, type: 'function_call' }] });
  const next = { previous_response_id: 'first', input: [result] };
  state.prepare(next);
  assert.equal(next.previous_response_id, 'first');
  state.prepare({ input: [user] });
  state.complete({ id: 'custom', output: [call] });
  // No completion event for the failed request, then retry its parent.
  state.prepare({ previous_response_id: 'custom', input: [result] });
  const retry = { previous_response_id: 'custom', input: [result] };
  state.prepare(retry);
  assert.deepEqual(retry.input, [user, call, result]);
});

test('recognizes custom calls restored from a saved conversation', () => {
  const state = new ResponseHistory();
  state.prepare({ input: [user, call, result] });
  const reply = { role: 'assistant', content: '42' };
  state.complete({ id: 'restored', output: [reply] });
  const followup = { role: 'user', content: 'Continue' };
  const request = { previous_response_id: 'restored', input: [followup] };
  state.prepare(request);
  assert.deepEqual(request.input, [user, call, result, reply, followup]);
  assert.equal(request.previous_response_id, undefined);
});
