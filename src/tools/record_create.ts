/**
 * record_create — create a structured record. Wraps `client.records.createRecord()`.
 *
 * The agent supplies the human-friendly `type` (typeName) and the server resolves
 * the schema from it (recordType is unique per tenant + context), so the agent
 * never carries schema ids and the tool makes a single round-trip — no schema
 * pre-fetch.
 *
 * Idempotent by `externalId`: re-creating with the same externalId returns the
 * existing record rather than duplicating.
 *
 * Requires the credential to allow `records:c` to create. Being returned an
 * existing record on a collision additionally requires `records:r` for that
 * type — a `records:c`-only key gets a clean "already exists" error instead
 * of the record (the tool never tears down the session).
 */
import { z } from 'zod';
import type { Vectros } from '@vectros-ai/sdk';
import type { ToolFactory, ToolResult } from './types.js';
import { toolError } from './errors.js';
import { MAX_OWNERSHIP_SCOPES } from './limits.js';
import { createOptions } from './create-once.js';

const inputSchema = {
  type: z
    .string()
    .min(1, 'type is required')
    .describe('Record type / schema name (e.g. "task"). Must match an existing schema — see list_schemas.'),
  fields: z
    .record(z.string(), z.unknown())
    .describe(
      'The record payload — a JSON object of field→value, validated against the type schema. ' +
        'Call `list_schemas` with `recordType` to learn required fields, types, and enum values. Every number must fall within ' +
        'the signed 64-bit range (a value outside it, or with >38 significant digits, is refused with a 400 ' +
        'naming the field) — send a larger whole number (e.g. a big external id) as a STRING, which stores ' +
        'it exactly and supports exact-match lookup.',
    ),
  externalId: z
    .string()
    .optional()
    .describe(
      'Stable caller-supplied id. Immutable; unique per type. Re-creating with the same externalId ' +
        'returns the existing record (idempotent) — use it to make creates safely retryable.',
    ),
  indexMode: z
    .enum(['HYBRID', 'SEMANTIC', 'TEXT', 'NONE'])
    .optional()
    .describe(
      'Search-index strategy for this record, set at create only (immutable after). HYBRID (BM25 + dense), ' +
        'SEMANTIC (dense only), TEXT (BM25 only), NONE (store-only — never appears in hybrid_search/rag_ask; ' +
        'still retrievable by id and structured-field lookup). Omit to inherit the type schema\'s default; if ' +
        'the schema default is NONE and you want this record searchable, set it here. A mode you set here cannot be changed ' +
        "later; a record without one follows its type's default, also when that default changes (at the record's next " +
        'write or in a backfill).',
    ),
  status: z
    .string()
    .optional()
    .describe(
      'Record lifecycle status: `ACTIVE` (the default) or `ARCHIVED`. An archived record is left out of search and recall ' +
        'but stays stored, readable by id, by lookup and in lists.',
    ),
  folderId: z.string().optional().describe('Group this record into a folder.'),
  userId: z.string().optional().describe('Owning user id.'),
  scopes: z
    .array(z.string())
    .max(MAX_OWNERSHIP_SCOPES, `scopes accepts at most ${MAX_OWNERSHIP_SCOPES} entries`)
    .optional()
    .describe(
      'Scope ownership as `namespace:value` entries, at most 2 (e.g. ["org:<uuid>", "group:eng-team"]). ' +
        '`org` and `client` are reserved namespace names, registered like any other; others are ' +
        'namespaces you registered yourself. This is the ' +
        'record\'s COMPLETE scope declaration, and each entry must fall inside the `data_scope` of a ' +
        'single clause of your credential that also grants this write — your identity supplies the ' +
        'DEFAULT when you state none, it does not limit which value you may state. ' +
        'An empty array `[]` creates a PRIVATE record owned by the calling user alone. Omit to stamp the ' +
        'credential\'s full identity — the default.',
    ),
};

const recordCreate: ToolFactory = ({ client, log }) => ({
  name: 'record_create',
  title: 'Create a record',
  description:
    'Create a structured record of a given type. Provide `type` and `fields` (the payload, validated ' +
    'against the type schema — call `list_schemas` with `recordType` first to learn required fields and enums). Idempotent ' +
    'by `externalId`. Requires the key to allow records:c (and records:r to receive the existing record ' +
    'on a collision).',
  inputSchema,
  // Creates, never modifies or deletes an existing record. Idempotent ONLY when the caller
  // supplies `externalId` (optional, per the doc comment above) — re-creating with the same
  // one returns the existing record rather than duplicating it. `externalId` is not required,
  // so annotated for the less-safe default (omit it, and a retry creates a second record),
  // not the safer opt-in — same standard applied to record_batch_write, which has the
  // identical optional-externalId shape.
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  handler: async (args): Promise<ToolResult> => {
    const type = args.type as string;
    try {
      // The server resolves the schema from `typeName` — pass it directly, no
      // schemaId pre-fetch. An unknown type returns a clean 4xx from the API.
      const created = await client.records.createRecord({
        body: {
          typeName: type,
          payload: args.fields as Record<string, unknown>,
          externalId: args.externalId as string | undefined,
          indexMode: args.indexMode as 'HYBRID' | 'SEMANTIC' | 'TEXT' | 'NONE' | undefined,
          status: args.status as Vectros.RecordRequest.Status | undefined,
          folderId: args.folderId as string | undefined,
          userId: args.userId as string | undefined,
          scopes: args.scopes as string[] | undefined,
        },
      }, createOptions(args.externalId as string | undefined));
      log.debug({ tool: 'record_create', type, id: created.id }, 'record_create ok');
      return { content: [{ type: 'text', text: JSON.stringify(created) }] };
    } catch (err) {
      log.warn({ tool: 'record_create', type, err: String(err) }, 'record_create failed');
      return toolError('record_create', err);
    }
  },
});

export default recordCreate;
