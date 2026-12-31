/**
 * What the schema catalog answers: an index of all types, or the schema of one type.
 *
 * The complete schemas of a real catalog do not fit an agent's context, and an agent needs only one or two of them.
 * So the list is an index, and asking for one type by name returns its schema without what says nothing: the settings
 * that are not set, and the flags that have their default.
 *
 * For schemas only. In a record or a document, null, false and empty values are the customer's data.
 */
import type { Vectros } from '@vectros-ai/sdk';

type Catalog = Vectros.SchemaResponse[] | { data: Vectros.SchemaResponse[] };

/** How much of a type's description the index shows, in characters. */
const INDEX_DESCRIPTION_CHARS = 200;

/**
 * The flags whose default is `false`, so that leaving them out loses nothing. A flag that is not here is kept when it
 * is `false`, because there it says something: `active`, and the capabilities `auditHistory` and `validateReferences`
 * default to true, and `readAccessLog` overrides the app context's setting.
 */
const FALSE_BY_DEFAULT = new Set([
  // fields
  'required', 'searchable', 'filterable', 'sensitive', 'inline',
  // lookups
  'unique', 'rangeEnabled', 'allowOverflow',
  // capabilities
  'strict', 'ttlEligible', 'triggersEnabled',
  // render hints and the public view
  'displayField', 'purgeListsOnChange',
]);

/** Drops the properties that are not set. List elements stay as they are: a list holds values someone declared. */
function withoutUnset(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutUnset);
  if (value === null || typeof value !== 'object') return value;
  const source = value as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(source)) {
    const v = withoutUnset(raw);
    if (v === null || v === undefined || (typeof v === 'object' && Object.keys(v).length === 0)) continue;
    // A `geo` field is filterable unless it says otherwise.
    if (v === false && FALSE_BY_DEFAULT.has(key) && !(key === 'filterable' && source.fieldType === 'geo')) continue;
    kept[key] = v;
  }
  return kept;
}

function detailOf(schema: Vectros.SchemaResponse): Record<string, unknown> {
  const { writePolicy, ...rest } = schema;
  // The write policy stays as it is: an empty list there closes an operation to everyone.
  return { ...(withoutUnset(rest) as Record<string, unknown>), writePolicy: writePolicy ?? undefined };
}

function shortened(description: string | null | undefined): string | undefined {
  if (!description) return undefined;
  const chars = [...description];
  return chars.length > INDEX_DESCRIPTION_CHARS ? `${chars.slice(0, INDEX_DESCRIPTION_CHARS).join('')}…` : description;
}

function indexEntryOf(schema: Vectros.SchemaResponse): Record<string, unknown> {
  return {
    id: schema.id,
    typeName: schema.typeName,
    displayName: schema.displayName ?? undefined,
    description: shortened(schema.description),
    allowedSurfaces: schema.allowedSurfaces,
    // A customized copy has the name of the type it is based on, so this tells the two apart.
    basedOn: schema.basedOn ?? undefined,
    // No record can be created with an inactive type.
    active: schema.active === false ? false : undefined,
    fields: Object.fromEntries(
      (schema.fields ?? []).map((f) => [f.fieldId, f.itemType ? `${f.fieldType}[${f.itemType}]` : f.fieldType]),
    ),
    // Each entry is what a lookup takes as `field`: one name, or the names of a lookup over several fields, in order.
    lookupFields: (schema.lookupFields ?? []).map((l) => (l.fieldNames?.length ? l.fieldNames.join(',') : l.fieldName)),
  };
}

/** Each schema of a drained answer, in the shape it came in: a plain array, or `data` beside the notice. */
function eachSchema(answer: Catalog, of: (schema: Vectros.SchemaResponse) => unknown): unknown {
  return Array.isArray(answer) ? answer.map(of) : { ...answer, data: answer.data.map(of) };
}

/** The index of all types. */
export const schemaIndex = (answer: Catalog): unknown => eachSchema(answer, indexEntryOf);

/** The schema of the type that was asked for by name. */
export const schemaDetail = (answer: Catalog): unknown => eachSchema(answer, detailOf);
