/** Host-private file operation journal. No user prompts, paths, credentials, URLs or file data. */
import * as fs from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { digest, isDigest, isId, object, positive } from '../cloudStorage/config';
import { CloudError } from '../cloudStorage/errors';
import { safeDirectory, readImageConfigBytes } from '../imageTools/storage';
import { OwnedFileLock, LockOwnershipError } from '../sharedFiles/ownedFileLock';
import { replaceCheckpoint } from '../sharedFiles/checkpoint';
import { fileHeaders, type FileObject } from './fileObject';
import type { FileRequestScope } from './authorization';
import type { FileAction } from './intent';

export const receiptLifetime=7*86400000;
const maxRows=1024, maxBytes=2*1024*1024;
const phases=['prepared','put_started','verifying','stored','verified','ready','uploaded_no_link','unknown','failed'] as const;
export type Phase=typeof phases[number];
export interface FileReceipt {
    readonly task:string;
    readonly pathHash:string;
    readonly operationId:string;
    readonly deliveryId:string;
    readonly action:FileAction;
    readonly object:FileObject;
    readonly createdAt:number;
    readonly distributeUntil:number;
    readonly phase:Phase;
    readonly completedAt?:number;
    readonly expiresAt?:number;
    /** Stable insertion witnesses. Never persist a raw tool argument or a link. */
    readonly callHash?:string;
    readonly sessionHash?:string;
    /** Opaque identity of the remote audience present at the original user gesture. */
    readonly audience?:string;
    readonly delivery?:'pending'|'recorded'|'synced';
}
export interface ReceiptScope {
    /** Shared by local and remote submissions in this physical conversation. */
    readonly conversation:string;
    /** Includes the stable account and directory binding when remote. */
    readonly owner:string;
    readonly grant:FileRequestScope;
}

const invalid=():never=>{throw new CloudError('RECEIPT_INVALID');};
const fields=['task','pathHash','operationId','deliveryId','action','object','createdAt','distributeUntil','phase','completedAt','expiresAt','delivery','callHash','sessionHash','audience'];
const objectFields=['key','name','size','sha256','uploadId','versionId'];
const terminal=(phase:Phase)=>['verified','ready','uploaded_no_link','unknown','failed'].includes(phase);

/** No recovered fields can choose a destination, widen the lifetime or supply an arbitrary URL. */
function decodeRow(raw:unknown,scope:ReceiptScope):FileReceipt {
    if (!object(raw) || Object.keys(raw).some(k=>!fields.includes(k)) || !isDigest(raw.task) || !isDigest(raw.pathHash)
        || !isId(raw.operationId) || !isId(raw.deliveryId) || !['upload','resign','verify'].includes(String(raw.action))
        || typeof raw.phase!=='string' || !phases.includes(raw.phase as Phase) || !positive(raw.createdAt)
        || !positive(raw.distributeUntil) || raw.distributeUntil<=raw.createdAt || raw.distributeUntil>raw.createdAt+receiptLifetime
        || !object(raw.object) || Object.keys(raw.object).some(k=>!objectFields.includes(k))) return invalid();
    const row=raw as unknown as FileReceipt;
    if (typeof row.action!=='string' || (row.action==='upload')!==(row.deliveryId===row.operationId)) return invalid();
    if (row.callHash!==undefined && !isDigest(row.callHash)) return invalid();
    if (row.audience!==undefined && (!row.sessionHash || !isDigest(row.audience))) return invalid();
    if (row.sessionHash!==undefined && (!row.callHash || !isDigest(row.sessionHash))) return invalid();
    if (terminal(row.phase)) {
        if (!positive(row.completedAt) || row.completedAt<row.createdAt || !['pending','recorded','synced'].includes(row.delivery!)) return invalid();
    } else if (row.completedAt!==undefined || row.delivery!==undefined) return invalid();
    if (row.phase==='ready' && scope.grant.access==='signed') {
        if (!positive(row.expiresAt) || row.expiresAt>row.distributeUntil || row.expiresAt<=row.completedAt!) return invalid();
    } else if (row.expiresAt!==undefined) return invalid();
    try {fileHeaders(scope.grant.profile.prefix,row.object,scope.grant.extensions);} catch {return invalid();}
    return Object.freeze({...row,object:Object.freeze({...row.object})});
}

function target(scope:ReceiptScope) {
    const {grant:g}=scope;
    return digest([scope.owner,g.storageId,g.profile.targetFingerprint,g.profile.credentialRevision,g.grantRevision,g.policyRevision,g.access,g.ttlMinutes]);
}

/** A single-writer lease is private to one conversation; it never holds the global settings lock. */
export class FileReceipts {
    // Display acknowledgements can race the next turn. Only serialize short checkpoint commits, never cloud I/O.
    private readonly writes=new Map<string,Promise<void>>();
    constructor(private readonly home:string) {}

    private async location(scope:ReceiptScope,create=true) {
        if (!isAbsolute(this.home) || !isDigest(scope.owner) || !isDigest(scope.conversation)) return invalid();
        if (create) await fs.mkdir(this.home,{recursive:true,mode:0o700});
        const dir=await safeDirectory(this.home,['file-assistant',scope.conversation],create);
        const info=await fs.lstat(dir,{bigint:true});
        if (!info.ino || !info.isDirectory()) return invalid();
        return {dir,identity:`${info.dev}:${info.ino}`,file:join(dir,target(scope)+'.json')};
    }

