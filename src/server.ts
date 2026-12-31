/**
 * VectrosMCPServer — the public class. Composes:
 *   - API-key parse + warnings
 *   - Vectros SDK client construction
 *   - MCP Server with the tool catalog registered
 *   - The `tools: [...]` opt-in filter
 *
 * The transport is connected separately via `server.connect(transport)`:
 * `cli.ts` wires stdio, `cli-http.ts` wires HTTP.
 *
 * Public surface — the constructor options are {@link VectrosMCPServerOptions}.
 */
// MCP SDK v2. The low-level `Server` registers handlers by METHOD NAME
// (`'tools/list'`), and a handler receives `(request, ctx)` instead of v1's `(request, extra)`.
import { AsyncLocalStorage } from 'node:async_hooks';
import { Server, type ServerContext, type Transport } from '@modelcontextprotocol/server';
import { VectrosClient } from '@vectros-ai/sdk';
import { z } from 'zod';

import { parseApiKey, warnOnSuboptimalKey } from './auth.js';
import { BUILD_INFO } from './build-info.js';
import { contentFreeLogger, createLogger, type Logger } from './log.js';
import { resolveIdentity } from './identity.js';
import { connectorIdentityText, type ConnectorIdentity, type ConnectorIdentityText } from './connector-identity.js';
import { validateBaseUrl } from './base-url.js';
import { ALL_TOOL_FACTORIES, type ToolName, TOOL_NAMES } from './tools/index.js';
import type { ToolDefinition, ToolExtra, ToolResult } from './tools/types.js';
import { toolError } from './tools/errors.js';
import {
  ALL_RESOURCE_FACTORIES,
  type ResourceName,
  RESOURCE_NAMES,
} from './resources/index.js';
import type { ResourceDefinition } from './resources/types.js';
import { zodShapeToJsonSchema } from './zod-to-json-schema.js';

const DEFAULT_ENVIRONMENT = 'https://api.vectros.ai';

/** The keys the tool's schema takes at `path`: the tool's own arguments for `[]`, those of a nested object below it. */
function validKeysAt(tool: ToolDefinition, path: readonly PropertyKey[]): string[] {
  let shape = tool.inputSchema as z.ZodRawShape;
  let current: unknown;
  for (const step of path) {
    current = typeof step === 'number' ? (current as z.ZodArray).element : shape[String(step)];
    while (current instanceof z.ZodOptional || current instanceof z.ZodDefault || current instanceof z.ZodNullable) current = current.unwrap();
    if (current instanceof z.ZodObject) shape = current.shape;
  }
  return Object.keys(shape);
}

/**
 * Format a zod validation failure into an agent-actionable message. An unknown
 * argument (the strict-mode `unrecognized_keys` issue), at the top level or inside a nested
 * object, is called out by name alongside the arguments valid in that place — so an agent that
 * invents an arg (e.g. a `filter` object) learns the offending key AND what it should have sent,
 * instead of getting a wrong-but-plausible result. Other issues (missing required,
 * wrong type) fall through to zod's own message.
 */
function formatArgError(tool: ToolDefinition, error: z.ZodError): string {
  const unknown = error.issues.filter((i): i is typeof i & { keys: string[] } => i.code === 'unrecognized_keys');
  if (unknown.length > 0) {
    // `metrics[0].fields`: the place as an agent would write it.
    const place = (path: readonly PropertyKey[]): string =>
      path.map((p, i) => (typeof p === 'number' ? `[${p}]` : `${i > 0 ? '.' : ''}${String(p)}`)).join('');
    const names = unknown.flatMap((i) => i.keys.map((k) => place([...i.path, k])));
    // Keyed without the index, so fifty wrong items list the valid keys once.
    const valid = new Map(unknown.map((i) => [place(i.path).replace(/\[\d+\]/g, '[]') || tool.name, validKeysAt(tool, i.path).join(', ')]));
    return (
      `Unknown argument(s): ${names.join(', ')}. ` +
      [...valid].map(([where, keys]) => `Valid arguments for ${where}: ${keys}. `).join('') +
      `Pass only these — an unrecognized argument is rejected, not ignored.`
    );
  }
  return `Invalid arguments: ${error.message}`;
}

