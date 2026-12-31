/**
 * hybrid_search — wraps `client.search.content(...)` → `POST /v1/search`.
 *
 * Result limits + pagination (the enumeration-limits contract):
 *   default limit = 3   — a low ceiling: a tool result injects directly into the LLM
 *                         context window, and contextText-heavy hits are ~1k tokens each.
 *   max limit     = 50  — this tool's own ceiling (the search API itself accepts 1-100). Raise
 *                         `limit` to pull more in one call when you can accept the cost; the
 *                         per-response byte budget still trims an oversized tail.
 *
 * Pagination is via `offset`. The API's own `hasMore` says whether another page has results, and is passed on
 * as it is; it becomes true only when this tool trimmed the page itself and the next `offset` can be requested.
 */
import { z } from 'zod';
import type { Vectros } from '@vectros-ai/sdk';
import type { ToolFactory, ToolResult } from './types.js';
import { toolError } from './errors.js';
import { MAX_CONTENT_TYPES, MAX_SCOPE_FILTERS } from './limits.js';

const MCP_DEFAULT_LIMIT = 3;
const MCP_MAX_LIMIT = 50;
// The highest `offset` the search API accepts.
const MAX_OFFSET = 200;
// Keep a single tool-result well under a typical MCP client's result cap so one search can't blow the
// agent's context window. contextText (the broad passage per hit) is the heavy part and is omitted by
// default (opt in with includeContext); this budget is the backstop for everything else. Measured as
// serialized-string LENGTH (JS UTF-16 code units) — an approximation of bytes, deliberately conservative
// (it's a soft backstop, not an exact limit).
const MCP_RESPONSE_CHAR_BUDGET = 24_000;
const SNIPPET_MAX_CHARS = 160;
// Search-index bookkeeping keys that repeat on every hit and carry no agent value — stripped from the
// MCP payload so they don't crowd the context. The caller's own ingested metadata is always kept.
const INTERNAL_METADATA_KEYS = new Set(['tenantId', 'owner_id', 'model_type', 'rootFolderId', 'folderId']);

/** Drop internal search-index bookkeeping keys from a hit's metadata, preserving caller-supplied fields. */
function trimMetadata(md: unknown): unknown {
  if (!md || typeof md !== 'object' || Array.isArray(md)) return md;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(md as Record<string, unknown>)) {
    if (!INTERNAL_METADATA_KEYS.has(k)) out[k] = v;
  }
  return out;
}

/**
 * Reshape one search hit for agent consumption: trim internal metadata; omit the heavy
 * contextText unless opted in (and, when included, drop the now-redundant chunkText it already
 * contains); and populate the agent-sized snippet from the matched chunk when the server left it empty.
 */
function reshapeHit(hit: Record<string, unknown>, includeContext: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = { ...hit };
  if ('metadata' in out) out.metadata = trimMetadata(out.metadata);
  const chunk = typeof hit.chunkText === 'string' ? hit.chunkText : undefined;
  const ctx = typeof hit.contextText === 'string' ? hit.contextText : undefined;
  if (includeContext) {
    if (chunk && ctx && ctx.includes(chunk)) delete out.chunkText; // dedupe: send only the container
  } else {
    delete out.contextText; // compact default — the matched chunk is the retrieval unit
  }
  if ((out.snippet == null || out.snippet === '') && chunk) {
    out.snippet = chunk.length > SNIPPET_MAX_CHARS ? chunk.slice(0, SNIPPET_MAX_CHARS) + '…' : chunk;
  }
  return out;
}

