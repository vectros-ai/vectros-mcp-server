/**
 * document_ask — wraps `client.inference.documentAsk(...)` →
 * `POST /v1/documents/{id}/ask`.
 *
 * Same SSE-aggregation + progress-notifications pattern as rag_ask.
 * See sibling file for full architectural commentary.
 *
 * Differences vs rag_ask:
 *   - Scoped to a single document, not a corpus
 *   - No `search_results` event; emits `document_context` instead
 *   - Returns structured 413 on documents exceeding the 32k-input-token cap
 */
import { z } from 'zod';
import type { ToolFactory, ToolResult } from './types.js';
import { consumeStream, type SseEvent } from '../sse.js';
import { toolError } from './errors.js';
import { providerAliasInput } from './provider-alias.js';

const inputSchema = {
  documentId: z.string().min(1, 'documentId is required').describe('ID of the document to ask against.'),
  prompt: z.string().min(1, 'prompt is required').describe('Question to ask about the document.'),
  model: z
    .string()
    .optional()
    .describe(
      'Inference model alias. Omit it to use the platform default, which GET /v1/models reports as `defaultModel`; ' +
        'that endpoint also lists the catalog the calling key can reach. ' +
        'When `providerAlias` is set, this instead names the model on that provider\'s own id space.',
    ),
  providerAlias: providerAliasInput,
  maxTokens: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      'Max output tokens. claude-haiku-5-5, claude-sonnet-5, claude-sonnet-5-5, claude-opus-5-5 and amazon-ergo-1 can reason before they answer; ' +
        'when they do, the reasoning counts against this limit, so a small value can return little or no text. ' +
        'Leave headroom: 1024 or more for a short answer.',
    ),
};

const documentAsk: ToolFactory = ({ client, log }) => ({
  name: 'document_ask',
  title: 'Document ask (single-document)',
  description:
    'Ask a question against a single indexed document. Returns a grounded answer with the document context that informed it. ' +
    'For documents exceeding the input-token cap, the API returns a structured 413 with `estimatedTokens` and `limitTokens`. ' +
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
    try {
      const stream = (await client.inference.documentAsk({
        id: args.documentId as string,
        prompt: args.prompt as string,
        model: args.model as string | undefined,
        providerAlias: args.providerAlias as string | undefined,
        maxTokens: args.maxTokens as number | undefined,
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
          tool: 'document_ask',
          documentId: args.documentId,
          answerLength: aggregated.answer.length,
          usage: aggregated.usage,
        },
        'document_ask ok',
      );

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                answer: aggregated.answer,
                documentContext: aggregated.documentContext,
                usage: aggregated.usage,
              },
              null,
              2,
            ),
          },
        ],
      };
    } catch (err) {
      log.warn({ tool: 'document_ask', err: String(err) }, 'document_ask failed');
      return toolError(
        'document_ask',
        err,
        'https://docs.vectros.ai/guides/search-rag/reference#error-codes-inference',
      );
    }
  },
});

export default documentAsk;
