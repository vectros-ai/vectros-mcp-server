/**
 * The hosted, per-request seam: a host supplies each request's credential, and a fresh server and stateless transport
 * answer it. Exercised over real HTTP against a loopback stand-in for the Vectros API that records the credential each
 * upstream call carried.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pino from 'pino';

import { createRequestServer, handleHostedMcpRequest, handlerErrorLevel, type HandleRequestOptions } from '../../src/hosted.js';
import { contentFreeLogger } from '../../src/log.js';
import { VectrosMCPServer } from '../../src/server.js';
import { Server as ProtocolServer, InMemoryTransport } from '@modelcontextprotocol/server';
import { Writable } from 'node:stream';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const silent = pino({ level: 'silent' });

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A stand-in for the Vectros API: answers every GET with an empty page and records each call's Authorization header. */
async function fakeApi(): Promise<{ url: string; seen: Array<{ path: string; auth: string | undefined }>; close: () => Promise<void> }> {
  const seen: Array<{ path: string; auth: string | undefined }> = [];
  const server = createServer((req, res) => {
    seen.push({ path: req.url ?? '', auth: req.headers.authorization });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [], nextCursor: null }));
  });
  const url = await listen(server);
  return { url, seen, close: () => new Promise((r) => server.close(() => r())) };
}

/** The host: reads the credential from its own header (here `x-upstream`) and hands the request to the seam. */
async function fakeHost(
  apiBaseUrl: string,
  extra: Partial<Pick<HandleRequestOptions, 'identity' | 'tools'>> = {},
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req: IncomingMessage, res) => {
    void handleHostedMcpRequest(req, res, { credential: String(req.headers['x-upstream'] ?? ''), apiBaseUrl, allowLoopbackBaseUrl: true, logger: silent, ...extra }).catch((err) => {
      res.writeHead(500);
      res.end(String(err));
    });
  });
  const url = await listen(server);
  return { url, close: () => new Promise((r) => server.close(() => r())) };
}

async function rpc(url: string, credential: string, body: unknown): Promise<{ status: number; text: string }> {
  const r = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'x-upstream': credential },
    body: JSON.stringify(body),
  });
  return { status: r.status, text: await r.text() };
}

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } };

