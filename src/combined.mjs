import http from 'node:http';
import https from 'node:https';
import { timingSafeEqual } from 'node:crypto';
import * as zlib from 'node:zlib';
import { WebSocket, WebSocketServer } from 'ws';
import { filterReasoning, SwitchHistory } from './switch-history.mjs';

const MAX_BYTES = 32 * 1024 * 1024;
const OPENAI_BASE = 'https://chatgpt.com/backend-api/codex';
const BEDROCK_BASE = 'http://127.0.0.1:8788/v1';

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

function jsonError(res, status, message) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { type: 'gateway_error', message } }));
}

function jsonFrame(bytes) {
  try { return JSON.parse(bytes.toString()); }
  catch { throw fail(400, 'Invalid JSON'); }
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BYTES) throw fail(413, 'Request too large');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  const encoding = req.headers['content-encoding'] ?? 'identity';
  if (encoding === 'identity') return body;
  const decode = { gzip: zlib.gunzipSync, br: zlib.brotliDecompressSync, zstd: zlib.zstdDecompressSync }[encoding];
  if (!Object.hasOwn({ gzip: true, br: true, zstd: true }, encoding) || !decode) throw fail(415, 'Unsupported content encoding');
  try { return decode(body, { maxOutputLength: MAX_BYTES }); }
  catch { throw fail(400, 'Invalid or oversized compressed request'); }
}

