/**
 * Streamable HTTP transport.
 *
 * A Node `http.Server` that routes `/mcp` to the MCP SDK v2 HTTP handler (`createMcpHandler`), which
 * serves both protocol eras on the same URL: a 2026-07-28 client (`server/discover`) on the modern path and a 2025-era
 * client (`initialize`) on the stateless legacy path. Each request gets its own server, built by `createServer`.
 *
 * **Single credential:** the MCP server uses the env
 * `VECTROS_API_KEY` for all upstream Vectros calls — the
 * Authorization header on incoming HTTP requests is NOT mapped to
 * an upstream credential. The
 * optional `bearerToken` opt provides client-to-server auth: if set,
 * incoming requests must present `Authorization: Bearer <token>`
 * matching exactly, or they get a 401. Recommended for any
 * deployment beyond localhost.
 *
 * **Stateless:** no session is kept (SDK v2: the 2026-07-28 revision has no sessions, and the legacy path is served
 * statelessly). No `mcp-session-id` is issued, and a `GET` event stream or a `DELETE` of a session is answered `405`.
 *
 * Health check: `GET /` or `GET /healthz` returns 200 with a simple JSON body. Useful
 * for k8s readiness probes, ALB target groups, etc.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer, type IncomingMessage, type ServerResponse, type Server as HttpServer } from 'node:http';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { Logger } from '../log.js';
import { protocolServerOf, validateCredentialsOf, type VectrosMCPServer } from '../server.js';
import { drainRequest, handlerErrorLevel, toWebRequest, writeWebResponse } from './node-web.js';

export interface HttpTransportOptions {
  /** Port to listen on. Default 8765. */
  port?: number;
  /** Host to bind to. Default 127.0.0.1 (localhost-only). Pass '0.0.0.0' for all interfaces. */
  host?: string;
  /**
   * Optional client→server bearer token. If set, incoming HTTP
   * requests must present `Authorization: Bearer <token>` matching
   * EXACTLY (constant-time-compare under the hood); else 401.
   * Strongly recommended for any deployment beyond localhost.
   */
  bearerToken?: string;
  /**
   * Extra allowed `Host` header values (in addition to the bind
   * host:port + localhost aliases that are always allowed). Used for
   * DNS-rebinding protection — a request whose Host is not in the
   * allow-list is rejected with 403. Reverse-proxy deployments set
   * this to the public hostname(s). See `VECTROS_MCP_HTTP_ALLOWED_HOSTS`.
   */
  allowedHosts?: string[];
  /**
   * Extra allowed `Origin` header values (in addition to the
   * http(s) origins of the allowed hosts). A request that PRESENTS an
   * Origin not in the allow-list is rejected with 403; a request with
   * NO Origin (non-browser MCP clients) is allowed. See
   * `VECTROS_MCP_HTTP_ALLOWED_ORIGINS`.
   */
  allowedOrigins?: string[];
  /**
   * The server whose credential is checked once at start (`validateCredentials`, when `validateOnStart` is set). It
   * does not serve requests: each request gets its own server from `createServer`.
   */
  mcpServer: VectrosMCPServer;
  /** Builds the server for one request (the same options as `mcpServer`, with no start-up check). */
  createServer: () => VectrosMCPServer;
  /** Check the credential once before listening (GET /v1/ping). Default true. */
  validateOnStart?: boolean;
  /** Logger. Required. */
  log: Logger;
}

export interface HttpTransportHandle {
  /** Address the server is bound to. */
  address: { host: string; port: number };
  /** Stops the server. Idempotent. */
  close: () => Promise<void>;
}

/** Constant-time string compare. Avoids timing-attack on the bearer-token check. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** True if `host` is a loopback bind address (no network exposure). */
export function isLoopbackBindHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

/**
 * Whether to refuse starting the HTTP transport: a non-loopback bind with no
 * bearer token is an open credential proxy on the network. An explicit opt-out
 * (`VECTROS_MCP_HTTP_ALLOW_INSECURE=1`) overrides. Pure — unit-tested.
 */
export function shouldRefuseInsecureBind(host: string, hasBearer: boolean, allowInsecure: boolean): boolean {
  return !isLoopbackBindHost(host) && !hasBearer && !allowInsecure;
}