test('each request is answered by its own server, under the credential the host supplied for it', async () => {
  const api = await fakeApi();
  const host = await fakeHost(api.url);
  try {
    // Stateless: every request stands alone, the initialize included.
    assert.equal((await rpc(host.url, 'opaque-handle-a', INIT)).status, 200);
    const list = await rpc(host.url, 'opaque-handle-a', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(list.status, 200);
    assert.match(list.text, /"name":"list_schemas"/);
    const a = await rpc(host.url, 'opaque-handle-a', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_schemas', arguments: {} } });
    const b = await rpc(host.url, 'st_test_other', { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_schemas', arguments: {} } });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    const auths = api.seen.map((s) => s.auth);
    assert.deepEqual(auths, ['Bearer opaque-handle-a', 'Bearer st_test_other'], 'one upstream call per tool call, each with its own credential; no ping');
  } finally {
    await host.close();
    await api.close();
  }
});

test('every method but POST is 405 with Allow: POST, before any server is built', async () => {
  const api = await fakeApi();
  const host = await fakeHost(api.url);
  try {
    for (const method of ['GET', 'DELETE', 'PUT']) {
      const r = await fetch(`${host.url}/mcp`, { method, headers: { 'x-upstream': 'x' } });
      assert.equal(r.status, 405, method);
      assert.equal(r.headers.get('allow'), 'POST', method);
      assert.match(r.headers.get('content-type') ?? '', /application\/json/, method);
      assert.deepEqual(await r.json(), {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed: this server is stateless and answers POST only.' },
        id: null,
      }, method);
    }
    assert.deepEqual(api.seen, []);
  } finally {
    await host.close();
    await api.close();
  }
});

test('createRequestServer: an opaque credential is accepted, an empty one is refused, and no ping runs on connect', async () => {
  const api = await fakeApi();
  try {
    const server = createRequestServer({ credential: 'not-a-vectros-key-shape', apiBaseUrl: api.url, allowLoopbackBaseUrl: true, logger: silent });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    assert.deepEqual(api.seen, [], 'no credential check on start');
    await server.close();
    void clientSide;
    assert.throws(() => createRequestServer({ credential: '  ', apiBaseUrl: api.url, allowLoopbackBaseUrl: true, logger: silent }), /needs the upstream credential/);
  } finally {
    await api.close();
  }
});

test('document_ingest refuses filePath on a request server, whatever the environment says', async () => {
  const api = await fakeApi();
  const before = process.env.VECTROS_MCP_INGEST_ROOT;
  process.env.VECTROS_MCP_INGEST_ROOT = '/';
  try {
    const server = createRequestServer({ credential: 'h', apiBaseUrl: api.url, allowLoopbackBaseUrl: true, logger: silent, tools: ['document_ingest'] });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 't', version: '0' });
    await client.connect(clientSide);
    const r = (await client.callTool({ name: 'document_ingest', arguments: { title: 't', filePath: 'etc/hostname' } })) as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(r.isError, true);
    assert.match(r.content[0]!.text, /filePath mode is not supported on HTTP transport/);
    assert.deepEqual(api.seen, [], 'nothing was read or uploaded');
    await client.close();
    await server.close();
  } finally {
    if (before === undefined) delete process.env.VECTROS_MCP_INGEST_ROOT;
    else process.env.VECTROS_MCP_INGEST_ROOT = before;
    await api.close();
  }
});

test('a request server ignores the environment\'s insecure-base-URL opt-out, which the ordinary server honours', async () => {
  const { VectrosMCPServer } = await import('../../src/server.js');
  const { INSECURE_BASE_URL_ENV } = await import('../../src/base-url.js');
  const before = process.env[INSECURE_BASE_URL_ENV];
  process.env[INSECURE_BASE_URL_ENV] = '1';
  try {
    assert.doesNotThrow(() => new VectrosMCPServer({ apiKey: 'ssk_test_x', apiBaseUrl: 'http://api.example.com', logger: silent, validateOnStart: false }));
    assert.throws(
      () => createRequestServer({ credential: 'h', apiBaseUrl: 'http://api.example.com', logger: silent }),
      (err: Error) => /Refusing insecure http:\/\/ base URL/.test(err.message) && /to a Vectros API host/.test(err.message) && !err.message.includes(INSECURE_BASE_URL_ENV),
    );
  } finally {
    if (before === undefined) delete process.env[INSECURE_BASE_URL_ENV];
    else process.env[INSECURE_BASE_URL_ENV] = before;
  }
});

test('concurrent requests with different credentials each reach the API under their own', async () => {
  const api = await fakeApi();
  const host = await fakeHost(api.url);
  try {
    const call = (cred: string, id: number) => rpc(host.url, cred, { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'list_schemas', arguments: {} } });
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => call(`cred-${i}`, i)));
    assert.ok(results.every((r) => r.status === 200));
    assert.deepEqual(new Set(api.seen.map((x) => x.auth)), new Set(Array.from({ length: 8 }, (_, i) => `Bearer cred-${i}`)));
    assert.equal(api.seen.length, 8);
  } finally {
    await host.close();
    await api.close();
  }
});

test('options a JavaScript caller adds at runtime cannot turn on file access, a ping, or another credential', async () => {
  const api = await fakeApi();
  try {
    const server = createRequestServer({
      credential: 'the-host-credential', apiBaseUrl: api.url, allowLoopbackBaseUrl: true, logger: silent, tools: ['document_ingest', 'list_schemas'],
      ...({ transport: 'stdio', ingestRoot: '/', validateOnStart: true, apiKey: 'ssk_live_other' } as object),
    } as Parameters<typeof createRequestServer>[0]);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    assert.equal(api.seen.length, 0, 'no ping');
    const client = new Client({ name: 't', version: '0' });
    await client.connect(clientSide);
    const r = (await client.callTool({ name: 'document_ingest', arguments: { title: 't', filePath: 'etc/hostname' } })) as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(r.isError, true);
    await client.callTool({ name: 'list_schemas', arguments: {} });
    assert.deepEqual(api.seen.map((x) => x.auth), ['Bearer the-host-credential']);
    await client.close();
    await server.close();
  } finally {
    await api.close();
  }
});

test('a body the host already parsed is used as given', async () => {
  const api = await fakeApi();
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      void handleHostedMcpRequest(req, res, { credential: 'c', apiBaseUrl: api.url, allowLoopbackBaseUrl: true, logger: silent, parsedBody: JSON.parse(raw) });
    });
  });
  const url = await listen(server);
  try {
    const r = await rpc(url, 'c', { jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} });
    assert.equal(r.status, 200);
    assert.match(r.text, /"name":"list_schemas"/);
  } finally {
    await new Promise((r) => server.close(() => r(undefined)));
    await api.close();
  }
});

