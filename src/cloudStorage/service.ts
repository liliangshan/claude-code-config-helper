/** @file Prepare cloud images once per request; never dispatch or retry a model request. */
import { CloudError } from './errors';
import { RetentionStore, DAY, supported } from './retentionStore';
import type {OwnedFileLock} from '../sharedFiles/ownedFileLock';
import { PreparationDiagnostics, type DiagnosticSink } from './diagnostics';
import { ImageIndexStore, objectIdentity } from './indexStore';
import { ensureIndexedObject } from './objectStore';
import { createObjectStorage } from './providers/factory';
import type { ImageLimits, ScannedImage } from './scan';
import type { CloudRequestScope } from './types';
import { prepareImageRequest, type PreparedImages, type RequestBody } from './rewrite';
import { checkAbort, Inflight, type SharedOperation } from './inflight';
import { SignedUrlCache, signingSeconds, linkIdentity, systemClock, type CachedRead, type Clock } from './signedUrlCache';

export interface CloudImageOptions {
    clock?: Clock;
    createStorage?: typeof createObjectStorage;
    retention?:RetentionStore;
    diagnostic?: DiagnosticSink;
    /** Tests and callers may shorten but never extend the host's batch budget. */
    budgetMs?: number;
}

/** assertReady is also used after any archive wait. It must never issue a PUT or sign again. */
export type CloudPreparation = PreparedImages & {
    assertReady(): Promise<void>;
    release?():Promise<void>;
    /** Drop only the exact read grants used by this failed request. No I/O or model replay. */
    forgetReads?(): void;
};

const timeout = () => new CloudError('STORAGE_TIMEOUT');
const tooClose = () => new CloudError('LINK_TOO_CLOSE_TO_EXPIRY');
// A public URL has no signature expiry. Bound only the local metadata cache;
// the same unsigned URL is reused after revalidation, never made permanent in the journal.
const PUBLIC_RECHECK_SECONDS=3600;

/** Queue no more than three unique images per request. On failure the batch controller
 * detaches the remaining subscriptions without interrupting other requests. */
async function pool<T>(items: readonly T[], task: (item:T)=>Promise<void>): Promise<void> {
    let next=0;
    const worker=async()=>{
        while (next < items.length) await task(items[next++]);
    };
    await Promise.all(Array.from({length:Math.min(items.length,3)},worker));
}

/** One service per extension host, shared by the main, left and editor presentations. */
export class CloudImageService {
    private readonly cache: SignedUrlCache;
    private readonly flights = new Inflight<CachedRead>();
    private readonly clock: Clock;
    private readonly createStorage: typeof createObjectStorage;
    private readonly budgetMs: number;
    private readonly closed = new AbortController();

    private readonly retention?:RetentionStore;
    private readonly diagnostic?: DiagnosticSink;
    constructor(options: CloudImageOptions = {}) {
        this.retention=options.retention;
        this.diagnostic=options.diagnostic;
        this.clock=options.clock ?? systemClock;
        this.createStorage=options.createStorage ?? createObjectStorage;
        this.cache=new SignedUrlCache(this.clock);
        this.budgetMs=Number.isFinite(options.budgetMs) ? Math.min(30000,Math.max(1,options.budgetMs!)) : 30000;
    }

    /** No request or configuration change can transfer an old URL to another generation. */
    invalidateRoot(root: string): void {
        this.cache.forget(value=>value.root===root);
        this.flights.cancelWhere(scope=>scope.root===root);
    }
    invalidateProfile(id:string):void {
        this.cache.forget(value=>value.storageId===id);
        this.flights.cancelWhere(scope=>scope.storageId===id);
    }
    invalidateObject(scope:import('./types').CleanupScope,sha256:string,uploadId?:string):void {
        const object=objectIdentity(scope,sha256);
        this.cache.forget(value=>value.object===object && (!uploadId || value.uploadId===uploadId));
    }
    private readonly tracked=new WeakSet<CachedRead>();
    async dispose():Promise<void> {
        this.closed.abort();
        this.cache.clear();
        await this.flights.dispose();
    }

    private async read(scope:CloudRequestScope, image:ScannedImage, signal:AbortSignal, stats:PreparationDiagnostics):Promise<CachedRead> {
        const object=objectIdentity(scope,image.sha256);
        const key=linkIdentity(scope,object);
        return this.flights.join(key,scope,signal,work=>this.produce(scope,image,object,key,work,stats));
    }

