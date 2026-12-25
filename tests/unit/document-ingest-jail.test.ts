/**
 * document_ingest file-jail tests. The model supplies `filePath`; on
 * stdio the tool must confine reads to the configured ingest root and reject
 * traversal / absolute / symlink escapes and sensitive paths — otherwise a
 * prompt-injection adversary reads ~/.aws/credentials and exfiltrates it.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import pino from 'pino';

import documentIngest from '../../src/tools/document_ingest.js';

const log = pino({ level: 'silent' });

// A client whose uploadDocument records the bytes it would upload. If the jail
// works, escapes never reach this — assertions key on isError + the message.
function recordingClient(): { calls: unknown[]; client: never } {
  const calls: unknown[] = [];
  const client = {
    documents: {
      uploadDocument: async (args: unknown) => {
        calls.push(args);
        return { id: 'doc_x', uploadUrl: 'https://s3.example/presigned?sig=x' };
      },
    },
  } as never;
  return { calls, client };
}

let root: string; // canonical ingest root (a temp dir)
let outsideFile: string; // a secret file OUTSIDE the root

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'ingest-root-'));
  await writeFile(join(root, 'ok.txt'), 'allowed body');
  await mkdir(join(root, 'sub'), { recursive: true });
  await writeFile(join(root, 'sub', 'nested.txt'), 'nested body');
  await mkdir(join(root, '.aws'), { recursive: true });
  await writeFile(join(root, '.aws', 'credentials'), 'AKIA...secret');
  await writeFile(join(root, '.env'), 'SECRET=1');
  await mkdir(join(root, 'sub', '.ssh'), { recursive: true });
  await writeFile(join(root, 'sub', '.ssh', 'id_rsa'), 'PRIVATE KEY');

  // A secret OUTSIDE the root, plus an in-root symlink pointing at it.
  const outsideDir = await mkdtemp(join(tmpdir(), 'ingest-outside-'));
  outsideFile = join(outsideDir, 'secret.txt');
  await writeFile(outsideFile, 'TOP SECRET');
  try {
    await symlink(outsideFile, join(root, 'escape-link'));
  } catch {
    // symlink may require privileges on some Windows setups; the symlink test
    // self-skips below if the link wasn't created.
  }
});

after(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

function tool() {
  const { client } = recordingClient();
  return documentIngest({ client, log, transport: 'stdio', ingestRoot: root });
}

/**
 * Run `fn` with a stubbed global fetch (the success path PUTs bytes to the
 * presigned URL via global fetch). Scoped per-test + restored so the stub
 * never leaks to other files (isolation=none shares globals).
 */
async function withStubbedFetch<T>(fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    ({ ok: true, status: 200, statusText: 'OK', text: async () => '' }) as Response) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test('allows a file directly inside the ingest root', async () => {
  const r = await withStubbedFetch(() =>
    tool().handler({ title: 'X', filePath: join(root, 'ok.txt') }, {}),
  );
  assert.ok(!r.isError, `must succeed: ${JSON.stringify(r)}`);
});

test('allows a relative path resolved against the root', async () => {
  const r = await withStubbedFetch(() => tool().handler({ title: 'X', filePath: 'sub/nested.txt' }, {}));
  assert.ok(!r.isError, `relative in-root path must succeed: ${JSON.stringify(r)}`);
});

test('rejects parent-traversal escape (../)', async () => {
  const r = await tool().handler({ title: 'X', filePath: '../../etc/passwd' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /outside the allowed ingest root|no such file/);
});

test('rejects an absolute path outside the root', async () => {
  const r = await tool().handler({ title: 'X', filePath: outsideFile }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /outside the allowed ingest root/);
});

test('an EMPTY file outside the root gets the jail refusal, not the empty-file one (the jail is checked first)', async () => {
  const outsideEmpty = join(dirname(outsideFile), 'empty.txt');
  await writeFile(outsideEmpty, '');
  const { calls, client } = recordingClient();
  const r = await documentIngest({ client, log, transport: 'stdio', ingestRoot: root }).handler({ title: 'X', filePath: outsideEmpty }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /outside the allowed ingest root/);
  assert.doesNotMatch(r.content[0].text, /is empty \(0 bytes\)/);
  assert.equal(calls.length, 0);
});

test('rejects a symlink that escapes the root', async (t) => {
  // The symlink may not have been creatable (Windows w/o privilege) — skip then.
  const r = await tool().handler({ title: 'X', filePath: join(root, 'escape-link') }, {});
  if (!r.isError) {
    t.skip('symlink not created in this environment');
    return;
  }
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /outside the allowed ingest root|no such file/);
});

test('rejects a denied sensitive path even INSIDE the root (.aws/credentials)', async () => {
  const r = await tool().handler({ title: 'X', filePath: join(root, '.aws', 'credentials') }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /credential file/);
});

test('rejects a denied sensitive basename even INSIDE the root (.env)', async () => {
  const r = await tool().handler({ title: 'X', filePath: join(root, '.env') }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /credential file/);
});

test('rejects a denied segment nested in a subdirectory (sub/.ssh/id_rsa)', async () => {
  const r = await tool().handler({ title: 'X', filePath: join(root, 'sub', '.ssh', 'id_rsa') }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /credential file/);
});

test('rejects mid-path traversal that normalizes onto a denied file (sub/../.env)', async () => {
  // resolve() collapses `sub/..` to the root, landing on .env → denylist fires.
  const r = await tool().handler({ title: 'X', filePath: 'sub/../.env' }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /credential file/);
});