test('a body the host already parsed serves both protocol eras: a client pinned to 2026-07-28 and a 2025-era client', async () => {
  const api = await fakeApi();
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      void handleHostedMcpRequest(req, res, {
        credential: String(req.headers['x-upstream'] ?? ''),
        apiBaseUrl: api.url,
        allowLoopbackBaseUrl: true,
        logger: silent,
        parsedBody: raw ? JSON.parse(raw) : undefined,
      });
    });
  });
  const url = await listen(server);
  try {
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { 'x-upstream': 'pre-read' } } });
    const client = new Client({ name: 'pre-read', version: '0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
    await client.connect(transport);
    assert.equal(transport.protocolVersion, '2026-07-28', 'the modern path answered from the parsed body');
    const modern = (await client.listTools()).tools.map((t) => t.name).sort();
    const called = await client.callTool({ name: 'list_schemas', arguments: {} });
    assert.ok(!called.isError, JSON.stringify(called.content));
    await client.close();

    const init = await rpc(url, 'pre-read', { ...INIT, params: { ...INIT.params, protocolVersion: '2025-11-25' } });
    assert.equal(init.status, 200, init.text);
    const listed = await rpc(url, 'pre-read', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(listed.status, 200, listed.text);
    const payload = listed.text.startsWith('{') ? listed.text : ((listed.text.match(/^data: (.*)$/m) ?? [])[1] ?? '');
    const legacy = (JSON.parse(payload) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name).sort();
    assert.ok(modern.length > 0);
    assert.deepEqual(legacy, modern);
    assert.ok(api.seen.some((s) => s.auth === 'Bearer pre-read'), 'the tool call reached the API under the host credential');
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(() => r(undefined)));
    await api.close();
  }
});

test('a server that cannot be built rejects to the host, with nothing written to the response', async () => {
  const api = await fakeApi();
  let caught: unknown;
  let headersSent: boolean | undefined;
  const server = createServer((req, res) => {
    handleHostedMcpRequest(req, res, { credential: '', apiBaseUrl: api.url, allowLoopbackBaseUrl: true, logger: silent }).catch((err) => {
      caught = err;
      headersSent = res.headersSent;
      res.writeHead(500);
      res.end();
    });
  });
  const url = await listen(server);
  try {
    const r = await rpc(url, '', INIT);
    assert.equal(r.status, 500);
    assert.match(String(caught), /needs the upstream credential/);
    assert.equal(headersSent, false);
  } finally {
    await new Promise((r) => server.close(() => r(undefined)));
    await api.close();
  }
});

test('without a logger, request servers share one default logger and ignore VECTROS_MCP_DEBUG', () => {
  const before = process.env.VECTROS_MCP_DEBUG;
  process.env.VECTROS_MCP_DEBUG = '1';
  try {
    const a = createRequestServer({ credential: 'a', apiBaseUrl: 'https://api.vectros.ai' }) as unknown as { log: { level: string } };
    const b = createRequestServer({ credential: 'b', apiBaseUrl: 'https://api.vectros.ai' }) as unknown as { log: { level: string } };
    assert.equal(a.log, b.log, 'one shared logger, not a stream per request');
    assert.equal(a.log.level, 'info');
  } finally {
    if (before === undefined) delete process.env.VECTROS_MCP_DEBUG;
    else process.env.VECTROS_MCP_DEBUG = before;
  }
});

test('a request server\'s base-URL refusal does not offer an environment override it ignores', () => {
  assert.throws(
    () => createRequestServer({ credential: 'h', apiBaseUrl: 'https://api.example.com', logger: silent }),
    (err: Error) => /not an official Vectros host/.test(err.message) && !/VECTROS_ALLOW_INSECURE_BASE_URL/.test(err.message),
  );
});

// ── lifecycle, credential and transport edge cases ──────────────────────────────────────────────────

/** Count closes of every server and its protocol server (SDK v2) until `expected` of each have closed; resolves then. */
function countCloses(expected: number): { done: Promise<void>; counts: { server: number; transport: number }; restore: () => void } {
  const counts = { server: 0, transport: 0 };
  let resolve!: () => void;
  const done = new Promise<void>((r) => (resolve = r));
  const check = () => {
    if (counts.server >= expected && counts.transport >= expected) resolve();
  };
  const realServer = VectrosMCPServer.prototype.close;
  const realTransport = ProtocolServer.prototype.close;
  VectrosMCPServer.prototype.close = async function (this: VectrosMCPServer) {
    counts.server += 1;
    check();
    return realServer.call(this);
  };
  ProtocolServer.prototype.close = async function (this: ProtocolServer) {
    counts.transport += 1;
    check();
    return realTransport.call(this);
  };
  return { done, counts, restore: () => ((VectrosMCPServer.prototype.close = realServer), (ProtocolServer.prototype.close = realTransport)) };
}

/**
 * SDK v2: each request's server is closed exactly once by the host's cleanup, and its protocol server
 * at least once. The v2 handler owns the protocol server's lifecycle too and closes it itself, so the host's
 * `VectrosMCPServer.close()` is a second, idempotent close of the same protocol server: at least once, never left open.
 */
