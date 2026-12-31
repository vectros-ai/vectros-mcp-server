/**
 * What the schema catalog answers with and without a type's name, and how long the list gets.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import pino from 'pino';
import listSchemas from '../../src/tools/list_schemas.js';
import recordGet from '../../src/tools/record_get.js';
import hybridSearch from '../../src/tools/hybrid_search.js';
import schemasResource from '../../src/resources/schemas.js';

const log = pino({ level: 'silent' });

type Json = Record<string, unknown>;

/** Schemas as the API answers them (a customized copy and an inactive type among them), and both answers for each. */
const { schemas: SCHEMAS, index: INDEX, detail: DETAIL } = JSON.parse(
  readFileSync(new URL('../fixtures/schema-answers.json', import.meta.url), 'utf8'),
) as { schemas: Json[]; index: Json[]; detail: Json[] };

const NOTICE = { incompleteResults: true, incompleteReasons: ['memberships_limited'] };

/** Answers `listSchemas` in pages of 20, as the API does. */
function clientFor(schemas: Json[], notice: Json = {}): never {
  return {
    schemas: {
      listSchemas: async ({ startFrom, recordType }: { startFrom?: string; recordType?: string }) => {
        const all = recordType?.trim() ? schemas.filter((s) => s.typeName === recordType) : schemas;
        const at = Number(startFrom ?? 0);
        return { data: all.slice(at, at + 20), nextCursor: at + 20 < all.length ? String(at + 20) : null, ...notice };
      },
    },
  } as never;
}

async function catalogText(schemas: Json[], args: Json = {}, notice: Json = {}): Promise<string> {
  const r = await listSchemas({ client: clientFor(schemas, notice), log }).handler(args, {});
  assert.notEqual(r.isError, true, r.content[0]!.text);
  return r.content[0]!.text;
}

test('without a type, the answer is an index of the types', async () => {
  assert.deepEqual(JSON.parse(await catalogText(SCHEMAS)), INDEX);
  assert.deepEqual(JSON.parse(await catalogText(SCHEMAS, { surface: 'record' })), INDEX);
});

test('the schemas resource answers the same text as list_schemas without arguments', async () => {
  assert.equal(await schemasResource({ client: clientFor(SCHEMAS), log }).read(), await catalogText(SCHEMAS));
});

test('a blank recordType counts as none, as the API treats it', async () => {
  for (const recordType of ['', '  ']) assert.deepEqual(JSON.parse(await catalogText(SCHEMAS, { recordType })), INDEX);
});

test('recordType answers the schema without what is not set or has its default, and keeps every false that says something', async () => {
  for (const [i, schema] of SCHEMAS.entries()) {
    assert.deepEqual(JSON.parse(await catalogText([schema], { recordType: schema.typeName })), [DETAIL[i]]);
  }
});

test('the index cuts a long description after 200 characters, and recordType has all of it', () => {
  const [full, cut] = [SCHEMAS[1]!.description as string, INDEX[1]!.description as string];
  assert.equal([...cut].length, 201);
  assert.ok(cut.endsWith('…') && full.startsWith(cut.slice(0, -1)));
  assert.equal(DETAIL[1]!.description, full);
});

test('the surface goes with the recordType, which finds the types of users and entities', async () => {
  let sent: Json = {};
  const client = { schemas: { listSchemas: async (args: Json) => { sent = args; return { data: [SCHEMAS[0]], nextCursor: null }; } } } as never;
  const r = await listSchemas({ client, log }).handler({ surface: 'entity', recordType: 'visit' }, {});
  assert.equal(sent.surface, 'entity');
  assert.equal(sent.recordType, 'visit');
  assert.deepEqual(JSON.parse(r.content[0]!.text), [DETAIL[0]]);
});

