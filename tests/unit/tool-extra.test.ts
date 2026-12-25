/**
 * A tool's request context, end to end: a real MCP client's progress token, progress notifications and cancellation reach
 * the tool through the server's context mapping, and the mapping itself carries the signal, `_meta` and notify.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pino from 'pino';
import { InMemoryTransport, type ServerContext } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';
import { createRequestServer } from '../../src/hosted.js';
import { toToolExtra } from '../../src/server.js';

const silent = pino({ enabled: false });
const RUN_ID = 'abcdefabcdefabcdefabcdefabcdef01';

function sse(type: string, payload: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, event: type, ...payload })}\n\n`;
}

function runFrame(ev: Record<string, unknown>): string {
  return `event: run.event\ndata: ${JSON.stringify(ev)}\n\n`;
}

interface Seen {
  method: string;
  path: string;
}

/** A fake API: POST /v1/rag streams two deltas; POST /v1/runs starts a run and holds its stream open. */
async function fakeApi() {
  const seen: Seen[] = [];
  const server: Server = createServer((req: IncomingMessage, res) => {
    req.resume();
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0];
      seen.push({ method: req.method ?? '', path });
      if (req.method === 'POST' && path === '/v1/rag') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(sse('search_results', { results: [], totalResults: 0, searchTimeMs: 1 }));
        res.write(sse('content_delta', { delta: 'Hello, ' }));
        res.write(sse('content_delta', { delta: 'world' }));
        res.end(sse('done', { inputTokens: 1, outputTokens: 1, model: 'm', platformCreditsCharged: 0, inferenceBalanceCentsChargedMilli: 0 }));
        return;
      }
      if (req.method === 'POST' && path === '/v1/runs') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Vectros-Run-Id': RUN_ID });
        res.write(runFrame({ type: 'run.started', runId: RUN_ID, seq: 0, terminal: false, agentId: 'agt_1', agentVersion: 1 }));
        return; // the run keeps working: the stream stays open until the caller goes away
      }
      if (req.method === 'POST' && path === `/v1/runs/${RUN_ID}/cancel`) {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: RUN_ID, status: 'RUNNING', terminal: false }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'not found' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    seen,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function connected(apiUrl: string) {
  const server = createRequestServer({ credential: 'opaque-handle', apiBaseUrl: apiUrl, allowLoopbackBaseUrl: true, logger: silent });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'extra-test', version: '0' });
  await client.connect(clientSide);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('toToolExtra maps the request signal, _meta and notify onto the tool context', async () => {
  const abort = new AbortController();
  const sent: unknown[] = [];
  const ctx = {
    mcpReq: {
      signal: abort.signal,
      _meta: { progressToken: 'tok' },
      notify: async (n: unknown) => {
        sent.push(n);
      },
    },
  } as unknown as ServerContext;
  const extra = toToolExtra(ctx);
  assert.equal(extra.signal, abort.signal);
  assert.equal(extra._meta?.progressToken, 'tok');
  const n = { method: 'notifications/progress' as const, params: { progressToken: 'tok', progress: 1 } };
  await extra.sendNotification!(n);
  assert.deepEqual(sent, [n]);
});

test('a client progress token reaches the tool, and each streamed delta arrives as a progress notification', async () => {
  const api = await fakeApi();
  const { client, close } = await connected(api.url);
  try {
    const progress: Array<{ progress: number; message?: string }> = [];
    const r = await client.callTool({ name: 'rag_ask', arguments: { query: 'q' } }, { onprogress: (p) => progress.push(p) });
    assert.ok(!r.isError, JSON.stringify(r.content));
    assert.deepEqual(
      progress.map((p) => p.message),
      ['Hello, ', 'world'],
    );
    assert.deepEqual(
      progress.map((p) => p.progress),
      [7, 12],
    );
  } finally {
    await close();
    await api.close();
  }
});

test('without a progress token the same call sends no progress notifications', async () => {
  const api = await fakeApi();
  const { client, close } = await connected(api.url);
  try {
    const seen: string[] = [];
    client.setNotificationHandler('notifications/progress', (n) => {
      seen.push(String(n.params.message));
    });
    const r = await client.callTool({ name: 'rag_ask', arguments: { query: 'q' } });
    assert.ok(!r.isError);
    assert.deepEqual(seen, []);
  } finally {
    await close();
    await api.close();
  }
});

test('a client cancelling the call aborts the tool, which cancels the run it started', async () => {
  const api = await fakeApi();
  const { client, close } = await connected(api.url);
  try {
    const abort = new AbortController();
    const call = client.callTool({ name: 'agent_run', arguments: { agentId: 'agt_1', input: 'x' } }, { signal: abort.signal });
    await until(() => api.seen.some((s) => s.method === 'POST' && s.path === '/v1/runs'));
    // Let the tool read the response headers (the run id) before the cancel lands.
    await new Promise((r) => setTimeout(r, 50));
    abort.abort();
    await assert.rejects(call);
    await until(() => api.seen.some((s) => s.method === 'POST' && s.path === `/v1/runs/${RUN_ID}/cancel`));
  } finally {
    await close();
    await api.close();
  }
});
