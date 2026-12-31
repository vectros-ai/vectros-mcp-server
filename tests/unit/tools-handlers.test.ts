/**
 * Tool-handler behavior tests with a mocked Vectros SDK client.
 *
 * What this catches that tools-schemas.test.ts doesn't:
 *   - SDK method names typos (`client.search.contentt`)
 *   - Wrong arg-field names passed to the SDK
 *   - Response packaging (content[0].text shape, JSON.stringify pass)
 *   - Error-path: SDK throws → handler returns isError:true, doesn't rethrow
 *   - record_query mode auto-selection (list vs lookup)
 *   - hybrid_search default limit + mode + folderId passthrough
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { z } from 'zod';

import hybridSearch, { searchArgumentRefusal } from '../../src/tools/hybrid_search.js';
import recordQuery from '../../src/tools/record_query.js';
import documentQuery from '../../src/tools/document_query.js';
import documentUpdate from '../../src/tools/document_update.js';
import documentDelete from '../../src/tools/document_delete.js';
import folderQuery from '../../src/tools/folder_query.js';
import folderCreate from '../../src/tools/folder_create.js';
import folderUpdate from '../../src/tools/folder_update.js';
import folderDelete from '../../src/tools/folder_delete.js';
import ragAsk from '../../src/tools/rag_ask.js';
import documentAsk from '../../src/tools/document_ask.js';
import listSchemas from '../../src/tools/list_schemas.js';
import documentGet from '../../src/tools/document_get.js';
import currentIdentity from '../../src/tools/current_identity.js';
import documentIngest, { inferMimeType, presignedUploadHeaders, presignedPutHeaders } from '../../src/tools/document_ingest.js';
import recordCreate from '../../src/tools/record_create.js';
import lookupPrincipal from '../../src/tools/lookup_principal.js';
import versionHistory from '../../src/tools/version_history.js';
import { writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';

const log = pino({ level: 'silent' });

/** Spy that records every method call for later assertions. */
function spy() {
  const calls: Array<{ method: string; args: unknown }> = [];
  return { calls, record: (method: string, args: unknown) => calls.push({ method, args }) };
}

function parsedText(result: { content: Array<{ type: string; text: string }> }): unknown {
  assert.equal(result.content[0]?.type, 'text');
  return JSON.parse(result.content[0]!.text);
}

// ============================================================================
// hybrid_search
// ============================================================================

test('hybrid_search calls client.search.content with right args + defaults', async () => {
  const s = spy();
  const client = {
    search: {
      content: async (args: unknown) => {
        s.record('search.content', args);
        return { results: [{ documentId: 'd1' }], searchTimeMs: 5, totalResults: 1 };
      },
    },
  } as never;
  const tool = hybridSearch({ client, log });

  // Minimal args — exercise the MCP defaults.
  const r1 = await tool.handler({ query: 'anxiety' }, {});
  assert.ok(!r1.isError);
  assert.equal(s.calls.length, 1);
  const a1 = s.calls[0].args as Record<string, unknown>;
  assert.equal(a1.query, 'anxiety');
  assert.equal(a1.mode, 'HYBRID', 'default mode is HYBRID');
  assert.equal(a1.limit, 3, 'MCP-specific default limit is 3 (not API 10)');
  assert.equal(a1.offset, undefined);
  assert.equal(a1.folderId, undefined);
  // Response payload reaches the caller.
  const body = parsedText(r1) as { results: unknown[] };
  assert.equal(body.results.length, 1);
});

test('hybrid_search passes through mode + limit + offset + folderId', async () => {
  const s = spy();
  const client = {
    search: {
      content: async (args: unknown) => {
        s.record('search.content', args);
        return { results: [], searchTimeMs: 0, totalResults: 0 };
      },
    },
  } as never;
  const tool = hybridSearch({ client, log });
  await tool.handler(
    { query: 'q', mode: 'SEMANTIC', limit: 7, offset: 10, folderId: 'fld_x' },
    {},
  );
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.mode, 'SEMANTIC');
  assert.equal(a.limit, 7);
  assert.equal(a.offset, 10);
  assert.equal(a.folderId, 'fld_x');
});

test('hybrid_search passes through the full launch enrichment surface', async () => {
  const s = spy();
  const client = {
    search: {
      content: async (args: unknown) => {
        s.record('search.content', args);
        return { results: [], searchTimeMs: 0, totalResults: 0 };
      },
    },
  } as never;
  const tool = hybridSearch({ client, log });
  await tool.handler(
    {
      query: 'q',
      rootFolderId: 'fld_root',
      contentTypes: ['records'],
      typeName: 'patient',
      filters: { status: 'open', price: { $gte: 100 } },
      userId: 'u1',
      scope: 'org:o1',
      createdAfter: '2026-01-01T00:00:00Z',
      createdBefore: '2026-12-31T00:00:00Z',
      minSimilarity: 0.42,
      uniqueDocuments: true,
    },
    {},
  );
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.rootFolderId, 'fld_root');
  assert.deepEqual(a.contentTypes, ['records']);
  assert.equal(a.typeName, 'patient');
  assert.deepEqual(a.filters, { status: 'open', price: { $gte: 100 } });
  assert.equal(a.userId, 'u1');
  assert.equal(a.scope, 'org:o1');
  assert.equal(a.createdAfter, '2026-01-01T00:00:00Z');
  assert.equal(a.createdBefore, '2026-12-31T00:00:00Z');
  assert.equal(a.minSimilarity, 0.42);
  assert.equal(a.uniqueDocuments, true);
});

test('hybrid_search returns isError when SDK throws', async () => {
  const client = {
    search: {
      content: async () => {
        throw new Error('upstream 503');
      },
    },
  } as never;
  const tool = hybridSearch({ client, log });
  const r = await tool.handler({ query: 'q' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /upstream 503/);
});

test('hybrid_search: a $near refused because geo is off for the tenant reaches the agent as a clear tool error', async () => {
  // The API answers 400 with this wording; the SDK raises it with the parsed body, which toolError reports. This proves
  // pass-through only: whatever the platform says reaches the agent unchanged. The message here is a stand-in written for the test;
  // the platform owns the refusal's wording, and this test does not check it.
  const message = 'The $near filter is off for this tenant. An owner of the account can turn it on by signing the Geocoding waiver in the developer portal, under Geo & geocoding.';
  let sent: Record<string, unknown> | undefined;
  const client = {
    search: {
      content: async (req: Record<string, unknown>) => {
        sent = req;
        throw Object.assign(new Error('BadRequestError'), { statusCode: 400, body: { message, requestId: 'req_1' } });
      },
    },
  } as never;
  const tool = hybridSearch({ client, log });
  const filters = { location: { $near: { lat: 47.6, lon: -122.3, radiusMeters: 5000 } } };
  const r = await tool.handler({ filters }, {});
  assert.deepEqual(sent?.filters, filters, 'the $near is forwarded unchanged');
  assert.equal(r.isError, true);
  assert.ok(r.content[0].text.includes(message), r.content[0].text);
  assert.match(r.content[0].text, /400/);
});

// --- response ergonomics ---

/** A hybrid_search client whose search.content returns a fixed result. */
function searchClientReturning(result: unknown) {
  return { search: { content: async () => result } } as never;
}

test('hybrid_search trims internal metadata, drops contextText by default, derives snippet', async () => {
  const client = searchClientReturning({
    results: [
      {
        documentId: 'd1',
        score: 0.9,
        textScore: 0.5,
        semanticScore: 0.8,
        chunkText: 'the matched chunk',
        contextText: 'a much broader passage containing the matched chunk and then more',
        snippet: null,
        metadata: {
          title: 'Doc',
          category: 'legal',
          tenantId: 't1',
          owner_id: 'u1',
          model_type: 'Document',
          rootFolderId: 'r1',
          folderId: 'f1',
        },
      },
    ],
    totalResults: 1,
    searchTimeMs: 5,
  });
  const tool = hybridSearch({ client, log });
  const body = parsedText(await tool.handler({ query: 'q' }, {})) as {
    results: Array<Record<string, unknown>>;
  };
  const hit = body.results[0];
  assert.deepEqual(hit.metadata, { title: 'Doc', category: 'legal' }, 'internal keys stripped, caller keys kept');
  assert.equal(hit.contextText, undefined, 'contextText omitted by default');
  assert.equal(hit.chunkText, 'the matched chunk', 'matched chunk kept');
  assert.equal(hit.snippet, 'the matched chunk', 'snippet derived from the chunk when server left it null');
});

test('hybrid_search includeContext:true keeps contextText and dedupes the contained chunkText', async () => {
  const client = searchClientReturning({
    results: [
      {
        documentId: 'd1',
        chunkText: 'inner chunk',
        contextText: 'outer passage with inner chunk inside',
        metadata: {},
      },
    ],
    totalResults: 1,
    searchTimeMs: 1,
  });
  const tool = hybridSearch({ client, log });
  const body = parsedText(await tool.handler({ query: 'q', includeContext: true }, {})) as {
    results: Array<Record<string, unknown>>;
  };
  const hit = body.results[0];
  assert.equal(hit.contextText, 'outer passage with inner chunk inside');
  assert.equal(hit.chunkText, undefined, 'redundant chunkText dropped when contextText contains it');
});

test('hybrid_search flags textLegEmpty only when every hit scored 0 on the keyword leg', async () => {
  const allZero = hybridSearch({
    client: searchClientReturning({
      results: [
        { documentId: 'd1', textScore: 0 },
        { documentId: 'd2', textScore: 0 },
      ],
      totalResults: 2,
      searchTimeMs: 1,
    }),
    log,
  });
  const b1 = parsedText(await allZero.handler({ query: 'q' }, {})) as Record<string, unknown>;
  assert.equal(b1.textLegEmpty, true);

  const someNonZero = hybridSearch({
    client: searchClientReturning({
      results: [
        { documentId: 'd1', textScore: 0 },
        { documentId: 'd2', textScore: 0.4 },
      ],
      totalResults: 2,
      searchTimeMs: 1,
    }),
    log,
  });
  const b2 = parsedText(await someNonZero.handler({ query: 'q' }, {})) as Record<string, unknown>;
  assert.equal(b2.textLegEmpty, undefined, 'not flagged when the keyword leg contributed to any hit');
});

test('hybrid_search does not flag textLegEmpty in SEMANTIC mode', async () => {
  const tool = hybridSearch({
    client: searchClientReturning({
      results: [{ documentId: 'd1', textScore: 0 }],
      totalResults: 1,
      searchTimeMs: 1,
    }),
    log,
  });
  const body = parsedText(await tool.handler({ query: 'q', mode: 'SEMANTIC' }, {})) as Record<string, unknown>;
  assert.equal(body.textLegEmpty, undefined, 'SEMANTIC mode has no keyword leg to flag');
});

test('hybrid_search enforces a per-response byte budget and flags truncation', async () => {
  const big = 'x'.repeat(20_000);
  const client = searchClientReturning({
    results: [
      { documentId: 'd1', chunkText: big, textScore: 0.5 },
      { documentId: 'd2', chunkText: big, textScore: 0.4 },
      { documentId: 'd3', chunkText: big, textScore: 0.3 },
    ],
    totalResults: 3,
    searchTimeMs: 1,
  });
  const tool = hybridSearch({ client, log });
  const body = parsedText(await tool.handler({ query: 'q' }, {})) as {
    results: unknown[];
    truncated?: boolean;
    returnedResults?: number;
  };
  assert.ok(body.results.length < 3, 'oversized result trimmed from the least-relevant tail');
  assert.equal(body.truncated, true);
  assert.equal(body.returnedResults, body.results.length);
});

// One search whose answer is `result`; the parsed tool result.
async function searchBody(result: Record<string, unknown>, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const client = searchClientReturning({ searchTimeMs: 1, ...result });
  return parsedText(await hybridSearch({ client, log }).handler({ query: 'q', ...args }, {})) as Record<string, unknown>;
}

test('hybrid_search passes on the hasMore of the API, whatever totalResults says', async () => {
  const results = [{ documentId: 'd1' }, { documentId: 'd2' }, { documentId: 'd3' }];
  assert.equal((await searchBody({ results, totalResults: 12, hasMore: false })).hasMore, false, 'a larger totalResults does not make it true');
  assert.equal((await searchBody({ results, totalResults: 3, hasMore: true })).hasMore, true, 'a smaller totalResults does not make it false');
  assert.equal((await searchBody({ results: [], totalResults: 12, hasMore: false }, { offset: 20 })).hasMore, false, 'an empty page');
});

test('hybrid_search adds no hasMore when the API sends none and nothing was trimmed', async () => {
  for (const extra of [{}, { totalResults: 12 }]) {
    const body = await searchBody({ results: [{ documentId: 'd1' }], ...extra });
    assert.ok(!('hasMore' in body), JSON.stringify(extra));
  }
});

test('hybrid_search sets hasMore when it trimmed the page itself and the next offset can be requested', async () => {
  // Each hit takes about half of the size budget, so the first one alone is returned.
  const results = [1, 2, 3].map((n) => ({ documentId: `d${n}`, chunkText: 'x'.repeat(13_000) }));
  const trimmed = await searchBody({ results, totalResults: 3 });
  assert.equal(trimmed.truncated, true);
  assert.equal(trimmed.returnedResults, 1);
  assert.equal(trimmed.hasMore, true, 'no field from the API');
  assert.equal((await searchBody({ results, hasMore: false }, { offset: 199 })).hasMore, true, 'next offset 200 is the last one accepted');
  assert.equal((await searchBody({ results, hasMore: false }, { offset: 200 })).hasMore, false, 'next offset 201 is refused');
  assert.ok(!('hasMore' in (await searchBody({ results }, { offset: 200 }))), 'a false is never made up');
});

test('hybrid_search forwards a raised limit up to the API max (50)', async () => {
  const s = spy();
  const client = {
    search: {
      content: async (args: unknown) => {
        s.record('content', args);
        return { results: [], totalResults: 0, searchTimeMs: 0 };
      },
    },
  } as never;
  await hybridSearch({ client, log }).handler({ query: 'q', limit: 50 }, {});
  assert.equal((s.calls[0].args as Record<string, unknown>).limit, 50, 'limit:50 forwarded, not re-clamped to 10');
});

// ============================================================================
// record_query — mode auto-selection
// ============================================================================

test('record_query lookup mode routes through lookupRecordsByBody (POST) + unwraps {data}', async () => {
  const s = spy();
  const client = {
    records: {
      listRecords: async (args: unknown) => {
        s.record('listRecords', args);
        return { data: [], nextCursor: null };
      },
      // Lookups go through the POST body variant (sensitive-safe), NOT the GET.
      lookupRecordsByBody: async (args: unknown) => {
        s.record('lookupRecordsByBody', args);
        return { data: [{ id: 'r1' }], nextCursor: null };
      },
    },
  } as never;
  const tool = recordQuery({ client, log });
  const r = await tool.handler({ type: 'patient', field: 'externalId', value: 'p-001' }, {});
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].method, 'lookupRecordsByBody', 'POST-body lookup, not the GET variant');
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.type, 'patient');
  assert.equal(a.field, 'externalId');
  assert.equal(a.value, 'p-001');
  assert.equal(a.limit, 3, 'lookup mode is capped by the MCP limit too (token economy)');
  const body = parsedText(r) as { data: unknown[]; nextCursor: string | null };
  assert.ok(Array.isArray(body.data), 'response is a { data, nextCursor } page envelope');
  assert.equal(body.data.length, 1);
  assert.equal(body.nextCursor, null, 'null cursor → no more pages');
});

test('record_query lookup supports range + prefix, and rejects bad mode combos', async () => {
  const s = spy();
  const client = {
    records: {
      lookupRecordsByBody: async (args: unknown) => {
        s.record('lookupRecordsByBody', args);
        return { data: [{ id: 'r1' }], nextCursor: null };
      },
    },
  } as never;
  const tool = recordQuery({ client, log });

  // Range
  await tool.handler({ type: 'task', field: 'dueDate', from: '2026-01-01', to: '2026-12-31' }, {});
  let a = s.calls.at(-1)!.args as Record<string, unknown>;
  assert.equal(a.from, '2026-01-01');
  assert.equal(a.to, '2026-12-31');

  // Prefix
  await tool.handler({ type: 'patient', field: 'name', prefix: 'Sm' }, {});
  a = s.calls.at(-1)!.args as Record<string, unknown>;
  assert.equal(a.prefix, 'Sm');

  const before = s.calls.length;
  // No lookup shape with a field → error, no SDK call.
  const noMode = await tool.handler({ type: 'task', field: 'dueDate' }, {});
  assert.equal(noMode.isError, true);
  assert.match(noMode.content[0].text, /value.*range.*prefix|one of/i);
  // Two modes at once → error.
  const twoModes = await tool.handler({ type: 'task', field: 'dueDate', value: 'x', prefix: 'y' }, {});
  assert.equal(twoModes.isError, true);
  assert.match(twoModes.content[0].text, /mutually exclusive/i);
  // Range missing a bound → error.
  const halfRange = await tool.handler({ type: 'task', field: 'dueDate', from: '2026-01-01' }, {});
  assert.equal(halfRange.isError, true);
  assert.match(halfRange.content[0].text, /requires both/i);
  assert.equal(s.calls.length, before, 'invalid combos make no SDK call');
});

test('record_query lookup supports a composite (values) match, alone and combined with sortFrom/sortTo', async () => {
  const s = spy();
  const client = {
    records: {
      lookupRecordsByBody: async (args: unknown) => {
        s.record('lookupRecordsByBody', args);
        return { data: [{ id: 'r1' }], nextCursor: null };
      },
    },
  } as never;
  const tool = recordQuery({ client, log });

  await tool.handler({ type: 'ticket', field: 'status,area', values: ['open', 'billing'] }, {});
  let a = s.calls.at(-1)!.args as Record<string, unknown>;
  assert.equal(a.field, 'status,area');
  assert.deepEqual(a.values, ['open', 'billing']);
  assert.equal(a.value, undefined, "'values' mode does not also send 'value'");

  // A leading-run partial tuple (grouped-result mode) is a valid composite call too —
  // the tool does not require the caller to supply every field.
  await tool.handler({ type: 'ticket', field: 'status,area', values: ['open'] }, {});
  a = s.calls.at(-1)!.args as Record<string, unknown>;
  assert.deepEqual(a.values, ['open']);

  // sortFrom/sortTo narrow a composite match too.
  await tool.handler(
    { type: 'ticket', field: 'status,area', values: ['open', 'billing'], sortFrom: '100', sortTo: '200' },
    {},
  );
  a = s.calls.at(-1)!.args as Record<string, unknown>;
  assert.equal(a.sortFrom, '100');
  assert.equal(a.sortTo, '200');
});

test('record_query rejects value+values together, and sortFrom/sortTo outside equality/composite mode', async () => {
  const s = spy();
  const client = {
    records: {
      lookupRecordsByBody: async (args: unknown) => {
        s.record('lookupRecordsByBody', args);
        return { data: [], nextCursor: null };
      },
    },
  } as never;
  const tool = recordQuery({ client, log });

  const both = await tool.handler(
    { type: 'ticket', field: 'status,area', value: 'open', values: ['open', 'billing'] },
    {},
  );
  assert.equal(both.isError, true);
  assert.match(both.content[0].text, /mutually exclusive/i);

  const sortWithRange = await tool.handler(
    { type: 'task', field: 'dueDate', from: '2026-01-01', to: '2026-12-31', sortFrom: '100' },
    {},
  );
  assert.equal(sortWithRange.isError, true);
  assert.match(sortWithRange.content[0].text, /sortFrom.*sortTo|value.*values/i);

  const sortWithPrefix = await tool.handler(
    { type: 'patient', field: 'name', prefix: 'Sm', sortTo: '200' },
    {},
  );
  assert.equal(sortWithPrefix.isError, true);

  assert.equal(s.calls.length, 0, 'no invalid combo reaches the SDK');
});

