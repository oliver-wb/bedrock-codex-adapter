// Codex can replay an entire saved chat on a new connection, including after
// the gateway restarts. Only discard known foreign reasoning envelopes. Never
// decode them or edit the stored chat, compaction items or visible messages.
function encryptedReasoning(item) {
  return item?.type === 'reasoning' && typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0;
}

export function filterReasoning(request, destination) {
  if (!Array.isArray(request.input)) return false;
  const foreign = destination === 'chatgpt' ? 'rsn_' : 'gAAAA';
  const keep = item => !encryptedReasoning(item) || !item.encrypted_content.startsWith(foreign);
  const filtered = request.input.filter(keep);
  if (filtered.length === request.input.length) return false;
  request.input = filtered;
  return true;
}

function items(input) {
  if (typeof input === 'string') return [{ role: 'user', content: input }];
  return Array.isArray(input) ? input : [];
}

// previous_response_id is local to the upstream socket. Keep just the latest
// completed chain on this client socket for a switch that sends only a delta.
// No replay across clients, unknown branches, failed turns or oversized chains.
export class SwitchHistory {
  #last;
  #pending;
  #limit;
  constructor(limit) { this.#limit = limit; }

  prepare(frame, switching, bytes) {
    const parent = frame.previous_response_id;
    const previous = parent && parent === this.#last?.id ? this.#last : undefined;
    if (switching && this.#pending) {
      throw Object.assign(new Error('Wait for the current response before changing providers'), { status: 409 });
    }
    if (switching && parent && !previous) {
      throw Object.assign(new Error('Provider switch requires the full conversation history'), { status: 409 });
    }
    // A pipelined request can't safely be paired with the next completion.
    if (this.#pending) {
      this.#pending = { unavailable: true, remaining: (this.#pending.remaining ?? 1) + 1 };
      return;
    }
    const input = items(frame.input);
    const declared = input.filter(item => item?.type === 'additional_tools');
    const tools = declared.length ? declared : previous?.tools ?? [];
    const messages = input.filter(item => item?.type !== 'additional_tools' && !encryptedReasoning(item));
    const history = [...(previous?.history ?? []), ...messages];
    if (switching && previous) {
      frame.input = [...tools, ...previous.history, ...input.filter(item => item?.type !== 'additional_tools')];
      delete frame.previous_response_id;
    }
    const size = (previous?.size ?? 0) + bytes;
    this.#pending = (parent && !previous) || size > this.#limit
      ? { unavailable: true } : { tools, history, size, output: [], streamedBytes: 0 };
    this.#last = undefined;
  }

  observe(event, bytes) {
    const pending = this.#pending;
    if (!pending) return;
    if (event.type === 'response.output_item.done' && event.item && !pending.unavailable) {
      pending.streamedBytes += bytes;
      if (pending.size + pending.streamedBytes > this.#limit) this.#pending = { unavailable: true };
      else if (!encryptedReasoning(event.item)) pending.output.push(event.item);
    }
    if (!['response.completed', 'error', 'response.failed', 'response.incomplete', 'response.cancelled'].includes(event.type)) return;
    if (pending.remaining > 1) {
      pending.remaining--;
      return;
    }
    this.#pending = undefined;
    if (event.type === 'response.completed') {
      const { id, output } = event.response ?? {};
      if (id && !pending.unavailable) {
        const full = Array.isArray(output) && output.length > 0;
        const visible = full ? output.filter(item => !encryptedReasoning(item)) : pending.output;
        const size = pending.size + (full ? bytes : pending.streamedBytes);
        if (size <= this.#limit) this.#last = {
          id, tools: pending.tools, history: [...pending.history, ...visible], size,
        };
      }
    }
  }
}
