/**
 * Structured logger — pino, always to stderr.
 *
 * CRITICAL: stdout is reserved for the MCP JSON-RPC stream when the
 * server runs over stdio transport. Anything written to stdout that
 * is not a valid JSON-RPC message corrupts the protocol and the
 * client disconnects.
 *
 * Every log line goes to stderr. There are no exceptions.
 */
import pino, { type Logger } from 'pino';

export interface LogContext {
  debug?: boolean;
}

/**
 * Build a stderr-destined logger.
 *
 * Pass `debug: true` (or set `VECTROS_MCP_DEBUG=1`) to lower the
 * level to `debug`. Default is `info`.
 */
export function createLogger(ctx: LogContext = {}): Logger {
  const debugEnabled = ctx.debug ?? process.env.VECTROS_MCP_DEBUG === '1';
  // pino.destination(2) — file descriptor 2 = stderr. NOT stdout.
  return pino(
    {
      level: debugEnabled ? 'debug' : 'info',
      base: { component: '@vectros-ai/mcp-server' },
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    pino.destination(2),
  );
}

/** The error's class from its text (`String(err)`), and the API's status code when the text carries one. */
function errorLabel(text: string): { error: string; status?: number } {
  const name = /^([A-Za-z_$][\w$]{0,63})(?::|\s|$)/.exec(text)?.[1];
  const status = /\bStatus code: (\d{3})\b/.exec(text)?.[1];
  return {
    error: name !== undefined && /(?:Error|Exception)$/.test(name) ? name : 'unknown',
    ...(status !== undefined ? { status: Number(status) } : {}),
  };
}

/** One wrapper per logger, since a hosted server is built for every request. */
const contentFree = new WeakMap<Logger, Logger>();

/**
 * The logger of a request-scoped server, over the host's or the default one. A hosted server's log belongs to the host, and its
 * callers' data doesn't belong there: of a line's fields only the tool's name, a numeric status and the error's class are
 * passed on. An error's text isn't, because it can repeat what the caller sent.
 */
export function contentFreeLogger(logger: Logger): Logger {
  const known = contentFree.get(logger);
  if (known) return known;
  const at =
    (level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal') =>
    (fields: unknown, msg?: string): void => {
      if (typeof fields === 'string') return logger[level](fields);
      const f = (fields ?? {}) as { tool?: unknown; status?: unknown; err?: unknown };
      const kept = {
        ...(typeof f.tool === 'string' ? { tool: f.tool } : {}),
        ...(f.err !== undefined ? errorLabel(String(f.err)) : {}),
        ...(typeof f.status === 'number' ? { status: f.status } : {}),
      };
      logger[level](kept, msg);
    };
  const wrapped = {
    level: logger.level,
    trace: at('trace'), debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error'), fatal: at('fatal'),
  } as unknown as Logger;
  contentFree.set(logger, wrapped);
  return wrapped;
}

export type { Logger };
