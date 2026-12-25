/**
 * HTTP transport tests: startHttpTransport's own logic (the bearer-token gate, the health endpoint, 404 routing,
 * DNS-rebinding checks, log lines) and the /mcp flow through it with real MCP clients: both protocol eras, the
 * stateless 405s, and one server per request, each closed once. The built `dist/cli-http.js` is exercised by
 * tests/integration/spawn-http.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import pino from 'pino';

import { VectrosMCPServer, createPerRequestServer } from '../../src/server.js';
import { startHttpTransport, isLoopbackBindHost, shouldRefuseInsecureBind } from '../../src/transport/http.js';

const silent = pino({ level: 'silent' });

/**
 * Raw HTTP POST to /mcp with caller-controlled Host/Origin headers — `fetch`
 * forbids setting the Host header, so the DNS-rebinding tests need node:http.
 */
function rawPost(
  port: number,
  headers: Record<string, string>,
  path = '/mcp',
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  });
}

/** Make a fresh server with validateOnStart off (no real ping). */
function makeServer() {
  return new VectrosMCPServer({
    apiKey: 'ssk_test_http_unit',
    apiBaseUrl: 'http://127.0.0.1:1',
    logger: silent,
    validateOnStart: false,
    transport: 'http',
  });
}

test('HTTP transport starts on random port + closes cleanly', async () => {
  const handle = await startHttpTransport({
    mcpServer: makeServer(), createServer: makeServer, validateOnStart: false,
    log: silent,
    port: 0, // OS assigns
  });
  assert.equal(handle.address.host, '127.0.0.1');
  assert.ok(handle.address.port > 0, 'OS-assigned port');
  await handle.close();
});

test('HTTP transport / and /healthz return 200', async () => {
  const handle = await startHttpTransport({
    mcpServer: makeServer(), createServer: makeServer, validateOnStart: false,
    log: silent,
    port: 0,
  });
  try {
    const base = `http://${handle.address.host}:${handle.address.port}`;

    const r1 = await fetch(`${base}/`);
    assert.equal(r1.status, 200);
    const b1 = (await r1.json()) as Record<string, unknown>;
    assert.equal(b1.status, 'ok');
    assert.equal(b1.service, 'vectros-mcp-server');

    const r2 = await fetch(`${base}/healthz`);
    assert.equal(r2.status, 200);
  } finally {
    await handle.close();
  }
});

test('HTTP transport returns 404 for unknown paths', async () => {
  const handle = await startHttpTransport({
    mcpServer: makeServer(), createServer: makeServer, validateOnStart: false,
    log: silent,
    port: 0,
  });
  try {
    const r = await fetch(`http://${handle.address.host}:${handle.address.port}/random-path`);
    assert.equal(r.status, 404);
    const body = (await r.json()) as Record<string, unknown>;
    assert.equal(body.error, 'not_found');
    assert.match(String(body.hint), /\/mcp/);
  } finally {
    await handle.close();
  }
});

