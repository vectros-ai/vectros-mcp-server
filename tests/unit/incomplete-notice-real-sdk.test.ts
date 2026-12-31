/**
 * The list tools, the version history, the batch read, the search and the RAG question through the REAL bundled SDK client: what an answer says about being incomplete reaches
 * the agent, also when the SDK's types do not name the fields yet, and a complete answer carries nothing extra.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pino from 'pino';
import { VectrosClient } from '@vectros-ai/sdk';

import agentList from '../../src/tools/agent_list.js';
import documentGet from '../../src/tools/document_get.js';
import documentQuery from '../../src/tools/document_query.js';
import documentUpdate from '../../src/tools/document_update.js';
import hybridSearch from '../../src/tools/hybrid_search.js';
import folderQuery from '../../src/tools/folder_query.js';
import listSchemas from '../../src/tools/list_schemas.js';
import schemasResource from '../../src/resources/schemas.js';
import lookupPrincipal from '../../src/tools/lookup_principal.js';
import ragAsk from '../../src/tools/rag_ask.js';
import recordBatchGet from '../../src/tools/record_batch_get.js';
import recordGet from '../../src/tools/record_get.js';
import recordQuery from '../../src/tools/record_query.js';
import recordUpdate from '../../src/tools/record_update.js';
import versionHistory from '../../src/tools/version_history.js';
import type { ToolFactory } from '../../src/tools/types.js';

const log = pino({ level: 'silent' });
const NOTICE = { incompleteResults: true, incompleteReasons: ['memberships_limited'] };
let server: Server;
let baseUrl = '';
let limited = false;
/** What each page of the schema list says about being incomplete; there are as many pages as entries. */
let schemaPages: Array<Record<string, unknown>> = [{}];

before(async () => {
  server = createServer((req, res) => {
    if (req.url === '/v1/rag') {
      const results = { event: 'search_results', results: [], totalResults: 0, degraded: false, degradedLegs: [], hasMore: false, ...(limited ? NOTICE : {}) };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`event: search_results\ndata: ${JSON.stringify(results)}\n\nevent: done\ndata: {"event":"done","inputTokens":1,"outputTokens":1}\n\n`);
      return;
    }
    const url = new URL(req.url ?? '/', 'http://local');
    if (url.pathname === '/v1/schemas') {
      const page = Number(url.searchParams.get('startFrom') ?? 0);
      const nextCursor = page + 1 < schemaPages.length ? String(page + 1) : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: `s${page}` }], nextCursor, ...schemaPages[page] }));
      return;
    }
    if (req.url === '/v1/search') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [], totalResults: 0, searchTimeMs: 1, degraded: false, degradedLegs: [], hasMore: false, ...(limited ? NOTICE : {}) }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [], nextCursor: null, ...(limited ? NOTICE : {}) }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const calls: Array<[string, ToolFactory, Record<string, unknown>]> = [
  ['agent_list', agentList, {}],
  ['document_query', documentQuery, { type: 'invoice' }],
  ['folder_query', folderQuery, {}],
  ['lookup_principal', lookupPrincipal, { kind: 'user', externalId: 'e1' }],
  ['record_batch_get', recordBatchGet, { ids: ['r1'] }],
  ['record_query', recordQuery, { type: 'note' }],
  ['version_history', versionHistory, { resourceType: 'record', id: 'r1' }],
];

for (const [name, factory, args] of calls) {
  test(`real SDK: ${name} passes on that the answer may be incomplete`, async () => {
    const client = new VectrosClient({ token: 'ssk_test_local', environment: baseUrl, maxRetries: 0 });
    for (const says of [false, true]) {
      limited = says;
      const r = await factory({ client, log }).handler(args, {});
      assert.notEqual(r.isError, true, r.content[0]!.text);
      const answer = JSON.parse(r.content[0]!.text) as Record<string, unknown>;
      assert.deepEqual(answer.incompleteResults, says ? true : undefined);
      assert.deepEqual(answer.incompleteReasons, says ? NOTICE.incompleteReasons : undefined);
    }
  });
}

