/**
 * document_ingest — dual-mode document creation.
 *
 * Wraps `client.documents.ingestDocument()` (inline text body) OR
 * `client.documents.uploadDocument()` (file upload via presigned URL).
 * Mode auto-selected from args:
 *   - `text` present  → inline ingest (single SDK call)
 *   - `filePath` present → upload flow (3 steps: uploadDocument()
 *                          for presigned URL → PUT bytes → return)
 *
 * Either `text` or `filePath` MUST be present; both is an error.
 *
 * **Transport asymmetry (by design):**
 *
 *   stdio transport:
 *     - `text`     → ingestDocument()
 *     - `filePath` → read local fs, uploadDocument(), PUT bytes
 *
 *   HTTP transport:
 *     - `text`     → ingestDocument() (same as stdio)
 *     - `filePath` → REJECTED at validation time. Remote MCP servers
 *                    can't read the caller's filesystem. Use text
 *                    mode or call the SDK directly.
 *
 * The rejection on HTTP+filePath is intentional and load-bearing —
 * silently failing-or-succeeding-weirdly would be worse than a
 * clear error message pointing to the workaround.
 */
import { z } from 'zod';
import { readFile, realpath } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { basename, extname, resolve, relative, isAbsolute } from 'node:path';
import type { ToolFactory, ToolResult } from './types.js';
import { toolError } from './errors.js';
import { chooseFolderMessage, howToChooseFolder, isPemKeyFile, isRefusedPath, isTooWideByDefault } from './ingest-guard.js';
import { MAX_OWNERSHIP_SCOPES } from './limits.js';
import { resolveIdentity } from '../identity.js';
import { createOptions } from './create-once.js';

/** Thrown when a filePath escapes the ingest jail. */
class IngestPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IngestPathError';
  }
}

function deniedPath(filePath: string): IngestPathError {
  return new IngestPathError(`filePath "${filePath}" is a credential file, or is in a credential folder, and is never uploaded from disk.`);
}

/** The home directory as the environment and as the user database name it, resolved; an unknown one is left out. */
async function homeDirectories(): Promise<string[]> {
  const homes: string[] = [];
  for (const read of [homedir, () => userInfo().homedir]) {
    try {
      const home = read();
      if (home) homes.push(await realpath(home).catch(() => resolve(home)));
    } catch {
      // No entry for this user: the other source, and the file system root, still apply.
    }
  }
  return homes;
}

/**
 * Canonicalize `filePath` and confine it to `ingestRoot`. Returns the
 * canonical (symlink-resolved) absolute path on success; throws
 * {@link IngestPathError} on a traversal / absolute / symlink escape, a path
 * outside the root, a non-existent file, or a denied sensitive path. With no
 * `chosenRoot` the root is the working directory, unless that is too wide.
 *
 * The model supplies `filePath`; a prompt-injection adversary would otherwise
 * read `~/.aws/credentials` / `~/.ssh/id_rsa` and exfiltrate it as a document.
 *
 * Threat model: the confused deputy is the AGENT (model authority) vs the
 * OPERATOR's secrets, with server + agent running as the same OS user. A
 * realpath→readFile TOCTOU (a separate local process swapping the file
 * mid-call) is out of scope — an attacker with write access inside the ingest
 * root already shares the operator's trust boundary.
 */
async function resolveJailedPath(filePath: string, chosenRoot: string | undefined): Promise<string> {
  const ingestRoot = chosenRoot ?? process.cwd();
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(resolve(ingestRoot));
  } catch {
    throw new IngestPathError(
      `the document ingest root "${ingestRoot}" does not exist or is not accessible. ` +
        `Set VECTROS_MCP_INGEST_ROOT to a readable directory.`,
    );
  }

  if (chosenRoot === undefined && isTooWideByDefault(canonicalRoot, await homeDirectories())) {
    throw new IngestPathError(chooseFolderMessage(canonicalRoot));
  }

  const howTo = chosenRoot === undefined ? ` No folder is set, so the folder the server was started in is used. ${howToChooseFolder()}` : '';

  // resolve() lets an ABSOLUTE filePath override the root entirely — that is
  // caught by the containment check below (the canonical path won't be inside
  // the root). realpath() resolves symlinks, defeating in-root symlink escapes.
  const requested = resolve(canonicalRoot, filePath);
  let canonical: string;
  try {
    canonical = await realpath(requested);
  } catch {
    throw new IngestPathError(
      `Cannot read filePath "${filePath}": no such file under the ingest root "${canonicalRoot}".` + howTo,
    );
  }

  const rel = relative(canonicalRoot, canonical);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new IngestPathError(
      `filePath "${filePath}" resolves outside the allowed ingest root "${canonicalRoot}". ` +
        (howTo ? howTo.trimStart() : 'Set VECTROS_MCP_INGEST_ROOT to permit a different directory.'),
    );
  }

  // The resolved file, and the name that was asked for: a refused name that is a link stays refused.
  if (isRefusedPath(canonical) || isRefusedPath(requested)) throw deniedPath(filePath);

  return canonical;
}

