/**
 * rag_ask — wraps `client.inference.ragInference(...)` → `POST /v1/rag`.
 *
 * RAG generation can take 30-45s (longer with Opus). MCP clients
 * have tool-execution timeouts that fire well inside that window.
 *
 * Two mechanisms keep this tool reliable:
 *   1. SSE deltas are aggregated into a single final response (MCP
 *      tools are request/response — they don't natively stream).
 *   2. Per `content_delta` we emit an MCP `notifications/progress`
 *      to keep the JSON-RPC connection warm so the client doesn't
 *      timeout the tool call before we return.
 */
import { z } from 'zod';
import type { Vectros } from '@vectros-ai/sdk';
import type { ToolFactory, ToolResult } from './types.js';
import { consumeStream, type SseEvent } from '../sse.js';
import { toolError } from './errors.js';
import { MAX_CONTENT_TYPES, MAX_SCOPE_FILTERS } from './limits.js';
import { providerAliasInput } from './provider-alias.js';

const SEARCH_MCP_DEFAULT_LIMIT = 5;
// The grounding-corpus size. Default 5 keeps the prompt tight. This tool's own ceiling is 50;
// the RAG search API itself accepts 1-100 and rejects a value outside that range with a 400,
// so the tool stays well inside it. Raise the ceiling when a broader corpus is worth the larger
// prompt. Passages are not returned to the agent inline, so this is a generation-cost knob, not
// a context-window one; there is no page cursor (it is a corpus size).
const SEARCH_MCP_MAX_LIMIT = 50;

