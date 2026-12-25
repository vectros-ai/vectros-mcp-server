/**
 * Ownership-scope exposure (SDK 0.34): the `scopes` create field and the
 * `scope` filter, across every tool that carries them.
 *
 *   creates  — record_create / document_ingest / folder_create pass `scopes`
 *              through verbatim (including the meaningful `[]` = private tier),
 *              and omit it when the caller does (full-identity default).
 *   filters  — record_query / document_query (list mode), hybrid_search, and
 *              rag_ask (retrieval config) pass `scope` through.
 *
 * Folder LISTS deliberately have no scope filter (not on the API) — no test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';

import recordCreate from '../../src/tools/record_create.js';
import documentIngest from '../../src/tools/document_ingest.js';
import folderCreate from '../../src/tools/folder_create.js';
import recordQuery from '../../src/tools/record_query.js';
import documentQuery from '../../src/tools/document_query.js';
import hybridSearch from '../../src/tools/hybrid_search.js';
import ragAsk from '../../src/tools/rag_ask.js';

const log = pino({ level: 'silent' });

function spy() {
  const calls: Array<{ method: string; args: unknown }> = [];
  return { calls, record: (method: string, args: unknown) => calls.push({ method, args }) };
}

// ── creates: `scopes` passthrough ────────────────────────────────────────────

test('record_create passes scopes through (team tier) and omits when absent (default stamp)', async () => {
  const s = spy();
  const client = {
    records: {
      createRecord: async (args: unknown) => {
        s.record('createRecord', args);
        return { id: 'rec1' };
      },
    },
  } as never;
  const tool = recordCreate({ client, log });

  await tool.handler({ type: 'memory', fields: { title: 't' }, scopes: ['org:6ba7b810'] }, {});
  const b1 = (s.calls[0].args as { body: Record<string, unknown> }).body;
  assert.deepEqual(b1.scopes, ['org:6ba7b810']);

  await tool.handler({ type: 'memory', fields: { title: 't' } }, {});
  const b2 = (s.calls[1].args as { body: Record<string, unknown> }).body;
  assert.equal(b2.scopes, undefined, 'omitted scopes must stay omitted (full-identity default)');
});

test('record_create passes scopes:[] through (the PRIVATE tier — not dropped as falsy)', async () => {
  const s = spy();
  const client = {
    records: {
      createRecord: async (args: unknown) => {
        s.record('createRecord', args);
        return { id: 'rec1' };
      },
    },
  } as never;
  const tool = recordCreate({ client, log });
  await tool.handler({ type: 'memory', fields: { title: 't' }, scopes: [] }, {});
  const body = (s.calls[0].args as { body: Record<string, unknown> }).body;
  assert.deepEqual(body.scopes, [], 'empty array is meaningful (private tier) and must survive');
});

test('document_ingest (text mode) passes scopes through', async () => {
  const s = spy();
  const client = {
    documents: {
      ingestDocument: async (args: unknown) => {
        s.record('ingestDocument', args);
        return { id: 'doc1' };
      },
    },
  } as never;
  const tool = documentIngest({ client, log });
  const r = await tool.handler(
    { title: 'T', text: 'body', scopes: ['org:6ba7b810', 'group:eng-team'] },
    {},
  );
  assert.ok(!r.isError);
  const body = (s.calls[0].args as { body: Record<string, unknown> }).body;
  assert.deepEqual(body.scopes, ['org:6ba7b810', 'group:eng-team']);
});

// ── document_ingest file mode ────────────────────────────────────────────────

/** Run one file-mode ingest. `stored` is what document_get answers (an Error to throw) when the API matched an existing document. */
async function ingestFile(
  extra: Record<string, unknown>,
  existing?: { stored: unknown; owner?: string; refusal?: Error; caller?: string | Error; movedTo?: string },
): Promise<{ upload: Record<string, unknown>; upserts: unknown[]; reads: number; puts: number; isError: boolean; text: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-ingest-scopes-'));
  await writeFile(join(dir, 'notes.md'), 'file bytes');
  let upload: Record<string, unknown> = {};
  const upserts: unknown[] = [];
  let reads = 0;
  let puts = 0;
  const client = {
    documents: {
      uploadDocument: async (args: Record<string, unknown>) => {
        upload = args;
        upserts.push(args.upsert);
        if (existing?.refusal) throw existing.refusal;
        return { id: args.upsert ? (existing?.movedTo ?? 'doc1') : 'doc1', uploadUrl: 'https://s3.example/p', created: existing === undefined };
      },
      getDocument: async () => {
        reads += 1;
        if (existing?.stored instanceof Error) throw existing.stored;
        return { id: 'doc1', scopes: existing?.stored, userId: existing?.owner };
      },
    },
  } as never;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => {
    if (String(url).endsWith('/v1/ping')) {
      if (existing?.caller instanceof Error) throw existing.caller;
      return { ok: true, status: 200, text: async () => JSON.stringify({ dataScope: { userId: existing?.caller } }) };
    }
    puts += 1;
    return { ok: true, status: 200, text: async () => '' };
  }) as never;
  try {
    const tool = documentIngest({ client, log, ingestRoot: dir, apiKey: 'ssk_test_x', environment: 'https://api.example' });
    const r = await tool.handler({ title: 'T', filePath: 'notes.md', ...extra }, {});
    return { upload, upserts, reads, puts, isError: r.isError === true, text: r.content[0]!.text };
  } finally {
    globalThis.fetch = origFetch;
    await rm(dir, { recursive: true, force: true });
  }
}

