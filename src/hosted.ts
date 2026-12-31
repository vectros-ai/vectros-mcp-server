/**
 * Serving the Vectros tools from a host that authenticates its own callers: one server and one stateless transport per
 * request.
 *
 * The host (a hosted connector, a gateway) checks the caller, decides which Vectros credential the request runs under,
 * and passes it in. Nothing here reads the process environment or keeps state between requests: the credential, the tool
 * filter and the logger are the request's own, and the server and transport are built for the request and closed with
 * it. A stateless transport serves one request only, so both are built per request.
 *
 * The server built here:
 *  - runs as a remote server (`transport: 'http'`): `document_ingest` accepts `text` and refuses `filePath`, because the
 *    host's filesystem is not the caller's;
 *  - makes no credential check on start (no ping): the host has checked the caller, and a failing credential surfaces
 *    on the first tool call;
 *  - accepts any credential an Authorization header can carry (no key-format check), since the host may hold a
 *    short-lived token, and keeps it out of what it returns;
 *  - calls only a Vectros API host over HTTPS (a loopback address only with `allowLoopbackBaseUrl`), and ignores the
 *    environment's insecure-base-URL opt-out.
 *
 * Checking the `Host` and `Origin` of the incoming request (DNS-rebinding protection) is the host's job, as is
 * authenticating the caller.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { VectrosMCPServer, protocolServerOf, type VectrosMCPServerOptions } from './server.js';
import { drainRequest, handlerErrorLevel, toWebRequest, writeWebResponse } from './transport/node-web.js';
import type { ConnectorIdentity } from './connector-identity.js';
import { contentFreeLogger, createLogger, type Logger } from './log.js';

/**
 * The logger of a request server the host gives none: built once and shared, since a logger holds no request data and
 * a new stderr stream per request would never be closed.
 */
let sharedLogger: Logger | undefined;
const defaultLogger = (): Logger => (sharedLogger ??= createLogger({ debug: false }));

/** The options of one request's server: the server options a host may set, plus the request's credential. */
export interface RequestServerOptions
  extends Pick<VectrosMCPServerOptions, 'tools' | 'resources' | 'apiBaseUrl' | 'logger'> {
  /**
   * The Vectros credential this request runs under, supplied by the host for each request. Surrounding whitespace is
   * trimmed; the rest must be printable ASCII with no spaces.
   */
  credential: string;
  /** Accept a loopback API base URL (`localhost`, `127.0.0.1`, `::1`), for local development. Default false. */
  allowLoopbackBaseUrl?: boolean;
  /**
   * The connector and context this request is answered for. When given, the server's title is the connector's name, its
   * instructions name both and say whether the tools it offers only read data or also write it, and every tool
   * description ends with both, so a client showing several connectors' tools side by side can tell them apart. Control,
   * format and other invisible characters are removed, the names are cut to 64 and 100 characters, and each is quoted.
   * Rejects when a name has no visible characters.
   */
  identity?: ConnectorIdentity;
  /**
   * The name of a header that carries the running tool's name, for example `X-Vectros-Mcp-Tool`. When given, every
   * Vectros API call a tool makes while it runs carries that header, set to the tool's name as this server lists it;
   * listing tools, reading resources and every other call carry none, and nothing is sent to a host other than the
   * Vectros API. Must be an `X-` header name.
   */
  toolNameHeader?: string;
}

/** Build the server for one request. Connect it to a fresh transport, and close both when the request ends. */
export function createRequestServer(opts: RequestServerOptions): VectrosMCPServer {
  const { credential, tools, resources, apiBaseUrl, logger, allowLoopbackBaseUrl, identity, toolNameHeader } = opts;
  // Only the options a host may set are read, so a caller cannot turn on file access or a start-up ping at runtime.
  return new VectrosMCPServer(
    { apiKey: credential, tools, resources, apiBaseUrl, logger: logger ?? defaultLogger(), transport: 'http', validateOnStart: false },
    { requestScoped: true, allowLoopbackBaseUrl: allowLoopbackBaseUrl === true, identity, toolNameHeader },
  );
}

export interface HandleRequestOptions extends RequestServerOptions {
  /**
   * The request body, when the host has already read and parsed it. Otherwise the transport reads it from the request,
   * so a host whose body parser consumed the stream must pass it here.
   */
  parsedBody?: unknown;
}

/**
 * The origin the Web `Request` handed to the SDK is built on. Only the path and the body are read; the request's own
 * `Host` header is never trusted for anything (checking it is the host's job, see above).
 */
const REQUEST_ORIGIN = 'http://mcp.invalid';

/**
 * Answer one MCP request: build a server for the request, handle it, and close everything once the response has
 * finished. Both protocol eras are served on the same URL (MCP SDK v2 `createMcpHandler`): a
 * 2026-07-28 client (`server/discover`, no `initialize`) takes the modern path, and a 2025-era client (`initialize`,
 * `initialized`, `tools/list`) the stateless legacy path; one server definition backs both, so their tool lists and
 * identity text cannot drift. Only `POST` is served; any other method (a `GET` event stream, a `DELETE` of a session) is
 * answered `405`, since a stateless server keeps no stream or session. Rejects when the server cannot be built (an
 * empty credential, a base URL that is not a Vectros host) or the request cannot be handled; check `res.headersSent`
 * before writing an error response.
 */
export async function handleHostedMcpRequest(req: IncomingMessage, res: ServerResponse, opts: HandleRequestOptions): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: this server is stateless and answers POST only.' }, id: null }));
    return;
  }
  const { parsedBody, ...serverOpts } = opts;
  // Built before the handler so that a bad credential or base URL rejects here, before anything is written.
  const server = createRequestServer(serverOpts);
  let handlerError: Error | undefined;
  const handler = createMcpHandler(() => protocolServerOf(server), {
    legacy: 'stateless',
    onerror: (err) => {
      handlerError ??= err;
    },
  });
  let closed = false;
  const closeAll = async () => {
    if (closed) return;
    closed = true;
    await handler.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  };
  res.on('close', () => {
    void closeAll();
  });
  let status = 0;
  try {
    const response = await handler.fetch(
      toWebRequest(req, REQUEST_ORIGIN, parsedBody !== undefined, res),
      parsedBody !== undefined ? { parsedBody } : undefined,
    );
    status = response.status;
    await writeWebResponse(res, response);
    if (parsedBody === undefined) drainRequest(req);
  } catch (err) {
    await closeAll();
    throw err;
  }
  // The 'close' listener above was attached after the response may already have closed (a host that answered early, or
  // a client that had gone); a listener added after the event never runs, so close here in that case.
  if (res.writableEnded || res.destroyed) await closeAll();
  // Logged through the same logger the request's server uses (the shared default when the host gave none), so the
  // error is never dropped. A request the client got wrong (answered 4xx) is routine, since some clients send one on
  // every new connection, so it is debug; a server-side failure is warn.
  if (handlerError) {
    const log = contentFreeLogger(serverOpts.logger ?? defaultLogger());
    log[handlerErrorLevel(status)]({ err: String(handlerError), status }, 'hosted MCP handler reported an error');
  }
}

export { handlerErrorLevel };