function assertClosed(counts: { server: number; transport: number }, requests: number): void {
  assert.equal(counts.server, requests, 'each request server closed exactly once');
  assert.ok(counts.transport >= requests, `each protocol server closed (${counts.transport} closes for ${requests} requests)`);
}

test('a credential with a newline, a control character or a non-Latin-1 character is refused without naming it', () => {
  for (const bad of ['secret-abc\nx', 'secret-abc\u0007', 'secret-abc\u4e2d', 'two words']) {
    assert.throws(
      () => createRequestServer({ credential: bad, apiBaseUrl: 'https://api.vectros.ai', logger: silent }),
      (err: Error) => /printable ASCII/.test(err.message) && !err.message.includes('secret-abc') && !err.message.includes('two'),
    );
  }
  // Surrounding whitespace is trimmed, not refused.
  assert.doesNotThrow(() => createRequestServer({ credential: '  st_test_ok \n', apiBaseUrl: 'https://api.vectros.ai', logger: silent }));
});

test('a tool error never carries the credential, even when the upstream echoes it', async () => {
  const echo = createServer((req, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: `bad token ${String(req.headers.authorization)}` }));
  });
  const url = await listen(echo);
  try {
    const server = createRequestServer({ credential: 'sekret-cred-123', apiBaseUrl: url, allowLoopbackBaseUrl: true, logger: silent, tools: ['list_schemas'] });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 't', version: '0' });
    await client.connect(clientSide);
    const r = (await client.callTool({ name: 'list_schemas', arguments: {} })) as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(r.isError, true);
    assert.doesNotMatch(JSON.stringify(r), /sekret-cred-123/);
    await client.close();
    await server.close();
  } finally {
    await new Promise((r) => echo.close(() => r(undefined)));
  }
});

test('the credential does not appear in the server\'s own log output, at debug level', async () => {
  const api = await fakeApi();
  const lines: string[] = [];
  const sink = new Writable({ write: (chunk, _e, cb) => (lines.push(String(chunk)), cb()) });
  const logger = pino({ level: 'debug' }, sink);
  const host = createServer((req, res) => {
    void handleHostedMcpRequest(req, res, { credential: 'sekret-log-456', apiBaseUrl: api.url, allowLoopbackBaseUrl: true, logger });
  });
  const url = await listen(host);
  try {
    await rpc(url, 'x', INIT);
    await rpc(url, 'x', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_schemas', arguments: {} } });
    assert.ok(lines.length > 0, 'debug lines were written');
    assert.ok(!lines.join('').includes('sekret-log-456'));
  } finally {
    await new Promise((r) => host.close(() => r(undefined)));
    await api.close();
  }
});

test('a failed tool call is logged with the tool, the status and the error class, and nothing the caller sent', async () => {
  // The stand-in repeats the request in its error, as an API that names the refused value does.
  const echo = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: `refused: ${req.url} ${Buffer.concat(chunks).toString('utf8')}` }));
    });
  });
  const apiUrl = await listen(echo);
  const lines: string[] = [];
  const sink = new Writable({ write: (chunk, _e, cb) => (lines.push(String(chunk)), cb()) });
  const logger = pino({ level: 'debug' }, sink);
  const host = createServer((req, res) => {
    void handleHostedMcpRequest(req, res, { credential: 'c', apiBaseUrl: apiUrl, allowLoopbackBaseUrl: true, logger });
  });
  const url = await listen(host);
  const call = (id: number, name: string, args: object) => rpc(url, 'x', { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  try {
    const answers = [
      await call(2, 'record_get', { id: 'caller-value-1' }),
      await call(3, 'record_query', { type: 'caller-value-2', field: 'mrn', value: 'caller-value-3' }),
      await call(4, 'hybrid_search', { query: 'caller-value-4' }),
    ];
    assert.ok(answers.every((a) => a.text.includes('isError')), 'every call failed');
    assert.doesNotMatch(lines.join(''), /caller-value|refused:/);
    const failed = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.level === 40);
    assert.deepEqual(failed.map((l) => l.tool), ['record_get', 'record_query', 'hybrid_search']);
    for (const l of failed) {
      assert.equal(l.status, 422);
      assert.match(String(l.error), /Error$/);
      assert.deepEqual(Object.keys(l).sort(), ['error', 'hostname', 'level', 'msg', 'pid', 'status', 'time', 'tool']);
    }
  } finally {
    await new Promise((r) => host.close(() => r(undefined)));
    await new Promise((r) => echo.close(() => r(undefined)));
  }
});