// The media type sent for a file, from its extension; the caller can pass fileType to override. The
// server decides whether text is extracted from the file's content, not from this type, so it is a label:
// an unknown extension is sent as application/octet-stream, and the server infers from the name in turn.
const EXT_TO_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.rtf': 'application/rtf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.epub': 'application/epub+zip',
  '.eml': 'message/rfc822',
  '.msg': 'application/vnd.ms-outlook',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.zip': 'application/zip',
};

export function inferMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return EXT_TO_MIME[ext] ?? 'application/octet-stream';
}

const inputSchema = {
  title: z
    .string()
    .min(1, 'title is required')
    .describe(
      'Human-readable document title — appears in search results and the UI. Text mode only: in file mode the ' +
        "document's title is the file's name (change it afterwards with document_update).",
    ),
  indexMode: z
    .enum(['HYBRID', 'SEMANTIC', 'TEXT', 'NONE'])
    .optional()
    .describe(
      'Index strategy. HYBRID (BM25 + dense, default; best for general retrieval), ' +
        'SEMANTIC (dense only; concept-driven queries), TEXT (BM25 only; exact-match / keyword), ' +
        'NONE (store-only / archival — retrievable by id and structured-field lookup but never in search results). ' +
        'Omit to inherit the bound schema\'s default.',
    ),
  externalId: z
    .string()
    .optional()
    .describe(
      'Stable caller-supplied id. Immutable; unique per type within your context. Re-ingesting with the same ' +
        'externalId returns the existing document (idempotent) instead of creating a duplicate — use it to make ' +
        'ingests safely retryable and as the key other records reference. Mirrors record_create. Receiving the ' +
        'existing document back is a read of it and needs documents:r in addition to documents:c; a create-only ' +
        'key gets an "already exists" error instead of the document. Pass `schemaId` with it: an externalId with ' +
        'no `schemaId` is refused (400) unless `confirmUntyped` is true.',
    ),
  upsert: z
    .boolean()
    .optional()
    .describe(
      'When true, re-ingesting an existing externalId OVERWRITES that document and re-indexes the new body ' +
        '(text mode) / re-uploads and re-indexes the new file (file mode), instead of returning the existing ' +
        'one unchanged. This is the curation/re-sync primitive: edit a source, re-ingest with upsert:true, and ' +
        'the search index reflects the new content. Requires the documents:u scope. IMPORTANT: pass the SAME ' +
        'schemaId (and type) you used originally — externalId is unique WITHIN a type. Omitting schemaId is ' +
        'refused (400) unless `confirmUntyped` is true, and with it the call targets the UNTYPED namespace, so ' +
        'it mints or updates an untyped document and never touches the typed one. The response `created` ' +
        'flag confirms which happened (created:true = a new document was minted).',
    ),
  schemaId: z
    .string()
    .optional()
    .describe(
      'Bind this document to a record schema. When set, `payload` is validated against the schema and its ' +
        'lookup fields become directly queryable via document_query (records parity). Resolve a schema id from ' +
        'its type via list_schemas. Omit for an untyped document (an untyped document that also carries an ' +
        '`externalId` needs `confirmUntyped`).',
    ),
  confirmUntyped: z
    .boolean()
    .optional()
    .describe(
      'Set true to confirm that an UNTYPED document is what you intend when you pass `externalId` without ' +
        '`schemaId`. Without it the platform refuses that combination (400): externalId is unique per schema, ' +
        'so a forgotten `schemaId` would otherwise quietly create a separate untyped copy instead of reaching the ' +
        'typed document you meant. Do not set it just to get past that error — check that the document really is ' +
        'untyped first. Ignored when `schemaId` is given or `externalId` is omitted.',
    ),
  payload: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'The document\'s structured data — a flat key/value object. With `schemaId`, declared fields (see `list_schemas` with `recordType`) are validated ' +
        'and lookup fields indexed; undeclared keys pass through as free-form and are searchable via the ' +
        'hybrid_search `filters` param. Without a schema it is stored as free-form metadata. Every number must ' +
        'fall within the signed 64-bit range — send a larger whole number as a STRING (stored exactly, ' +
        'exact-match lookup), else the ingest is refused with a 400 naming the field.',
    ),

  // Inline text mode (mutually exclusive with filePath):
  text: z
    .string()
    .min(1)
    .optional()
    .describe('Text body to ingest inline. Mutually exclusive with filePath. Either text or filePath is required.'),
  storeText: z
    .boolean()
    .optional()
    .describe(
      'FILE MODE ONLY. Whether the uploaded file\'s EXTRACTED text is retained after indexing (default ' +
        'true), fixed at ingest. true keeps the extracted text retrievable via document_get(includeText:true) ' +
        'and usable by document_ask; false discards it once indexing completes — search still works and the ' +
        'original file remains downloadable, but includeText returns textAvailable:false and document_ask is ' +
        'unavailable. false also turns OCR off, so a scanned PDF or an image gets no searchable text. NOT accepted with `text`: a text-ingested body is the document itself and is ALWAYS ' +
        'retained, so the backend has no storeText knob on the text path — passing it with `text` is rejected ' +
        'rather than silently ignored.',
    ),
  ocr: z
    .enum(['on', 'off'])
    .optional()
    .describe(
      'FILE MODE ONLY. Whether scanned PDF pages, or a file that is itself a JPEG, PNG or TIFF image, are read with OCR, at ' +
        '0.5 credits per page, blank pages included. Omit to use the document type\'s `ocr`; when the type sets none, it is `on` ' +
        'for a document that is indexed, and `off` with indexMode NONE or storeText:false. `on` with storeText:false is refused ' +
        '(400). Fixed when the document is created: a re-upload to the same document keeps the stored choice, whatever you pass. ' +
        'At most 500 pages per document are read with OCR; a JPEG or PNG over 10 MiB is not read. Needs API 1.1.0 or later. ' +
        'NOT accepted with `text`.',
    ),

  // File upload mode (mutually exclusive with text; stdio-transport-only):
  filePath: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Local filesystem path to upload. Mutually exclusive with text. ' +
        'STDIO TRANSPORT ONLY — rejected on HTTP transport (remote MCP servers can\'t read your filesystem; ' +
        'use text mode or call the SDK\'s uploadDocument directly). ' +
        'Must resolve INSIDE the configured ingest root (VECTROS_MCP_INGEST_ROOT, else the server\'s working ' +
        'directory, unless that is a file system root or is or contains the home directory); paths that escape it ' +
        '(traversal/absolute/symlink) and credential files (such as .env, .mcp.json, *.pem) are rejected. ' +
        'An empty (0-byte) file is refused.',
    ),
  fileType: z
    .string()
    .optional()
    .describe(
      'Media type of the file (e.g. "application/pdf"). Inferred from the filePath extension if omitted. The upload is ' +
        'signed for this type as the server stores it (normalized, so it can differ from the type you give). The tool sends ' +
        'the stored type. It does not decide extraction: text is extracted from document formats (text, CSV, Markdown, JSON, YAML, HTML, XML, PDF, RTF, Office, ' +
        'OpenDocument, EPUB, e-mail), detected from the file\'s content. Audio, video, archives, and images other than JPEG, PNG and TIFF are stored ' +
        'but not read: their extraction.outcome is NOT_EXTRACTED, as is any other file over 51,000,000 bytes. Over 51,000,000 bytes, ' +
        'the API refuses (400) a file whose type is a document format or unrecognized: set fileType for an image, audio, video ' +
        'or archive file whose extension does not say what it is.',
    ),

  // Common (both modes):
  folderId: z
    .string()
    .optional()
    .describe('Optional folder to ingest into. Default: tenant root.'),
  userId: z.string().optional().describe('Owning user ID. Optional. For an existing externalId it is compared, not changed (see `scopes`).'),
  scopes: z
    .array(z.string())
    .max(MAX_OWNERSHIP_SCOPES, `scopes accepts at most ${MAX_OWNERSHIP_SCOPES} entries`)
    .optional()
    .describe(
      'Scope ownership as `namespace:value` entries, at most 2 (e.g. ["org:<uuid>", ' +
        '"group:eng-team"]). `org` and `client` are reserved namespace names, registered like any ' +
        'other; others are namespaces you registered yourself. This is the document\'s COMPLETE scope declaration, and each entry must fall ' +
        'inside the `data_scope` of a single clause of your credential that also grants this write — your identity ' +
        'supplies the DEFAULT when you state none, it does not limit which value you may state. An empty array `[]` creates a PRIVATE document owned by the calling ' +
        'user alone. Omit to stamp the credential\'s full identity — the default. It applies when the call creates the ' +
        'document. An existing externalId keeps its ownership: a file upload, or a text `upsert`, is refused with the ' +
        'document unchanged when `scopes` or `userId` differs from it, or when `[]` meets a document that is not the ' +
        'user\'s own (this check needs documents:r). With a session token, pass `userId` when you re-upload your own ' +
        'private file.',
    ),
};

