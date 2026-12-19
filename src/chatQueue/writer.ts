/** Process-scoped writer for private chat queues. The JSON checkpoint remains the only task store. */
import * as fs from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join } from 'node:path';
import { LockOwnershipError, OwnedFileLock } from '../sharedFiles/ownedFileLock';

// VS Code 1.94 can still host Node 20. Do not load the optional built-in at activation.
interface Connection { exec(sql:string):void; close():void; readonly isTransaction?:boolean }
type Open = new (path:string) => Connection;
function database():Open|undefined {
    if (!isBuiltin('node:sqlite')) return;
    try { return (require('node:sqlite') as {DatabaseSync:Open}).DatabaseSync; }
    catch { return undefined; }
}

const missing = (e:unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';
async function stat(file:string):Promise<BigIntStats|undefined> {
    return fs.lstat(file,{bigint:true}).catch(e=>{if(!missing(e))throw e;return undefined;});
}
function emptyFile(entry:BigIntStats|undefined):entry is BigIntStats {
    return !!entry && entry.isFile() && entry.ino!==0n && entry.size===0n;
}
function same(a:BigIntStats,b:BigIntStats|undefined):boolean {
    return emptyFile(b) && a.dev===b.dev && a.ino===b.ino;
}

/**
 * A reserved SQLite transaction holds an OS file lock, not a durable ownership record. No SQL
 * data is written. Never unlink, truncate or separately open the database inode: on POSIX even
 * closing an unrelated fd can drop a process's record locks. A leftover file is always reusable.
 *
 * Older extensions only know mkdir(<key>.lock). While writing, fence those versions with an
 * atomic hard link to a separate, empty compatibility marker. A new writer recognizes that link
 * only after obtaining the kernel lock, so a crash needs neither a PID probe nor manual cleanup.
 */
export class QueueWriter {
    private readonly legacy:OwnedFileLock;
    private readonly dbFile:string;
    private readonly marker:string;
    private active?:{db:Connection;file:BigIntStats;guard:BigIntStats};
    private fallback=false;
    private acquiring=false;
    private releasing?:Promise<void>;

    constructor(private readonly file:string) {
        this.legacy=new OwnedFileLock(file,'chat');
        this.dbFile=file+'.writer';
        this.marker=join(dirname(file),'.queue-writer-v3');
    }

    async acquire():Promise<void> {
        if(this.active || this.fallback || this.acquiring || this.releasing)throw new LockOwnershipError();
        this.acquiring=true;
        try {
            const Database=database();
            if(!Database){await this.legacy.acquire();this.fallback=true;return;}
            const before=await stat(this.dbFile);
            if(before && (!emptyFile(before) || before.nlink!==1n))throw new LockOwnershipError();
            const db=new Database(this.dbFile);
            try {
                db.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
                const file=await stat(this.dbFile);
                if(!emptyFile(file) || file.nlink!==1n || (before && !same(before,file)))throw new LockOwnershipError();
                const guard=await this.fenceOlderVersions();
                this.active={db,file,guard};
                await this.check();
            } catch(error) {
                this.active=undefined;
                db.close();
                // Do not fall back to a different lock on SQLITE_BUSY/LOCKED or any I/O error.
                const errno=(error as {errcode?:number}).errcode;
                if(errno===5 || errno===6)throw new LockOwnershipError(undefined,'busy');
                throw error;
            }
        } finally {this.acquiring=false;}
    }

    private async fenceOlderVersions():Promise<BigIntStats> {
        try { await fs.writeFile(this.marker,'',{flag:'wx',mode:0o600}); }
        catch(error) { if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error; }
        const guard=await stat(this.marker);
        if(!emptyFile(guard))throw new LockOwnershipError();
        const prior=await stat(this.file);
        if(same(guard,prior))return guard; // previous process exited without unlinking
        if(prior) {
            if(!prior.isDirectory())throw new LockOwnershipError();
            await this.legacy.retireChatDirectory();
        }
        try {await fs.link(this.marker,this.file);}
        catch(error) {
            if((error as NodeJS.ErrnoException).code==='EEXIST')throw new LockOwnershipError();
            throw error;
        }
        return guard;
    }

    async check():Promise<void> {
        if(this.fallback)return this.legacy.check();
        const owner=this.active;
        if(!owner || this.releasing)throw new LockOwnershipError();
        const [file,fence,marker]=await Promise.all([stat(this.dbFile),stat(this.file),stat(this.marker)]);
        if(this.active!==owner || this.releasing || owner.db.isTransaction===false || !same(owner.file,file)
            || file?.nlink!==1n || !same(owner.guard,fence) || !same(owner.guard,marker))throw new LockOwnershipError();
    }

    release():Promise<void> {
        if(this.acquiring)return Promise.reject(new LockOwnershipError());
        if(this.releasing)return this.releasing;
        if(this.fallback)return this.legacy.release().then(()=>{this.fallback=false;});
        const owner=this.active;
        if(!owner)return Promise.resolve();
        this.active=undefined;
        this.releasing=(async()=>{
            try {
                if(same(owner.file,await stat(this.dbFile)) && same(owner.guard,await stat(this.file))) {
                    await fs.unlink(this.file);
                }
            } finally {
                // A failed compatibility cleanup must never strand the operating-system lock.
                owner.db.close();
                this.releasing=undefined;
            }
        })();
        return this.releasing;
    }
}