test('record_query catches composite arity/consistency mistakes locally, before the SDK call', async () => {
  const s = spy();
  const client = {
    records: {
      lookupRecordsByBody: async (args: unknown) => {
        s.record('lookupRecordsByBody', args);
        return { data: [], nextCursor: null };
      },
    },
  } as never;
  const tool = recordQuery({ client, log });

  // A comma-bearing `field` naming several fields WITH a singular `value` IS a valid
  // equality lookup — the server resolves a scalar `value` to a one-element `values`
  // tuple (a leading-run partial/grouped match), the same as `values: ['open']` below.
  // (Was previously rejected here — that was wrong: it blocked a shape the API answers
  // correctly while forwarding the genuinely invalid range/prefix-on-composite shapes
  // untouched. See the composite-with-range/prefix cases right below.)
  const commaFieldWithValue = await tool.handler(
    { type: 'ticket', field: 'status,area', value: 'open' },
    {},
  );
  assert.equal(commaFieldWithValue.isError, undefined, 'comma-field + value is a valid partial composite match');
  const lastCall = s.calls.at(-1)!.args as Record<string, unknown>;
  assert.equal(lastCall.field, 'status,area');
  assert.equal(lastCall.value, 'open');

  // A composite field is exact-match only — range/prefix over several fields at once
  // has no meaning on the backend, and must be caught locally instead of forwarded.
  const compositeWithRange = await tool.handler(
    { type: 'ticket', field: 'status,area', from: 'a', to: 'z' },
    {},
  );
  assert.equal(compositeWithRange.isError, true);
  assert.match(compositeWithRange.content[0].text, /exact-match only/i);

  const compositeWithPrefix = await tool.handler(
    { type: 'ticket', field: 'status,area', prefix: 'op' },
    {},
  );
  assert.equal(compositeWithPrefix.isError, true);
  assert.match(compositeWithPrefix.content[0].text, /exact-match only/i);

  // More values than 'field' names fields — not a valid leading-run prefix of anything.
  const tooManyValues = await tool.handler(
    { type: 'ticket', field: 'status,area', values: ['open', 'billing', 'extra'] },
    {},
  );
  assert.equal(tooManyValues.isError, true);
  assert.match(tooManyValues.content[0].text, /entries but 'field' names only/i);

  // sortFrom/sortTo require the FULL tuple — a partial (grouped) composite match has
  // no single continuous ordering to window, per the API's own documented contract.
  const partialWithSort = await tool.handler(
    { type: 'ticket', field: 'status,area', values: ['open'], sortFrom: '100' },
    {},
  );
  assert.equal(partialWithSort.isError, true);
  assert.match(partialWithSort.content[0].text, /requires a value for every field/i);

  // The full tuple + sortFrom/sortTo IS valid — confirms the guard above rejects on
  // arity, not on the mere presence of sortFrom/sortTo with 'values'.
  await tool.handler({ type: 'ticket', field: 'status,area', values: ['open', 'billing'], sortFrom: '100' }, {});

  assert.equal(
    s.calls.length,
    2,
    'the comma-field+value call and the full-tuple+sortFrom call reach the SDK; the three rejections do not',
  );
});

test('record_query normalizes `field` (trims + re-joins) before forwarding, even when validation already passed', async () => {
  const s = spy();
  const client = {
    records: {
      lookupRecordsByBody: async (args: unknown) => {
        s.record('lookupRecordsByBody', args);
        return { data: [], nextCursor: null };
      },
    },
  } as never;
  const tool = recordQuery({ client, log });

  // A stray space after the comma parses to the same 2 legs locally, but the backend's
  // composite identity is an exact `fieldNames.join(',')` — forwarding the raw string
  // would send a field the schema doesn't recognize as composite at all.
  await tool.handler({ type: 'ticket', field: 'status, area', values: ['open', 'billing'] }, {});
  const a = s.calls.at(-1)!.args as Record<string, unknown>;
  assert.equal(a.field, 'status,area', 'forwarded field is normalized, not the raw "status, area"');
});

test('record_query rejects lookup-mode args supplied without `field` (silently ignored by list mode otherwise)', async () => {
  const s = spy();
  const client = {
    records: {
      listRecords: async (args: unknown) => {
        s.record('listRecords', args);
        return { data: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }], nextCursor: null };
      },
    },
  } as never;
  const tool = recordQuery({ client, log });

  for (const badArgs of [
    { type: 'ticket', value: 'open' },
    { type: 'ticket', values: ['open', 'billing'] },
    { type: 'ticket', from: 'a', to: 'z' },
    { type: 'ticket', prefix: 'op' },
    { type: 'ticket', sortFrom: '100' },
    { type: 'ticket', sortTo: '200' },
    { type: 'ticket', order: 'desc' },
    { recent: true, order: 'asc' },
  ]) {
    const result = await tool.handler(badArgs, {});
    assert.equal(result.isError, true, `expected rejection for ${JSON.stringify(badArgs)}`);
    assert.match(result.content[0].text, /require 'field'/i);
  }
  assert.equal(s.calls.length, 0, 'none of these silently fall through to list mode');
});

test('record_query enters list mode when only type (+ optional owner) present + unwraps {data}', async () => {
  const s = spy();
  const client = {
    records: {
      listRecords: async (args: unknown) => {
        s.record('listRecords', args);
        return { data: [{ id: 'r1' }, { id: 'r2' }], nextCursor: 'more' };
      },
      lookupRecords: async (args: unknown) => {
        s.record('lookupRecords', args);
        return { data: [], nextCursor: null };
      },
    },
  } as never;
  const tool = recordQuery({ client, log });
  const r = await tool.handler({ type: 'patient', userId: 'usr_1' }, {});
  assert.equal(s.calls.length, 1, 'list mode reads ONE page (limit is the cap; no drain)');
  assert.equal(s.calls[0].method, 'listRecords');
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.type, 'patient');
  assert.equal(a.userId, 'usr_1');
  assert.equal(a.limit, 3, 'MCP-specific default 3 (not API 100)');
  // One page surfaced as { data, nextCursor } — a non-null cursor does NOT trigger a
  // drain here (the agent decides whether to page), but IS surfaced so it can.
  const body = parsedText(r) as { data: unknown[]; nextCursor: string | null };
  assert.ok(Array.isArray(body.data));
  assert.equal(body.data.length, 2);
  assert.equal(body.nextCursor, 'more', 'non-null cursor surfaced → more results remain');
});

test('record_query forwards startFrom + a raised limit (up to the API max) on both modes', async () => {
  const s = spy();
  const client = {
    records: {
      listRecords: async (args: unknown) => {
        s.record('listRecords', args);
        return { data: [{ id: 'r1' }], nextCursor: null };
      },
      lookupRecordsByBody: async (args: unknown) => {
        s.record('lookupRecordsByBody', args);
        return { data: [{ id: 'r2' }], nextCursor: null };
      },
    },
  } as never;
  const tool = recordQuery({ client, log });

  await tool.handler({ type: 'patient', startFrom: 'cur_page2', limit: 100 }, {});
  let a = s.calls.at(-1)!.args as Record<string, unknown>;
  assert.equal(a.startFrom, 'cur_page2', 'list mode forwards the page cursor');
  assert.equal(a.limit, 100, 'the raised limit (API max) is forwarded, not re-clamped to 10');

  await tool.handler({ type: 'patient', field: 'externalId', value: 'p-1', startFrom: 'cur_lk', limit: 50 }, {});
  a = s.calls.at(-1)!.args as Record<string, unknown>;
  assert.equal(a.startFrom, 'cur_lk', 'lookup mode forwards the page cursor too');
  assert.equal(a.limit, 50);
});

test('record_query returns isError when SDK throws', async () => {
  const client = {
    records: {
      listRecords: async () => {
        throw new Error('boom');
      },
    },
  } as never;
  const tool = recordQuery({ client, log });
  const r = await tool.handler({ type: 'patient' }, {});
  assert.equal(r.isError, true);
});

// ============================================================================
// document_query — mode auto-selection (list vs equality-lookup)
// ============================================================================

test('document_query list mode routes through listDocuments + unwraps {data}', async () => {
  const s = spy();
  const client = {
    documents: {
      listDocuments: async (args: unknown) => {
        s.record('listDocuments', args);
        return { data: [{ id: 'doc1' }, { id: 'doc2' }], nextCursor: null };
      },
    },
  } as never;
  const tool = documentQuery({ client, log });
  const r = await tool.handler({ folderId: 'fld_a', userId: 'u1', limit: 5 }, {});
  assert.ok(!r.isError);
  assert.equal(s.calls[0].method, 'listDocuments');
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.folderId, 'fld_a');
  assert.equal(a.userId, 'u1');
  assert.equal(a.limit, 5);
  const body = parsedText(r) as { data: unknown[]; nextCursor: string | null };
  assert.ok(Array.isArray(body.data), '{ data, nextCursor } page envelope');
  assert.equal(body.data.length, 2);
  assert.equal(body.nextCursor, null);
});

test('document_query list mode forwards `type` (no `field`) to listDocuments, alongside the other filters', async () => {
  // Without `field` the call is a list, and `type` must still narrow it: dropping it would
  // silently return documents of every type to an agent that asked for one.
  const s = spy();
  const client = {
    documents: {
      listDocuments: async (args: unknown) => {
        s.record('listDocuments', args);
        return { data: [{ id: 'doc1' }], nextCursor: null };
      },
    },
  } as never;
  const tool = documentQuery({ client, log });
  const r = await tool.handler({ type: 'invoice', folderId: 'fld_a', scope: 'org:o1' }, {});
  assert.ok(!r.isError);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].method, 'listDocuments', 'type without field is list mode, not a lookup');
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.type, 'invoice', 'type reaches the list call');
  assert.equal(a.folderId, 'fld_a');
  assert.equal(a.scope, 'org:o1');

  // And a list call without `type` sends none.
  await tool.handler({ folderId: 'fld_a' }, {});
  assert.equal((s.calls[1].args as Record<string, unknown>).type, undefined);
});

test('document_query refuses lookup arguments without `field` instead of listing unfiltered', async () => {
  let called = false;
  const client = {
    documents: {
      listDocuments: async () => {
        called = true;
        return { data: [], nextCursor: null };
      },
    },
  } as never;
  const tool = documentQuery({ client, log });
  for (const args of [{ value: 'MRN-1' }, { prefix: 'a', type: 'invoice' }, { from: '1', to: '2' }, { order: 'desc' }]) {
    const r = await tool.handler(args, {});
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(r.content[0]!.text, /need 'field'/);
  }
  assert.equal(called, false, 'nothing is sent');
});

test('document_query refuses an empty type (it would list every type)', () => {
  const shape = z.object(documentQuery({ client: {} as never, log }).inputSchema).strict();
  assert.ok(!shape.safeParse({ type: '' }).success);
  assert.ok(shape.safeParse({ type: 'invoice' }).success);
});

test('document_query lookup mode routes through lookupDocumentsByBody (POST) + unwraps {data}', async () => {
  const s = spy();
  const client = {
    documents: {
      lookupDocumentsByBody: async (args: unknown) => {
        s.record('lookupDocumentsByBody', args);
        return { data: [{ id: 'doc9' }], nextCursor: null };
      },
    },
  } as never;
  const tool = documentQuery({ client, log });
  const r = await tool.handler({ type: 'invoice', field: 'mrn', value: 'MRN-1001' }, {});
  assert.ok(!r.isError);
  assert.equal(s.calls[0].method, 'lookupDocumentsByBody');
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.type, 'invoice');
  assert.equal(a.field, 'mrn');
  assert.equal(a.value, 'MRN-1001');
  const body = parsedText(r) as { data: unknown[]; nextCursor: string | null };
  assert.ok(Array.isArray(body.data));
  assert.equal(body.data.length, 1);
});

test('document_query surfaces a non-null nextCursor + forwards startFrom and a raised limit', async () => {
  const s = spy();
  const client = {
    documents: {
      listDocuments: async (args: unknown) => {
        s.record('listDocuments', args);
        return { data: [{ id: 'doc1' }], nextCursor: 'cur_next' };
      },
    },
  } as never;
  const tool = documentQuery({ client, log });
  const r = await tool.handler({ folderId: 'fld_a', startFrom: 'cur_prev', limit: 100 }, {});
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.startFrom, 'cur_prev', 'page cursor forwarded');
  assert.equal(a.limit, 100, 'raised limit (API max) forwarded, not re-clamped');
  const body = parsedText(r) as { data: unknown[]; nextCursor: string | null };
  assert.equal(body.nextCursor, 'cur_next', 'more-remains cursor surfaced');
});

test('document_query forwards startFrom + a raised limit on LOOKUP mode too (POST body)', async () => {
  const s = spy();
  const client = {
    documents: {
      lookupDocumentsByBody: async (args: unknown) => {
        s.record('lookupDocumentsByBody', args);
        return { data: [{ id: 'doc9' }], nextCursor: 'cur_lk_next' };
      },
    },
  } as never;
  const tool = documentQuery({ client, log });
  const r = await tool.handler(
    { type: 'invoice', field: 'mrn', value: 'MRN-1', startFrom: 'cur_lk', limit: 100 },
    {},
  );
  assert.equal(s.calls[0].method, 'lookupDocumentsByBody');
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.startFrom, 'cur_lk', 'lookup mode forwards the page cursor to the POST body');
  assert.equal(a.limit, 100);
  assert.equal((parsedText(r) as { nextCursor: string | null }).nextCursor, 'cur_lk_next');
});

test('document_query lookup supports range + prefix, and rejects bad mode combos / missing type', async () => {
  const s = spy();
  const client = {
    documents: {
      lookupDocumentsByBody: async (args: unknown) => {
        s.record('lookupDocumentsByBody', args);
        return { data: [{ id: 'doc1' }], nextCursor: null };
      },
      listDocuments: async () => ({ data: [], nextCursor: null }),
    },
  } as never;
  const tool = documentQuery({ client, log });

  // Range
  await tool.handler({ type: 'invoice', field: 'issued', from: '2026-01-01', to: '2026-12-31' }, {});
  let a = s.calls.at(-1)!.args as Record<string, unknown>;
  assert.equal(a.from, '2026-01-01');
  assert.equal(a.to, '2026-12-31');

  // Prefix
  await tool.handler({ type: 'invoice', field: 'po', prefix: 'PO-2026' }, {});
  a = s.calls.at(-1)!.args as Record<string, unknown>;
  assert.equal(a.prefix, 'PO-2026');

  const before = s.calls.length;
  // field with no lookup shape → error, no SDK call.
  const noMode = await tool.handler({ type: 'invoice', field: 'mrn' }, {});
  assert.equal(noMode.isError, true);
  assert.match(noMode.content[0].text, /value.*range.*prefix|one of/i);
  // Two modes at once → error.
  const twoModes = await tool.handler({ type: 'invoice', field: 'mrn', value: 'x', prefix: 'y' }, {});
  assert.equal(twoModes.isError, true);
  assert.match(twoModes.content[0].text, /mutually exclusive/i);
  // Range missing a bound → error.
  const halfRange = await tool.handler({ type: 'invoice', field: 'issued', from: '2026-01-01' }, {});
  assert.equal(halfRange.isError, true);
  assert.match(halfRange.content[0].text, /requires both/i);
  // Valid mode but missing type → error.
  const noType = await tool.handler({ field: 'mrn', value: 'MRN-1' }, {});
  assert.equal(noType.isError, true);
  assert.match(noType.content[0].text, /type/);
  assert.equal(s.calls.length, before, 'invalid combos make no SDK call');
});

test('document_query returns isError when SDK throws', async () => {
  const client = {
    documents: {
      listDocuments: async () => {
        throw new Error('boom');
      },
    },
  } as never;
  const tool = documentQuery({ client, log });
  const r = await tool.handler({}, {});
  assert.equal(r.isError, true);
});

// ============================================================================
// rag_ask
// ============================================================================

async function* ragStream() {
  yield { event: 'search_results' as const, hits: [{ id: 'd1' }] };
  yield { event: 'content_delta' as const, delta: 'Hi.' };
  yield { event: 'done' as const, inputTokens: 10, outputTokens: 2, model: 'claude-haiku-4-5' };
}

test('rag_ask calls inference.ragInference with correct args + aggregates answer', async () => {
  const s = spy();
  const client = {
    inference: {
      ragInference: async (args: unknown) => {
        s.record('ragInference', args);
        return ragStream();
      },
    },
  } as never;
  const tool = ragAsk({ client, log });
  const r = await tool.handler({ query: 'q' }, {});
  assert.ok(!r.isError);
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.query, 'q');
  const search = a.search as Record<string, unknown>;
  assert.equal(search.mode, 'HYBRID', 'rag_ask default mode');
  assert.equal(search.limit, 5, 'rag_ask default limit');
  const body = parsedText(r) as { answer: string; searchResults: unknown; usage: unknown };
  assert.equal(body.answer, 'Hi.');
  assert.ok(body.searchResults);
  assert.ok(body.usage);
});

test('rag_ask forwards search.stemming, and leaves it unset when not sent', async () => {
  const s = spy();
  const client = {
    inference: {
      ragInference: async (args: unknown) => {
        s.record('ragInference', args);
        return ragStream();
      },
    },
  } as never;
  const tool = ragAsk({ client, log });
  await tool.handler({ query: 'dog', search: { mode: 'HYBRID', stemming: true } }, {});
  await tool.handler({ query: 'dogs', search: { mode: 'TEXT', stemming: false } }, {});
  await tool.handler({ query: 'dog', search: { mode: 'HYBRID' } }, {});
  await tool.handler({ query: 'dog' }, {});
  const sent = (i: number) => (s.calls[i].args as Record<string, unknown>).search as Record<string, unknown>;
  assert.equal(sent(3).stemming, undefined, 'no search object: nothing sent');
  assert.equal(sent(0).stemming, true);
  assert.equal(sent(1).stemming, false);
  assert.equal(sent(2).stemming, undefined, 'no value: the mode default applies');
});

test('rag_ask forwards search.stopwords, and leaves it unset when not sent', async () => {
  const s = spy();
  const client = {
    inference: {
      ragInference: async (args: unknown) => {
        s.record('ragInference', args);
        return ragStream();
      },
    },
  } as never;
  const tool = ragAsk({ client, log });
  await tool.handler({ query: 'salt and pepper', search: { mode: 'TEXT', stopwords: 'none' } }, {});
  await tool.handler({ query: 'salt and pepper', search: { mode: 'TEXT' } }, {});
  assert.equal(((s.calls[0].args as Record<string, unknown>).search as Record<string, unknown>).stopwords, 'none');
  assert.equal(((s.calls[1].args as Record<string, unknown>).search as Record<string, unknown>).stopwords, undefined,
    'no value: the API default (en) applies');
});

test('rag_ask passes retrieval scoping + instructions + temperature through to the SDK', async () => {
  const s = spy();
  const client = {
    inference: {
      ragInference: async (args: unknown) => {
        s.record('ragInference', args);
        return ragStream();
      },
    },
  } as never;
  const tool = ragAsk({ client, log });
  const r = await tool.handler(
    {
      query: 'q',
      instructions: 'answer only from context',
      temperature: 0.1,
      maxTokens: 256,
      search: {
        mode: 'SEMANTIC',
        limit: 7,
        userId: 'u1',
        scope: 'org:o1',
        folderId: 'f1',
        rootFolderId: 'rf1',
        typeName: 'patient',
        contentTypes: ['records'],
        filters: { status: 'open' },
        createdAfter: '2024-01-01T00:00:00Z',
        requireComplete: true,
      },
    },
    {},
  );
  assert.ok(!r.isError);
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.instructions, 'answer only from context');
  assert.equal(a.temperature, 0.1);
  assert.equal(a.maxTokens, 256);
  const search = a.search as Record<string, unknown>;
  assert.equal(search.mode, 'SEMANTIC');
  assert.equal(search.limit, 7);
  assert.equal(search.userId, 'u1');
  assert.equal(search.scope, 'org:o1');
  assert.equal(search.folderId, 'f1');
  assert.equal(search.rootFolderId, 'rf1');
  assert.equal(search.typeName, 'patient');
  assert.deepEqual(search.contentTypes, ['records']);
  assert.deepEqual(search.filters, { status: 'open' });
  assert.equal(search.createdAfter, '2024-01-01T00:00:00Z');
  assert.equal(search.requireComplete, true);
});

test('rag_ask forwards a raised grounding-corpus limit up to the API max (50)', async () => {
  const s = spy();
  const client = {
    inference: {
      ragInference: async (args: unknown) => {
        s.record('ragInference', args);
        return ragStream();
      },
    },
  } as never;
  await ragAsk({ client, log }).handler({ query: 'q', search: { limit: 50 } }, {});
  const search = (s.calls[0].args as Record<string, unknown>).search as Record<string, unknown>;
  assert.equal(search.limit, 50, 'corpus limit 50 (API max) forwarded, not re-clamped to 10');
});

test('rag_ask returns isError when SDK throws', async () => {
  const client = {
    inference: {
      ragInference: async () => {
        throw new Error('quota exceeded');
      },
    },
  } as never;
  const tool = ragAsk({ client, log });
  const r = await tool.handler({ query: 'q' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /quota exceeded/);
});

// `providerAlias` routes one call through the caller's own model provider. It is an opt-in input: forwarded only
// when supplied, never defaulted, and the platform's own refusal (a 403 until the account has set up the provider
// and signed the waiver) reaches the caller as written.
test('rag_ask forwards providerAlias, and the model that names a model on that provider, when supplied', async () => {
  const s = spy();
  const client = {
    inference: {
      ragInference: async (args: unknown) => {
        s.record('ragInference', args);
        return ragStream();
      },
    },
  } as never;
  const tool = ragAsk({ client, log });
  const r = await tool.handler({ query: 'q', providerAlias: 'my-vllm', model: 'llama-3-70b' }, {});
  assert.ok(!r.isError);
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.providerAlias, 'my-vllm');
  assert.equal(a.model, 'llama-3-70b', 'model is forwarded untouched; the platform reinterprets it for a provider');
});

test('rag_ask sends no providerAlias unless the caller supplied one', async () => {
  const s = spy();
  const client = {
    inference: {
      ragInference: async (args: unknown) => {
        s.record('ragInference', args);
        return ragStream();
      },
    },
  } as never;
  const tool = ragAsk({ client, log });
  await tool.handler({ query: 'q', model: 'claude-haiku-4-5' }, {});
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.providerAlias, undefined, 'never defaulted: the platform-hosted path stays the default');
  assert.equal(JSON.stringify(a).includes('providerAlias'), false, 'and absent from what is serialised');
});

