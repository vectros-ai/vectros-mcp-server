/**
 * Resolve a record/document by the caller's `externalId` → the internal Vectros `id`.
 *
 * externalId is unique WITHIN a type, so resolution needs both `type` and `externalId`.
 * This lets record_get / record_update (and the document tools) accept externalId as a
 * first-class selector — the same key the caller passed to create — instead of forcing a
 * manual record_query lookup first (it closes the create-by-externalId / act-by-id
 * asymmetry). The lookup routes through the POST-body variant (sensitive-safe, value never
 * in the URL), mirroring record_query / document_query.
 */
import type { VectrosClient } from '@vectros-ai/sdk';
import { incompleteNotice, pageItems, type Page } from '../paging.js';

export interface Selector {
  id?: string;
  externalId?: string;
  type?: string;
}

export type Resolved = { id: string } | { error: string };

/**
 * Validate that exactly one selector shape was supplied (id XOR externalId+type).
 * `fieldName` is the CALLER's public parameter name for the id selector (e.g.
 * `documentId` for the document tools, `id` for the record tools) — the two
 * messages below must name what the caller actually passed, not this
 * function's internal `Selector.id` field, or the error tells the caller to
 * "fix" a parameter that was never wrong.
 */
function validateSelector(sel: Selector, entity: string, fieldName: string): string | undefined {
  const hasId = sel.id !== undefined && sel.id !== '';
  const hasExt = sel.externalId !== undefined && sel.externalId !== '';
  if (hasId && hasExt) {
    return `Provide either ${fieldName} or externalId (not both) to identify the ${entity}.`;
  }
  if (!hasId && !hasExt) {
    return `Provide ${fieldName}, or externalId + type, to identify the ${entity}.`;
  }
  if (hasExt && (sel.type === undefined || sel.type === '')) {
    return 'type is required when selecting by externalId (externalId is unique within a type).';
  }
  return undefined;
}

/** Said after "no such item" when the API said that its answer may be incomplete, so that nobody creates the item a second time. */
function mayExist(page: Page<unknown>, entity: string): string {
  const { incompleteResults, incompleteReasons } = incompleteNotice(page);
  if (!incompleteResults && !incompleteReasons) return '';
  const why = Array.isArray(incompleteReasons) ? ` (${incompleteReasons.join(', ')})` : '';
  return ` The answer may be incomplete${why}, so the ${entity} may exist.`;
}

export async function resolveRecordIdByExternalId(
  client: VectrosClient,
  sel: Selector,
): Promise<Resolved> {
  const err = validateSelector(sel, 'record', 'id');
  if (err) return { error: err };
  if (sel.id) return { id: sel.id };
  const page = await client.records.lookupRecordsByBody({
    type: sel.type!,
    field: 'externalId',
    value: sel.externalId!,
    limit: 1,
  });
  const items = pageItems(page);
  if (items.length === 0) {
    return { error: `No record of type '${sel.type}' with externalId '${sel.externalId}'.${mayExist(page as Page<unknown>, 'record')}` };
  }
  return { id: items[0].id as string };
}

export async function resolveDocumentIdByExternalId(
  client: VectrosClient,
  sel: Selector,
): Promise<Resolved> {
  const err = validateSelector(sel, 'document', 'documentId');
  if (err) return { error: err };
  if (sel.id) return { id: sel.id };
  const page = await client.documents.lookupDocumentsByBody({
    type: sel.type!,
    field: 'externalId',
    value: sel.externalId!,
    limit: 1,
  });
  const items = pageItems(page);
  if (items.length === 0) {
    return { error: `No document of type '${sel.type}' with externalId '${sel.externalId}'.${mayExist(page as Page<unknown>, 'document')}` };
  }
  return { id: items[0].id as string };
}