test('HTTP transport with bearerToken rejects requests without Authorization (/mcp)', async () => {
  const handle = await startHttpTransport({
    mcpServer: makeServer(), createServer: makeServer, validateOnStart: false,
    log: silent,
    port: 0,
    bearerToken: 'secret-token-xyz',
  });
  try {
    const r = await fetch(`http://${handle.address.host}:${handle.address.port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(r.status, 401);
  } finally {
    await handle.close();
  }
});

test('HTTP transport with bearerToken rejects requests with wrong token', async () => {
  const handle = await startHttpTransport({
    mcpServer: makeServer(), createServer: makeServer, validateOnStart: false,
    log: silent,
    port: 0,
    bearerToken: 'correct-token',
  });
  try {
    const r = await fetch(`http://${handle.address.host}:${handle.address.port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer wrong-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(r.status, 401);
  } finally {
    await handle.close();
  }
});

test('HTTP transport with bearerToken: the CORRECT token gets PAST the gate (not 401)', async () => {
  // The reject paths above only prove the gate says "no". This proves the
  // accept half — constantTimeEqual must return true for a matching token, or a
  // bug that always-rejects (or an off-by-one length check) would lock out every
  // valid client while all the 401-expecting tests stayed green.
  const handle = await startHttpTransport({
    mcpServer: makeServer(), createServer: makeServer, validateOnStart: false,
    log: silent,
    port: 0,
    bearerToken: 'correct-token',
  });
  try {
    const r = await rawPost(handle.address.port, {
      Host: `127.0.0.1:${handle.address.port}`,
      Authorization: 'Bearer correct-token',
    });
    assert.notEqual(r.status, 401, 'a valid bearer must pass the auth gate');
    // Case-insensitive scheme prefix must also work.
    const r2 = await rawPost(handle.address.port, {
      Host: `127.0.0.1:${handle.address.port}`,
      Authorization: 'bearer correct-token',
    });
    assert.notEqual(r2.status, 401, 'the "bearer " scheme prefix is case-insensitive');
  } finally {
    await handle.close();
  }
});

test('HTTP transport with bearerToken: healthz still accessible without auth', async () => {
  // Health checks must work for k8s readiness probes etc. — bearer
  // gate only applies to /mcp.
  const handle = await startHttpTransport({
    mcpServer: makeServer(), createServer: makeServer, validateOnStart: false,
    log: silent,
    port: 0,
    bearerToken: 'secret',
  });
  try {
    const r = await fetch(`http://${handle.address.host}:${handle.address.port}/healthz`);
    assert.equal(r.status, 200, 'healthz must NOT require auth (probe-friendliness)');
  } finally {
    await handle.close();
  }
});

test('HTTP transport without bearerToken: anyone can call /mcp (warned in startup log)', async () => {
  // Note: we don't actually exercise an end-to-end MCP call here
  // (that's the integration test). We verify that the request gets
  // past the auth gate by checking we don't get a 401.
  const handle = await startHttpTransport({
    mcpServer: makeServer(), createServer: makeServer, validateOnStart: false,
    log: silent,
    port: 0,
    // bearerToken: undefined
  });
  try {
    const r = await fetch(`http://${handle.address.host}:${handle.address.port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    // Not 401 — gate is open. The SDK might 400/406/200 depending on
    // the request shape but anything other than 401 proves the gate
    // didn't reject us.
    assert.notEqual(r.status, 401, 'no-token mode must NOT reject');
  } finally {
    await handle.close();
  }
});

// ── Non-loopback bind classification (drives the require-bearer guard) ───────

test('isLoopbackBindHost classifies loopback vs network binds', () => {
  for (const h of ['127.0.0.1', 'localhost', '::1', '[::1]', 'LOCALHOST']) {
    assert.equal(isLoopbackBindHost(h), true, `${h} is loopback`);
  }
  for (const h of ['0.0.0.0', '::', '10.0.0.5', 'example.com']) {
    assert.equal(isLoopbackBindHost(h), false, `${h} is non-loopback`);
  }
});

test('shouldRefuseInsecureBind: only a non-loopback bind with no bearer + no opt-out refuses', () => {
  // Loopback never refuses, regardless of bearer/opt-out.
  assert.equal(shouldRefuseInsecureBind('127.0.0.1', false, false), false);
  assert.equal(shouldRefuseInsecureBind('localhost', false, false), false);
  // Non-loopback with no bearer + no opt-out → REFUSE.
  assert.equal(shouldRefuseInsecureBind('0.0.0.0', false, false), true);
  assert.equal(shouldRefuseInsecureBind('10.0.0.5', false, false), true);
  // Non-loopback rescued by a bearer token.
  assert.equal(shouldRefuseInsecureBind('0.0.0.0', true, false), false);
  // Non-loopback rescued by the explicit opt-out.
  assert.equal(shouldRefuseInsecureBind('0.0.0.0', false, true), false);
});

// ── DNS-rebinding / cross-origin guard ──────────────────────────────────────

test('rejects /mcp with a disallowed Host header (DNS-rebinding)', async () => {
  const handle = await startHttpTransport({ mcpServer: makeServer(), createServer: makeServer, validateOnStart: false, log: silent, port: 0 });
  try {
    // A rebound browser connects to the loopback IP but sends the attacker
    // domain as Host — must be 403 before any auth/processing.
    const r = await rawPost(handle.address.port, { Host: 'attacker.evil.com' });
    assert.equal(r.status, 403);
    assert.match(r.body, /host_or_origin_not_allowed/);
  } finally {
    await handle.close();
  }
});

test('rejects /mcp with a disallowed Origin header (cross-origin web page)', async () => {
  const handle = await startHttpTransport({ mcpServer: makeServer(), createServer: makeServer, validateOnStart: false, log: silent, port: 0 });
  try {
    const r = await rawPost(handle.address.port, {
      Host: `127.0.0.1:${handle.address.port}`,
      Origin: 'https://evil.example.com',
    });
    assert.equal(r.status, 403);
  } finally {
    await handle.close();
  }
});

test('allows /mcp with the loopback Host and NO Origin (non-browser MCP client)', async () => {
  const handle = await startHttpTransport({ mcpServer: makeServer(), createServer: makeServer, validateOnStart: false, log: silent, port: 0 });
  try {
    const r = await rawPost(handle.address.port, { Host: `127.0.0.1:${handle.address.port}` });
    // Past the rebinding gate — the SDK may 400/406/200, but NOT 403.
    assert.notEqual(r.status, 403, 'a legit no-Origin client must not be rebinding-rejected');
    assert.doesNotMatch(r.body, /host_or_origin_not_allowed/, 'must not carry the rebinding-rejection body');
  } finally {
    await handle.close();
  }
});

test('allows the localhost alias of a 127.0.0.1 bind', async () => {
  const handle = await startHttpTransport({ mcpServer: makeServer(), createServer: makeServer, validateOnStart: false, log: silent, port: 0 });
  try {
    const r = await rawPost(handle.address.port, { Host: `localhost:${handle.address.port}` });
    assert.notEqual(r.status, 403, 'localhost ↔ 127.0.0.1 must both be allowed');
    assert.doesNotMatch(r.body, /host_or_origin_not_allowed/, 'localhost Host must pass the rebinding gate');
  } finally {
    await handle.close();
  }
});

test('honors operator-configured extra allowedHosts + allowedOrigins', async () => {
  const handle = await startHttpTransport({
    mcpServer: makeServer(), createServer: makeServer, validateOnStart: false,
    log: silent,
    port: 0,
    allowedHosts: ['proxy.internal, mcp.example.com'], // comma-split supported
    allowedOrigins: ['https://app.example.com'],
  });
  try {
    const okHost = await rawPost(handle.address.port, { Host: 'mcp.example.com' });
    assert.notEqual(okHost.status, 403, 'configured extra host must be allowed');

    const okOrigin = await rawPost(handle.address.port, {
      Host: `127.0.0.1:${handle.address.port}`,
      Origin: 'https://app.example.com',
    });
    assert.notEqual(okOrigin.status, 403, 'configured extra origin must be allowed');
  } finally {
    await handle.close();
  }
});

test('health check is exempt from the Host check (probe-friendliness)', async () => {
  const handle = await startHttpTransport({ mcpServer: makeServer(), createServer: makeServer, validateOnStart: false, log: silent, port: 0 });
  try {
    // Probe with an arbitrary Host (e.g. an ALB DNS name) still gets 200.
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: handle.address.port,
          path: '/healthz',
          method: 'GET',
          headers: { Host: 'lb.aws.internal' },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 200);
  } finally {
    await handle.close();
  }
});

// ---------------------------------------------------------------------------
// Concurrent requests: each request closes only the servers it built.
// ---------------------------------------------------------------------------

import { createServer as createNodeServer, type Server as NodeServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

async function slowApi(delays: Record<string, number>): Promise<{ url: string; close: () => Promise<void> }> {
  const server: NodeServer = createNodeServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [], nextCursor: null }));
    }, delays[path] ?? 0);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise((r) => server.close(() => r()));
    },
  };
}

test('concurrent /mcp requests: one finishing never closes a server another request is still using', async () => {
  // A (current_identity, fast) starts first; B (list_schemas, slow) starts while A runs and outlives it.
  const api = await slowApi({ '/v1/ping': 150, '/v1/schemas': 500 });
  const built: Array<{ server: VectrosMCPServer; closed: number }> = [];
  const make = () => {
    const server = new VectrosMCPServer(
      { apiKey: 'ssk_test_http_unit', apiBaseUrl: api.url, logger: silent, validateOnStart: false, transport: 'http' },
      { requestScoped: true, allowLoopbackBaseUrl: true },
    );
    const entry = { server, closed: 0 };
    const close = server.close.bind(server);
    server.close = async () => {
      entry.closed += 1;
      await close();
    };
    built.push(entry);
    return server;
  };
  const handle = await startHttpTransport({ mcpServer: makeServer(), createServer: make, validateOnStart: false, log: silent, port: 0 });
  const url = new URL(`http://127.0.0.1:${handle.address.port}/mcp`);
  const call = async (tool: string) => {
    const client = new Client({ name: 'concurrent', version: '0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
    await client.connect(new StreamableHTTPClientTransport(url));
    try {
      return await client.callTool({ name: tool, arguments: {} });
    } finally {
      await client.close();
    }
  };
  try {
    const a = call('current_identity');
    await new Promise((r) => setTimeout(r, 60));
    const b = call('list_schemas');
    const [ra, rb] = await Promise.all([a, b]);
    assert.notEqual(ra.isError, true, JSON.stringify(ra));
    assert.notEqual(rb.isError, true, JSON.stringify(rb));
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(built.length >= 2, 'a server per request');
    for (const e of built) assert.equal(e.closed, 1, 'every request server is closed exactly once, by its own request');
  } finally {
    await handle.close();
    await api.close();
  }
});

function hasIpv6Loopback(): Promise<boolean> {
  return new Promise((done) => {
    const s = createNodeServer();
    s.once('error', () => done(false));
    s.listen(0, '::1', () => s.close(() => done(true)));
  });
}

test('an IPv6 loopback bind (::1) serves /mcp', async (t) => {
  if (!(await hasIpv6Loopback())) {
    t.skip('no IPv6 loopback in this environment');
    return;
  }
  const handle = await startHttpTransport({ mcpServer: makeServer(), createServer: makeServer, validateOnStart: false, log: silent, port: 0, host: '::1' });
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { host: '::1', port: handle.address.port, path: '/mcp', method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Host: `[::1]:${handle.address.port}` } },
        (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } } }));
    });
    assert.equal(status, 200);
  } finally {
    await handle.close();
  }
});