test('contentFreeLogger keeps an error class only when the text starts with one', () => {
  const seen: unknown[] = [];
  const sink = new Writable({ write: (chunk, _e, cb) => (seen.push(JSON.parse(String(chunk))), cb()) });
  const log = contentFreeLogger(pino({ base: null, timestamp: false }, sink));
  log.warn({ tool: 't', err: 'a plain text with Status code: 503' }, 'm');
  log.warn({ tool: 't', err: 'TypeError: caller text', id: 'caller-id', status: 'running' }, 'm');
  log.warn({ err: new RangeError('caller text'), status: 500 }, 'm');
  log.info('text');
  assert.deepEqual(seen, [
    { level: 40, tool: 't', error: 'unknown', status: 503, msg: 'm' },
    { level: 40, tool: 't', error: 'TypeError', msg: 'm' },
    { level: 40, error: 'RangeError', status: 500, msg: 'm' },
    { level: 30, msg: 'text' },
  ]);
});

test('each request closes its server and its transport exactly once', async () => {
  const api = await fakeApi();
  const host = await fakeHost(api.url);
  const spy = countCloses(2);
  try {
    await rpc(host.url, 'a', INIT);
    await rpc(host.url, 'b', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    await spy.done;
    await new Promise((r) => setImmediate(r));
    assertClosed(spy.counts, 2);
  } finally {
    spy.restore();
    await host.close();
    await api.close();
  }
});

test('a client that goes away mid-call, and a response the host already ended, still close both', async () => {
  // A slow upstream, so the client can abort while the tool call is in flight.
  const slow = createServer((_req, res) => setTimeout(() => (res.writeHead(200, { 'Content-Type': 'application/json' }), res.end('{"data":[]}')), 300));
  const slowUrl = await listen(slow);
  const host = await fakeHost(slowUrl);
  const spy = countCloses(1);
  try {
    const ac = new AbortController();
    const pending = fetch(`${host.url}/mcp`, {
      method: 'POST', signal: ac.signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'x-upstream': 'c' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_schemas', arguments: {} } }),
    }).catch(() => undefined);
    setTimeout(() => ac.abort(), 50);
    await pending;
    await spy.done;
    assertClosed(spy.counts, 1);
  } finally {
    spy.restore();
    await host.close();
    await new Promise((r) => slow.close(() => r(undefined)));
  }

  // The host ended the response before handing it over: no 'close' will fire after the listener is attached.
  const spy2 = countCloses(1);
  const api = await fakeApi();
  const early = createServer((req, res) => {
    res.end();
    res.on('finish', () => void handleHostedMcpRequest(req, res, { credential: 'c', apiBaseUrl: api.url, allowLoopbackBaseUrl: true, logger: silent, parsedBody: INIT }).catch(() => undefined));
  });
  const earlyUrl = await listen(early);
  try {
    await rpc(earlyUrl, 'c', INIT);
    await spy2.done;
    assertClosed(spy2.counts, 1);
  } finally {
    spy2.restore();
    await new Promise((r) => early.close(() => r(undefined)));
    await api.close();
  }
});

test('concurrent calls under two credentials with a slow upstream each keep their own credential', async () => {
  const seen: string[] = [];
  const slow = createServer((req, res) => {
    const auth = String(req.headers.authorization);
    setTimeout(() => {
      seen.push(auth);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ typeName: auth }], nextCursor: null }));
    }, auth.endsWith('-a') ? 120 : 10);
  });
  const url = await listen(slow);
  const host = await fakeHost(url);
  try {
    const call = (cred: string) => rpc(host.url, cred, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_schemas', arguments: {} } });
    const [a, b] = await Promise.all([call('credential-a'), call('credential-b')]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    // The upstream echoed each request's own credential; each result carries its own, redacted, never the other's.
    assert.match(a.text, /Bearer \[credential\]/);
    assert.doesNotMatch(a.text + b.text, /credential-[ab]/);
    assert.deepEqual(seen, ['Bearer credential-b', 'Bearer credential-a'], 'the slow one finished last, under its own credential');
  } finally {
    await host.close();
    await new Promise((r) => slow.close(() => r(undefined)));
  }
});

