/**
 * list_schemas — wraps `client.schemas.listSchemas()` → `GET /v1/schemas`.
 *
 * Makes `record_query` discoverable: the agent calls `list_schemas`
 * first to learn what record types exist (and which fields are
 * lookup-indexed for exact-match queries), then constructs a valid
 * `record_query` call against one of them.
 *
 * Args are optional ownership filters that pass through to the SDK.
 * Default behavior (no args) returns every schema the credential can
 * see — scoped by AccessProfile for `ssk_*` keys.
 *
 * `listSchemas` returns the `{ data, nextCursor }` page
 * envelope (page size 20, server-capped at 100). We
 * DRAIN every page and serialize the flat list of schemas, or
 * `{ data, incompleteResults, incompleteReasons }` when a page said that
 * it may be incomplete. See src/paging.ts.
 *
 * Every type is listed: no result cap applies, because the catalog is the
 * point of this tool. So that a real catalog fits an agent's context, the
 * list is an index; with `recordType` the answer is that type's schema (see
 * src/schema-answers.ts for both).
 */
import { z } from 'zod';
import type { Vectros } from '@vectros-ai/sdk';
import type { ToolFactory, ToolResult } from './types.js';
import { toolError } from './errors.js';
import { drainAnswer } from '../paging.js';
import { schemaDetail, schemaIndex } from '../schema-answers.js';

const inputSchema = {
  userId: z
    .string()
    .optional()
    .describe(
      'Filter to schemas visible to a specific user. Optional; default returns all schemas the credential can see.',
    ),
  scope: z
    .string()
    .optional()
    .describe(
      'Filter to schemas carrying this scope value, in `namespace:value` form (e.g. "org:<uuid>", ' +
        '"group:eng-team"). `org` and `client` are reserved namespace names, registered like any other. Optional; default returns all ' +
        'schemas the credential can see.',
    ),
  surface: z
    .enum(['record', 'document', 'user', 'entity'])
    .optional()
    .describe(
      'Filter to schemas bindable to this surface — e.g. `document` to list only document types, or `record` ' +
        'for record types. Identity entities in any namespace (org/client/one you registered) bind under the ' +
        'single `entity` surface; `user` and `entity` are account-wide. Optional.',
    ),
  recordType: z
    .string()
    .optional()
    .describe(
      'Resolve the single schema for this record type (its natural handle, e.g. "patient") instead of listing — ' +
        'returns a one-element result, or empty if none. Combine with `surface=user|entity` for an identity ' +
        'schema. Takes precedence over userId. Optional.',
    ),
};

const listSchemas: ToolFactory = ({ client, log }) => ({
  name: 'list_schemas',
  title: 'List record schemas',
  description:
    'List the types you can use (e.g. "patient", "clinical_note"): for each one its `id`, `typeName`, `displayName`, `description` (cut at 200 characters), `allowedSurfaces`, ' +
    '`fields` (name and type) and `lookupFields` (each entry as a lookup takes it in `field`). `basedOn` marks a customized copy of a type, ' +
    'and `active: false` a type you cannot create records of. ' +
    'Before you filter or sort, look up by range or prefix, look up a field with a fixed set of values (`enum`), or write, call it again with `recordType` (and the same `surface` for a user or entity type): ' +
    'that shows the full definition, such as required fields, allowed values, filters, sorting and writing rules. ' +
    'There, a setting that is not shown is not set, and a flag that is not shown has its default value. ' +
    'A type published for anonymous reads then carries `publicView`: mode `record` makes every declared field public (image ' +
    'fields too, as image objects with a public address), mode `projection` only the fields it lists; records of such a type also show their `publicId` and ' +
    '`publicState`. ' +
    'This server reads with your own credential only; it has no anonymous public-read tool. ' +
    'Use this to discover what record types exist before calling `record_query`. ' +
    'Filter with `surface` (record/document/user/entity — e.g. only document types), `recordType` (resolve ' +
    'one schema by its type name), or `userId`/`scope`; default lists every type the credential can see. ' +
    'The answer is an array of schemas; if it may be incomplete, it is `{ data, incompleteResults, incompleteReasons }` with the schemas in `data`.',
  inputSchema,
  // A pure read — never creates, modifies, or deletes anything server-side.
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  handler: async (args): Promise<ToolResult> => {
    const userId = args.userId as string | undefined;
    const scope = args.scope as string | undefined;
    const surface = args.surface as 'record' | 'document' | 'user' | 'entity' | undefined;
    const recordType = args.recordType as string | undefined;
    try {
      // Drain the paged envelope into the full catalog: a flat array, unless a page said it may be incomplete.
      const answer = await drainAnswer<Vectros.SchemaResponse>((startFrom) =>
        client.schemas.listSchemas({ userId, scope, surface, recordType, startFrom }),
      );
      log.debug(
        { tool: 'list_schemas', userId, scope, surface, recordType, returned: (Array.isArray(answer) ? answer : answer.data).length },
        'list_schemas ok',
      );
      return {
        content: [{ type: 'text', text: JSON.stringify(recordType?.trim() ? schemaDetail(answer) : schemaIndex(answer)) }],
      };
    } catch (err) {
      log.warn({ tool: 'list_schemas', err: String(err) }, 'list_schemas failed');
      return toolError('list_schemas', err);
    }
  },
});

export default listSchemas;
