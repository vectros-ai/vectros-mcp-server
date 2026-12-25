/**
 * The tool-name stamp: with `toolNameHeader`, every Vectros API call a tool makes while it runs carries the tool's name,
 * and nothing else does (listing tools, reading a resource, another tool's calls, or an upload to a non-Vectros host).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { VectrosClient } from '@vectros-ai/sdk';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createRequestServer, handleHostedMcpRequest } from '../../src/hosted.js';
import documentIngest from '../../src/tools/document_ingest.js';

const HEADER = 'X-Vectros-Mcp-Tool';
const silent = pino({ enabled: false });

interface Seen {
  method: string;
  path: string;
  tool: string | undefined;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A fake Vectros API: records each request's method, path and stamp, and answers after `delayMs`. */
async function fakeApi(delayMs = 0, body: (req: IncomingMessage) => unknown = () => ({ data: [], nextCursor: null })) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method ?? '', path: (req.url ?? '').split('?')[0], tool: req.headers[HEADER.toLowerCase()] as string | undefined });
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body(req)));
    }, delayMs);
  });
  const url = await listen(server);
  return { url, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function connected(apiUrl: string, toolNameHeader?: string) {
  const server = createRequestServer({ credential: 'opaque-handle', apiBaseUrl: apiUrl, allowLoopbackBaseUrl: true, logger: silent, toolNameHeader });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'stamp-test', version: '0' });
  await client.connect(clientSide);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

test('a tool call stamps its own API calls; listing tools and reading a resource carry no stamp', async () => {
  const api = await fakeApi();
  const { client, close } = await connected(api.url, HEADER);
  try {
    await client.listTools();
    assert.equal(api.seen.length, 0, 'tools/list calls nothing');

    const schemas = await client.callTool({ name: 'list_schemas', arguments: {} });
    assert.notEqual(schemas.isError, true);
    const identity = await client.callTool({ name: 'current_identity', arguments: {} });
    assert.notEqual(identity.isError, true);
    await client.readResource({ uri: 'vectros://identity' });

    const schemaCalls = api.seen.filter((s) => s.path === '/v1/schemas');
    assert.ok(schemaCalls.length >= 1, 'list_schemas reached the API');
    for (const s of schemaCalls) assert.equal(s.tool, 'list_schemas');
    const pings = api.seen.filter((s) => s.path === '/v1/ping');
    assert.deepEqual(pings.map((s) => s.tool), ['current_identity', undefined], 'the tool ping is stamped, the resource ping is not');
  } finally {
    await close();
    await api.close();
  }
});

test('no bleed: concurrent tool calls on one server each stamp only their own API calls', async () => {
  const api = await fakeApi(40);
  const { client, close } = await connected(api.url, HEADER);
  try {
    await Promise.all([
      client.callTool({ name: 'list_schemas', arguments: {} }),
      client.callTool({ name: 'current_identity', arguments: {} }),
      client.readResource({ uri: 'vectros://identity' }),
      client.callTool({ name: 'list_schemas', arguments: {} }),
    ]);
    const byPath = (p: string) => api.seen.filter((s) => s.path === p).map((s) => s.tool);
    assert.deepEqual(byPath('/v1/schemas'), ['list_schemas', 'list_schemas']);
    assert.deepEqual([...byPath('/v1/ping')].sort(), ['current_identity', undefined].sort());
    assert.equal(api.seen.length, 4, 'nothing else was called');
  } finally {
    await close();
    await api.close();
  }
});

test('without the option no call is stamped', async () => {
  const api = await fakeApi();
  const { client, close } = await connected(api.url);
  try {
    await client.callTool({ name: 'list_schemas', arguments: {} });
    await client.callTool({ name: 'current_identity', arguments: {} });
    assert.ok(api.seen.length >= 2);
    for (const s of api.seen) assert.equal(s.tool, undefined, s.path);
  } finally {
    await close();
    await api.close();
  }
});

