/**
 * The Claude Desktop extension launcher (`mcpb/server/index.js`) runs EXACTLY the server version its
 * bundle's manifest declares, and every other install path this package ships a config for pins the
 * same version.
 *
 * Without the pin, the version Claude Desktop shows for an installed extension said nothing about
 * what ran: the launcher asked `npx` for the bare package name and got whatever npm resolved on that
 * machine, with the user's API key in its environment. These tests run the real launcher against a
 * stand-in `npx` that records its arguments, so they pin what is spawned, not what the source says.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { releaseVersion } from './_release-version.js';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = JSON.parse(readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')) as { name: string; version: string };
const manifest = JSON.parse(readFileSync(path.join(PKG_ROOT, 'mcpb', 'manifest.json'), 'utf8')) as { version: string };

const posixOnly = process.platform === 'win32' ? 'the stand-in npx is a POSIX shell script' : false;

/**
 * A copy of the bundle layout (manifest.json + server/index.js) with `version` written into the
 * manifest, and a `bin/npx` that writes its arguments to a file instead of installing anything.
 */
function bundle(version: unknown): { root: string; argsFile: string; bin: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'vectros-mcpb-launcher-'));
  mkdirSync(path.join(root, 'server'));
  copyFileSync(path.join(PKG_ROOT, 'mcpb', 'server', 'index.js'), path.join(root, 'server', 'index.js'));
  writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ ...manifest, version }));
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  const argsFile = path.join(root, 'npx-args.json');
  const npx = path.join(bin, 'npx');
  writeFileSync(
    npx,
    `#!/bin/sh\n"${process.execPath}" -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))' "${argsFile}" "$@"\n`,
  );
  chmodSync(npx, 0o755);
  return { root, argsFile, bin };
}

function launch(b: { root: string; bin: string }) {
  return spawnSync(process.execPath, [path.join(b.root, 'server', 'index.js')], {
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...process.env, PATH: `${b.bin}${path.delimiter}${process.env.PATH ?? ''}`, VECTROS_API_KEY: 'ssk_test_launcher' },
  });
}

test('the launcher spawns npx for exactly the manifest version', { skip: posixOnly }, () => {
  const b = bundle(manifest.version);
  const r = launch(b);
  assert.equal(r.status, 0, `launcher exited ${r.status}: ${r.stderr}`);
  const args = JSON.parse(readFileSync(b.argsFile, 'utf8')) as string[];
  assert.deepEqual(args, ['-y', `${pkg.name}@${manifest.version}`]);
});

test('the launcher passes a chosen upload folder on, and an unset one never reaches the server', { skip: posixOnly }, () => {
  const b = bundle(manifest.version);
  writeFileSync(path.join(b.bin, 'npx'), '#!/bin/sh\nprintf "%s" "${VECTROS_MCP_INGEST_ROOT-not set}"\n');
  const run = (value: string) =>
    spawnSync(process.execPath, [path.join(b.root, 'server', 'index.js')], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, PATH: `${b.bin}${path.delimiter}${process.env.PATH ?? ''}`, VECTROS_MCP_INGEST_ROOT: value },
    }).stdout;
  assert.equal(run('/Users/you/Documents'), '/Users/you/Documents');
  for (const unset of ['', ' ', 'null', '${user_config.ingest_root}']) assert.equal(run(unset), 'not set', JSON.stringify(unset));
});

test('the launcher follows the manifest it ships with, not a version written into its own source', { skip: posixOnly }, () => {
  const b = bundle('9.8.7');
  const r = launch(b);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(b.argsFile, 'utf8')), ['-y', `${pkg.name}@9.8.7`]);
});

for (const bad of ['latest', '^0.23.1', '0.23', '0.23.1-staging.abc', '1.2.3+x', '1.2.3\n', ' 1.2.3', '', 23, null]) {
  test(`a manifest version of ${JSON.stringify(bad)} stops the launch instead of running an unpinned server`, { skip: posixOnly }, () => {
    const b = bundle(bad);
    const r = launch(b);
    assert.equal(r.status, 1, `expected exit 1, got ${r.status}`);
    assert.match(r.stderr, /cannot say which server version to run/);
    assert.throws(() => readFileSync(b.argsFile), /ENOENT/, 'npx must not have been spawned');
  });
}

for (const [what, write] of [
  ['a missing manifest.json', (root: string) => rmSync(path.join(root, 'manifest.json'))],
  ['an unparseable manifest.json', (root: string) => writeFileSync(path.join(root, 'manifest.json'), '{ not json')],
] as const) {
  test(`${what} stops the launch instead of running an unpinned server`, { skip: posixOnly }, () => {
    const b = bundle(manifest.version);
    write(b.root);
    const r = launch(b);
    assert.equal(r.status, 1, `expected exit 1, got ${r.status}`);
    assert.match(r.stderr, /cannot say which server version to run/);
    assert.throws(() => readFileSync(b.argsFile), /ENOENT/, 'npx must not have been spawned');
  });
}

test('the Smithery config pins the same version as package.json, and nothing launches the bare package', () => {
  const smithery = readFileSync(path.join(PKG_ROOT, 'smithery.yaml'), 'utf8');
  const version = releaseVersion(pkg.version);
  assert.ok(
    smithery.includes(`'${pkg.name}@${version}'`),
    `smithery.yaml must run '${pkg.name}@${version}'`,
  );
  assert.ok(!smithery.includes(`'${pkg.name}'`), 'smithery.yaml must not run the bare, unpinned package name');
});

test('the launcher source names no version of its own (the manifest is the one place to bump)', () => {
  const src = readFileSync(path.join(PKG_ROOT, 'mcpb', 'server', 'index.js'), 'utf8');
  assert.doesNotMatch(src, /\d+\.\d+\.\d+/);
});
