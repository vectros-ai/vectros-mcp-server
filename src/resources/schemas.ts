/**
 * schemas resource at `vectros://schemas`.
 *
 * Parallel to the `list_schemas` tool — same data, different access
 * pattern. MCP clients can list/read resources passively (without
 * a tool call) to surface ambient context to the agent.
 *
 * Returns an index of the schema catalog as JSON text (mimeType
 * application/json; see src/schema-answers.ts). Honors the credential's AccessProfile scope —
 * exactly what `list_schemas` returns with no filters.
 *
 * `listSchemas` returns the `{ data, nextCursor }` page envelope (SDK
 * 0.23); we drain every page into a flat list so the
 * resource body stays a bare array — or the array beside the notice when a
 * page said that it may be incomplete — in lockstep with the `list_schemas`
 * tool. See src/paging.ts.
 */
import type { Vectros } from '@vectros-ai/sdk';
import type { ResourceFactory } from './types.js';
import { drainAnswer } from '../paging.js';
import { schemaIndex } from '../schema-answers.js';

const schemasResource: ResourceFactory = ({ client }) => ({
  name: 'schemas',
  uri: 'vectros://schemas',
  title: 'Record schema catalog',
  description:
    'The types visible to the current credential (e.g. "patient", "clinical_note"), with a short description, the name and type of ' +
    'each field and the lookup fields. Equivalent to calling the `list_schemas` tool without arguments.',
  mimeType: 'application/json',
  read: async (): Promise<string> => {
    const answer = await drainAnswer<Vectros.SchemaResponse>((startFrom) =>
      client.schemas.listSchemas({ startFrom }),
    );
    return JSON.stringify(schemaIndex(answer));
  },
});

export default schemasResource;
