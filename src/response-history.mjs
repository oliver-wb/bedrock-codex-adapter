// Bedrock rejects stored custom-tool continuations with ambiguous call IDs.
// Supply explicit history instead of referencing the stored response. Keep
// immutable lineage nodes so forks never inherit another branch.
export class ResponseHistory {
  responses = new Map();
  pending;

  prepare(request) {
    const parent = this.responses.get(request.previous_response_id);
    const input = Array.isArray(request.input) ? request.input :
      typeof request.input === 'string' ? [{ role: 'user', content: request.input }] : [];
    this.pending = { parent, input: input.filter(item => item.type !== 'additional_tools') };
    if (!parent?.hasCustomCalls) return;

    const lineage = [];
    for (let node = parent; node; node = node.parent) lineage.push(node);
    const history = lineage.reverse().flatMap(node => [...node.input, ...node.output]);
    const declarations = input.filter(item => item.type === 'additional_tools');
    request.input = [...declarations, ...history, ...this.pending.input];
    delete request.previous_response_id;
  }

  complete(response) {
    if (!response?.id || !this.pending) return;
    const output = response.output ?? [];
    const node = {
      ...this.pending, output,
      hasCustomCalls: !!this.pending.parent?.hasCustomCalls ||
        this.pending.input.some(item => item.type === 'custom_tool_call') ||
        output.some(item => item.type === 'custom_tool_call'),
    };
    this.responses.set(response.id, node);
    if (this.responses.size > 256) this.responses.delete(this.responses.keys().next().value);
  }
}
