/** Retention worker: only exact, verified versions from a host-private upload receipt. */
import {CloudError} from './errors';
import {ImageIndexStore} from './indexStore';
import {createObjectStorage} from './providers/factory';
import {exactVersion,type ObjectStorage,type DeleteCandidate} from './providers/contracts';
import {RetentionStore,derivedKey,expired,matches,supported,validDays,DAY,HOUR,type Receipt,type Report} from './retentionStore';
import type {CleanupScope} from './types';
import {setImmediate as yieldTurn} from 'node:timers/promises';

type Result='deleted'|'missing'|'deferred'|'failed';
export interface CleanupOptions {
    now?:()=>number;
    createStorage?:typeof createObjectStorage;
    invalidate?:(scope:CleanupScope,hash:string,uploadId:string)=>void;
}
const unsafe=():never=>{throw new CloudError('RETENTION_UNSAFE');};
const stop=():never=>{throw new CloudError('SCOPE_CHANGED');};
const delays=[HOUR,2*HOUR,4*HOUR,DAY];

/** Cross-host exclusion is per private target. Object work grabs the same private
 * lock as upload before touching the workspace. No index lock crosses the network. */
export class CleanupWorker {
    private readonly now:()=>number;
    constructor(readonly store:RetentionStore,private readonly options:CleanupOptions={}) {
        this.now=options.now??Date.now;
    }
    async scan(s:CleanupScope,signal:AbortSignal):Promise<Report|undefined> {
        if (!s.cleanupEnabled || !supported(s.profile.kind) || !validDays(s.retentionDays) || signal.aborted) return;
        await s.assertCurrent();
        const scan=await this.store.scanLock(s);
        if (!scan) return;
        try {
            const guard=async()=>{await scan.check();await s.assertCurrent();if(signal.aborted)stop();};
            await guard();
            const journal=await this.store.read(s),start=this.now(),previous=journal.report;
            if(previous && (previous.last>start || (previous.revision===s.cleanupRevision && (previous.paused || previous.next>start))))return previous;
            const report:Report={last:start,next:start+HOUR,revision:s.cleanupRevision,deleted:0,missing:0,deferred:0,failed:0};
            for(const row of journal.rows) {
                if(!['owned','intent','deleting'].includes(row.state))continue;
                const due=Math.max(row.uploadedAtMs+s.retentionDays*DAY,row.retryAt,row.protectedUntilMs);
                if(due>start) report.next=Math.min(report.next,due);
            }
            const rows=journal.rows.filter(r=>r.state!=='conflict' && (r.state==='done' || expired(r,s.retentionDays,start)))
                .sort((a,b)=>a.uploadedAtMs-b.uploadedAtMs);
            for(let offset=0;offset<rows.length && !report.paused;offset+=50) {
                await guard();
                let cursor=offset;
                const work=async()=>{
                    while(cursor<Math.min(rows.length,offset+50) && !report.paused) {
                        const item=rows[cursor++];
                        if(item.retryAt>this.now() || item.protectedUntilMs>this.now()) {report.deferred++;continue;}
                        try {
                            const status=await this.store.withKey(s,item.sha256,async check=>{
                                const live=async()=>{await check();await guard();if(report.paused)stop();};
                                return this.process(s,item,live,signal);
                            },signal,false);
                            if(status!=='settled') report[status]++;
                        } catch(e) {
                            if(signal.aborted)stop();
                            const code=e instanceof CloudError?e.code:'RETENTION_UNSAFE';
                            if(code==='SCOPE_CHANGED' || code==='CLIENT_ABORTED' || code==='GRANT_REVOKED') {
                                if(report.paused) {report.deferred++;return;}
                                return stop();
                            }
                            if(code==='INDEX_BUSY'){report.deferred++;continue;}
                            if(['ACCESS_DENIED','INVALID_CREDENTIALS','CREDENTIAL_EXPIRED','CLOCK_UNSAFE',
                                'UNSUPPORTED_TARGET','BUCKET_NOT_FOUND','REGION_MISMATCH'].includes(code)) report.paused=true;
                            if(code==='RETENTION_LOCKED' || code==='CLOCK_UNSAFE') report.deferred++;else report.failed++;
                            await this.store.update(s,data=>{
                                const row=data.rows.find(r=>r.uploadId===item.uploadId);
                                if(!row || row.state==='done')return;
                                if(code==='OBJECT_CONFLICT') row.state='conflict';
                                row.retryAt=this.now()+delays[Math.min(row.attempts++,3)];
                            },guard);
                        }
                    }
                };
                const results=await Promise.allSettled([work(),work()]);
                for (const result of results) if (result.status==='rejected') throw result.reason;
                await yieldTurn();
            }
            await guard();
            await this.store.update(s,data=>{data.report=report;},guard);
            return report;
        } finally {await scan.release();}
    }