test('rag_ask returns the platform 403 for an unknown or not-yet-enabled providerAlias as written', async () => {
  const client = {
    inference: {
      ragInference: async () => {
        const e = new Error('ForbiddenError') as Error & { statusCode: number; body: unknown };
        e.statusCode = 403;
        e.body = { message: 'Provider alias is not active for this account.', requestId: 'req-1' };
        throw e;
      },
    },
  } as never;
  const tool = ragAsk({ client, log });
  const r = await tool.handler({ query: 'q', providerAlias: 'not-enabled' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /HTTP 403/, 'the status reaches the caller');
  assert.match(r.content[0].text, /Provider alias is not active for this account\./, 'and the platform message, unaltered');
});

for (const errorCode of ['WAIVER_NOT_SIGNED', 'WAIVER_TEXT_CHANGED', 'WAIVER_REVOKED']) {
  test(`rag_ask returns the platform's ${errorCode} refusal with its errorCode`, async () => {
    const client = {
      inference: {
        ragInference: async () => {
          const e = new Error('ForbiddenError') as Error & { statusCode: number; body: unknown };
          e.statusCode = 403;
          e.body = { message: 'Provider alias my-vllm requires the provider waiver.', errorCode, requestId: 'req-2' };
          throw e;
        },
      },
    } as never;
    const tool = ragAsk({ client, log });
    const r = await tool.handler({ query: 'q', providerAlias: 'my-vllm' }, {});
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, new RegExp(`HTTP 403 \\(${errorCode}\\)`), 'the code is in the summary line');
    assert.match(r.content[0].text, new RegExp(`errorCode: ${errorCode}`), 'and on its own line for the agent to read');
    assert.match(r.content[0].text, /requires the provider waiver/, 'with the platform message unaltered');
  });
}

const refusals: Array<{ statusCode: number; errorCode: string }> = [
  { statusCode: 429, errorCode: 'BALANCE_BUSY' },
  { statusCode: 503, errorCode: 'BALANCE_UNAVAILABLE' },
];
for (const { statusCode, errorCode } of refusals) {
  test(`rag_ask returns the ${statusCode} ${errorCode} refusal with its errorCode`, async () => {
    const client = {
      inference: {
        ragInference: async () => {
          const e = new Error('refused') as Error & { statusCode: number; body: unknown };
          e.statusCode = statusCode;
          e.body = { message: 'Your balance is not short; retry shortly.', errorCode, requestId: 'req-3' };
          throw e;
        },
      },
    } as never;
    const r = await ragAsk({ client, log }).handler({ query: 'q' }, {});
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, new RegExp(`HTTP ${statusCode} \\(${errorCode}\\)`));
    assert.match(r.content[0].text, new RegExp(`errorCode: ${errorCode}`));
    assert.match(r.content[0].text, /Your balance is not short; retry shortly\./);
  });

  test(`document_ask returns the ${statusCode} ${errorCode} refusal with its errorCode`, async () => {
    const client = {
      inference: {
        documentAsk: async () => {
          const e = new Error('refused') as Error & { statusCode: number; body: unknown };
          e.statusCode = statusCode;
          e.body = { message: 'Your balance is not short; retry shortly.', errorCode, requestId: 'req-4' };
          throw e;
        },
      },
    } as never;
    const r = await documentAsk({ client, log }).handler({ documentId: 'd1', query: 'q' }, {});
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, new RegExp(`HTTP ${statusCode} \\(${errorCode}\\)`));
    assert.match(r.content[0].text, new RegExp(`errorCode: ${errorCode}`));
  });
}

for (const [label, make, sdk, method, args] of [
  ['document_update', (client: never) => documentUpdate({ client, log }), 'documents', 'patchDocument', { documentId: 'doc1', fields: { a: 1 } }],
  ['folder_update', (client: never) => folderUpdate({ client, log }), 'folders', 'patchFolder', { id: 'fld1', description: 'd' }],
] as const) {
  test(`${label} returns the platform's 409 VERSION_CONFLICT with its errorCode when no expectedVersion was sent`, async () => {
    const client = {
      [sdk]: {
        [method]: async () => {
          const e = new Error('conflict') as Error & { statusCode: number; body: unknown };
          e.statusCode = 409;
          e.body = { message: 'The item changed while this update was applied. Re-read it and retry.', errorCode: 'VERSION_CONFLICT', requestId: 'req-5' };
          throw e;
        },
      },
    } as never;
    const r = await make(client).handler(args as never, {});
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /HTTP 409 \(VERSION_CONFLICT\)/);
    assert.match(r.content[0].text, /errorCode: VERSION_CONFLICT/);
  });
}

// ============================================================================
// document_ask
// ============================================================================

async function* askStream() {
  yield { event: 'document_context' as const, documentId: 'd1', chunks: 2 };
  yield { event: 'content_delta' as const, delta: 'Answer.' };
  yield { event: 'done' as const, inputTokens: 5, outputTokens: 3, model: 'claude-haiku-4-5' };
}

test('document_ask calls inference.documentAsk with correct args + aggregates answer', async () => {
  const s = spy();
  const client = {
    inference: {
      documentAsk: async (args: unknown) => {
        s.record('documentAsk', args);
        return askStream();
      },
    },
  } as never;
  const tool = documentAsk({ client, log });
  const r = await tool.handler(
    { documentId: 'd1', prompt: 'What is this?' },
    {},
  );
  assert.ok(!r.isError);
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.id, 'd1', 'documentId is sent as `id` to the SDK');
  assert.equal(a.prompt, 'What is this?');
  const body = parsedText(r) as { answer: string; documentContext: unknown };
  assert.equal(body.answer, 'Answer.');
  assert.ok(body.documentContext);
});

test('document_ask returns isError when SDK throws', async () => {
  const client = {
    inference: {
      documentAsk: async () => {
        const e = new Error('document too large') as Error & { statusCode: number };
        e.statusCode = 413;
        throw e;
      },
    },
  } as never;
  const tool = documentAsk({ client, log });
  const r = await tool.handler({ documentId: 'd1', prompt: 'q' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /413/, 'statusCode surfaces');
});

test('document_ask forwards providerAlias, and the model that names a model on that provider, when supplied', async () => {
  const s = spy();
  const client = {
    inference: {
      documentAsk: async (args: unknown) => {
        s.record('documentAsk', args);
        return askStream();
      },
    },
  } as never;
  const tool = documentAsk({ client, log });
  const r = await tool.handler({ documentId: 'd1', prompt: 'q', providerAlias: 'my-vllm', model: 'llama-3-70b' }, {});
  assert.ok(!r.isError);
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.providerAlias, 'my-vllm');
  assert.equal(a.model, 'llama-3-70b');
  assert.equal(a.id, 'd1', 'the document id is still sent as `id`');
});

test('document_ask sends no providerAlias unless the caller supplied one', async () => {
  const s = spy();
  const client = {
    inference: {
      documentAsk: async (args: unknown) => {
        s.record('documentAsk', args);
        return askStream();
      },
    },
  } as never;
  const tool = documentAsk({ client, log });
  await tool.handler({ documentId: 'd1', prompt: 'q' }, {});
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.providerAlias, undefined, 'never defaulted');
  assert.equal(JSON.stringify(a).includes('providerAlias'), false, 'and absent from what is serialised');
});

test('document_ask returns the platform 403 for an unknown or not-yet-enabled providerAlias as written', async () => {
  const client = {
    inference: {
      documentAsk: async () => {
        const e = new Error('ForbiddenError') as Error & { statusCode: number; body: unknown };
        e.statusCode = 403;
        e.body = { message: 'Provider alias is not active for this account.', requestId: 'req-2' };
        throw e;
      },
    },
  } as never;
  const tool = documentAsk({ client, log });
  const r = await tool.handler({ documentId: 'd1', prompt: 'q', providerAlias: 'not-enabled' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /HTTP 403/);
  assert.match(r.content[0].text, /Provider alias is not active for this account\./);
});

// ============================================================================
// list_schemas
// ============================================================================

test('list_schemas calls client.schemas.listSchemas + unwraps the {data} envelope to a bare array', async () => {
  const s = spy();
  const client = {
    schemas: {
      // SDK 0.23: listSchemas returns the { data, nextCursor } page envelope.
      listSchemas: async (args: unknown) => {
        s.record('listSchemas', args);
        return {
          data: [
            { id: 'sch_1', typeName: 'patient', displayName: 'Patient', fields: [] },
            { id: 'sch_2', typeName: 'clinical_note', displayName: 'Clinical Note', fields: [] },
          ],
          nextCursor: null,
        };
      },
    },
  } as never;
  const tool = listSchemas({ client, log });

  const r = await tool.handler({}, {});
  assert.ok(!r.isError);
  assert.equal(s.calls.length, 1, 'single page → one call (nextCursor null)');
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.userId, undefined);
  assert.equal(a.scope, undefined);
  // Agent-facing output is the UNWRAPPED bare array, not the {data,nextCursor}
  // envelope — preserving the v0.1/v0.2 contract across the SDK 0.23 change.
  const body = parsedText(r) as unknown[];
  assert.ok(Array.isArray(body), 'response is a bare array, not the page envelope');
  assert.equal(body.length, 2);
});

test('list_schemas drains every page across nextCursor', async () => {
  const s = spy();
  const pages: Record<string, { data: unknown[]; nextCursor: string | null }> = {
    FIRST: { data: [{ id: 'sch_1' }, { id: 'sch_2' }], nextCursor: 'cur-1' },
    'cur-1': { data: [{ id: 'sch_3' }], nextCursor: null },
  };
  const client = {
    schemas: {
      listSchemas: async (args: { startFrom?: string }) => {
        s.record('listSchemas', args);
        return pages[args.startFrom ?? 'FIRST'];
      },
    },
  } as never;
  const tool = listSchemas({ client, log });

  const r = await tool.handler({}, {});
  assert.ok(!r.isError);
  assert.equal(s.calls.length, 2, 'drained two pages');
  assert.equal(
    (s.calls[1].args as { startFrom?: string }).startFrom,
    'cur-1',
    'second call feeds back the prior nextCursor as startFrom',
  );
  const body = parsedText(r) as unknown[];
  assert.equal(body.length, 3, 'all pages flattened into one array');
});

test('list_schemas passes through userId + scope filters', async () => {
  const s = spy();
  const client = {
    schemas: {
      listSchemas: async (args: unknown) => {
        s.record('listSchemas', args);
        return { data: [], nextCursor: null };
      },
    },
  } as never;
  const tool = listSchemas({ client, log });
  await tool.handler({ userId: 'usr_42', scope: 'org:org_clin' }, {});
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.userId, 'usr_42');
  assert.equal(a.scope, 'org:org_clin');
});

test('list_schemas returns isError when SDK throws', async () => {
  const client = {
    schemas: {
      listSchemas: async () => {
        throw new Error('schemas unavailable');
      },
    },
  } as never;
  const tool = listSchemas({ client, log });
  const r = await tool.handler({}, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /schemas unavailable/);
});

// ============================================================================
// document_get
// ============================================================================

test('document_get without includeText returns metadata only (one SDK call)', async () => {
  const s = spy();
  const client = {
    documents: {
      getDocument: async (args: unknown) => {
        s.record('getDocument', args);
        return { id: 'doc_1', title: 'Hello', status: 'ACTIVE', indexStatus: 'INDEXED' };
      },
      getDocumentText: async () => {
        s.record('getDocumentText', null);
        throw new Error('should not be called');
      },
    },
  } as never;
  const tool = documentGet({ client, log });

  const r = await tool.handler({ documentId: 'doc_1' }, {});
  assert.ok(!r.isError);
  assert.equal(s.calls.length, 1, 'only getDocument called');
  assert.equal(s.calls[0].method, 'getDocument');
  assert.deepEqual(s.calls[0].args, { id: 'doc_1' });
  const body = parsedText(r) as Record<string, unknown>;
  assert.equal(body.id, 'doc_1');
  assert.equal(body.text, undefined, 'no text field when includeText false');
  assert.equal(body.textAvailable, undefined);
});

test('document_get passes lifecycle status + indexStatus through untouched', async () => {
  const client = {
    documents: {
      // An archived document that finished indexing before it was retracted —
      // the two status axes are independent and BOTH must reach the agent.
      getDocument: async () => ({ id: 'doc_1', status: 'ARCHIVED', indexStatus: 'INDEXED' }),
    },
  } as never;
  const tool = documentGet({ client, log });
  const r = await tool.handler({ documentId: 'doc_1' }, {});
  assert.ok(!r.isError);
  const body = parsedText(r) as Record<string, unknown>;
  assert.equal(body.status, 'ARCHIVED', 'caller lifecycle status surfaced');
  assert.equal(body.indexStatus, 'INDEXED', 'processing status surfaced alongside it');
});

test('document_get with includeText:true fetches both metadata + text', async () => {
  const s = spy();
  const client = {
    documents: {
      getDocument: async (args: unknown) => {
        s.record('getDocument', args);
        return { id: 'doc_1', title: 'Hello' };
      },
      getDocumentText: async (args: unknown) => {
        s.record('getDocumentText', args);
        return { id: 'doc_1', text: 'Short document body.' };
      },
    },
  } as never;
  const tool = documentGet({ client, log });

  const r = await tool.handler({ documentId: 'doc_1', includeText: true }, {});
  assert.ok(!r.isError);
  assert.equal(s.calls.length, 2);
  const body = parsedText(r) as Record<string, unknown>;
  assert.equal(body.text, 'Short document body.');
  assert.equal(body.truncated, false);
  assert.equal(body.textAvailable, true);
});

test('document_get with includeText truncates text > 32k chars', async () => {
  const longText = 'a'.repeat(40_000); // 40k chars > 32k cap
  const client = {
    documents: {
      getDocument: async () => ({ id: 'doc_1' }),
      getDocumentText: async () => ({ text: longText }),
    },
  } as never;
  const tool = documentGet({ client, log });
  const r = await tool.handler({ documentId: 'doc_1', includeText: true }, {});
  assert.ok(!r.isError);
  const body = parsedText(r) as { text: string; truncated: boolean };
  assert.equal(body.truncated, true, 'truncation flag set');
  assert.equal(body.text.length, 32_000, 'text capped at 32k chars (~8k tokens)');
});

test('document_get with includeText gracefully handles getText 404 (storeText not set)', async () => {
  const client = {
    documents: {
      getDocument: async () => ({ id: 'doc_1', status: 'ACTIVE', indexStatus: 'INDEXED' }),
      getDocumentText: async () => {
        const e = new Error('document text not stored') as Error & { statusCode: number };
        e.statusCode = 404;
        throw e;
      },
    },
  } as never;
  const tool = documentGet({ client, log });
  const r = await tool.handler({ documentId: 'doc_1', includeText: true }, {});
  // CRITICAL: 404-on-text is NOT a tool error — it's a normal "this
  // doc didn't store text" signal. The agent should know to use
  // document_ask instead. Tool returns success with textAvailable: false.
  assert.ok(!r.isError, 'getText 404 must NOT surface as tool error');
  const body = parsedText(r) as Record<string, unknown>;
  assert.equal(body.textAvailable, false);
  assert.equal(body.text, undefined);
});

test('document_get with includeText: a public-media document (409 NO_TEXT_FOR_MEDIA) returns its metadata with textAvailable: false; another 409 is a tool error', async () => {
  const withTextError = (errorCode: string) =>
    ({
      documents: {
        getDocument: async () => ({ id: 'doc_1', status: 'ACTIVE', indexStatus: 'SKIPPED' }),
        getDocumentText: async () => {
          throw Object.assign(new Error('Documents of this type are images and have no text.'), { statusCode: 409, body: { errorCode } });
        },
      },
    }) as never;
  const media = await documentGet({ client: withTextError('NO_TEXT_FOR_MEDIA'), log }).handler({ documentId: 'doc_1', includeText: true }, {});
  assert.ok(!media.isError, 'a public-media document is not a tool error');
  const body = parsedText(media) as Record<string, unknown>;
  assert.equal(body.textAvailable, false);
  assert.equal(body.id, 'doc_1', 'the metadata is returned');
  assert.equal(body.text, undefined);
  const other = await documentGet({ client: withTextError('VERSION_CONFLICT'), log }).handler({ documentId: 'doc_1', includeText: true }, {});
  assert.equal(other.isError, true, 'any other 409 surfaces as a tool error');
});

test('document_get surfaces non-404 getText errors as tool error', async () => {
  const client = {
    documents: {
      getDocument: async () => ({ id: 'doc_1' }),
      getDocumentText: async () => {
        const e = new Error('upstream 503') as Error & { statusCode: number };
        e.statusCode = 503;
        throw e;
      },
    },
  } as never;
  const tool = documentGet({ client, log });
  const r = await tool.handler({ documentId: 'doc_1', includeText: true }, {});
  assert.equal(r.isError, true, '503 from getText surfaces as tool error');
  assert.match(r.content[0].text, /503/);
});

test('document_get surfaces getDocument errors as tool error', async () => {
  const client = {
    documents: {
      getDocument: async () => {
        const e = new Error('not found') as Error & { statusCode: number };
        e.statusCode = 404;
        throw e;
      },
    },
  } as never;
  const tool = documentGet({ client, log });
  const r = await tool.handler({ documentId: 'doc_missing' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /404/);
});

// The selector-validation error must name the document tools' own public
// param (`documentId`), not the resolver's internal `id` field — a caller who
// reasonably assumes symmetry with record_get (which genuinely uses `id`)
// must not be told to "fix" a parameter document_get never accepted.
test('document_get errors (no SDK call) when neither documentId nor externalId is given', async () => {
  const s = spy();
  const client = {
    documents: {
      getDocument: async (a: unknown) => (s.record('getDocument', a), {}),
    },
  } as never;
  const tool = documentGet({ client, log });
  const r = await tool.handler({}, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Provide documentId, or externalId \+ type/);
  assert.equal(s.calls.length, 0, 'no SDK call when the selector is missing');
});

test('document_get errors when both documentId and externalId are given', async () => {
  const client = { documents: {} } as never;
  const tool = documentGet({ client, log });
  const r = await tool.handler({ documentId: 'doc_1', externalId: 'ext-1', type: 'note' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Provide either documentId or externalId \(not both\)/);
});

// ============================================================================
// current_identity
//
// Tests stub globalThis.fetch since current_identity bypasses the SDK
// to read the raw /v1/ping response body (graceful-degradation
// contract — see src/tools/current_identity.ts header).
// ============================================================================

interface FetchStub {
  calls: Array<{ url: string; init?: RequestInit }>;
  restore: () => void;
}

function stubFetch(response: { status: number; body?: string }): FetchStub {
  const original = globalThis.fetch;
  const calls: FetchStub['calls'] = [];
  // @ts-expect-error — narrow override for test scope.
  globalThis.fetch = async (input: string, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      statusText: `STATUS_${response.status}`,
      text: async () => response.body ?? '',
    } as Response;
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test('current_identity with no apiKey/env in ctx returns derived-only', async () => {
  const tool = currentIdentity({ client: {} as never, log });
  const r = await tool.handler({}, {});
  assert.ok(!r.isError);
  const body = parsedText(r) as Record<string, unknown>;
  assert.equal(body.status, 'ok');
  assert.equal(body.environment, undefined, 'no env to derive from');
  assert.equal(body.principalType, undefined, 'no key to derive from');
  // mcpServerVersion/sdkVersion are always present, even on the no-fetch derived-only
  // path (BUILD_INFO falls back to 'dev' under tsx; see build-info.test.ts).
  assert.equal(body.mcpServerVersion, 'dev');
  assert.equal(body.sdkVersion, 'dev');
});

test('current_identity derives environment + principalType from ctx (degraded mode — empty ping body)', async () => {
  const f = stubFetch({ status: 200, body: '' });
  try {
    const tool = currentIdentity({
      client: {} as never,
      log,
      apiKey: 'ssk_live_abc123',
      environment: 'https://api.staging.vectros.ai',
    });
    const r = await tool.handler({}, {});
    assert.ok(!r.isError);
    const body = parsedText(r) as Record<string, unknown>;
    assert.equal(body.status, 'ok');
    assert.equal(body.environment, 'staging', 'derived from URL substring');
    assert.equal(body.principalType, 'scoped_key', 'derived from ssk_ prefix');
    assert.equal(f.calls.length, 1, 'one fetch call');
    assert.equal(f.calls[0].url, 'https://api.staging.vectros.ai/v1/ping');
    const auth = (f.calls[0].init?.headers as Record<string, string>)?.Authorization;
    assert.equal(auth, 'Bearer ssk_live_abc123', 'Authorization header sent');
  } finally {
    f.restore();
  }
});

test('current_identity merges extended ping response over derived fields', async () => {
  // The extended /v1/ping response (shipped today) — its fields merge over the
  // client-side derived shape. dataScope is the { userId, scopes[] } shape.
  const extendedResponse = JSON.stringify({
    status: 'ok',
    tenantId: 'tenant_acme',
    environment: 'staging',
    principalType: 'scoped_key',
    principalKeyId: 'ssk_live_xyz_stable',
    principalLabel: 'Claude Desktop — RO',
    allowedActions: ['search:r', 'records:r'],
    dataScope: { userId: 'usr_alice', scopes: ['org:org_clin'] },
  });
  const f = stubFetch({ status: 200, body: extendedResponse });
  try {
    const tool = currentIdentity({
      client: {} as never,
      log,
      apiKey: 'ssk_live_abc123',
      environment: 'https://api.staging.vectros.ai',
    });
    const r = await tool.handler({}, {});
    assert.ok(!r.isError);
    const body = parsedText(r) as Record<string, unknown>;
    // Extended fields surface.
    assert.equal(body.tenantId, 'tenant_acme');
    assert.equal(body.principalKeyId, 'ssk_live_xyz_stable');
    assert.equal(body.principalLabel, 'Claude Desktop — RO');
    assert.deepEqual(body.allowedActions, ['search:r', 'records:r']);
    assert.deepEqual(body.dataScope, { userId: 'usr_alice', scopes: ['org:org_clin'] });
    // Status is always 'ok' on 2xx.
    assert.equal(body.status, 'ok');
    // mcpServerVersion/sdkVersion survive the extended-response merge too.
    assert.equal(body.mcpServerVersion, 'dev');
    assert.equal(body.sdkVersion, 'dev');
  } finally {
    f.restore();
  }
});

test('current_identity: mcpServerVersion/sdkVersion are always client-derived, never backend-overridable', async () => {
  // Defensive: the backend has no way to know what a given MCP server binary
  // shipped with, so even if /v1/ping ever echoed these keys back, the
  // client-stamped BUILD_INFO values must win (see identity.ts's merge order).
  const extendedResponse = JSON.stringify({
    status: 'ok',
    mcpServerVersion: '99.99.99',
    sdkVersion: '99.99.99',
  });
  const f = stubFetch({ status: 200, body: extendedResponse });
  try {
    const tool = currentIdentity({
      client: {} as never,
      log,
      apiKey: 'ssk_live_abc123',
      environment: 'https://api.staging.vectros.ai',
    });
    const r = await tool.handler({}, {});
    assert.ok(!r.isError);
    const body = parsedText(r) as Record<string, unknown>;
    assert.equal(body.mcpServerVersion, 'dev', 'client-derived value wins over a spoofed backend field');
    assert.equal(body.sdkVersion, 'dev', 'client-derived value wins over a spoofed backend field');
  } finally {
    f.restore();
  }
});

test('current_identity returns isError on non-2xx ping (auth failure)', async () => {
  const f = stubFetch({ status: 401, body: 'Unauthorized' });
  try {
    const tool = currentIdentity({
      client: {} as never,
      log,
      apiKey: 'ssk_live_revoked',
      environment: 'https://api.staging.vectros.ai',
    });
    const r = await tool.handler({}, {});
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /401/);
  } finally {
    f.restore();
  }
});

test('current_identity silently degrades on non-JSON ping body', async () => {
  const f = stubFetch({ status: 200, body: 'pong (legacy plain-text)' });
  try {
    const tool = currentIdentity({
      client: {} as never,
      log,
      apiKey: 'sk_live_root',
      environment: 'https://api.vectros.ai',
    });
    const r = await tool.handler({}, {});
    assert.ok(!r.isError, 'non-JSON body must NOT surface as tool error');
    const body = parsedText(r) as Record<string, unknown>;
    assert.equal(body.environment, 'production', 'derived from api.vectros.ai URL');
    assert.equal(body.principalType, 'root_key', 'derived from sk_ prefix');
    assert.equal(body.status, 'ok');
  } finally {
    f.restore();
  }
});

test('current_identity derives principalType correctly for each key prefix', async () => {
  const f = stubFetch({ status: 200, body: '' });
  try {
    for (const [key, expected] of [
      ['sk_live_root', 'root_key'],
      ['ssk_live_scoped', 'scoped_key'],
      ['st_live_token', 'token'],
      ['unknown_prefix', undefined],
    ] as const) {
      const tool = currentIdentity({
        client: {} as never,
        log,
        apiKey: key,
        environment: 'https://api.staging.vectros.ai',
      });
      const r = await tool.handler({}, {});
      const body = parsedText(r) as Record<string, unknown>;
      assert.equal(body.principalType, expected, `key=${key}`);
    }
  } finally {
    f.restore();
  }
});

test('current_identity surfaces fetch network failure as tool error', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('ECONNREFUSED');
  };
  try {
    const tool = currentIdentity({
      client: {} as never,
      log,
      apiKey: 'ssk_live_x',
      environment: 'https://api.staging.vectros.ai',
    });
    const r = await tool.handler({}, {});
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /ECONNREFUSED/);
  } finally {
    globalThis.fetch = original;
  }
});

