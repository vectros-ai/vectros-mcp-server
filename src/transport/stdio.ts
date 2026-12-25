/**
 * Stdio transport wiring.
 *
 * Re-exports the MCP SDK's `StdioServerTransport` so consumers don't
 * need to know the SDK's internal module path. The HTTP
 * transport is in `transport/http.ts`.
 *
 * Convention: this module ONLY constructs and returns the transport.
 * Connecting it to the server is the caller's responsibility (see
 * `cli.ts` for the standard wiring).
 */
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

export function createStdioTransport(): StdioServerTransport {
  return new StdioServerTransport();
}

export { StdioServerTransport };