const inputSchema = {
  query: z
    .string()
    .optional()
    .describe(
      'Natural-language or keyword query. Required unless `filters` holds a narrowing filter or `sortBy` names a field: ' +
        'with no query, the matches of the filters come in sortBy order (or nearest first with a $near filter, or a fixed ' +
        'order). A blank query counts as no query. A filter narrows only with a value: "" or a blank string does ' +
        'not. [] and a filter on context_id or tenant_id are refused. A search with no query is a keyword-index search, so content ' +
        'indexed for semantic search only is not found.',
    ),
  mode: z
    .enum(['HYBRID', 'TEXT', 'SEMANTIC'])
    .optional()
    .describe('HYBRID (BM25 + dense), TEXT (BM25 only), or SEMANTIC (dense only). Default: HYBRID, or TEXT when sortBy is given.'),
  textMode: z
    .enum(['OR', 'AND', 'PHRASE'])
    .optional()
    .describe(
      'Keyword-match precision for the BM25 leg (TEXT/HYBRID modes). OR = any term (broad recall), ' +
        'AND = all terms (higher precision), PHRASE = contiguous phrase. Default: PHRASE (slop 3) in HYBRID, ' +
        'OR in TEXT. OR and AND leave common English words (and, the, of, to...) out of the query unless stopwords is ' +
        '"none"; PHRASE always keeps every word. (The advanced raw-query COMPLEX mode is intentionally not exposed here.)',
    ),
  stopwords: z
    .enum(['en', 'none'])
    .optional()
    .describe(
      'Whether common English words (stopwords such as and, the, of and to) are dropped from the keyword query when ' +
        'textMode is OR or AND. "en", the default, drops them, so a word like "and" neither widens an OR match nor is ' +
        'required by an AND match; a query made only of stopwords is searched as sent. "none" keeps every word. PHRASE ' +
        'always keeps every word, and the semantic leg always searches the whole query.',
    ),
  stemming: z
    .boolean()
    .optional()
    .describe(
      'Whether the keyword leg also matches other forms of each word (true: "dog" finds "dogs", "invoice" finds "invoices") ' +
        'in items indexed with a stemmed copy; false matches words as written. Default: true in TEXT, false in HYBRID, ' +
        'where the semantic leg already matches related wording. Set true in HYBRID when a short query must also match other ' +
        'forms of its words. No effect in SEMANTIC.',
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MCP_MAX_LIMIT)
    .optional()
    .describe(
      `Max hits per page. Defaults to a low ${MCP_DEFAULT_LIMIT} to protect the agent context ` +
        `window; raise up to ${MCP_MAX_LIMIT} (this tool's ceiling) in one call when you can ` +
        'accept the larger result, or page with `offset` instead.',
    ),
  offset: z.number().int().min(0).max(200).optional().describe('Skip the first N hits — for pagination (0–200).'),
  folderId: z.string().optional().describe('Scope to content in this EXACT folder (Vectros folder id).'),
  rootFolderId: z
    .string()
    .optional()
    .describe('Scope to content under this folder AND all its descendants (subtree-root folder id).'),
  // Content narrowing.
  contentTypes: z
    .array(z.enum(['documents', 'records']))
    .max(MAX_CONTENT_TYPES, `contentTypes accepts at most ${MAX_CONTENT_TYPES} entries`)
    .optional()
    .describe('Narrow to content types. ["documents"] or ["records"]; omit for unified (both).'),
  typeName: z
    .string()
    .optional()
    .describe(
      'Restrict hits to this schema type (e.g. "patient", "runbook"). Applies to BOTH documents and ' +
        'records — combine with contentTypes to scope within one content type. Untyped content never matches.',
    ),
  filters: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Field-level metadata filters (AND-combined) on filterable fields, which `list_schemas` with `recordType` shows. Value = scalar (equality), array (OR-set), or ' +
        'operator map: $eq/$ne/$gt/$gte/$lt/$lte (scalar) or $in/$nin (array). ' +
        'e.g. {"status":"open"} or {"price":{"$gte":100,"$lte":500}}. A geo field takes $near, alone in its map and at ' +
        'most once per search: {"location":{"$near":{"lat":47.6,"lon":-122.3,"radiusMeters":5000}}} keeps content within ' +
        'radiusMeters (1 to 2,000,000) of the point, and each hit then carries distanceMeters. In place of lat and lon, ' +
        '$near takes an address: {"location":{"$near":{"address":"10 Downing St, London","radiusMeters":2000}}}. It needs ' +
        'typeName (the field must be a geo field of that type); the result then carries resolvedNear (the point the ' +
        'address was looked up to, and the location provider\'s attribution). Looking up an address not looked up recently ' +
        'costs 1 credit, found or not. The address form needs the current version of the account\'s Geocoding waiver: until ' +
        'it is signed, such a ' +
        'search is refused (400 GEOCODING_WAIVER_V2_REQUIRED). A string bound for $gt/$gte/$lt/$lte can only ' +
        'contain letters, digits and _ . : + - / @ , # & % = (400 otherwise, and for an empty bound or the word TO); leave ' +
        'a side out for an open range. With API 1.1.0 or later, a text bound works in keyword search only: SEMANTIC refuses it (400), and HYBRID ' +
        'applies it in the keyword part alone and answers `degraded: true`, or 400 with requireComplete. A bound on a date ' +
        'or instant field is not a text bound when you send `typeName`.',
    ),
  // Ownership.
  userId: z.string().optional().describe('Restrict to content owned by this user (Vectros UUID).'),
  scope: z
    .string()
    .optional()
    .describe(
      'Restrict to content carrying this scope value, in `namespace:value` form (e.g. "org:<uuid>", ' +
        '"client:<uuid>", "group:eng-team"). `org` and `client` are reserved namespace names, ' +
        'registered like any other; others are namespaces you registered yourself. ' +
        'Mutually exclusive with `scopeFilters` — use this for ONE value.',
    ),
  scopeFilters: z
    .array(z.string())
    .min(1, 'scopeFilters must name at least one dimension when supplied')
    .max(MAX_SCOPE_FILTERS, `scopeFilters accepts at most ${MAX_SCOPE_FILTERS} entries`)
    .optional()
    .describe(
      'Restrict to content matching ALL of these scope values. e.g. ["org:<uuid>", "client:<uuid>"] narrows ' +
        'to one specific client WITHIN one specific org, which `scope` alone cannot express. One namespace may be ' +
        'named more than once, meaning any of its values: ["org:a", "org:b", "org:c"] searches content in any of ' +
        'those orgs (a credential with access to many scope values can name the ones to search; a semantic or hybrid ' +
        'search then sends only those when that costs fewer conditions, so it can stay within the search index\'s 100 ' +
        'conditions). A value named twice, or a second ' +
        'namespace named more than once, is rejected; at most 50 entries. Same `namespace:value` form as `scope`. ' +
        'Mutually exclusive with `scope` — use `scope` for a single value.',
    ),
  // Date window.
  createdAfter: z
    .string()
    .optional()
    .describe(
      "Restrict to content CREATED at/after this ISO 8601 UTC timestamp — the item's own creation time, " +
        'which does NOT move when the item is later re-indexed; 30 seconds either way are allowed for clock skew ' +
        'between your clock and the server\'s. Do not confuse this with a hit\'s returned ' +
        '`createdAt`, which is the index timestamp and can be later — see the tool description.',
    ),
  createdBefore: z
    .string()
    .optional()
    .describe(
      'Restrict to content CREATED at/before this ISO 8601 UTC timestamp — the same creation-time basis, and ' +
        'the same 30-second clock-skew allowance, as createdAfter.',
    ),
  // Relevance tuning.
  minSimilarity: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe('Minimum semantic similarity (0.0–1.0); results below are excluded.'),
  minTextRelevance: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe('Minimum relative keyword (BM25) relevance (0.0–1.0); the keyword-leg analogue of minSimilarity.'),
  uniqueDocuments: z
    .boolean()
    .optional()
    .describe('When true, return at most one chunk per source document.'),
  includeContext: z
    .boolean()
    .optional()
    .describe(
      'Include the broader passage (contextText) around each matched chunk. Off by default to keep the ' +
        'result compact — each hit returns its matched chunkText plus a short snippet. Turn this on only ' +
        'when you need more surrounding context inline; for a full deep read, fetch the source with document_get.',
    ),
  requireComplete: z
    .boolean()
    .optional()
    .describe(
      'When true, fail closed (HTTP 503) if a search backend is unavailable rather than silently returning ' +
        'partial/degraded results. Default false (degrade to the surviving engine; the result still flags degraded). ' +
        'It is a 400 when you have more memberships than one request reads. ' +
        'Any other answer that would carry `incompleteResults: true` is refused with a `503`.',
    ),
  // Ordering.
  sortBy: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Order results by a field instead of relevance: the id of a filterable, non-sensitive number or date field of ' +
        '`typeName` (sortBy then requires typeName), or "distance" (nearest first; requires a $near filter on a geo ' +
        'field). A field id is letters, digits, _ and -, not starting with a digit or -; names the platform keeps for ' +
        'itself are refused by the API, not by this tool. With a query, an ordered search runs in TEXT mode: mode defaults to TEXT, and HYBRID or SEMANTIC is ' +
        'refused. A TEXT search does not find content indexed for semantic search only. Items without a value come ' +
        'last. An ordered search returns at most one result per item (uniqueDocuments does not apply), and puts at ' +
        'most 2,000 matches in order (with a query, the most relevant); when more match, the result carries ' +
        'incompleteResults:true and items that belong earlier may be missing.',
    ),
  order: z
    .enum(['asc', 'desc'])
    .optional()
    .describe('Direction of a sortBy field order: "asc" (default) or "desc". "distance" is ascending only. Requires sortBy.'),
};