test('real SDK: hybrid_search and rag_ask pass on that results may be missing', async () => {
  const client = new VectrosClient({ token: 'ssk_test_local', environment: baseUrl, maxRetries: 0 });
  for (const says of [false, true]) {
    limited = says;
    const found = await hybridSearch({ client, log }).handler({ query: 'q' }, {});
    assert.notEqual(found.isError, true, found.content[0]!.text);
    const asked = await ragAsk({ client, log }).handler({ query: 'q' }, {});
    assert.notEqual(asked.isError, true, asked.content[0]!.text);
    const search = JSON.parse(found.content[0]!.text) as Record<string, unknown>;
    const rag = (JSON.parse(asked.content[0]!.text) as { searchResults: Record<string, unknown> }).searchResults;
    for (const answer of [search, rag]) {
      assert.deepEqual(answer.incompleteResults, says ? true : undefined);
      assert.deepEqual(answer.incompleteReasons, says ? NOTICE.incompleteReasons : undefined);
    }
  }
});

test('hybrid_search and rag_ask say when requireComplete is refused', () => {
  const rule = 'It is a 400 when you have more memberships than one request reads. ' +
    'Any other answer that would carry `incompleteResults: true` is refused with a `503`.';
  const described = (field: unknown) => (field as { description?: string }).description ?? '';
  const search = hybridSearch({ client: {} as never, log }).inputSchema.requireComplete;
  const rag = ragAsk({ client: {} as never, log }).inputSchema.search as unknown as { unwrap(): { shape: Record<string, unknown> } };
  for (const field of [search, rag.unwrap().shape.requireComplete]) assert.ok(described(field).endsWith(rule), described(field));
});

const lookups: Array<[string, ToolFactory, string, Record<string, unknown>]> = [
  ['record_get', recordGet, 'record', {}],
  ['record_update', recordUpdate, 'record', { payload: { a: 1 } }],
  ['document_get', documentGet, 'document', {}],
  ['document_update', documentUpdate, 'document', { title: 't' }],
];

for (const [name, factory, entity, args] of lookups) {
  test(`real SDK: ${name} by externalId says that the ${entity} may exist when the answer may be incomplete`, async () => {
    const client = new VectrosClient({ token: 'ssk_test_local', environment: baseUrl, maxRetries: 0 });
    for (const says of [false, true]) {
      limited = says;
      const r = await factory({ client, log }).handler({ externalId: 'e1', type: 'note', ...args }, {});
      assert.equal(r.isError, true);
      const text = r.content[0]!.text;
      const may = ` The answer may be incomplete (memberships_limited), so the ${entity} may exist.`;
      assert.ok(text.includes(`No ${entity} of type 'note' with externalId 'e1'.${says ? may : ''}`), text);
      assert.equal(text.includes('may exist'), says);
    }
  });
}

const schemaReaders: Array<[string, (client: VectrosClient) => Promise<string>]> = [
  ['the list_schemas tool', async (client) => {
    const r = await listSchemas({ client, log }).handler({}, {});
    assert.notEqual(r.isError, true, r.content[0]!.text);
    return r.content[0]!.text;
  }],
  ['the schemas resource', (client) => schemasResource({ client, log }).read()],
];

for (const [name, read] of schemaReaders) {
  test(`real SDK: ${name} says when the catalog may be incomplete, and answers a plain array when it is complete`, async () => {
    const client = new VectrosClient({ token: 'ssk_test_local', environment: baseUrl, maxRetries: 0 });
    const [first, second] = ['s0', 's1'].map((id) => ({ id, fields: {}, lookupFields: [] }));
    const both = [first, second];
    const cases: Array<[string, Array<Record<string, unknown>>, unknown]> = [
      ['one limited page', [NOTICE], { data: [first], ...NOTICE }],
      ['the notice on the first of two pages only', [NOTICE, {}], { data: both, ...NOTICE }],
      ['the notice on the last of two pages only', [{}, NOTICE], { data: both, ...NOTICE }],
      ['the same reason on both pages', [NOTICE, NOTICE], { data: both, ...NOTICE }],
      ['two complete pages', [{}, {}], both],
    ];
    for (const [what, pages, expected] of cases) {
      schemaPages = pages;
      assert.equal(await read(client), JSON.stringify(expected), what);
    }
  });
}