const documentIngest: ToolFactory = ({ client, log, transport, ingestRoot, apiKey, environment, apiHeaders }) => ({
  name: 'document_ingest',
  title: 'Ingest a new document (text body or file upload)',
  description:
    'Create a new document in your Vectros tenant. Two modes:\n' +
    '  • Text mode: pass `text` (string body). Single-call. Use for crawled content, notes, generated text.\n' +
    '  • File mode: pass `filePath` (local path on the MCP server\'s host machine). STDIO-TRANSPORT ONLY — ' +
    'rejected on HTTP transport. MCP server reads the bytes, requests a presigned upload URL, and PUTs them. ' +
    'Returns when the upload is accepted (indexStatus: PENDING_INDEX); poll `document_get` until indexStatus ' +
    'is terminal: INDEXED, SKIPPED (no indexable text: `extraction.outcome` says why, e.g. NO_TEXT_AFTER_OCR ' +
    'when OCR finds none, NOT_EXTRACTED for audio, video or an archive), STORED (indexMode NONE) or FAILED. ' +
    'By default, scanned PDFs, scanned pages in a PDF, and JPEG, PNG or TIFF images are read with OCR at 0.5 credits per page, blank pages ' +
    'included; pages with their own text are not. With indexMode NONE, scans and images are read only when `ocr` is `on`, here or on the document\'s type. To avoid the charge, pass `storeText:false` or `ocr: "off"` when you create the document: the scan is then stored without being read. A re-upload keeps the choice made then. EXCEPTION — re-ingesting file mode against an externalId that already has a document ' +
    '(response `created:false`): the file body is replaced by ANY such re-ingest, whether or not `upsert` was ' +
    'set (`upsert` there only additionally applies `payload` and the file name as the title to the matched document). The document ' +
    'keeps serving the OLD file\'s bytes until the new one is adopted, and indexStatus already reads INDEXED ' +
    'left over from that old file, so polling it returns immediately without waiting for the new content. ' +
    'Read `fileItemId` with `document_get` before the call, then poll until it changes (adopted), then until ' +
    '`extraction` is present and `indexStatus` is terminal; FAILED ends the wait even without `extraction`, ' +
    'unless it was FAILED before the call. Allow more than 15 minutes; if `fileItemId` has not changed by ' +
    'then, `indexFailure.code` SUBSCRIPTION_LIMIT_EXCEEDED means the new file was refused. Request any ' +
    'download URL again after `fileItemId` changes: an earlier one can stop working before its ' +
    '`downloadExpires`.\n' +
    'Either `text` or `filePath` must be present; both is an error. ' +
    'Idempotent by `externalId` (re-ingest returns the existing document, not a duplicate — requires ' +
    'documents:r in addition to documents:c, since being handed the existing document is a read of it; in FILE MODE ' +
    'a re-ingest against an existing externalId needs documents:u). ' +
    'TEXT MODE: without `upsert`, the existing document\'s content is genuinely unchanged. FILE MODE: as noted ' +
    'above, a re-ingest against an existing externalId always replaces the file body regardless of `upsert` — ' +
    '`upsert` only decides whether `payload` and the title (the file name) are overwritten too. To UPDATE an ' +
    'existing document instead — re-index an edited body — pass `upsert:true` with the same `externalId` ' +
    '(and the same `schemaId`); this is the re-sync primitive for keeping a knowledge base current. Pass ' +
    '`schemaId` + `payload` for a typed, lookup-queryable document (records parity). ' +
    'An `externalId` with no `schemaId` is refused (400) unless you also pass `confirmUntyped:true` to confirm ' +
    'that an untyped document is intended. ' +
    'indexMode defaults to HYBRID for untyped documents (omit to inherit a bound schema\'s default). ' +
    'storeText is a FILE-MODE knob (default true): false discards the uploaded file\'s extracted text ' +
    'after indexing (search + file download keep working; text retrieval and document_ask do not). ' +
    'A later edit can drop the text from search if the file cannot be read again. ' +
    'Text-mode bodies are always retained, so storeText is not accepted with `text`.',
  inputSchema,
  // Creates by default, idempotent ONLY when the caller supplies `externalId` (optional,
  // per the doc comment above) — re-ingest then returns the existing document rather than
  // duplicating it. `externalId` is not required, so annotated for the less-safe default
  // (omit it, and every call creates a new document), same standard applied to
  // record_create/record_batch_write's identical optional-externalId shape. `upsert:true`
  // is a further, real, named capability of this tool that OVERWRITES an existing
  // document's content and re-indexes it — that path is destructive to the prior body, so
  // this is flagged destructive rather than claiming create-only safety a caller can
  // invoke past.
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  handler: async (args): Promise<ToolResult> => {
    const title = args.title as string;
    const text = args.text as string | undefined;
    const filePath = args.filePath as string | undefined;
    const schemaId = args.schemaId as string | undefined;
    const upsert = args.upsert as boolean | undefined;
    const confirmUntyped = args.confirmUntyped as boolean | undefined;
    // An untyped document defaults to HYBRID; when a schema is
    // bound, omit indexMode so the schema's declared default is inherited (the API
    // rejects a request with neither). An explicit value — including NONE — always wins.
    const indexMode =
      (args.indexMode as 'HYBRID' | 'SEMANTIC' | 'TEXT' | 'NONE' | undefined) ??
      (schemaId ? undefined : 'HYBRID');

    // Mode validation — exactly one of text/filePath.
    if (!text && !filePath) {
      return toolError(
        'document_ingest',
        new Error('Either `text` (inline body) or `filePath` (local file) is required.'),
      );
    }
    if (text && filePath) {
      return toolError(
        'document_ingest',
        new Error('`text` and `filePath` are mutually exclusive — pass exactly one.'),
      );
    }

    // Transport gate — HTTP transport rejects filePath.
    if (filePath && transport === 'http') {
      return toolError(
        'document_ingest',
        new Error(
          'filePath mode is not supported on HTTP transport. The remote MCP server cannot read your local filesystem. ' +
            'Use `text` mode (pass the content inline) or call the @vectros-ai/sdk uploadDocument method directly from your own code.',
        ),
      );
    }

    // storeText gate — the flag is a FILE-mode retention knob for the uploaded
    // file's EXTRACTED text. The inline-text path has no storeText field at all
    // (a text body is ALWAYS retained), so forwarding it there does nothing.
    // Rejecting a passed value on the text path makes the surface accurate instead
    // of accepting-and-silently-ignoring it — a caller who passes storeText:false
    // on a text doc expecting a discard the text contract can never honor would
    // otherwise be silently misled.
    if (text && args.storeText !== undefined) {
      return toolError(
        'document_ingest',
        new Error(
          '`storeText` is not supported with `text` — a text-ingested body is the document itself and is ' +
            'always retained; the text path has no storeText control. Omit it (text mode), or use `filePath` ' +
            'mode where storeText:false discards the uploaded file\'s extracted text after indexing.',
        ),
      );
    }

    if (text && args.ocr !== undefined) {
      return toolError(
        'document_ingest',
        new Error('`ocr` is not supported with `text`: only the pages of an uploaded file are read with OCR. Omit it, or use `filePath` mode.'),
      );
    }

    const common = {
      folderId: args.folderId as string | undefined,
      payload: args.payload as Record<string, unknown> | undefined,
      schemaId,
      externalId: args.externalId as string | undefined,
      userId: args.userId as string | undefined,
      // Absent and `[]` differ on both paths: absent stamps the credential's full identity, `[]` makes the
      // document private to the calling user. Never default or prune it.
      scopes: args.scopes as string[] | undefined,
    };

    // Writing to an existing document never changes its ownership: the API keeps the stored owner and scopes. So when the
    // call names an owner or scopes, content meant to be private could land in a document others can read. The stored
    // ownership is compared first, before any request that writes.
    const checksOwnership =
      common.externalId !== undefined && (common.scopes !== undefined || common.userId !== undefined);
    const refusal = async (stored: StoredOwnership, notSent: string): Promise<ToolResult | undefined> => {
      const reason = await ownershipRefusal(stored, common, async () =>
        (await resolveIdentity({ log, apiKey, environment, headers: apiHeaders?.() })).dataScope?.userId,
      );
      return reason === undefined
        ? undefined
        : toolError(
            'document_ingest',
            new Error(`${reason} The document's content and ownership were not changed, and ${notSent}.`),
          );
    };
    /** The error for an upsert that reached another document than the one compared, or undefined. */
    const otherDocument = (
      checkedId: string,
      answer: { id?: string; created?: boolean } | undefined,
      done: string,
    ): ToolResult | undefined =>
      answer?.created === false && answer.id !== checkedId
        ? toolError(
            'document_ingest',
            new Error(
              `This externalId moved to another document (${answer.id}) during the call, and that document's ownership ` +
                `was not compared. ${done} Check it with document_get before you try again.`,
            ),
          )
        : undefined;

    try {
      // ── Text mode ────────────────────────────────────────────────
      // A text-ingested body is the document itself and is always retained —
      // storeText is not part of the text contract (it is a file-upload knob),
      // so it is not forwarded here even if the caller supplied it.
      if (text) {
        const request = { confirmUntyped, body: { title, text, indexMode, ...common } };
        const compareFirst = checksOwnership && upsert === true;
        // Without `upsert` the API creates the document, or answers with the existing one and writes nothing.
        let result = await client.documents.ingestDocument({ ...request, upsert: compareFirst ? undefined : upsert }, createOptions(common.externalId));
        if (compareFirst && result?.created === false) {
          const refused = await refusal(result, 'the text was not applied');
          if (refused) return refused;
          const checkedId = result.id!;
          result = await client.documents.ingestDocument({ ...request, upsert });
          const other = otherDocument(checkedId, result, 'Your text was written to it.');
          if (other) return other;
        }
        log.debug(
          { tool: 'document_ingest', mode: 'text', id: result?.id, indexMode },
          'document_ingest text ok',
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
        };
      }

      // ── File mode (stdio transport) ──────────────────────────────
      // 3-step flow: uploadDocument → PUT bytes → return.
      // Caller can poll with document_get to confirm INDEXED.
      //
      // SECURITY: the path is model-supplied; jail it to the configured
      // ingest root (VECTROS_MCP_INGEST_ROOT, else the process cwd) and reject
      // traversal / absolute / symlink escapes BEFORE reading any bytes.
      // A blank setting counts as none.
      const root = [ingestRoot, process.env.VECTROS_MCP_INGEST_ROOT].find((r) => r !== undefined && r.trim() !== '');
      let safePath: string;
      try {
        safePath = await resolveJailedPath(filePath!, root);
      } catch (err) {
        return toolError('document_ingest', err instanceof Error ? err : new Error(String(err)));
      }

      let bytes: Buffer;
      try {
        bytes = await readFile(safePath);
      } catch (err) {
        // Friendlier error than the default fs.readFile message.
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(
          'document_ingest',
          new Error(`Cannot read filePath: ${msg}. Verify the path exists on the MCP server's host machine.`),
        );
      }

      if (isPemKeyFile(safePath, bytes) || isPemKeyFile(filePath!, bytes)) return toolError('document_ingest', deniedPath(filePath!));

      // The upload must declare the file's exact length, which is at least 1 byte, so an empty file cannot be uploaded.
      // Refused here, before any document is created.
      if (bytes.length === 0) {
        return toolError(
          'document_ingest',
          new Error('The file at filePath is empty (0 bytes). Only a file with content can be uploaded.'),
        );
      }

      const fileName = basename(safePath);
      const fileType = (args.fileType as string | undefined) ?? inferMimeType(safePath);

      // storeText forwards the caller's retention choice to the file path (default
      // true — retain the extracted text; false discards it once indexing completes).
      const storeTextFile = (args.storeText as boolean | undefined) ?? true;
      const request = {
        confirmUntyped,
        fileName,
        fileType,
        // The exact byte length: the upload is then bound (the URL is signed for this length and for the media type in the
        // response's requiredHeaders), so a wrong body is refused before anything is stored.
        size: bytes.length,
        indexMode,
        storeText: storeTextFile,
        // Absent means the type's choice or the API's default, so it is never filled in here.
        ocr: args.ocr as 'on' | 'off' | undefined,
        ...common,
      };
      // With `upsert` the API writes `payload` and the title while it answers this request, so when the ownership is to be
      // compared, the first request goes without it.
      let upload = await client.documents.uploadDocument({ ...request, upsert: checksOwnership ? undefined : upsert }, createOptions(common.externalId));
      if (checksOwnership && upload?.created === false && upload.id) {
        const checkedId = upload.id;
        let stored: StoredOwnership;
        try {
          stored = await client.documents.getDocument({ id: checkedId });
        } catch (err) {
          stored = err instanceof Error ? err : new Error(String(err));
        }
        const refused = await refusal(stored, 'the file was not uploaded');
        if (refused) return refused;
        if (upsert) {
          upload = await client.documents.uploadDocument({ ...request, upsert });
          const other = otherDocument(
            checkedId,
            upload,
            'The file was not uploaded, but the file name as title and any `payload` were written to it.',
          );
          if (other) return other;
        }
      }

      const uploadUrl = upload?.uploadUrl as string | undefined;
      const docId = upload?.id as string | undefined;
      if (!uploadUrl || !docId) {
        return toolError(
          'document_ingest',
          new Error(`Unexpected uploadDocument response: missing uploadUrl or id. Got: ${JSON.stringify(upload)}`),
        );
      }

      // PUT bytes to presigned URL. No Authorization header (the URL
      // carries its own signature via query params). Every header the upload
      // response requires is part of that signature, so it is sent too.
      const putRes = await fetch(uploadUrl, {
        method: 'PUT',
        headers: presignedPutHeaders(upload, fileType),
        body: bytes,
      });

      if (!putRes.ok) {
        const detail = await putRes.text().catch(() => '');
        return toolError(
          'document_ingest',
          new Error(
            `Presigned PUT failed (HTTP ${putRes.status}): ${detail || putRes.statusText}. ` +
              'The document record was created but the file upload did not complete; the document is in an incomplete state.',
          ),
        );
      }

      log.debug(
        { tool: 'document_ingest', mode: 'file', id: docId, fileName, fileType, bytes: bytes.length },
        'document_ingest file ok',
      );

      // Return the upload response — caller can poll document_get(id)
      // until indexStatus is terminal. We don't poll here; that's the agent's
      // job. The server stamped indexStatus before our PUT completed, so
      // override it with the post-upload processing state (the lifecycle
      // `status` passes through untouched — it's a separate axis).
      //
      // `created:false` means this upload REPLACED an existing file (upsert on an
      // existing externalId). indexStatus can already read INDEXED from the PREVIOUS
      // file on the very next document_get, which makes "poll until INDEXED" return
      // immediately while the new content is still being adopted — fileItemId changing
      // is the reliable adoption signal there instead.
      const uploadCreated = upload?.created as boolean | undefined;
      const note =
        uploadCreated === false
          ? 'Replacement uploaded: this re-ingest matched an existing externalId, which always replaces that document\'s ' +
            'file body (upsert or not — upsert only additionally applies payload and the file name as the title). The next ' +
            'document_get call may already show indexStatus: INDEXED — that is left over from the PREVIOUS file, ' +
            'not confirmation the new one is ready, and the document keeps serving the old file\'s bytes until ' +
            'adoption completes. ' +
            'Poll document_get(id) until fileItemId differs from its value before this call (adopted), ' +
            'then until extraction is present and indexStatus is INDEXED, SKIPPED or STORED, or until ' +
            'indexStatus is FAILED (unless it was FAILED before this call: then wait for extraction). ' +
            'Allow more than 15 minutes; if fileItemId has not changed by then, indexFailure.code ' +
            'SUBSCRIPTION_LIMIT_EXCEEDED means the new file was refused. Request any download URL again ' +
            'after fileItemId changes: an earlier one can stop working before its downloadExpires.' +
            (args.ocr !== undefined || args.storeText !== undefined
              ? ' `ocr` and `storeText` keep the values this document was created with: the ones you passed were not applied.'
              : '')
          : 'File uploaded; indexing is asynchronous. Poll document_get(id) until indexStatus is INDEXED, ' +
            'SKIPPED (no indexable text; see extraction.outcome), STORED or FAILED.';

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ...upload,
              indexStatus: 'PENDING_INDEX',
              _note: note,
            }),
          },
        ],
      };
    } catch (err) {
      log.warn({ tool: 'document_ingest', err: String(err) }, 'document_ingest failed');
      return toolError('document_ingest', err);
    }
  },
});

