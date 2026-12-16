/** Host-private, generation-bound retention journal. A project index is never deletion authority. */
import * as fs from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {OwnedFileLock,LockOwnershipError} from '../sharedFiles/ownedFileLock';
import {replaceCheckpoint} from '../sharedFiles/checkpoint';
import {readImageConfigBytes,safeDirectory} from '../imageTools/storage';
import {digest,isDigest,isId,object,positive} from './config';
import {CloudError} from './errors';
import {exactVersion,type ObjectInfo,type OwnedVersion} from './providers/contracts';
import type {CleanupScope} from './types';
import type {ScannedImage} from './scan';

export const DAY=86400000,HOUR=3600000;
export const validDays=(n:unknown):n is number=>positive(n) && n<=365;
export const supported=(kind:string)=>['aws-s3','tencent-cos','aliyun-oss'].includes(kind);
export type Target=Pick<CleanupScope,'workspaceId'|'storageId'|'targetFingerprint'|'profile'>;
type Destination=Omit<Target,'workspaceId'> & {cleanupRevision:number};
export type RecordState='intent'|'owned'|'deleting'|'done'|'conflict';
export interface Receipt extends Omit<OwnedVersion,'versionId'> {
    versionId?:string;state:RecordState;protectedUntilMs:number;attempts:number;retryAt:number;
}
export interface Report {last:number;next:number;deleted:number;missing:number;deferred:number;failed:number;revision:number;paused?:boolean}
interface Journal {version:1;workspaceId:string;storageId:string;targetFingerprint:string;rows:Receipt[];report?:Report}
const nonnegative=(n:unknown)=>n===0 || positive(n);
const unsafe=():never=>{throw new CloudError('RETENTION_UNSAFE');};
export const targetId=(s:Target)=>digest([s.workspaceId,s.storageId,s.targetFingerprint]);
const suffix=new Map([['image/png','png'],['image/jpeg','jpg'],['image/gif','gif'],['image/webp','webp']]);
export function derivedKey(scope:Target,row:Pick<Receipt,'mime'|'sha256'>):string {
    const ext=suffix.get(row.mime);
    if (!ext || !isDigest(row.sha256) || !isId(scope.workspaceId) || !isId(scope.storageId) || !isDigest(scope.targetFingerprint)
        || scope.profile.id!==scope.storageId || scope.profile.targetFingerprint!==scope.targetFingerprint) return unsafe();
    return `${scope.profile.prefix}${scope.workspaceId}/${row.sha256}.${ext}`;
}
function validate(raw:unknown,s:Target):Journal {
    if (!object(raw) || raw.version!==1 || raw.workspaceId!==s.workspaceId || raw.storageId!==s.storageId
        || raw.targetFingerprint!==s.targetFingerprint || !Array.isArray(raw.rows) || raw.rows.length>20000) return unsafe();
    const ids=new Set<string>();
    for (const row of raw.rows as Receipt[]) {
        if (!row || !isId(row.uploadId) || ids.has(row.uploadId) || row.key!==derivedKey(s,row) || !positive(row.size)
            || row.size>10485760 || !positive(row.uploadedAtMs) || !nonnegative(row.protectedUntilMs) || !nonnegative(row.attempts)
            || !nonnegative(row.retryAt) || !['intent','owned','deleting','done','conflict'].includes(row.state)
            || (row.state!=='intent' && row.state!=='conflict' && !exactVersion(row.versionId))) return unsafe();
        ids.add(row.uploadId);
    }
    if (raw.report!==undefined) {
        const r=raw.report;
        if (!object(r) || !['last','next','deleted','missing','deferred','failed','revision'].every(k=>nonnegative(r[k]))
            || Object.keys(r).some(k=>!['last','next','deleted','missing','deferred','failed','revision','paused'].includes(k))
            || (r.paused!==undefined && typeof r.paused!=='boolean')) return unsafe();
    }
    return raw as unknown as Journal;
}
export function matches(row:Receipt,info:ObjectInfo):boolean {
    return row.sha256===info.sha256 && row.uploadId===info.uploadId && row.size===info.size && row.mime===info.mime
        && exactVersion(info.versionId) && !!info.lastModifiedMs && (row.state==='intent'
            ? info.lastModifiedMs>=row.uploadedAtMs-300000 : info.versionId===row.versionId && info.lastModifiedMs===row.uploadedAtMs);
}
export function expired(row:Receipt,days:number,now:number):boolean {return now>=row.uploadedAtMs+days*DAY;}
export function preview(rows:Receipt[],days:number,now:number) {
    if (!validDays(days)) throw new CloudError('INVALID_PROFILE');
    // Include unresolved intents in the upper bound. A later matching HEAD
    // could recover them, so they must not be invisible at consent time.
    const known=rows.filter(r=>r.state==='owned'||r.state==='deleting'||r.state==='intent');
    const due=known.filter(r=>expired(r,days,now));
    return {count:due.length,bytes:due.reduce((sum,row)=>sum+row.size,0),total:known.length,
        stamp:digest(rows.map(r=>[r.uploadId,r.state,r.versionId,r.uploadedAtMs,expired(r,days,now)]))};
}

