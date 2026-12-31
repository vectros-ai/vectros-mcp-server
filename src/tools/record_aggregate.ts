/**
 * record_aggregate — count, and aggregate, the records a lookup or a list would return, in one call
 * on the server: `POST /v1/records/aggregate`.
 *
 * The answer is never an estimate. When a call reaches its per-call limit (records examined,
 * data processed, or time) it says so with `complete: false`, `count` is then a lower
 * bound, and `nextCursor` continues from where it stopped. This tool surfaces the response as the
 * API returns it, so the agent sees `complete` and the cursor and can decide whether to continue.
 *
 * The request is checked here for what can be checked without the schema: one lookup mode at most,
 * a field for every metric but `count`. Field rules that need the schema (inline, not sensitive,
 * the right type for the operation) are the API's, and its refusal reaches the agent verbatim.
 */
import type { Vectros } from '@vectros-ai/sdk';
import { z } from 'zod';
import type { ToolFactory, ToolResult } from './types.js';
import { toolError } from './errors.js';

/** The API's own ceiling on records examined in one call. */
const MAX_EXAMINED = 10_000;
/** The most metrics one call of this tool asks for. */
const MAX_METRICS = 20;

/** The request body the endpoint takes. */
export type AggregateRequest = Vectros.RecordAggregateRequest;

const inputSchema = {
  type: z.string().min(1).describe('Record type / schema name to aggregate over (e.g. "invoice").'),
  field: z
    .string()
    .optional()
    .describe(
      'Narrow to the records a lookup would return: the lookup field, with exactly one of `value`, `values`, ' +
        '`from`+`to` or `prefix` — the same rules as record_query lookup mode (including `externalId` and ' +
        'comma-joined composite lookups). Omit to aggregate over every record of the type.',
    ),
  value: z.string().optional().describe('Lookup match (equality): exact value for `field`.'),
  values: z
    .array(z.string())
    .min(1)
    .max(3)
    .optional()
    .describe('Lookup match (composite equality): one value per field of a composite lookup, a leading run of them.'),
  from: z.string().optional().describe('Lookup match (range): inclusive lower bound; requires `to`.'),
  to: z.string().optional().describe('Lookup match (range): inclusive upper bound; requires `from`.'),
  prefix: z.string().optional().describe('Lookup match (prefix): values starting with this.'),
  sortFrom: z
    .string()
    .optional()
    .describe("Lookup match: inclusive lower bound on the lookup's sort key, narrowing a `value`/`values` match."),
  sortTo: z
    .string()
    .optional()
    .describe("Lookup match: inclusive upper bound on the lookup's sort key."),
  userId: z.string().optional().describe('Only records owned by this user (a Vectros user UUID).'),
  scope: z
    .string()
    .optional()
    .describe('Only records carrying this scope value, in `namespace:value` form (e.g. "group:eng-team").'),
  metrics: z
    .array(
      z.strictObject({
        op: z.enum(['count', 'sum', 'min', 'max', 'avg']).describe('The aggregate.'),
        field: z
          .string()
          .optional()
          .describe('The field to aggregate; required for every op but `count`.'),
      }),
    )
    .max(MAX_METRICS)
    .optional()
    .describe(
      `Aggregates to compute besides the count, which is always returned (at most ${MAX_METRICS}). \`sum\` and \`avg\` ` +
        'need a number field; `min` and `max` a number, date or instant field.',
    ),
  groupBy: z
    .string()
    .optional()
    .describe('Group the count by this field: up to 100 values with their counts, largest first.'),
  maxExamined: z
    .number()
    .int()
    .min(1)
    .max(MAX_EXAMINED)
    .optional()
    .describe(`The most records this call examines before it stops (1-${MAX_EXAMINED}, the default).`),
  startFrom: z
    .string()
    .optional()
    .describe('Continue an incomplete aggregate: the `nextCursor` of the previous call, with every other argument unchanged.'),
};

/**
 * Builds the request body from the tool's arguments, or returns the reason the arguments are refused. A blank or
 * whitespace-only string counts as absent, except in `userId` and `scope`: a blank owner filter is sent as it is, and
 * the API refuses it. Dropped, it would count every owner's records without saying so. The checks are record_query's
 * lookup checks, so a match refused there is refused here with the same reason.
 */