    private async produce(scope:CloudRequestScope, image:ScannedImage, object:string, key:string,
        work:SharedOperation, stats:PreparationDiagnostics):Promise<CachedRead> {
        const store=this.retention;
        if (!store || !supported(scope.profile.kind)) return this.produceLocked(scope,image,object,key,work,stats);
        return store.withKey(scope,image.sha256,check=>this.produceLocked(scope,image,object,key,{
            ...work,assertCurrent:async()=>{await check();await work.assertCurrent();}
        },stats,store),work.signal);
    }

    private async produceLocked(scope:CloudRequestScope,image:ScannedImage,object:string,key:string,
        work:SharedOperation,stats:PreparationDiagnostics,retention?:RetentionStore):Promise<CachedRead> {
        // Share only immutable storage identity. The live guards and path evidence are
        // selected from the remaining subscribers, not from the first submitting CLI.
        const index=new ImageIndexStore({...scope,assertCurrent:work.assertCurrent,sourcePaths:work.sourcePaths},
            ()=>this.clock.now());
        return index.withObject(image,work.signal,async lease=>{
            const cached=this.cache.get(key);
            if (cached && lease.previous && cached.uploadId===lease.previous.uploadId && (!retention ||
                await retention.usable(scope,image.sha256,cached.uploadId,cached.expiresAtMs,this.tracked.has(cached)))) {
                // A rename or new local path is still meaningful on a network-free hit.
                await lease.record(cached);
                stats.hit();
                return cached;
            }
            const credentials=await work.credentials();
            await lease.assertCurrent();
            // Public links do not depend on a signed GET lifetime. Authentication
            // is still mandatory for the PUT and metadata checks.
            const publicRead=scope.profile.publicRead===true;
            const ttl=scope.profile.signedUrlTtlMinutes;
            if (!publicRead) signingSeconds(ttl,credentials,this.clock.now());
            const client=this.createStorage(scope.profile,credentials,{assertCurrent:lease.assertCurrent,timeoutMs:15000});
            try {
                const evidence=await ensureIndexedObject(lease,image,client,work.signal,()=>this.clock.now(),retention && {
                    intent:id=>retention.intent(scope,image,id,this.clock.now()),
                    settle:(id,info)=>retention.settle(scope,id,info),
                    recover:info=>retention.recover(scope,info)
                });
                stats.verified(evidence.state,evidence.indexSaved);
                await lease.assertCurrent();
                const cutoff=retention ? await retention.cutoff(scope,image.sha256,evidence.uploadId) : Infinity;
                const wall=this.clock.now(), tick=this.clock.elapsed();
                // Public addresses have no URL expiry. Use a finite local verification
                // window so stale objects can be rechecked and cleanup can still run.
                const lifetime=publicRead ? PUBLIC_RECHECK_SECONDS : signingSeconds(ttl,credentials,wall);
                const seconds=Math.min(lifetime,Math.floor((cutoff-wall)/1000));
                if (seconds<=300) throw new CloudError('RETENTION_EXPIRED');
                const until=wall+seconds*1000;
                const protectedRead=await retention?.protect(scope,image.sha256,evidence.uploadId,until);
                await lease.assertCurrent();
                if (publicRead && !client.publicUrl) throw new CloudError('UNSUPPORTED_TARGET');
                const read=publicRead
                    ? {url:await client.publicUrl!(lease.key,work.signal),issuedAtMs:wall,expiresAtMs:until}
                    : await client.signRead(lease.key,seconds,work.signal);
                if (read.expiresAtMs>cutoff) throw new CloudError('RETENTION_EXPIRED');
                if (protectedRead && read.expiresAtMs>until) {
                    await retention!.protect(scope,image.sha256,evidence.uploadId,read.expiresAtMs);
                }
                await lease.assertCurrent();
                checkAbort(work.signal);
                const entry=this.cache.save(key,object,scope,evidence,read,wall,tick,seconds);
                if (protectedRead) this.tracked.add(entry);
                if (!publicRead && evidence.state==='exists') stats.renew();
                return entry;
            } finally { client.dispose(); }
        });
    }

    /** The deadline belongs to this request, including preflight, queuing and lock waits.
     * A timed-out caller may fall back, but revoked or disconnected callers never send. */
    async prepare(scope:CloudRequestScope, input:RequestBody, caller:AbortSignal,
        limits?:Partial<ImageLimits>): Promise<CloudPreparation> {
        const start=this.clock.elapsed();
        const stats=new PreparationDiagnostics(scope.profile.kind,this.diagnostic);
        try {
            const result=await this.prepareBatch(scope,input,caller,start,stats,limits);
            stats.finish(this.clock.elapsed()-start,result);
            return result;
        } catch (error) {
            stats.finish(this.clock.elapsed()-start,undefined,error);
            throw error;
        }
    }

