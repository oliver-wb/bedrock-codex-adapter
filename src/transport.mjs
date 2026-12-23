import { WebSocket } from 'ws';

// ws defaults to 100 MiB. Let the provider enforce its own message size.
export const socketOptions = { perMessageDeflate: false, maxPayload: 0 };

// Slow readers should stall the sender, even for a single large message.
export function forward(source, destination, data, binary, onError) {
  destination.send(data, { binary }, error => {
    if (error) return onError();
    if (destination.bufferedAmount === 0 && source.readyState === WebSocket.OPEN && source.isPaused) {
      source.resume();
    }
  });
  if (destination.bufferedAmount > 0) source.pause();
}
