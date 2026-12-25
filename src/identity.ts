/**
 * Shared identity-resolution helper.
 *
 * Used by BOTH `current_identity` tool AND `identity` resource —
 * single source of truth for the graceful-degradation contract (see
 * {@link resolveIdentity}).
 *
 * Bypasses the SDK because `client.auth.ping()` is typed
 * `Promise<void>` and discards the response body, so the extended
 * `/v1/ping` fields would never reach us.
 */
import type { Logger } from './log.js';
import { BUILD_INFO } from './build-info.js';

export interface IdentityShape {
  status: 'ok';
  environment?: 'staging' | 'production';
  principalType?: 'root_key' | 'scoped_key' | 'token';
  // Extended fields — the /v1/ping response carries these in full today
  // (they are absent only on the derived-only no-fetch path below):
  tenantId?: string;
  principalKeyId?: string;
  principalLabel?: string;
  allowedActions?: string[];
  // The credential's reach: an owning userId plus per-namespace `namespace:value`
  // scope strings (e.g. "org:<uuid>"). No orgId/clientId keys — org and client
  // are ordinary reserved namespaces.
  dataScope?: { userId?: string; scopes?: string[] };
  tokenExpiresAt?: number;
  // Client-side provenance — this build's own version + the bundled SDK version
  // (see build-info.ts). Always client-derived, never fetched: the server has no
  // way to know what a given MCP server binary shipped with, so these are stamped
  // in below rather than merged from /v1/ping's `extended` response.
  mcpServerVersion?: string;
  sdkVersion?: string;
  // Allow pass-through of any future backend-added fields without
  // requiring an MCP server release.
  [key: string]: unknown;
}

export function deriveEnvironment(
  environment: string | undefined,
): 'staging' | 'production' | undefined {
  if (!environment) return undefined;
  if (environment.includes('staging')) return 'staging';
  if (environment.includes('api.vectros.ai')) return 'production';
  return undefined;
}

export function derivePrincipalType(
  apiKey: string | undefined,
): 'root_key' | 'scoped_key' | 'token' | undefined {
  if (!apiKey) return undefined;
  const prefix = apiKey.split('_')[0];
  if (prefix === 'sk') return 'root_key';
  if (prefix === 'ssk') return 'scoped_key';
  if (prefix === 'st') return 'token';
  return undefined;
}

export interface ResolveIdentityCtx {
  log: Logger;
  apiKey?: string;
  environment?: string;
  /** Extra headers for the ping (the running tool's name, when the host asked for it). */
  headers?: Record<string, string>;
}

/**
 * Resolve identity: raw GET /v1/ping + client-side derivation,
 * merged with extended-shape graceful-degradation semantics.
 *
 * Throws if /v1/ping returns non-2xx (auth failure or upstream).
 * Caller is responsible for wrapping into a tool/resource error.
 *
 * Returns the derived-only shape when apiKey or environment is
 * missing (e.g., test mocks omit them, or programmatic embedders
 * skip them).
 */
export async function resolveIdentity({
  log,
  apiKey,
  environment,
  headers,
}: ResolveIdentityCtx): Promise<IdentityShape> {
  const derived: IdentityShape = {
    status: 'ok',
    environment: deriveEnvironment(environment),
    principalType: derivePrincipalType(apiKey),
    mcpServerVersion: BUILD_INFO.mcpServer,
    sdkVersion: BUILD_INFO.sdk,
  };

  if (!apiKey || !environment) {
    log.debug({ component: 'identity', mode: 'derived-only' }, 'identity derived (no fetch)');
    return derived;
  }

  const url = `${environment.replace(/\/$/, '')}/v1/ping`;
  const res = await fetch(url, {
    headers: { ...headers, Authorization: `Bearer ${apiKey}` },
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const e = new Error(`HTTP ${res.status}: ${body || res.statusText}`) as Error & {
      statusCode: number;
    };
    e.statusCode = res.status;
    throw e;
  }

  // Parse the identity JSON, tolerating an empty or non-JSON body.
  let extended: Record<string, unknown> = {};
  const rawBody = await res.text();
  if (rawBody.trim().length > 0) {
    try {
      extended = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      log.debug(
        { component: 'identity', rawBodyLen: rawBody.length },
        'identity: ping body not JSON, using derived shape only',
      );
    }
  }

  // Merge derived + extended. Extended fields override derived
  // (backend is authoritative once it ships them) — except status, mcpServerVersion
  // and sdkVersion, which are always client-derived: the backend has no way to know
  // what a given MCP server binary shipped with, so those three are re-asserted
  // after the spread rather than left open to an (unexpected) same-named field.
  const merged: IdentityShape = {
    ...derived,
    ...extended,
    status: 'ok',
    mcpServerVersion: derived.mcpServerVersion,
    sdkVersion: derived.sdkVersion,
  };

  log.debug(
    {
      component: 'identity',
      mode: rawBody.trim().length > 0 ? 'extended' : 'derived',
      fields: Object.keys(merged),
    },
    'identity resolved',
  );

  return merged;
}