test('document_ingest (file mode) sends scopes: [] as an empty list — never dropped (private tier)', async () => {
  const r = await ingestFile({ scopes: [] });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(r.upload.scopes, []);
  assert.equal(r.puts, 1);
  assert.equal(r.reads, 0, 'a new document needs no ownership check');
});

test('document_ingest (file mode) sends one or several scopes as given', async () => {
  assert.deepEqual((await ingestFile({ scopes: ['group:eng'] })).upload.scopes, ['group:eng']);
  assert.deepEqual((await ingestFile({ scopes: ['org:o1', 'group:eng'] })).upload.scopes, ['org:o1', 'group:eng']);
});

test('document_ingest (file mode) leaves scopes absent when omitted', async () => {
  const r = await ingestFile({}, { stored: ['org:o1'] });
  assert.equal(r.upload.scopes, undefined);
  assert.equal(r.reads, 0, 'nothing was asked for, so nothing is compared');
  assert.equal(r.puts, 1);
});

test('document_ingest (file mode) re-ingest with the scopes the document already has uploads the file', async () => {
  const r = await ingestFile({ externalId: 'e', scopes: ['group:eng', 'org:o1'] }, { stored: ['org:o1', 'group:eng'] });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.puts, 1);
  const priv = await ingestFile({ externalId: 'e', scopes: [] }, { stored: [], owner: 'me', caller: 'me' });
  assert.equal(priv.puts, 1, 'a retried private upload goes through');
  const named = await ingestFile({ externalId: 'e', scopes: [], userId: 'u2' }, { stored: [], owner: 'u2', caller: 'me' });
  assert.equal(named.puts, 1, 'the userId passed is the owner to compare, not the caller');
});

test('document_ingest (file mode) refuses scopes: [] for a document that is not private to the expected user', async () => {
  // The API answers an empty `scopes` for all of these, so the list alone cannot tell them from the caller's own document.
  const cases: [string, Record<string, unknown>, { owner?: string; caller?: string | Error }, RegExp][] = [
    ['no owner', {}, { caller: 'me' }, /no owning user/],
    ['no owner, userId passed', { userId: 'me' }, { caller: 'me' }, /no owning user/],
    ["another user's", {}, { owner: 'other', caller: 'me' }, /another user/],
    ["not the userId passed", { userId: 'me' }, { owner: 'other', caller: 'other' }, /another user/],
    ['a credential that acts as no user', {}, { owner: 'other' }, /Pass `userId`/],
    ['the caller cannot be read', {}, { owner: 'me', caller: new Error('down') }, /Pass `userId`/],
  ];
  for (const [name, extra, state, why] of cases) {
    const r = await ingestFile({ externalId: 'e', upsert: true, scopes: [], ...extra }, { stored: [], ...state });
    assert.equal(r.isError, true, name);
    assert.match(r.text, why, name);
    assert.equal(r.puts, 0, name);
    assert.deepEqual(r.upserts, [undefined], `${name}: no request may write to the document`);
  }
});

