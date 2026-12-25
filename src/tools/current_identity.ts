/**
 * current_identity — wraps `/v1/ping` for "who am I authed as?"
 * surface.
 *
 * Thin wrapper over `resolveIdentity` from `../identity.js` — that
 * helper is also used by the `identity` resource so both surfaces
 * stay in lockstep. See `resolveIdentity` for the
 * graceful-degradation contract details.
 *
 * Response shape: status, tenantId, environment, principalType, principalKeyId,
 * principalLabel?, allowedActions?, dataScope? ({ userId, scopes[] }),
 * tokenExpiresAt?, apiVersion?.
 *
 * The resolver merges over a client-side derived shape (status +
 * environment + principalType) so the no-fetch path — a test mock or a
 * programmatic embedder that omits apiKey/environment — degrades cleanly
 * rather than throwing; see resolveIdentity's contract.
 *
 * `mcpServerVersion` + `sdkVersion` are always client-derived — see
 * build-info.ts — never fetched from the API, which has no way to know
 * what a given MCP server binary shipped with. `apiVersion` is the API's own.
 *
 * A scope clause can also carry `granted_capabilities`, a reach dimension
 * alongside `allowedActions` and `dataScope` that `/v1/ping` does not report.
 * The tool description names them, so a caller knows the two fields can
 * understate a credential's reach.
 */
import type { ToolFactory, ToolResult } from './types.js';
import { toolError } from './errors.js';
import { resolveIdentity } from '../identity.js';

const inputSchema = {
  // No args — current_identity describes the current credential.
};

const currentIdentity: ToolFactory = ({ log, apiKey, environment, apiHeaders }) => ({
  name: 'current_identity',
  title: 'Current identity (tenant + principal scope)',
  description:
    "Describe the credential the MCP server is operating under. Returns tenantId, environment " +
    "(staging|production), principalType (root_key|scoped_key|token), principalKeyId, principalLabel, " +
    "allowedActions (scoped_key only: its verbs, not narrowed by data scope), dataScope (scoped_key only, when the key is " +
    "bound to an owner: { userId, scopes[] }, where each scope is a `namespace:value` string, e.g. \"org:<uuid>\"; for a " +
    "token, its absence does not mean the token is unrestricted), " +
    "tokenExpiresAt (token only, seconds since the Unix epoch) and apiVersion (the API's version number, the same number as the SDKs). Note: " +
    "this does not include granted_capabilities (member-lifecycle / forensic-read / " +
    "context-directory-read / delegate-mint / delegate-principal-stamp / " +
    "trigger-control-plane-grant / public-publish / script-egress-declare / write-policy-declare / mcp-connect) — a separate reach dimension a scope clause can carry that " +
    "/v1/ping does not report, so allowedActions+dataScope may understate a " +
    "credential's true reach. Also reports mcpServerVersion (this server's own package version) and " +
    "sdkVersion (the bundled @vectros-ai/sdk version) so a caller can tell what build it's talking to. " +
    "Use this when the user asks 'what can you do here?', 'what tenant am I in?', or 'what version is " +
    "this?'. Calls GET /v1/ping under the hood.",
  inputSchema,
  // A pure read (/v1/ping) — never creates, modifies, or deletes anything server-side.
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  handler: async (): Promise<ToolResult> => {
    try {
      const identity = await resolveIdentity({ log, apiKey, environment, headers: apiHeaders?.() });
      return {
        content: [{ type: 'text', text: JSON.stringify(identity, null, 2) }],
      };
    } catch (err) {
      log.warn({ tool: 'current_identity', err: String(err) }, 'current_identity failed');
      return toolError('current_identity', err);
    }
  },
});

export default currentIdentity;