export interface VectrosMCPServerOptions {
  /** Vectros API key. REQUIRED. Recommended shape: ssk_live_... or ssk_test_.... */
  apiKey: string;
  /** Opt-in tool filter. Default: all tools enabled. */
  tools?: ToolName[];
  /**
   * Opt-in resource filter. Default: all resources enabled.
   * Pass `[]` to register zero resources (the server then advertises no
   * resources capability).
   */
  resources?: ResourceName[];
  /**
   * Vectros API base URL. Default: https://api.vectros.ai. The SDK
   * calls this `environment`; we keep the more descriptive `apiBaseUrl`
   * on our surface.
   */
  apiBaseUrl?: string;
  /** Provide a logger to capture server output. Default: pino → stderr. */
  logger?: Logger;
  /**
   * Which transport this server will be wired up with. Optional; only
   * affects tool behavior that depends on local filesystem access
   * (currently `document_ingest`'s filePath mode is stdio-only). The
   * CLI entry points set this — `cli.ts` passes 'stdio',
   * `cli-http.ts` passes 'http'. Programmatic embedders default to
   * 'stdio' semantics if omitted.
   */
  transport?: 'stdio' | 'http';
  /**
   * If true (the default), perform a GET /v1/ping check during
   * `connect()` to fail-fast on bad credentials BEFORE the MCP
   * client sends its first tool call. The default is safe — callers
   * who don't want the network roundtrip on startup can set false,
   * but the trade-off is "credential failures surface mid-tool-call
   * rather than at startup."
   *
   * The CLI honors `VECTROS_MCP_SKIP_PING_VALIDATION=1` env var as
   * an explicit opt-out (sets this to false). Useful in CI / dev
   * environments where the API isn't reachable.
   */
  validateOnStart?: boolean;
  /**
   * Filesystem root that `document_ingest`'s stdio `filePath` mode is
   * jailed to. Overrides `VECTROS_MCP_INGEST_ROOT`; when both are
   * absent the tool uses `process.cwd()`, unless that is a file system
   * root or is or contains the home directory: then it refuses.
   */
  ingestRoot?: string;
}

/**
 * Set only while createPerRequestServer builds a server: the HTTP entry's (`cli-http.ts`) server for one request. The process
 * has already announced its key and warned about its shape once, so a per-request server repeats neither and logs its
 * setup at debug. Kept off the constructor so it is not part of the public type.
 */
let buildingPerRequest = false;

/** Build the HTTP entry's server for one request (see buildingPerRequest). Package-internal. */
export function createPerRequestServer(opts: VectrosMCPServerOptions): VectrosMCPServer {
  buildingPerRequest = true;
  try {
    return new VectrosMCPServer(opts);
  } finally {
    buildingPerRequest = false;
  }
}

/**
 * How a hosted, per-request server is built: the credential is opaque to this package (the host has already
 * authenticated the caller and supplies the upstream credential), and nothing is read from the process environment.
 * Used by `createRequestServer`; call that rather than passing this directly.
 */
export interface RequestScopedConstruction {
  readonly requestScoped: true;
  /** Accept a loopback API base URL (local development). Default false. */
  readonly allowLoopbackBaseUrl?: boolean;
  /** The connector and context this server answers for; carried in its title, instructions and tool descriptions. */
  readonly identity?: ConnectorIdentity;
  /** The header that carries the running tool's name on that tool's API calls. Unset: no header is sent. */
  readonly toolNameHeader?: string;
}

/**
 * A header name the tool-name stamp may use: an `X-` extension header (any case), at most 64 characters, so it cannot be
 * a standard header such as Authorization.
 */
const TOOL_NAME_HEADER = /^[Xx]-[A-Za-z0-9][A-Za-z0-9-]{0,61}$/;

/**
 * Package-internal access to a server's protocol server and its credential check, for the HTTP paths in this package.
 * Kept off the class (and out of the package index) so they are not part of its public type.
 */