test('a per-request --http server neither re-announces the key nor repeats its setup lines', async () => {
  const lines: Array<{ level: number; msg: string }> = [];
  const capture = pino({ level: 'debug' }, { write: (s: string) => { const o = JSON.parse(s); lines.push({ level: o.level, msg: o.msg }); } });
  const opts = { apiKey: 'sk_test_root_key_for_log_test', apiBaseUrl: 'http://127.0.0.1:1', logger: capture, validateOnStart: false, transport: 'http' as const };

  new VectrosMCPServer(opts);
  const processLines = lines.splice(0).filter((l) => l.level >= 30);
  assert.ok(processLines.some((l) => l.msg === 'authenticated against Vectros'), 'the process server announces the key');
  assert.ok(processLines.some((l) => l.level === 40), 'and warns about a root key');

  createPerRequestServer(opts);
  assert.deepEqual(lines.filter((l) => l.level >= 30), [], 'a per-request server logs nothing at info or above while it is built');
});

/** One raw request to the transport, with a JSON-RPC body when given; the body comes back unparsed. */
function raw(
  port: number,
  method: string,
  body?: unknown,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path: '/mcp', method, headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
      },
    );
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

function rpcResult(text: string): Record<string, unknown> {
  const json = text.startsWith('{') ? text : ((text.match(/^data: (.*)$/m) ?? [])[1] ?? '');
  return (JSON.parse(json) as { result: Record<string, unknown> }).result;
}