test('the transport\'s own answers: malformed JSON 400, a wrong Accept 406, a wrong Content-Type 415, a body over 4 MiB 413', async () => {
  const api = await fakeApi();
  const host = await fakeHost(api.url);
  const post = (headers: Record<string, string>, body: string) =>
    fetch(`${host.url}/mcp`, { method: 'POST', headers: { 'x-upstream': 'c', ...headers }, body }).then((r) => r.status);
  try {
    assert.equal(await post({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, '{not json'), 400);
    assert.equal(await post({ 'Content-Type': 'application/json', Accept: 'text/html' }, JSON.stringify(INIT)), 406);
    assert.equal(await post({ 'Content-Type': 'text/plain', Accept: 'application/json, text/event-stream' }, JSON.stringify(INIT)), 415);
    // The transport's body-size cap (4 MiB in the locked SDK version).
    const big = JSON.stringify({ ...INIT, params: { ...INIT.params, pad: 'x'.repeat(5 * 1024 * 1024) } });
    assert.equal(await post({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, big), 413);
    assert.deepEqual(api.seen, []);
  } finally {
    await host.close();
    await api.close();
  }
});

test('an unknown tool or resource name is refused before any response is written', async () => {
  for (const opts of [{ tools: ['no_such_tool'] }, { resources: ['no_such_resource'] }]) {
    let headersSent: boolean | undefined;
    let caught: unknown;
    const host = createServer((req, res) => {
      handleHostedMcpRequest(req, res, { credential: 'c', apiBaseUrl: 'https://api.vectros.ai', logger: silent, ...(opts as object) }).catch((err) => {
        caught = err;
        headersSent = res.headersSent;
        res.writeHead(500);
        res.end();
      });
    });
    const url = await listen(host);
    try {
      assert.equal((await rpc(url, 'c', INIT)).status, 500);
      assert.match(String(caught), /Unknown (tool|resource) names/);
      assert.equal(headersSent, false);
    } finally {
      await new Promise((r) => host.close(() => r(undefined)));
    }
  }
});

test('extra options passed to handleHostedMcpRequest at runtime cannot turn on file access or swap the credential', async () => {
  const api = await fakeApi();
  const host = createServer((req, res) => {
    void handleHostedMcpRequest(req, res, {
      credential: 'host-cred', apiBaseUrl: api.url, allowLoopbackBaseUrl: true, logger: silent, tools: ['document_ingest', 'list_schemas'],
      ...({ transport: 'stdio', ingestRoot: '/', validateOnStart: true, apiKey: 'ssk_live_other' } as object),
    } as Parameters<typeof handleHostedMcpRequest>[2]);
  });
  const url = await listen(host);
  try {
    const ingest = await rpc(url, 'x', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'document_ingest', arguments: { title: 't', filePath: 'etc/hostname' } } });
    assert.match(ingest.text, /filePath mode is not supported on HTTP transport/);
    await rpc(url, 'x', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_schemas', arguments: {} } });
    assert.deepEqual(api.seen.map((x) => x.auth), ['Bearer host-cred'], 'no ping, and the host credential');
  } finally {
    await new Promise((r) => host.close(() => r(undefined)));
    await api.close();
  }
});

test('a loopback API base URL is refused unless the host opts in', () => {
  for (const base of ['http://127.0.0.1:9', 'https://localhost:9', 'http://[::1]:9']) {
    assert.throws(() => createRequestServer({ credential: 'h', apiBaseUrl: base, logger: silent }), /Refusing loopback base URL/, base);
    assert.doesNotThrow(() => createRequestServer({ credential: 'h', apiBaseUrl: base, logger: silent, allowLoopbackBaseUrl: true }), base);
  }
});

/** A stand-in API that answers every call 400 with the Authorization header it received in the error message. */
async function echoApi(): Promise<{ url: string; close: () => Promise<void> }> {
  const echo = createServer((req, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: `bad token ${String(req.headers.authorization)}` }));
  });
  const url = await listen(echo);
  return { url, close: () => new Promise((r) => echo.close(() => r())) };
}

async function connected(credential: string, apiBaseUrl: string, logger = silent): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createRequestServer({ credential, apiBaseUrl, allowLoopbackBaseUrl: true, logger });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 't', version: '0' });
  await client.connect(clientSide);
  return { client, close: async () => (await client.close(), await server.close()) };
}

test('a failing resource read is logged by its class and rethrown with the credential redacted', async () => {
  const api = await echoApi();
  const lines: string[] = [];
  const logger = pino({ level: 'debug' }, new Writable({ write: (chunk, _e, cb) => (lines.push(String(chunk)), cb()) }));
  let close = async () => {};
  try {
    const c = await connected('sekret-res-7890', api.url, logger);
    close = c.close;
    const client = c.client;
    let caught: unknown;
    await client.readResource({ uri: 'vectros://schemas' }).catch((err: unknown) => (caught = err));
    assert.ok(caught instanceof Error, 'the read fails');
    assert.match(caught.message, /\[credential\]/, 'the upstream text reached the error, redacted');
    assert.ok(!caught.message.includes('sekret-res-7890'));
    const warn = lines.map((l) => JSON.parse(l) as { level: number; msg: string; err?: string; error?: string }).find((l) => l.msg === 'resource read failed');
    assert.ok(warn, 'the failure is logged');
    assert.equal(warn.level, 40, 'at warn');
    assert.match(String(warn.error), /Error$/, 'by its class');
    assert.equal(warn.err, undefined, 'without its text');
    assert.ok(!lines.join('').includes('sekret-res-7890'), 'not in any log line');
  } finally {
    await close();
    await api.close();
  }
});