/** A short lock protects journal updates only. Per-target scan and per-request
 * occupancy locks are separate, owned by the actual writer, not expiring timers. */
export class RetentionStore {
    constructor(private readonly root:string) {}
    private async directory(s:Target,create:boolean) {
        if(create) await fs.mkdir(this.root,{recursive:true,mode:0o700});
        const dir=await safeDirectory(this.root,['cloud-storage','retention',targetId(s)],create);
        const stat=await fs.lstat(dir,{bigint:true});
        return {dir,stamp:`${stat.dev}:${stat.ino}`};
    }
    private async raw(dir:string):Promise<unknown> {
        const file=join(dir,'receipts.json');
        const stat=await fs.lstat(file).catch(error=>{if(error.code!=='ENOENT') throw error;});
        if(!stat) return undefined;
        if (!stat.isFile() || stat.nlink!==1 || !stat.size || stat.size>16777216) return unsafe();
        return JSON.parse((await readImageConfigBytes(file,stat.size)).toString('utf8'));
    }
    private async load(s:Target,dir:string):Promise<Journal> {
        const raw=await this.raw(dir);
        return raw===undefined ? {version:1,workspaceId:s.workspaceId,storageId:s.storageId,targetFingerprint:s.targetFingerprint,rows:[]}
            : validate(raw,s);
    }
    async read(s:Target):Promise<Journal> {
        // An atomic replacement for a different hash can race this read. Retry
        // a bounded number of times, never treating a malformed file as empty.
        for(let i=0;i<4;i++) {
            try {
                const {dir}=await this.directory(s,false);
                return await this.load(s,dir);
            } catch(error) {
                if ((error as NodeJS.ErrnoException).code==='ENOENT') return {version:1,workspaceId:s.workspaceId,storageId:s.storageId,targetFingerprint:s.targetFingerprint,rows:[]};
                if(error instanceof CloudError || i===3)return unsafe();
                await delay(5);
            }
        }
        return unsafe();
    }
    async update<T>(s:Target,change:(journal:Journal)=>T,guard?:()=>Promise<void>):Promise<T> {
        try {
            const {dir,stamp}=await this.directory(s,true);
            const lock=new OwnedFileLock(join(dir,'journal.lock'));
            for(let i=0;;i++) {
                try {await lock.acquire();break;} catch(e) {
                    if (!(e instanceof LockOwnershipError) || i>=100) throw e;
                    await delay(10+Math.random()*12);
                }
            }
            try {
                const data=await this.load(s,dir);
                const result=change(data);
                const body=JSON.stringify(validate(data,s));
                if(Buffer.byteLength(body)>16777216) return unsafe();
                await replaceCheckpoint(join(dir,'receipts.json'),body,async()=>{
                    await lock.check();
                    if((await this.directory(s,false)).stamp!==stamp) return unsafe();
                    await guard?.();
                });
                return result;
            } finally {await lock.release();}
        } catch(e) {if(e instanceof CloudError)throw e;return unsafe();}
    }
    /** Independent of project path replacements, common to uploads, read pins and deletion. */
    async withKey<T>(s:Target,sha256:string,work:(check:()=>Promise<void>)=>Promise<T>,signal:AbortSignal,wait=true):Promise<T> {
        if(!isDigest(sha256)) return unsafe();
        const {dir,stamp}=await this.directory(s,true);
        const lock=new OwnedFileLock(join(dir,`object-${sha256}.lock`));
        for(let n=0;;n++) {
            if(signal.aborted) throw new CloudError('CLIENT_ABORTED');
            try {await lock.acquire();break;} catch(e) {
                if (!(e instanceof LockOwnershipError) || !wait || n>=600) throw new CloudError('INDEX_BUSY');
                await delay(25);
            }
        }
        const check=async()=>{
            await lock.check();
            if((await this.directory(s,false)).stamp!==stamp) return unsafe();
            if(signal.aborted) throw new CloudError('CLIENT_ABORTED');
        };
        try {await check();return await work(check);} finally {await lock.release();}
    }
    /** Global settings include receipts from closed roots too. Read only the private host
     * journals, never project indexes or the bucket. No paths leave the extension. */
    async overview(target:Destination,days:number,now=Date.now()) {
        let names:string[];
        try {
            names=(await fs.readdir(await safeDirectory(this.root,['cloud-storage','retention'],false))).filter(isDigest).sort();
        } catch (e) {if ((e as NodeJS.ErrnoException).code==='ENOENT') names=[];else return unsafe();}
        const entries:{scope:Target;stamp:string}[]=[];
        let count=0,total=0,bytes=0,conflicts=false,report:Report|undefined;
        for (const name of names) {
            const dir=await safeDirectory(this.root,['cloud-storage','retention',name],false);
            const raw=await this.raw(dir);
            if(raw===undefined) continue;
            if(!object(raw) || !isId(raw.workspaceId) || !isId(raw.storageId) || !isDigest(raw.targetFingerprint)) return unsafe();
            if(raw.storageId!==target.storageId || raw.targetFingerprint!==target.targetFingerprint) continue;
            const scope={...target,workspaceId:raw.workspaceId};
            if(targetId(scope)!==name) return unsafe();
            const {rows,report:r}=validate(raw,scope);
            const summary=preview(rows,days,now);
            entries.push({scope,stamp:summary.stamp});
            count+=summary.count;total+=summary.total;bytes+=summary.bytes;
            conflicts ||= rows.some(row=>row.state==='conflict');
            if(r?.revision===target.cleanupRevision) {
                if(!report) report={...r};
                else {
                    report.last=Math.max(report.last,r.last);report.next=Math.min(report.next,r.next);
                    report.deleted+=r.deleted;report.missing+=r.missing;report.deferred+=r.deferred;report.failed+=r.failed;
                    report.paused ||= r.paused;
                }
            }
        }
        return {count,total,bytes,conflicts,report,entries,stamp:digest(entries.map(e=>[targetId(e.scope),e.stamp]))};
    }