    private async process(s:CleanupScope,item:Receipt,guard:()=>Promise<void>,signal:AbortSignal):Promise<Result|'settled'> {
        const {store}=this;
        const current=async()=>{
            await guard();
            const row=(await store.read(s)).rows.find(r=>r.uploadId===item.uploadId);
            if(!row || row.sha256!==item.sha256 || row.key!==derivedKey(s,item) || row.state==='conflict')return;
            return row;
        };
        const ready=async(row:Receipt)=>{
            const now=this.now();
            return expired(row,s.retentionDays,now) && row.retryAt<=now && row.protectedUntilMs<=now
                && !(await store.occupied(s,row.uploadId));
        };
        const finish=async(row:Receipt,result:Result):Promise<Result>=>{
            // Publish the tombstone before touching project-controlled state. All
            // hosts check the journal even when a signed link was in memory.
            if(row.state!=='done') await store.update(s,data=>{
                const found=data.rows.find(r=>r.uploadId===row.uploadId);
                if (!found || found.versionId!==row.versionId) return unsafe();
                if (!found.versionId) data.rows=data.rows.filter(r=>r!==found);
                else found.state='done';
            },guard);
            this.options.invalidate?.(s,row.sha256,row.uploadId);
            try {
                await new ImageIndexStore(s,this.now,100).forgetGeneration(row.sha256,row.uploadId,signal);
                await store.update(s,data=>{data.rows=data.rows.filter(r=>r.uploadId!==row.uploadId || r.state!=='done');},guard);
            } catch { /* A bad project index cannot turn a completed delete into a retry. */ }
            return result;
        };
        let row=await current();
        if(!row)return 'deferred';
        if(row.state==='done') {
            // Local-only retries must not count the same object as missing again.
            await finish(row,'deferred');return 'settled';
        }
        if(!await ready(row))return 'deferred';
        const secret=await s.credentials();await guard();
        const authorizeDelete=async(expected:DeleteCandidate)=>{
            const live=await current();
            if(!live || live.state!=='deleting' || live.uploadId!==expected.uploadId || live.versionId!==expected.versionId
                || live.key!==expected.key || !await ready(live))return stop();
            await guard();
        };
        const client:ObjectStorage=(this.options.createStorage??createObjectStorage)(s.profile,secret,
            {assertCurrent:guard,authorizeDelete,now:this.now});
        try {
            // No LIST. Never mistake a new generation at the old address for the old one.
            const info=await client.inspect(derivedKey(s,row),signal);
            await guard();
            if(info.state==='missing') {
                if(row.state==='intent')return finish(row,'missing');
                // A delete marker can hide a version. Do not report it gone based on a plain HEAD alone.
                if (!row.versionId || !client.inspectVersion) return unsafe();
                const old=await client.inspectVersion(row.key,row.versionId,signal);
                if(old.state==='missing') return finish(row,'missing');
                throw new CloudError('OBJECT_CONFLICT');
            }
            if (!matches(row,info)) throw new CloudError('OBJECT_CONFLICT');
            if(!info.serverMs || Math.abs(this.now()-info.serverMs)>300000) throw new CloudError('CLOCK_UNSAFE');
            if(row.state==='intent') {
                await store.settle(s,row.uploadId,info);
                row=await current();if(!row)return 'deferred';
            }
            if(!exactVersion(row.versionId) || !client.deleteOwned) return unsafe();
            if(!await ready(row) || !expired(row,s.retentionDays,info.serverMs) || row.protectedUntilMs>info.serverMs) return 'deferred';
            const expected:DeleteCandidate={key:derivedKey(s,row),sha256:row.sha256,mime:row.mime,size:row.size,
                versionId:row.versionId,uploadId:row.uploadId,uploadedAtMs:row.uploadedAtMs,
                notBeforeMs:Math.max(row.uploadedAtMs+s.retentionDays*DAY,row.protectedUntilMs)};
            await store.update(s,data=>{
                const found=data.rows.find(r=>r.uploadId===expected.uploadId);
                if(!found || !matches(found,info) || !['owned','deleting'].includes(found.state))return unsafe();
                found.state='deleting';
            },guard);
            await authorizeDelete(expected);
            const result=await client.deleteOwned(expected,signal);
            await guard();
            return await finish(row,result);
        } finally {client.dispose();}
    }
}