// ============================================================================
// document_ingest
//
// Two modes: text (inline ingestDocument) + filePath (3-step upload).
// HTTP transport rejects filePath mode (locked v0.2 design).
// ============================================================================

test('document_ingest text mode calls ingestDocument with correct args + defaults', async () => {
  const s = spy();
  const client = {
    documents: {
      ingestDocument: async (args: unknown) => {
        s.record('ingestDocument', args);
        return { id: 'doc_new', title: 'T', status: 'ACTIVE', indexStatus: 'PENDING_INDEX' };
      },
    },
  } as never;
  const tool = documentIngest({ client, log });
  const r = await tool.handler({ title: 'My Doc', text: 'Hello world.' }, {});
  assert.ok(!r.isError);
  assert.equal(s.calls.length, 1);
  // The request body nests under `body` (SDK 0.31 un-inlined it when `?upsert` was added).
  const a = (s.calls[0].args as { body: Record<string, unknown> }).body;
  assert.equal(a.title, 'My Doc');
  assert.equal(a.text, 'Hello world.');
  assert.equal(a.indexMode, 'HYBRID', 'default indexMode is HYBRID');
  assert.equal(a.storeText, undefined, 'storeText is not part of the text-ingest contract — never forwarded');
});

test('document_ingest text mode passes through indexMode + ownership + payload/schemaId/externalId', async () => {
  const s = spy();
  const client = {
    documents: {
      ingestDocument: async (args: unknown) => {
        s.record('ingestDocument', args);
        return { id: 'doc_new' };
      },
    },
  } as never;
  const tool = documentIngest({ client, log });
  await tool.handler(
    {
      title: 'X',
      text: 'body',
      indexMode: 'SEMANTIC',
      folderId: 'fld_1',
      payload: { source: 'crawl' },
      schemaId: 'sch_1',
      externalId: 'ext-1',
      userId: 'usr_1',
      scopes: ['org:org_1'],
    },
    {},
  );
  const a = (s.calls[0].args as { body: Record<string, unknown> }).body;
  assert.equal(a.indexMode, 'SEMANTIC');
  assert.equal(a.storeText, undefined, 'storeText is never on the text-ingest wire (no storeText field on that contract)');
  assert.equal(a.folderId, 'fld_1');
  assert.deepEqual(a.payload, { source: 'crawl' });
  assert.equal(a.schemaId, 'sch_1');
  assert.equal(a.externalId, 'ext-1');
  assert.equal(a.userId, 'usr_1');
  assert.deepEqual(a.scopes, ['org:org_1']);
  // The dead `metadata` field is gone — nothing named `metadata` reaches the SDK.
  assert.equal(a.metadata, undefined, 'no stale metadata key on the wire');
});

// storeText is a FILE-mode retention knob; the text-ingest path has no such field
// (a text body is always retained). Passing it with `text` must be REJECTED, not
// accepted-and-silently-ignored — silently dropping it misleads a caller who passes
// storeText:false expecting a discard the text contract can never honor.
test('document_ingest text mode REJECTS storeText instead of silently ignoring it', async () => {
  const s = spy();
  const client = {
    documents: {
      ingestDocument: async (args: unknown) => {
        s.record('ingestDocument', args);
        return { id: 'doc_new' };
      },
    },
  } as never;
  const tool = documentIngest({ client, log });
  for (const storeText of [false, true]) {
    const r = await tool.handler({ title: 'X', text: 'body', storeText }, {});
    assert.equal(r.isError, true, `storeText:${storeText} with text must be an error`);
    assert.match(r.content[0].text, /storeText.*not supported with.*text/i);
  }
  // The SDK was never called — the request is refused before any ingest.
  assert.equal(s.calls.length, 0, 'no ingestDocument call on a rejected request');
});

test('document_ingest text mode passes upsert as the top-level request flag (re-sync primitive)', async () => {
  const s = spy();
  const client = {
    documents: {
      ingestDocument: async (args: unknown) => {
        s.record('ingestDocument', args);
        return { id: 'doc1', created: false };
      },
    },
  } as never;
  const tool = documentIngest({ client, log });
  await tool.handler({ title: 'T', text: 'edited body', externalId: 'ext-1', schemaId: 'sch_1', upsert: true }, {});
  // upsert rides at the request top level (NOT inside body — the SDK un-inlined it as a query param).
  const req = s.calls[0].args as { upsert?: boolean; body: Record<string, unknown> };
  assert.equal(req.upsert, true, 'upsert forwarded at the top level');
  assert.equal(req.body.text, 'edited body');
  assert.equal(req.body.externalId, 'ext-1');
  assert.equal(req.body.schemaId, 'sch_1', 'schemaId re-supplied so externalId resolves in the typed namespace');
});

// The platform refuses an externalId that arrives without a schemaId (400) unless the request also
// carries `confirmUntyped`. The tool offers it as an explicit opt-in and never sets it on the caller's
// behalf: the guard exists to catch an agent that forgot `schemaId`, so the agent has to say it means
// untyped. It is a query parameter on the wire, so it rides beside `upsert`, never inside the body.
test('document_ingest text mode forwards confirmUntyped as a top-level request flag, not in the body', async () => {
  const s = spy();
  const client = {
    documents: {
      ingestDocument: async (args: unknown) => {
        s.record('ingestDocument', args);
        return { id: 'doc_new', created: true };
      },
    },
  } as never;
  const tool = documentIngest({ client, log });
  await tool.handler({ title: 'T', text: 'body', externalId: 'ext-1', confirmUntyped: true }, {});
  const req = s.calls[0].args as { confirmUntyped?: boolean; body: Record<string, unknown> };
  assert.equal(req.confirmUntyped, true, 'confirmUntyped forwarded at the top level');
  assert.equal(req.body.confirmUntyped, undefined, 'never inside the JSON body');
  assert.equal(req.body.externalId, 'ext-1');
  assert.equal(req.body.schemaId, undefined, 'the untyped call names no schema');
});

test('document_ingest text mode sends no confirmUntyped unless the caller asked for it', async () => {
  const s = spy();
  const client = {
    documents: {
      ingestDocument: async (args: unknown) => {
        s.record('ingestDocument', args);
        return { id: 'doc_new', created: true };
      },
    },
  } as never;
  const tool = documentIngest({ client, log });
  // An externalId with no schemaId and no opt-in: the tool must NOT quietly confirm it, so the
  // platform's own refusal reaches the agent instead of a forgotten schemaId becoming an untyped copy.
  await tool.handler({ title: 'T', text: 'body', externalId: 'ext-1' }, {});
  await tool.handler({ title: 'T2', text: 'body', externalId: 'ext-2', schemaId: 'sch_1' }, {});
  const reqs = s.calls.map((c) => c.args as { confirmUntyped?: boolean });
  assert.equal(reqs[0].confirmUntyped, undefined, 'not defaulted on when externalId lacks a schemaId');
  assert.equal(reqs[1].confirmUntyped, undefined, 'not sent on a typed create');
});

test('document_ingest text mode forwards upsert and confirmUntyped together (the untyped re-sync)', async () => {
  const s = spy();
  const client = {
    documents: {
      ingestDocument: async (args: unknown) => {
        s.record('ingestDocument', args);
        return { id: 'doc1', created: false };
      },
    },
  } as never;
  const tool = documentIngest({ client, log });
  await tool.handler({ title: 'T', text: 'edited', externalId: 'ext-9', upsert: true, confirmUntyped: true }, {});
  const req = s.calls[0].args as { upsert?: boolean; confirmUntyped?: boolean; body: Record<string, unknown> };
  assert.equal(req.upsert, true, 'upsert still forwarded');
  assert.equal(req.confirmUntyped, true, 'and so is confirmUntyped, neither overwriting the other');
  assert.equal(req.body.schemaId, undefined, 'the untyped namespace is targeted');
});

test('document_ingest forwards an explicit confirmUntyped:false unchanged, not coerced or dropped', async () => {
  const s = spy();
  const client = {
    documents: {
      ingestDocument: async (args: unknown) => {
        s.record('ingestDocument', args);
        return { id: 'doc1', created: true };
      },
    },
  } as never;
  const tool = documentIngest({ client, log });
  await tool.handler({ title: 'T', text: 'body', externalId: 'ext-1', confirmUntyped: false }, {});
  assert.equal((s.calls[0].args as { confirmUntyped?: boolean }).confirmUntyped, false);
});

test('document_ingest file mode forwards confirmUntyped to uploadDocument', async () => {
  const s = spy();
  const client = {
    documents: {
      uploadDocument: async (args: unknown) => {
        s.record('uploadDocument', args);
        return { id: 'doc1', uploadUrl: 'https://x/y', created: true };
      },
    },
  } as never;
  const tmp = join(tmpdir(), `mcp-untyped-${process.pid}.txt`);
  await writeFile(tmp, 'file bytes');
  try {
    const tool = documentIngest({ client, log, ingestRoot: tmpdir() });
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: true, status: 200, text: async () => '' })) as never;
    try {
      await tool.handler({ title: 'F', filePath: basename(tmp), externalId: 'ext-3', confirmUntyped: true }, {});
      await tool.handler({ title: 'F2', filePath: basename(tmp), externalId: 'ext-4' }, {});
    } finally {
      globalThis.fetch = origFetch;
    }
    const reqs = s.calls
      .filter((c) => c.method === 'uploadDocument')
      .map((c) => c.args as { confirmUntyped?: boolean; externalId?: string });
    assert.equal(reqs.length, 2);
    assert.equal(reqs[0].confirmUntyped, true, 'opt-in forwarded on the file path');
    assert.equal(reqs[0].externalId, 'ext-3', 'and the externalId it confirms for travels with it');
    assert.equal(reqs[1].confirmUntyped, undefined, 'not defaulted on when omitted');
  } finally {
    await unlink(tmp);
  }
});

test('document_ingest file mode passes upsert to uploadDocument', async () => {
  const s = spy();
  const client = {
    documents: {
      uploadDocument: async (args: unknown) => {
        s.record('uploadDocument', args);
        return { id: 'doc1', uploadUrl: 'https://x/y', created: false };
      },
    },
  } as never;
  const tmp = join(tmpdir(), `mcp-upsert-${process.pid}.txt`);
  await writeFile(tmp, 'file bytes');
  try {
    const tool = documentIngest({ client, log, ingestRoot: tmpdir() });
    // PUT to the presigned URL is stubbed by the global fetch mock in this suite's setup.
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: true, status: 200, text: async () => '' })) as never;
    try {
      await tool.handler({ title: 'F', filePath: basename(tmp), externalId: 'ext-2', upsert: true }, {});
    } finally {
      globalThis.fetch = origFetch;
    }
    const req = s.calls.find((c) => c.method === 'uploadDocument')!.args as { upsert?: boolean };
    assert.equal(req.upsert, true, 'upsert forwarded to uploadDocument (file-mode re-sync)');
  } finally {
    await unlink(tmp);
  }
});

test('document_ingest file mode forwards storeText (explicit false) and defaults it to true', async () => {
  const s = spy();
  const client = {
    documents: {
      uploadDocument: async (args: unknown) => {
        s.record('uploadDocument', args);
        return { id: 'doc1', uploadUrl: 'https://x/y', created: true };
      },
    },
  } as never;
  const tmp = join(tmpdir(), `mcp-storetext-${process.pid}.txt`);
  await writeFile(tmp, 'file bytes');
  try {
    const tool = documentIngest({ client, log, ingestRoot: tmpdir() });
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: true, status: 200, text: async () => '' })) as never;
    try {
      await tool.handler({ title: 'F', filePath: basename(tmp), storeText: false }, {});
      await tool.handler({ title: 'F2', filePath: basename(tmp) }, {});
    } finally {
      globalThis.fetch = origFetch;
    }
    const reqs = s.calls.filter((c) => c.method === 'uploadDocument').map((c) => c.args as { storeText?: boolean });
    assert.equal(reqs.length, 2);
    assert.equal(reqs[0].storeText, false, 'explicit storeText:false forwarded on the file path');
    assert.equal(reqs[1].storeText, true, 'storeText defaults to true when omitted');
  } finally {
    await unlink(tmp);
  }
});

test('document_ingest file mode forwards ocr, and leaves it out when the caller does', async () => {
  const s = spy();
  const client = {
    documents: {
      uploadDocument: async (args: unknown) => {
        s.record('uploadDocument', args);
        return { id: 'doc1', uploadUrl: 'https://x/y', created: true };
      },
    },
  } as never;
  const tmp = join(tmpdir(), `mcp-ocr-${process.pid}.pdf`);
  await writeFile(tmp, 'file bytes');
  try {
    const tool = documentIngest({ client, log, ingestRoot: tmpdir() });
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: true, status: 200, text: async () => '' })) as never;
    try {
      for (const ocr of ['on', 'off', undefined]) await tool.handler({ title: 'F', filePath: basename(tmp), ocr }, {});
    } finally {
      globalThis.fetch = origFetch;
    }
    const sent = s.calls.filter((c) => c.method === 'uploadDocument').map((c) => (c.args as { ocr?: string }).ocr);
    assert.deepEqual(sent, ['on', 'off', undefined], 'an omitted ocr leaves the choice to the type and the API');
  } finally {
    await unlink(tmp);
  }
});

test('document_ingest says that a re-upload keeps the stored ocr and storeText, only when one was passed', async () => {
  let created = false;
  const client = { documents: { uploadDocument: async () => ({ id: 'doc1', uploadUrl: 'https://x/y', created }) } } as never;
  const tmp = join(tmpdir(), `mcp-ocr-note-${process.pid}.pdf`);
  await writeFile(tmp, 'file bytes');
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: true, status: 200, text: async () => '' })) as never;
  try {
    const tool = documentIngest({ client, log, ingestRoot: tmpdir() });
    const note = async (extra: Record<string, unknown>) =>
      JSON.parse((await tool.handler({ title: 'F', filePath: basename(tmp), ...extra }, {})).content[0].text)._note as string;
    assert.match(await note({ ocr: 'off' }), /were not applied/);
    assert.match(await note({ storeText: false }), /were not applied/);
    assert.doesNotMatch(await note({}), /were not applied/);
    created = true;
    assert.doesNotMatch(await note({ ocr: 'off' }), /were not applied/, 'a new document takes the choice');
  } finally {
    globalThis.fetch = origFetch;
    await unlink(tmp);
  }
});

test('document_ingest text mode REJECTS ocr and calls nothing', async () => {
  const s = spy();
  const client = { documents: { ingestDocument: async (args: unknown) => (s.record('ingestDocument', args), { id: 'doc1' }) } } as never;
  const tool = documentIngest({ client, log });
  for (const ocr of ['on', 'off']) {
    const r = await tool.handler({ title: 'X', text: 'body', ocr }, {});
    assert.equal(r.isError, true, `ocr:${ocr} with text must be an error`);
    assert.match(r.content[0].text, /ocr.*not supported with.*text/i);
  }
  assert.equal(s.calls.length, 0);
});

