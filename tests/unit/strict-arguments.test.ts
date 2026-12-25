/**
 * Two promises about a tool call: an argument the tool does not know is refused wherever it stands, and a create without a
 * key is sent to the API once.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import pino from 'pino';
import { z } from 'zod';
import { VectrosClient } from '@vectros-ai/sdk';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';
import { createRequestServer } from '../../src/hosted.js';
import { ALL_TOOL_FACTORIES } from '../../src/tools/index.js';
import recordCreate from '../../src/tools/record_create.js';
import folderCreate from '../../src/tools/folder_create.js';
import documentIngest from '../../src/tools/document_ingest.js';

const log = pino({ enabled: false });

async function connected() {
  // Nothing here calls the API: every call is refused before it.
  const server = createRequestServer({ credential: 'opaque', apiBaseUrl: 'http://127.0.0.1:9', allowLoopbackBaseUrl: true, logger: log });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'strict-test', version: '0' });
  await client.connect(clientSide);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

test('an unknown nested key is refused by its full name, with the keys valid in that place', async () => {
  const { client, close } = await connected();
  try {
    for (const [name, args, unknown, valid] of [
      ['rag_ask', { query: 'q', search: { typename: 'note' } }, 'search.typename', /Valid arguments for search: mode, .*typeName/],
      ['record_aggregate', { type: 'invoice', metrics: [{ op: 'count' }, { op: 'sum', fields: 'amount' }] }, 'metrics[1].fields', /Valid arguments for metrics\[\]: op, field\./],
      ['record_batch_write', { items: [1, 2].map(() => ({ type: 't', fields: {}, expiresAt: 1 })) }, 'items[0].expiresAt, items[1].expiresAt', /^(?!.*Valid.*Valid).*Valid arguments for items\[\]: type, fields, externalId/s],
      ['record_query', { type: 't', filter: {} }, 'filter', /Valid arguments for record_query: type, /],
    ] as const) {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
      assert.equal(r.isError, true, name);
      assert.ok(r.content[0]!.text.includes(`Unknown argument(s): ${unknown}. `), r.content[0]!.text);
      assert.match(r.content[0]!.text, valid);
    }
  } finally {
    await close();
  }
});

test('every nested object of every tool refuses unknown keys, and its published schema says so', async () => {
  const { client, close } = await connected();
  let nested = 0;
  const walk = (tool: string, path: string, schema: z.ZodTypeAny): void => {
    let s: unknown = schema;
    while (s instanceof z.ZodOptional || s instanceof z.ZodDefault || s instanceof z.ZodNullable) s = s.unwrap();
    if (s instanceof z.ZodArray) walk(tool, `${path}[]`, s.element as z.ZodTypeAny);
    if (s instanceof z.ZodObject) {
      nested += 1;
      const issues = s.safeParse({ notAnArgument: 1 }).error?.issues ?? [];
      assert.ok(issues.some((i) => i.code === 'unrecognized_keys'), `${tool}.${path} drops an unknown key`);
      for (const [k, v] of Object.entries(s.shape)) walk(tool, `${path}.${k}`, v as z.ZodTypeAny);
    }
  };
  try {
    for (const factory of Object.values(ALL_TOOL_FACTORIES)) {
      const tool = factory({ client: {} as never, log });
      for (const [k, v] of Object.entries(tool.inputSchema)) walk(tool.name, k, v as z.ZodTypeAny);
    }
    assert.ok(nested >= 3, String(nested));
    const { tools } = await client.listTools();
    const props = (name: string) => tools.find((t) => t.name === name)!.inputSchema.properties as Record<string, Record<string, unknown>>;
    assert.equal(props('rag_ask').search.additionalProperties, false);
    assert.equal((props('record_aggregate').metrics.items as Record<string, unknown>).additionalProperties, false);
    assert.equal((props('record_batch_write').items.items as Record<string, unknown>).additionalProperties, false);
  } finally {
    await close();
  }
});

test('a create without a key is sent once when the API fails; with a key the SDK may repeat it', async () => {
  let requests = 0;
  const api = createServer((req, res) => {
    req.resume();
    requests += 1;
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end('{"message":"unavailable"}');
  });
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const client = new VectrosClient({ token: 'ssk_test_local', environment: url, maxRetries: 1 });
  const file = { filePath: 'package.json' };
  try {
    for (const [name, factory, args, key] of [
      ['record_create', recordCreate, { type: 't', fields: {} }, { externalId: 'k' }],
      ['folder_create', folderCreate, { name: 'f' }, { slug: 'k' }],
      ['document_ingest (text)', documentIngest, { title: 't', text: 'x' }, { externalId: 'k', schemaId: 's' }],
      ['document_ingest (file)', documentIngest, { title: 't', ...file }, { externalId: 'k', schemaId: 's' }],
    ] as const) {
      const tool = factory({ client, log });
      const blank = Object.fromEntries(Object.keys(key).slice(0, 1).map((k) => [k, ' ']));
      for (const [extra, sent] of [[{}, 1], [blank, 1], [key, 2]] as const) {
        requests = 0;
        const r = await tool.handler({ ...args, ...extra }, {});
        assert.equal(r.isError, true, name);
        assert.equal(requests, sent, `${name} ${JSON.stringify(extra)}`);
      }
    }
  } finally {
    await new Promise<void>((r) => api.close(() => r()));
  }
});
