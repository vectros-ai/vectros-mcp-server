/**
 * The annotations each built-in tool declares, read from the tool definitions themselves rather than from a list kept by
 * hand. A host that offers a read-only set of tools (for example, one that lists only the tools that never write) uses
 * this instead of copying names, so the two cannot drift.
 */
import { VectrosClient } from '@vectros-ai/sdk';
import pino from 'pino';
import type { ToolAnnotations } from '@modelcontextprotocol/server';
import { ALL_TOOL_FACTORIES } from './index.js';
import { TOOL_NAMES, type ToolName } from './types.js';

let cached: Readonly<Record<ToolName, Readonly<ToolAnnotations>>> | undefined;

/**
 * The annotations of every built-in tool, by name. A tool without annotations maps to an empty object. The tools are
 * built once, with a client that is never called, only to read their definitions.
 */
export function toolAnnotations(): Readonly<Record<ToolName, Readonly<ToolAnnotations>>> {
  if (cached) return cached;
  const client = new VectrosClient({ token: 'unused', environment: 'https://api.vectros.ai' });
  const log = pino({ enabled: false });
  const out = {} as Record<ToolName, Readonly<ToolAnnotations>>;
  for (const name of TOOL_NAMES) {
    const def = ALL_TOOL_FACTORIES[name]({ client, log, transport: 'http' });
    out[name] = Object.freeze({ ...(def.annotations ?? {}) });
  }
  cached = Object.freeze(out);
  return cached;
}

/**
 * The tools that never write: exactly those whose definition says `readOnlyHint: true`. A tool with no hint, or with
 * `readOnlyHint: false`, counts as one that writes. In `TOOL_NAMES` order.
 */
export function readOnlyToolNames(): ToolName[] {
  const all = toolAnnotations();
  return TOOL_NAMES.filter((name) => all[name].readOnlyHint === true);
}