test('an unknown tool calls nothing and stamps nothing', async () => {
  const api = await fakeApi();
  const { client, close } = await connected(api.url, HEADER);
  try {
    const r = await client.callTool({ name: 'record_delete_everything', arguments: {} });
    assert.equal(r.isError, true);
    assert.deepEqual(api.seen, []);
  } finally {
    await close();
    await api.close();
  }
});

test('a tool filtered out of the server is refused and stamps nothing', async () => {
  const api = await fakeApi();
  const server = createRequestServer({
    credential: 'opaque-handle', apiBaseUrl: api.url, allowLoopbackBaseUrl: true, logger: silent, toolNameHeader: HEADER, tools: ['current_identity'],
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'stamp-test', version: '0' });
  await client.connect(clientSide);
  try {
    const r = await client.callTool({ name: 'list_schemas', arguments: {} });
    assert.equal(r.isError, true);
    assert.deepEqual(api.seen, []);
  } finally {
    await client.close();
    await server.close();
    await api.close();
  }
});

async function stampingHost(apiUrl: string) {
  const host = createServer((req, res) => {
    void handleHostedMcpRequest(req, res, { credential: 'opaque-handle', apiBaseUrl: apiUrl, allowLoopbackBaseUrl: true, logger: silent, toolNameHeader: HEADER });
  });
  return { url: await listen(host), close: () => new Promise<void>((r) => host.close(() => r())) };
}