export default documentIngest;

/** An existing document's ownership as the API returned it, or the error from reading it. */
type StoredOwnership = { id?: string; scopes?: unknown; userId?: string } | Error | undefined;

/**
 * Why content must not go into an existing document, and what to do about it, or undefined when its ownership is the
 * one asked for.
 *
 * An empty `scopes` list alone does not mean "private": a document with no owner at all has one too, and so does another
 * user's private document. So for `scopes: []` the owner must be the expected user as well: `userId`, else the user the
 * credential acts as. When that can't be established, the content is refused.
 */
async function ownershipRefusal(
  stored: StoredOwnership,
  want: { scopes?: string[]; userId?: string },
  callerUserId: () => Promise<string | undefined>,
): Promise<string | undefined> {
  const existing = 'This externalId already has a document, and';
  if (stored instanceof Error) {
    return `${existing} its ownership could not be read to compare it (${stored.message}). The check needs documents:r.`;
  }
  if (!Array.isArray(stored?.scopes)) return `${existing} the API did not return its \`scopes\` to compare them.`;
  const differs = (what: string): string =>
    `${existing} ${what}. Use another \`externalId\`, or first change its ownership with document_update ` +
    `(documentId ${stored.id}, \`userId\` and \`scopes\` together).`;

  if (want.scopes !== undefined) {
    const wanted = new Set(want.scopes);
    const have = new Set(stored.scopes as string[]);
    if (wanted.size !== have.size || ![...wanted].every((v) => have.has(v))) {
      return differs(`its \`scopes\` are ${JSON.stringify([...have])}, not ${JSON.stringify([...wanted])}`);
    }
    if (wanted.size > 0 && want.userId === undefined) return undefined;
  }
  if (!stored.userId) return differs('it has no owning user');
  let owner = want.userId;
  if (owner === undefined) {
    try {
      owner = await callerUserId();
    } catch {
      // Left undefined: refused below, like a credential that acts as no user.
    }
    if (owner === undefined) {
      return `${existing} the user you act as could not be determined, to check that it is yours. Pass \`userId\`.`;
    }
  }
  return stored.userId === owner ? undefined : differs('it belongs to another user');
}

