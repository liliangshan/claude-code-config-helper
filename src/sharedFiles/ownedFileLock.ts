/** @file Filesystem ownership for installer, image configuration and artifact writes. No age-based takeover. */
import * as fs from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertExited, compareStamp, lockHost, stamp, type LockHost } from './lockHost';

/** Returned instead of deleting an occupied, legacy, damaged or unverifiable lock. */
export class LockOwnershipError extends Error {
    public readonly code = 'EEXIST';
    public constructor(public readonly legacy?: {file:string; recover:(current:()=>boolean)=>Promise<void>},
        public readonly reason: 'busy' | 'unverified' | 'retained' = 'retained') {
        super('Lock retained. Retry after the owning operation finishes. If it persists, confirm all writers on all hosts have stopped before inspecting the lock.');
        // Do not serialize the private pathname, recovery closure or host evidence in diagnostics.
        if (legacy) Object.defineProperty(this,'legacy',{enumerable:false});
    }
}

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

type Identity = Pick<BigIntStats,'dev'|'ino'>;
interface Owner { directory: Identity; marker: Identity; name: string; }
/** Reject filesystems without usable inode identity rather than guessing on a path match. */
function sameFile(a: Identity,b: Identity): boolean { return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev; }
const markerPattern = /^owner-(unknown|[0-9a-f]{64})-(\d+)-(\d+)-(\d+)-([0-9a-f-]{36})$/;
const chatPattern = /^owner2-([0-9a-f.]{98})-(\d+)-(\d+)-(\d+)-([0-9a-f-]{36})$/;

/** A lock directory with one acquisition-specific regular file. Unlink the unique marker first: only its
 * successful remover may remove the directory. Concurrent reclaimers cannot unlink a successor's marker.
 * Legacy files and interrupted/empty directories are intentionally not candidates for takeover.
 */
export class OwnedFileLock {
    private owner?: Owner;
    private acquiring = false;
    private releasing?: Promise<void>;
    private removedMarker = false;
    /** Cross-boot recovery is opt-in for extension-managed chat storage only. */
    public constructor(private readonly file: string, private readonly purpose?: 'chat') {}

    /** Acquire once or reclaim a proven-dead owner of this exact directory. No wait or age threshold. */
    public async acquire(): Promise<void> {
        if (this.acquiring || this.owner || this.releasing) throw new LockOwnershipError();
        this.acquiring = true;
        try {
            const host = await lockHost(this.purpose==='chat');
            try { await fs.mkdir(this.file,{mode:0o700}); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                await this.recover(host);
                try { await fs.mkdir(this.file,{mode:0o700}); }
                catch (retry) { if ((retry as NodeJS.ErrnoException).code === 'EEXIST') throw new LockOwnershipError(); throw retry; }
            }
            const directory = await fs.lstat(this.file,{bigint:true});
            if (!directory.isDirectory() || directory.ino === 0n) throw new LockOwnershipError();
            const tail = `${process.pid}-${directory.dev}-${directory.ino}-${randomUUID()}`;
            const identity = this.purpose==='chat' && stamp(host,tail);
            const name = identity ? `owner2-${identity}-${tail}` : `owner-${host.scope}-${tail}`;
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
        if (!marker.isFile() || marker.nlink!==1n || marker.size !== 0n || !sameFile(marker,owner.marker)) throw new LockOwnershipError();
    }

    /** Migrate only the named chat directory. An interrupted empty directory holds no published
     * writer; rmdir is atomic and fails if a concurrent legacy writer has added its marker. */
    public async retireChatDirectory():Promise<void> {
        if(this.purpose!=='chat' || this.owner || this.acquiring || this.releasing)throw new LockOwnershipError();
        const dir=await fs.lstat(this.file,{bigint:true});
        if(!dir.isDirectory() || dir.ino===0n)throw new LockOwnershipError();
        if(!(await fs.readdir(this.file)).length) {
            await this.removeEmptyDirectory(dir);
            return;
        }
        await this.recover(await lockHost(true));
    }

    /** Only an intact chat stamp proves cross-boot ownership. Legacy scopes still require a dead PID. */
    private async recover(host:LockHost): Promise<void> {
        try {
            const directory = await fs.lstat(this.file,{bigint:true});
            if (!directory.isDirectory() || directory.ino===0n) throw new LockOwnershipError();
            if (host.scope==='unknown' && this.purpose!=='chat') throw new LockOwnershipError();
            const names = await fs.readdir(this.file);
            if (names.length!==1) throw new LockOwnershipError();
            const name=names[0], v2=this.purpose==='chat' ? chatPattern.exec(name) : null;
            const match=v2 ?? markerPattern.exec(name);
            if (!match || !uuid.test(match[5]) || match[4]!==String(directory.ino)) throw new LockOwnershipError();
            // Mount device numbers can be reassigned at boot. Only the verified previous-boot
            // case may differ; the inode must match and the original dev is covered by the stamp.
            const age=v2 ? compareStamp(host,match[1],match.slice(2).join('-')) : undefined;
            if (match[3]!==String(directory.dev) && age!=='previous') throw new LockOwnershipError();
            const pid=Number(match[2]);
            if (!Number.isSafeInteger(pid) || pid<=0 || pid>0x7fffffff || String(pid)!==match[2]) throw new LockOwnershipError();
            const marker=await fs.lstat(path.join(this.file,name),{bigint:true});
            const owner={directory,marker,name};
            if (v2) {
                if (age==='unknown') throw new LockOwnershipError(undefined,'unverified');
                if (age==='current') assertExited(pid);
            } else {
                if (match[1]==='unknown' || match[1]!==host.scope) {
                    // A failed v1 probe is never a scope match, even when both sides say unknown.
                    // Only an explicit local confirmation and two dead-PID checks can migrate it.
                    if (this.purpose!=='chat' || (match[1]!=='unknown' && (!host.started || marker.mtimeMs<=0n
                        || marker.mtimeMs>=BigInt(host.started) || directory.mtimeMs>=BigInt(host.started)))) throw new LockOwnershipError();
                    await this.inspect(owner);
                    assertExited(pid);
                    throw new LockOwnershipError({file:this.file,recover:async current=>{
                        const fresh=await fs.lstat(path.join(this.file,name),{bigint:true});
                        const dir=await fs.lstat(this.file,{bigint:true});
                        if (fresh.mtimeNs!==marker.mtimeNs || fresh.ctimeNs!==marker.ctimeNs || dir.ctimeNs!==directory.ctimeNs) throw new LockOwnershipError();
                        assertExited(pid);
                        await this.removeOrphan(owner,current);
                    }});
                }
                assertExited(pid);
            }
            await this.removeOrphan(owner,()=>true);
        } catch (error) {
            if (error instanceof LockOwnershipError) throw error;
            throw new LockOwnershipError();
        }
    }

    private async removeOrphan(owner:Owner,current:()=>boolean):Promise<void> {
        const entries=await fs.readdir(this.file);
        if (entries.length!==1 || entries[0]!==owner.name) throw new LockOwnershipError();
        await this.inspect(owner);
        if (!current()) throw new LockOwnershipError();
        // Only the winner of this exact unlink may remove the empty directory. Never recursively remove it.
        await fs.unlink(path.join(this.file,owner.name));
        await this.removeEmptyDirectory(owner.directory);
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