test('document_ingest rejects when neither text nor filePath given', async () => {
  const tool = documentIngest({ client: {} as never, log });
  const r = await tool.handler({ title: 'X' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Either `text`.*or `filePath`/);
});

test('document_ingest rejects when BOTH text and filePath given', async () => {
  const tool = documentIngest({ client: {} as never, log });
  const r = await tool.handler({ title: 'X', text: 'body', filePath: '/tmp/foo' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /mutually exclusive/);
});

test('document_ingest rejects filePath on HTTP transport with actionable message', async () => {
  const tool = documentIngest({
    client: {} as never,
    log,
    transport: 'http',
  });
  const r = await tool.handler({ title: 'X', filePath: '/tmp/foo.pdf' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /filePath mode is not supported on HTTP transport/);
  assert.match(r.content[0].text, /text.*mode|uploadDocument/, 'mentions workaround');
});

test('document_ingest file mode (first-time, created:true) reads + uploads + returns indexStatus PENDING_INDEX', async () => {
  // Real temp file for the fs.readFile path.
  const tmpFile = join(tmpdir(), `mcp-ingest-test-${process.pid}.txt`);
  await writeFile(tmpFile, 'file body bytes');

  const sdkCalls: Array<{ method: string; args: unknown }> = [];
  const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
  const originalFetch = globalThis.fetch;
  // @ts-expect-error — test override.
  globalThis.fetch = async (input: string, init?: RequestInit) => {
    fetchCalls.push({ url: String(input), init });
    return { ok: true, status: 200, statusText: 'OK', text: async () => '' } as Response;
  };

  try {
    const client = {
      documents: {
        uploadDocument: async (args: unknown) => {
          sdkCalls.push({ method: 'uploadDocument', args });
          return {
            id: 'doc_uploaded',
            created: true,
            uploadUrl: 'https://s3.example/presigned?sig=x',
            expiresAt: '2026-01-01T00:00:00Z',
            status: 'ACTIVE',
            indexStatus: 'PENDING_UPLOAD',
          };
        },
      },
    } as never;
    const tool = documentIngest({ client, log, transport: 'stdio', ingestRoot: tmpdir() });
    const r = await tool.handler({ title: 'My File', filePath: tmpFile }, {});
    assert.ok(!r.isError, `must not error: ${JSON.stringify(r)}`);

    // SDK call: uploadDocument with inferred fileName + fileType + default indexMode.
    assert.equal(sdkCalls.length, 1);
    const a = sdkCalls[0].args as Record<string, unknown>;
    assert.equal(a.fileName, basename(tmpFile));
    assert.equal(a.fileType, 'text/plain', 'inferred .txt → text/plain');
    assert.equal(a.indexMode, 'HYBRID');

    // PUT fetch: presigned URL, no Authorization header.
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'https://s3.example/presigned?sig=x');
    assert.equal(fetchCalls[0].init?.method, 'PUT');
    const headers = fetchCalls[0].init?.headers as Record<string, string>;
    assert.equal(headers['Content-Type'], 'text/plain');
    assert.equal(headers.Authorization, undefined, 'no auth on presigned PUT');
    // The response names no required header, so none beyond Content-Type is sent.
    assert.deepEqual(headers, { 'Content-Type': 'text/plain' });

    // Response surfaces indexStatus PENDING_INDEX (the stale pre-PUT
    // PENDING_UPLOAD overridden) + the first-time polling note; lifecycle status untouched.
    const body = parsedText(r) as Record<string, unknown>;
    assert.equal(body.id, 'doc_uploaded');
    assert.equal(body.indexStatus, 'PENDING_INDEX');
    assert.equal(body.status, 'ACTIVE', 'lifecycle status passes through, not clobbered');
    assert.match(String(body._note), /Poll document_get\(id\) until indexStatus is INDEXED, /);
    assert.match(String(body._note), /SKIPPED \(no indexable text; see extraction\.outcome\)/,
      'a file with no extractable text ends SKIPPED, never INDEXED, so the note must name it as terminal');
    assert.doesNotMatch(String(body._note), /fileItemId/, 'first-time ingest note has no replacement caveat');
  } finally {
    globalThis.fetch = originalFetch;
    await unlink(tmpFile).catch(() => {});
  }
});

test('document_ingest file mode (replacement, created:false) warns to watch fileItemId, not indexStatus', async () => {
  // A re-upload under an existing externalId (upsert:true) — the SDK reports created:false.
  const tmpFile = join(tmpdir(), `mcp-ingest-replace-test-${process.pid}.txt`);
  await writeFile(tmpFile, 'replacement file body bytes');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    ({ ok: true, status: 200, statusText: 'OK', text: async () => '' }) as Response;

  try {
    const client = {
      documents: {
        uploadDocument: async () => ({
          id: 'doc_existing',
          created: false,
          uploadUrl: 'https://s3.example/presigned?sig=y',
          status: 'ACTIVE',
          indexStatus: 'INDEXED', // stale — still the PREVIOUS file's state
        }),
      },
    } as never;
    const tool = documentIngest({ client, log, transport: 'stdio', ingestRoot: tmpdir() });
    const r = await tool.handler(
      { title: 'My File', filePath: tmpFile, externalId: 'ext-1', upsert: true },
      {},
    );
    assert.ok(!r.isError, `must not error: ${JSON.stringify(r)}`);

    const body = parsedText(r) as Record<string, unknown>;
    assert.equal(body.id, 'doc_existing');
    assert.equal(body.indexStatus, 'PENDING_INDEX', 'still overridden to the post-upload processing state');
    assert.doesNotMatch(
      String(body._note),
      /Poll document_get\(id\) until indexStatus is INDEXED, /,
      'replacement note does not repeat the misleading indexStatus-only guidance',
    );
    assert.match(String(body._note), /fileItemId/, 'replacement note points at fileItemId as the adoption signal');
    assert.match(String(body._note), /downloadExpires/, 'replacement note warns about stale download URLs');
    for (const text of [String(body._note), tool.description]) {
      assert.match(text, /until `?extraction`? is present/, 'adopted is not finished: wait for extraction');
      assert.match(text, /FAILED before th/, 'FAILED ends the wait unless it was there before');
      assert.match(text, /`?indexFailure\.code`? SUBSCRIPTION_LIMIT_EXCEEDED/, 'a refused file is named');
    }
  } finally {
    globalThis.fetch = originalFetch;
    await unlink(tmpFile).catch(() => {});
  }
});

test('document_ingest file mode sends the header the upload response requires on the PUT', async () => {
  // The presigned URL's signature can cover a conditional-write header; a PUT without it is
  // rejected by S3. The header name and value come from the response, never a fixed name.
  const tmpFile = join(tmpdir(), `mcp-ingest-header-test-${process.pid}.txt`);
  await writeFile(tmpFile, 'file body bytes');

  const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
  const originalFetch = globalThis.fetch;
  // @ts-expect-error — test override.
  globalThis.fetch = async (input: string, init?: RequestInit) => {
    fetchCalls.push({ url: String(input), init });
    return { ok: true, status: 200, statusText: 'OK', text: async () => '' } as Response;
  };

  try {
    const client = {
      documents: {
        uploadDocument: async () => ({
          id: 'doc_uploaded',
          uploadUrl: 'https://s3.example/presigned?sig=x',
          requiredHeaderName: 'If-None-Match',
          requiredHeaderValue: '*',
        }),
      },
    } as never;
    const tool = documentIngest({ client, log, transport: 'stdio', ingestRoot: tmpdir() });
    const r = await tool.handler({ title: 'My File', filePath: tmpFile }, {});
    assert.ok(!r.isError, `must not error: ${JSON.stringify(r)}`);

    assert.equal(fetchCalls.length, 1);
    assert.deepEqual(fetchCalls[0].init?.headers, {
      'Content-Type': 'text/plain',
      'If-None-Match': '*',
    });
  } finally {
    globalThis.fetch = originalFetch;
    await unlink(tmpFile).catch(() => {});
  }
});

test('presignedUploadHeaders reads the header from the response and sends none when it is absent', () => {
  assert.deepEqual(
    presignedUploadHeaders({ requiredHeaderName: 'If-Match', requiredHeaderValue: '"etag-1"' }),
    { 'If-Match': '"etag-1"' },
  );
  assert.deepEqual(presignedUploadHeaders({ uploadUrl: 'https://x/y' }), {});
  assert.deepEqual(presignedUploadHeaders({ requiredHeaderName: '', requiredHeaderValue: '*' }), {});
  assert.deepEqual(presignedUploadHeaders({ requiredHeaderName: 42, requiredHeaderValue: '*' }), {});
  assert.deepEqual(presignedUploadHeaders({ requiredHeaderName: 'If-None-Match' }), {});
  assert.deepEqual(presignedUploadHeaders(undefined), {});
  assert.deepEqual(presignedUploadHeaders(null), {});
});

test('presignedUploadHeaders prefers the requiredHeaders map, and falls back to the single pair', () => {
  assert.deepEqual(
    presignedUploadHeaders({
      requiredHeaders: { 'Content-Type': 'image/png', 'If-None-Match': '*' },
      requiredHeaderName: 'If-None-Match',
      requiredHeaderValue: '*',
    }),
    { 'Content-Type': 'image/png', 'If-None-Match': '*' },
  );
  assert.deepEqual(presignedUploadHeaders({ requiredHeaders: {}, requiredHeaderName: 'If-None-Match', requiredHeaderValue: '*' }), { 'If-None-Match': '*' });
  assert.deepEqual(presignedUploadHeaders({ requiredHeaders: { a: 1, '': 'x' } }), {}, 'non-string values and empty names are dropped');
});

test('presignedPutHeaders sends the signed Content-Type, never a second spelling of it', () => {
  assert.deepEqual(presignedPutHeaders({ requiredHeaders: { 'content-type': 'image/png', 'If-None-Match': '*' } }, 'application/octet-stream'), {
    'content-type': 'image/png',
    'If-None-Match': '*',
  });
  assert.deepEqual(presignedPutHeaders({ requiredHeaderName: 'If-None-Match', requiredHeaderValue: '*' }, 'text/plain'), {
    'Content-Type': 'text/plain',
    'If-None-Match': '*',
  });
  assert.deepEqual(presignedPutHeaders({}, 'text/plain'), { 'Content-Type': 'text/plain' });
  // a map that names no Content-Type keeps fileType's
  assert.deepEqual(presignedPutHeaders({ requiredHeaders: { 'If-None-Match': '*' } }, 'text/plain'), {
    'Content-Type': 'text/plain',
    'If-None-Match': '*',
  });
});

test('document_ingest file mode sends size (the exact byte length) and PUTs with the response\'s requiredHeaders', async () => {
  const tmpFile = join(tmpdir(), `mcp-size-${process.pid}.bin`);
  const bytes = Buffer.from('héllo bytes');
  await writeFile(tmpFile, bytes);
  const fetchCalls: Array<{ init?: RequestInit }> = [];
  const originalFetch = globalThis.fetch;
  // @ts-expect-error — test override.
  globalThis.fetch = async (_input: string, init?: RequestInit) => {
    fetchCalls.push({ init });
    return { ok: true, status: 200, statusText: 'OK', text: async () => '' } as Response;
  };
  let sent: Record<string, unknown> | undefined;
  try {
    const client = {
      documents: {
        uploadDocument: async (args: Record<string, unknown>) => {
          sent = args;
          return {
            id: 'doc_bound',
            uploadUrl: 'https://s3.example/presigned?sig=x',
            requiredHeaders: { 'Content-Type': 'application/x-stored-form', 'If-None-Match': '*' },
            requiredHeaderName: 'If-None-Match',
            requiredHeaderValue: '*',
          };
        },
      },
    } as never;
    const tool = documentIngest({ client, log, transport: 'stdio', ingestRoot: tmpdir() });
    const r = await tool.handler({ title: 'Bound', filePath: basename(tmpFile) }, {});
    assert.ok(!r.isError, JSON.stringify(r));
    assert.equal(sent?.size, bytes.length, 'size is the byte length, not the character count');
    assert.deepEqual(fetchCalls[0].init?.headers, { 'Content-Type': 'application/x-stored-form', 'If-None-Match': '*' });
  } finally {
    globalThis.fetch = originalFetch;
    await unlink(tmpFile).catch(() => {});
  }
});

test('document_ingest file mode refuses an empty file before creating a document (the upload needs a size of at least 1)', async () => {
  const tmpFile = join(tmpdir(), `mcp-empty-${process.pid}.txt`);
  await writeFile(tmpFile, '');
  const originalFetch = globalThis.fetch;
  let fetched = false;
  globalThis.fetch = async () => ((fetched = true), { ok: true, status: 200, statusText: 'OK', text: async () => '' }) as Response;
  let initCalled = false;
  try {
    const client = {
      documents: {
        uploadDocument: async () => ((initCalled = true), { id: 'doc_e', uploadUrl: 'https://s3.example/p' }),
      },
    } as never;
    const r = await documentIngest({ client, log, transport: 'stdio', ingestRoot: tmpdir() }).handler({ title: 'E', filePath: basename(tmpFile) }, {});
    assert.equal(r.isError, true, JSON.stringify(r));
    assert.match(JSON.stringify(r.content), /empty \(0 bytes\)/);
    assert.equal(initCalled, false, 'no upload init: no document is created');
    assert.equal(fetched, false, 'nothing is PUT');
  } finally {
    globalThis.fetch = originalFetch;
    await unlink(tmpFile).catch(() => {});
  }
});

test('document_ingest file mode infers MIME from extension', async () => {
  const tmpPdf = join(tmpdir(), `mcp-test-${process.pid}.pdf`);
  await writeFile(tmpPdf, Buffer.from('%PDF-1.4'));

  let capturedFileType: string | undefined;
  const client = {
    documents: {
      uploadDocument: async (args: unknown) => {
        capturedFileType = (args as { fileType?: string }).fileType;
        return { id: 'd', uploadUrl: 'https://x/y' };
      },
    },
  } as never;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '' }) as Response;

  try {
    const tool = documentIngest({ client, log, transport: 'stdio', ingestRoot: tmpdir() });
    await tool.handler({ title: 'X', filePath: tmpPdf }, {});
    assert.equal(capturedFileType, 'application/pdf', '.pdf → application/pdf');
  } finally {
    globalThis.fetch = originalFetch;
    await unlink(tmpPdf).catch(() => {});
  }
});

test('document_ingest infers the media type of office, open-document, mail, media and archive files', () => {
  const cases: Array<[string, string]> = [
    ['a.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['a.XLS', 'application/vnd.ms-excel'],
    ['deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['a.ppt', 'application/vnd.ms-powerpoint'],
    ['a.odt', 'application/vnd.oasis.opendocument.text'],
    ['a.ods', 'application/vnd.oasis.opendocument.spreadsheet'],
    ['a.odp', 'application/vnd.oasis.opendocument.presentation'],
    ['book.epub', 'application/epub+zip'],
    ['mail.eml', 'message/rfc822'],
    ['mail.msg', 'application/vnd.ms-outlook'],
    ['feed.xml', 'application/xml'],
    ['conf.yaml', 'application/yaml'],
    ['conf.yml', 'application/yaml'],
    ['rows.tsv', 'text/tab-separated-values'],
    ['photo.jpg', 'image/jpeg'],
    ['song.mp3', 'audio/mpeg'],
    ['clip.mp4', 'video/mp4'],
    ['bundle.zip', 'application/zip'],
    ['noextension', 'application/octet-stream'],
    ['a.unknownext', 'application/octet-stream'],
  ];
  for (const [name, expected] of cases) {
    assert.equal(inferMimeType(join(tmpdir(), name)), expected, name);
  }
});

test('document_ingest file mode honors explicit fileType override', async () => {
  const tmpFile = join(tmpdir(), `mcp-test-${process.pid}.bin`);
  await writeFile(tmpFile, Buffer.from([0, 1, 2]));

  let capturedFileType: string | undefined;
  const client = {
    documents: {
      uploadDocument: async (args: unknown) => {
        capturedFileType = (args as { fileType?: string }).fileType;
        return { id: 'd', uploadUrl: 'https://x/y' };
      },
    },
  } as never;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '' }) as Response;

  try {
    const tool = documentIngest({ client, log, transport: 'stdio', ingestRoot: tmpdir() });
    await tool.handler(
      { title: 'X', filePath: tmpFile, fileType: 'application/x-custom' },
      {},
    );
    assert.equal(capturedFileType, 'application/x-custom', 'explicit override beats inference');
  } finally {
    globalThis.fetch = originalFetch;
    await unlink(tmpFile).catch(() => {});
  }
});

test('document_ingest file mode returns isError if filePath does not exist', async () => {
  const tool = documentIngest({
    client: {} as never,
    log,
    transport: 'stdio',
  });
  const r = await tool.handler(
    { title: 'X', filePath: '/tmp/this-file-definitely-does-not-exist-' + Date.now() },
    {},
  );
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Cannot read filePath/);
});

test('document_ingest file mode returns isError when presigned PUT fails', async () => {
  const tmpFile = join(tmpdir(), `mcp-test-${process.pid}-put-fail.txt`);
  await writeFile(tmpFile, 'body');

  const client = {
    documents: {
      uploadDocument: async () => ({ id: 'd', uploadUrl: 'https://x/y' }),
    },
  } as never;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 403,
    statusText: 'Forbidden',
    text: async () => 'Signature mismatch',
  }) as Response;

  try {
    const tool = documentIngest({ client, log, transport: 'stdio', ingestRoot: tmpdir() });
    const r = await tool.handler({ title: 'X', filePath: tmpFile }, {});
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /403/);
    assert.match(r.content[0].text, /upload did not complete/);
  } finally {
    globalThis.fetch = originalFetch;
    await unlink(tmpFile).catch(() => {});
  }
});

test('document_ingest file mode returns isError on malformed uploadDocument response', async () => {
  const tmpFile = join(tmpdir(), `mcp-test-${process.pid}-malformed.txt`);
  await writeFile(tmpFile, 'body');

  const client = {
    documents: {
      // Missing uploadUrl + id — caught by the structured-response check.
      uploadDocument: async () => ({ expiresAt: 'ts' }),
    },
  } as never;

  try {
    const tool = documentIngest({ client, log, transport: 'stdio', ingestRoot: tmpdir() });
    const r = await tool.handler({ title: 'X', filePath: tmpFile }, {});
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /missing uploadUrl or id/);
  } finally {
    await unlink(tmpFile).catch(() => {});
  }
});