// A filter counts only when it narrows the search, by the API's rule: a non-blank string, a number or boolean, an array
// holding one of those, or a non-empty operator map. context_id and tenant_id do not count: the API refuses them.
const narrows = (v: unknown): boolean => {
  if (typeof v === 'string') return v.trim() !== '';
  if (typeof v === 'number' || typeof v === 'boolean') return true;
  if (Array.isArray(v)) return v.some((item) => !Array.isArray(item) && !(typeof item === 'object' && item !== null) && narrows(item));
  if (typeof v === 'object' && v !== null) return Object.keys(v).length > 0;
  return false;
};
const hasFilter = (filters: Record<string, unknown> | undefined): boolean =>
  Object.entries(filters ?? {}).some(([k, v]) => k !== 'context_id' && k !== 'tenant_id' && narrows(v));
// The shape the API takes for a field id (the same shape as a filter key).
const FIELD_ID = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const hasNear = (filters: Record<string, unknown> | undefined): boolean =>
  Object.values(filters ?? {}).some((v) => typeof v === 'object' && v !== null && !Array.isArray(v) && '$near' in v);

/** Why the `$near` filters break the API's rules (at most one, alone in its map, a radius of 1 to 2,000,000 m), if they do. */
function nearRefusal(filters: Record<string, unknown> | undefined): string | undefined {
  const near = Object.entries(filters ?? {}).filter(([, v]) => typeof v === 'object' && v !== null && !Array.isArray(v) && '$near' in v);
  if (near.length > 1) return "At most one $near filter is allowed per search.";
  for (const [key, v] of near) {
    const ops = v as Record<string, unknown>;
    if (Object.keys(ops).length !== 1) return `Filter '${key}' cannot combine $near with other operators.`;
    const radius = (ops.$near as { radiusMeters?: unknown } | null)?.radiusMeters;
    if (typeof radius !== 'number' || !Number.isFinite(radius) || radius < 1 || radius > 2_000_000) {
      return `Filter '${key}' $near needs radiusMeters, a number from 1 to 2,000,000.`;
    }
  }
  return undefined;
}