    /** Serialize work for one physical conversation across windows. A second caller never waits or steals it. */
    async lease(scope:ReceiptScope) {
        try {
            const {dir,identity}=await this.location(scope);
            const lock=new OwnedFileLock(join(dir,'active.lock'));
            await lock.acquire();
            return {
                check:async()=>{
                    try {
                        await lock.check();
                        if ((await this.location(scope)).identity!==identity) return invalid();
                    } catch {return invalid();}
                },
                release:()=>lock.release()
            };
        } catch (error) {
            if (error instanceof LockOwnershipError) throw new CloudError('FILE_BUSY');
            return invalid();
        }
    }

    /** Another renderer may atomically record delivery during a read. Only retry a changed inode, never bad data. */
    private async snapshot(file:string,attempt=0):Promise<Buffer> {
        const stat=await fs.lstat(file);
        if (!stat.isFile() || stat.nlink!==1 || !stat.ino || !stat.size || stat.size>maxBytes) return invalid();
        try {
            const bytes=await readImageConfigBytes(file,stat.size);
            const after=await fs.lstat(file);
            if (after.ino===stat.ino && after.dev===stat.dev && after.nlink===1 && after.ctimeMs===stat.ctimeMs) return bytes;
        } catch { /* Never turn a failed read into an empty journal. */ }
        const at=await fs.lstat(file);
        if (attempt<2 && (at.dev!==stat.dev || at.ino!==stat.ino)) return this.snapshot(file,attempt+1);
        return invalid();
    }
    async read(scope:ReceiptScope):Promise<readonly FileReceipt[]> {
        try {
            const location=await this.location(scope,false).catch(error=>{if (error.code!=='ENOENT') throw error;});
            if (!location) return [];
            const {file,identity}=location;
            const present=await fs.lstat(file).catch(error=>{if (error.code!=='ENOENT') throw error;});
            if (!present) return [];
            const bytes=await this.snapshot(file);
            if ((await this.location(scope,false)).identity!==identity) return invalid();
            const data:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
            if (!object(data) || data.version!==1 || data.owner!==scope.owner || data.target!==target(scope)
                || !Array.isArray(data.rows) || data.rows.length>maxRows || Object.keys(data).length!==5
                || data.checksum!==digest([1,data.owner,data.target,data.rows])) return invalid();
            const rows=data.rows.map(raw=>decodeRow(raw,scope));
            if (new Set(rows.map(r=>r.task)).size!==rows.length || new Set(rows.map(r=>r.deliveryId)).size!==rows.length) return invalid();
            const originals=new Map<string,FileReceipt>();
            for (const row of rows) {
                if (row.action==='upload') {originals.set(row.operationId,row);continue;}
                const source=originals.get(row.operationId);
                if (!source || row.pathHash!==source.pathHash || row.distributeUntil!==source.distributeUntil
                    || row.createdAt<source.createdAt || source.object.key!==row.object.key || source.object.uploadId!==row.object.uploadId
                    || source.object.sha256!==row.object.sha256 || source.object.name!==row.object.name || source.object.size!==row.object.size
                    || (source.object.versionId && source.object.versionId!==row.object.versionId)) return invalid();
            }
            return rows;
        } catch {return invalid();}
    }

    /** Compare the prior row before every short atomic commit. Never hold this lock during a cloud request. */
    async save(scope:ReceiptScope,row:FileReceipt,previous?:FileReceipt):Promise<FileReceipt> {
        const key=scope.conversation;
        const before=this.writes.get(key) ?? Promise.resolve();
        const task=before.then(()=>this.commit(scope,row,previous));
        const settled=task.then(()=>{},()=>{});
        this.writes.set(key,settled);
        try {return await task;} finally {if (this.writes.get(key)===settled) this.writes.delete(key);}
    }
    private async commit(scope:ReceiptScope,row:FileReceipt,previous?:FileReceipt):Promise<FileReceipt> {
        const next=decodeRow(row,scope);
        let lock:OwnedFileLock|undefined;
        try {
            const {dir,identity,file}=await this.location(scope);
            lock=new OwnedFileLock(join(dir,'journal.lock'));
            await lock.acquire();
            const rows=[...await this.read(scope)];
            const index=rows.findIndex(r=>r.task===row.task);
            if (JSON.stringify(rows[index])!==JSON.stringify(previous)) throw new CloudError('FILE_BUSY');
            if (index===-1) rows.push(next);else rows[index]=next;
            const owner=scope.owner, destination=target(scope);
            const body=JSON.stringify({version:1,owner,target:destination,rows,checksum:digest([1,owner,destination,rows])});
            if (rows.length>maxRows || Buffer.byteLength(body)>maxBytes) throw new CloudError('LIMIT_EXCEEDED');
            await replaceCheckpoint(file,body,async()=>{
                await lock!.check();
                if ((await this.location(scope)).identity!==identity) return invalid();
            });
            return next;
        } catch (error) {
            if (error instanceof CloudError) throw error;
            if (error instanceof LockOwnershipError) throw new CloudError('FILE_BUSY');
            throw new CloudError('RECEIPT_SAVE_FAILED');
        } finally {await lock?.release().catch(()=>{});}
    }

    /** A random ID is minted only once for the original write, never by a recovery request. */
    prepare(task:string,pathHash:string,file:FileObject,now:number):FileReceipt {
        const operationId=randomUUID();
        return {task,pathHash,operationId,deliveryId:operationId,object:file,action:'upload',phase:'prepared',
            createdAt:now,distributeUntil:now+receiptLifetime};
    }
}
