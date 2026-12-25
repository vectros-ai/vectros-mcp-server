/**
 * Node `http` ⇄ Web `Request`/`Response`, for the MCP SDK v2 handler (`createMcpHandler`), which is
 * fetch-shaped: it takes a Web `Request` and resolves with a `Response`. v1 had a Node-native transport; v2 does not, and
 * the SDK's own Node adapter (`@modelcontextprotocol/node`) brings in a web framework, so this small module does the two
 * conversions with Node's built-ins only (Node >= 20: global `Request`/`Response`, `Readable.toWeb`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

/**
 * The Web `Request` for a Node request. The URL is built from the request's path and query on a fixed `origin` (the
 * caller's choice; never the request's `Host` header or an absolute-form target, which a client controls). A body is
 * attached for every method but GET and HEAD, read as a stream from the request, unless `bodyAlreadyRead` (the host
 * parsed it and passes it as `parsedBody`). With `res`, the client going away before the response is finished aborts
 * the request's signal.
 */
export function toWebRequest(req: IncomingMessage, origin: string, bodyAlreadyRead = false, res?: ServerResponse): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else headers.set(name, value);
  }
  const method = (req.method ?? 'GET').toUpperCase();
  // Only the path and query are kept: an absolute-form request target (`POST http://elsewhere/mcp`) names its own
  // origin, which must not replace the fixed one.
  const target = new URL(req.url ?? '/', 'http://target.invalid');
  const url = new URL(`${target.pathname}${target.search}`, origin);
  const hasBody = method !== 'GET' && method !== 'HEAD' && !bodyAlreadyRead;
  const init: RequestInit & { duplex?: 'half' } = { method, headers };
  if (res) {
    // The client going away before the response is finished aborts the request, so the SDK stops the work it started
    // for it (a tool call keeps running otherwise, against a socket nobody reads).
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) abort.abort();
    };
    if (res.destroyed) abort.abort();
    else res.once('close', onClose);
    init.signal = abort.signal;
  }
  if (hasBody) {
    init.body = Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>;
    init.duplex = 'half';   // required by Node's fetch for a streamed request body
  }
  return new Request(url, init);
}

/**
 * Write a Web `Response` to a Node response: status, headers (every `set-cookie` kept), then the body streamed chunk by
 * chunk (a server-sent-event stream is written as it arrives). Stops reading when the client goes away.
 */
export async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, name) => {
    if (name.toLowerCase() === 'set-cookie') return;
    headers[name] = value;
  });
  const cookies = response.headers.getSetCookie?.() ?? [];
  if (cookies.length > 0) headers['set-cookie'] = cookies;
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  const onClose = () => {
    void reader.cancel().catch(() => undefined);
  };
  res.on('close', onClose);
  let finished = false;
  try {
    // A client that left before this point never fires 'close' again, so check first.
    while (!res.destroyed) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      if (res.destroyed) break;
      res.write(value);
    }
  } finally {
    res.off('close', onClose);
    // A body left unread (the client went away) is cancelled, so its source can clean up.
    if (!finished) await reader.cancel().catch(() => undefined);
    if (!res.writableEnded && !res.destroyed) res.end();
  }
}

/**
 * Discard whatever is left of a request body nobody read (the SDK answers an oversized body 413 without reading it), so
 * a keep-alive connection is not left waiting on it.
 */
export function drainRequest(req: IncomingMessage): void {
  if (!req.readableEnded && !req.destroyed) req.resume();
}

/** The level of a handler-reported error, by the status the request was answered with: 4xx debug, anything else warn. */
export function handlerErrorLevel(status: number): 'debug' | 'warn' {
  return status >= 400 && status < 500 ? 'debug' : 'warn';
}