test('a credential with surrounding whitespace reaches the API trimmed', async () => {
  const api = await fakeApi();
  let close = async () => {};
  try {
    const c = await connected('  st_test_ok \n', api.url);
    close = c.close;
    await c.client.callTool({ name: 'list_schemas', arguments: {} });
    assert.deepEqual(api.seen.map((x) => x.auth), ['Bearer st_test_ok']);
  } finally {
    await close();
    await api.close();
  }
});

test('redaction starts at 8 characters: a 7-character credential is left in the text, an 8-character one is not', async () => {
  const api = await echoApi();
  try {
    for (const [credential, redacted] of [['abcdefg', false], ['abcdefgh', true]] as const) {
      const { client, close } = await connected(credential, api.url);
      const r = (await client.callTool({ name: 'list_schemas', arguments: {} })) as { isError?: boolean; content: Array<{ text: string }> };
      await close();
      assert.equal(r.isError, true, credential);
      const text = r.content.map((c) => c.text).join('');
      assert.equal(text.includes(`Bearer ${credential}`), !redacted, credential);
      assert.equal(text.includes('[credential]'), redacted, credential);
    }
  } finally {
    await api.close();
  }
});

test('a request writes no info-level log line: per-request setup is debug', async () => {
  const api = await fakeApi();
  const lines: string[] = [];
  const logger = pino({ level: 'debug' }, new Writable({ write: (chunk, _e, cb) => (lines.push(String(chunk)), cb()) }));
  const host = createServer((req, res) => {
    void handleHostedMcpRequest(req, res, { credential: 'cred-info-1', apiBaseUrl: api.url, allowLoopbackBaseUrl: true, logger });
  });
  const url = await listen(host);
  try {
    await rpc(url, 'x', INIT);
    await rpc(url, 'x', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_schemas', arguments: {} } });
    const levels = lines.map((l) => (JSON.parse(l) as { level: number }).level);
    assert.ok(levels.includes(20), 'debug lines were written, so the logger was in use');
    assert.deepEqual(levels.filter((l) => l >= 30), [], 'nothing at info or above');
  } finally {
    await new Promise((r) => host.close(() => r(undefined)));
    await api.close();
  }
});

test('the package entry point exports createRequestServer and handleHostedMcpRequest', async () => {
  const index = await import('../../src/index.js');
  assert.equal(index.createRequestServer, createRequestServer);
  assert.equal(index.handleHostedMcpRequest, handleHostedMcpRequest);
});

/** The tools/list and the identity a 2026-07-28 client and a 2025-era client each see on the same URL. */
async function bothEras(url: string): Promise<{
  modern: { title?: string; instructions?: string; tools: Array<{ name: string; description?: string; annotations?: unknown }> };
  legacy: { title?: string; instructions?: string; tools: Array<{ name: string; description?: string; annotations?: unknown }> };
}> {
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { 'x-upstream': 'era-modern' } } });
  const client = new Client({ name: 'era-test', version: '0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  await client.connect(transport);
  assert.equal(transport.protocolVersion, '2026-07-28', 'the modern path answered');
  const modern = { title: client.getServerVersion()?.title, instructions: client.getInstructions(), tools: (await client.listTools()).tools };
  await client.close();

  const sse = (text: string) => JSON.parse(text.startsWith('{') ? text : ((text.match(/^data: (.*)$/m) ?? [])[1] ?? '')) as { result: Record<string, unknown> };
  const init = await rpc(url, 'era-legacy', { ...INIT, params: { ...INIT.params, protocolVersion: '2025-11-25' } });
  assert.equal(init.status, 200, init.text);
  const initResult = sse(init.text).result as { serverInfo: { title?: string }; instructions?: string };
  const listed = await rpc(url, 'era-legacy', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.equal(listed.status, 200, listed.text);
  const legacy = { title: initResult.serverInfo.title, instructions: initResult.instructions, tools: sse(listed.text).result.tools as typeof modern.tools };
  return { modern, legacy };
}

const shapeOf = (tools: Array<{ name: string; description?: string; annotations?: unknown }>) =>
  tools.map((t) => ({ name: t.name, description: t.description, annotations: t.annotations })).sort((a, b) => a.name.localeCompare(b.name));

test('a connector identity and a tool filter reach both protocol eras identically', async () => {
  const api = await fakeApi();
  const host = await fakeHost(api.url, {
    identity: { connectorName: 'Acme "casework"\u202e', contextName: 'Claims\nEU' },
    tools: ['list_schemas', 'record_query'],
  });
  try {
    const { modern, legacy } = await bothEras(host.url);
    const instructions =
      'Vectros connector "Acme \\"casework\\"" for the context "ClaimsEU". Every tool reads data in that context only, as the signed-in user.';
    const suffix = ' (Vectros connector "Acme \\"casework\\"", context "ClaimsEU")';
    for (const [era, seen] of [['modern', modern], ['legacy', legacy]] as const) {
      assert.equal(seen.title, 'Acme "casework"', `${era}: the title is the connector name`);
      assert.equal(seen.instructions, instructions, `${era}: instructions`);
      assert.deepEqual(seen.tools.map((t) => t.name).sort(), ['list_schemas', 'record_query'], `${era}: only the filtered tools`);
      for (const t of seen.tools) assert.ok(t.description?.endsWith(suffix), `${era}: ${t.name} description carries the identity`);
    }
    assert.deepEqual(shapeOf(legacy.tools), shapeOf(modern.tools));
  } finally {
    await host.close();
    await api.close();
  }
});

test('without a connector identity the server has no title or instructions and the descriptions are unchanged', async () => {
  const api = await fakeApi();
  const host = await fakeHost(api.url);
  try {
    const { modern, legacy } = await bothEras(host.url);
    for (const seen of [modern, legacy]) {
      assert.equal(seen.title, undefined);
      assert.equal(seen.instructions, undefined);
      for (const t of seen.tools) assert.ok(!t.description?.includes('Vectros connector'), t.name);
    }
  } finally {
    await host.close();
    await api.close();
  }
});

test('a connector name with no visible characters is refused before anything is written', async () => {
  const api = await fakeApi();
  const host = await fakeHost(api.url, { identity: { connectorName: '\u200b\u200b', contextName: 'Claims' } });
  try {
    const r = await rpc(host.url, 'opaque-handle-a', INIT);
    assert.equal(r.status, 500, 'the host saw the rejection: nothing had been written');
    assert.match(r.text, /connector name with visible characters/);
  } finally {
    await host.close();
    await api.close();
  }
});

test('a client-caused protocol error (answered 4xx) is logged at debug, not dropped and not warn', async () => {
  const lines: Array<{ level: number; msg: string }> = [];
  const capture = pino({ level: 'debug' }, { write: (s: string) => { const o = JSON.parse(s); lines.push({ level: o.level, msg: o.msg }); } });
  const server = createServer((req: IncomingMessage, res) => {
    void handleHostedMcpRequest(req, res, { credential: 'opaque-handle', apiBaseUrl: 'http://127.0.0.1:1', allowLoopbackBaseUrl: true, logger: capture });
  });
  const url = await listen(server);
  try {
    const r = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1 }),
    });
    assert.equal(r.status, 400);
    // The line is written after the response, once the request's server has closed: wait for it, with a deadline.
    const deadline = Date.now() + 2000;
    while (!lines.some((l) => l.msg === 'hosted MCP handler reported an error') && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 10));
    }
    const reported = lines.filter((l) => l.msg === 'hosted MCP handler reported an error');
    assert.equal(reported.length, 1, JSON.stringify(lines));
    assert.equal(reported[0].level, 20, 'debug for a 4xx');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('a handler-reported error is warn when the request was not answered 4xx (a server-side failure)', () => {
  for (const status of [400, 404, 405, 406, 415, 499]) assert.equal(handlerErrorLevel(status), 'debug', String(status));
  for (const status of [500, 502, 503, 200, 0]) assert.equal(handlerErrorLevel(status), 'warn', String(status));
});