test('the notice of an incomplete catalog stays, with a type, without one, and when no schema was read', async () => {
  assert.deepEqual(JSON.parse(await catalogText(SCHEMAS, {}, NOTICE)), { data: INDEX, ...NOTICE });
  assert.deepEqual(JSON.parse(await catalogText(SCHEMAS, { recordType: 'old_form' }, NOTICE)), { data: [DETAIL[2]], ...NOTICE });
  assert.deepEqual(JSON.parse(await catalogText([], {}, NOTICE)), { data: [], ...NOTICE });
});

/** 55 types with 473 fields: a large app. */
function largeCatalog(): Json[] {
  const types = ['string', 'string', 'enum', 'number', 'instant', 'reference', 'boolean', 'array', 'geo'];
  let left = 473;
  return Array.from({ length: 55 }, (_, i) => {
    const count = Math.ceil(left / (55 - i));
    left -= count;
    return {
      id: `6ba7b810-9dad-11d1-80b4-00c04fd4${1000 + i}`,
      typeName: `treatment_plan_${i}`,
      displayName: `Treatment plan ${i}`,
      description: null,
      fields: Array.from({ length: count }, (_, n) => ({
        fieldId: `responsible${n}`, fieldType: types[n % types.length], itemType: types[n % types.length] === 'array' ? 'string' : null,
        required: n === 0, searchable: false, filterable: n % 2 === 0, description: 'What this field holds, and who fills it in.',
        validation: null, enumValues: null, sensitive: false, inline: false,
      })),
      lookupFields: [
        { fieldName: 'responsible0', fieldNames: null, unique: true, rangeEnabled: false, sortBy: null, allowOverflow: false },
        { fieldName: null, fieldNames: ['responsible2', 'responsible5'], unique: false, rangeEnabled: false, sortBy: null, allowOverflow: false },
      ],
      indexMode: 'HYBRID', allowedSurfaces: ['record'], active: true, schemaVersion: 4,
      createdAt: '2026-01-15T09:30:00Z', updatedAt: '2026-01-15T10:45:00Z',
    };
  });
}

test("a catalog of 55 types and 473 fields fits an agent's context", async () => {
  const catalog = largeCatalog();
  assert.equal(catalog.flatMap((s) => s.fields as Json[]).length, 473);
  const text = await catalogText(catalog);
  assert.equal((JSON.parse(text) as Json[]).length, 55, 'every type is listed');
  assert.ok(text.length < 25_000, `the index has ${text.length} characters`);
});

test('hybrid_search keeps a result that fits its limit only without indentation', async () => {
  const results = Array.from({ length: 50 }, (_, i) => ({
    documentId: `doc-${i}`, chunkText: 'x'.repeat(180), textScore: 0.5, payload: { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 },
  }));
  const client = { search: { content: async () => ({ results, totalResults: 50, searchTimeMs: 1 }) } } as never;
  const text = (await hybridSearch({ client, log }).handler({ query: 'q', limit: 50 }, {})).content[0]!.text;
  const answer = JSON.parse(text) as { results: unknown[]; truncated?: boolean };
  assert.equal(answer.results.length, 50);
  assert.equal(answer.truncated, undefined);
  assert.ok(JSON.stringify(answer, null, 2).length > 24_000, 'control: with indentation it is over the limit');
});

test('a record keeps its null, false and empty values', async () => {
  const record = { id: 'r1', typeName: 'visit', payload: { required: false, note: null, tags: [], extra: {}, title: '' } };
  const r = await recordGet({ client: { records: { getRecord: async () => record } } as never, log }).handler({ id: 'r1' }, {});
  assert.deepEqual((JSON.parse(r.content[0]!.text) as Json).payload, record.payload);
});

test('no tool or resource indents its JSON', () => {
  for (const dir of ['tools', 'resources']) {
    const url = new URL(`../../src/${dir}/`, import.meta.url);
    for (const file of readdirSync(url)) {
      assert.doesNotMatch(readFileSync(new URL(file, url), 'utf8'), /\bnull,\s*(?:2|'\s+')\s*,?\s*\)/, `${dir}/${file}`);
    }
  }
});
