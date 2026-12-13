import http from 'node:http';
import https from 'node:https';
import { timingSafeEqual, randomUUID, createHash } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { UnsupportedSolSpeed } from './sol-speed.mjs';
import { ResponseHistory } from './response-history.mjs';

const MAX_BYTES = 32 * 1024 * 1024;
const validCloseCode = code => code >= 1000 && code !== 1004 && code !== 1005 && code !== 1006 && code !== 1015;
const digest = value => value === undefined ? undefined : createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
const countTypes = items => (Array.isArray(items) ? items : []).reduce((counts, item) => {
  const key = item.type ?? item.role ?? 'unknown';
  counts[key] = (counts[key] ?? 0) + 1;
  return counts;
}, {});

export function createAdapter({ token, upstreamBaseUrl, sign, readModelCatalog, validateServiceTier, defaultServiceTier = 'default', modelAliases = {}, log = () => {}, retainAdditionalTools = true }) {
  if (typeof token !== 'string' || token.length < 32) throw new Error('A local token of at least 32 characters is required');
  const base = new URL(upstreamBaseUrl);
  const wsServer = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_BYTES });
  const agent = base.protocol === 'https:' ? new https.Agent({ keepAlive: true }) : new http.Agent({ keepAlive: true });
  const upstreamSockets = new Set();
  const stats = {
    websocket_connections: 0, http_requests: 0, response_requests: 0,
    completed_responses: 0, failed_responses: 0, active_connections: 0,
    requested_tiers: {}, resolved_tiers: {}, continuations: 0,
  };
  function authorized(req) {
    if (req.headers.origin) return false;
    // A signed-in Codex client reserves Authorization for its OpenAI credential.
    // Codex's gateway credential helper prefixes its header value with "Bearer ".
    const gatewayKey = req.headers['x-gateway-key']?.replace(/^Bearer /, '');
    const got = Buffer.from(gatewayKey ?? req.headers.authorization ?? '');
    const expected = Buffer.from(gatewayKey === undefined ? `Bearer ${token}` : token);
    return got.length === expected.length && timingSafeEqual(got, expected);
  }
  function upstreamUrl(pathname) {
    return new URL(base.href.replace(/\/$/, '') + pathname.slice('/v1'.length));
  }
  function error(res, status, message) {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ error: { message, type: 'adapter_error' } }));
  }
  function recordRequest(obj, transport, trace) {
    stats.response_requests++;
    if (obj.previous_response_id) stats.continuations++;
    const tier = obj.service_tier ?? 'unspecified';
    stats.requested_tiers[tier] = (stats.requested_tiers[tier] ?? 0) + 1;
    log({
      event: 'request', transport, ...trace, model: obj.model, service_tier: tier,
      continuation: !!obj.previous_response_id, previous_response_id: obj.previous_response_id,
      input_types: countTypes(obj.input),
      additional_tools: Array.isArray(obj.input) ? obj.input.filter(item => item.type === 'additional_tools').map(item => ({
        keys: Object.keys(item), digest: digest(item),
      })) : [],
      tool_result_ids: Array.isArray(obj.input) ? obj.input.filter(item => item.type?.endsWith('_call_output')).map(item => item.call_id) : [],
      tools_count: obj.tools?.length, tools_digest: digest(obj.tools),
      instructions_digest: digest(obj.instructions),
    });
  }
  function prepare(data, transport, trace, toolState, binary = false) {
    let obj;
    try { obj = JSON.parse(data.toString()); }
    catch (error) { if (binary) return data; throw error; }
    if (transport === 'http' || obj?.type === 'response.create') {
      if (Object.hasOwn(modelAliases, obj.model)) obj.model = modelAliases[obj.model];
      if (!obj.service_tier && defaultServiceTier) obj.service_tier = defaultServiceTier;
      const model = obj.model ?? toolState?.lastModel;
      validateServiceTier?.(model, obj.service_tier);
      if (toolState) toolState.lastModel = model;
      if (binary) return data;
      // Codex code mode sends tool declarations as transient additional_tools input
      // items. Bedrock accepts them but does not carry them into the next response.
      // Scope retention to this socket's response lineage, never to another chat.
      if (transport === 'websocket' && toolState && retainAdditionalTools) {
        const declared = Array.isArray(obj.input) ? obj.input.filter(item => item.type === 'additional_tools') : [];
        const inherited = obj.previous_response_id ? toolState.responses.get(obj.previous_response_id) : undefined;
        toolState.pending = declared.length ? declared : inherited;
        if (!declared.length && inherited?.length) {
          const input = Array.isArray(obj.input) ? obj.input :
            typeof obj.input === 'string' ? [{ role: 'user', content: obj.input }] : [];
          obj.input = [...inherited, ...input];
        }
      }
      if (transport === 'websocket') toolState?.history.prepare(obj);
      recordRequest(obj, transport, trace);
    }
    return binary ? data : Buffer.from(JSON.stringify(obj));
  }
  function observe(data, trace) {
    try {
      const obj = JSON.parse(data.toString());
      trace.events[obj.type] = (trace.events[obj.type] ?? 0) + 1;
      trace.first_event_ms ??= Date.now() - trace.started;
      if (obj.type === 'response.output_text.delta') trace.first_text_ms ??= Date.now() - trace.started;
      if (obj.type === 'error') {
        stats.failed_responses++;
        log({ event: 'response.error', id: trace.id, request: trace.request, code: obj.error?.code ?? obj.code });
      }
      if (!['response.completed', 'response.failed', 'response.incomplete'].includes(obj.type)) return;
      const response = obj.response ?? {};
      const tier = response.service_tier ?? 'unspecified';
      stats.resolved_tiers[tier] = (stats.resolved_tiers[tier] ?? 0) + 1;
      if (obj.type === 'response.completed') stats.completed_responses++;
      else stats.failed_responses++;
      log({
        event: obj.type, response_id: response.id, service_tier: tier,
        input_tokens: response.usage?.input_tokens, output_tokens: response.usage?.output_tokens,
        duration_ms: Date.now() - trace.started, id: trace.id, request: trace.request,
        first_event_ms: trace.first_event_ms, first_text_ms: trace.first_text_ms,
        output_types: countTypes(response.output),
        tool_calls: response.output?.filter(item => item.type?.endsWith('_call')).map(item => ({ call_id: item.call_id, name: item.name })),
        events: trace.events,
      });
    } catch { /* Frames without response metadata are forwarded without logging. */ }
  }
  const server = http.createServer(async (req, res) => {
    if (!authorized(req)) return error(res, 401, 'Local adapter authentication required');
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, upstream: base.origin, ...stats }));
    }
    if (req.method === 'GET' && req.url.split('?')[0] === '/v1/models' && readModelCatalog) {
      try {
        const catalog = await readModelCatalog();
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(catalog);
      } catch {
        return error(res, 503, 'Bedrock model catalog unavailable');
      }
    }
    if (req.url !== '/v1/responses' || req.method !== 'POST') return error(res, 404, 'Unsupported adapter route');
    let size = 0;
    const chunks = [];
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BYTES) return error(res, 413, 'Request exceeds 32 MiB');
        chunks.push(chunk);
      }
      const body = prepare(Buffer.concat(chunks), 'http');
      const url = upstreamUrl('/v1/responses');
      const headers = await sign(url, 'POST', body, {
        'content-type': 'application/json', accept: 'text/event-stream',
      });
      stats.http_requests++;
      const upstream = (url.protocol === 'https:' ? https : http).request(url, {
        method: 'POST', headers, agent,
      });
      upstream.on('response', reply => {
        res.writeHead(reply.statusCode, {
          'content-type': reply.headers['content-type'] ?? 'application/json',
          'cache-control': 'no-store',
          ...(reply.headers['x-request-id'] ? { 'x-request-id': reply.headers['x-request-id'] } : {}),
        });
        reply.pipe(res);
      });
      upstream.on('error', () => {
        log({ event: 'upstream_http_error' });
        if (!res.headersSent) error(res, 502, 'Bedrock HTTP connection failed');
        else res.destroy();
      });
      res.on('close', () => upstream.destroy());
      upstream.end(body);
    } catch (e) {
      if (e instanceof UnsupportedSolSpeed) return error(res, e.status, e.message);
      if (!res.headersSent) error(res, e instanceof SyntaxError ? 400 : 502,
        e instanceof SyntaxError ? 'Invalid JSON' : 'Could not prepare Bedrock request');
    }
  });
  server.on('upgrade', async (req, socket, head) => {
    if (!authorized(req) || req.url !== '/v1/responses') {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const id = randomUUID();
    let upstream;
    let accepted = false;
    try {
      const url = upstreamUrl('/v1/responses');
      const headers = await sign(url, 'GET', Buffer.alloc(0), {});
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      upstream = new WebSocket(url, {
        headers, perMessageDeflate: false, maxPayload: MAX_BYTES, handshakeTimeout: 15000,
        followRedirects: false,
      });
      upstreamSockets.add(upstream);
      socket.on('close', () => { if (!accepted) upstream.terminate(); });
      upstream.on('unexpected-response', (_, reply) => {
        log({ event: 'upstream_upgrade_rejected', id, status: reply.statusCode });
        reply.resume();
        upstream.terminate();
        if (!socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      });
      upstream.on('error', () => {
        log({ event: 'upstream_websocket_error', id });
        if (!accepted && !socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      });
      upstream.on('open', () => {
        if (socket.destroyed) return upstream.terminate();
        wsServer.handleUpgrade(req, socket, head, client => {
          accepted = true;
          stats.websocket_connections++;
          stats.active_connections++;
          let trace = { id, request: 0, started: Date.now(), events: {} };
          const toolState = { responses: new Map(), pending: undefined, history: new ResponseHistory() };
          log({ event: 'websocket_connected', id });
          client.on('error', () => upstream.terminate());
          client.on('message', (data, binary) => {
            if (upstream.readyState !== WebSocket.OPEN) return client.close(1011, 'Upstream disconnected');
            try {
              const nextTrace = { id, request: trace.request + 1, started: Date.now(), events: {} };
              const outgoing = prepare(data, 'websocket', { id, request: nextTrace.request }, toolState, binary);
              if (outgoing.length > MAX_BYTES) return client.close(1009, 'Expanded history exceeds 32 MiB');
              if (upstream.bufferedAmount > MAX_BYTES) return client.close(1013, 'Upstream backpressure');
              trace = nextTrace;
              upstream.send(outgoing, { binary }, e => { if (e) client.close(1011, 'Upstream send failed'); });
            } catch (error) {
              if (!(error instanceof UnsupportedSolSpeed)) return client.close(1007, 'Invalid JSON');
              client.send(JSON.stringify({ type: 'error', status: error.status, error: {
                type: 'invalid_request_error', code: 'unsupported_service_tier', param: 'service_tier', message: error.message,
              } }));
            }
          });
          upstream.on('message', (data, binary) => {
            if (!binary) {
              try {
                const event = JSON.parse(data.toString());
                if (event.type === 'response.completed' && event.response?.id) {
                  toolState.history.complete(event.response);
                  if (retainAdditionalTools) {
                    toolState.responses.set(event.response.id, toolState.pending);
                    // Long sessions need bounded metadata; retained tool schemas are
                    // shared references and old response IDs expire on this socket.
                    if (toolState.responses.size > 256) toolState.responses.delete(toolState.responses.keys().next().value);
                  }
                }
              } catch { /* Forward malformed/unknown frames unchanged. */ }
            }
            if (!binary) observe(data, trace);
            if (client.readyState !== WebSocket.OPEN) return;
            if (client.bufferedAmount > MAX_BYTES) return client.close(1013, 'Client backpressure');
            client.send(data, { binary }, e => { if (e) upstream.terminate(); });
          });
          client.on('close', () => {
            stats.active_connections--;
            if (upstream.readyState === WebSocket.OPEN) upstream.close(1000);
            else upstream.terminate();
          });
          upstream.on('close', code => {
            if (client.readyState === WebSocket.OPEN) client.close(validCloseCode(code) ? code : 1011);
          });
        });
      });
      upstream.on('close', () => upstreamSockets.delete(upstream));
    } catch {
      log({ event: 'upstream_auth_error', id });
      upstream?.terminate();
      if (!socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  });
  return {
    server, stats,
    listen: (port = 0) => new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server.address().port))),
    close: async () => {
      for (const socket of wsServer.clients) socket.terminate();
      for (const socket of upstreamSockets) socket.terminate();
      agent.destroy();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
