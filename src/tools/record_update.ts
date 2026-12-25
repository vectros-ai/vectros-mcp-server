/**
 * record_update — update a record's fields. Wraps `client.records.patchRecord()`
 * (RFC-7386 JSON Merge Patch).
 *
 * The caller's `fields` are sent as the patch payload: the server DEEP-MERGES
 * them into the stored payload — keys you send overwrite (recursing into nested
 * objects), a key set to `null` is deleted, and keys you omit are preserved. No
 * read-modify-write and no race window.
 * `typeName`/`schemaId` are immutable and must not be sent on a patch.
 *
 * Optimistic concurrency: pass the `version` you last read as `expectedVersion`.
 * If the record changed since, the server rejects with a 409 conflict — re-read
 * (record_get) and retry. Without `expectedVersion` an update still fails with a 409 when it meets another change to the same item at the same moment.
 *
 * Requires the credential to allow `records:u`.
 */
import { z } from 'zod';
import type { Vectros } from '@vectros-ai/sdk';
import type { ToolFactory, ToolResult } from './types.js';
import { toolError } from './errors.js';
import { resolveRecordIdByExternalId } from './resolve-external-id.js';

const inputSchema = {
  id: z
    .string()
    .optional()
    .describe('The Vectros record id to update. Provide this OR externalId+type.'),
  externalId: z
    .string()
    .optional()
    .describe(
      'Your caller-owned externalId — an alternative selector to `id` (requires `type`). Updates the record ' +
        'you created under that externalId without a manual record_query lookup first.',
    ),
  type: z
    .string()
    .optional()
    .describe('Record type — REQUIRED when selecting by `externalId` (externalId is unique within a type).'),
  fields: z
    .record(z.string(), z.unknown())
    .describe(
      'Field→value changes DEEP-MERGED into the existing payload: keys you send overwrite (recursing into ' +
        'nested objects), a key set to `null` is deleted, and unspecified fields are preserved.',
    ),
  status: z
    .string()
    .optional()
    .describe(
      'Record lifecycle status: `ARCHIVED` takes the record out of search and recall but keeps it stored, readable by ' +
        'id, by lookup and in lists; `ACTIVE` restores it. Omit to leave it unchanged. To change only the status, pass `fields: {}`.',
    ),
  expectedVersion: z
    .number()
    .int()
    .optional()
    .describe(
      'Optimistic concurrency: the version you last read. If the record changed since, the update is ' +
        'refused as a conflict (re-read and retry). Omit it to update whatever version is current: an update that meets another change to the same record at the same moment is still refused as a conflict.',
    ),
};

const recordUpdate: ToolFactory = ({ client, log }) => ({
  name: 'record_update',
  title: 'Update a record by id or externalId',
  description:
    'Update a record — select it by its Vectros `id` OR by your own `externalId` + `type` (the same key you ' +
    'passed to record_create, resolved for you). The provided `fields` are DEEP-MERGED into the existing ' +
    'payload (unspecified fields are preserved; a field set to `null` is deleted). Pass `expectedVersion` ' +
    '(the version you last read) for safe concurrent edits — a stale update is refused (409). Use `status` ' +
    '(`ARCHIVED` or `ACTIVE`) to archive or restore without deleting. Requires the key to allow records:u.',
  inputSchema,
  // A JSON Merge Patch — overwrites the fields it names, so it can destroy a prior field
  // value the caller did not mean to lose. Re-applying the same patch converges to the
  // same state, so it is idempotent.
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  handler: async (args): Promise<ToolResult> => {
    const id = args.id as string | undefined;
    const externalId = args.externalId as string | undefined;
    const type = args.type as string | undefined;
    const fields = args.fields as Record<string, unknown>;
    const status = args.status as Vectros.RecordRequest.Status | undefined;
    const expectedVersion = args.expectedVersion as number | undefined;
    try {
      const resolved = await resolveRecordIdByExternalId(client, { id, externalId, type });
      if ('error' in resolved) return toolError('record_update', new Error(resolved.error));
      // RFC-7386 merge-patch: send only what's changing. typeName/schemaId are
      // immutable and rejected if present, so they are intentionally omitted.
      const body: Vectros.RecordRequest = { payload: fields };
      if (status !== undefined) body.status = status;
      if (expectedVersion !== undefined) body.expectedVersion = expectedVersion;

      const updated = await client.records.patchRecord({ id: resolved.id, body });
      log.debug({ tool: 'record_update', id: resolved.id, externalId }, 'record_update ok');
      return { content: [{ type: 'text', text: JSON.stringify(updated, null, 2) }] };
    } catch (err) {
      log.warn({ tool: 'record_update', id, externalId, type, err: String(err) }, 'record_update failed');
      return toolError('record_update', err);
    }
  },
});

export default recordUpdate;
