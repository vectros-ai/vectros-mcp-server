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
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { VectrosMCPServer, type VectrosMCPServerOptions } from './server.js';
import { createLogger, type Logger } from './log.js';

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
}

/** Build the server for one request. Connect it to a fresh transport, and close both when the request ends. */
export function createRequestServer(opts: RequestServerOptions): VectrosMCPServer {
  const { credential, tools, resources, apiBaseUrl, logger, allowLoopbackBaseUrl } = opts;
  // Only the options a host may set are read, so a caller cannot turn on file access or a start-up ping at runtime.
  return new VectrosMCPServer(
    { apiKey: credential, tools, resources, apiBaseUrl, logger: logger ?? defaultLogger(), transport: 'http', validateOnStart: false },
    { requestScoped: true, allowLoopbackBaseUrl: allowLoopbackBaseUrl === true },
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
 * Answer one MCP request: build a server and a stateless transport, handle the request, and close both once the
 * response has finished. Only `POST` is served; any other method (a `GET` event stream, a `DELETE` of a session) is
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
  const server = createRequestServer(serverOpts);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  let closed = false;
  const closeBoth = async () => {
    if (closed) return;
    closed = true;
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  };
  res.on('close', () => {
    void closeBoth();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  } catch (err) {
    await closeBoth();
    throw err;
  }
  // The 'close' listener above was attached after the response may already have closed (a host that answered early, or
  // a client that had gone); a listener added after the event never runs, so close here in that case.
  if (res.writableEnded || res.destroyed) await closeBoth();
}
