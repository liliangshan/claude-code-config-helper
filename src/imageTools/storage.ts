/** @file Safe image storage primitives: bounded reads, atomic publication and single-writer locks. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ImageError } from './types';
import { OwnedFileLock, LockOwnershipError } from '../sharedFiles/ownedFileLock';
import { imageStorageFailure, parseImageErrorDetail } from './errorDetail';

/** Resolve a trusted root and reject every symlink component beneath it; read-only calls never mkdir. */
export async function safeDirectory(root: string, parts: string[], create: boolean): Promise<string> {
    let directory = await fs.realpath(root);
    for (const part of parts) {
        if (!/^[a-zA-Z0-9._-]+$/.test(part) || part === '.' || part === '..') throw imageStorageFailure('directory', 'UNSAFE_DIRECTORY');
        directory = path.join(directory, part);
        if (create) await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
        const stat = await fs.lstat(directory);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw imageStorageFailure('directory', 'UNSAFE_DIRECTORY');
    }
    return directory;
}
/** Reject symlinks/nonregular files and read with a bounded allocation. */
export async function readJson(file: string, max = 1024 * 1024): Promise<unknown> {
    const bytes = await readImageConfigBytes(file, max);
    try { return JSON.parse(bytes.toString('utf8')); }
    catch { throw imageStorageFailure('read-json', 'INVALID_JSON'); }
}

/** Read bounded, unchanged regular-file bytes for parsing or a private recovery backup; never follow a leaf symlink. */
export async function readImageConfigBytes(file: string, max = 1024 * 1024): Promise<Buffer> {
    const before = await fs.lstat(file);
    if (before.isSymbolicLink() || !before.isFile() || before.size > max) throw imageStorageFailure('read-json', 'UNSAFE_FILE');
    const handle = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
        const bytes = Buffer.alloc(max + 1); let bytesRead = 0;
        const stat = await handle.stat();
        if (stat.ino !== before.ino || stat.dev !== before.dev || stat.size > max) throw imageStorageFailure('read-json', 'FILE_CHANGED');
        while (bytesRead < bytes.length) {
            const chunk = await handle.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
            if (!chunk.bytesRead) break; bytesRead += chunk.bytesRead;
        }
        if (bytesRead > max) throw imageStorageFailure('read-json', 'UNSAFE_FILE');
        const after = await handle.stat(), at = await fs.lstat(file);
        if (!stat.isFile() || !at.isFile() || bytesRead !== stat.size || after.size !== stat.size || after.ctimeMs !== stat.ctimeMs ||
            after.mtimeMs !== stat.mtimeMs || at.dev !== stat.dev || at.ino !== stat.ino) throw imageStorageFailure('read-json', 'FILE_CHANGED');
        return bytes.subarray(0, bytesRead);
    } finally { await handle.close(); }
}
/**
 * Replace a checkpoint atomically, tolerating brief Windows sharing violations without deleting the old file.
 * @param temporary Fully written and closed temporary file in the destination directory.
 * @param file Existing checkpoint destination, or a not-yet-created configuration file.
 * @param platform Runtime platform; injectable for deterministic Windows error tests on other hosts.
 * @returns Completion after replacement or a safe operation/errno error after bounded retries.
 */
export async function replaceImageJson(temporary: string, file: string, platform: NodeJS.Platform = process.platform): Promise<void> {
    for (let attempt = 0; ; attempt++) {
        try { await fs.rename(temporary, file); return; }
        catch (error) {
            const code = (error as NodeJS.ErrnoException).code || 'UNKNOWN';
            if (platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(code) && attempt < 5) {
                await delay(25 * 2 ** attempt); continue;
            }
            throw new ImageError(`IMAGE_STORAGE_RENAME_${/^[A-Z0-9_]{1,32}$/.test(code) ? code : 'UNKNOWN'}`);
        }
    }
}

/**
 * Publish a closed JSON snapshot without a workspace lock; initial records remain exclusive.
 * @param file Target JSON file under a validated directory.
 * @param value Allowlisted metadata to serialize.
 * @param exclusive Whether an existing destination must cause failure rather than replacement.
 * @returns Completion after atomic publication; source handles are closed before link/rename.
 */
export async function writeJson(file: string, value: unknown, exclusive = false): Promise<void> {
    try { if ((await fs.lstat(file)).isSymbolicLink()) throw imageStorageFailure('publish-json', 'UNSAFE_FILE'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const temporary = path.join(path.dirname(file), `${randomUUID()}.tmp`);
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
        try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); }
        finally { await handle.close(); }
        if (exclusive) await fs.link(temporary, file); else await replaceImageJson(temporary, file);
    } finally { await fs.unlink(temporary).catch(() => {}); }
}
/** Image configuration lock with the same ownership checks as installer and artifact writers. */
export class ImageFileLock {
    private readonly lock: OwnedFileLock;
    /** @param file Lock path in the already validated image configuration directory. */
    public constructor(file: string) { this.lock = new OwnedFileLock(file); }
    /** Preserve the public image error code and supply bounded, actionable recovery guidance. */
    private async run(action: () => Promise<void>): Promise<void> {
        try { await action(); }
        catch (error) {
            if (!(error instanceof LockOwnershipError)) throw error;
            throw new ImageError('IMAGE_STORAGE_LOCKED', undefined, parseImageErrorDetail({stage:'checkpoint', reason:'LOCK_RETAINED'}));
        }
    }
    /** Acquire once; never take over an unidentified owner. */
    public acquire(): Promise<void> { return this.run(() => this.lock.acquire()); }
    /** Check this acquisition before publishing configuration. */
    public check(): Promise<void> { return this.run(() => this.lock.check()); }
    /** Release this acquisition only; concurrent and repeated releases are safe. */
    public release(): Promise<void> { return this.run(() => this.lock.release()); }
}