export function createCombinedGateway({ token, catalog, validateServiceTier, chatgptBase = OPENAI_BASE, bedrockBase = BEDROCK_BASE, log = () => {} }) {
  if (typeof token !== 'string' || token.length < 32) throw new Error('Missing adapter credential');
  const key = Buffer.from(token);
  const models = new Map(catalog.models.map(model => [model.slug,
    /^(global|us)\.openai\./.test(model.slug) ? 'bedrock' : 'chatgpt']));
  const catalogBody = JSON.stringify(catalog);
  const stats = { chatgpt: { websocket: 0, http: 0 }, bedrock: { websocket: 0, http: 0 } };
  const wsServer = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_BYTES });

  function authorized(req) {
    const header = req.headers['x-gateway-key'];
    if (req.headers.origin !== undefined || typeof header !== 'string') return false;
    const bytes = Buffer.from(header.replace(/^Bearer /, ''));
    return bytes.length === key.length && timingSafeEqual(bytes, key);
  }
  function route(model) {
    const backend = models.get(model);
    if (!backend) throw fail(400, 'Choose a model from the ChatGPT + Bedrock catalog');
    return backend;
  }
  function target(backend, path, req) {
    if (backend === 'bedrock') return {
      url: new URL(bedrockBase + path), headers: { authorization: 'Bearer ' + token },
    };
    const auth = req.headers.authorization;
    if (!auth?.startsWith('Bearer ') || auth === 'Bearer ' + token) throw fail(401, 'ChatGPT sign-in required');
    // Start with an allowlist. The local gateway credential never leaves this host.
    const headers = { authorization: auth };
    for (const [name, value] of Object.entries(req.headers)) {
      if (['chatgpt-account-id', 'openai-beta', 'user-agent', 'originator', 'version',
        'session_id', 'conversation_id', 'thread_id', 'x-client-request-id'].includes(name) || name.startsWith('x-codex-')) {
        headers[name] = value;
      }
    }
    return { url: new URL(chatgptBase + path), headers };
  }
  function count(backend, transport, model) {
    stats[backend][transport]++;
    log({ event: 'route', backend, transport, model });
  }

  const server = http.createServer(async (req, res) => {
    if (!authorized(req)) return jsonError(res, 401, 'Gateway authentication required');
    const path = req.url.split('?')[0];
    if (req.method === 'GET' && (path === '/v1/models' || path === '/health')) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(path === '/health' ? JSON.stringify({ ok: true, routes: stats }) : catalogBody);
    }
    const image = path === '/v1/images/generations' || path === '/v1/images/edits';
    if (req.method !== 'POST' || (!image && !['/v1/responses', '/v1/responses/compact'].includes(path))) {
      return jsonError(res, 404, 'Unsupported gateway route');
    }
    try {
      const body = await readBody(req);
      // Image edits can be multipart. Preserve the boundary and binary parts verbatim.
      let backend, model, payload = body;
      if (image) {
        backend = 'chatgpt';
        model = path.slice('/v1/'.length);
      } else {
        const request = jsonFrame(body) ?? {};
        model = request.model;
        backend = route(model);
        if (backend === 'bedrock') validateServiceTier?.(model, request.service_tier);
        if (filterReasoning(request, backend)) payload = JSON.stringify(request);
      }
      const { url, headers } = target(backend, path.slice('/v1'.length), req);
      const upstream = (url.protocol === 'https:' ? https : http).request(url, {
        method: 'POST', headers: {
          ...headers,
          'content-type': image ? req.headers['content-type'] ?? 'application/json' : 'application/json',
          accept: req.headers.accept ?? (image ? 'application/json' : 'text/event-stream'),
        },
      });
      res.on('close', () => upstream.destroy());
      upstream.on('error', () => {
        if (!res.headersSent) jsonError(res, 502, 'Could not reach ' + backend);
        else res.destroy();
      });
      upstream.on('response', reply => {
        const returned = {};
        for (const [name, value] of Object.entries(reply.headers)) {
          if (['content-type', 'content-encoding', 'retry-after', 'x-request-id'].includes(name)
              || name.startsWith('x-codex-')) returned[name] = value;
        }
        res.writeHead(reply.statusCode, { ...returned, 'cache-control': 'no-store' });
        reply.on('error', () => res.destroy());
        reply.pipe(res);
      });
      count(backend, 'http', model);
      upstream.end(payload);
    } catch (error) {
      if (!res.destroyed) jsonError(res, error.status ?? 502, error.status ? error.message : 'Gateway request failed');
    }
  });

  server.on('upgrade', (req, socket, head) => {
    if (!authorized(req) || req.url !== '/v1/responses') {
      return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
    wsServer.handleUpgrade(req, socket, head, client => {
      let backend, upstream, lastModel;
      const history = new SwitchHistory(MAX_BYTES);
      let waiting = [], waitingBytes = 0;
      function stop(status, message) {
        if (client.readyState !== WebSocket.OPEN) return;
        client.send(JSON.stringify({ type: 'error', status, error: { type: 'gateway_error', message } }));
        client.close(status < 500 ? 1008 : 1011, message.slice(0, 110));
      }
      function sendUp(data) {
        if (upstream.bufferedAmount + data.length > MAX_BYTES) return stop(503, 'Upstream backpressure');
        upstream.send(data, { binary: false }, err => { if (err) stop(502, 'Upstream send failed'); });
      }
      function connect(destination) {
        const { url, headers } = target(destination, '/responses', req);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        const prior = upstream;
        const next = new WebSocket(url, { headers, followRedirects: false, perMessageDeflate: false,
          handshakeTimeout: 15000, maxPayload: MAX_BYTES });
        // Retired sockets may emit close, error or late frames after a switch.
        upstream = next;
        backend = destination;
        prior?.terminate();
        next.on('error', () => { if (next === upstream) stop(502, 'Could not reach ' + destination); });
        next.on('unexpected-response', (_, reply) => {
          reply.resume();
          if (next === upstream) stop(reply.statusCode, destination + ' rejected the WebSocket connection (' + reply.statusCode + ')');
          next.terminate();
        });
        next.on('open', () => {
          if (next !== upstream || client.readyState !== WebSocket.OPEN) return next.terminate();
          for (const data of waiting) sendUp(data);
          waiting = []; waitingBytes = 0;
        });
        next.on('message', (data, binary) => {
          if (next !== upstream || client.readyState !== WebSocket.OPEN) return;
          if (client.bufferedAmount + data.length > MAX_BYTES) return stop(503, 'Client backpressure');
          if (!binary) {
            try { history.observe(JSON.parse(data.toString()), data.length); }
            catch { /* Non-JSON frames pass through unchanged. */ }
          }
          client.send(data, { binary }, err => { if (err) next.terminate(); });
        });
        next.on('close', code => {
          if (next === upstream && client.readyState === WebSocket.OPEN) client.close(code === 1000 ? 1000 : 1011);
        });
      }
      client.on('error', () => upstream?.terminate());
      client.on('close', () => { waiting = []; upstream?.terminate(); });
      client.on('message', (bytes, binary) => {
        if (client.readyState !== WebSocket.OPEN) return;
        try {
          if (binary) throw fail(400, 'Send Responses API frames as JSON text');
          const frame = jsonFrame(bytes);
          if (frame?.type === 'response.create') {
            const model = frame.model ?? lastModel;
            const destination = route(model);
            const switching = !!backend && backend !== destination;
            if (destination === 'bedrock') validateServiceTier?.(model, frame.service_tier);
            const changed = filterReasoning(frame, destination);
            history.prepare(frame, switching, bytes.length);
            if (changed || switching) bytes = Buffer.from(JSON.stringify(frame));
            if (bytes.length > MAX_BYTES) throw fail(413, 'Expanded history exceeds 32 MiB');
            if (!upstream || switching) connect(destination);
            lastModel = model;
            count(destination, 'websocket', frame.model);
          }
          if (!upstream) throw fail(400, 'The first frame must specify a model');
          if (upstream.readyState === WebSocket.OPEN) return sendUp(bytes);
          if (upstream.readyState !== WebSocket.CONNECTING) return stop(502, 'Upstream disconnected');
          if (waitingBytes + bytes.length > MAX_BYTES || waiting.length >= 128) return stop(413, 'Too many queued frames');
          waiting.push(bytes); waitingBytes += bytes.length;
        } catch (error) { stop(error.status ?? 502, error.status ? error.message : 'Could not open upstream connection'); }
      });
    });
  });
  return {
    server, stats,
    listen(port = 0) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server.address().port); });
      });
    },
    async close() {
      for (const client of wsServer.clients) client.terminate();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
