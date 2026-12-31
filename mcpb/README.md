# Vectros Claude Desktop Extension (`.mcpb`)

This directory is the source for the Vectros **Desktop Extension** — a one-click
install for [Claude Desktop](https://claude.ai/download). Instead of editing
`claude_desktop_config.json` by hand, a user double-clicks (or drags in) a
`.mcpb` bundle and pastes their key into a form field.

## What's here

- [`manifest.json`](./manifest.json) — the extension manifest
  ([MCPB spec](https://github.com/anthropics/mcpb), `manifest_version` 0.3). It
  declares the server, the 27 tools, a **sensitive** user-config field for
  `VECTROS_API_KEY`, and an optional folder the agent may upload local files
  from (`VECTROS_MCP_INGEST_ROOT`).
- [`server/index.js`](./server/index.js) — a tiny launcher Claude Desktop runs.
  It execs the published `@vectros-ai/mcp-server` over stdio via `npx`, at
  exactly the version in `manifest.json`, so the extension version you install
  is the server version that runs. A new server version reaches you as a new
  `.mcpb`, never behind an extension you already installed. The key is passed
  through the environment.

## A note on the key

The extension does **not** provision a credential — there is no unattended
signup. The key field's help text points at `npx -y @vectros-ai/cli login`, a sign-in in your browser,
then at `npx -y @vectros-ai/cli bootstrap --tenant live --no-merge`,
which mints a least-privilege scoped key (`ssk_...`), and at `npx -y @vectros-ai/cli keyring show --format raw`,
which prints it. The extension only injects a key you already have.

## Building the bundle

Release CI builds and attaches this automatically: the
`publish-mcpb-release` workflow packs the bundle under the **stable name**
`vectros.mcpb` and attaches it to the GitHub Release on each version bump, so the
one-click badge `…/releases/latest/download/vectros.mcpb` always resolves to the
newest build. The bundle is a release artifact, not a checked-in binary.

To build it by hand (e.g. local testing), run from the package root:

```sh
npm ci --prefix .github/mcpb-packer --ignore-scripts
.github/mcpb-packer/node_modules/.bin/mcpb pack mcpb vectros.mcpb
```

This validates `manifest.json` against the MCPB schema and produces
`vectros.mcpb`.

The packer and its dependencies come from `.github/mcpb-packer/package-lock.json`, the same lockfile the release workflow
(`.github/workflows/publish-mcpb-release.yml`) installs from.