test('the stamp works through the hosted entry point in the modern protocol era', async () => {
  const api = await fakeApi();
  const { url, close } = await stampingHost(api.url);
  try {
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`));
    const client = new Client({ name: 'stamp-test', version: '0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
    await client.connect(transport);
    await client.callTool({ name: 'list_schemas', arguments: {} });
    await client.close();
    const schemaCalls = api.seen.filter((s) => s.path === '/v1/schemas');
    assert.ok(schemaCalls.length >= 1);
    for (const s of schemaCalls) assert.equal(s.tool, 'list_schemas');
  } finally {
    await close();
    await api.close();
  }
});

test('the stamp works through the hosted entry point in the 2025 era (a stateless tools/call)', async () => {
  const api = await fakeApi();
  const { url, close } = await stampingHost(api.url);
  try {
    const r = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_schemas', arguments: {} } }),
    });
    assert.equal(r.status, 200, await r.clone().text());
    await r.text();
    const schemaCalls = api.seen.filter((s) => s.path === '/v1/schemas');
    assert.ok(schemaCalls.length >= 1, JSON.stringify(api.seen));
    for (const s of schemaCalls) assert.equal(s.tool, 'list_schemas');
  } finally {
    await close();
    await api.close();
  }
});

test('the header name must be an X- header', () => {
  for (const name of ['Authorization', 'Cookie', 'Host', 'X-', 'X-bad name', 'X-a\r\nInjected: 1', `X-${'a'.repeat(64)}`]) {
    assert.throws(
      () => createRequestServer({ credential: 'opaque-handle', apiBaseUrl: 'https://api.vectros.ai', logger: silent, toolNameHeader: name }),
      /toolNameHeader must be an X- header name/,
      name,
    );
  }
  for (const ok of [HEADER, 'x-vectros-mcp-tool', `X-${'a'.repeat(62)}`]) {
    assert.doesNotThrow(() => createRequestServer({ credential: 'opaque-handle', apiBaseUrl: 'https://api.vectros.ai', logger: silent, toolNameHeader: ok }), ok);
  }
  assert.throws(
    () => createRequestServer({ credential: 'opaque-handle', apiBaseUrl: 'https://api.vectros.ai', logger: silent, toolNameHeader: `X-${'a'.repeat(63)}` }),
    /at most 64 characters/,
    '65 characters',
  );
});

test('the presigned upload never carries the stamp, even when the API call before it does', async () => {
  const s3 = await fakeApi();
  const api = await fakeApi(0, (req) =>
    (req.url ?? '').startsWith('/v1/documents/upload') ? { id: 'doc_1', uploadUrl: `${s3.url}/bucket/object?sig=1`, indexStatus: 'PENDING' } : {},
  );
  const root = mkdtempSync(join(tmpdir(), 'stamp-ingest-'));
  writeFileSync(join(root, 'note.txt'), 'hello');
  // The stamp is set by hand here, on the SDK client and on the tool's own fetches, to show the upload to the storage
  // host never carries it whichever way the stamp arrives. (The server's own wiring is tested above.)
  const client = new VectrosClient({ token: 'opaque-handle', environment: api.url, headers: { [HEADER]: 'document_ingest' } });
  const tool = documentIngest({ client, log: silent, transport: 'stdio', ingestRoot: root, apiHeaders: () => ({ [HEADER]: 'document_ingest' }) });
  try {
    const r = await tool.handler({ title: 'note', filePath: 'note.txt' }, { signal: new AbortController().signal } as never);
    assert.notEqual(r.isError, true, JSON.stringify(r));
    assert.deepEqual(api.seen.map((s) => [s.method, s.path, s.tool]), [['POST', '/v1/documents/upload', 'document_ingest']]);
    assert.deepEqual(s3.seen.map((s) => [s.method, s.path, s.tool]), [['PUT', '/bucket/object', undefined]], 'the upload host never sees the stamp');
  } finally {
    await api.close();
    await s3.close();
  }
});

test('no bleed across awaits: a tool whose second API call starts after another tool began still stamps its own name', async () => {
  // record_get by externalId makes two calls (a lookup, then a get); list_schemas starts between them.
  const api = await fakeApi(40, () => ({ data: [{ id: 'rec_1' }], id: 'rec_1', type: 'case', payload: {} }));
  const { client, close } = await connected(api.url, HEADER);
  try {
    const first = client.callTool({ name: 'record_get', arguments: { externalId: 'ext-1', type: 'case' } });
    await new Promise((r) => setTimeout(r, 15));
    const second = client.callTool({ name: 'list_schemas', arguments: {} });
    await Promise.all([first, second]);
    const recordCalls = api.seen.filter((s) => s.path.startsWith('/v1/records'));
    assert.equal(recordCalls.length, 2, `the lookup and the get: ${JSON.stringify(api.seen)}`);
    for (const s of recordCalls) assert.equal(s.tool, 'record_get', s.path);
    for (const s of api.seen.filter((x) => x.path === '/v1/schemas')) assert.equal(s.tool, 'list_schemas');
  } finally {
    await close();
    await api.close();
  }
});

test('an SDK-client call made outside any tool (the schemas resource) carries no stamp, even right after a tool call', async () => {
  const api = await fakeApi();
  const { client, close } = await connected(api.url, HEADER);
  try {
    await client.callTool({ name: 'list_schemas', arguments: {} });
    const afterTool = api.seen.length;
    await client.readResource({ uri: 'vectros://schemas' });
    const resourceCalls = api.seen.slice(afterTool);
    assert.ok(resourceCalls.length >= 1 && resourceCalls.every((s) => s.path === '/v1/schemas'), JSON.stringify(resourceCalls));
    for (const s of resourceCalls) assert.equal(s.tool, undefined, 'the resource read goes through the same SDK client, unstamped');
    for (const s of api.seen.slice(0, afterTool)) assert.equal(s.tool, 'list_schemas');
  } finally {
    await close();
    await api.close();
  }
});

test('many request servers each running a tool do not slow the process (one shared async store, not one per server)', async () => {
  // On Node versions before 24 an AsyncLocalStorage that has been entered stays registered for good and taxes every
  // later async operation; a store per server would make this loop slow down in proportion to the servers built.
  const bench = async () => {
    const t = performance.now();
    for (let i = 0; i < 20000; i++) await Promise.resolve();
    return performance.now() - t;
  };
  const api = await fakeApi();
  try {
    const before = await bench();
    for (let i = 0; i < 400; i++) {
      const { client, close } = await connected(api.url, HEADER);
      await client.callTool({ name: 'list_schemas', arguments: {} });
      await close();
    }
    const after = await bench();
    assert.ok(after < before * 5 + 50, `20k awaits took ${before.toFixed(0)} ms before and ${after.toFixed(0)} ms after 400 request servers`);
  } finally {
    await api.close();
  }
});