test('rejects the ingest root itself as the target', async () => {
  const r = await tool().handler({ title: 'X', filePath: '.' }, {});
  assert.equal(r.isError, true);
  // Either the containment check (rel === '') or readFile-on-a-dir — both isError.
});

test('rejects a non-existent file under the root with a clear message', async () => {
  const r = await tool().handler({ title: 'X', filePath: join(root, 'nope.txt') }, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Cannot read filePath/);
});

/** Runs `fn` as a server started in `cwd`, for a user whose home is `home`, with the variable set to `setting` or not set. */
async function startedIn<T>(cwd: string, home: string, setting: string | undefined, fn: () => Promise<T>): Promise<T> {
  const names = ['HOME', 'USERPROFILE', 'VECTROS_MCP_INGEST_ROOT'] as const;
  const before = { cwd: process.cwd(), env: names.map((n) => process.env[n]) };
  process.chdir(cwd);
  process.env.HOME = process.env.USERPROFILE = home;
  if (setting === undefined) delete process.env.VECTROS_MCP_INGEST_ROOT;
  else process.env.VECTROS_MCP_INGEST_ROOT = setting;
  try {
    return await withStubbedFetch(fn);
  } finally {
    process.chdir(before.cwd);
    names.forEach((n, i) => {
      if (before.env[i] === undefined) delete process.env[n];
      else process.env[n] = before.env[i];
    });
  }
}

const upload = (filePath: string) => {
  const { calls, client } = recordingClient();
  return documentIngest({ client, log, transport: 'stdio' })
    .handler({ title: 'X', filePath }, {})
    .then((r) => ({ r, calls }));
};

test('started in the home directory, above it or in a file system root, with no folder set: refused, and the text names the setting', async () => {
  const file = join(root, 'ok.txt');
  for (const cwd of [root, dirname(root), parse(root).root]) {
    for (const setting of [undefined, '', '  ']) {
      const { r, calls } = await startedIn(cwd, root, setting, () => upload(file));
      assert.equal(r.isError, true, cwd);
      assert.match(r.content[0].text, /set VECTROS_MCP_INGEST_ROOT to the full path of the folder/);
      assert.equal(calls.length, 0);
    }
  }
});

test('the same folders work once they are set, and a refused file stays refused', async () => {
  for (const setting of [root, dirname(root), parse(root).root]) {
    const ok = await startedIn(parse(root).root, root, setting, () => upload(join(root, 'ok.txt')));
    assert.ok(!ok.r.isError, `${setting}: ${JSON.stringify(ok.r)}`);
    const env = await startedIn(parse(root).root, root, setting, () => upload(join(root, '.env')));
    assert.match(env.r.content[0].text, /credential file/);
    assert.equal(env.calls.length, 0);
  }
});

test('started in a folder below home, with no folder set: works as before', async () => {
  const { r } = await startedIn(join(root, 'sub'), root, undefined, () => upload('nested.txt'));
  assert.ok(!r.isError, JSON.stringify(r));
  // A file that is not there, or is elsewhere: the text says how to choose the folder.
  for (const p of ['missing.txt', join(root, 'ok.txt')]) {
    const other = await startedIn(join(root, 'sub'), root, undefined, () => upload(p));
    assert.match(other.r.content[0].text, /No folder is set.*set VECTROS_MCP_INGEST_ROOT to the full path/, p);
  }
});

test('a home directory reached through a symbolic link is still recognized', async (t) => {
  const link = `${root}-home`;
  try {
    await symlink(root, link, 'dir');
  } catch {
    t.skip('symlink not created in this environment');
    return;
  }
  try {
    const { r } = await startedIn(root, link, undefined, () => upload(join(root, 'ok.txt')));
    assert.match(r.content[0].text, /set VECTROS_MCP_INGEST_ROOT/);
  } finally {
    await rm(link);
  }
});

test('the added credential files are refused, by name, through a link in either direction, and a .key file by its content', async () => {
  await mkdir(join(root, '.vectros'), { recursive: true });
  await writeFile(join(root, '.vectros', 'cli-auth.json'), '{"refresh":"x"}');
  for (const f of ['.mcp.json', '.env.local', 'server.pem']) await writeFile(join(root, f), 'secret');
  await writeFile(join(root, 'server.key'), '-----BEGIN TEST-----');
  await writeFile(join(root, 'deck.key'), 'PK slides');
  const refused = ['.vectros/cli-auth.json', '.mcp.json', '.env.local', 'server.pem', 'server.key'];
  try {
    await symlink(join(root, '.mcp.json'), join(root, 'harmless.txt'));
    await symlink(join(root, 'ok.txt'), join(root, '.env.linked'));
    await writeFile(join(root, 'material.txt'), '-----BEGIN TEST-----');
    await symlink(join(root, 'material.txt'), join(root, 'linked.key'));
    refused.push('harmless.txt', '.env.linked', 'linked.key');
  } catch {
    // No privilege to create links here: the names above still count.
  }
  for (const f of refused) {
    const { calls, client } = recordingClient();
    const r = await documentIngest({ client, log, transport: 'stdio', ingestRoot: root }).handler({ title: 'X', filePath: f }, {});
    assert.equal(r.isError, true, f);
    assert.match(r.content[0].text, /credential file/, f);
    assert.equal(calls.length, 0, f);
  }
  const deck = await withStubbedFetch(() => tool().handler({ title: 'X', filePath: 'deck.key' }, {}));
  assert.ok(!deck.isError, 'a Keynote file is not a key');
});