test('a 2025-era client on 127.0.0.1: initialize, tools/list and a tool call, each its own request, with no session id', async () => {
  const api = await slowApi({});
  const make = () =>
    new VectrosMCPServer(
      { apiKey: 'ssk_test_http_unit', apiBaseUrl: api.url, logger: silent, validateOnStart: false, transport: 'http' },
      { requestScoped: true, allowLoopbackBaseUrl: true },
    );
  const handle = await startHttpTransport({ mcpServer: makeServer(), createServer: make, validateOnStart: false, log: silent, port: 0 });
  const port = handle.address.port;
  try {
    const init = await raw(port, 'POST', {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'legacy', version: '0' } },
    });
    assert.equal(init.status, 200, init.text);
    assert.equal(rpcResult(init.text).protocolVersion, '2025-11-25');
    assert.equal(init.headers['mcp-session-id'], undefined, 'stateless: no session is issued');

    const listed = await raw(port, 'POST', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(listed.status, 200, listed.text);
    const names = (rpcResult(listed.text).tools as Array<{ name: string }>).map((t) => t.name);
    assert.ok(names.includes('list_schemas'));

    const called = await raw(port, 'POST', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_schemas', arguments: {} } });
    assert.equal(called.status, 200, called.text);
    assert.notEqual(rpcResult(called.text).isError, true, called.text);
  } finally {
    await handle.close();
    await api.close();
  }
});