/**
 * The headers a presigned upload URL requires, as named by the upload response.
 *
 * Every upload sends `size`, so the URL is signed for an exact `Content-Type` and length, and the response's `requiredHeaders` map
 * carries every header the PUT must send, the `Content-Type` among them (the media type in its stored form, which can differ from the
 * `fileType` sent). The platform can also bake a conditional-write precondition (for example `If-None-Match: *`, which makes the
 * URL single-use) into the signature. A PUT that omits one of these, or changes its value, fails signature validation with a 403
 * before the bytes are accepted.
 *
 * The map is used when present; otherwise the single `requiredHeaderName`/`requiredHeaderValue` pair. Read from the response, never hard-coded, and checked at runtime.
 */
export function presignedUploadHeaders(response: unknown): Record<string, string> {
  if (typeof response !== 'object' || response === null) return {};
  const { requiredHeaders, requiredHeaderName, requiredHeaderValue } = response as {
    requiredHeaders?: unknown;
    requiredHeaderName?: unknown;
    requiredHeaderValue?: unknown;
  };
  if (typeof requiredHeaders === 'object' && requiredHeaders !== null && !Array.isArray(requiredHeaders)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(requiredHeaders as Record<string, unknown>)) {
      if (k !== '' && typeof v === 'string') out[k] = v;
    }
    if (Object.keys(out).length > 0) return out;
  }
  if (typeof requiredHeaderName !== 'string' || requiredHeaderName === '') return {};
  if (typeof requiredHeaderValue !== 'string') return {};
  return { [requiredHeaderName]: requiredHeaderValue };
}

/**
 * The PUT's headers: the required ones, and `Content-Type: fileType` only when they do not name a `Content-Type` themselves (in
 * any letter case: two spellings of one header would be sent as one combined value, which no signature matches).
 */
export function presignedPutHeaders(response: unknown, fileType: string): Record<string, string> {
  const required = presignedUploadHeaders(response);
  const namesContentType = Object.keys(required).some((k) => k.toLowerCase() === 'content-type');
  return namesContentType ? required : { 'Content-Type': fileType, ...required };
}
