#!/usr/bin/env node
/**
 * Vectros MCP — Claude Desktop Extension launcher (the `.mcpb` entry point).
 *
 * Claude Desktop runs this file; it execs the published `@vectros-ai/mcp-server`
 * over stdio via `npx`, at EXACTLY the version in this bundle's manifest.json.
 * The version a user sees for the installed extension is therefore the version
 * that runs: a later npm release is never picked up behind an installed bundle,
 * and a new server version reaches a user only as a new `.mcpb`. The API key
 * arrives in the environment as `VECTROS_API_KEY`, injected by Claude Desktop
 * from the extension's user-config field (see manifest.json).
 *
 * The server's own dependencies still resolve from npm at first launch; this
 * pins which server version runs, not that whole tree.
 *
 * Plain CommonJS + Node built-ins only — no install step inside the bundle.
 */
const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const PACKAGE = '@vectros-ai/mcp-server';

/**
 * The exact version to run, from the manifest beside this file. Anything but a
 * plain release version (x.y.z) stops the launch: falling back to an unpinned
 * `npx` would quietly run whatever version npm resolves.
 */
function pinnedVersion() {
  const manifest = JSON.parse(readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
  const version = typeof manifest.version === 'string' ? manifest.version : '';
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`manifest.json has no exact release version (found ${JSON.stringify(manifest.version)})`);
  }
  return version;
}

let spec;
try {
  spec = `${PACKAGE}@${pinnedVersion()}`;
} catch (err) {
  process.stderr.write(
    `vectros: this extension bundle is damaged and cannot say which server version to run (${err.message}). ` +
      'Reinstall the extension.\n',
  );
  process.exit(1);
}

// An optional setting the user left empty can arrive blank or as its unfilled placeholder: both mean "not set".
const env = { ...process.env };
if (/^\s*$|^(null|undefined)$|^\$\{user_config\./.test(env.VECTROS_MCP_INGEST_ROOT ?? '')) delete env.VECTROS_MCP_INGEST_ROOT;

const child = spawn('npx', ['-y', spec], {
  stdio: 'inherit',
  env,
  // On Windows `npx` is a .cmd shim, which requires a shell to resolve.
  shell: process.platform === 'win32',
});

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});

child.on('error', (err) => {
  process.stderr.write(
    `vectros: failed to launch ${spec} via npx (${err.message}). Ensure Node.js 20+ is available.\n`,
  );
  process.exit(1);
});