test('document_ingest (file mode) compares a passed userId with the owner of a shared document too', async () => {
  const shared = { stored: ['org:o1'], owner: 'other' };
  assert.equal((await ingestFile({ externalId: 'e', scopes: ['org:o1'], userId: 'me' }, shared)).puts, 0);
  assert.equal((await ingestFile({ externalId: 'e', scopes: ['org:o1'] }, shared)).puts, 1);
});

test('document_ingest (file mode) sends upsert only once the ownership is known to match', async () => {
  const match = await ingestFile({ externalId: 'e', upsert: true, scopes: ['org:o1'], payload: { a: 1 } }, { stored: ['org:o1'] });
  assert.equal(match.isError, false, match.text);
  assert.deepEqual(match.upserts, [undefined, true]);
  assert.equal(match.puts, 1);
  const fresh = await ingestFile({ externalId: 'e', upsert: true, scopes: [] });
  assert.deepEqual(fresh.upserts, [undefined], 'a new document needs one request');
  assert.equal(fresh.puts, 1);
  const unscoped = await ingestFile({ externalId: 'e', upsert: true }, { stored: ['org:o1'] });
  assert.deepEqual(unscoped.upserts, [true], 'without scopes there is nothing to compare');
});

test('document_ingest (file mode) compares the owner when only userId is given', async () => {
  const theirs = await ingestFile({ externalId: 'e', upsert: true, userId: 'me' }, { stored: ['org:o1'], owner: 'other' });
  assert.match(theirs.text, /another user/);
  assert.equal(theirs.puts, 0);
  assert.deepEqual(theirs.upserts, [undefined]);
  const mine = await ingestFile({ externalId: 'e', userId: 'me' }, { stored: ['org:o1'], owner: 'me' });
  assert.equal(mine.puts, 1);
});

test('document_ingest (file mode) refuses when the upsert reaches another document than the one compared', async () => {
  const r = await ingestFile({ externalId: 'e', upsert: true, scopes: ['org:o1'] }, { stored: ['org:o1'], movedTo: 'doc2' });
  assert.equal(r.isError, true);
  assert.equal(r.puts, 0);
  assert.match(r.text, /another document \(doc2\)/);
  assert.match(r.text, /were written to it/);
});

test('document_ingest gives each refusal only the advice that fits it', async () => {
  const unread = await ingestFile({ externalId: 'e', scopes: [] }, { stored: new Error('403') });
  assert.match(unread.text, /documents:r/);
  assert.doesNotMatch(unread.text, /document_update/);
  const unknown = await ingestFile({ externalId: 'e', scopes: [] }, { stored: [], owner: 'other' });
  assert.match(unknown.text, /Pass `userId`/);
  assert.doesNotMatch(unknown.text, /document_update/);
});

// ── document_ingest text mode: an upsert compares the ownership first ────────

/** Run one text-mode ingest; `existing` is the document the API already holds for the externalId. */
async function ingestText(
  extra: Record<string, unknown>,
  existing?: { id?: string; scopes?: string[]; userId?: string; movedTo?: string },
): Promise<{ upserts: unknown[]; isError: boolean; text: string }> {
  const upserts: unknown[] = [];
  const client = {
    documents: {
      ingestDocument: async (args: { upsert?: boolean }) => {
        upserts.push(args.upsert);
        const { movedTo, ...stored } = existing ?? {};
        const id = args.upsert && movedTo ? movedTo : 'doc1';
        return { ...stored, id, created: existing === undefined };
      },
    },
  } as never;
  const r = await documentIngest({ client, log }).handler({ title: 'T', text: 'body', externalId: 'e', ...extra }, {});
  return { upserts, isError: r.isError === true, text: r.content[0]!.text };
}