test('GET and DELETE on /mcp are 405 and open no session: the transport is stateless', async () => {
  const handle = await startHttpTransport({ mcpServer: makeServer(), createServer: makeServer, validateOnStart: false, log: silent, port: 0 });
  try {
    for (const method of ['GET', 'DELETE']) {
      const r = await raw(handle.address.port, method);
      assert.equal(r.status, 405, `${method}: ${r.text}`);
      assert.equal(r.headers['mcp-session-id'], undefined, `${method} opens no session`);
    }
  } finally {
    await handle.close();
  }
});

test('closing the transport closes a request server whose call is still in flight', { timeout: 10_000 }, async () => {
  const api = await slowApi({ '/v1/schemas': 1_500 });
  const built: Array<{ closed: number }> = [];
  const make = () => {
    const server = new VectrosMCPServer(
      { apiKey: 'ssk_test_http_unit', apiBaseUrl: api.url, logger: silent, validateOnStart: false, transport: 'http' },
      { requestScoped: true, allowLoopbackBaseUrl: true },
    );
    const entry = { closed: 0 };
    const close = server.close.bind(server);
    server.close = async () => {
      entry.closed += 1;
      await close();
    };
    built.push(entry);
    return server;
  };
  const handle = await startHttpTransport({ mcpServer: makeServer(), createServer: make, validateOnStart: false, log: silent, port: 0 });
  try {
    const inFlight = raw(handle.address.port, 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_schemas', arguments: {} } }).catch(() => undefined);
    const deadline = Date.now() + 2_000;
    while (built.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.equal(built.length, 1, 'the request built its server');
    const started = Date.now();
    await handle.close();
    assert.ok(Date.now() - started < 1_000, 'close() does not wait for the upstream answer');
    assert.equal(built[0]!.closed, 1, 'the in-flight request server was closed by the transport');
    await inFlight;
  } finally {
    // Let the abandoned upstream call finish before the fake API goes away, so it leaves no retry timer behind.
    await new Promise((r) => setTimeout(r, 1_600));
    await api.close();
  }
});
