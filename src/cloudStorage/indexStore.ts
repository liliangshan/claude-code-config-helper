/** @file Versioned workspace image hints. The index never supplies paths for file or cloud access. */
import * as fs from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import * as path from 'node:path';
import { TextDecoder } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { CheckpointChangedError, replaceCheckpoint } from '../sharedFiles/checkpoint';
import { OwnedFileLock, LockOwnershipError } from '../sharedFiles/ownedFileLock';
import { directoryKey, physicalDirectory } from '../sharedFiles/workspaceRoots';
import { digest, isDigest, isId, object, positive } from './config';
import { CloudError } from './errors';
import { IMAGE_LIMITS, type ScannedImage } from './scan';
import { MAX_PATHS, safeRelative } from './sourcePaths';
import type { CloudRequestScope } from './types';

export const INDEX_LIMITS = Object.freeze({ bytes:16*1024*1024, rows:10000, touchMs:600000 });
export type IndexScope = Pick<CloudRequestScope,'root'|'workspaceId'|'storageId'|'targetFingerprint'|'profile'|'assertCurrent'|'sourcePaths'>;
export type IndexImage = Pick<ScannedImage,'sha256'|'md5'|'mime'|'extension'|'bytes'>;
export interface ImageRecord {
    storageId:string;
    targetFingerprint:string;
    localPaths:string[];
    md5:string;
    sha256:string;
    size:number;
    mimeType:ScannedImage['mime'];
    objectKey:string;
    uploadedAt:string|null;
    lastUsedAt:string;
    /** Optional generation hint for compare-and-remove. Never delegation or proof of ownership. */
    uploadId?:string;
}
export interface Evidence { uploadedAt:number|null; uploadId?:string }
export interface ObjectLease {
    readonly key:string;
    readonly previous:Readonly<ImageRecord>|undefined;
    assertCurrent():Promise<void>;
    record(evidence:Evidence):Promise<void>;
}
const extensions = new Map<string,string>([['image/png','png'],['image/jpeg','jpg'],['image/webp','webp'],['image/gif','gif']]);
const fields = new Set(['storageId','targetFingerprint','localPaths','md5','sha256','size','mimeType','objectKey','uploadedAt','lastUsedAt','uploadId']);
const unsafe=():never=>{throw new CloudError('INDEX_UNSAFE');};
const busy=():never=>{throw new CloudError('INDEX_BUSY');};
const cancelled=():never=>{throw new CloudError('CLIENT_ABORTED');};
const missing=(e:unknown)=>(e as NodeJS.ErrnoException)?.code==='ENOENT';
const decoder=new TextDecoder('utf-8',{fatal:true});
const validPrefix=(s:string)=>s.length<=257 && s.endsWith('/') && s.slice(0,-1).split('/').every(part=>/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part));
function iso(value:unknown):value is string {
    if (typeof value!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return false;
    const ms=Date.parse(value);
    return positive(ms) && new Date(ms).toISOString() === (value.includes('.') ? value : value.slice(0,-1)+'.000Z');
}

/** Object addresses and lock names depend only on a live grant and verified image bytes. */
export function objectKey(scope:IndexScope,image:IndexImage):string {
    if (!isId(scope.workspaceId) || !isId(scope.storageId) || !isDigest(scope.targetFingerprint)
        || scope.profile.id!==scope.storageId || scope.profile.targetFingerprint!==scope.targetFingerprint
        || !validPrefix(scope.profile.prefix) || !isDigest(image.sha256) || !/^[a-f0-9]{32}$/.test(image.md5)
        || !Buffer.isBuffer(image.bytes) || !image.bytes.length || image.bytes.length>IMAGE_LIMITS.maxImageBytes
        || extensions.get(image.mime)!==image.extension) return unsafe();
    return `${scope.profile.prefix}${scope.workspaceId}/${image.sha256}.${image.extension}`;
}
export function objectIdentity(scope:IndexScope,sha256:string):string {
    return digest([scope.workspaceId,scope.targetFingerprint,sha256]);
}

/** Even historical targets must have a safe relative object key. Only the live target
 * can supply its exact prefix; a forged row never changes which key the caller uses. */
function parseRow(value:unknown,scope:IndexScope):ImageRecord {
    if (!object(value) || Object.keys(value).some(field=>!fields.has(field))
        || !isId(value.storageId) || !isDigest(value.targetFingerprint) || !isDigest(value.sha256)
        || typeof value.md5!=='string' || !/^[a-f0-9]{32}$/.test(value.md5) || !positive(value.size) || value.size>IMAGE_LIMITS.maxImageBytes
        || typeof value.mimeType!=='string' || !extensions.has(value.mimeType)
        || !Array.isArray(value.localPaths) || value.localPaths.length>MAX_PATHS || !value.localPaths.every(safeRelative)
        || new Set(value.localPaths).size!==value.localPaths.length || (value.uploadedAt!==null && !iso(value.uploadedAt))
        || !iso(value.lastUsedAt) || (value.uploadId!==undefined && !isId(value.uploadId))
        || typeof value.objectKey!=='string' || value.objectKey.length>1024) return unsafe();
    const key=value.objectKey.split('/');
    const leaf=key.pop(), workspace=key.pop(), prefix=key.join('/')+'/';
    if (!isId(workspace) || !validPrefix(prefix) || leaf!==`${value.sha256}.${extensions.get(value.mimeType)}`) return unsafe();
    if (value.targetFingerprint===scope.targetFingerprint && (scope.workspaceId!==workspace
        || value.storageId!==scope.storageId || prefix!==scope.profile.prefix)) return unsafe();
    return value as unknown as ImageRecord;
}

type Rows=Map<string,ImageRecord>;
function parseIndex(bytes:Buffer,scope:IndexScope):Rows {
    const value:unknown=JSON.parse(decoder.decode(bytes));
    if (!object(value) || Object.keys(value).length!==2 || value.version!==1 || !Array.isArray(value.images)
        || value.images.length>INDEX_LIMITS.rows) return unsafe();
    const rows:Rows=new Map();
    for (const raw of value.images) {
        const row=parseRow(raw,scope);
        const id=row.targetFingerprint+row.sha256;
        if (rows.has(id)) return unsafe();
        rows.set(id,row);
    }
    return rows;
}

/** Pin directory identities as well as real paths. A replacement at the same spelling
 * invalidates the request, even if the new directory is not a link. */
interface Directory { dir:string; identity:string }
const identity=(stat:BigIntStats)=>`${stat.dev}:${stat.ino}`;
const revision=(stat:BigIntStats)=>`${identity(stat)}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
async function directory(scope:IndexScope,create:boolean):Promise<Directory|undefined> {
    try {
        if (!path.isAbsolute(scope.root) || await physicalDirectory(scope.root)!==scope.root) return unsafe();
        let dir=scope.root;
        const ids:string[]=[];
        for (const part of ['', '.LLSOAI', 'cloud-storage']) {
            if (part) dir=path.join(dir,part);
            if (create && part) {
                try { await fs.mkdir(dir,{mode:0o700}); }
                catch (e) { if ((e as NodeJS.ErrnoException).code!=='EEXIST') throw e; }
            }
            const stat=await fs.lstat(dir,{bigint:true}).catch(e=>{
                if (!create && part && missing(e)) return undefined;
                throw e;
            });
            if (!stat) return undefined;
            if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino===0n || directoryKey(await fs.realpath(dir))!==dir) return unsafe();
            ids.push(identity(stat));
        }
        return {dir,identity:ids.join('/')};
    } catch (error) {
        if (error instanceof CloudError) throw error;
        if (create && ['EROFS','EACCES','EPERM','ENOSPC'].includes((error as NodeJS.ErrnoException).code??'')) {
            throw new CloudError('INDEX_SAVE_FAILED');
        }
        return unsafe();
    }
}

/** The index name is fixed. An existing unreadable, linked or oversize file is never
 * interpreted as an empty index, even if the caller intends to recreate one. */
async function fileStat(file:string):Promise<BigIntStats|undefined> {
    const stat=await fs.lstat(file,{bigint:true}).catch(e=>{if (missing(e)) return undefined;return unsafe();});
    if (!stat) return;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink!==1n || stat.ino===0n || stat.size>BigInt(INDEX_LIMITS.bytes)
        || stat.size===0n || directoryKey(await fs.realpath(file))!==file) return unsafe();
    return stat;
}

async function readRows(file:string,stat:BigIntStats,scope:IndexScope):Promise<Rows> {
    const handle=await fs.open(file,constants.O_RDONLY | (constants.O_NOFOLLOW??0) | (constants.O_NONBLOCK??0));
    try {
        const matches=(s:BigIntStats)=>s.isFile() && s.nlink===1n && revision(s)===revision(stat);
        if (!matches(await handle.stat({bigint:true}))) return unsafe();
        const bytes=Buffer.alloc(Number(stat.size));
        for (let offset=0;offset<bytes.length;) {
            const {bytesRead}=await handle.read(bytes,offset,bytes.length-offset,offset);
            if (!bytesRead) return unsafe();
            offset+=bytesRead;
        }
        const after=await fileStat(file);
        if (!after || !matches(after) || !matches(await handle.stat({bigint:true}))) return unsafe();
        return parseIndex(bytes,scope);
    } finally { await handle.close(); }
}

/** Serialize only validated records. Drop the oldest hints on growth, never cloud data.
 * Determine the byte budget in one pass, avoiding repeated 16 MiB serializations. */
function encode(rows:Rows,keep:string):string {
    const items=[...rows.entries()].sort(([a,x],[b,y])=>{
        if (a===keep) return -1;
        if (b===keep) return 1;
        return Date.parse(y.lastUsedAt)-Date.parse(x.lastUsedAt);
    });
    const start='{"version":1,"images":[', end=']}\n';
    const parts:string[]=[];
    let size=Buffer.byteLength(start+end);
    for (const [,item] of items) {
        if (parts.length>=INDEX_LIMITS.rows) break;
        const json=JSON.stringify(item);
        size+=Buffer.byteLength(json)+(parts.length?1:0);
        if (size>INDEX_LIMITS.bytes) break;
        parts.push(json);
    }
    if (!parts.length && rows.size) return unsafe();
    return start+parts.join(',')+end;
}

async function lockAt<T>(dir:Directory,name:string,check:()=>Promise<void>,signal:AbortSignal,
    timeoutMs:number,work:(assertHeld:()=>Promise<void>)=>Promise<T>):Promise<T> {
    const file=path.join(dir.dir,name);
    const deadline=performance.now()+timeoutMs;
    const lock=new OwnedFileLock(file);
    for (;;) {
        if (signal.aborted) return cancelled();
        await check();
        const stat=await fs.lstat(file).catch(e=>{if (missing(e)) return undefined;return unsafe();});
        if (stat && !stat.isDirectory()) return unsafe();
        try { await lock.acquire(); break; }
        catch (error) {
            if (!(error instanceof LockOwnershipError)) throw new CloudError('INDEX_SAVE_FAILED');
            const remaining=deadline-performance.now();
            if (remaining<=0) return busy();
            await delay(Math.min(remaining,20+Math.floor(Math.random()*30)),undefined,{signal}).catch(()=>cancelled());
        }
    }
    let live=true;
    const assertHeld=async()=>{
        if (!live) return busy();
        await check();
        if (signal.aborted) return cancelled();
        await lock.check().catch(()=>busy());
    };
    try { await assertHeld(); return await work(assertHeld); }
    finally {
        live=false;
        // OwnedFileLock never removes another acquisition's directory or marker.
        await lock.release().catch(()=>busy());
    }
}

/** Create a store for one immutable authorization scope. No filesystem work until the
 * first eligible image. Reuse the parsed map only while the complete file stamp matches. */
export class ImageIndexStore {
    private pinned?:Directory;
    private cache?:{stamp:string;rows:Rows};
    private readonly waitMs:number;
    constructor(readonly scope:IndexScope, private readonly now:()=>number=Date.now, waitMs=15000) {
        this.waitMs=Number.isFinite(waitMs) ? Math.max(0,Math.min(waitMs,30000)) : 15000;
    }

    private async guard(signal:AbortSignal):Promise<void> {
        if (signal.aborted) return cancelled();
        try { await this.scope.assertCurrent(); }
        catch { throw new CloudError('SCOPE_CHANGED'); }
        if (signal.aborted) return cancelled();
        if (this.pinned && (await directory(this.scope,false))?.identity!==this.pinned.identity) return unsafe();
    }

    private async load(file:string,fresh:boolean):Promise<{rows:Rows;stamp:string|undefined}> {
        try {
            const stat=await fileStat(file);
            if (!stat) { this.cache=undefined; return {rows:new Map(),stamp:undefined}; }
            const stamp=revision(stat);
            if (!fresh && this.cache?.stamp===stamp) return this.cache;
            const rows=await readRows(file,stat,this.scope);
            if (!fresh) this.cache={rows,stamp};
            return {rows,stamp};
        } catch { return unsafe(); }
    }

    /** A completed private generation may only prune its own hint. The original
     * image, other generations and the rest of the workspace are never touched. */
    async forgetGeneration(sha256:string,uploadId:string,signal:AbortSignal):Promise<void> {
        if (!isDigest(sha256) || !isId(uploadId)) return unsafe();
        const scope=this.scope,dir=await directory(scope,false);
        if (!dir) return;
        this.pinned=dir;
        const file=path.join(dir.dir,'images.json'),id=scope.targetFingerprint+sha256;
        await lockAt(dir,`object-${objectIdentity(scope,sha256)}.lock`,()=>this.guard(signal),signal,this.waitMs,async held=>{
            await lockAt(dir,'images.json.lock',held,signal,this.waitMs,async verify=>{
                const {rows,stamp}=await this.load(file,true);
                const row=rows.get(id);
                if (!row || row.uploadId!==uploadId || row.storageId!==scope.storageId) return;
                rows.delete(id);
                await replaceCheckpoint(file,encode(rows,''),async()=>{
                    await verify();
                    const stat=await fileStat(file);
                    if(!stat || revision(stat)!==stamp) return unsafe();
                });
                this.cache=undefined;
            });
        });
    }

    /** Hold a single digest lock across verification/creation. A short, separately
     * owned index lock protects the read and each merge, never the caller's network I/O. */
    async withObject<T>(image:IndexImage,signal:AbortSignal,work:(lease:ObjectLease)=>Promise<T>):Promise<T> {
        const scope=this.scope, key=objectKey(scope,image), id=scope.targetFingerprint+image.sha256;
        await this.guard(signal);
        const dir=this.pinned ?? await directory(scope,true);
        if (!dir || (this.pinned && this.pinned.identity!==dir.identity)) return unsafe();
        this.pinned=dir;
        const file=path.join(dir.dir,'images.json');
        const guard=()=>this.guard(signal);
        const select=(rows:Rows)=>{
            const row=rows.get(id);
            if (row && (row.objectKey!==key || row.md5!==image.md5 || row.size!==image.bytes.length
                || row.mimeType!==image.mime)) return unsafe();
            return row;
        };
        const name=`object-${objectIdentity(scope,image.sha256)}.lock`;
        return lockAt(dir,name,guard,signal,this.waitMs,async assertHeld=>{
            const indexLock=<R>(action:(verify:()=>Promise<void>)=>Promise<R>)=>
                lockAt(dir,'images.json.lock',assertHeld,signal,Math.min(3000,this.waitMs),action);
            const previous=await indexLock(async verify=>{
                const {rows}=await this.load(file,false);
                await verify();
                const row=select(rows);
                return row ? structuredClone(row) : undefined;
            });
            const record=async(evidence:Evidence)=>{
                await assertHeld();
                const now=this.now();
                if (!positive(now) || (evidence.uploadedAt!==null && !positive(evidence.uploadedAt))
                    || (evidence.uploadId!==undefined && !isId(evidence.uploadId))) return unsafe();
                const paths=[...new Set(scope.sourcePaths?.(image.sha256)??[])].filter(safeRelative).slice(-MAX_PATHS);
                const uploadedAt=evidence.uploadedAt===null ? null : new Date(evidence.uploadedAt).toISOString();
                if (previous && previous.uploadId===evidence.uploadId && previous.uploadedAt===uploadedAt
                    && paths.every(p=>previous.localPaths.includes(p)) && Date.parse(previous.lastUsedAt)<=now
                    && now-Date.parse(previous.lastUsedAt)<INDEX_LIMITS.touchMs) return;
                await indexLock(async verify=>{
                    const {rows,stamp}=await this.load(file,true);
                    const old=select(rows);
                    const localPaths=[...new Set([...(old?.localPaths??[]),...paths])].slice(-MAX_PATHS);
                    // An observed path describes its latest bytes, not a permanent alias for every revision.
                    if (paths.length) for (const [other,row] of rows) {
                        if (other!==id && row.sha256!==image.sha256) row.localPaths=row.localPaths.filter(p=>!paths.includes(p));
                    }
                    const next:ImageRecord={storageId:scope.storageId,targetFingerprint:scope.targetFingerprint,
                        localPaths,md5:image.md5,sha256:image.sha256,size:image.bytes.length,mimeType:image.mime,
                        objectKey:key,uploadedAt,lastUsedAt:new Date(now).toISOString(),uploadId:evidence.uploadId};
                    rows.set(id,parseRow(next,scope));
                    const text=encode(rows,id);
                    const beforePublish=async()=>{
                        await verify();
                        const current=await fileStat(file);
                        if ((current ? revision(current) : undefined)!==stamp) return unsafe();
                        if (signal.aborted) return cancelled();
                    };
                    await beforePublish();
                    try { await replaceCheckpoint(file,text,beforePublish); }
                    catch (error) {
                        if (error instanceof CheckpointChangedError) return unsafe();
                        if (error instanceof CloudError) throw error;
                        throw new CloudError('INDEX_SAVE_FAILED');
                    } finally { this.cache=undefined; }
                });
            };
            await assertHeld();
            const value=await work({key,previous,assertCurrent:assertHeld,record});
            await assertHeld();
            return value;
        });
    }
}