test('document_ingest (text mode) upsert writes nothing to a document with other scopes or another owner', async () => {
  const cases: [Record<string, unknown>, { scopes?: string[]; userId?: string }][] = [
    [{ scopes: [] }, { scopes: ['org:o1'], userId: 'me' }],
    [{ scopes: [], userId: 'me' }, { scopes: [] }],
    [{ scopes: [], userId: 'me' }, { scopes: [], userId: 'other' }],
    [{ userId: 'me' }, { scopes: ['org:o1'], userId: 'other' }],
    [{ scopes: [] }, {}],
  ];
  for (const [args, stored] of cases) {
    const r = await ingestText({ upsert: true, ...args }, stored);
    assert.equal(r.isError, true, JSON.stringify([args, stored]));
    assert.match(r.text, /content and ownership were not changed, and the text was not applied/);
    assert.deepEqual(r.upserts, [undefined], 'no request may write');
  }
});

test('document_ingest (text mode) upsert is applied when the ownership matches, and costs a create nothing extra', async () => {
  const match = await ingestText({ upsert: true, scopes: ['org:o1'] }, { scopes: ['org:o1'] });
  assert.equal(match.isError, false, match.text);
  assert.deepEqual(match.upserts, [undefined, true]);
  assert.deepEqual((await ingestText({ upsert: true, scopes: [] })).upserts, [undefined], 'a new document');
  assert.deepEqual((await ingestText({ upsert: true }, { scopes: ['org:o1'] })).upserts, [true], 'nothing to compare');
  assert.deepEqual((await ingestText({ scopes: [] }, { scopes: ['org:o1'] })).upserts, [undefined], 'without upsert nothing is written');
});

test('document_ingest (text mode) says so when the upsert reached another document than the one compared', async () => {
  const r = await ingestText({ upsert: true, scopes: ['org:o1'] }, { scopes: ['org:o1'], movedTo: 'doc2' });
  assert.equal(r.isError, true);
  assert.match(r.text, /another document \(doc2\).*Your text was written to it/);
});

test('document_ingest (file mode) refuses, before sending the file, scopes an existing document does not have', async () => {
  // The API keeps an existing document's ownership on a re-upload. Without this, a file meant to be private would
  // replace the file of a document the whole org can read.
  const r = await ingestFile({ externalId: 'e', scopes: [] }, { stored: ['org:o1'] });
  assert.equal(r.isError, true);
  assert.equal(r.puts, 0);
  assert.match(r.text, /org:o1/);
  assert.match(r.text, /document_update/);
  const upserted = await ingestFile({ externalId: 'e', upsert: true, scopes: ['org:o2'] }, { stored: ['org:o1'] });
  assert.equal(upserted.puts, 0);
  assert.deepEqual(upserted.upserts, [undefined], 'upsert would have written `payload` to a document with other scopes');
  assert.match(upserted.text, /content and ownership were not changed, and the file was not uploaded/);
  assert.match(upserted.text, /another `externalId`/);
  assert.doesNotMatch(upserted.text, /omit/i, 'omitting `scopes` would put the refused file into the shared document');
});

test('document_ingest (file mode) passes on an upload the API itself refuses for its scopes, and sends no file', async () => {
  const r = await ingestFile({ externalId: 'e', scopes: [] }, { stored: ['org:o1'], refusal: new Error('scopes differ') });
  assert.equal(r.isError, true);
  assert.match(r.text, /scopes differ/);
  assert.equal(r.reads, 0);
  assert.equal(r.puts, 0);
});

test('document_ingest (file mode) refuses when the stored scopes cannot be read or are not returned', async () => {
  for (const stored of [new Error('403 documents:r'), undefined]) {
    const r = await ingestFile({ externalId: 'e', scopes: [] }, { stored });
    assert.equal(r.isError, true);
    assert.equal(r.puts, 0);
  }
});