    /** Acquire in directory order; never hold a journal lock across UI or network I/O. */
    async commitOverview<T>(target:Destination,days:number,stamp:string,save:()=>Promise<T>,now:()=>number=Date.now):Promise<T> {
        const locks:OwnedFileLock[]=[];
        try {
            const impact=await this.overview(target,days,now());
            if(impact.stamp!==stamp) throw new CloudError('CONFIG_CONFLICT');
            for(const {scope} of impact.entries) {
                const {dir}=await this.directory(scope,false);
                const lock=new OwnedFileLock(join(dir,'journal.lock'));
                try {await lock.acquire();} catch {throw new CloudError('CONFIG_CONFLICT');}
                locks.push(lock);
            }
            if((await this.overview(target,days,now())).stamp!==stamp) throw new CloudError('CONFIG_CONFLICT');
            for(const lock of locks) await lock.check();
            return await save();
        } finally {for(const lock of locks) await lock.release().catch(()=>{});}
    }
    async scanLock(s:Target):Promise<OwnedFileLock|undefined> {
        const {dir}=await this.directory(s,true);
        const lock=new OwnedFileLock(join(dir,'scan.lock'));
        try {await lock.acquire();return lock;} catch(e) {if(e instanceof LockOwnershipError)return;throw e;}
    }
    async occupied(s:Target,uploadId:string):Promise<boolean> {
        const {dir}=await this.directory(s,false);
        for (const name of await fs.readdir(dir)) {
            if(!name.startsWith(`use-${uploadId}-`))continue;
            if(!isId(name.slice(41)))return true;
            const lock=new OwnedFileLock(join(dir,name));
            try {await lock.acquire();await lock.release();} catch {return true;}
        }
        return false;
    }
    /** Each subscriber (not just the shared producer) must keep its own pin until HTTP completion. */
    async pin(s:Target,uploadId:string):Promise<OwnedFileLock> {
        if(!isId(uploadId))return unsafe();
        const {dir}=await this.directory(s,false);
        const lock=new OwnedFileLock(join(dir,`use-${uploadId}-${randomUUID()}`));
        await lock.acquire();return lock;
    }
    /** Only a matching generation may receive a new link. Unowned objects
     * never become deletion candidates by being used, even with an index row. */
    async cutoff(s:CleanupScope,hash:string,uploadId?:string):Promise<number> {
        const {rows}=await this.read(s);
        const row=rows.find(r=>r.uploadId===uploadId);
        if (!row) {
            if (rows.some(r=>r.sha256===hash && (r.state==='deleting' || r.state==='owned'))) return unsafe();
            return Infinity;
        }
        if (row.sha256!==hash || row.state!=='owned') return unsafe();
        return s.cleanupEnabled ? row.uploadedAtMs+s.retentionDays*DAY : Infinity;
    }
    async protect(s:CleanupScope,hash:string,uploadId:string|undefined,until:number):Promise<boolean> {
        if (!uploadId) return false;
        const row=(await this.read(s)).rows.find(r=>r.uploadId===uploadId);
        if (!row) return false;
        if (row.sha256!==hash || row.state!=='owned') return unsafe();
        if (s.cleanupEnabled && until>row.uploadedAtMs+s.retentionDays*DAY) throw new CloudError('RETENTION_EXPIRED');
        if (row.protectedUntilMs>=until) return true;
        await this.update(s,data=>{
            const current=data.rows.find(r=>r.uploadId===uploadId);
            if (!current || current.state!=='owned' || current.versionId!==row.versionId) return unsafe();
            current.protectedUntilMs=Math.max(until,current.protectedUntilMs);
        });
        return true;
    }
    /** A cache entry previously tracked by this host must still have its exact
     * receipt, even if another host has finished pruning a damaged index. */
    async usable(s:CleanupScope,hash:string,id:string|undefined,until:number,tracked:boolean):Promise<boolean> {
        const {rows}=await this.read(s);
        const row=rows.find(r=>r.uploadId===id);
        if(!row)return !tracked && !rows.some(r=>r.sha256===hash && r.state!=='conflict');
        return row.sha256===hash && row.state==='owned' && row.protectedUntilMs>=until &&
            (!s.cleanupEnabled || until<=row.uploadedAtMs+s.retentionDays*DAY);
    }
    async intent(s:Target,image:ScannedImage,uploadId:string,now:number):Promise<void> {
        const key=derivedKey(s,image);
        await this.update(s,data=>{
            data.rows.push({key,sha256:image.sha256,uploadId,mime:image.mime,size:image.bytes.length,
                uploadedAtMs:now,protectedUntilMs:0,state:'intent',attempts:0,retryAt:0});
        });
    }
    /** Cancellation after the server accepted a PUT may leave a private intent.
     * Do not adopt an existing object unless that prior random identity matches. */
    async recover(s:Target,info:ObjectInfo):Promise<void> {
        if (!info.uploadId) return;
        const row=(await this.read(s)).rows.find(r=>r.uploadId===info.uploadId);
        if(row?.state==='intent' && row.sha256===info.sha256) await this.settle(s,row.uploadId,info);
    }
    /** Only the exact random ID persisted before this PUT can become owned. A
     * conditional collision never converts a foreign object into a receipt. */
    async settle(s:Target,uploadId:string,info?:ObjectInfo):Promise<void> {
        await this.update(s,data=>{
            const row=data.rows.find(r=>r.uploadId===uploadId);
            if(!row || row.state!=='intent')return unsafe();
            if(!info || info.uploadId!==uploadId || !exactVersion(info.versionId) || !info.lastModifiedMs) {
                data.rows=data.rows.filter(r=>r!==row);return;
            }
            if(!matches(row,info)) {row.state='conflict';return;}
            row.versionId=info.versionId;row.uploadedAtMs=info.lastModifiedMs;row.state='owned';
        });
    }
}
