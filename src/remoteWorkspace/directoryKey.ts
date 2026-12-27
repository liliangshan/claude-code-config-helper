/** @file Directory identity v1. The controller recomputes it for every grant; the original URI stays the routing key. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** How a volume treats two names. An unsure host says so, and the user is asked instead. */
export type NameComparison = 'sensitive' | 'insensitive' | 'unknown';

/** Evidence for one explicitly selected root. It carries no derived key: the controller must not accept one. */
export interface RootDescription {
  workspacePath: string;
  platform: 'windows' | 'posix';
  case: NameComparison;
  unicode: NameComparison;
}

/** Scheme, full authority, root and ordered segments, with the versioned digest over all of them. */
export interface DirectoryIdentity { parts: string[]; exact: string }

/** Hash the rule version and every field behind its big-endian byte length. */
function directoryDigest(parts: string[]): string {
  const hash = createHash('sha256');
  for (const field of ['1', ...parts]) {
    const bytes = Buffer.from(field, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    hash.update(length).update(bytes);
  }
  return hash.digest('hex');
}

/** Decode one name exactly once. '+' stays '+', and %2520 becomes the literal text %20. */
function decodeName(raw: string): string | undefined {
  try {
    const name = decodeURIComponent(raw);
    return /[/\\\u0000-\u001f\u007f-\u009f]/.test(name) ? undefined : name;
  } catch { return undefined; }
}

/**
 * Derive the identity from the untouched text. Undefined means the controller would refuse or review this URI.
 * Do not pass it through vscode.Uri first: that normalizes the very differences this has to see.
 */
export function directoryIdentityV1(uri: string, platform: RootDescription['platform']): DirectoryIdentity | undefined {
  if (Buffer.byteLength(uri) > 8192 || /[?#\\\u0000-\u001f\u007f-\u009f]/.test(uri) || /[\ud800-\udfff]/u.test(uri)) return undefined;
  const match = /^(file|vscode-remote):\/\/([^/]*)\/([^]*)$/.exec(uri);
  if (!match) return undefined;
  const [, scheme, host, rest] = match;
  // VS Code prints ssh-remote%2Bhost. Keep the complete remote host; never compare such a path with a local one.
  const authority = decodeName(host);
  if (authority === undefined || /[@ ]/.test(authority) || (scheme === 'file') !== (authority === '')) return undefined;
  const names: string[] = [];
  if (rest) {
    for (const raw of rest.replace(/\/$/, '').split('/')) {
      const name = decodeName(raw);
      if (!name || name === '.' || name === '..') return undefined;
      names.push(name);
    }
  }
  let root = '/';
  if (platform === 'windows') {
    if (!/^[a-z]:$/i.test(names[0] ?? '')) return undefined;
    root = names.shift()!.toUpperCase();
  }
  const parts = [scheme, authority, root, ...names];
  return { parts, exact: directoryDigest(parts) };
}

/** Look up one name of the real root under another spelling. Nothing is created and no directory is listed. */
async function probe(parent: string, name: string, other: string): Promise<NameComparison> {
  const entry = (item: string) => fs.lstat(path.join(parent, item), { bigint: true });
  const own = await entry(name).catch(() => undefined);
  if (!own) return 'unknown'; // The root itself is gone; a second missing name proves nothing.
  try {
    const found = await entry(other);
    return found.dev === own.dev && found.ino === own.ino ? 'insensitive' : 'sensitive';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'sensitive' : 'unknown';
  }
}

/** Mixed volumes, or a level that cannot be tested, leave the whole answer unknown. */
function combine(levels: NameComparison[]): NameComparison {
  return levels.length && levels.every(level => level === levels[0]) ? levels[0] : 'unknown';
}

/**
 * Describe a verified physical directory from the extension host that owns it. In an SSH, WSL or container window
 * that host is the remote machine, so its file system is tested, never the computer showing the UI.
 */
export async function describeWorkspaceRoot(root: { cwd: string; workspacePath: string }): Promise<RootDescription> {
  const letters: NameComparison[] = [], composition: NameComparison[] = [];
  for (let level = root.cwd; path.dirname(level) !== level; level = path.dirname(level)) {
    const parent = path.dirname(level), name = path.basename(level);
    const swapped = name.replace(/[a-z]/gi, c => c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());
    if (swapped !== name) letters.push(await probe(parent, name, swapped));
    else if (name.toLowerCase() !== name.toUpperCase()) letters.push('unknown'); // Volumes fold non-ASCII letters differently.
    const composed = name.normalize('NFC'), decomposed = name.normalize('NFD');
    if (composed !== decomposed) composition.push(await probe(parent, name, composed === name ? decomposed : composed));
  }
  return {
    workspacePath: root.workspacePath,
    platform: process.platform === 'win32' ? 'windows' : 'posix',
    case: combine(letters),
    unicode: combine(composition),
  };
}