/** Why the search API would refuse these arguments with a 400, for the cases checked here; undefined otherwise. */
export function searchArgumentRefusal(a: {
  query: string | undefined;
  sortBy: string | undefined;
  order: string | undefined;
  mode: string;
  typeName: string | undefined;
  filters: Record<string, unknown> | undefined;
  explicitMode: boolean;
}): string | undefined {
  const byField = a.sortBy !== undefined && a.sortBy !== 'distance';
  if (a.order !== undefined && a.sortBy === undefined) return "'order' sets the direction of a 'sortBy' order: pass 'sortBy' with it, or leave 'order' out.";
  if (a.sortBy === 'distance' && !hasNear(a.filters)) return "sortBy 'distance' needs a $near filter on a geo field in 'filters'.";
  if (a.query === undefined && !byField && !hasFilter(a.filters)) {
    return "'query' is required unless 'filters' holds a narrowing filter or 'sortBy' names a field (a blank value does not narrow; [] and a filter on context_id or tenant_id are refused).";
  }
  const near = nearRefusal(a.filters);
  if (near !== undefined) return near;
  if (a.sortBy === 'distance' && a.order === 'desc') return "sortBy 'distance' is ascending only: leave 'order' out or pass 'asc'.";
  if (byField && !FIELD_ID.test(a.sortBy!)) {
    return "sortBy must be 'distance' or a field id: letters, digits, _ and -, not starting with a digit or -.";
  }
  if (byField && (a.typeName === undefined || a.typeName.trim() === '')) return `sortBy '${a.sortBy}' names a field of a type: pass 'typeName' with it.`;
  if (a.sortBy !== undefined && a.query !== undefined && a.explicitMode && a.mode !== 'TEXT') {
    return `An ordered search with a query runs in TEXT mode: mode '${a.mode}' cannot be ordered. Leave 'mode' out or pass 'TEXT'.`;
  }
  return undefined;
}

