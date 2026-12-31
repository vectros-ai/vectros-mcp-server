/**
 * Wire-level pin for the ownership-scope contract.
 *
 * The tool tests use a mock client, which cannot prove the pinned SDK actually
 * SERIALIZES the ownership signal onto the wire. The load-bearing distinction is
 * `scopes: []` (the caller-only PRIVATE tier) vs. `scopes` omitted (default
 * identity ownership). If the SDK pruned an empty array, a "private" create would
 * silently be stamped with the credential's full identity — a tenant-visibility
 * regression no mock catches. This constructs the REAL SDK client over a stubbed
 * fetch and asserts the exact bytes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { VectrosClient } from '@vectros-ai/sdk';
import documentIngest from '../../src/tools/document_ingest.js';

/** Run one createRecord through the real SDK and return the serialized request body. */
async function capturedBody(scopes?: string[]): Promise<string> {
  const orig = globalThis.fetch;
  let body = '';
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    body = init?.body != null ? String(init.body) : '';
    return new Response(JSON.stringify({ id: 'x', externalId: 'probe', scopes: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const client = new VectrosClient({ token: 'ssk_live_test', environment: 'https://api.staging.vectros.ai' });
    const req: Record<string, unknown> = {
      typeName: 'memory',
      externalId: 'probe',
      payload: { title: 't', body: 'b', kind: 'project' },
    };
    if (scopes !== undefined) req.scopes = scopes;
    await client.records.createRecord({ body: req } as never).catch(() => {});
  } finally {
    globalThis.fetch = orig;
  }
  return body;
}

test('scopes:[] (private tier) is serialized on the wire, NOT pruned as empty', async () => {
  const body = await capturedBody([]);
  assert.ok(body.includes('"scopes":[]'), `expected "scopes":[] on the wire, got: ${body}`);
});

test('scopes omitted sends NO scopes key (default identity ownership) — distinct from []', async () => {
  const body = await capturedBody(undefined);
  assert.ok(!body.includes('"scopes"'), `expected no scopes key when omitted, got: ${body}`);
});

test('a populated scopes array is carried verbatim', async () => {
  const body = await capturedBody(['group:eng']);
  assert.ok(body.includes('"scopes":["group:eng"]'), `expected the scope value on the wire, got: ${body}`);
});

/** The same proof for a file upload's own request type. */
async function capturedUploadBody(scopes?: string[], ocr?: 'on' | 'off'): Promise<Record<string, unknown>> {
  const orig = globalThis.fetch;
  let body = '{}';
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    body = String(init?.body);
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const client = new VectrosClient({ token: 'ssk_live_test', environment: 'https://api.staging.vectros.ai' });
    await client.documents.uploadDocument({ fileName: 'a.txt', fileType: 'text/plain', size: 1, scopes, ocr });
  } finally {
    globalThis.fetch = orig;
  }
  return JSON.parse(body) as Record<string, unknown>;
}

test('uploadDocument: scopes absent, empty and populated all reach the wire as given', async () => {
  assert.equal('scopes' in (await capturedUploadBody(undefined)), false);
  assert.deepEqual((await capturedUploadBody([])).scopes, []);
  assert.deepEqual((await capturedUploadBody(['group:eng'])).scopes, ['group:eng']);
});

test('uploadDocument: ocr reaches the wire as given, and is absent when omitted', async () => {
  assert.equal('ocr' in (await capturedUploadBody()), false);
  for (const ocr of ['on', 'off'] as const) assert.equal((await capturedUploadBody(undefined, ocr)).ocr, ocr);
});

test('document_ingest: ocr is in both upload requests when the ownership is compared before an upsert', async () => {
  const orig = globalThis.fetch;
  const uploads: [upsert: string | null, ocr: unknown][] = [];
  globalThis.fetch = (async (url: unknown, init?: { method?: string; body?: unknown }) => {
    const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (String(url).startsWith('https://upload.test/')) return new Response('', { status: 200 });
    if (init?.method === 'POST') {
      const { ocr } = JSON.parse(String(init.body)) as { ocr?: unknown };
      uploads.push([new URL(String(url)).searchParams.get('upsert'), ocr]);
      return answer({ id: 'doc1', created: false, uploadUrl: 'https://upload.test/x' });
    }
    return answer({ id: 'doc1', scopes: ['group:eng'] });
  }) as typeof fetch;
  const dir = await mkdtemp(join(tmpdir(), 'mcp-ocr-wire-'));
  try {
    await writeFile(join(dir, 'scan.pdf'), 'x');
    const client = new VectrosClient({ token: 'ssk_live_test', environment: 'https://api.staging.vectros.ai' });
    const tool = documentIngest({ client, log: pino({ level: 'silent' }), ingestRoot: dir } as never);
    const r = await tool.handler(
      { title: 'Scan', filePath: 'scan.pdf', schemaId: 'sch1', externalId: 'e1', scopes: ['group:eng'], upsert: true, ocr: 'off' },
      {} as never,
    );
    assert.notEqual(r.isError, true, JSON.stringify(r.content));
    assert.deepEqual(uploads, [[null, 'off'], ['true', 'off']]);
  } finally {
    globalThis.fetch = orig;
    await rm(dir, { recursive: true, force: true });
  }
});