test('folder_create passes scopes through', async () => {
  const s = spy();
  const client = {
    folders: {
      createFolder: async (args: unknown) => {
        s.record('createFolder', args);
        return { id: 'fld1', name: 'N' };
      },
    },
  } as never;
  const tool = folderCreate({ client, log });
  await tool.handler({ name: 'N', scopes: [] }, {});
  const body = (s.calls[0].args as { body: Record<string, unknown> }).body;
  assert.deepEqual(body.scopes, []);
});

// ── filters: `scope` passthrough ─────────────────────────────────────────────

test('record_query (list mode) passes the scope filter through', async () => {
  const s = spy();
  const client = {
    records: {
      listRecords: async (args: unknown) => {
        s.record('listRecords', args);
        return { data: [], nextCursor: null };
      },
    },
  } as never;
  const tool = recordQuery({ client, log });
  await tool.handler({ type: 'memory', scope: 'org:6ba7b810' }, {});
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.scope, 'org:6ba7b810');
});

test('document_query (list mode) passes the scope filter through', async () => {
  const s = spy();
  const client = {
    documents: {
      listDocuments: async (args: unknown) => {
        s.record('listDocuments', args);
        return { data: [], nextCursor: null };
      },
    },
  } as never;
  const tool = documentQuery({ client, log });
  await tool.handler({ scope: 'group:eng-team' }, {});
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.scope, 'group:eng-team');
});

test('hybrid_search passes the scope filter through', async () => {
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
  await tool.handler({ query: 'q', scope: 'org:6ba7b810' }, {});
  const a = s.calls[0].args as Record<string, unknown>;
  assert.equal(a.scope, 'org:6ba7b810');
});

async function* ragStream() {
  yield { event: 'search_results' as const, hits: [{ id: 'd1' }] };
  yield { event: 'content_delta' as const, delta: 'Hi.' };
  yield { event: 'done' as const, inputTokens: 10, outputTokens: 2, model: 'claude-haiku-4-5' };
}

test('rag_ask passes the retrieval scope filter through', async () => {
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
  const r = await tool.handler({ query: 'q', search: { scope: 'org:6ba7b810' } }, {});
  assert.ok(!r.isError);
  const search = (s.calls[0].args as { search: Record<string, unknown> }).search;
  assert.equal(search.scope, 'org:6ba7b810');
});

// ── declaration guard ────────────────────────────────────────────────────────
// The passthrough tests above call `tool.handler(...)` DIRECTLY, which bypasses
// the input schema entirely — so a refactor that dropped `scope`/`scopes` from a
// tool's `inputSchema` (while leaving the handler passthrough) would keep them
// green even though an MCP client could no longer PASS the param. On a public
// surface an undeclared-but-honored param is unreachable. Pin
// the DECLARATION itself.
test('every scope-bearing tool DECLARES its scope/scopes param in inputSchema (client reachability)', () => {
  const deps = { client: {} as never, log };
  for (const [name, tool] of [
    ['record_create', recordCreate(deps)],
    ['document_ingest', documentIngest(deps)],
    ['folder_create', folderCreate(deps)],
  ] as const) {
    assert.ok('scopes' in tool.inputSchema, `${name} must DECLARE the \`scopes\` param in inputSchema`);
  }
  for (const [name, tool] of [
    ['record_query', recordQuery(deps)],
    ['document_query', documentQuery(deps)],
    ['hybrid_search', hybridSearch(deps)],
  ] as const) {
    assert.ok('scope' in tool.inputSchema, `${name} must DECLARE the \`scope\` filter in inputSchema`);
  }
  // rag_ask nests the filter under an optional `search` object — unwrap and pin it.
  const ragSearch = ragAsk(deps).inputSchema.search as {
    unwrap?: () => { shape: Record<string, unknown> };
    shape?: Record<string, unknown>;
  };
  const searchShape = ragSearch.unwrap?.().shape ?? ragSearch.shape;
  assert.ok(searchShape && 'scope' in searchShape, 'rag_ask must DECLARE `search.scope` in inputSchema');
});
