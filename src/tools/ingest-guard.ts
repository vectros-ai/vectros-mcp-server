/**
 * Which local files and folders `document_ingest` never uploads from. Pure path rules: the caller resolves the paths first
 * (symbolic links included), so a link or another spelling of a refused file is judged by what it names.
 *
 * Not covered: a HARD link to a refused file. It is a second name of the same file, and nothing in the path says so.
 */
import nodePath from 'node:path';

/** Folders that hold credentials. Lower-cased; one entry can span two folders. */
const REFUSED_FOLDERS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.vectros',
  '.config/gcloud',
  '.config/gh',
  'appdata/roaming/gcloud',
  'appdata/roaming/github cli',
];

/** Credential files, refused in any folder. Lower-cased. */
const REFUSED_NAMES = new Set([
  '.envrc',
  '.credentials.json',
  'application_default_credentials.json',
  'credentials',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.pgpass',
  '.git-credentials',
]);
/** Refused as they are and with anything after a dot: `.env.local`, or the `.mcp.json.bak` that an editor or a CLI leaves. */
const REFUSED_WITH_SUFFIX = ['.env', '.mcp.json', '.claude.json', 'claude_desktop_config.json'];
const REFUSED_ENDINGS = ['.pem', '.p12', '.pfx', '.ppk'];

/** The lower-cased folders and name of a path, as the platform reads them. */
function pathParts(path: string, platform: NodeJS.Platform): string[] {
  const parts = path.toLowerCase().split(platform === 'win32' ? /[\\/]+/ : /\/+/);
  // Windows opens `.env`, `.env.`, `.env ` and `.env::$DATA` as the same file.
  return platform === 'win32' ? parts.map((p) => p.replace(/:.*$/, '').replace(/[. ]+$/, '')) : parts;
}

/** True for a path that names a credential file, or anything in a credential folder. */
export function isRefusedPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  const parts = pathParts(path, platform);
  const name = parts[parts.length - 1] ?? '';
  const folders = `/${parts.join('/')}/`;
  return (
    REFUSED_FOLDERS.some((f) => folders.includes(`/${f}/`)) ||
    REFUSED_NAMES.has(name) ||
    REFUSED_WITH_SUFFIX.some((n) => name === n || name.startsWith(`${n}.`)) ||
    REFUSED_ENDINGS.some((e) => name.endsWith(e))
  );
}

/**
 * True for a `.key` file that holds a PEM key. Judged by content, because `.key` is also the extension of Apple Keynote.
 */
export function isPemKeyFile(path: string, bytes: Buffer, platform: NodeJS.Platform = process.platform): boolean {
  return (pathParts(path, platform).pop() ?? '').endsWith('.key') && bytes.includes('-----BEGIN ');
}

/**
 * True when `folder` is a file system root, a home directory, or a folder that contains one: too wide to upload from unless the
 * operator chose it. All paths absolute and resolved.
 */
export function isTooWideByDefault(folder: string, homes: string[], platform: NodeJS.Platform = process.platform): boolean {
  const p = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  // Windows and macOS file systems ignore case by default.
  const same = (s: string): string => (platform === 'win32' || platform === 'darwin' ? s.toLowerCase() : s);
  const root = same(p.resolve(folder));
  if (p.parse(root).root === root) return true;
  return homes.some((home) => {
    const rel = p.relative(root, same(p.resolve(home)));
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
  });
}

/** How to choose the folder: what to set, to which value and in which file. Forward slashes on Windows, because `\\U` breaks JSON. */
export function howToChooseFolder(platform: NodeJS.Platform = process.platform): string {
  const example =
    platform === 'win32' ? 'C:/Users/you/Documents' : platform === 'darwin' ? '/Users/you/Documents' : '/home/you/documents';
  return (
    'To upload local files, set VECTROS_MCP_INGEST_ROOT to the full path of the folder they are in (for example ' +
    `${example}) in the "env" block of the vectros server in your MCP client's config file ` +
    '(claude_desktop_config.json for Claude Desktop), and restart the client. With the Claude Desktop extension, choose the ' +
    "folder in the extension's settings instead."
  );
}

/** The refusal of a start folder that is too wide. */
export function chooseFolderMessage(folder: string, platform: NodeJS.Platform = process.platform): string {
  return (
    `${howToChooseFolder(platform)} No folder is set, and the server was started in "${folder}": a file system ` +
    'root, or a folder that is or contains your home directory, is used only when you set it. The user makes this change; ' +
    'nothing was uploaded.'
  );
}