export function buildAggregateRequest(args: Record<string, unknown>): AggregateRequest | string {
  const str = (k: string): string | undefined =>
    typeof args[k] === 'string' && (args[k] as string).trim() !== '' ? (args[k] as string) : undefined;
  const values = Array.isArray(args.values) ? (args.values as string[]) : undefined;
  const rawField = str('field');
  // A composite lookup's identity is its field names joined with a comma and nothing else: "status, area" or
  // "status,,area" would name the right fields here and still miss the lookup on the server.
  const fieldNames = rawField === undefined ? [] : rawField.split(',').map((f) => f.trim()).filter(Boolean);
  const field = fieldNames.length > 0 ? fieldNames.join(',') : undefined;
  const isComposite = fieldNames.length > 1;
  const hasEquality = str('value') !== undefined;
  const hasComposite = values !== undefined;
  const hasRange = str('from') !== undefined || str('to') !== undefined;
  const hasPrefix = str('prefix') !== undefined;
  const hasSort = str('sortFrom') !== undefined || str('sortTo') !== undefined;
  const modes = Number(hasEquality) + Number(hasComposite) + Number(hasRange) + Number(hasPrefix);

  if (field === undefined && (modes > 0 || hasSort)) {
    return '`value`, `values`, `from`, `to`, `prefix`, `sortFrom` and `sortTo` narrow a lookup match: give `field` too.';
  }
  if (field !== undefined) {
    if (modes === 0) return `A lookup match on '${field}' needs one of \`value\`, \`values\`, \`from\`+\`to\` or \`prefix\`.`;
    if (modes > 1) return '`value`, `values`, `from`/`to` and `prefix` are mutually exclusive: give exactly one lookup mode.';
    if (hasRange && !(str('from') !== undefined && str('to') !== undefined)) return 'A range match needs both `from` and `to`.';
    if (isComposite && (hasRange || hasPrefix)) {
      return `'field' names ${fieldNames.length} fields ('${field}'): a lookup over several fields is matched exactly ` +
        '(`value` or `values`), not by `from`/`to` or `prefix`.';
    }
    if (hasComposite && (values!.length === 0 || values!.length > fieldNames.length)) {
      return `'values' has ${values!.length} entries but 'field' names ${fieldNames.length} field(s) ('${field}'): give ` +
        'one value per field, in order (fewer only as a leading run).';
    }
    if (hasSort && !(hasEquality || hasComposite)) {
      return '`sortFrom`/`sortTo` narrow a `value` or `values` match only, not `from`/`to` or `prefix`.';
    }
    if (hasSort && hasComposite && values!.length < fieldNames.length) {
      return `\`sortFrom\`/\`sortTo\` with \`values\` need a value for every field named in 'field' (got ${values!.length} ` +
        `of ${fieldNames.length}).`;
    }
  }

  const metrics = (args.metrics as AggregateRequest['metrics']) ?? undefined;
  for (const m of metrics ?? []) {
    if (m.op !== 'count' && (m.field === undefined || m.field.trim() === '')) return `Metric '${m.op}' needs a \`field\`.`;
  }

  const body: AggregateRequest = { type: args.type as string };
  if (field !== undefined) {
    body.match = { field };
    for (const k of ['value', 'from', 'to', 'prefix', 'sortFrom', 'sortTo'] as const) {
      const v = str(k);
      if (v !== undefined) body.match[k] = v;
    }
    if (values !== undefined) body.match.values = values;
  }
  if (typeof args.userId === 'string' || typeof args.scope === 'string') {
    body.owner = {};
    if (typeof args.userId === 'string') body.owner.userId = args.userId;
    if (typeof args.scope === 'string') body.owner.scope = args.scope;
  }
  if (metrics !== undefined && metrics.length > 0) body.metrics = metrics;
  if (str('groupBy') !== undefined) body.groupBy = str('groupBy');
  if (typeof args.maxExamined === 'number') body.maxExamined = args.maxExamined;
  if (str('startFrom') !== undefined) body.startFrom = str('startFrom');
  return body;
}

const recordAggregate: ToolFactory = ({ client, log }) => ({
  name: 'record_aggregate',
  title: 'Count and aggregate records',
  description:
    'Count the records of a type on the server — optionally narrowed by a lookup match (same rules as record_query ' +
    'lookup mode) or by owner (`userId`, `scope`) — and compute `sum`, `min`, `max`, `avg` of a field and a count ' +
    'grouped by a field in the same call, instead of paging every record. Only records you can read are counted. ' +
    'The result is exact or a stated lower bound, never an estimate: one call examines at most 10,000 records, 20 MB ' +
    'of data or 10 seconds, whichever comes first, and then returns `complete: false`, `stoppedBy` and a ' +
    '`nextCursor`. To finish, call again with `startFrom` set to that cursor and every other argument unchanged, and ' +
    'combine the results: add `count`, `valueCount` and `missing`, add `sum` as decimals (it is a decimal string), ' +
    'keep the smallest `min` and the largest `max`, and recompute `avg` as `sum / valueCount`. Group counts add up ' +
    'exactly only while every call returned `groups.complete: true`; each call lists at most 100 values, so otherwise ' +
    'a summed count for one value is a lower bound. A field you aggregate or group by must be kept ' +
    'inline by the schema (a lookup field, a sortBy target, or a field marked filterable or inline) and must not be ' +
    'sensitive; `list_schemas` with `recordType` shows this. Each call is billed as one read for each started 1,000 records it examines or each started 1 MB of ' +
    'data it processes, whichever is larger, and at least one. With an owner filter (`userId` or `scope`), the records examined include ' +
    "the owner's records of other types.",
  inputSchema,
  // A pure read — never creates, modifies, or deletes anything server-side.
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  handler: async (args): Promise<ToolResult> => {
    const request = buildAggregateRequest(args);
    if (typeof request === 'string') {
      return toolError('record_aggregate', new Error(request));
    }
    try {
      const response = await client.records.aggregateRecords(request);
      log.debug({ tool: 'record_aggregate', type: request.type }, 'record_aggregate ok');
      return { content: [{ type: 'text', text: JSON.stringify(response) }] };
    } catch (err) {
      log.warn({ tool: 'record_aggregate', type: request.type, err: String(err) }, 'record_aggregate failed');
      return toolError('record_aggregate', err);
    }
  },
});

export default recordAggregate;