    private async prepareBatch(scope:CloudRequestScope, input:RequestBody, caller:AbortSignal,
        start:number, stats:PreparationDiagnostics, limits?:Partial<ImageLimits>): Promise<CloudPreparation> {
        const deadline=new AbortController();
        const timer=setTimeout(()=>deadline.abort(timeout()),this.budgetMs);
        const lifetime=AbortSignal.any([caller,this.closed.signal]);
        const batch=AbortSignal.any([lifetime,deadline.signal]);
        const reads=new Map<string,CachedRead>();
        const pins:OwnedFileLock[]=[];
        let handedOff=false;
        const release=async()=>{
            const held=pins.splice(0);
            await Promise.allSettled(held.map(lock=>lock.release()));
        };
        const retention=this.retention;
        const protectBatch=async()=>{
            if(!retention)return;
            for (const [hash,entry] of reads) {
                if (!this.tracked.has(entry) || !entry.uploadId) continue;
                const id=entry.uploadId;
                await retention.withKey(scope,hash,async check=>{
                    await check();budget();
                    if(!await retention.usable(scope,hash,id,entry.expiresAtMs,true)) throw new CloudError('RETENTION_EXPIRED');
                    pins.push(await retention.pin(scope,id));
                    await check();budget();
                },batch);
            }
        };
        const budget=()=>{
            checkAbort(lifetime);
            const elapsed=this.clock.elapsed()-start;
            if (elapsed<0 || elapsed>=this.budgetMs) deadline.abort(timeout());
            checkAbort(batch);
        };
        const current=async()=>{
            checkAbort(lifetime);
            try { await scope.assertCurrent(); }
            catch { throw new CloudError('SCOPE_CHANGED'); }
            checkAbort(lifetime);
        };
        const valid=()=>{
            for (const item of reads.values()) if (!this.cache.usable(item)) return false;
            return true;
        };
        const resolveUrls=async(images:readonly ScannedImage[])=>{
            stats.scanned(images);
            // Enforce the monotonic deadline before every operation, including the
            // single verification after an ambiguous PUT and any wait for a lease.
            const subscriber={...scope,assertCurrent:async()=>{
                budget();
                await current();
                budget();
            }};
            const acquire=async(image:ScannedImage)=>{
                budget();
                const value=await this.read(subscriber,image,batch,stats);
                budget();
                reads.set(image.sha256,value);
            };
            try {
                await pool(images,acquire);
                // A slow sibling can leave a previously usable cached link too close to expiry.
                // Recheck the whole set, with only one additional pass for those links.
                const stale=images.filter(image=>!this.cache.usable(reads.get(image.sha256)!));
                if (stale.length) await pool(stale,acquire);
                budget();
                if (!valid()) throw tooClose();
                await protectBatch();
                budget();
                return new Map([...reads].map(([hash,entry])=>[hash,entry.url]));
            } catch (error) {
                // Detach unfinished siblings, including the second pass. This does not
                // terminate a producer which is still serving another request.
                deadline.abort();
                throw error;
            }
        };
        try {
            const result=await prepareImageRequest(input,{
                onFailure:scope.profile.onFailure,limits,signal:lifetime,assertCurrent:current,resolveUrls
            });
            checkAbort(lifetime);
            if (result.mode!=='url') return {...result,assertReady:current};
            try {
                budget();
                if (!valid()) throw tooClose();
            } catch (error) {
                checkAbort(lifetime);
                if (scope.profile.onFailure!=='inline' || !(error instanceof CloudError)) throw error;
                await current();
                return {mode:'inline',body:input,reason:error.code,assertReady:current};
            }
            handedOff=true;
            return {...result,release,forgetReads:()=>{
                // Comparing entry identity protects a newer signature from late errors.
                const sent=new Set(reads.values());
                this.cache.forget(entry=>sent.has(entry));
            },assertReady:async()=>{
                await current();
                if(retention && pins.length) {
                    for(const pin of pins) await pin.check();
                    for (const [hash,entry] of reads) if(this.tracked.has(entry)
                        && !await retention.usable(scope,hash,entry.uploadId,entry.expiresAtMs,true)) throw new CloudError('RETENTION_EXPIRED');
                    await current();
                }
                if (!valid()) throw tooClose();
            }};
        } finally {
            clearTimeout(timer);
            deadline.abort();
            if(!handedOff) await release();
        }
    }
}
