/** @file Bind a verified object to one index row without retrying a completed write. */
import { randomUUID } from 'node:crypto';
import type { ScannedImage } from './scan';
import type { ObjectStorage, ObjectInfo } from './providers/contracts';
export interface CreationJournal {
    intent(uploadId:string):Promise<void>;
    settle(uploadId:string,info?:ObjectInfo):Promise<void>;
    recover(info:ObjectInfo):Promise<void>;
}
import { verifyObject } from './providers/storage';
import { CloudError } from './errors';
import { ImageIndexStore, type Evidence, type ObjectLease } from './indexStore';

export interface IndexedObject extends Evidence {
    key: string;
    state: 'created' | 'exists';
    indexSaved: boolean;
}

/** Only the re-derived key reaches the adapter. A cached path or hash is never a
 * substitute for remote metadata. Caller may sign while still holding the lease. */
export async function ensureIndexedObject(lease: ObjectLease, image: ScannedImage,
    storage: Pick<ObjectStorage,'inspect'|'putIfAbsent'>, signal: AbortSignal,
    now: () => number = Date.now, journal?:CreationJournal): Promise<IndexedObject> {
    const {key,previous}=lease;
    await lease.assertCurrent();
    let state: IndexedObject['state']='exists';
    let evidence: Evidence | undefined;
    if (previous) {
        const info=await storage.inspect(key,signal);
        await lease.assertCurrent();
        if (info.state==='present') {
            verifyObject(info,image);
            await journal?.recover(info);
            evidence={uploadId:info.uploadId, uploadedAt:info.lastModifiedMs ??
                (info.uploadId && previous.uploadId===info.uploadId && previous.uploadedAt ? Date.parse(previous.uploadedAt) : null)};
        }
    }
    if (!evidence) {
        const uploadId=randomUUID();
        let verified:ObjectInfo|undefined;
        await journal?.intent(uploadId);
        await lease.assertCurrent();
        try {
            state=await storage.putIfAbsent({key, uploadId, bytes:image.bytes, mime:image.mime, md5:image.md5, sha256:image.sha256},signal,info=>{verified=info;});
        } catch (error) {
            // A transport timeout can occur after all bytes were written. The adapter has
            // drained its request; use the remaining batch budget for exactly one HEAD.
            if (!(error instanceof CloudError) || error.code!=='PUT_UNKNOWN') throw error;
            await lease.assertCurrent();
            if (signal.aborted) throw new CloudError('CLIENT_ABORTED');
            const info=await storage.inspect(key,signal);
            await lease.assertCurrent();
            if (info.state==='missing') throw new CloudError('PUT_UNKNOWN');
            verifyObject(info,image);
            verified=info;
            state=info.uploadId===uploadId ? 'created' : 'exists';
            evidence={uploadId:info.uploadId,uploadedAt:info.lastModifiedMs ?? (state==='created'?now():null)};
        }
        await lease.assertCurrent();
        await journal?.settle(uploadId,state==='created'?verified:undefined);
        if (state==='exists' && verified) await journal?.recover(verified);
        // A matching object is not by itself proof that this process created it.
        evidence ??= verified ? {uploadId:verified.uploadId,uploadedAt:verified.lastModifiedMs??(state==='created'?now():null)}
            : state==='created' ? {uploadId, uploadedAt:now()} : {uploadedAt:null};
    }
    try { await lease.record(evidence); }
    catch (error) {
        if (!(error instanceof CloudError) || !['INDEX_SAVE_FAILED','INDEX_BUSY'].includes(error.code)) throw error;
        await lease.assertCurrent();
        return {key,state,...evidence,indexSaved:false};
    }
    return {key,state,...evidence,indexSaved:true};
}

/** Serializes the same image across windows without blocking network work on other keys. */
export function resolveIndexedObject(index: ImageIndexStore, image: ScannedImage,
    storage: Pick<ObjectStorage,'inspect'|'putIfAbsent'>, signal: AbortSignal): Promise<IndexedObject> {
    return index.withObject(image,signal,lease=>ensureIndexedObject(lease,image,storage,signal));
}