test('document_ingest surfaces ingestDocument SDK errors as tool error', async () => {
  const client = {
    documents: {
      ingestDocument: async () => {
        const e = new Error('quota exceeded') as Error & { statusCode: number };
        e.statusCode = 429;
        throw e;
      },
    },
  } as never;
  const tool = documentIngest({ client, log });
  const r = await tool.handler({ title: 'X', text: 'body' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /429/);
});

// ============================================================================
// document_update — RFC-7386 merge-patch + optimistic concurrency
// ============================================================================

test('document_update sends fields as the merge-patch payload (no read-modify-write, title omitted)', async () => {
  const s = spy();
  const client = {
    documents: {
      // getDocument must NOT be called — PATCH merges + preserves server-side.
      getDocument: async (args: unknown) => {
        s.record('getDocument', args);
        return {};
      },
      patchDocument: async (args: unknown) => {
        s.record('patchDocument', args);
        return { id: 'doc1', version: 8 };
      },
    },
  } as never;
  const tool = documentUpdate({ client, log });
  // Only patch payload fields; title omitted → preserved server-side (not carried forward by us).
  const r = await tool.handler({ documentId: 'doc1', fields: { b: 99, c: 3 } }, {});
  assert.ok(!r.isError);
  assert.equal(s.calls.find((c) => c.method === 'getDocument'), undefined, 'no read-modify-write');
  // patchDocument has its own dedicated request schema (every field but `id` optional) —
  // the patch fields ride flat on the request, not nested under a `body` key.
  const upd = s.calls.find((c) => c.method === 'patchDocument')!.args as
    { id: string; payload?: Record<string, unknown>; title?: string; expectedVersion?: number };
  assert.equal(upd.id, 'doc1');
  assert.deepEqual(upd.payload, { b: 99, c: 3 }, 'fields sent verbatim for the server to deep-merge');
  assert.equal(upd.title, undefined, 'title omitted when not changing it (server preserves)');
  assert.equal(upd.expectedVersion, undefined, 'no version pin when the caller omits expectedVersion');
});

test('document_update forwards title/folderId/ownership; omits payload when no fields given', async () => {
  const s = spy();
  const client = {
    documents: {
      patchDocument: async (args: unknown) => {
        s.record('patchDocument', args);
        return { id: 'doc1', version: 3 };
      },
    },
  } as never;
  const tool = documentUpdate({ client, log });
  const r = await tool.handler(
    { documentId: 'doc1', title: 'New Title', folderId: 'fld_new', storeText: true, userId: 'u9', scopes: ['org:o9', 'client:c9'] },
    {},
  );
  assert.ok(!r.isError);
  const upd = s.calls[0].args as Record<string, unknown>;
  assert.equal(upd.title, 'New Title');
  assert.equal(upd.folderId, 'fld_new');
  assert.equal(upd.storeText, undefined,
    'storeText is immutable (fixed at ingest) — never forwarded on update, even if supplied');
  assert.equal(upd.userId, 'u9', 'ownership reassignment forwarded');
  assert.deepEqual(upd.scopes, ['org:o9', 'client:c9']);
  assert.equal(upd.payload, undefined, 'no fields → payload omitted (preserved, not wiped)');
});

test('document_update forwards text (in-place body re-index) and omits it when absent', async () => {
  const s = spy();
  const client = {
    documents: {
      patchDocument: async (args: unknown) => {
        s.record('patchDocument', args);
        return { id: 'doc1', version: 5 };
      },
    },
  } as never;
  const tool = documentUpdate({ client, log });
  await tool.handler({ documentId: 'doc1', text: 'freshly edited body' }, {});
  const withText = s.calls[0].args as Record<string, unknown>;
  assert.equal(withText.text, 'freshly edited body', 'text forwarded to re-ingest the body');

  await tool.handler({ documentId: 'doc1', fields: { a: 1 } }, {});
  const noText = s.calls[1].args as Record<string, unknown>;
  assert.equal(noText.text, undefined, 'text omitted when not supplied (stored text preserved)');
});

test('document_update forwards a null payload field (merge-patch key deletion)', async () => {
  const s = spy();
  const client = {
    documents: {
      patchDocument: async (args: unknown) => {
        s.record('patchDocument', args);
        return { id: 'doc1', version: 4 };
      },
    },
  } as never;
  const tool = documentUpdate({ client, log });
  const r = await tool.handler({ documentId: 'doc1', fields: { stale: null, keep: 'v' } }, {});
  assert.ok(!r.isError);
  const upd = s.calls[0].args as { payload: Record<string, unknown> };
  assert.equal(upd.payload.stale, null, 'null forwarded so the server deletes the key (RFC-7386)');
  assert.equal(upd.payload.keep, 'v');
});

test('document_update forwards expectedVersion; server enforces the conflict (409 → isError)', async () => {
  const s = spy();
  const client = {
    documents: {
      patchDocument: async (args: unknown) => {
        s.record('patchDocument', args);
        const e = new Error('VERSION_CONFLICT') as Error & { statusCode: number };
        e.statusCode = 409;
        throw e;
      },
    },
  } as never;
  const tool = documentUpdate({ client, log });
  const r = await tool.handler({ documentId: 'doc1', fields: { x: 1 }, expectedVersion: 5 }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /409|conflict/i);
  const upd = s.calls[0].args as Record<string, unknown>;
  assert.equal(upd.expectedVersion, 5, 'caller version forwarded for server-side optimistic concurrency');
});

test('document_update forwards status (archive → restore) and omits it when absent', async () => {
  const s = spy();
  const client = {
    documents: {
      patchDocument: async (args: unknown) => {
        s.record('patchDocument', args);
        const { status } = args as Record<string, unknown>;
        return { id: 'doc1', status: status ?? 'ACTIVE', version: 6 };
      },
    },
  } as never;
  const tool = documentUpdate({ client, log });

  const r = await tool.handler({ documentId: 'doc1', status: 'ARCHIVED' }, {});
  assert.ok(!r.isError);
  const archived = s.calls[0].args as Record<string, unknown>;
  assert.equal(archived.status, 'ARCHIVED', 'archive forwarded as the lifecycle status');
  assert.equal((parsedText(r) as { status?: string }).status, 'ARCHIVED', 'updated status surfaced in the tool result');

  await tool.handler({ documentId: 'doc1', status: 'ACTIVE' }, {});
  const restored = s.calls[1].args as Record<string, unknown>;
  assert.equal(restored.status, 'ACTIVE', 'restore forwarded');

  await tool.handler({ documentId: 'doc1', fields: { a: 1 } }, {});
  const noStatus = s.calls[2].args as Record<string, unknown>;
  assert.equal(noStatus.status, undefined, 'status omitted when not supplied (lifecycle preserved)');
});

test('document_update archives via the externalId+type selector, combined with text + expectedVersion', async () => {
  const s = spy();
  const client = {
    documents: {
      lookupDocumentsByBody: async (args: unknown) => {
        s.record('lookupDocumentsByBody', args);
        return { data: [{ id: 'doc_resolved' }] };
      },
      patchDocument: async (args: unknown) => {
        s.record('patchDocument', args);
        return { id: 'doc_resolved', status: 'ARCHIVED', version: 3 };
      },
    },
  } as never;
  const tool = documentUpdate({ client, log });
  const r = await tool.handler(
    { externalId: 'kb-note-1', type: 'note', status: 'ARCHIVED', text: 'final body', expectedVersion: 2 },
    {},
  );
  assert.ok(!r.isError);
  const upd = s.calls.find((c) => c.method === 'patchDocument')!.args as
    { id: string; status?: string; text?: string; expectedVersion?: number };
  assert.equal(upd.id, 'doc_resolved', 'externalId+type resolved to the document id');
  assert.equal(upd.status, 'ARCHIVED', 'status rides the same merge-patch as the other changes');
  assert.equal(upd.text, 'final body');
  assert.equal(upd.expectedVersion, 2);
});

test('document_update returns isError when SDK throws', async () => {
  const client = {
    documents: {
      patchDocument: async () => {
        const e = new Error('not found') as Error & { statusCode: number };
        e.statusCode = 404;
        throw e;
      },
    },
  } as never;
  const tool = documentUpdate({ client, log });
  const r = await tool.handler({ documentId: 'nope', fields: {} }, {});
  assert.equal(r.isError, true);
});

// Same fix as document_get — document_update remaps its own `documentId`
// into the resolver's internal `id` field at its own call site, an independent
// place the defect could regress even though document_get's call site is fixed.
test('document_update errors (no SDK call) when neither documentId nor externalId is given', async () => {
  const s = spy();
  const client = {
    documents: {
      patchDocument: async (a: unknown) => (s.record('patchDocument', a), {}),
    },
  } as never;
  const tool = documentUpdate({ client, log });
  const r = await tool.handler({ fields: { note: 'x' } }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Provide documentId, or externalId \+ type/);
  assert.equal(s.calls.length, 0, 'no SDK call when the selector is missing');
});

// ============================================================================
// document_delete
// ============================================================================

test('document_delete calls deleteDocument and returns {deleted,id}', async () => {
  const s = spy();
  const client = {
    documents: {
      deleteDocument: async (args: unknown) => {
        s.record('deleteDocument', args);
      },
    },
  } as never;
  const tool = documentDelete({ client, log });
  const r = await tool.handler({ documentId: 'doc1' }, {});
  assert.ok(!r.isError);
  assert.deepEqual(s.calls[0].args, { id: 'doc1' });
  const body = parsedText(r) as { deleted: boolean; id: string };
  assert.equal(body.deleted, true);
  assert.equal(body.id, 'doc1');
});

test('document_delete surfaces a scope/permission error as isError', async () => {
  const client = {
    documents: {
      deleteDocument: async () => {
        throw new Error('403 your key lacks documents:d');
      },
    },
  } as never;
  const tool = documentDelete({ client, log });
  const r = await tool.handler({ documentId: 'doc1' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /documents:d/);
});

// ============================================================================
// folder_query — get (id) vs list mode
// ============================================================================

test('folder_query get mode fetches one folder by id', async () => {
  const s = spy();
  const client = {
    folders: {
      getFolder: async (args: unknown) => {
        s.record('getFolder', args);
        return { id: 'fld1', name: 'Patients' };
      },
    },
  } as never;
  const tool = folderQuery({ client, log });
  const r = await tool.handler({ id: 'fld1' }, {});
  assert.ok(!r.isError);
  assert.equal(s.calls[0].method, 'getFolder');
  const body = parsedText(r) as { id: string };
  assert.equal(body.id, 'fld1');
});

test('folder_query list mode returns {data, nextCursor} + maps parentId→parentFolderId + passes startFrom', async () => {
  const s = spy();
  const client = {
    folders: {
      listFolders: async (args: unknown) => {
        s.record('listFolders', args);
        return { data: [{ id: 'f1' }, { id: 'f2' }], nextCursor: 'cur_next' };
      },
    },
  } as never;
  const tool = folderQuery({ client, log });
  const r = await tool.handler({ parentId: 'root', limit: 5, startFrom: 'cur_prev' }, {});
  assert.ok(!r.isError);
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.parentFolderId, 'root', 'agent-facing parentId maps to SDK parentFolderId');
  assert.equal(a.limit, 5);
  assert.equal(a.startFrom, 'cur_prev', 'startFrom cursor forwarded');
  const body = parsedText(r) as { data: unknown[]; nextCursor: string | null };
  assert.ok(Array.isArray(body.data));
  assert.equal(body.data.length, 2);
  assert.equal(body.nextCursor, 'cur_next', 'nextCursor surfaced for pagination');
});

test('folder_query returns isError when SDK throws', async () => {
  const client = {
    folders: {
      listFolders: async () => {
        throw new Error('boom');
      },
    },
  } as never;
  const tool = folderQuery({ client, log });
  const r = await tool.handler({}, {});
  assert.equal(r.isError, true);
});

// ============================================================================
// folder_create
// ============================================================================

test('folder_create passes name/description + maps parentId→parentFolderId', async () => {
  const s = spy();
  const client = {
    folders: {
      createFolder: async (args: unknown) => {
        s.record('createFolder', args);
        return { id: 'fld_new', name: 'Reports' };
      },
    },
  } as never;
  const tool = folderCreate({ client, log });
  const r = await tool.handler(
    { name: 'Reports', description: 'Q4', parentId: 'root', slug: 'reports', userId: 'u1', scopes: ['org:o1', 'client:c1'] },
    {},
  );
  assert.ok(!r.isError);
  // The request body nests under `body` (SDK 0.31 un-inlined it when `?upsert` was added).
  const a = (s.calls[0].args as { body: Record<string, unknown> }).body;
  assert.equal(a.name, 'Reports');
  assert.equal(a.description, 'Q4');
  assert.equal(a.parentFolderId, 'root');
  assert.equal(a.slug, 'reports', 'slug forwarded');
  assert.equal(a.userId, 'u1', 'ownership forwarded');
  assert.deepEqual(a.scopes, ['org:o1', 'client:c1']);
  const body = parsedText(r) as { id: string };
  assert.equal(body.id, 'fld_new');
});

test('folder_create returns isError when SDK throws', async () => {
  const client = {
    folders: {
      createFolder: async () => {
        throw new Error('409 slug exists');
      },
    },
  } as never;
  const tool = folderCreate({ client, log });
  const r = await tool.handler({ name: 'Reports' }, {});
  assert.equal(r.isError, true);
});

// ============================================================================
// folder_update — RFC-7386 merge patch; no read-to-carry-name; no re-parenting
// ============================================================================

test('folder_update merge-patches only changed fields (no GET round-trip); never sends parentFolderId', async () => {
  const s = spy();
  const client = {
    folders: {
      getFolder: async () => {
        throw new Error('folder_update must NOT GET — PATCH does not require name');
      },
      patchFolder: async (args: unknown) => {
        s.record('patchFolder', args);
        return { id: 'fld1', description: 'new desc' };
      },
    },
  } as never;
  const tool = folderUpdate({ client, log });
  const r = await tool.handler({ id: 'fld1', description: 'new desc' }, {});
  assert.ok(!r.isError);
  assert.equal(s.calls.length, 1, 'exactly one SDK call — patchFolder, no getFolder');
  const upd = s.calls[0].args as { id: string; body: Record<string, unknown> };
  assert.equal(upd.id, 'fld1');
  assert.equal(upd.body.description, 'new desc');
  assert.ok(!('name' in upd.body), 'name omitted when unchanged (PATCH preserves it)');
  assert.ok(!('parentFolderId' in upd.body), 'never sends parentFolderId — folders cannot be moved');
});

test('folder_update forwards expectedVersion + ownership for optimistic concurrency', async () => {
  const s = spy();
  const client = {
    folders: {
      patchFolder: async (args: unknown) => {
        s.record('patchFolder', args);
        return { id: 'fld1', name: 'Renamed' };
      },
    },
  } as never;
  const tool = folderUpdate({ client, log });
  const r = await tool.handler(
    { id: 'fld1', name: 'Renamed', userId: 'u1', scopes: ['org:o1', 'client:c1'], expectedVersion: 7 },
    {},
  );
  assert.ok(!r.isError);
  const upd = s.calls[0].args as { id: string; body: Record<string, unknown> };
  assert.equal(upd.body.name, 'Renamed');
  assert.equal(upd.body.userId, 'u1');
  assert.deepEqual(upd.body.scopes, ['org:o1', 'client:c1']);
  assert.equal(upd.body.expectedVersion, 7, 'expectedVersion forwarded for the 409 conflict path');
});

test('folder_update returns isError when SDK throws', async () => {
  const client = {
    folders: {
      patchFolder: async () => {
        throw new Error('not found');
      },
    },
  } as never;
  const tool = folderUpdate({ client, log });
  const r = await tool.handler({ id: 'nope', name: 'X' }, {});
  assert.equal(r.isError, true);
});

test('folder_update surfaces a stale-expectedVersion 409 conflict verbatim', async () => {
  const client = {
    folders: {
      patchFolder: async () => {
        throw new Error('409 VERSION_CONFLICT: the folder was modified since the expectedVersion you supplied');
      },
    },
  } as never;
  const tool = folderUpdate({ client, log });
  const r = await tool.handler({ id: 'fld1', name: 'X', expectedVersion: 3 }, {});
  assert.equal(r.isError, true, 'stale expectedVersion → conflict');
  assert.match(r.content[0].text, /409|conflict/i, 'backend conflict message reaches the caller');
});

// ============================================================================
// folder_delete
// ============================================================================

test('folder_delete calls deleteFolder and returns {deleted,id}', async () => {
  const s = spy();
  const client = {
    folders: {
      deleteFolder: async (args: unknown) => {
        s.record('deleteFolder', args);
      },
    },
  } as never;
  const tool = folderDelete({ client, log });
  const r = await tool.handler({ id: 'fld1' }, {});
  assert.ok(!r.isError);
  assert.deepEqual(s.calls[0].args, { id: 'fld1' });
  const body = parsedText(r) as { deleted: boolean; id: string };
  assert.equal(body.deleted, true);
  assert.equal(body.id, 'fld1');
});

test('folder_delete surfaces a protected-folder / scope error as isError', async () => {
  const client = {
    folders: {
      deleteFolder: async () => {
        throw new Error('409 folder is protected');
      },
    },
  } as never;
  const tool = folderDelete({ client, log });
  const r = await tool.handler({ id: 'root' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /protected/);
});

// ============================================================================
// MCP parity sweep — new fields + tools
// ============================================================================

// ── document_ingest: externalId idempotency + typed payload + indexMode ──────

test('document_ingest forwards externalId/schemaId/payload on the FILE (upload) path', async () => {
  const s = spy();
  const tmpFile = join(tmpdir(), `mcp-ingest-extid-${process.pid}.txt`);
  await writeFile(tmpFile, 'bytes');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: true, status: 200, text: async () => '' })) as never;
  try {
    const client = {
      documents: {
        uploadDocument: async (args: unknown) => {
          s.record('uploadDocument', args);
          return { id: 'doc_file', uploadUrl: 'https://example/put' };
        },
      },
    } as never;
    const tool = documentIngest({ client, log, ingestRoot: tmpdir() });
    const r = await tool.handler(
      { title: 'X', filePath: basename(tmpFile), externalId: 'ext-9', schemaId: 'sch_2', payload: { a: 1 } },
      {},
    );
    assert.ok(!r.isError);
    const a = s.calls[0].args as Record<string, unknown>;
    assert.equal(a.externalId, 'ext-9', 'externalId reaches uploadDocument (idempotent upload)');
    assert.equal(a.schemaId, 'sch_2');
    assert.deepEqual(a.payload, { a: 1 });
  } finally {
    globalThis.fetch = realFetch;
    await unlink(tmpFile).catch(() => {});
  }
});

test('document_ingest is idempotent by externalId: re-ingest returns the existing doc (no duplicate)', async () => {
  // The API resolves idempotency; the tool must surface the SAME id the SDK returns.
  const existing = { id: 'doc_existing', externalId: 'ext-dup', title: 'X' };
  const client = {
    documents: { ingestDocument: async () => existing },
  } as never;
  const tool = documentIngest({ client, log });
  const r = await tool.handler({ title: 'X', text: 'body', externalId: 'ext-dup' }, {});
  assert.ok(!r.isError);
  const body = parsedText(r) as { id: string };
  assert.equal(body.id, 'doc_existing', 're-ingest returns the existing document id, not a new one');
});

test('document_ingest inherits the schema default indexMode when schemaId is set + indexMode omitted', async () => {
  const s = spy();
  const client = {
    documents: { ingestDocument: async (args: unknown) => { s.record('ingestDocument', args); return { id: 'd' }; } },
  } as never;
  const tool = documentIngest({ client, log });
  await tool.handler({ title: 'X', text: 'b', schemaId: 'sch_3' }, {});
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.indexMode, undefined, 'with a schema bound, omit indexMode so the schema default is inherited');
});

test('document_ingest keeps the legacy HYBRID default for an untyped doc, and honors explicit NONE', async () => {
  const s = spy();
  const client = {
    documents: { ingestDocument: async (args: unknown) => { s.record('ingestDocument', args); return { id: 'd' }; } },
  } as never;
  const tool = documentIngest({ client, log });
  await tool.handler({ title: 'X', text: 'b' }, {}); // untyped, no indexMode
  // The request body nests under `body` (SDK 0.31 un-inlined it when `?upsert` was added).
  assert.equal((s.calls[0].args as { body: Record<string, unknown> }).body.indexMode, 'HYBRID');
  await tool.handler({ title: 'X', text: 'b', indexMode: 'NONE' }, {}); // store-only
  assert.equal((s.calls[1].args as { body: Record<string, unknown> }).body.indexMode, 'NONE');
});

test('document_ingest surfaces a backend error message verbatim (error observability)', async () => {
  const client = {
    documents: {
      ingestDocument: async () => {
        throw new Error("A document with externalId='ext-dup' already exists in this context.");
      },
    },
  } as never;
  const tool = documentIngest({ client, log });
  const r = await tool.handler({ title: 'X', text: 'b', externalId: 'ext-dup' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /already exists in this context/, 'backend message passes through to the caller');
});

// ── record_create: indexMode ─────────────────────────────────────────────────

test('record_create forwards indexMode (incl NONE) to createRecord', async () => {
  const s = spy();
  const client = {
    records: { createRecord: async (args: unknown) => { s.record('createRecord', args); return { id: 'r1' }; } },
  } as never;
  const tool = recordCreate({ client, log });
  await tool.handler({ type: 'task', fields: { a: 1 }, indexMode: 'NONE' }, {});
  // The request body nests under `body` (SDK 0.31 un-inlined it when `?upsert` was added).
  assert.equal((s.calls[0].args as { body: Record<string, unknown> }).body.indexMode, 'NONE');
});

// ── record_query / document_query: order on lookups ──────────────────────────

test('record_query forwards order on lookup mode', async () => {
  const s = spy();
  const client = {
    records: { lookupRecordsByBody: async (args: unknown) => { s.record('lookup', args); return { data: [] }; } },
  } as never;
  const tool = recordQuery({ client, log });
  await tool.handler({ type: 'visit', field: 'date', from: '2024-01-01', to: '2024-12-31', order: 'desc' }, {});
  assert.equal((s.calls[0].args as Record<string, unknown>).order, 'desc', 'desc → latest-first range lookup');
});

test('document_query forwards order on lookup mode', async () => {
  const s = spy();
  const client = {
    documents: { lookupDocumentsByBody: async (args: unknown) => { s.record('lookup', args); return { data: [] }; } },
  } as never;
  const tool = documentQuery({ client, log });
  await tool.handler({ type: 'invoice', field: 'po', prefix: 'PO-2024', order: 'desc' }, {});
  assert.equal((s.calls[0].args as Record<string, unknown>).order, 'desc');
});

// ── list_schemas: surface + recordType ───────────────────────────────────────

test('list_schemas forwards surface + recordType filters', async () => {
  const s = spy();
  const client = {
    schemas: { listSchemas: async (args: unknown) => { s.record('listSchemas', args); return { data: [], nextCursor: null }; } },
  } as never;
  const tool = listSchemas({ client, log });
  await tool.handler({ surface: 'document', recordType: 'invoice' }, {});
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.surface, 'document');
  assert.equal(a.recordType, 'invoice');
});

// ── hybrid_search: precision knobs ───────────────────────────────────────────

test('hybrid_search forwards textMode + minTextRelevance + requireComplete', async () => {
  const s = spy();
  const client = {
    search: { content: async (args: unknown) => { s.record('content', args); return { results: [] }; } },
  } as never;
  const tool = hybridSearch({ client, log });
  await tool.handler({ query: 'q', textMode: 'AND', minTextRelevance: 0.4, requireComplete: true }, {});
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.textMode, 'AND');
  assert.equal(a.minTextRelevance, 0.4);
  assert.equal(a.requireComplete, true);
});

test('hybrid_search forwards stemming, and leaves it unset when the agent does not send it', async () => {
  const s = spy();
  const client = {
    search: { content: async (args: unknown) => { s.record('content', args); return { results: [] }; } },
  } as never;
  const tool = hybridSearch({ client, log });
  await tool.handler({ query: 'dog', mode: 'HYBRID', stemming: true }, {});
  await tool.handler({ query: 'dogs', mode: 'TEXT', stemming: false }, {});
  await tool.handler({ query: 'dog', mode: 'HYBRID' }, {});
  await tool.handler({ query: 'dog', mode: 'SEMANTIC', stemming: true }, {});
  assert.equal((s.calls[0].args as Record<string, unknown>).stemming, true);
  assert.equal((s.calls[1].args as Record<string, unknown>).stemming, false);
  assert.equal((s.calls[2].args as Record<string, unknown>).stemming, undefined, 'no value: the mode default applies');
  assert.equal((s.calls[3].args as Record<string, unknown>).stemming, true,
    'SEMANTIC: forwarded as sent, not refused here (the API accepts it and it has no effect there)');
});

test('hybrid_search forwards stopwords, and leaves it unset when the agent does not send it', async () => {
  const s = spy();
  const client = {
    search: { content: async (args: unknown) => { s.record('content', args); return { results: [] }; } },
  } as never;
  const tool = hybridSearch({ client, log });
  await tool.handler({ query: 'salt and pepper', textMode: 'AND', stopwords: 'none' }, {});
  await tool.handler({ query: 'salt and pepper', textMode: 'OR', stopwords: 'en' }, {});
  await tool.handler({ query: 'salt and pepper', textMode: 'OR' }, {});
  assert.equal((s.calls[0].args as Record<string, unknown>).stopwords, 'none');
  assert.equal((s.calls[1].args as Record<string, unknown>).stopwords, 'en');
  assert.equal((s.calls[2].args as Record<string, unknown>).stopwords, undefined, 'no value: the API default (en) applies');
});

// ── document_get: includeDownloadUrl ─────────────────────────────────────────

test('document_get includeDownloadUrl returns a downloadUrl, independent of includeText', async () => {
  const client = {
    documents: {
      getDocument: async () => ({ id: 'd1', title: 'X' }),
      getDocumentDownloadUrl: async () => ({ id: 'd1', downloadUrl: 'https://example/dl', expires: 123, fileType: 'application/pdf' }),
    },
  } as never;
  const tool = documentGet({ client, log });
  const r = await tool.handler({ documentId: 'd1', includeDownloadUrl: true }, {});
  assert.ok(!r.isError);
  const body = parsedText(r) as Record<string, unknown>;
  assert.equal(body.downloadUrl, 'https://example/dl');
  assert.equal(body.downloadAvailable, true);
  assert.equal(body.text, undefined, 'includeText not requested → no text field');
});

test('document_get flags downloadAvailable:false for a text-only document (404/400), not isError', async () => {
  const client = {
    documents: {
      getDocument: async () => ({ id: 'd1' }),
      getDocumentDownloadUrl: async () => {
        const e = new Error('not a file document') as Error & { statusCode?: number };
        e.statusCode = 404;
        throw e;
      },
    },
  } as never;
  const tool = documentGet({ client, log });
  const r = await tool.handler({ documentId: 'd1', includeDownloadUrl: true }, {});
  assert.ok(!r.isError, 'a missing file is a flag, not an error');
  const body = parsedText(r) as Record<string, unknown>;
  assert.equal(body.downloadAvailable, false);
});

