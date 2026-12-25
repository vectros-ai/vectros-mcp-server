/**
 * Request options for a create. The SDK repeats a request whose answer is a 408, 429 or 5xx, or never arrives, and the first
 * one may already have written its row. With a key (`externalId`, or a folder's `slug`) the repeat returns that row; without
 * one it writes a second, so the create is sent once and the caller decides.
 */
export function createOptions(key: string | undefined): { maxRetries: 0 } | undefined {
  return key !== undefined && key.trim() !== '' ? undefined : { maxRetries: 0 };
}