const internals = new WeakMap<VectrosMCPServer, { protocolServer: Server; validateCredentials: () => Promise<void> }>();

/** The MCP protocol server behind a VectrosMCPServer, for an HTTP handler that connects it itself. */
export function protocolServerOf(server: VectrosMCPServer): Server {
  const i = internals.get(server);
  if (!i) throw new Error('not a VectrosMCPServer');
  return i.protocolServer;
}

/** Check a server's credential once (GET /v1/ping), as connect() does when validateOnStart is set. */
export function validateCredentialsOf(server: VectrosMCPServer): Promise<void> {
  const i = internals.get(server);
  if (!i) throw new Error('not a VectrosMCPServer');
  return i.validateCredentials();
}

/**
 * The tool whose handler is running, and the server running it, for the API calls made inside it (and only those). One
 * store for the whole module: an AsyncLocalStorage instance that has been entered stays registered with the process for
 * good on Node versions before 24 and slows every later async operation, so a store per server (one per hosted request)
 * would degrade a long-running process without bound.
 */
const runningTool = new AsyncLocalStorage<{ owner: VectrosMCPServer; name: string }>();

export class VectrosMCPServer {
  private readonly server: Server;
  private readonly log: Logger;
  private readonly tools: ToolDefinition[];
  private readonly resources: ResourceDefinition[];
  private readonly apiKey: string;
  private readonly environment: string;
  private readonly validateOnStart: boolean;
  private readonly requestScoped: boolean;
  private readonly identity: ConnectorIdentityText | undefined;

