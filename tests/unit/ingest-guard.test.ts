/**
 * The path rules of `document_ingest` file uploads, for every platform (the platform is an argument, so Windows and macOS rules run
 * anywhere). `document-ingest-jail.test.ts` covers the tool itself on real files.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { chooseFolderMessage, isPemKeyFile, isRefusedPath, isTooWideByDefault } from '../../src/tools/ingest-guard.js';

test('credential files are refused in any folder, in any letter case', () => {
  for (const p of [
    '/w/.vectros/cli-auth.json',
    '/w/.vectros/secrets/a.enc',
    '/w/.mcp.json',
    '/w/.env',
    '/w/.env.local',
    '/w/.env.example',
    '/w/.ENV.Production',
    '/w/.envrc',
    '/w/tls/server.pem',
    '/w/tls/SERVER.PEM',
    '/w/a.p12',
    '/w/a.pfx',
    '/w/a.ppk',
    '/w/.git-credentials',
    '/w/.pypirc',
    '/w/.claude.json',
    '/w/.mcp.json.bak',
    '/w/.claude.json.backup',
    '/w/claude_desktop_config.json',
    '/w/claude_desktop_config.json.bak',
    '/w/_netrc',
    '/w/AppData/Roaming/gcloud/credentials.db',
    '/w/AppData/Roaming/GitHub CLI/hosts.yml',
    '/w/.claude/.credentials.json',
    '/w/.config/gcloud/credentials.db',
    '/w/.config/gh/hosts.yml',
    '/w/.ssh/config',
    '/w/.aws/credentials',
    '/w/.npmrc',
  ]) {
    assert.equal(isRefusedPath(p, 'linux'), true, p);
    assert.equal(isRefusedPath(`C:${p.replaceAll('/', '\\')}`, 'win32'), true, `Windows: ${p}`);
  }
});

test('ordinary files with similar names are not refused', () => {
  for (const p of [
    '/w/notes.md',
    '/w/env.md',
    '/w/my.env.md',
    '/w/deck.key',
    '/w/pem-guide.md',
    '/w/.claude/skills/a.md',
    '/w/.config/app/notes.md',
    '/w/vectros/a.md',
    '/w/credentials.md',
    '/w/mcp.json',
  ]) {
    assert.equal(isRefusedPath(p, 'linux'), false, p);
    assert.equal(isRefusedPath(`C:${p.replaceAll('/', '\\')}`, 'win32'), false, `Windows: ${p}`);
  }
});

test('Windows: the other spellings of a refused name are refused', () => {
  for (const p of ['C:\\w\\.env.', 'C:\\w\\.env ', 'C:\\w\\.env::$DATA', 'C:\\w\\.vectros.\\a.json', 'C:/w/.env', 'C:\\w\\a.pem:x']) {
    assert.equal(isRefusedPath(p, 'win32'), true, p);
  }
});

test('a .key file is refused for the PEM text in it, not for its name', () => {
  const pem = Buffer.from('Bag Attributes\n-----BEGIN TEST-----\nMII');
  assert.equal(isPemKeyFile('/w/server.key', pem), true);
  assert.equal(isPemKeyFile('/w/SERVER.KEY', pem), true);
  for (const p of ['C:\\w\\server.key::$DATA', 'C:\\w\\server.key.', 'server.key ']) assert.equal(isPemKeyFile(p, pem, 'win32'), true, p);
  assert.equal(isPemKeyFile('/w/deck.key', Buffer.from('PK\u0003\u0004 Keynote')), false);
  assert.equal(isPemKeyFile('/w/how-to-read-a-pem.md', pem), false);
});

test('too wide by default: a root, a home directory and the folders above it, on every platform', () => {
  const cases: [string, string, NodeJS.Platform, boolean][] = [
    ['/', '/home/you', 'linux', true],
    ['/home', '/home/you', 'linux', true],
    ['/home/you', '/home/you', 'linux', true],
    ['/home/you/', '/home/you', 'linux', true],
    ['/home/you/work', '/home/you', 'linux', false],
    ['/home/your', '/home/you', 'linux', false],
    ['/home/YOU', '/home/you', 'linux', false],
    ['/srv/app', '/home/you', 'linux', false],
    ['/USERS/You', '/Users/you', 'darwin', true],
    ['/Users/you/Documents', '/Users/you', 'darwin', false],
    ['C:\\', 'C:\\Users\\you', 'win32', true],
    ['D:\\', 'C:\\Users\\you', 'win32', true],
    ['c:\\users', 'C:\\Users\\you', 'win32', true],
    ['C:\\Users\\YOU', 'C:\\Users\\you', 'win32', true],
    ['\\\\server\\share\\', 'C:\\Users\\you', 'win32', true],
    ['\\\\server\\share', 'C:\\Users\\you', 'win32', true],
    ['C:\\Users\\you\\Documents', 'C:\\Users\\you', 'win32', false],
    ['D:\\work', 'C:\\Users\\you', 'win32', false],
  ];
  for (const [folder, home, platform, wide] of cases) {
    assert.equal(isTooWideByDefault(folder, [home], platform), wide, `${platform} ${folder} (home ${home})`);
  }
  assert.equal(isTooWideByDefault('/data/me', ['/root', '/data/me'], 'linux'), true, 'any of the homes counts');
  assert.equal(isTooWideByDefault('/srv', [], 'linux'), false, 'an unknown home leaves only the root rule');
  assert.equal(isTooWideByDefault('/home/you', ['/home/you/..x'], 'linux'), true, 'a home whose name starts with two dots is still inside');
});

test('the refusal says what to set, to which value and in which file', () => {
  for (const [platform, example] of [['darwin', '/Users/you/Documents'], ['win32', 'C:/Users/you/Documents'], ['linux', '/home/you/documents']] as const) {
    const m = chooseFolderMessage('/', platform);
    assert.doesNotMatch(m, /\\/, 'a backslash would break the JSON file it is pasted into');
    for (const part of ['VECTROS_MCP_INGEST_ROOT', example, '"env"', 'claude_desktop_config.json', 'restart the client']) {
      assert.ok(m.includes(part), `${platform}: ${part}`);
    }
  }
});