test('the instructions say "reads and writes" when any offered tool can write, and "reads" only when none can', async () => {
  const api = await fakeApi();
  const identity = { connectorName: 'Acme', contextName: 'Claims' };
  const READ = 'Vectros connector "Acme" for the context "Claims". Every tool reads data in that context only, as the signed-in user.';
  const WRITE = 'Vectros connector "Acme" for the context "Claims". Every tool reads and writes data in that context only, as the signed-in user.';
  try {
    for (const [label, tools, expected] of [
      ['read-only filter', ['list_schemas', 'record_query', 'current_identity'], READ],
      ['the full set', undefined, WRITE],
      ['a mixed filter', ['list_schemas', 'record_create'], WRITE],
      ['rag_ask alone (readOnlyHint false)', ['rag_ask'], WRITE],
    ] as const) {
      const host = await fakeHost(api.url, { identity, ...(tools ? { tools: [...tools] } : {}) });
      try {
        const { modern, legacy } = await bothEras(host.url);
        assert.equal(modern.instructions, expected, `${label}: modern`);
        assert.equal(legacy.instructions, expected, `${label}: legacy`);
        for (const t of modern.tools) assert.ok(t.description?.endsWith(' (Vectros connector "Acme", context "Claims")'), `${label}: suffix unchanged`);
      } finally {
        await host.close();
      }
    }
  } finally {
    await api.close();
  }
});