  constructor(opts: VectrosMCPServerOptions, construction?: RequestScopedConstruction) {
    const perRequest = buildingPerRequest;
    const requestScoped = construction?.requestScoped === true;
    this.requestScoped = requestScoped;
    // Checked first, so a name that cannot identify the connector rejects before anything else is set up; the final text
    // waits for the tool set, below.
    this.identity = requestScoped && construction?.identity !== undefined ? connectorIdentityText(construction.identity) : undefined;
    const toolNameHeader = requestScoped ? construction?.toolNameHeader : undefined;
    if (toolNameHeader !== undefined && !TOOL_NAME_HEADER.test(toolNameHeader)) {
      throw new Error('toolNameHeader must be an X- header name: letters, digits and hyphens, at most 64 characters.');
    }
    // A request-scoped server takes its debug setting from the host's logger, never from the environment.
    // Its lines carry no caller data (contentFreeLogger).
    this.log = requestScoped ? contentFreeLogger(opts.logger ?? createLogger({ debug: false })) : (opts.logger ?? createLogger({}));
    // Setup lines repeat on every request of a hosted server, so they are debug there.
    const setup = (obj: object, msg: string) => (requestScoped || perRequest ? this.log.debug(obj, msg) : this.log.info(obj, msg));

    let apiKey = opts.apiKey;
    if (requestScoped) {
      // The host supplies a credential it has already checked; its shape is the host's business, except that it must be
      // something an Authorization header can carry. A value that cannot would surface as an error naming the value.
      apiKey = typeof opts.apiKey === 'string' ? opts.apiKey.trim() : '';
      if (apiKey.length === 0) throw new Error('createRequestServer needs the upstream credential for this request.');
      if (!/^[\x21-\x7e]+$/.test(apiKey)) {
        throw new Error('createRequestServer: the credential must be printable ASCII with no spaces or control characters.');
      }
    } else {
      // Auth: parse and warn (fail fast on a malformed key).
      const keyInfo = parseApiKey(opts.apiKey);
      if (!perRequest) {
        warnOnSuboptimalKey(keyInfo, this.log);
        this.log.info(
          { keyPrefix: keyInfo.prefix, keyEnv: keyInfo.env },
          'authenticated against Vectros',
        );
      }
    }

    // SDK client. Validate the base URL here too — the CLI entry
    // points validate before construction, but a programmatic embedder reaches
    // this directly; an unvalidated host would exfiltrate the API key via
    // /v1/ping. Throws InvalidBaseUrlError on a non-Vectros / insecure host.
    const environment = opts.apiBaseUrl ?? DEFAULT_ENVIRONMENT;
    // A request-scoped server never reads the insecure-base-URL opt-out from the environment: only a Vectros host over HTTPS.
    validateBaseUrl(environment, {
      // The process server has already given this warning once; a per-request server logs it at debug.
      warn: (m) => (perRequest ? this.log.debug(m) : this.log.warn(m)),
      ...(requestScoped ? { allowInsecure: false, allowLoopback: construction?.allowLoopbackBaseUrl === true } : {}),
    });
    // With a tool-name header, every API call made while a tool runs carries that tool's name; any other call (the
    // start-up ping, a resource read) carries none, because the supplier answers only inside a running tool.
    const toolHeaders = (): Record<string, string> => {
      const running = this.currentToolName();
      return toolNameHeader !== undefined && running !== undefined ? { [toolNameHeader]: running } : {};
    };
    const client = new VectrosClient({
      token: apiKey,
      environment,
      ...(toolNameHeader !== undefined ? { headers: { [toolNameHeader]: () => this.currentToolName() } } : {}),
    });

    // Stash for connect-time validation.
    this.apiKey = apiKey;
    this.environment = environment;
    this.validateOnStart = opts.validateOnStart ?? !requestScoped;

    // Build the enabled tool set.
    const requested = opts.tools ?? [...TOOL_NAMES];
    const invalid = requested.filter((n) => !TOOL_NAMES.includes(n as ToolName));
    if (invalid.length > 0) {
      throw new Error(
        `Unknown tool names in opts.tools: ${invalid.join(', ')}. ` +
          `Valid names: ${TOOL_NAMES.join(', ')}.`,
      );
    }
    this.tools = requested.map((name) => {
      const factory = ALL_TOOL_FACTORIES[name];
      return factory({
        client,
        log: this.log,
        apiKey,
        environment,
        // A request-scoped server is always remote: document_ingest's filePath mode, which reads the server's own
        // filesystem, is refused, and no ingest root is passed.
        transport: requestScoped ? 'http' : opts.transport,
        ingestRoot: requestScoped ? undefined : opts.ingestRoot,
        apiHeaders: toolHeaders,
      });
    });
    setup(
      { tools: this.tools.map((t) => t.name) },
      `${this.tools.length} tool(s) enabled`,
    );

    // The instructions say whether the tools can write, from the tools this server actually offers (every one declares
    // readOnlyHint: true, or not), so a host cannot pass one posture and offer another.
    if (this.identity !== undefined && construction?.identity !== undefined) {
      this.identity = connectorIdentityText(construction.identity, {
        readOnly: this.tools.every((t) => t.annotations?.readOnlyHint === true),
      });
    }

    // Build the enabled resource set.
    const requestedResources = opts.resources ?? [...RESOURCE_NAMES];
    const invalidResources = requestedResources.filter(
      (n) => !RESOURCE_NAMES.includes(n as ResourceName),
    );
    if (invalidResources.length > 0) {
      throw new Error(
        `Unknown resource names in opts.resources: ${invalidResources.join(', ')}. ` +
          `Valid names: ${RESOURCE_NAMES.join(', ')}.`,
      );
    }
    this.resources = requestedResources.map((name) => {
      const factory = ALL_RESOURCE_FACTORIES[name];
      return factory({
        client,
        log: this.log,
        apiKey,
        environment,
      });
    });
    setup(
      { resources: this.resources.map((r) => r.name) },
      `${this.resources.length} resource(s) enabled`,
    );

    // MCP Server instance — advertise both tools + resources
    // capabilities (resources only if any are registered).
    const capabilities: { tools: object; resources?: object } = { tools: {} };
    if (this.resources.length > 0) {
      capabilities.resources = {};
    }
    this.server = new Server(
      { name: '@vectros-ai/mcp-server', version: BUILD_INFO.mcpServer, ...(this.identity ? { title: this.identity.title } : {}) },
      { capabilities, ...(this.identity ? { instructions: this.identity.instructions } : {}) },
    );

    this.wireHandlers();
    internals.set(this, { protocolServer: this.server, validateCredentials: () => this.validateCredentials() });
  }