const hybridSearch: ToolFactory = ({ client, log }) => ({
  name: 'hybrid_search',
  title: 'Hybrid search',
  description:
    'Search your tenant\'s indexed content (documents + structured records) using hybrid BM25 + dense ranking. ' +
    'Returns up to `limit` results (default 3, max 50 — raise it in one call when you can accept the larger result) ' +
    'with citations and the matched text (more context with includeContext) for grounding follow-up reasoning. ' +
    'Narrow with contentTypes/typeName/filters, ownership (userId, and scope for ONE ownership dimension or ' +
    'scopeFilters for several at once — e.g. one client within one org), folder scope, a created date window, ' +
    'keyword precision (textMode OR/AND/PHRASE, stopwords en/none, stemming), relevance floors (minSimilarity/minTextRelevance), uniqueDocuments, ' +
    'and requireComplete (fail closed on a degraded backend). Order by a field or by distance with sortBy/order ' +
    '(instead of relevance). Tenant-isolated; the caller\'s scoped key fully ' +
    'constrains which content is visible. ARCHIVED (soft-retracted) documents AND records are excluded from ' +
    'results — fetch them by id via document_get/record_get, or restore them by setting status back to ACTIVE. ' +
    'One exception to know: an item archived before the platform enforced this can still be returned here until ' +
    'it is next written to, and nothing sweeps for those — if an archived item does come back as a hit, re-send ' +
    'status ARCHIVED on it (document_update / record_update) to re-assert the retraction. ' +
    "A hit's `createdAt` is when the item entered the search INDEX, which is the moment it was created in " +
    'the common case but is later for anything re-indexed since — so do not report it to a user as the ' +
    'creation time; fetch the item with document_get/record_get and read its own createdAt for that. (The ' +
    'createdAfter/createdBefore filters are a separate thing and do filter on true creation time.) ' +
    'To stay within the agent context window each hit returns its matched ' +
    'chunkText + a short snippet by default; set includeContext:true for the broader surrounding passage. If the ' +
    'whole result would be too large it is truncated to its first hits, in result order (truncated:true). ' +
    'totalResults is approximate, not a count of every match. hasMore:true means there is more to fetch: raise ' +
    'limit (max 50), or add the number of hits returned to offset (max 200). If truncated:true, use offset: a ' +
    'larger limit does not help. hasMore:false means paging returns nothing more, not that nothing else matches: ' +
    'to find more, narrow the search with filters. In HYBRID the order can shift between pages, so prefer a ' +
    'larger limit to paging. ' +
    'textLegEmpty:true flags that the keyword (BM25) leg matched nothing (all textScores 0) — typically the default ' +
    'PHRASE mode finding no contiguous match for a long natural-language query. Loosen the keyword leg: shorten the ' +
    'query to its key terms, or set textMode "AND" (all terms, higher precision) or "OR" (any term, broad recall); ' +
    'both leave common English words such as "and" and "the" out of the query unless stopwords is "none". A short ' +
    'HYBRID query can also find no keyword match because only another form of a word is indexed ("dogs" for "dog"): ' +
    'set stemming true. ' +
    'Each search is charged per query and, like a write, is refused (402) once the account reaches its monthly credit limit.',
  inputSchema,
  // A pure read — never creates, modifies, or deletes anything server-side.
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  handler: async (args): Promise<ToolResult> => {
    const limit = (args.limit as number | undefined) ?? MCP_DEFAULT_LIMIT;
    // The API treats a blank query as no query: so does this tool. A blank typeName goes to the API, which refuses it and
    // names it; dropping it here would search every type without saying so.
    const rawQuery = args.query as string | undefined;
    const query = rawQuery !== undefined && rawQuery.trim() !== '' ? rawQuery : undefined;
    const typeName = args.typeName as string | undefined;
    const sortBy = args.sortBy as string | undefined;
    const filters = args.filters as Record<string, unknown> | undefined;
    // An ordered search with a query runs as TEXT (the API refuses HYBRID and SEMANTIC with sortBy), so that is the
    // default when sortBy is given.
    const mode = (args.mode as 'HYBRID' | 'TEXT' | 'SEMANTIC' | undefined) ?? (sortBy !== undefined ? 'TEXT' : 'HYBRID');
    // Some arguments the API would refuse with a 400 are refused here first, in a message that names them (the same
    // reason as the scope/scopeFilters check below). The rest, a malformed filter among them, get the API's own 400.
    const refusal = searchArgumentRefusal({ query, sortBy, order: args.order as string | undefined, mode, typeName, filters, explicitMode: args.mode !== undefined });
    if (refusal) return toolError('hybrid_search', new Error(refusal));
    // Reject the mutually-exclusive pair locally rather than spending a round trip on the API's
    // 400: the agent gets the same answer, faster, in a message that names both fields (same
    // rationale as lookup_principal's contextId/kind:user rejection).
    if (args.scope !== undefined && args.scopeFilters !== undefined) {
      return toolError(
        'hybrid_search',
        new Error(
          "'scope' and 'scopeFilters' are mutually exclusive — pass 'scope' for a single ownership " +
            "dimension, or 'scopeFilters' for more than one, not both.",
        ),
      );
    }
    try {
      const result = await client.search.content({
        query,
        mode,
        textMode: args.textMode as Vectros.SearchRequest.TextMode | undefined,
        stopwords: args.stopwords as Vectros.SearchRequest.Stopwords | undefined,
        stemming: args.stemming as boolean | undefined,
        limit,
        offset: args.offset as number | undefined,
        folderId: args.folderId as string | undefined,
        rootFolderId: args.rootFolderId as string | undefined,
        contentTypes: args.contentTypes as Vectros.SearchRequest.ContentTypes.Item[] | undefined,
        typeName,
        filters: args.filters as Record<string, Vectros.FilterValue> | undefined,
        userId: args.userId as string | undefined,
        scope: args.scope as string | undefined,
        scopeFilters: args.scopeFilters as string[] | undefined,
        createdAfter: args.createdAfter as string | undefined,
        createdBefore: args.createdBefore as string | undefined,
        minSimilarity: args.minSimilarity as number | undefined,
        minTextRelevance: args.minTextRelevance as number | undefined,
        uniqueDocuments: args.uniqueDocuments as boolean | undefined,
        requireComplete: args.requireComplete as boolean | undefined,
        sortBy,
        order: args.order as Vectros.SearchRequest.Order | undefined,
      });
      const hits: Array<Record<string, unknown>> = Array.isArray(
        (result as { results?: unknown }).results,
      )
        ? (result as { results: Array<Record<string, unknown>> }).results
        : [];
      const includeContext = (args.includeContext as boolean | undefined) ?? false;
      let shaped = hits.map((h) => reshapeHit(h, includeContext));

      // Keyword-leg diagnostic: in a HYBRID/TEXT search, if every hit scored 0 on the BM25
      // (keyword) leg, that leg contributed nothing — a common trap when a long natural-language query
      // runs under the PHRASE default. Flag it so the agent can re-shape the query or switch textMode
      // rather than silently trusting a semantic-only ranking.
      // Not for an ordered search or one with no query: their hits are not ranked by the keyword leg.
      const textLegEmpty =
        mode !== 'SEMANTIC' && query !== undefined && sortBy === undefined && hits.length > 0 && hits.every((h) => !(Number(h.textScore) > 0));

      const envelope: Record<string, unknown> = {
        ...(result as Record<string, unknown>),
        results: shaped,
      };
      if (textLegEmpty) envelope.textLegEmpty = true;

      // Per-response size budget: a single search must not overflow the agent's context window.
      // Drop hits from the end of the result order (the least relevant, or the last in sortBy order) until the serialized result fits, flagging the truncation
      // (mirrors the `degraded` signal). Keeps at least the top hit.
      let text = JSON.stringify(envelope);
      while (shaped.length > 1 && text.length > MCP_RESPONSE_CHAR_BUDGET) {
        shaped = shaped.slice(0, -1);
        envelope.results = shaped;
        envelope.truncated = true;
        envelope.returnedResults = shaped.length;
        text = JSON.stringify(envelope);
      }

      // `hasMore` is the API's: totalResults is approximate, so it cannot say whether another page has results.
      // The API does not know about hits trimmed here, so a trimmed page has more, as long as the offset that
      // continues after the returned hits is one the API accepts.
      const nextOffset = ((args.offset as number | undefined) ?? 0) + shaped.length;
      if (envelope.truncated && nextOffset <= MAX_OFFSET) {
        envelope.hasMore = true;
        text = JSON.stringify(envelope);
      }

      log.debug(
        { tool: 'hybrid_search', mode, limit, returned: shaped.length, textLegEmpty },
        'hybrid_search ok',
      );
      return { content: [{ type: 'text', text }] };
    } catch (err) {
      log.warn({ tool: 'hybrid_search', err: String(err) }, 'hybrid_search failed');
      return toolError('hybrid_search', err);
    }
  },
});

export default hybridSearch;