const inputSchema = {
  query: z.string().min(1, 'query must be non-empty').describe('Question to ground against retrieved content.'),
  instructions: z
    .string()
    .optional()
    .describe(
      'System prompt that overrides the default for the generation step — e.g. "answer only from the provided ' +
        'context, cite sources, be concise". Default: a generic answer-from-context instruction.',
    ),
  model: z
    .string()
    .optional()
    .describe(
      'Inference model alias (e.g. claude-haiku-5-5, claude-sonnet-5-6, claude-opus-5-5). ' +
        'Omit it to use the platform default, which GET /v1/models reports as `defaultModel`; that endpoint also lists the catalog the calling key can reach. ' +
        'When `providerAlias` is set, this instead names the model on that provider\'s own id space.',
    ),
  providerAlias: providerAliasInput,
  // Strict: an unknown key in here is refused, as at the top level, instead of being dropped.
  search: z
    .strictObject({
      mode: z.enum(['HYBRID', 'TEXT', 'SEMANTIC']).optional().describe('Retrieval mode. Default HYBRID.'),
      stopwords: z
        .enum(['en', 'none'])
        .optional()
        .describe(
          'Applies to TEXT mode retrieval: "en", the default, leaves common English words (such as and, the, of and to) ' +
            'out of the keyword query; "none" keeps every word. A query made only of such words is searched as sent.',
        ),
      stemming: z
        .boolean()
        .optional()
        .describe(
          'Whether keyword retrieval also matches other forms of each word (true: "dog" finds "dogs") in items indexed with a ' +
            'stemmed copy; false matches words as written. Default: true in TEXT, false in HYBRID. No effect in SEMANTIC.',
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(SEARCH_MCP_MAX_LIMIT)
        .optional()
        .describe(
          `Passages to retrieve before generating (the grounding-corpus size). Default ` +
            `${SEARCH_MCP_DEFAULT_LIMIT}; raise up to ${SEARCH_MCP_MAX_LIMIT} (this tool's ceiling) for a ` +
            'broader corpus when the extra grounding is worth the larger prompt.',
        ),
      // Retrieval scoping — parity with hybrid_search so an agent can ground the
      // answer on a specific owner / folder / type / metadata subset, not just the
      // whole-tenant corpus.
      userId: z.string().optional().describe('Restrict retrieval to content owned by this user (Vectros UUID).'),
      scope: z
        .string()
        .optional()
        .describe(
          'Restrict retrieval to content carrying this scope value, in `namespace:value` form ' +
            '(e.g. "org:<uuid>", "client:<uuid>", "group:eng-team"). `org` and `client` are reserved ' +
            'namespace names, registered like any other; others are namespaces you registered yourself. ' +
            'Mutually exclusive with `scopeFilters` — use this for ONE value.',
        ),
      scopeFilters: z
        .array(z.string())
        .min(1, 'scopeFilters must name at least one dimension when supplied')
        .max(MAX_SCOPE_FILTERS, `scopeFilters accepts at most ${MAX_SCOPE_FILTERS} entries`)
        .optional()
        .describe(
          'Restrict retrieval to content matching ALL of these scope values. e.g. ["org:<uuid>", ' +
            '"client:<uuid>"] grounds the answer on one specific client WITHIN one specific org, which ' +
            '`scope` alone cannot express. One namespace may be named more than once, meaning any of its ' +
            'values: ["org:a", "org:b"] grounds on content in either org. A value named twice, or a second ' +
            'namespace named more than once, is rejected; at most 50 entries. Mutually exclusive with ' +
            '`scope`.',
        ),
      folderId: z.string().optional().describe('Restrict retrieval to this exact folder.'),
      rootFolderId: z.string().optional().describe('Restrict retrieval to this folder and all its descendants.'),
      typeName: z.string().optional().describe('Restrict record retrieval to this schema type.'),
      contentTypes: z
        .array(z.enum(['documents', 'records']))
        .max(MAX_CONTENT_TYPES, `contentTypes accepts at most ${MAX_CONTENT_TYPES} entries`)
        .optional()
        .describe('Narrow retrieval to content types. ["documents"] or ["records"]; omit for both.'),
      filters: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          'Field-level metadata filters (AND-combined). Value = scalar (equality), array (OR-set), or operator ' +
            'map ($eq/$ne/$gt/$gte/$lt/$lte, $in/$nin). e.g. {"status":"open"}. A string bound for $gt/$gte/$lt/$lte ' +
            'can only contain letters, digits and _ . : + - / @ , # & % = (400 otherwise, and for an empty bound or the ' +
            'word TO); leave a side out for an open range. With API 1.1.0 or later, a text bound works in keyword search only: SEMANTIC refuses it ' +
            '(400), and HYBRID applies it in the keyword part alone and answers `degraded: true`, or 400 with requireComplete. ' +
            'A bound on a date or instant field is not a text bound when you send `typeName`. A filter on context_id or tenant_id is refused (400): ' +
            'retrieval covers what your credential can read.',
        ),
      createdAfter: z
        .string()
        .optional()
        .describe(
          "Restrict retrieval to content CREATED at/after this ISO 8601 UTC timestamp — the item's own " +
            'creation time, which does not move when it is re-indexed; 30 seconds either way are allowed for ' +
            'clock skew between your clock and the server\'s.',
        ),
      createdBefore: z
        .string()
        .optional()
        .describe('Same creation-time basis as createdAfter, bounding at/before this ISO 8601 UTC value.'),
      requireComplete: z
        .boolean()
        .optional()
        .describe(
          'Fail closed (503) on a degraded search backend instead of grounding on partial results. Default false. ' +
            'It is a 400 when you have more memberships than one request reads. ' +
            'Any other answer that would carry `incompleteResults: true` is refused with a `503`.',
        ),
    })
    .optional()
    .describe('Retrieval params + scoping. Default mode HYBRID, limit ' + SEARCH_MCP_DEFAULT_LIMIT + '.'),
  maxTokens: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      'Max output tokens. claude-haiku-5-5, claude-sonnet-5, claude-sonnet-5-5, claude-sonnet-5-6, claude-opus-5-5 and amazon-ergo-1 can reason before they answer; ' +
        'when they do, the reasoning counts against this limit, so a small value can return little or no text. ' +
        'Leave headroom: 1024 or more for a short answer.',
    ),
  temperature: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe(
      'Sampling temperature (0.0–1.0). Default 0.3 — lower favors deterministic, retrieval-grounded answers. ' +
        'The platform ignores it for claude-haiku-5-5, claude-sonnet-5, claude-sonnet-5-5, claude-sonnet-5-6, claude-opus-5-5 and amazon-ergo-1, which sample at their own default; ' +
        'it applies to models that accept a temperature, such as claude-haiku-4-5.',
    ),
};