  /**
   * Wire `tools/list` and `tools/call` JSON-RPC handlers on the
   * underlying MCP Server. Each tool's handler is wrapped to convert
   * thrown errors into `isError: true` tool results.
   */
  private wireHandlers(): void {
    // SDK type-union disambiguation note: setRequestHandler's return
    // type is a ServerResult union that includes a
    // `{task: {...}}` variant. Our handlers return CallToolResult-
    // shaped objects (`{content, isError?}`) — assignable at runtime
    // but TypeScript's strict-distributive union check can't pick
    // the right variant. Cast the return to `unknown` to suppress.
    this.server.setRequestHandler('tools/list', async () =>
      ({
        tools: this.tools.map((t) => ({
          name: t.name,
          title: t.title,
          // A connector's tools carry its identity, since several connectors expose the same tool names side by side.
          description: this.identity ? t.description + this.identity.toolDescriptionSuffix : t.description,
          // additionalProperties:false advertises strict argument validation to the
          // MCP client (a well-behaved client rejects an unknown key before the call).
          // The server enforces it too (z.object(...).strict() below) so a raw JSON-RPC
          // call that skips client validation is still rejected — belt and suspenders.
          inputSchema: { ...zodShapeToJsonSchema(t.inputSchema), additionalProperties: false },
          // Forwarded from the tool's own definition, not hand-copied here: adding an
          // annotation to a tool factory does nothing for a client unless it also reaches
          // this emitted list — the actual `tools/list` response a host reads, not the
          // source that builds it.
          ...(t.annotations ? { annotations: t.annotations } : {}),
        })),
      }) as unknown as never,
    );

    this.server.setRequestHandler('tools/call', async (req, ctx) => {
      const tool = this.tools.find((t) => t.name === req.params.name);
      let result: ToolResult;
      if (!tool) {
        result = toolError(req.params.name ?? 'unknown', new Error('No such tool.'));
      } else {
        // Validate args via zod. `.strict()` REJECTS unknown top-level keys instead of
        // silently stripping them — closing the "silent wrong-results" class where an
        // invented arg (e.g. `filter`) was dropped and a tool ran in an unintended mode
        // (record_query fell through to list mode). A strict rejection self-corrects the
        // agent immediately; a silent wrong result does not.
        const parsed = z.object(tool.inputSchema).strict().safeParse(req.params.arguments ?? {});
        if (!parsed.success) {
          result = toolError(tool.name, new Error(formatArgError(tool, parsed.error)));
        } else {
          try {
            // The name stamped on the tool's API calls is the tool found in this server's own list above, never a value
            // read from a header.
            result = await runningTool.run({ owner: this, name: tool.name }, () =>
              tool.handler(parsed.data as Record<string, unknown>, toToolExtra(ctx)),
            );
          } catch (err) {
            // Defensive — tool handlers should already catch internally.
            result = toolError(tool.name, err);
          }
        }
      }
      // See the comment on the `tools/list` handler above for
      // why this cast is needed.
      return (this.requestScoped ? this.withoutCredential(result) : result) as unknown as never;
    });

    // Resources — only wire if any are registered. Skipping the
    // handler-wire when resources=[] means the MCP server doesn't
    // accept resources/list calls at all, matching the "advertise
    // no resources capability" behavior in the constructor.
    if (this.resources.length > 0) {
      this.server.setRequestHandler('resources/list', async () =>
        ({
          resources: this.resources.map((r) => ({
            uri: r.uri,
            name: r.name,
            title: r.title,
            description: r.description,
            mimeType: r.mimeType,
          })),
        }) as unknown as never,
      );

      this.server.setRequestHandler('resources/read', async (req) => {
        const uri = req.params.uri;
        const resource = this.resources.find((r) => r.uri === uri);
        if (!resource) {
          // MCP spec: unknown URI → throw an error (the SDK converts
          // to a JSON-RPC error response). No "isError" flag like
          // tools — resources use protocol-level errors.
          throw new Error(`No such resource URI: ${uri}`);
        }
        try {
          const text = await resource.read();
          return {
            contents: [
              {
                uri: resource.uri,
                mimeType: resource.mimeType,
                text,
              },
            ],
          } as unknown as never;
        } catch (err) {
          this.log.warn(
            { resource: resource.name, uri, err: this.requestScoped ? this.redact(String(err)) : String(err) },
            'resource read failed',
          );
          if (this.requestScoped && err instanceof Error) throw new Error(this.redact(err.message));
          throw err;
        }
      });
    }
  }

