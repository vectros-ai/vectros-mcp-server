/**
 * record_aggregate through the REAL bundled SDK client, against a local HTTP server that answers like the API.
 *
 * The other record_aggregate tests mock the client, so they cannot see how the SDK sends the request. Here it must be
 * POST /v1/records/aggregate with the exact body, and an incomplete answer must reach the agent with its cursor.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pino from 'pino';
import { VectrosClient } from '@vectros-ai/sdk';

import recordAggregate from '../../src/tools/record_aggregate.js';

const log = pino({ level: 'silent' });

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

const seen: Seen[] = [];
let server: Server;
let baseUrl = '';

const ANSWER = {
  count: 2,
  complete: false,
  stoppedBy: 'rows',
  metrics: { amount: { sum: '12.5', valueCount: 2, missing: 0 } },
  nextCursor: 'a1.0123456789abcdef.v1.opaque',
};

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      if (req.method === 'POST' && new URL(req.url ?? '/', 'http://localhost').pathname === '/v1/records/aggregate') {
        const owner = (JSON.parse(body) as { owner?: Record<string, string> }).owner ?? {};
        const blank = Object.keys(owner).find((k) => owner[k]!.trim() === '');
        if (blank !== undefined) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: `'owner.${blank}' must not be blank. Leave it out to apply no such filter.` }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(ANSWER));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'not found' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function client(): VectrosClient {
  return new VectrosClient({ token: 'ssk_test_local', environment: baseUrl, maxRetries: 0 });
}

test('record_aggregate through the real SDK: the exact request, and an incomplete answer with its cursor', async () => {
  seen.length = 0;
  const c = client();
  const r = await recordAggregate({ client: c, log }).handler(
    { type: 'invoice', field: 'status', value: 'open', metrics: [{ op: 'sum', field: 'amount' }], maxExamined: 2 },
    {},
  );
  const text = (r.content[0] as { text: string }).text;

  assert.notEqual(r.isError, true, text);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.method, 'POST');
  assert.equal(new URL(seen[0]!.url, 'http://localhost').pathname, '/v1/records/aggregate');
  assert.deepEqual(JSON.parse(seen[0]!.body), {
    type: 'invoice',
    match: { field: 'status', value: 'open' },
    metrics: [{ op: 'sum', field: 'amount' }],
    maxExamined: 2,
  });
  const decoded = JSON.parse(text) as typeof ANSWER;
  assert.equal(decoded.complete, false);
  assert.equal(decoded.stoppedBy, 'rows');
  assert.equal(decoded.nextCursor, ANSWER.nextCursor);
  assert.equal(decoded.metrics.amount.sum, '12.5');
});

test("record_aggregate sends a blank owner filter as it is, and the API's refusal reaches the agent", async () => {
  for (const [args, owner, name] of [
    [{ userId: '' }, { userId: '' }, 'userId'],
    [{ scope: '  ' }, { scope: '  ' }, 'scope'],
    [{ userId: 'u-1', scope: '' }, { userId: 'u-1', scope: '' }, 'scope'],
  ] as const) {
    seen.length = 0;
    const r = await recordAggregate({ client: client(), log }).handler({ type: 'invoice', ...args }, {});
    const text = (r.content[0] as { text: string }).text;
    assert.deepEqual(JSON.parse(seen[0]!.body), { type: 'invoice', owner });
    assert.equal(r.isError, true, text);
    assert.match(text, /HTTP 400/);
    assert.ok(text.includes(`'owner.${name}' must not be blank. Leave it out to apply no such filter.`), text);
  }
});