const ragAsk: ToolFactory = ({ client, log }) => ({
  name: 'rag_ask',
  title: 'RAG ask (corpus-wide)',
  description:
    'Ask a question grounded against your tenant\'s indexed content. ' +
    'Vectros performs a hybrid search, injects the top-K passages into the prompt, ' +
    'and streams a model answer back. Scope retrieval with `search` (ownership — `scope` for one ownership ' +
    'dimension or `scopeFilters` for several at once, e.g. one client within one org — folder, type, metadata ' +
    'filters, date window) to ground on a subset — e.g. one patient or one folder — and steer generation with ' +
    '`instructions` (and `temperature`, for the models that accept one). The full answer is returned as a single response; ' +
    'progress notifications keep the call alive during the 30-45s generation window. ' +
    'Calls without `providerAlias` are served by the platform. A call that sets `providerAlias` ' +
    'goes to your own model provider, outside Vectros\'s BAA boundary (if you hold a BAA).',
  inputSchema,
  // NOT a pure read: this call reserves an atomic hold against the caller's prepaid inference
  // balance before generation starts, then debits it on completion — a real financial side
  // effect that can trigger a configured auto-recharge against the tenant's card.
  // `readOnlyHint:true` would let a host
  // skip a confirmation prompt on a call with real, unbounded-under-retry spend; ordinary reads
  // that merely meter usage stay `readOnlyHint:true` (hybrid_search has no inference-cost leg),
  // but a call that can debit a balance and possibly charge a card is a different class. Not
  // idempotent either: every repeat charges again, and generation is non-deterministic.
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  handler: async (args, extra): Promise<ToolResult> => {
    // Same local rejection as hybrid_search: the pair is mutually exclusive server-side, and
    // answering it here costs the agent no round trip and names both fields.
    const rawSearch = (args.search ?? {}) as Record<string, unknown>;
    if (rawSearch.scope !== undefined && rawSearch.scopeFilters !== undefined) {
      return toolError(
        'rag_ask',
        new Error(
          "search.scope and search.scopeFilters are mutually exclusive — pass 'scope' for a single " +
            "ownership dimension, or 'scopeFilters' for more than one, not both.",
        ),
      );
    }
    try {
      const searchArg = (args.search ?? {}) as {
        mode?: 'HYBRID' | 'TEXT' | 'SEMANTIC';
        limit?: number;
        userId?: string;
        scope?: string;
        scopeFilters?: string[];
        folderId?: string;
        rootFolderId?: string;
        typeName?: string;
        contentTypes?: Array<'documents' | 'records'>;
        filters?: Record<string, unknown>;
        createdAfter?: string;
        createdBefore?: string;
        requireComplete?: boolean;
        stopwords?: string;
        stemming?: boolean;
      };
      const search: Vectros.RagSearch = {
        mode: searchArg.mode ?? 'HYBRID',
        limit: searchArg.limit ?? SEARCH_MCP_DEFAULT_LIMIT,
        userId: searchArg.userId,
        scope: searchArg.scope,
        scopeFilters: searchArg.scopeFilters,
        folderId: searchArg.folderId,
        rootFolderId: searchArg.rootFolderId,
        typeName: searchArg.typeName,
        contentTypes: searchArg.contentTypes as Vectros.RagSearch.ContentTypes.Item[] | undefined,
        filters: searchArg.filters as Record<string, Vectros.FilterValue> | undefined,
        createdAfter: searchArg.createdAfter,
        createdBefore: searchArg.createdBefore,
        requireComplete: searchArg.requireComplete,
        stopwords: searchArg.stopwords as Vectros.RagSearch.Stopwords | undefined,
        stemming: searchArg.stemming,
      };
      const stream = (await client.inference.ragInference({
        query: args.query as string,
        instructions: args.instructions as string | undefined,
        model: args.model as string | undefined,
        providerAlias: args.providerAlias as string | undefined,
        search,
        maxTokens: args.maxTokens as number | undefined,
        temperature: args.temperature as number | undefined,
      })) as AsyncIterable<SseEvent>;

      const progressToken = extra._meta?.progressToken;
      const onProgress = progressToken !== undefined && extra.sendNotification
        ? async (chunk: { text: string; total: number }) => {
            await extra.sendNotification!({
              method: 'notifications/progress',
              params: {
                progressToken,
                progress: chunk.total,
                message: chunk.text,
              },
            });
          }
        : undefined;

      const aggregated = await consumeStream(stream, onProgress);

      log.debug(
        {
          tool: 'rag_ask',
          answerLength: aggregated.answer.length,
          usage: aggregated.usage,
        },
        'rag_ask ok',
      );

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              answer: aggregated.answer,
              searchResults: aggregated.searchResults,
              truncationWarning: aggregated.truncationWarning,
              usage: aggregated.usage,
            }),
          },
        ],
      };
    } catch (err) {
      log.warn({ tool: 'rag_ask', err: String(err) }, 'rag_ask failed');
      return toolError(
        'rag_ask',
        err,
        'https://docs.vectros.ai/guides/search-rag/reference#error-codes-inference',
      );
    }
  },
});

export default ragAsk;