  /**
   * Connect the underlying MCP Server to a transport (stdio, HTTP,
   * etc.). Returns when the connection is established; the server
   * continues serving until the transport closes.
   *
   * If `validateOnStart` (default true) is enabled, performs a
   * GET /v1/ping check BEFORE wiring the transport. On failure,
   * throws — your MCP client sees a startup error instead
   * of a confusing "tools work but the first call 401s" experience.
   */
  async connect(transport: Transport): Promise<void> {
    if (this.validateOnStart) {
      await this.validateCredentials();
    }
    await this.server.connect(transport);
    this.log[this.requestScoped ? 'debug' : 'info']({ transport: transport.constructor.name }, 'MCP server connected');
  }

  /**
   * GET /v1/ping with the configured credential. Throws on non-2xx.
   * Called by `connect()` if `validateOnStart` is true.
   *
   * Uses `resolveIdentity` so it stays in lockstep with the
   * graceful-degradation contract (works whether backend has shipped
   * the extended ping shape or not — we only care about the 2xx vs
   * non-2xx signal for validation).
   */
  private async validateCredentials(): Promise<void> {
    try {
      await resolveIdentity({
        log: this.log,
        apiKey: this.apiKey,
        environment: this.environment,
      });
      this.log.info(
        { url: `${this.environment.replace(/\/$/, '')}/v1/ping` },
        'startup ping validation ok',
      );
    } catch (err) {
      this.log.fatal(
        { err: err instanceof Error ? err.message : String(err) },
        'startup ping validation failed — check credential + base URL',
      );
      throw err;
    }
  }

  /**
   * A request server's text with its credential replaced, so nothing it returns can carry the value. A value too short
   * to be a credential (under 8 characters) would match ordinary text, so it is left alone.
   */
  private redact(text: string): string {
    return this.apiKey.length >= 8 ? text.split(this.apiKey).join('[credential]') : text;
  }

  private withoutCredential(result: ToolResult): ToolResult {
    return {
      ...result,
      content: result.content.map((c) => (c.type === 'text' && typeof c.text === 'string' ? { ...c, text: this.redact(c.text) } : c)),
    } as ToolResult;
  }

  /** The name of this server's tool whose handler is running in the current async context, if any. */
  private currentToolName(): string | undefined {
    const running = runningTool.getStore();
    return running?.owner === this ? running.name : undefined;
  }

  /** Close the underlying MCP Server. Idempotent. */
  async close(): Promise<void> {
    await this.server.close();
  }

  /**
   * Names of the tools registered on this server, in registration
   * order. Useful for tests + diagnostic logs. Read-only — the
   * registered set is fixed at construction time.
   */
  get registeredToolNames(): readonly ToolName[] {
    return this.tools.map((t) => t.name);
  }

  /**
   * Names of the resources registered on this server, in
   * registration order. Read-only.
   */
  get registeredResourceNames(): readonly ResourceName[] {
    return this.resources.map((r) => r.name);
  }
}

/**
 * v2's handler context mapped onto the {@link ToolExtra} every tool takes, so the tools themselves are unchanged:
 * v1's `extra.signal`, `extra._meta` and `extra.sendNotification` are v2's `ctx.mcpReq.signal`, `ctx.mcpReq._meta` and
 * `ctx.mcpReq.notify`. Exported for its unit test.
 */
export function toToolExtra(ctx: ServerContext): ToolExtra {
  return {
    signal: ctx.mcpReq.signal,
    _meta: ctx.mcpReq._meta as ToolExtra['_meta'],
    sendNotification: (notification) => ctx.mcpReq.notify(notification as Parameters<ServerContext['mcpReq']['notify']>[0]),
  };
}