test('document_get with includeDownloadUrl: an image (409 NO_DOWNLOAD_FOR_MEDIA) flags downloadAvailable: false; another 409 is a tool error', async () => {
  const withDownloadError = (errorCode: string) =>
    ({
      documents: {
        getDocument: async () => ({ id: 'd1' }),
        getDocumentDownloadUrl: async () => {
          throw Object.assign(new Error('This image has no download: it was rejected, is still being processed, or was taken down.'), { statusCode: 409, body: { errorCode } });
        },
      },
    }) as never;
  const image = await documentGet({ client: withDownloadError('NO_DOWNLOAD_FOR_MEDIA'), log }).handler({ documentId: 'd1', includeDownloadUrl: true }, {});
  assert.ok(!image.isError, 'an image is not a tool error');
  const body = parsedText(image) as Record<string, unknown>;
  assert.equal(body.downloadAvailable, false);
  assert.equal(body.downloadUrl, undefined);
  const other = await documentGet({ client: withDownloadError('VERSION_CONFLICT'), log }).handler({ documentId: 'd1', includeDownloadUrl: true }, {});
  assert.equal(other.isError, true, 'any other 409 surfaces as a tool error');
});

// ── lookup_principal ─────────────────────────────────────────────────────────

test('lookup_principal resolve mode: externalId → listUsers (user) / listEntities(namespace) (org/client)', async () => {
  const s = spy();
  const client = {
    identity: {
      listUsers: async (a: unknown) => { s.record('listUsers', a); return { data: [{ id: 'u-uuid' }] }; },
      listEntities: async (a: unknown) => { s.record('listEntities', a); return { data: [{ id: 'e-uuid' }] }; },
    },
  } as never;
  const tool = lookupPrincipal({ client, log });

  const ru = await tool.handler({ kind: 'user', externalId: 'usr_1' }, {});
  assert.ok(!ru.isError);
  assert.equal(s.calls[0].method, 'listUsers');
  assert.equal((s.calls[0].args as Record<string, unknown>).externalId, 'usr_1');
  assert.deepEqual(
    parsedText(ru),
    { data: [{ id: 'u-uuid' }], nextCursor: null },
    'resolve returns a { data, nextCursor } page (one match, so the cursor is null)',
  );

  // org/client are namespaces over the generic entity surface.
  await tool.handler({ kind: 'org', externalId: 'org_1' }, {});
  assert.equal(s.calls[1].method, 'listEntities');
  assert.equal((s.calls[1].args as Record<string, unknown>).namespace, 'org');
  await tool.handler({ kind: 'client', externalId: 'cli_1' }, {});
  assert.equal(s.calls[2].method, 'listEntities');
  assert.equal((s.calls[2].args as Record<string, unknown>).namespace, 'client');
});

test('lookup_principal lookup mode: type+field+value → lookup{Kind} (POST body, sensitive-safe)', async () => {
  const s = spy();
  const client = {
    identity: {
      lookupUsers: async (a: unknown) => { s.record('lookupUsers', a); return { data: [{ id: 'u' }] }; },
    },
  } as never;
  const tool = lookupPrincipal({ client, log });
  const r = await tool.handler({ kind: 'user', type: 'person_v1', field: 'email', value: 'lookup-val' }, {});
  assert.ok(!r.isError);
  assert.equal(s.calls[0].method, 'lookupUsers');
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.type, 'person_v1');
  assert.equal(a.field, 'email');
  assert.equal(a.value, 'lookup-val');
});

test('lookup_principal validates lookup args (missing mode, conflicting modes, missing type)', async () => {
  const tool = lookupPrincipal({ client: {} as never, log });
  const r1 = await tool.handler({ kind: 'user', field: 'email' }, {});
  assert.equal(r1.isError, true);
  assert.match(r1.content[0].text, /needs one of/);
  const r2 = await tool.handler({ kind: 'user', field: 'email', value: 'x', prefix: 'y' }, {});
  assert.equal(r2.isError, true);
  assert.match(r2.content[0].text, /mutually exclusive/);
  const r3 = await tool.handler({ kind: 'user', field: 'email', value: 'x' }, {});
  assert.equal(r3.isError, true);
  assert.match(r3.content[0].text, /requires 'type'/);
  // range lookup needs BOTH from and to (validation runs before any SDK call)
  const r5 = await tool.handler({ kind: 'user', type: 'person_v1', field: 'age', from: '18' }, {});
  assert.equal(r5.isError, true);
  assert.match(r5.content[0].text, /requires both 'from' and 'to'/);
  const r4 = await tool.handler({ kind: 'user' }, {}); // neither externalId nor field
  assert.equal(r4.isError, true);
  assert.match(r4.content[0].text, /externalId.*or.*type.*field/s);
});

test('lookup_principal forwards range/prefix/order to the entity lookup POST body', async () => {
  const s = spy();
  const client = {
    identity: { lookupEntities: async (a: unknown) => { s.record('lookupEntities', a); return { data: [] }; } },
  } as never;
  const tool = lookupPrincipal({ client, log });
  await tool.handler({ kind: 'client', type: 'client_v1', field: 'tier', prefix: 'gold', order: 'desc' }, {});
  // An entity lookup nests the criteria under `body` with the namespace on the envelope.
  const a = s.calls[0].args as { namespace: string; body: Record<string, unknown> };
  assert.equal(a.namespace, 'client');
  assert.equal(a.body.prefix, 'gold');
  assert.equal(a.body.order, 'desc');
});

test('lookup_principal paginates: forwards startFrom + raised limit, surfaces nextCursor', async () => {
  const s = spy();
  const client = {
    identity: {
      lookupUsers: async (a: unknown) => {
        s.record('lookupUsers', a);
        return { data: [{ id: 'u1' }], nextCursor: 'cur_next' };
      },
    },
  } as never;
  const tool = lookupPrincipal({ client, log });
  const r = await tool.handler(
    { kind: 'user', type: 'person_v1', field: 'email', prefix: 'a', startFrom: 'cur_prev', limit: 100 },
    {},
  );
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.startFrom, 'cur_prev', 'page cursor forwarded to the lookup POST body');
  assert.equal(a.limit, 100, 'raised limit (API max) forwarded');
  const body = parsedText(r) as { data: unknown[]; nextCursor: string | null };
  assert.equal(body.nextCursor, 'cur_next', 'more-remains cursor surfaced');
});

test('lookup_principal: externalId wins when both externalId and a field lookup are given', async () => {
  const s = spy();
  const client = {
    identity: {
      listUsers: async (a: unknown) => { s.record('listUsers', a); return { data: [{ id: 'u' }] }; },
      lookupUsers: async (a: unknown) => { s.record('lookupUsers', a); return { data: [] }; },
    },
  } as never;
  const tool = lookupPrincipal({ client, log });
  const r = await tool.handler(
    { kind: 'user', externalId: 'usr_1', type: 'person_v1', field: 'email', value: 'lookup-val' },
    {},
  );
  assert.ok(!r.isError);
  assert.equal(s.calls.length, 1, 'exactly one call');
  assert.equal(s.calls[0].method, 'listUsers', 'externalId resolve takes precedence over the field lookup');
});

test('lookup_principal surfaces a backend error verbatim', async () => {
  const client = {
    identity: { listUsers: async () => { throw new Error('Insufficient scope: users:r'); } },
  } as never;
  const tool = lookupPrincipal({ client, log });
  const r = await tool.handler({ kind: 'user', externalId: 'usr_1' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Insufficient scope/);
});

test('lookup_principal forwards contextId to listEntities (resolve) and lookupEntities (lookup)', async () => {
  const s = spy();
  const client = {
    identity: {
      listEntities: async (a: unknown) => { s.record('listEntities', a); return { data: [{ id: 'e1' }] }; },
      lookupEntities: async (a: unknown) => { s.record('lookupEntities', a); return { data: [] }; },
    },
  } as never;
  const tool = lookupPrincipal({ client, log });

  await tool.handler({ kind: 'team', externalId: 'ext_1', contextId: 'ctx_1' }, {});
  assert.equal(s.calls[0].method, 'listEntities');
  assert.equal((s.calls[0].args as Record<string, unknown>).contextId, 'ctx_1');

  await tool.handler({ kind: 'team', type: 'team_v1', field: 'tier', value: 'gold', contextId: 'ctx_1' }, {});
  assert.equal(s.calls[1].method, 'lookupEntities');
  assert.equal((s.calls[1].args as Record<string, unknown>).contextId, 'ctx_1');
});

test('lookup_principal omits contextId entirely (not present-with-value-undefined) when the caller never supplies it', async () => {
  // Every call made before this param existed never supplies contextId — the wire request must see
  // the key ABSENT, not present with an undefined value (which some serializers stringify literally
  // as "undefined", and which a supplied-vs-omitted distinction elsewhere in this codebase already
  // treats as meaningfully different). Guards against a shorthand-property regression
  // (`{ contextId }` with contextId===undefined still creates an own key).
  const s = spy();
  const client = {
    identity: {
      listEntities: async (a: unknown) => { s.record('listEntities', a); return { data: [{ id: 'e1' }] }; },
      lookupEntities: async (a: unknown) => { s.record('lookupEntities', a); return { data: [] }; },
    },
  } as never;
  const tool = lookupPrincipal({ client, log });

  await tool.handler({ kind: 'org', externalId: 'ext_1' }, {});
  assert.equal(s.calls[0].method, 'listEntities');
  assert.ok(
    !Object.prototype.hasOwnProperty.call(s.calls[0].args, 'contextId'),
    `listEntities args must not carry a contextId key when omitted: ${JSON.stringify(s.calls[0].args)}`,
  );

  await tool.handler({ kind: 'org', type: 'org_v1', field: 'name', value: 'Acme' }, {});
  assert.equal(s.calls[1].method, 'lookupEntities');
  assert.ok(
    !Object.prototype.hasOwnProperty.call(s.calls[1].args, 'contextId'),
    `lookupEntities args must not carry a contextId key when omitted: ${JSON.stringify(s.calls[1].args)}`,
  );
});

test('lookup_principal rejects contextId on kind "user" (always tenant-wide)', async () => {
  const tool = lookupPrincipal({ client: {} as never, log });
  const r = await tool.handler({ kind: 'user', externalId: 'usr_1', contextId: 'ctx_1' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /does not apply to kind 'user'/);
});

// ── version_history ──────────────────────────────────────────────────────────

test('version_history dispatches record vs document and returns {data, nextCursor}', async () => {
  const s = spy();
  const client = {
    records: { getRecordVersions: async (a: unknown) => { s.record('getRecordVersions', a); return { data: [{ v: 1 }], nextCursor: 'n1' }; } },
    documents: { getDocumentVersions: async (a: unknown) => { s.record('getDocumentVersions', a); return { data: [{ v: 2 }], nextCursor: null }; } },
  } as never;
  const tool = versionHistory({ client, log });

  const rr = await tool.handler({ resourceType: 'record', id: 'r1', startFrom: 'cur' }, {});
  assert.ok(!rr.isError);
  assert.equal(s.calls[0].method, 'getRecordVersions');
  assert.equal((s.calls[0].args as Record<string, unknown>).startFrom, 'cur');
  const br = parsedText(rr) as { data: unknown[]; nextCursor: string | null };
  assert.equal(br.data.length, 1);
  assert.equal(br.nextCursor, 'n1');

  const rd = await tool.handler({ resourceType: 'document', id: 'd1' }, {});
  assert.equal(s.calls[1].method, 'getDocumentVersions');
  assert.equal((parsedText(rd) as { nextCursor: string | null }).nextCursor, null);
});

test('version_history returns each entry as the API sent it, actingVia included', async () => {
  const entry = {
    changeType: 'UPDATE',
    changedBy: 'key_1',
    actingVia: { kind: 'agent-run', actorId: 'agt_1', runId: 'run_1', tool: 'records_update' },
  };
  const client = {
    records: { getRecordVersions: async () => ({ data: [entry, { changeType: 'CREATE', changedBy: 'key_1' }], nextCursor: null }) },
  } as never;
  const tool = versionHistory({ client, log });

  const r = await tool.handler({ resourceType: 'record', id: 'r1' }, {});
  const body = parsedText(r) as { data: Array<Record<string, unknown>> };
  assert.deepEqual(body.data[0], entry);
  assert.equal('actingVia' in body.data[1]!, false);
});

test('version_history surfaces a backend error as isError', async () => {
  const client = {
    records: { getRecordVersions: async () => { throw new Error('Not found: r1'); } },
  } as never;
  const tool = versionHistory({ client, log });
  const r = await tool.handler({ resourceType: 'record', id: 'r1' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Not found/);
});

// ============================================================================
// scopeFilters (API 0.43.0) — multi-dimension ownership narrowing
// ============================================================================

test('hybrid_search passes scopeFilters through to search.content', async () => {
  const s = spy();
  const client = {
    search: {
      content: async (args: unknown) => {
        s.record('search.content', args);
        return { results: [], searchTimeMs: 0, totalResults: 0 };
      },
    },
  } as never;
  await hybridSearch({ client, log }).handler(
    { query: 'q', scopeFilters: ['org:o1', 'client:c1'] },
    {},
  );
  const a = s.calls[0].args as Record<string, unknown>;
  assert.deepEqual(a.scopeFilters, ['org:o1', 'client:c1']);
  assert.equal(a.scope, undefined);
});

test('hybrid_search rejects scope + scopeFilters together WITHOUT calling the API', async () => {
  // Mutually exclusive server-side. Answering locally saves the agent a round trip
  // and names both fields; the guard must also not reach the SDK at all.
  const s = spy();
  const client = {
    search: {
      content: async (args: unknown) => {
        s.record('search.content', args);
        return { results: [], searchTimeMs: 0, totalResults: 0 };
      },
    },
  } as never;
  const r = await hybridSearch({ client, log }).handler(
    { query: 'q', scope: 'org:o1', scopeFilters: ['org:o1', 'client:c1'] },
    {},
  );
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /mutually exclusive/i);
  assert.match(r.content[0].text, /scopeFilters/);
  assert.equal(s.calls.length, 0, 'the rejection must short-circuit before the SDK call');
});

test('hybrid_search still accepts scope alone (the single-dimension form is unchanged)', async () => {
  const s = spy();
  const client = {
    search: {
      content: async (args: unknown) => {
        s.record('search.content', args);
        return { results: [], searchTimeMs: 0, totalResults: 0 };
      },
    },
  } as never;
  const r = await hybridSearch({ client, log }).handler({ query: 'q', scope: 'org:o1' }, {});
  assert.ok(!r.isError);
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.scope, 'org:o1');
  assert.equal(a.scopeFilters, undefined);
});

test('rag_ask passes search.scopeFilters through to the retrieval config', async () => {
  const s = spy();
  const client = {
    inference: {
      ragInference: async (args: unknown) => {
        s.record('ragInference', args);
        return (async function* () {
          yield { event: 'content_delta', text: 'ok' } as never;
          yield { event: 'done' } as never;
        })();
      },
    },
  } as never;
  await ragAsk({ client, log }).handler(
    { query: 'q', search: { scopeFilters: ['org:o1', 'client:c1'] } },
    {},
  );
  const a = s.calls[0].args as { search: Record<string, unknown> };
  assert.deepEqual(a.search.scopeFilters, ['org:o1', 'client:c1']);
  assert.equal(a.search.scope, undefined);
});

test('rag_ask rejects search.scope + search.scopeFilters together WITHOUT calling the API', async () => {
  const s = spy();
  const client = {
    inference: {
      ragInference: async (args: unknown) => {
        s.record('ragInference', args);
        return (async function* () {
          yield { event: 'done' } as never;
        })();
      },
    },
  } as never;
  const r = await ragAsk({ client, log }).handler(
    { query: 'q', search: { scope: 'org:o1', scopeFilters: ['client:c1'] } },
    {},
  );
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /mutually exclusive/i);
  assert.equal(s.calls.length, 0, 'the rejection must short-circuit before the SDK call');
});

// ============================================================================
// record_query list-mode selection: type | folderId | recent (0.17.0)
// ============================================================================

function listRecordsSpy(): { s: ReturnType<typeof spy>; client: never } {
  const s = spy();
  const client = {
    records: {
      listRecords: async (args: unknown) => {
        s.record('listRecords', args);
        return { data: [], nextCursor: null };
      },
      lookupRecordsByBody: async (args: unknown) => {
        s.record('lookupRecordsByBody', args);
        return { data: [], nextCursor: null };
      },
    },
  } as never;
  return { s, client };
}

test('record_query lists by folderId, with no type, and does not send a recent flag', async () => {
  const { s, client } = listRecordsSpy();
  const r = await recordQuery({ client, log }).handler({ folderId: 'fld_1' }, {});
  assert.ok(!r.isError);
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(s.calls[0].method, 'listRecords');
  assert.equal(a.folderId, 'fld_1');
  assert.equal(a.type, undefined);
  assert.ok(!('recent' in a), 'an unrequested recent must be ABSENT, never the string "false"');
});

test('record_query combines type + folderId (one type within one folder)', async () => {
  const { s, client } = listRecordsSpy();
  await recordQuery({ client, log }).handler({ type: 'task', folderId: 'fld_1' }, {});
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.type, 'task');
  assert.equal(a.folderId, 'fld_1');
});

test('record_query sends recent as the string "true" the query param expects', async () => {
  const { s, client } = listRecordsSpy();
  await recordQuery({ client, log }).handler({ recent: true }, {});
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.recent, 'true', 'recent is a STRING query param on the wire, not a boolean');
});

test('record_query rejects recent combined with type or folderId', async () => {
  const { s, client } = listRecordsSpy();
  const r1 = await recordQuery({ client, log }).handler({ recent: true, type: 'task' }, {});
  assert.equal(r1.isError, true);
  assert.match(r1.content[0].text, /mutually exclusive/i);
  const r2 = await recordQuery({ client, log }).handler({ recent: true, folderId: 'fld_1' }, {});
  assert.equal(r2.isError, true);
  assert.equal(s.calls.length, 0, 'neither rejection may reach the SDK');
});

