/** @file Filesystem ownership for installer, image configuration and artifact writes. No age-based takeover. */
import * as fs from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** Returned instead of deleting an occupied, legacy, damaged or unverifiable lock. */
export class LockOwnershipError extends Error {
    public readonly code = 'EEXIST';
    public constructor() {
        super('Lock retained. Retry after the owning operation finishes. If it persists, confirm all writers on all hosts have stopped before inspecting the lock.');
    }
}

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
let scopePromise: Promise<string> | undefined;
/** Identify the boot AND PID namespace. A hostname, wall clock or PID alone cannot distinguish another writer. */
async function detectScope(): Promise<string> {
    try {
        let boot: string, namespace: string;
        if (process.platform === 'linux') {
            boot = (await fs.readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
            namespace = await fs.readlink('/proc/self/ns/pid');
            if (!/^pid:\[\d+\]$/.test(namespace)) return 'unknown';
        } else if (process.platform === 'darwin') {
            boot = (await promisify(execFile)('/usr/sbin/sysctl',['-n','kern.bootsessionuuid'],{timeout:1500,maxBuffer:256})).stdout.trim();
            namespace = 'darwin';
        } else return 'unknown'; // No verified PID namespace on this platform. Never infer death from another host's PID.
        return uuid.test(boot) ? createHash('sha256').update(`${namespace}:${boot.toLowerCase()}`).digest('hex') : 'unknown';
    } catch { return 'unknown'; }
}

type Identity = Pick<BigIntStats,'dev'|'ino'>;
interface Owner { directory: Identity; marker: Identity; name: string; }
/** Reject filesystems without usable inode identity rather than guessing on a path match. */
function sameFile(a: Identity,b: Identity): boolean { return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev; }
const markerPattern = /^owner-(unknown|[0-9a-f]{64})-(\d+)-(\d+)-(\d+)-([0-9a-f-]{36})$/;

/** A lock directory with one acquisition-specific regular file. Unlink the unique marker first: only its
 * successful remover may remove the directory. Concurrent reclaimers cannot unlink a successor's marker.
 * Legacy files and interrupted/empty directories are intentionally not candidates for takeover.
 */
export class OwnedFileLock {
    private owner?: Owner;
    private acquiring = false;
    private releasing?: Promise<void>;
    private removedMarker = false;
    /** @param file Lock path inside an already validated storage directory. */
    public constructor(private readonly file: string) {}

    /** Acquire once or reclaim a proven-dead owner of this exact directory. No wait or age threshold. */
    public async acquire(): Promise<void> {
        if (this.acquiring || this.owner || this.releasing) throw new LockOwnershipError();
        this.acquiring = true;
        try {
            const scope = await (scopePromise ??= detectScope());
            try { await fs.mkdir(this.file,{mode:0o700}); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                await this.recover(scope);
                try { await fs.mkdir(this.file,{mode:0o700}); }
                catch (retry) { if ((retry as NodeJS.ErrnoException).code === 'EEXIST') throw new LockOwnershipError(); throw retry; }
            }
            const directory = await fs.lstat(this.file,{bigint:true});
            if (!directory.isDirectory() || directory.ino === 0n) throw new LockOwnershipError();
            const name = `owner-${scope}-${process.pid}-${directory.dev}-${directory.ino}-${randomUUID()}`;
            // Publish all identity fields in the exclusive filename; there is no partially written JSON record.
            const handle = await fs.open(path.join(this.file,name),constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY,0o600);
            let marker: Identity;
            try { marker = await handle.stat({bigint:true}); } finally { await handle.close(); }
            this.owner = {directory,marker,name}; this.removedMarker = false;
            await this.check();
        } finally { this.acquiring = false; }
    }

    /** Check recorded directory AND marker identity before admitting or committing a write. */
    public async check(): Promise<void> {
        if (!this.owner || this.removedMarker) throw new LockOwnershipError();
        await this.inspect(this.owner);
    }

    /** Validate the acquisition-specific pathname without following links or opening user-controlled content. */
    private async inspect(owner: Owner): Promise<void> {
        const dir = await fs.lstat(this.file,{bigint:true});
        if (!dir.isDirectory() || !sameFile(dir,owner.directory)) throw new LockOwnershipError();
        const marker = await fs.lstat(path.join(this.file,owner.name),{bigint:true});
        if (!marker.isFile() || marker.size !== 0n || !sameFile(marker,owner.marker)) throw new LockOwnershipError();
    }

    /** Never act on an old-style file, another boot/namespace, an ambiguous PID check or a partial publication. */
    private async recover(scope: string): Promise<void> {
        try {
            const directory = await fs.lstat(this.file,{bigint:true});
            if (scope === 'unknown' || !directory.isDirectory() || directory.ino === 0n) throw new LockOwnershipError();
            const names = await fs.readdir(this.file);
            const match = names.length === 1 && markerPattern.exec(names[0]);
            if (!match || match[1] !== scope || !uuid.test(match[5]) || match[3] !== String(directory.dev) || match[4] !== String(directory.ino)) throw new LockOwnershipError();
            const pid = Number(match[2]);
            if (!Number.isSafeInteger(pid) || pid <= 0 || String(pid) !== match[2]) throw new LockOwnershipError();
            const marker = await fs.lstat(path.join(this.file,names[0]),{bigint:true});
            const owner = {directory, marker, name:names[0]};
            try { process.kill(pid,0); throw new LockOwnershipError(); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw new LockOwnershipError(); }
            await this.inspect(owner);
            // Only the winner of this exact unlink may remove the empty directory. Never recursively remove it.
            await fs.unlink(path.join(this.file,owner.name));
            await this.removeEmptyDirectory(directory);
        } catch { throw new LockOwnershipError(); }
    }

    /** Remove only the now-empty directory whose identity was previously established. */
    private async removeEmptyDirectory(identity: Identity): Promise<void> {
        const dir = await fs.lstat(this.file,{bigint:true});
        if (!dir.isDirectory() || !sameFile(identity,dir)) throw new LockOwnershipError();
        await fs.rmdir(this.file);
    }

    /** Coalesce repeated releases; a completed release cannot touch a successor. Failed removal remains retryable. */
    public release(): Promise<void> {
        if (this.releasing) return this.releasing;
        if (this.acquiring) return Promise.reject(new LockOwnershipError());
        if (!this.owner) return Promise.resolve();
        return this.releasing = this.releaseOwned(this.owner).finally(() => { this.releasing = undefined; });
    }

    /** All descriptor close operations completed during acquisition, before any removal is attempted. */
    private async releaseOwned(owner: Owner): Promise<void> {
        try {
            if (!this.removedMarker) {
                await this.inspect(owner);
                await fs.unlink(path.join(this.file,owner.name));
                this.removedMarker = true;
            }
            await this.removeEmptyDirectory(owner.directory);
            this.owner = undefined;
        } catch { throw new LockOwnershipError(); }
    }
}