/** localhost / 127.0.0.1 / ::1 aliases for a given host (DNS-rebinding allow-list). */
function loopbackAliases(host: string): string[] {
  const h = host.toLowerCase();
  if (h === '127.0.0.1' || h === 'localhost') return ['127.0.0.1', 'localhost'];
  if (h === '::1' || h === '[::1]') return ['::1', '[::1]'];
  return [h];
}

/**
 * Build the set of allowed `Host` header values from the bind host + port,
 * plus any operator-configured extras. Includes both `host` and `host:port`
 * forms (clients may omit the port for a default-port deployment) and the
 * loopback aliases so `localhost` ↔ `127.0.0.1` both work.
 */
function buildAllowedHosts(host: string, port: number, extra: string[] = []): Set<string> {
  const set = new Set<string>();
  // Always allow loopback Host values (a rebound browser sends the attacker
  // DOMAIN as Host, never the loopback literal), plus the bind host:port. This
  // lets a `localhost` client reach a `0.0.0.0` bind without extra config.
  const hosts = [...loopbackAliases(host), '127.0.0.1', 'localhost', '::1', '[::1]'];
  for (const h of hosts) {
    set.add(h.toLowerCase());
    set.add(`${h.toLowerCase()}:${port}`);
  }
  for (const e of extra) set.add(e.trim().toLowerCase());
  return set;
}

/** Build the allowed `Origin` values: http(s) origins of every allowed host + extras. */
function buildAllowedOrigins(allowedHosts: Set<string>, extra: string[] = []): Set<string> {
  const set = new Set<string>();
  for (const h of allowedHosts) {
    set.add(`http://${h}`);
    set.add(`https://${h}`);
  }
  for (const e of extra) set.add(e.trim().toLowerCase().replace(/\/$/, ''));
  return set;
}

/**
 * DNS-rebinding / cross-origin guard. The MCP SDK's transport-level
 * `enableDnsRebindingProtection` flags are `@deprecated` in favour of
 * external middleware (this), so we validate Host + Origin ourselves:
 *   - `Host` must be in the allow-list (a rebound browser sends the attacker
 *     domain as Host → rejected even though it connected to the loopback IP);
 *   - if `Origin` is PRESENT it must be in the allow-list (blocks a malicious
 *     web page driving the local server cross-origin); a request with NO
 *     Origin (the normal non-browser MCP client) is allowed.
 *
 * Returns null when ok, or a short rejection reason.
 */
function checkHostAndOrigin(
  req: IncomingMessage,
  allowedHosts: Set<string>,
  allowedOrigins: Set<string>,
): string | null {
  const host = (req.headers.host ?? '').toLowerCase();
  if (!host || !allowedHosts.has(host)) {
    return `disallowed Host header "${req.headers.host ?? ''}"`;
  }
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== '' && !allowedOrigins.has(origin.toLowerCase().replace(/\/$/, ''))) {
    return `disallowed Origin header "${origin}"`;
  }
  return null;
}

/** Comma-split a header/env list into trimmed non-empty values. */
function splitList(value: string[] | undefined): string[] {
  return (value ?? []).flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean);
}

/** The origin the Web `Request` handed to the SDK is built on; see the `/mcp` route. */
const REQUEST_ORIGIN = 'http://mcp.invalid';

/**
 * Construct + start an HTTP server bound to the MCP server. Resolves
 * when the socket is listening (after `server.listen` 'listening'
 * event fires).
 */