test('record_query rejects recent combined with owner filters rather than dropping them silently', async () => {
  // The API ignores userId/scope in recent mode. Silently returning an unfiltered feed
  // while the agent believes it filtered is the failure this tool consistently refuses.
  const { s, client } = listRecordsSpy();
  const r = await recordQuery({ client, log }).handler({ recent: true, userId: 'usr_1' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /ignores the owner filters|userId/i);
  assert.equal(s.calls.length, 0);
});

test('record_query rejects a list with no mode selector at all', async () => {
  const { s, client } = listRecordsSpy();
  const r = await recordQuery({ client, log }).handler({ userId: 'usr_1' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /type.*folderId.*recent|one of/i);
  assert.equal(s.calls.length, 0);
});

test('record_query still requires type for a LOOKUP', async () => {
  const { s, client } = listRecordsSpy();
  const r = await recordQuery({ client, log }).handler({ field: 'externalId', value: 'x-1' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /lookup/i);
  assert.equal(s.calls.length, 0, 'must not fall through to a lookup with an undefined type');
});

test('record_query list-by-type is unchanged by the new modes', async () => {
  const { s, client } = listRecordsSpy();
  await recordQuery({ client, log }).handler({ type: 'task', userId: 'usr_1', scope: 'org:o1' }, {});
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.type, 'task');
  assert.equal(a.userId, 'usr_1');
  assert.equal(a.scope, 'org:o1');
  assert.equal(a.folderId, undefined);
});

test('record_query rejects list-mode selectors on a LOOKUP rather than ignoring them', async () => {
  // Mirror of the lookup-args guard: a lookup runs within one type and ignores folderId/recent,
  // so accepting them would run a lookup while the agent believes it scoped to a folder.
  const { s, client } = listRecordsSpy();
  const r1 = await recordQuery({ client, log }).handler(
    { type: 't', field: 'externalId', value: 'x', folderId: 'fld_1' },
    {},
  );
  assert.equal(r1.isError, true);
  assert.match(r1.content[0].text, /list-mode selectors|do not apply/i);
  const r2 = await recordQuery({ client, log }).handler(
    { type: 't', field: 'externalId', value: 'x', recent: true },
    {},
  );
  assert.equal(r2.isError, true);
  assert.equal(s.calls.length, 0, 'neither may reach the SDK');
});

const ignoredByLookup = (names: string) =>
  `These filters apply to a list, not to a lookup ('field'), which would ignore them: ${names}. ` +
  'Drop `field` to list, or drop these to look up.';

/** Both query tools over a client that records every call, and the filters each tool's lookup refuses. */
function queryTools() {
  const s = spy();
  const answer = (name: string) => async (args: unknown) => (s.record(name, args), { data: [], nextCursor: null });
  const client = {
    records: { listRecords: answer('list'), lookupRecordsByBody: answer('lookup') },
    documents: { listDocuments: answer('list'), lookupDocumentsByBody: answer('lookup') },
  } as never;
  return {
    s,
    tools: [
      { name: 'record_query', tool: recordQuery({ client, log }), filters: { userId: 'usr_1', scope: 'org:o1' } },
      { name: 'document_query', tool: documentQuery({ client, log }), filters: { folderId: 'fld_1', userId: 'usr_1', scope: 'org:o1' } },
    ] as const,
  };
}
const LOOKUP = { type: 't', field: 'externalId', value: 'x' };

test('a lookup refuses each list filter it would ignore, naming only those given, and sends nothing', async () => {
  const { s, tools } = queryTools();
  for (const { name, tool, filters } of tools) {
    const entries = Object.entries(filters);
    // Every combination of one filter or more.
    for (let mask = 1; mask < 1 << entries.length; mask++) {
      const given = entries.filter((_, i) => mask & (1 << i));
      const r = await tool.handler({ ...LOOKUP, ...Object.fromEntries(given) }, {});
      assert.equal(r.isError, true, `${name} ${given.join(' ')}`);
      const text = r.content[0]!.text;
      assert.ok(text.includes(ignoredByLookup(given.map(([k]) => k).join(', '))), text);
    }
  }
  assert.equal(s.calls.length, 0);
});

test('an empty list filter counts as not given: the lookup is sent without it', async () => {
  const { s, tools } = queryTools();
  for (const { name, tool, filters } of tools) {
    const empty = Object.fromEntries(Object.keys(filters).map((k) => [k, '']));
    const r = await tool.handler({ ...LOOKUP, ...empty }, {});
    assert.ok(!r.isError, name);
    const call = s.calls.at(-1)!;
    assert.equal(call.method, 'lookup');
    for (const k of ['folderId', 'userId', 'scope']) assert.ok(!(k in (call.args as object)), `${name} ${k}`);
  }
  assert.equal(s.calls.length, 2);
});

test('a lookup with one empty and one real list filter is refused, naming only the real one', async () => {
  const { s, tools } = queryTools();
  for (const { name, tool } of tools) {
    const r = await tool.handler({ ...LOOKUP, userId: '', scope: 'org:o1' }, {});
    assert.equal(r.isError, true, name);
    assert.ok(r.content[0]!.text.includes(ignoredByLookup('scope')), r.content[0]!.text);
  }
  assert.equal(s.calls.length, 0);
});

test('a lookup refuses its list filters before it checks the rest of the lookup', async () => {
  const { s, tools } = queryTools();
  for (const { name, tool } of tools) {
    const r = await tool.handler({ field: 'externalId', userId: 'usr_1' }, {});
    assert.equal(r.isError, true, name);
    assert.ok(r.content[0]!.text.includes(ignoredByLookup('userId')), r.content[0]!.text);
  }
  assert.equal(s.calls.length, 0);
});

test('record_query keeps its own refusal of folderId and recent, and gives it first', async () => {
  const { s, tools } = queryTools();
  for (const selector of [{ folderId: 'fld_1' }, { recent: true }]) {
    const r = await tools[0].tool.handler({ ...LOOKUP, ...selector, userId: 'usr_1' }, {});
    assert.equal(r.isError, true);
    assert.match(r.content[0]!.text, /'folderId' and 'recent' are list-mode selectors/);
    assert.doesNotMatch(r.content[0]!.text, /These filters apply to a list/);
  }
  assert.equal((await tools[0].tool.handler({ ...LOOKUP, folderId: '' }, {})).isError, true, 'an empty folderId is refused as before');
  assert.equal(s.calls.length, 0);
});

test('a list still takes these filters and passes them on', async () => {
  const { s, tools } = queryTools();
  for (const { name, tool, filters } of tools) {
    const r = await tool.handler({ type: 't', ...filters }, {});
    assert.ok(!r.isError, name);
    const call = s.calls.at(-1)!;
    assert.equal(call.method, 'list');
    for (const [k, v] of Object.entries(filters)) assert.equal((call.args as Record<string, unknown>)[k], v, `${name} ${k}`);
  }
  assert.equal(s.calls.length, 2);
});

test('a lookup without these filters is sent as before, with none of their names in the request', async () => {
  const { s, tools } = queryTools();
  for (const { name, tool } of tools) {
    const r = await tool.handler({ ...LOOKUP, order: 'desc', startFrom: 'c1', limit: 7 }, {});
    assert.ok(!r.isError, name);
    const call = s.calls.at(-1)!;
    assert.equal(call.method, 'lookup');
    const sent = Object.fromEntries(Object.entries(call.args as Record<string, unknown>).filter(([, v]) => v !== undefined));
    assert.deepEqual(sent, { ...LOOKUP, order: 'desc', startFrom: 'c1', limit: 7 });
    for (const k of ['folderId', 'userId', 'scope']) assert.ok(!(k in (call.args as object)), `${name} ${k}`);
  }
});

test('hybrid_search forwards sortBy and order, and defaults mode to TEXT when ordering', async () => {
  const s = spy();
  const client = {
    search: {
      content: async (args: unknown) => {
        s.record('search.content', args);
        return { results: [{ id: 'r1' }], totalResults: 1 };
      },
    },
  } as never;
  const tool = hybridSearch({ client, log });

  const r = await tool.handler({ query: 'invoice', typeName: 'invoice', sortBy: 'amount', order: 'desc' }, {});
  assert.ok(!r.isError);
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.sortBy, 'amount');
  assert.equal(a.order, 'desc');
  assert.equal(a.mode, 'TEXT', 'an ordered search defaults to TEXT, the only mode the API takes with a query and sortBy');

  // No sortBy keeps the HYBRID default and sends neither field.
  await tool.handler({ query: 'q' }, {});
  const plain = s.calls[1].args as Record<string, unknown>;
  assert.equal(plain.mode, 'HYBRID');
  assert.equal(plain.sortBy, undefined);
  assert.equal(plain.order, undefined);
});

test('hybrid_search refuses an order without a sortBy, before calling the API', async () => {
  const s = spy();
  const client = { search: { content: async (args: unknown) => (s.record('search.content', args), { results: [] }) } } as never;
  const r = await hybridSearch({ client, log }).handler({ query: 'q', order: 'desc' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0]!.text, /'order' sets the direction of a 'sortBy' order/);
  assert.equal(s.calls.length, 0);
});

test('hybrid_search schema: order takes asc or desc only, sortBy a non-empty string', () => {
  const schema = z.object(hybridSearch({ client: {} as never, log }).inputSchema).strict();
  assert.equal(schema.safeParse({ query: 'q', sortBy: 'amount', order: 'asc' }).success, true);
  assert.equal(schema.safeParse({ query: 'q', sortBy: 'amount', order: 'up' }).success, false);
  assert.equal(schema.safeParse({ query: 'q', sortBy: '' }).success, false);
});

test('hybrid_search forwards exactly the pre-existing arguments for a plain call', async () => {
  const s = spy();
  const client = { search: { content: async (args: unknown) => (s.record('search.content', args), { results: [] }) } } as never;
  await hybridSearch({ client, log }).handler({ query: 'q', typeName: 'invoice', filters: { status: 'open' }, limit: 5 }, {});
  const sent = Object.fromEntries(Object.entries(s.calls[0].args as Record<string, unknown>).filter(([, v]) => v !== undefined));
  assert.deepEqual(sent, { query: 'q', mode: 'HYBRID', limit: 5, typeName: 'invoice', filters: { status: 'open' } });
});

test('hybrid_search: a blank query counts as none, as the API treats it, and a sortBy with a blank typeName is refused', async () => {
  const s = spy();
  const client = { search: { content: async (args: unknown) => (s.record('search.content', args), { results: [] }) } } as never;
  const tool = hybridSearch({ client, log });
  for (const query of ['', '   ']) {
    const r = await tool.handler({ query }, {});
    assert.equal(r.isError, true, JSON.stringify(query));
    assert.match(r.content[0]!.text, /'query' is required unless/);
  }
  assert.equal(s.calls.length, 0);
  const ok = await tool.handler({ query: '  ', filters: { status: 'open' } }, {});
  assert.ok(!ok.isError);
  assert.equal((s.calls[0].args as Record<string, unknown>).query, undefined, 'a blank query is not sent');
  for (const typeName of ['', '  ']) {
    const r = await tool.handler({ sortBy: 'amount', typeName }, {});
    assert.equal(r.isError, true);
    assert.match(r.content[0]!.text, /pass 'typeName' with it/);
  }
  assert.equal(s.calls.length, 1);
});

test('hybrid_search: only a filter that narrows makes the query optional, by the API rule', async () => {
  const s = spy();
  const client = { search: { content: async (args: unknown) => (s.record('search.content', args), { results: [] }) } } as never;
  const tool = hybridSearch({ client, log });
  for (const filters of [{}, { status: '' }, { status: '  ' }, { tags: [] }, { tags: [[1]] }, { x: {} }, { context_id: 'c' }, { tenant_id: 't' }]) {
    const r = await tool.handler({ filters }, {});
    assert.equal(r.isError, true, JSON.stringify(filters));
    assert.match(r.content[0]!.text, /'query' is required unless/);
  }
  assert.equal(s.calls.length, 0);
  for (const filters of [{ status: 'open' }, { n: 0 }, { b: false }, { tags: ['', 'a'] }, { price: { $gte: 1 } }, { context_id: 'c', status: 'open' }]) {
    const r = await tool.handler({ filters }, {});
    assert.ok(!r.isError, JSON.stringify(filters));
  }
  assert.equal(s.calls.length, 6);
});

test('hybrid_search: a field sortBy must have the shape of a field id', async () => {
  const s = spy();
  const client = { search: { content: async (args: unknown) => (s.record('search.content', args), { results: [] }) } } as never;
  const tool = hybridSearch({ client, log });
  for (const sortBy of ['1amount', '-amount', 'a b', 'a.b', 'a:b', 'amount"']) {
    const r = await tool.handler({ sortBy, typeName: 'invoice' }, {});
    assert.equal(r.isError, true, sortBy);
    assert.match(r.content[0]!.text, /sortBy must be 'distance' or a field id/);
  }
  assert.equal(s.calls.length, 0);
  for (const sortBy of ['amount', '_due', 'due-date', 'A1']) {
    assert.ok(!(await tool.handler({ sortBy, typeName: 'invoice' }, {})).isError, sortBy);
  }
});

test('hybrid_search: mode with a sortBy and a query, as the API allows it', async () => {
  const s = spy();
  const client = { search: { content: async (args: unknown) => (s.record('search.content', args), { results: [] }) } } as never;
  const tool = hybridSearch({ client, log });
  const near = { at: { $near: { lat: 1, lon: 2, radiusMeters: 100 } } };
  assert.ok(!(await tool.handler({ query: 'q', sortBy: 'distance', filters: near }, {})).isError);
  assert.equal((s.calls[0].args as Record<string, unknown>).mode, 'TEXT', 'distance with a query and no mode is sent as TEXT');
  const hybrid = await tool.handler({ query: 'q', sortBy: 'distance', filters: near, mode: 'HYBRID' }, {});
  assert.equal(hybrid.isError, true);
  assert.match(hybrid.content[0]!.text, /mode 'HYBRID' cannot be ordered/);
  assert.ok(!(await tool.handler({ query: 'q', sortBy: 'amount', typeName: 'invoice', mode: 'TEXT' }, {})).isError);
  assert.equal((s.calls[1].args as Record<string, unknown>).mode, 'TEXT');
  assert.equal(s.calls.length, 2);
});

test('hybrid_search refuses locally what the search API would refuse with a 400, naming the arguments', async () => {
  const s = spy();
  const client = { search: { content: async (args: unknown) => (s.record('search.content', args), { results: [] }) } } as never;
  const tool = hybridSearch({ client, log });
  const near = { at: { $near: { lat: 1, lon: 2, radiusMeters: 100 } } };
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ query: 'q', sortBy: 'amount', typeName: 'invoice', mode: 'HYBRID' }, /runs in TEXT mode: mode 'HYBRID'/],
    [{ query: 'q', sortBy: 'amount', typeName: 'invoice', mode: 'SEMANTIC' }, /mode 'SEMANTIC' cannot be ordered/],
    [{ query: 'q', sortBy: 'amount' }, /pass 'typeName' with it/],
    [{ query: 'q', sortBy: 'distance', filters: near, order: 'desc' }, /ascending only/],
    [{ query: 'q', sortBy: 'distance' }, /needs a \$near filter/],
    [{}, /'query' is required unless/],
    [{ sortBy: 'distance' }, /needs a \$near filter/],
  ];
  for (const [args, re] of cases) {
    const r = await tool.handler(args, {});
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(r.content[0]!.text, re, JSON.stringify(args));
  }
  assert.equal(s.calls.length, 0, 'nothing reached the API');
});

test('hybrid_search with no query: ordered by a field, ordered by distance, or filtered only, as the API allows', async () => {
  const s = spy();
  const client = { search: { content: async (args: unknown) => (s.record('search.content', args), { results: [], totalResults: 0 }) } } as never;
  const tool = hybridSearch({ client, log });
  const near = { at: { $near: { lat: 1, lon: 2, radiusMeters: 100 } } };
  for (const args of [{ sortBy: 'amount', typeName: 'invoice', order: 'desc' }, { sortBy: 'distance', filters: near }, { filters: { status: 'open' } }]) {
    const r = await tool.handler(args, {});
    assert.ok(!r.isError, JSON.stringify(args));
  }
  assert.equal(s.calls.length, 3);
  assert.equal((s.calls[0].args as Record<string, unknown>).query, undefined);
  const filterOnly = s.calls[2].args as Record<string, unknown>;
  assert.ok(!('query' in filterOnly) || filterOnly.query === undefined, 'no query is sent');
  assert.equal(filterOnly.mode, 'HYBRID', 'a filter-only call keeps the HYBRID default (the API runs it as a keyword-index search)');
  assert.deepEqual(filterOnly.filters, { status: 'open' });
  // With no query, distance needs no TEXT mode: any mode is accepted, and an explicit one is sent.
  assert.equal(searchArgumentRefusal({ query: undefined, sortBy: 'distance', order: undefined, mode: 'HYBRID', typeName: undefined, filters: near, explicitMode: true }), undefined);
});

test('hybrid_search: an ordered result is not flagged textLegEmpty, and truncation keeps its first hits in order', async () => {
  const big = 'x'.repeat(4000);
  const hits = Array.from({ length: 12 }, (_, i) => ({ id: `r${i}`, chunkText: big, textScore: 0 }));
  const client = { search: { content: async () => ({ results: hits, totalResults: 12, hasMore: false }) } } as never;
  const r = await hybridSearch({ client, log }).handler({ query: 'q', sortBy: 'amount', typeName: 'invoice', limit: 12 }, {});
  const body = parsedText(r) as { results: Array<{ id: string }>; textLegEmpty?: boolean; truncated?: boolean; hasMore?: boolean };
  assert.equal(body.textLegEmpty, undefined);
  assert.equal(body.truncated, true);
  assert.equal(body.hasMore, true, 'the trimmed hits can still be fetched');
  assert.deepEqual(body.results.map((h) => h.id), hits.slice(0, body.results.length).map((h) => h.id), 'a prefix of the order');
  // An unordered TEXT search with every textScore 0 is still flagged.
  const plain = await hybridSearch({ client: { search: { content: async () => ({ results: [{ id: 'a', textScore: 0 }] }) } } as never, log }).handler({ query: 'q', mode: 'TEXT' }, {});
  assert.equal((parsedText(plain) as { textLegEmpty?: boolean }).textLegEmpty, true);
});

test('hybrid_search: a search with no query is not flagged textLegEmpty', async () => {
  const zero = { results: [{ id: 'a', textScore: 0 }, { id: 'b', textScore: 0 }], totalResults: 2 };
  const tool = hybridSearch({ client: { search: { content: async () => zero } } as never, log });
  const near = { at: { $near: { lat: 1, lon: 2, radiusMeters: 100 } } };
  for (const args of [{ filters: { status: 'open' } }, { filters: near }, { filters: { status: 'open' }, mode: 'TEXT' }]) {
    const body = parsedText(await tool.handler(args, {})) as { textLegEmpty?: boolean; results: unknown[] };
    assert.equal(body.results.length, 2);
    assert.equal(body.textLegEmpty, undefined, JSON.stringify(args));
  }
});

test('hybrid_search: the order check runs before the scope check, and the descriptions name the rules a model needs', async () => {
  const tool = hybridSearch({ client: { search: { content: async () => ({ results: [] }) } } as never, log });
  const r = await tool.handler({ query: 'q', order: 'desc', scope: 'org:a', scopeFilters: ['org:a'] }, {});
  assert.match(r.content[0]!.text, /'order' sets the direction/);
  const describe = (k: string) => (tool.inputSchema[k] as unknown as { description?: string }).description ?? '';
  const sortBy = describe('sortBy');
  for (const phrase of [/requires typeName/, /requires a \$near filter/, /HYBRID or SEMANTIC is refused/, /uniqueDocuments does not apply/, /incompleteResults:true/]) assert.match(sortBy, phrase);
  assert.match(describe('requireComplete'), /Any other answer that would carry `incompleteResults: true` is refused with a `503`/);
  assert.match(describe('mode'), /TEXT when sortBy is given/);
  assert.match(describe('filters'), /\$near/);
  assert.match(describe('filters'), /radiusMeters/);
  assert.match(tool.description, /first hits, in result order/);
});

test('hybrid_search refuses the $near filters the API refuses: more than one, not alone in its map, a radius outside 1..2,000,000', async () => {
  const s = spy();
  const client = { search: { content: async (args: unknown) => (s.record('search.content', args), { results: [] }) } } as never;
  const tool = hybridSearch({ client, log });
  const at = (radiusMeters: unknown) => ({ $near: { lat: 1, lon: 2, radiusMeters } });
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ a: at(100), b: at(100) }, /At most one \$near filter/],
    [{ a: { ...at(100), $eq: 'x' } }, /Filter 'a' cannot combine \$near with other operators/],
    [{ a: at(0) }, /Filter 'a' \$near needs radiusMeters, a number from 1 to 2,000,000/],
    [{ a: at(2_000_001) }, /radiusMeters, a number from 1 to 2,000,000/],
    [{ a: at('100') }, /radiusMeters, a number from 1 to 2,000,000/],
    [{ a: { $near: { lat: 1, lon: 2 } } }, /radiusMeters, a number from 1 to 2,000,000/],
    [{ a: at(Number.POSITIVE_INFINITY) }, /radiusMeters, a number from 1 to 2,000,000/],
  ];
  for (const [filters, re] of cases) {
    for (const extra of [{}, { query: 'q' }, { sortBy: 'distance' }]) {
      const r = await tool.handler({ filters, ...extra }, {});
      assert.equal(r.isError, true, JSON.stringify({ filters, extra }));
      assert.match(r.content[0]!.text, re, JSON.stringify({ filters, extra }));
    }
  }
  assert.equal(s.calls.length, 0, 'nothing reached the API');
  for (const radius of [1, 2_000_000, 5000.5]) {
    assert.ok(!(await tool.handler({ filters: { a: at(radius) } }, {})).isError, String(radius));
  }
  assert.equal(s.calls.length, 3);
});

test('hybrid_search: a blank typeName is sent as it is, so the API refuses it by name instead of searching every type', async () => {
  const s = spy();
  const client = { search: { content: async (args: unknown) => (s.record('search.content', args), { results: [] }) } } as never;
  const tool = hybridSearch({ client, log });
  for (const typeName of ['', '   ']) await tool.handler({ query: 'q', typeName }, {});
  assert.deepEqual(s.calls.map((c) => (c.args as Record<string, unknown>).typeName), ['', '   ']);
});

test('hybrid_search: a null value, an object inside an array and a $near inside an array do not narrow', async () => {
  const s = spy();
  const client = { search: { content: async (args: unknown) => (s.record('search.content', args), { results: [] }) } } as never;
  const tool = hybridSearch({ client, log });
  for (const filters of [{ x: null }, { x: [{ a: 1 }] }, { x: [{ $near: { lat: 1, lon: 2, radiusMeters: 100 } }] }]) {
    const r = await tool.handler({ filters }, {});
    assert.equal(r.isError, true, JSON.stringify(filters));
    assert.match(r.content[0]!.text, /'query' is required unless/, JSON.stringify(filters));
  }
  // A $near inside an array is not a $near either, so it does not satisfy sortBy 'distance'.
  const d = await tool.handler({ sortBy: 'distance', filters: { x: [{ $near: { lat: 1, lon: 2, radiusMeters: 100 } }] } }, {});
  assert.match(d.content[0]!.text, /needs a \$near filter/);
  assert.equal(s.calls.length, 0);
});

test('hybrid_search: with no query, a field sortBy takes an explicit SEMANTIC or HYBRID mode, and distance takes order asc', async () => {
  const s = spy();
  const client = { search: { content: async (args: unknown) => (s.record('search.content', args), { results: [] }) } } as never;
  const tool = hybridSearch({ client, log });
  for (const mode of ['SEMANTIC', 'HYBRID']) {
    const r = await tool.handler({ sortBy: 'amount', typeName: 'invoice', mode }, {});
    assert.ok(!r.isError, mode);
  }
  assert.deepEqual(s.calls.map((c) => (c.args as Record<string, unknown>).mode), ['SEMANTIC', 'HYBRID'], 'the explicit mode is sent as given');
  const near = { at: { $near: { lat: 1, lon: 2, radiusMeters: 100 } } };
  const asc = await tool.handler({ sortBy: 'distance', filters: near, order: 'asc' }, {});
  assert.ok(!asc.isError);
  const sent = s.calls[2].args as Record<string, unknown>;
  assert.equal(sent.sortBy, 'distance');
  assert.equal(sent.order, 'asc');
});
