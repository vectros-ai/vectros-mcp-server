# Changelog

All notable changes to `@vectros-ai/mcp-server` are documented here.
This project adheres to [Semantic Versioning](https://semver.org).

## 1.1.0 — 2026-12-30

### Added

- **Tool answers say when they may be incomplete.** When a person has more memberships than one request reads, the tools that
  list, look up, batch-read or search data, and `rag_ask`, pass on `incompleteResults` and `incompleteReasons` from the API.
  `list_schemas` and `vectros://schemas` then answer `{ data, incompleteResults, incompleteReasons }` instead of an array.
  The `record_batch_write` description names the new refusal `MEMBERSHIP_LIMIT_REACHED`.
- **`document_ingest` takes `ocr`** (`on` or `off`, for a file). **Pass `off` to avoid a new charge:** with API 1.1.0, scanned
  pages and images of a new indexed document are read by default, at 0.5 credits for each page read, unless the document type sets
  `ocr: off`. Needs a Vectros API that has OCR (1.1.0 or later).

### Changed

- **`list_schemas` and `vectros://schemas` return a short index of your types:** descriptions, field names, field types and
  lookup fields. Pass `recordType` to `list_schemas` for the full definition of one type.
  If you parse the answer: in the index, `fields` is an object of names and types, and `lookupFields` a list of names.
- **All tools and resources return JSON without indentation.** The content is otherwise the same, apart from the shorter index above.
  `hybrid_search` can return more results before it cuts its answer.
- The tool descriptions name `claude-sonnet-5-6`.
- The `agent_run` description says that `maxInferenceCents` is not accepted for an agent that runs on your own model provider, and that
  the provider bills the model calls of such a run.
- `hybrid_search` passes on the API's own `hasMore`, which says whether another page has results. It is also true
  when the tool shortened a large result (`truncated: true`) and the rest can be reached with `offset`.
- The descriptions of `hybrid_search` and `rag_ask` say that `requireComplete` refuses every answer that would carry
  `incompleteResults: true`.
- The description of `document_ingest` says when scans and images are read with OCR, and what that costs. The description of
  `document_get` names the outcome when OCR finds no text.
- The descriptions of `hybrid_search` and `rag_ask` say that a text bound works in keyword search only, and that of
  `record_batch_write` names the error `namespace_registration_unreadable`.
- **Hosted servers (`createRequestServer`, `handleHostedMcpRequest`): log lines carry no caller data.** Of a line's fields, the logger gets only
  the tool's name, the status code and the error's class.
- **Built on SDK 1.1.0.**
- **`record_query` and `document_query` refuse filters that a lookup would ignore.** With `field`, that is `userId` and `scope`, and
  in `document_query` also `folderId`. Before, they were dropped without notice.

### Documentation

- **How to sign in before `bootstrap`.** The README and the desktop extension name `vectros login`. The README no longer asks for
  a token from the developer portal.

## 1.0.1 — 2026-12-26

### Documentation

- **Quick start: install the CLI globally first.** The server reads your key through it every time it starts, so a one-off `npx` run
  isn't enough.
- **How to get a key to paste.** `bootstrap --no-merge` stores a key without showing it or changing a client's config;
  `keyring show --format raw` prints it.
- **`bootstrap` sets up Claude Desktop and Claude Code.** For any other client, add that client's snippet.

## 1.0.0 — 2026-12-24

### Breaking changes

- **The server is built on version 2 of the MCP SDK** (`@modelcontextprotocol/server` 2.5.0, in place of `@modelcontextprotocol/sdk`).
  To migrate, if you embed `VectrosMCPServer`: pass `connect()` a transport from `@modelcontextprotocol/server`; for stdio, `StdioServerTransport` from `@modelcontextprotocol/server/stdio`.
- **`--http` keeps no sessions.** It issues no `mcp-session-id`, and `GET` and `DELETE` on `/mcp` answer `405`. A client that
  sends each request as a `POST` needs no change.
- **Filters: the characters of a text range bound.** In `hybrid_search` and `rag_ask`, a text bound of `$gt`, `$gte`, `$lt` or `$lte` can
  only contain letters, digits and `_ . : + - / @ , # & % =`; any other is refused (`400`). Exact values are not affected.
- **`hybrid_search` and `rag_ask`: a filter on `context_id` or `tenant_id` is refused** (`400`). It used to be ignored. To migrate:
  leave it out; a search covers what your credential can read.
- **`document_ingest` compares ownership before it writes to an existing document.** When `externalId` already names a document and
  the call passes `scopes` or `userId`, a file upload or a text `upsert` that does not match the stored owner and scopes is refused,
  and nothing changes. The comparison needs `documents:r`; without it, such a call is refused. To migrate: use `document_update` to
  change the ownership. With a session token, pass `userId` when you re-upload your own private file.
- **`document_ingest` uploads local files from a home directory or a file system root only when you choose it.** This applies to you if
  your client starts the server in `/`, a drive root, your home directory or a folder above it, as Claude Desktop can: `filePath` is
  refused until you act. To migrate: set `VECTROS_MCP_INGEST_ROOT` to the folder your files are in, in the server's `env` block in
  `claude_desktop_config.json`, or choose the folder in the settings of the Claude Desktop extension. If you already set the variable,
  or your client starts the server in a project folder, you need no change.
- **`rag_ask` refuses unknown keys inside `search`.** The error names the key and the valid ones. They used to be dropped, so a misspelled
  filter searched without it. To migrate: correct or remove the key.
- **`record_query` refuses `order` without `field`.** It used to ignore it and list in the usual order. To migrate: leave `order` out of a
  list.

### Added

- **`record_batch_write` can report an item as `not_attempted`:** the request ran out of time before it started the item. Nothing was
  written for it; send it again.
- **Support for the 2026-07-28 MCP protocol revision.** Clients of that revision and 2025-era clients use the same URL and see the same
  tools.
- **`record_aggregate`**, a new tool, counts the records of a type on the server, with `sum`, `min`, `max`, `avg` and a count per value of
  a field. It counts only records your credential can read. The result is exact, or a stated lower bound with a `nextCursor` to continue
  from. A call with a blank `userId` or `scope` fails with the API's `400`, which names the argument: leave out one you have no value for.
  Each call is billed as one read for each started 1,000 records it examines or each started 1 MB of data it processes, whichever is
  larger, and at least one.
- **`hybrid_search` and `rag_ask` take `stemming`** (in `search` for `rag_ask`). `true` also matches other forms of a word (`dog` finds
  `dogs`); `false` matches words as written. Left out, it is on in `TEXT` and off in `HYBRID`. It has no effect in `SEMANTIC`.
- **`document_ingest` takes `scopes` with `filePath`**: the complete list, at most two. `[]` makes the document private to the calling
  user; left out, the document gets your credential's identity.
- **`current_identity` and the identity resource list the `mcp-connect` capability**, which a member needs to sign in through a hosted MCP
  connector.
- **For hosts that serve the tools themselves:** `createRequestServer` and `handleHostedMcpRequest` take `identity` (the connector and
  context names shown to clients) and `toolNameHeader` (an `X-` header that carries the tool's name on each API call).
  `toolAnnotations()` returns the annotations of each built-in tool, and `readOnlyToolNames()` the tools that never write.

### Changed

- **`hybrid_search` no longer leaves out a blank `typeName`.** It searched every type without saying so; the call now fails with the
  API's `400`, which names the argument. To migrate: leave out a `typeName` you have no value for.
- **The Claude Desktop extension has an optional setting for the folder the agent may upload local files from.**
- The `rag_ask` and `document_ask` descriptions cover the model `amazon-ergo-1`. The `document_ingest` description says how to tell when a
  replacement file is processed or refused.
- **`record_create`, `folder_create` and `document_ingest` send a create without a key only once.** A create without `externalId` (for a
  folder, `slug`) used to be sent again after a lost answer, a `408`, a `429` or a `5xx`, and could write a second item. Now the tool
  returns the error. Look for the item before you call again, or pass a key: with a key a repeat returns the first item.
- **Built on SDK 1.0.0.**
- **The setup commands name the tenant** (`vectros bootstrap --tenant live`), which CLI 1.0.0 requires.

### Security

- **`document_ingest` refuses more credential files** in `filePath` mode, in every folder: the Vectros CLI's own folder (`.vectros`),
  `.mcp.json`, `claude_desktop_config.json` and `.claude.json` with their backups, `.env.*` (also `.env.example`), `.envrc`, `*.pem`,
  `*.p12`, `*.pfx`, `*.ppk`, a `.key` file with a PEM key, `.git-credentials`, `.pypirc`, `_netrc`, `.credentials.json` and the
  credentials of the `gcloud` and `gh` commands. To store the text of such a file anyway, pass it as `text`.
- **The Claude Desktop extension (`.mcpb`) runs exactly the server version it was released with.** A new server version reaches you as a
  new extension release. To use this, install the new `.mcpb`. The Smithery configuration pins the same version. The server's own
  dependencies still resolve from npm when it first starts.

## 0.23.1 — 2026-12-11

### Security

- **`@modelcontextprotocol/sdk` 1.32.0 or later is required** (was `^1.10.2`). Earlier SDK releases carry six security advisories
  that 1.32.0 fixes (GHSA-rvq5-wwqv-78pq, GHSA-6prh-2h8m-c8cw, GHSA-6qxp-vccf-f47h, GHSA-46jr-4wx8-v453, GHSA-22jm-h49p-29qw,
  GHSA-f897-62hf-6gxq). A lockfile made before this release can also keep `cross-spawn` below 7.1.1 or `proxy-addr` below
  2.0.8, which `npm audit` reports; the server never loads either. `npm update` moves both.

### Changed

- **The server is built against SDK 0.53.0.**
- Tool descriptions state more of what the API refuses: on `hybrid_search` and `rag_ask`, a range filter's string bound that
  is blank, is the word `TO`, or holds `*`, a control character or whitespace other than a plain space (400); on
  `hybrid_search`, that each search is charged and is refused (402) at the account's monthly credit limit; on
  `record_batch_write`, the erasure error codes; on `version_history`, that a record whose type has audit history switched off
  is refused (409).
- **The GitHub release workflows pin the tools they run.** The MCP Registry publisher is fixed to one release and checked
  against its published SHA-256 before it runs; the `.mcpb` packer and every package it depends on are installed from a
  lockfile (`.github/mcpb-packer/package-lock.json`), with install scripts off, on Node 22; the checkout and Node setup actions
  are fixed to commits. The hand-build command in `mcpb/README.md` installs the packer from the same lockfile.

## 0.23.0 — 2026-12-06

### Added

- **`hybrid_search` describes `$near` by an address** (`{"address": "...", "radiusMeters": ...}`, with `typeName`), which the API
  accepts since 0.52.0, and the `resolvedNear` the result then carries.
  The address form needs the current version of the account's Geocoding waiver; until it is signed, such a search is refused `400`
  `GEOCODING_WAIVER_V2_REQUIRED`.
- **`rag_ask` takes `search.stopwords`** (`en`, the default, or `none`), for `TEXT` mode retrieval: `none` keeps common English words
  in the keyword query. Any other value is refused before the API is called.
- **`hybrid_search` takes `stopwords`**: `en` (the default) leaves common English words out of an `OR` or `AND` keyword query;
  `none` keeps every word. Any other value is refused before the API is called, with the same two values `POST /v1/search`
  accepts. `PHRASE` always keeps every word.
- **`hybrid_search` takes `sortBy` and `order`**, to order results by a field instead of relevance: a filterable,
  non-sensitive `number` or `date` field of `typeName`, or `distance` with a `$near` filter. `order` is `asc` (the
  default) or `desc`. With `sortBy`, `mode` defaults to `TEXT`, the only mode an ordered search with a query takes.
- **`query` is optional** when `filters` holds a narrowing filter or `sortBy` names a field: the matches then come in
  that field's order, nearest first, or a fixed order.
- `hybrid_search` refuses these arguments before calling the API, each of which the API would refuse: an `order`
  without a `sortBy`, a field `sortBy` without `typeName`, `distance` without a `$near` filter or with `order: desc`,
  and an ordered search with a query in `HYBRID` or `SEMANTIC` mode.
- **`createRequestServer` and `handleHostedMcpRequest`**, for a host that authenticates its own callers and serves the
  Vectros tools over HTTP. The host passes each request's Vectros credential, and a fresh server and stateless
  transport answer that request and are closed with it. Nothing is read from the process environment and nothing is
  kept between requests.
- Such a server is remote (`document_ingest` takes `text` and refuses `filePath`), makes no credential check on start,
  and accepts any credential the host supplies that an `Authorization` header can carry (printable ASCII). It calls
  only a Vectros API host over HTTPS (a loopback address only with `allowLoopbackBaseUrl`), whatever
  `VECTROS_ALLOW_INSECURE_BASE_URL` says. Only `POST` is served; any other method is answered `405`.
- **`document_get` describes `indexFailure` `SUBSCRIPTION_LIMIT_EXCEEDED`** (API 0.52.0 or later): a document whose latest uploaded
  file was refused because its upload price did not fit within the account's remaining credit limit carries it beside any
  `indexStatus`; its earlier content, if any, is unchanged.
- **`document_get` describes `extraction.outcome` `CUT_SHORT`** (API 0.52.0 or later): reading the file was stopped at its time or
  memory limit, and any text read before then is kept. Its `NOT_EXTRACTED` now also covers a file over 51,000,000 bytes.
- **`document_ingest` describes the 51,000,000-byte rule** (API 0.52.0 or later): a larger file is stored without being read, and
  one whose type is a document format or unrecognized is refused `400`, so set `fileType` for a media or archive file whose
  extension does not say what it is.

### Changed

- **`hybrid_search` and `rag_ask` take up to 50 `scopeFilters` entries, and one namespace may repeat**, meaning any of its values
  (API 0.52.0 or later): `["org:a", "org:b", "org:c"]` searches content in any of those orgs.
- **The server is built against SDK 0.52.0.**
- **`hybrid_search` and `rag_ask` describe `createdAfter` and `createdBefore` as the API now applies them**: by the item's creation
  time on every search leg, with 30 seconds either way allowed for clock skew.
- **`hybrid_search` in `OR` and `AND` mode no longer matches common English words.** The API now leaves stopwords such as
  "and", "the", "of" and "to" out of an `OR` or `AND` keyword query, so they neither widen an `OR` match nor have to be present
  in an `AND` match. To match one of these words, send `stopwords: "none"` or use `PHRASE`.
- **The README's run limits are the ones in force since API 0.52.0**: how many runs may be in progress at once depends on your
  plan, in each environment (live and test) and per user (`429` `CONCURRENT_RUN_CAP`), and the budget the runs in progress hold together is limited too
  (`429` `RUN_HOLD_CAP`).
- **`record_query` describes a composite lookup queried with fewer values than it declares as the API orders it**: grouped by
  the fields left out (records with no value first, then one group per value, compared as text), the lookup's `sortBy` inside the
  innermost group, and `order=desc` reversing the whole result, groups included.

## 0.21.0 — 2026-11-25

### Changed

- **The bundled `@vectros-ai/sdk` is 0.51.0.**
- **`document_get` with `includeDownloadUrl` on an image** (a public-media document) returns the link to the private
  copy of the processed image, and sets `downloadAvailable: false` instead of failing when the platform answers `409`
  `NO_DOWNLOAD_FOR_MEDIA` (a rejected, still-processing or taken-down image).
- **`document_ingest` refuses an empty file.** A `filePath` that names a 0-byte file is an error, and no document is created.
- The `document_ingest` `fileType` description says the upload is signed for the type as the server stores it.
- The `list_schemas` description explains `publicView`, including that `mode: record` makes every declared field public, image fields included.
- The identity resource and the `current_identity` description name `write-policy-declare` (API 0.51.0) among the capabilities a scope clause can carry that `current_identity` does not report.
- The `document_ask` and `rag_ask` descriptions and the README describe the BAA boundary without naming the cloud provider.
- The `document_update` and `folder_update` descriptions say that changing `userId` or `scopes` also needs the create permission (`documents:c`, `folders:c`) covering the new owner and scopes.

## 0.20.0 — 2026-11-14

### Changed

- **The bundled `@vectros-ai/sdk` is 0.50.0.**
- **`current_identity` (tool and resource) names `public-publish` and `script-egress-declare`** among the capabilities
  `/v1/ping` does not report.
- **`document_ingest` infers more media types from the `filePath` extension** (Office, OpenDocument, EPUB, e-mail, XML, YAML,
  TSV, and common image, audio, video and zip files), which were sent as `application/octet-stream`. Text is extracted only from
  document formats; other files are stored, with `extraction.outcome` `NOT_EXTRACTED`.
- **`document_ingest` file uploads send `size`,** so the upload is signed for that length and media type and a body that does not
  match is refused before anything is stored. The `PUT` sends every header in `requiredHeaders`. A file of a public-media type can
  be uploaded. An empty file is sent without `size`.
- **`agent_list` and `agent_run` describe per-agent grants (`runs:c:<agent>`).**
- **A tool error lists the other fields of the API's error body** besides `errorCode` and `requestId` (at most 10, each cut at
  500 characters).
- **`document_get` and `record_get` describe the `LOCATION_NOT_INDEXED` index failure:** a `geo` value that is not a valid point.

### Fixed

- **`document_get` with `includeText: true` returns a public-media document's metadata with `textAvailable: false`** instead of
  an error.

## 0.19.0 — 2026-11-07

### Added

- **Tools `agent_list`, `agent_run` and `run_get`** (23 to 26 tools, registered by default; `VECTROS_MCP_TOOLS` is an allow-list).
  - `agent_list` lists the agents you can run (`id`, `name`, `description`, `latestVersion`, `status`; 10 per page by default, at most 100;
    `includeRetired`) in your credential's app context. It never returns a system prompt or tools. Needs `runs:c` or `agents:r`.
  - `agent_run` runs a stored agent on an `input` (1 to 100,000 characters, at most 240,000 bytes JSON-encoded) and returns
    `{ runId, agentId, agentVersion, status, terminal, reason, errorCode, text, toolCalls, charged }`; `charged` is in milli-cents.
    Parameters: `maxInferenceCents` (only lowers the agent's budget; below the minimum is `BUDGET_TOO_LOW` and nothing starts),
    `readOnly` (refuse every tool call that changes data), `agentVersion`, and `idempotencyKey` (1 to 128 letters, digits, `.`, `_`,
    `:` or `-`; the same key again returns that run with `alreadyStarted: true` and no answer text). Needs `runs:c` and agent runs
    switched on for your tenant. **It spends money and may change data with your permissions,** so it is marked destructive.
  - `run_get` reads a run by id (status, whether it ended, why, tool calls, charge; never the answer text). Needs `runs:r`. A result with
    `terminal: false` means the stream ended early: read the run with `run_get`.
- **`document_query` takes `type` in list mode,** alongside `folderId`, `userId` and `scope`; the filter applies page by page, so a page
  can be short or empty while `nextCursor` is set. A lookup argument without `field` is refused.

### Changed

- **`rag_ask` and `document_ask` report a call's cost as `usage.inferenceBalanceCentsChargedMilli` (1 cent = 1000),** replacing
  `inferenceBalanceCentsCharged`; divide by 1000 for cents.
- **`version_history` entries made by an agent run carry `actingVia`** (`kind`, `actorId`, `runId`, `tool`) beside `changedBy`.
- **`document_ingest` and `document_get` handle a file with no extractable text:** polling waits for any terminal `indexStatus`
  (`INDEXED`, `SKIPPED`, `STORED` or `FAILED`); `extraction.outcome` says why a file ended `SKIPPED`.
- **The server runs on zod 4.** An integer argument beyond JavaScript's safe-integer range is refused, and the wording of argument
  errors changes (`Invalid input: expected string, received number`): match on the argument name, not the text.
- **Every array argument has a size limit:** `scopes` at most 2 (`document_ingest`, `document_update`, `folder_create`,
  `folder_update`, `record_create`, each `record_batch_write` item), `scopeFilters` 16 and `contentTypes` 2 (`hybrid_search` and the
  `search` object of `rag_ask`); a longer array is refused.

## 0.18.2 — 2026-10-25

### Changed

- **The `providerAlias` description of `rag_ask` and `document_ask` names the three waiver refusals.** When a call routed
  through your own provider is refused because the account's provider waiver is not in force, the `403` carries an
  `errorCode`: `WAIVER_NOT_SIGNED`, `WAIVER_TEXT_CHANGED` or `WAIVER_REVOKED`. The two descriptions and the README say what
  each means and that an account owner resolves each in the developer portal.
- **The `expectedVersion` descriptions of `record_update`, `document_update` and `folder_update` say what happens without it.**
  An update that meets another change to the same item at the same moment is refused as a conflict (`409`,
  `VERSION_CONFLICT`) whether or not `expectedVersion` is sent.
- **The README lists the refusals added in API 0.48.0 and what the tools return for them:** `429` `BALANCE_BUSY`, `503`
  `BALANCE_UNAVAILABLE`, and a `503` with no `errorCode` for a `providerAlias` whose stored provider key cannot be opened. It
  also describes the `409` of a concurrent update and the items of a deleted schema.
- **The `current_identity` tool and the `vectros://identity` resource list `trigger-control-plane-grant` among the capabilities
  that the credential description omits.**
- **The comments in the shipped code describe the code as it is today.** Behaviour is unchanged.

## 0.18.1 — 2026-10-12

### Changed

- **`folder_delete` tells the agent to keep a record it cannot re-file, and the `sk_*` startup warning points at
  things you can find.** The `folder_delete` description says not to delete a record just because this server cannot
  move it, and to tell the user to move it with the Vectros API or SDK instead. The warning logged for a wildcard `sk_*` key names the
  command that mints a scoped key (`npx -y @vectros-ai/cli bootstrap`) and the README's "Recommended credential"
  section.
- **`rag_ask` and `document_ask` name another reason a routed call (`providerAlias`) is refused with a `403`.**
  Besides an unknown or inactive alias and a risk waiver your account has not signed, an account that has accepted the
  Business Associate Agreement with Vectros in the developer portal also needs an account owner to attest each provider
  config in the portal (Model Providers). Until then the platform refuses the call with a `403` that says it needs a
  BAA-holder attestation. The `providerAlias` description and the README section on routing a call through your own
  provider say so; nothing in this server records the attestation.
- **`rag_ask` and `document_ask` describe the generation limits as the platform applies them.** The platform's default
  model is `claude-haiku-5-5`. It, `claude-sonnet-5`, `claude-sonnet-5-5` and `claude-opus-5-5` can reason before they
  answer, and when they do the reasoning counts against `maxTokens`, so a small `maxTokens` can return little or no
  text; the `maxTokens` description says so and suggests 1024 or more for a short answer. The same four models ignore a
  `temperature`, so the `rag_ask` `temperature` description says it applies only to models that accept one, such as
  `claude-haiku-4-5`. The `model` descriptions point to `defaultModel` in `GET /v1/models` instead of naming a default.
  Only the descriptions change; what the tools send is the same.
- **The server is built against SDK 0.47.0.** During a long streamed answer the platform now sends a `: keepalive`
  comment line about every 15 seconds; the server ignores it and the tools return the same answers.
- **Source comments state their rules themselves.** Comments that pointed at an internal design document
  now say what the rule is, so the source maps that ship with the package read on their own. No behavior changes.

## 0.18.0 — 2026-10-01

### Added

- **`document_ingest` takes an optional `confirmUntyped`.** The platform refuses a document create that supplies an
  `externalId` without a `schemaId` (`400`), because `externalId` is unique per schema. Pass `confirmUntyped: true`
  to say an untyped document is intended; it works in both text and file mode and is never set for you. An agent
  that calls `document_ingest` with an `externalId` and no `schemaId` gets that `400` unless it passes
  `confirmUntyped: true` or a `schemaId`.
- **`rag_ask` and `document_ask` take an optional `providerAlias`.** It routes that one call through the model
  provider your account has activated under that alias instead of platform-hosted Bedrock, and `model` then names a
  model on that provider's own id space. It works only after your account has configured the provider and signed the
  platform's risk-acceptance waiver; otherwise the platform refuses the call with a `403`, which the tool returns as
  written. The README section on routing a call through your own provider has the details.

### Changed

- **`rag_ask` and `document_ask` descriptions say where a call is served:** platform-hosted AWS Bedrock by default,
  your own model provider when `providerAlias` is set.
- **`document_ingest` in file mode reports how to confirm a replacement.** When the call replaces an existing
  document's file (`created: false`), the tool description and the response note say to watch the document's
  `fileItemId` for the new file instead of `indexStatus`, and `document_get`'s `includeDownloadUrl` description says a
  download URL can stop working before its stated `downloadExpires` once the file is replaced. The description also
  states that re-ingesting a file against an existing `externalId` needs `documents:u`.
- **`rag_ask`'s model example is `claude-opus-5-5`,** since `claude-opus-4-8` is retired.
- **The README states that tool output is untrusted, API-supplied content.** No tool sanitizes, escapes or
  pre-renders the text it returns; render it safely in your own client.

## 0.17.2 — 2026-09-22

### Changed

- **Repinned the bundled `@vectros-ai/sdk` to `0.45.0`.** No tool behavior changes: 0.45.0's one
  surface addition (trusted-issuer proof-of-control) is identity/access administration, which stays
  off this package's tool surface by the same standing exclusion documented for issuer update/suspend
  in earlier releases.

## 0.17.1 — 2026-09-17

### Security

- **README no longer instructs committing a live API key.** Both "Configure manually" examples
  (Claude Desktop and Claude Code) led with a JSON snippet embedding a real `ssk_live_...` value,
  and the Claude Code section explicitly said to commit the resulting `.mcp.json` "to share the
  server with the repo" — on the page that renders as this package's npm landing page. Both
  sections now lead with the keyring-based config (no `env` block, no secret in the file — the
  server resolves the key from the local `vectros` CLI keyring, same as before) and explicitly warn
  against committing a config that does carry a real key.

### Added

- **All 23 tools now declare MCP annotations** (`readOnlyHint`/`destructiveHint`/`idempotentHint`)
  in the actual `tools/list` response, not just their own source — a host previously had nothing
  to gate a confirmation prompt on, so every tool looked alike including the deletes and the
  batch-write. Annotated per tool against what its handler actually calls, not its name:
  - Reads with no real-money leg (`hybrid_search`, `record_get`/`_query`/`_batch_get`,
    `document_get`/`_query`, `folder_query`, `list_schemas`, `current_identity`,
    `lookup_principal`, `version_history`) are `readOnlyHint: true`.
  - `rag_ask` and `document_ask` are **not** read-only: both reserve an atomic hold against the
    caller's prepaid inference balance before generation and debit it on completion, which can
    trigger a configured auto-recharge against a payment method on file. Also not idempotent —
    every repeat charges again, and generation is non-deterministic.
  - `record_create`, `document_ingest`, and `record_batch_write` each dedupe by an OPTIONAL
    `externalId` — supplying it makes a retry converge, omitting it does not — so all three are
    annotated for that less-safe default (`idempotentHint: false`), not the safer opt-in;
    `document_ingest` and `record_batch_write` are additionally flagged destructive because their
    `upsert:true` paths overwrite existing content.
  - `folder_create` is idempotent **only when the caller supplies `slug` explicitly** — an omitted
    slug is derived through a collision-probing suffix loop that returns only a value already
    proved free, so a retry with no `slug` creates a new sibling folder rather than converging.
    Annotated `idempotentHint: false` for that default, the same standard as the optional-key
    create tools above.
  - The three `*_update` tools (JSON Merge Patch) and the three `*_delete` tools are all flagged
    destructive.

  Verified against the real, over-the-wire `tools/list` response from the compiled binary, not the
  source that builds it.

### Fixed

- **`document_ingest` in file mode now works against an API that makes presigned upload URLs
  single-use.** Such an API bakes a conditional-write header into the upload URL's signature and
  names it in the upload response (`requiredHeaderName` / `requiredHeaderValue`); the tool's PUT
  omitted it, so storage rejected the upload with a 403 and the tool reported the document as
  created but incomplete. The tool now sends whatever header the response names, and no extra
  header when the response names none, so it works against API versions on either side of the
  change.

- **A failed startup could abort the whole process with a native Windows crash instead of the
  server's own exit code.** Both entry points (`vectros-mcp-server`, `vectros-mcp-server-http`)
  end EVERY startup failure path — a missing/invalid credential, a bad `--` env config, a rejected
  `GET /v1/ping` check (enabled by default; `VECTROS_MCP_SKIP_PING_VALIDATION` to opt out) — with a
  raw `process.exit()`. On Windows, an async operation still settling (a `fetch` for the ping check;
  an `execFile` spawn out to the local CLI keyring helper for credential resolution) when
  `process.exit()` runs can race libuv and abort the process, printing an `Assertion failed` line
  and replacing the real exit code with `127` — the same class of defect fixed in `@vectros-ai/cli`
  around the same time. Every startup-failure exit in both files now sets `process.exitCode` and
  lets the event loop drain naturally, instead of hard-exiting.

  This needed one adjustment `@vectros-ai/cli`'s equivalent fix didn't: both entry points register
  `SIGINT`/`SIGTERM` handlers for graceful shutdown, and Node keeps a process alive for as long as
  either signal has a registered listener. Registering them before the connect attempt would mean a
  failed connect never actually exits under the new idiom — it hangs forever instead, waiting for a
  signal that will never come. Both files register those handlers only after a successful connect,
  so a failed startup still exits promptly; the alternative (register early, make the shutdown
  handler itself exit-code-safe too) doesn't work here, because the ping check's underlying fetch
  has no timeout and no cancellation — that path trades the crash for a possible silent hang on a
  stuck connection instead of fixing it.

- **Two integration tests carried an internal issue number and internal review-process wording**
  (a bare tracker reference in two test names/comments describing the exit-code fix above, and one
  comment describing a defect an earlier internal review pass had caught). This package's GitHub
  source mirror ships `tests/` verbatim, so both leaked into the public repo. Reworded to
  self-contained descriptive text; no behavioral change.

- **Four more source comments carried an internal workstream/finding code**, on the base-URL
  SSRF/credential-exfil guard in `cli.ts`, `cli-http.ts`, `server.ts`, and its test — found on a
  later sweep with a wider scan pattern. The substantive rationale was already self-contained in
  each comment; only the bare internal code was dropped. No behavioral change.

- **One more source comment on that same base-URL guard named a sibling package's file by
  monorepo-relative path** (`base-url.ts`'s own doc comment, describing that the same guard is
  ported into another package's CLI) — found by a post-merge audit. Reworded to describe the
  sibling generically. No behavioral change.

- **One source comment named an internal backend class by name** (`record_query.ts`, describing
  how a composite field's identity is joined on the backend). Reworded to describe the mechanism
  without the class name. No behavioral change.

### Docs

- **`current_identity`'s capability-gap list now includes `trigger-control-plane-grant`**, the
  sixth named `granted_capabilities` value, alongside the five it already tracked. **`document_get`'s
  `downloadUrl` description now notes the platform always forces `attachment` disposition** on
  download, so a caller expecting inline rendering of a safe type knows to expect a save prompt
  instead. No behavior changed — both were description-only gaps.

### Changed

- **Dependency maintenance** — repinned the bundled `@vectros-ai/sdk` to `0.44.0`.

## 0.17.0 — 2026-09-07

### Added

- **`record_batch_write`** — create or upsert up to 50 structured records in one call,
  wrapping `POST /v1/records/batch` (API 0.43.0: previously a `501` stub, now live).
  Use it instead of N `record_create` round-trips when you hold several records.
  Items may mix types, and each one goes through the same schema validation,
  `externalId` idempotency, unique-field enforcement and `records:c:<type>` scope
  check as a single create, applied per item against that item's own type — a batch
  is not a way to write a type your credential could not write one at a time.
  `atomicity: "all_or_nothing"` commits every item in one transaction and writes
  nothing at all if any item fails, which is a better failure shape for an agent than
  a loop of creates that half-succeeds; the default `best_effort` writes each item
  independently. The item vocabulary deliberately mirrors `record_create` (`type` +
  `fields`), so nothing new has to be learned to use it.

  **The call reports success whenever the batch was *processed* — including when
  every item failed.** That is the endpoint's own contract, so the tool does not
  fake an error result; read the per-item `results` (matched to what you sent by
  `index`) and the `succeeded`/`failed` counts. Per-item `status` carries two values
  beyond the ordinary outcomes, and they call for different remedies:
  `forbidden` (your credential lacked the scope or ownership that item needed — fix
  the credential, not the item) and `not_committed` (this item was fine, but an
  `all_or_nothing` batch was aborted by a different one).

- **`record_query` can list by `folderId`, and serve the account-wide `recent` feed.**
  Two list-mode selectors the API has carried on `GET /v1/records` for many releases
  but this tool never exposed: `folderId` lists every record filed in a folder
  regardless of type (combine with `type` for one type within one folder), and
  `recent: true` returns the recently-updated feed across all types — the only way to
  read records without naming a type. `record_create` has always accepted `folderId`,
  so until now a record could be filed into a folder and never listed back out of it.

  This matters more from 0.43.0 on, because `folder_delete` now refuses a folder that
  still holds records and the supported way to find them is exactly this call.
  `type` is consequently optional now: a lookup (`field`) still requires it, a list
  with no selector at all is refused, and `recent` is refused alongside
  `type`/`folderId`/`userId`/`scope` rather than silently ignoring them the way the
  API does.

- **`scopeFilters` on `hybrid_search` and `rag_ask`** — narrow a search or a RAG
  retrieval by more than one ownership dimension at once, e.g.
  `["org:<id>", "client:<id>"]` for one specific client within one specific org.
  Something `scope` alone could not express, for a credential whose access spans
  several dimensions. Mutually exclusive with `scope`; passing both is refused
  locally with a message naming both fields, rather than spending a round trip on
  the API's own rejection.

### Changed

- **`folder_delete` now states its emptiness precondition** — the folder must contain
  no documents, **no records**, and no sub-folders, and the description says how to clear
  each: a document can be moved out or deleted, a record can only be deleted (nothing on
  this surface moves one), and a sub-folder cannot be re-parented, so nesting must be
  cleared innermost-first. The description previously named only protected folders, so
  the most common way this call fails read as impossible.

  **API 0.43.0 widened the refusal, and it lands harder on this server than on most
  callers.** The old guard saw sub-folders and *file-backed* documents only — it was blind
  to *text-ingested* documents and to records, and a delete that hit one of those returned
  success while orphaning the contents behind a folder id that no longer resolved.
  Text-inline ingest is `document_ingest`'s default path, so folders this server filled are
  precisely the ones whose deletes used to succeed and now do not.

  One consequence worth planning for: the emptiness check counts **everything** in the
  folder, including items the calling credential cannot read. A scoped credential can be
  refused by content it has no way to enumerate, so a refusal that contradicts your own
  listing is expected rather than a bug.
- **`rag_ask`'s `truncationWarning` now carries `truncatedCount` and `noContentCount`**,
  and its `reason` can be `no_groundable_content` or `context_window_budget_and_no_content`
  as well as `context_window_budget`. Results can be dropped before the prompt is built
  for two independent reasons — not fitting the context window, or having no groundable
  text at all — and these separate them. Inherited from the API with no code change here;
  noted because it is new data an agent sees.
- **`hybrid_search`'s ARCHIVED note now covers records, and stops claiming an absolute.**
  It said ARCHIVED *documents* never appear in results, which read as an asymmetry implying
  archived records still match — they do not, and have refused to index since API 0.35.
  API 0.43.0 additionally fixed two document write paths that could silently re-index an
  already-archived document. But it deliberately does **not** sweep items already stranded
  in that state: they stay searchable until written to again. So "never appear" was a false
  absolute, and the description now names the repair — re-send `status: "ARCHIVED"` on the
  item — instead of implying the case cannot arise.
- **A search hit's returned `createdAt` is documented as the INDEX timestamp.** It is the moment
  the item entered the search index — the same moment it was created in the common case, but later
  for anything re-indexed since — so it should not be reported to a user as the creation time; fetch
  the item with `document_get`/`record_get` for that. The `createdAfter`/`createdBefore` FILTERS are a
  separate thing and are unchanged: they filter on the item's true creation time, which does not move
  when it is re-indexed, with a bounded allowance that lets an item matched on its FIRST index be
  checked against its index time instead (clock skew between creating and indexing).
- **`folder_delete` no longer implies a record cannot be moved.** It said a record must be deleted
  because it cannot be re-filed. The API supports re-filing one (`folderId` is patchable); it is
  *this server* that does not expose it — `record_update` has no `folderId` argument. As written, an
  agent clearing a folder could have deleted a record where a move was available, then reported
  that a move was impossible. It now names the gap as this server's and says to move the record
  through the API/SDK rather than deleting it here.
- **`record_batch_write` no longer claims duplicate `externalId`s within one batch are refused.**
  That holds under `atomicity: "all_or_nothing"` only. Under the default `best_effort` each item is
  written independently, so a second item carrying the same `externalId` matches what the first just
  wrote and reports `updated` — a duplicated key silently collapses two rows into one, counted as a
  success. Both modes are now described.
- **`record_create` / `record_batch_write`: `scopes` is bounded by `data_scope`, not by identity.**
  Both said the values "must come from the credential's own identity". The platform states the
  opposite: identity supplies the DEFAULT when you state none and does not limit which value you may
  state; each entry must fall inside the `data_scope` of a granting clause. The old wording would
  stop an agent setting a scope it was entitled to set.
- **`record_query` rejects `folderId`/`recent` on a lookup** instead of ignoring them, matching the
  existing guard for lookup arguments passed without `field`.
- **Bundled `@vectros-ai/sdk` repinned to the 0.43.0 line.**

### Notes

- **A root `sk_*` key can no longer file into a non-`default` app context.** As of API
  0.43.0, a `folderId` / `parentFolderId` — or a document's `schemaId` — belonging to
  another context is refused with a uniform `400`, on `document_ingest`,
  `document_update`, `record_create`, `record_update` and `folder_create`. Those calls
  previously succeeded, but never coherently: a root key's writes are stamped
  `default`, so the row landed in `default` while its folder or schema lived elsewhere.
  Existing rows are unaffected. Use a scoped key bound to the target context — the
  credential this server recommends anyway. See README § Recommended credential.
- **A `filters` clause on `status` means something different for records now.** Records
  no longer publish their lifecycle `status` into the search index (API 0.43.0), so on
  `hybrid_search` / `rag_ask` a `status` filter matches a schema's own `status` field
  where one is declared, and nothing where none is — it no longer collides with the
  platform's lifecycle value. Record schemas can now use `status` as a filterable field
  of their own.
- **0.43.0 capabilities this server deliberately does not expose:** stored scripts and
  synchronous script execution, trigger rules, trigger-failure history, and usage
  reporting. The reasoning is in README § What this server deliberately doesn't expose
  — briefly: authoring stored code is a design-time act rather than a data-plane one;
  declaring a trigger rule grants live authority; trigger-failure and usage reporting
  are operational questions for a person, not mid-task tool calls; and synchronous
  script execution has a failure surface (an undetermined-outcome run, and an
  idempotency key a tool call has no natural identity for) that needs a deliberate
  design rather than a thin wrapper.

## 0.16.1 — 2026-08-27

### Fixed

- **Claude Code setup docs: restart-to-load + Windows npx-resolution caveats.**
  The "Configure manually (Claude Code)" section now covers three real
  friction points found in dogfooding: a session already open when the
  server is added needs a full quit + reopen (not just re-selecting the
  tab); the `/mcp` panel shows the connector marketplace, not local stdio
  servers, so it can't confirm the server loaded; and config resolves off
  the git common root, so a linked worktree needs adding/opening from the
  same project as its main repo. Also documents a Windows-specific trap: a
  scoped-registry override for `@vectros-ai` in `.npmrc` can silently
  resolve `npx -y @vectros-ai/mcp-server` to an unexpected internal build
  that isn't guaranteed to run there — pin an explicit version if the
  plain command fails to start.
- **`current_identity`'s `granted_capabilities` note now lists all five named capabilities.**
  The tool description and the `identity` resource both listed only four
  (`member-lifecycle` / `forensic-read` / `context-directory-read` / `delegate-mint`); the
  platform's fifth, `delegate-principal-stamp`, is now named alongside them.

### Changed

- Bundled `@vectros-ai/sdk` refreshed to the current release's staging build.

## 0.16.0 — 2026-08-27

### Added

- **`record_batch_get`** — fetch several structured records by id (1-100) in one call, each with its
  full payload, wrapping `POST /v1/records/batch-get` (0.41.0: previously a `501` stub, now live).
  Complements `record_get`: use this instead of N single-id calls when you already hold several ids
  (e.g. hydrating a page of `record_query`/`hybrid_search` results). The API silently omits any id you
  can't access with no per-id existence signal; the response also carries `missingIds` — every
  requested id not present in `data` — so a caller can tell a partial result from a complete one
  without diffing it by hand. Same per-record payload-truncation guard as `record_get`.
- **Repinned to `@vectros-ai/sdk` 0.41.0** for the above. No other 0.41.0 surface change is consumed:
  the issuer-update endpoint and the `roleIds` access-profile field are identity/access administration
  this server's tools deliberately don't touch (`lookup_principal`'s own docstring: "identity CRUD
  stays off the agent tool surface by design"); entity responses' new `contextId` field already flows
  through `lookup_principal`'s pass-through JSON with no code change.

## 0.15.0

### Added

- **`lookup_principal` accepts an optional `contextId`** for entity kinds (`org`/`client`/any
  namespace you registered — not `user`, which is always tenant-wide). A namespace registration
  can now be tenant-wide or owned by one app context (API 0.40.0). A context-confined credential's
  own context resolves automatically without this; an unconfined (root-key) credential needs
  `contextId` to reach a context-owned namespace's entities — omitting it previously read back an
  empty result with no indication why. Two rejections come with it: supplying `contextId` with
  `kind: "user"` now returns `isError: true` immediately (the user surface is always tenant-wide);
  supplying it against a namespace that turns out to be tenant-wide is rejected by the API with a
  `400`.

### Changed

- **Repinned to `@vectros-ai/sdk` 0.40.0.**
- **`current_identity` (and the `identity` resource) now note that `granted_capabilities` — a scope
  clause's API-0.40.0 reach dimension (`member-lifecycle` / `forensic-read` / `context-directory-read`
  / `delegate-mint`) — isn't reported by `/v1/ping` yet**, so `allowedActions` + `dataScope` may
  understate a credential's true reach. This is a description-accuracy fix (the tool no longer implies
  it shows the complete picture); no new field ships, since the backend doesn't emit one yet.

## 0.14.0

### Changed

- **Repinned to `@vectros-ai/sdk` 0.39.0.**
- **The `st_*` short-lived-token warning now states a 1-hour maximum, matching the
  platform's narrowed cap** — it previously read "(1h default, 24h max)"; the 24h
  ceiling no longer exists, so it now reads "(1h max)".

## 0.13.0

### Added

- **`record_query` can now look up a record by several fields at once — for a
  type whose schema declares a lookup over those fields together** (not any
  two fields you pick; see the type's schema, e.g. via `list_schemas`). Pass
  the comma-joined field names (e.g. `"status,area"`) with one value per field
  in the new `values` array — or a single `value`, which is exactly a
  one-element `values` (matches the first named field, grouping by the rest).
  Supplying fewer values than the lookup declares — as long as they're a
  leading run of its fields — returns records grouped by the fields left
  unspecified; `from`/`to`/`prefix` are not valid on a composite field
  (exact-match only). Also new: `sortFrom`/`sortTo` narrow an exact-match
  (`value` or a full `values`) lookup to a window of the field's sort key
  instead of paging the whole match. Record lookups only; document lookups
  are unchanged.
- **`current_identity` (and the `identity` resource) now report `mcpServerVersion` and
  `sdkVersion`**, so you can tell exactly which server build and bundled SDK version a
  running instance is talking with.

### Fixed

- **`list_schemas` (and the `schemas` resource) no longer risk hanging on an unusual
  empty-page response.** Draining the schema catalog now stops with a clear error
  instead of paging forever if the backend ever returns an empty page alongside a
  cursor that keeps claiming more remain.

### Changed

- **Dependency maintenance** — repinned the bundled `@vectros-ai/sdk` to `0.38.0`.
  This pulls in a **Vectros API-side** pagination fix (distinct from the client-side
  guard above): a listing or lookup could previously report itself complete while
  results remained on a large page read; the API itself now always pages correctly,
  and every tool here that pages already trusted the cursor rather than the page
  size, so this is inherited automatically.

## 0.12.0

### Fixed

- **`document_get`/`document_update` selector errors now name the right parameter.**
  Calling either tool with a bad or missing selector previously told you to
  "provide `id`" — but their actual parameter is `documentId`; `id` isn't
  recognized at all. A caller reasonably assuming symmetry with `record_get`
  (which genuinely does use `id`) got an error message that appeared to confirm
  the wrong fix. Both selector-validation messages now say `documentId`;
  `record_get`/`record_update` are unchanged (their parameter really is `id`).

### Changed

- **`hybrid_search` results now carry `externalId` per hit, and the response
  includes `hasMore`.** `externalId` lets you correlate a hit back to your own
  record/document identity without a follow-up lookup (null if the item was
  ingested without one, or indexed before this field existed). `hasMore` tells
  you explicitly whether more results are available past the current page.
- **The `textLegEmpty` diagnostic no longer fires on every non-empty TEXT-mode
  search.** It's based on each hit's keyword-relevance score, which the API
  previously reported as `0` for every TEXT-mode result regardless of actual
  relevance; TEXT-mode now returns a real, meaningful score, so the diagnostic
  only fires when the keyword leg genuinely contributed nothing.
- **Dependency maintenance** — repinned the bundled `@vectros-ai/sdk` to `0.37.0`
  (additive `basedOn` schema customization, `specificityRank` on namespaces, and
  the search/RAG response fields above). The server bundles the SDK into its
  published output, so this is a rebuild against the current SDK.

## 0.11.0

Refreshed to the 0.36.0 Vectros API, with clearer, more actionable errors and a
few tool-surface corrections.

### Changed

- **Tool errors now carry the server's real reason, a typed code, and a request
  id.** When a tool call fails, the result surfaces the API's own message, the
  machine-readable `errorCode` (so an agent can branch on the cause — e.g.
  `INSUFFICIENT_BALANCE` "top up your balance" versus `SUBSCRIPTION_LIMIT_EXCEEDED`
  "upgrade your plan" on a payment-required failure, or a placement/authorization
  denial), and the `requestId` to quote to support — instead of a bare HTTP status
  and a generic class name.
- **`document_ingest` rejects `storeText` in text mode instead of ignoring it.**
  `storeText` only applies to file uploads (it controls whether a file's extracted
  text is retained). A text-ingested body is the document itself and is always
  retained, so passing `storeText` alongside `text` is now refused with a clear
  message rather than silently having no effect.

### Added

- **Errors surface the 0.36.0 typed error codes.** Payment-required failures on
  `rag_ask` / `document_ask` now distinguish an exhausted pre-paid balance from a
  reached plan limit; a number outside the signed 64-bit range is reported as a
  `400` naming the field.
- **Guidance for search-indexing failures.** `document_get` and `record_get`
  descriptions explain the `indexFailure.code` that accompanies a `FAILED`
  `indexStatus`, so an agent can tell content that is still partly findable
  (e.g. `VECTOR_LIMIT_EXCEEDED`, keyword search still serves it) from content that
  is not findable at all (`INDEXING_FAILED`).
- **Large-number guidance.** `record_create` and `document_ingest` note that every
  number must fall within the signed 64-bit range and that larger whole numbers
  (e.g. big external ids) should be sent as strings, which store exactly and support
  exact-match lookup.

### Fixed

- **`current_identity` / the `identity` resource describe the identity shape they
  actually return.** The obsolete "the backend is still rolling this out" caveat is
  gone; the extended shape (`principalType`, `principalKeyId`, `allowedActions`, and
  a `dataScope` of `{ userId, scopes[] }`) is returned today.
- **`hybrid_search` gives accurate keyword-leg guidance.** When the keyword leg
  matches nothing (`textLegEmpty`), the description now explains that the default
  phrase match found no contiguous hit for a long query and points to shortening the
  query or setting `textMode` to `AND` (precision) or `OR` (recall), rather than
  prescribing a single fix.
- **`record_create` and `folder_create` describe the scope needed to receive an
  existing item on a collision, not just to create one.** Both tools are
  idempotent by key (`externalId` for records, `slug` for folders); the
  description previously said only `records:c`/`folders:c` was required, but
  being handed back the existing item on a collision is a read of that item
  and separately requires `records:r`/`folders:r`. A key holding only the
  create scope now gets an accurate description of the "already exists"
  error it will see instead of the record.

## 0.10.0

### Changed (breaking)

- **Organization and client identities are now namespaces.** The tools that took
  `orgId` / `clientId` now use namespaced scopes:
  - `lookup_principal`: `kind` is `"user"` or a namespace (`org`, `client`, or
    one you define).
  - Write tools (`record_create`, `folder_create`, `folder_update`,
    `document_ingest`, `document_update`): the `orgId` / `clientId` inputs are
    replaced by `scopes` — an array of `namespace:value` entries, e.g.
    `["org:<id>"]`.
  - Read and query tools (`record_query`, `document_query`, `folder_query`,
    `hybrid_search`, `rag_ask`, `list_schemas`): the `orgId` / `clientId` filters
    are replaced by a single `scope` filter (`namespace:value`). `list_schemas`'s
    `surface` now accepts `record`, `document`, `user`, `entity`.

### Added

- **Automatic API-key resolution from the Vectros CLI keyring.** When
  `VECTROS_API_KEY` is not set, the server now resolves its key by invoking the
  `vectros` CLI credential helper (`vectros keyring show --format raw`) as a
  subprocess — so a key stored once in the CLI keyring is shared by the server, agent
  hooks, and scripts, instead of a plaintext copy pasted into the server's config
  that silently drifts. `VECTROS_API_KEY` still takes precedence when set (behavior
  unchanged), and an unset key now falls back to the keyring rather than failing
  immediately. Set `VECTROS_KEYRING_ALIAS` to resolve a specific keyring entry
  instead of the active one. Requires **`@vectros-ai/cli` 0.9.0+** on `PATH` (the
  version the keyring itself shipped in — the helper deliberately calls no command
  newer than that, so it works with an existing install); if neither an env key nor
  the CLI is available, startup fails with actionable guidance naming both options.
  The resolved key is held in memory only and never logged.
- **Startup says which identity it resolved, and warns when you didn't name one.**
  The startup log names the keyring entry the key came from (never the key itself).
  When `VECTROS_API_KEY` is unset and no `VECTROS_KEYRING_ALIAS` is given, the key
  comes from whichever entry was last made active — and that log is a **warning**,
  whatever key turns up: silently getting a live key (acting on real data) and
  silently getting a test key (not acting on it, when you believed you were) are both
  unwelcome. It is easy to reach by accident, because a blank placeholder
  (`"VECTROS_API_KEY": ""` in a client config, or a Docker `-e` pass-through of an
  unset var) reads as "not configured yet" but resolves like an unset key. Nothing is
  blocked, and naming an entry never warns.

## 0.9.0

### Added

- **Ownership scopes on writes.** `record_create`, `document_ingest`, and `folder_create`
  accept a `scopes` array of `namespace:value` entries (at most 2 — e.g.
  `["org:<uuid>", "group:eng-team"]`), declaring the item's complete scope ownership
  from the credential's own identity. An empty array (`[]`) creates a **private**,
  user-owned item — the building block for per-user agent memory alongside shared
  team content. Omit the field to keep today's behavior (the credential's full
  identity is stamped).
- **`scope` filter on reads and retrieval.** `record_query` and `document_query`
  (list mode), `hybrid_search`, and `rag_ask` retrieval accept a `scope` filter in the
  same `namespace:value` form, confining results — or a grounded answer's corpus — to
  one scope. `scope=org:<id>` / `scope=client:<id>` are equivalent to the existing
  `orgId`/`clientId` filters.

## 0.8.1 — 2026-07-10

### Changed

- **Dependency maintenance** — repinned the bundled `@vectros-ai/sdk` to `0.34.0`
  (additive `scopes` read-back on record/document/folder responses, plus webhooks).
  The server bundles the SDK into its published output, so this is a rebuild against
  the current SDK; no tool behavior changes.

## 0.8.0 — 2026-07-10

Larger result limits and real pagination across every enumeration tool — no tool
forces you to accept a hard ceiling you can't get past.

### Changed

- **Higher `limit` ceilings, up to each API's max.** Every enumeration tool keeps a low
  default (context protection) but now lets you raise `limit` in a single call when you
  can accept the larger payload: `record_query` and `document_query` max **10 → 100**;
  `hybrid_search` max **10 → 50**; `rag_ask`'s grounding-corpus limit max **10 → 50**;
  `lookup_principal` max **50 → 100**; `folder_query` max **50 → 100**. Heavy
  passages/payloads already auto-truncate, so a high limit is safe.
- **Pagination on every enumeration tool, with an explicit "more remains" signal.**
  - `record_query`, `document_query`, and `lookup_principal` now return a
    `{ data, nextCursor }` page and accept a `startFrom` cursor. **This is a shape change**
    — these tools previously returned a bare array. A non-null `nextCursor` means more
    results remain; pass it back as `startFrom` to page. (This matches `folder_query` and
    `version_history`, which already worked this way.)
  - `hybrid_search` keeps `offset` pagination and now adds an explicit `hasMore` flag
    (derived from `totalResults`) so you know when results remain past the current page.
- **Tool descriptions refreshed** to state the real max, that raising it is the agent's
  context-cost call, and how to page.

## 0.7.1 — 2026-07-09

### Changed

- **`rag_ask` model examples updated.** The `model` parameter description now lists
  `claude-sonnet-5`; the earlier `claude-sonnet-4-6` alias has been retired. Call
  `GET /v1/models` for the current inference catalog your key can reach.

## 0.7.0 — 2026-07-05

Text-retention control that works, and tool descriptions that tell the truth
about it.

### Added

- **`storeText` works in file mode on `document_ingest`.** The flag was advertised but silently
  dropped on file uploads; it now forwards your retention choice. Default `true` keeps the
  extracted text available to `document_get(includeText: true)` and `document_ask`; `false`
  discards it once indexing completes (search and the original-file download keep working).
  Fixed at ingest — a re-ingest of the same document keeps the original choice.

### Changed

- **`document_update` no longer accepts `storeText`** — retention is immutable after ingest, so
  the input was misleading (the server now rejects such updates).
- `document_ingest`, `document_get`, and `document_update` descriptions rewritten to the real
  retention semantics: text-mode bodies are always retained; text availability on
  `document_get` reflects whether the text actually exists.

## 0.6.0 — 2026-07-03

Curation-focused tool improvements: look records and documents up by your own
identifier, re-sync a changed body, archive and restore documents without delete
authority, and get a clear error when an argument is wrong.

### Added

- **`externalId` selector on `record_get`, `record_update`, `document_get`, and
  `document_update`.** Pass `externalId` together with `type` as an alternative to the
  Vectros `id` — the tool resolves it for you, so an agent that only knows its own
  identifier no longer has to make a separate lookup call first. `id` still works and
  takes precedence when both are supplied.
- **`upsert` on `document_ingest`.** With `upsert: true`, ingesting a document whose
  `externalId` already exists overwrites its stored content and re-indexes it, instead
  of returning the existing document unchanged. Re-supply the same `schemaId` so the
  `externalId` resolves within the same type.
- **`text` on `document_update`.** Replace a text document's body in place; the document
  is re-queued for indexing so search reflects the new content.
- **`status` on `document_update` — archive and restore a document.** Set
  `status: "ARCHIVED"` to soft-retract a document: it is pulled from search and recall
  but kept and recoverable. Set `status: "ACTIVE"` to re-index and restore it. This is
  the way to retire superseded content with a credential that has no delete authority.
  Document reads (`document_get`, `document_query`) surface the caller-controlled
  lifecycle `status` alongside the read-only processing `indexStatus`.
- **`hybrid_search` results are now sized for an agent's context window.** Each hit returns
  its matched `chunkText` plus a short `snippet` by default; the broader surrounding passage
  (`contextText`) is opt-in via **`includeContext: true`** (and is de-duplicated against
  `chunkText` when included, so the same text is never sent twice). Internal search-index
  bookkeeping fields (`tenantId`, `owner_id`, `model_type`, `rootFolderId`, `folderId`) are
  stripped from each hit's `metadata`, keeping the fields you ingested. An oversized response
  is trimmed to the top hits with **`truncated: true`** so one search can't overflow the
  context window. A **`textLegEmpty: true`** flag signals that the keyword (BM25) leg matched
  nothing across every hit — usually a long natural-language query under the default
  `PHRASE` matching; retry with a short keyword phrase or `textMode: "OR"`.

### Changed

- Updated the bundled `@vectros-ai/sdk` to **0.32.0**, keeping the server aligned
  with the current Vectros API (adds the document lifecycle `status` field, kept
  distinct from the processing `indexStatus`).
- **Document responses keep the two status axes separate.** `status` is the
  caller-controlled lifecycle (`ACTIVE`/`ARCHIVED`); `indexStatus` is the read-only
  processing state (`PENDING_INDEX`, `INDEXED`, …), matching the current API.
  `document_ingest`'s file mode accordingly reports its "uploaded, indexing queued"
  marker as `indexStatus: "PENDING_INDEX"` — previously it overwrote `status` with
  that value. Poll `document_get` until `indexStatus` is `INDEXED`.
- **Unknown arguments are now rejected, not ignored.** Calling a tool with an argument
  it does not accept returns an error that names the unrecognized key and lists the
  valid arguments for that tool, instead of silently dropping it. This surfaces typos
  and stale parameter names immediately rather than letting a call quietly do the wrong
  thing. `record_query`'s `field` documentation now also calls out that `externalId` is
  always queryable.

## 0.5.3 — 2026-06-29

SDK refresh. No tool, parameter, or result shapes changed.

### Changed

- Updated the bundled `@vectros-ai/sdk` to **0.31.0**, keeping the server aligned
  with the current Vectros API (create endpoints now report whether a resource was
  newly created and accept an opt-in `upsert`). The `record_create`, `folder_create`,
  and `document_ingest` tools were adjusted to the regenerated client's request shape;
  their MCP-facing inputs and outputs are unchanged.

## 0.5.2 — 2026-06-26

Distribution fix + SDK refresh. No tool, parameter, or result shapes changed.

### Fixed

- `npx -y @vectros-ai/mcp-server` now starts the (stdio) server directly. The
  package previously exposed only `vectros-mcp-server` and
  `vectros-mcp-server-http`, so a bare `npx -y @vectros-ai/mcp-server` — the form
  used in every client config and registry listing — could not pick a binary and
  failed with *"could not determine executable to run."* A `mcp-server` binary
  (matching the package's unscoped name) now makes the bare invocation resolve to
  the stdio server. The explicit `vectros-mcp-server` / `vectros-mcp-server-http`
  binaries are unchanged.

### Changed

- Updated the bundled `@vectros-ai/sdk` to **0.30.0**, keeping the server aligned
  with the current Vectros API.

### Added

- A `server.json` manifest (official MCP Registry schema) at the repository root,
  plus one-click install artifacts: a Claude Desktop Extension (`.mcpb`),
  `smithery.yaml`, and "Add to Cursor" / VS Code install links.

## 0.5.1 — 2026-06-25

Maintenance — refreshed the bundled Vectros SDK to the current API surface.

### Changed

- Updated the bundled `@vectros-ai/sdk` to **0.29.9**, keeping the server aligned
  with the current Vectros API. Records and documents with no searchable text now
  report the `SKIPPED` index status (stored and retrievable, simply not indexed)
  rather than `FAILED`. No tools, parameters, or results changed shape.

## 0.5.0 — 2026-06-20

Initial public release of the Vectros MCP server.

### Added

- A [Model Context Protocol](https://modelcontextprotocol.io) server exposing the
  Vectros data plane to MCP-aware agents (Claude Desktop, Cursor, Code, Cline,
  Continue, VS Code, and hosted agent platforms) as **21 data-plane tools** — and
  only data-plane tools (no web or external-search surface, by design).
- Full data-plane coverage:
  - **Hybrid search** with keyword-precision and relevance controls, ownership /
    folder / type / metadata / date scoping.
  - **Structured records** — create / read / update / delete / query, with field
    lookups (equality, range, prefix; ascending or descending) and idempotent
    create by `externalId`.
  - **Documents** — idempotent, optionally-typed ingest (inline text or file
    upload), retrieval (metadata, text, or a presigned download URL), update,
    delete, and query / lookup.
  - **Folders** — create / read / update / delete, with pagination.
  - **In-perimeter inference** — retrieval-augmented generation (with retrieval
    scoping and prompt steering) and single-document Q&A.
  - **Discovery & history** — schema catalog, current-credential identity,
    identity resolution (look up a user / org / client by your own id), and
    record / document version history.
- Optimistic concurrency (`expectedVersion`) on record / document / folder
  updates; results are bounded with MCP-specific limits to protect the agent
  context window.
- One-command start: `npx -y @vectros-ai/mcp-server`.
- Pairs with `@vectros-ai/cli bootstrap`, which mints a least-privilege scoped
  key so the server never needs your root credential.
- Fail-closed configuration: the server refuses to start on a missing or invalid
  base URL, or on an insecure network bind.