export async function startHttpTransport(opts: HttpTransportOptions): Promise<HttpTransportHandle> {
  const port = opts.port ?? 8765;
  const host = opts.host ?? '127.0.0.1';
  const { mcpServer, log, bearerToken } = opts;

  // DNS-rebinding / cross-origin allow-lists. Populated after listen() so the
  // OS-assigned port (port: 0) is reflected; the handler closure reads them
  // and no request can arrive before listen resolves.
  let allowedHosts = new Set<string>();
  let allowedOrigins = new Set<string>();

  // The credential is checked once, before listening (v1 checked it in connect()).
  if (opts.validateOnStart !== false) await validateCredentialsOf(mcpServer);

  // One handler for the process; each request's server is built by the factory and closed with the request.
  // Every server still open, for close(); and, per request, the servers that request built, so a request closes only
  // its own (concurrent requests each have their own scope).
  const requestServers = new Set<VectrosMCPServer>();
  const requestScope = new AsyncLocalStorage<{ servers: Set<VectrosMCPServer>; error?: Error }>();
  const handler = createMcpHandler(
    () => {
      const s = opts.createServer();
      requestServers.add(s);
      requestScope.getStore()?.servers.add(s);
      return protocolServerOf(s);
    },
    {
      legacy: 'stateless',
      // Kept with the request it belongs to and logged once its status is known (4xx debug, otherwise warn).
      onerror: (err) => {
        const scope = requestScope.getStore();
        if (scope) scope.error ??= err;
        else log.warn({ err: String(err) }, 'MCP handler error');
      },
    },
  );

  const httpServer: HttpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // Health check — unauthenticated, separate from /mcp. Exempt from the
    // Host/Origin check too: probes (ALB/k8s) legitimately send arbitrary Host.
    if (req.method === 'GET' && (req.url === '/' || req.url === '/healthz')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'vectros-mcp-server' }));
      return;
    }

    // DNS-rebinding / cross-origin guard — BEFORE auth, so a rebound browser
    // page can't even reach the bearer check.
    const rebindReason = checkHostAndOrigin(req, allowedHosts, allowedOrigins);
    if (rebindReason) {
      log.warn(
        { url: req.url, ip: req.socket.remoteAddress, host: req.headers.host, origin: req.headers.origin },
        `HTTP request rejected: ${rebindReason}`,
      );
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden', reason: 'host_or_origin_not_allowed' }));
      return;
    }

    // Client→server bearer token check (if configured).
    if (bearerToken) {
      const provided = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      if (!provided || !constantTimeEqual(provided, bearerToken)) {
        log.warn({ url: req.url, ip: req.socket.remoteAddress }, 'HTTP request rejected: bad bearer token');
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
    }

    // Route /mcp to the SDK transport. Other paths → 404.
    if (req.url === '/mcp' || req.url?.startsWith('/mcp?') || req.url?.startsWith('/mcp/')) {
      const own: { servers: Set<VectrosMCPServer>; error?: Error } = { servers: new Set() };
      let status = 0;
      try {
        // A fixed origin: only the path and the body are read, and the Host header has been checked above. (Building it
        // from the bind host would fail for an IPv6 literal such as ::1.)
        const response = await requestScope.run(own, () => handler.fetch(toWebRequest(req, REQUEST_ORIGIN, false, res)));
        status = response.status;
        await writeWebResponse(res, response);
        drainRequest(req);
      } catch (err) {
        log.error({ err: String(err), url: req.url }, 'HTTP request handler failed');
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'internal_error' }));
        }
      } finally {
        if (own.error) log[handlerErrorLevel(status)]({ err: String(own.error), status }, 'MCP handler error');
        // A server the transport's close() already closed is not closed again.
        for (const s of own.servers) {
          if (requestServers.delete(s)) void s.close().catch(() => undefined);
        }
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found', hint: 'MCP endpoint is at /mcp' }));
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.removeListener('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const resolvedPort = typeof addr === 'object' && addr ? addr.port : port;

  // Now that the port is known, build the DNS-rebinding allow-lists. The
  // handler closure reads these; requests can only arrive after listen above.
  allowedHosts = buildAllowedHosts(host, resolvedPort, splitList(opts.allowedHosts));
  allowedOrigins = buildAllowedOrigins(allowedHosts, splitList(opts.allowedOrigins));

  log.info(
    {
      transport: 'StreamableHTTP',
      host,
      port: resolvedPort,
      bearerToken: bearerToken ? 'set' : 'none',
      allowedHosts: [...allowedHosts],
    },
    `MCP server listening on http://${host}:${resolvedPort}/mcp`,
  );

  if (!bearerToken) {
    log.warn(
      'HTTP transport started WITHOUT bearer token — anyone who can reach this port can call Vectros with your credentials. ' +
        'Set VECTROS_MCP_HTTP_BEARER_TOKEN (or the bearerToken constructor opt) for any non-localhost deployment.',
    );
  }

  return {
    address: { host, port: resolvedPort },
    close: async () => {
      await handler.close().catch(() => undefined);
      const open = [...requestServers];
      requestServers.clear();
      for (const s of open) await s.close().catch(() => undefined);
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
