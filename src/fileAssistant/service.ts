/** Single-file upload coordinator. The host admits a real user turn before exposing its one-file capability. */
import { randomUUID } from 'node:crypto';
import { digest, object, positive } from '../cloudStorage/config';
import { CloudError } from '../cloudStorage/errors';
import { createFileStorage, type FileStorageOptions } from '../cloudStorage/providers/fileStorage';
import type { FileAuthorization, FileRequestScope } from './authorization';
import { newFileObject, fileHeaders } from './fileObject';
import { fileAnswer, fileIntent, type Deliverable, type FileAction, type FileIntent } from './intent';
import { readSource, sharePath } from './source';
import { FileReceipts, type FileReceipt, type ReceiptScope } from './receipts';

/** Provided by the owning host at the original user submission, never decoded from MCP arguments. */
export interface FileTask {
    readonly cwd:string;
    readonly conversationId:string;
    readonly area:'main'|'parallel';
    readonly generation:string;
    readonly cliGeneration:string;
    readonly taskId:string;
    readonly revision:number;
    readonly executionId:string;
    readonly queueId?:string;
    readonly remote?:{
        account:string; computerId:string; binding:string; target:string; targetVersion:number; epoch:string;
    };
}
export interface FileSubmission {
    readonly source:'user';
    readonly text:string;
    readonly task:FileTask;
    /** Re-read the actual runtime and active dispatch, including the current remote binding. */
    current():FileTask|undefined;
    /** File paths and digests previously witnessed by this host in this conversation. */
    readonly outputs?:readonly Deliverable[];
    /** Host-only pointer to the preceding unresolved turn, never a boolean from the sender. */
    readonly clarificationOf?:FileTurn;
    /** Optional live, host-only proof captured before a user submission waited in the queue. */
    readonly pinned?:{key:string;revision:number};
    /** A notification only, after the host committed the outbox. Never a CLI continuation. */
    readonly notify?:()=>void;
}
export interface FileOutcome {
    status:'ready'|'verified'|'uploaded_no_link'|'unknown'|'failed';
    operationId?:string;
    deliveryId?:string;
    name?:string;
    size?:number;
    access?:'signed'|'public';
    /** Public URLs only. Signed addresses belong exclusively to the host display callback. */
    url?:string;
    expiresAt?:string|null;
    code?:string;
    completionNotification?:'automatic';
    pollingRequired?:false;
}
export type FileAnchor=Pick<FileReceipt,'callHash'|'sessionHash'|'audience'> & {audienceEpoch?:string};
export interface FileCompletion {
    readonly type:'fileAssistant/completed';
    readonly audienceEpoch?:string;
    scope:ReceiptScope;
    receipt:FileReceipt;
    mime:string;
    url?:string;
}
export interface FileTurn {
    readonly action:FileAction;
    readonly path?:string;
    permits(args:unknown):Promise<boolean>;
    invoke(args:unknown,signal:AbortSignal,anchor?:FileAnchor):Promise<FileOutcome>;
    cancel():void;
}
interface ServiceOptions {
    storage?:Pick<FileStorageOptions,'transport'|'timeoutMs'|'putTimeoutMs'>;
    now?:()=>number;
    completed?:(event:FileCompletion,epoch?:string)=>void;
}

const nonempty=(v:unknown)=>typeof v==='string' && !!v.trim() && v.length<=4096;
export type FileConversation=Pick<FileTask,'area'|'conversationId'|'generation'|'remote'>;

/** The journal is scoped to the stable conversation, not the short-lived process or connection. */
function conversationKeys(task:FileConversation) {
    const {remote}=task;
    const physical=digest([task.area,task.conversationId,task.generation]);
    const conversation=digest([physical,remote && [remote.account,remote.computerId,
        remote.binding,remote.target,remote.targetVersion]]);
    return {physical,conversation};
}
export function receiptScope(grant:FileRequestScope,task:FileConversation):ReceiptScope {
    const {physical,conversation}=conversationKeys(task);
    return Object.freeze({owner:digest([grant.key,conversation]),grant,conversation:digest([grant.key,physical])});
}

function identities(task:FileTask) {
    const remote=task.remote;
    if (!['main','parallel'].includes(task.area) || !positive(task.revision)
        || ![task.cwd,task.conversationId,task.generation,task.cliGeneration,task.taskId,task.executionId].every(nonempty)
        || (task.queueId!==undefined && !nonempty(task.queueId))
        || (remote!==undefined && (!remote || !positive(remote.targetVersion)
            || ![remote.account,remote.computerId,remote.binding,remote.target,remote.epoch].every(nonempty)))) {
        throw new CloudError('SCOPE_CHANGED');
    }
    const {physical,conversation}=conversationKeys(task);
    // A replacement CLI or a fresh attempt is not another user's instruction to PUT these bytes.
    const execution=digest([conversation,task.queueId,task.taskId,task.revision]);
    return {physical,conversation,execution,live:digest([execution,task.executionId,task.cwd,task.cliGeneration,remote?.epoch]),
        dialog:digest([conversation,task.cwd,task.cliGeneration,remote?.epoch])};
}

const failure=(error:unknown):FileOutcome=>({status:'failed',code:error instanceof CloudError ? error.code : 'STORAGE_UNAVAILABLE'});
const requireCurrent=(signal:AbortSignal)=>{if (signal.aborted) throw new CloudError('CLIENT_ABORTED');};
const maxBytes=40*1024*1024;

/** One service per extension host. No background replay or automatic uploads on activation. */
export class FileAssistantService {
    readonly receipts:FileReceipts;
    private readonly now:()=>number;
    private readonly closed=new AbortController();
    private readonly active=new Set<string>();
    private readonly questions=new WeakMap<FileTurn,{dialog:string;grant:number;key:string;until:number}>();
    private bytes=0;
    constructor(home:string,private readonly auth:Pick<FileAuthorization,'captureFileGrant'>,private readonly options:ServiceOptions={}) {
        this.receipts=new FileReceipts(home);
        this.now=options.now ?? Date.now;
    }
    dispose():void {this.closed.abort();}

    /** Untrusted input, stale executions and model-generated continuations cannot manufacture a turn. */
    async admit(submission:FileSubmission):Promise<FileTurn|undefined> {
        if (submission.source!=='user' || this.closed.signal.aborted) return;
        const expected=identities(submission.task);
        const prior=submission.clarificationOf;
        const question=prior && this.questions.get(prior);
        if (prior) this.questions.delete(prior);
        let intent=fileIntent(submission.text,submission.outputs);
        if (!intent && question && question.dialog===expected.dialog && this.now()<question.until) {
            const path=fileAnswer(submission.text);
            if (path) intent={action:'upload',path};
        }
        if (!intent) return;
        const stop=new AbortController();
        const current=()=>{
            if (stop.signal.aborted || this.closed.signal.aborted) return false;
            try {
                const task=submission.current();
                if (task && identities(task).live===expected.live) return true;
            } catch { /* A replaced owner is never trusted. */ }
            stop.abort();return false;
        };
        if (!current()) return;
        const grant=await this.auth.captureFileGrant(submission.task.cwd,current);
        if (!grant || !current()) return;
        if (submission.pinned && (submission.pinned.key!==grant.key || submission.pinned.revision!==grant.grantRevision)) return;
        if (question && (question.key!==grant.key || question.grant!==grant.grantRevision)) return;
        const scope=receiptScope(grant,submission.task);
        const task=digest([expected.execution,grant.grantRevision]);
        let pending:{path:string;result:Promise<FileOutcome>}|undefined;
        const invoke=async(args:unknown,signal:AbortSignal,anchor?:FileAnchor):Promise<FileOutcome>=>{
            try {
                requireCurrent(signal);
                if (!current()) throw new CloudError('SCOPE_CHANGED');
                if (!object(args) || Object.keys(args).length!==1 || !Object.prototype.hasOwnProperty.call(args,'file_path')) throw new CloudError('FILE_INVALID');
                const path=sharePath(args.file_path);
                if (intent.path && path!==intent.path) throw new CloudError('UPLOAD_INTENT_REQUIRED');
                if (!intent.path && intent.action==='upload') throw new CloudError('FILE_AMBIGUOUS');
                await grant.assertCurrent();
                requireCurrent(signal);
                if (pending && pending.path!==path) throw new CloudError('UPLOAD_INTENT_REQUIRED');
                const combined=AbortSignal.any([signal,stop.signal,this.closed.signal]);
                pending ??= {path,result:this.run(scope,task,intent,path,combined,anchor,event=>{
                    this.options.completed?.({...event,audienceEpoch:anchor?.audienceEpoch},submission.task.remote?.epoch);
                    submission.notify?.();
                })};
                const result=await pending.result;
                if (result.status==='ready') {
                    requireCurrent(combined);await grant.assertCurrent();
                    if (result.expiresAt && Date.parse(result.expiresAt)<=this.now()) throw new CloudError('RECEIPT_EXPIRED');
                }
                return {...result};
            } catch (error) {return failure(error);}
        };
        const permits=async(args:unknown)=>{
            if (!current() || !object(args) || Object.keys(args).length!==1 || !Object.prototype.hasOwnProperty.call(args,'file_path')) return false;
            const path=sharePath(args.file_path);
            if (intent.path ? path!==intent.path : intent.action==='upload') return false;
            await grant.assertCurrent();
            return current() && (!pending || pending.path===path);
        };
        const turn:FileTurn=Object.freeze({action:intent.action,path:intent.path,permits,invoke,cancel:()=>{
            this.questions.delete(turn);stop.abort();
        }});
        if (intent.action==='upload' && !intent.path) this.questions.set(turn,{
            dialog:expected.dialog,grant:grant.grantRevision,key:grant.key,until:this.now()+300000
        });
        return turn;
    }

    private async run(scope:ReceiptScope,task:string,intent:FileIntent,path:string,signal:AbortSignal,
        anchor:FileAnchor|undefined,completed:(event:FileCompletion)=>void):Promise<FileOutcome> {
        const {conversation:owner,grant}=scope;
        requireCurrent(signal);
        if (this.active.has(owner) || this.active.size>=2) throw new CloudError('FILE_BUSY');
        this.active.add(owner);
        let reserved=0, lease:Awaited<ReturnType<FileReceipts['lease']>>|undefined;
        const reserve=(size:number)=>{
            // The immutable local snapshot and D03's private wire copy may coexist.
            if (this.bytes+size*2>maxBytes) throw new CloudError('FILE_BUSY');
            reserved=size*2;this.bytes+=reserved;
        };
        try {
            await grant.assertCurrent();
            lease=await this.receipts.lease(scope);
            const check=async()=>{
                requireCurrent(signal);await lease!.check();await grant.assertCurrent();requireCurrent(signal);
            };
            await check();
            const rows=await this.receipts.read(scope);
            const pathHash=digest([path]);
            const existing=rows.find(r=>r.task===task);
            if (existing) {
                if (existing.pathHash!==pathHash || existing.action!==intent.action) throw new CloudError('UPLOAD_INTENT_REQUIRED');
                await check();
                return this.replay(existing,grant);
            }
            let row:FileReceipt;
            let source:Awaited<ReturnType<typeof readSource>>|undefined;
            if (intent.action==='upload') {
                source=await readSource(grant,path,signal,reserve);
                if (intent.sha256 && source.sha256!==intent.sha256) throw new CloudError('FILE_CHANGED');
                const file=newFileObject(grant.profile.prefix,source.name,source.bytes);
                row=this.receipts.prepare(task,pathHash,file,this.now());
            } else {
                // Only a new, explicit read request may recover. Do not consult the workspace at all.
                const candidates=rows.filter(r=>r.action==='upload' && !['prepared','failed'].includes(r.phase)
                    && (!intent.path || r.pathHash===pathHash));
                if (!candidates.length) throw new CloudError('RECEIPT_MISSING');
                if (candidates.length!==1) throw new CloudError('FILE_AMBIGUOUS');
                const prior=candidates[0];
                if (prior.pathHash!==pathHash) throw new CloudError('UPLOAD_INTENT_REQUIRED');
                if (prior.distributeUntil<=this.now()) throw new CloudError('RECEIPT_EXPIRED');
                row={task,pathHash,operationId:prior.operationId,deliveryId:randomUUID(),object:prior.object,
                    action:intent.action,phase:'verifying',createdAt:this.now(),distributeUntil:prior.distributeUntil};
            }
            await check();
            if (anchor?.callHash) row={...row,callHash:anchor.callHash,sessionHash:anchor.sessionHash,audience:anchor.audience};
            row=await this.receipts.save(scope,row);
            return await this.transfer(scope,row,source,check,signal,completed);
        } finally {
            await lease?.release().catch(()=>{});
            this.bytes-=reserved;this.active.delete(owner);
        }
    }

    private replay(row:FileReceipt,grant:FileRequestScope):FileOutcome {
        if (row.distributeUntil<=this.now()) throw new CloudError('RECEIPT_EXPIRED');
        const meta={operationId:row.operationId,deliveryId:row.deliveryId,name:row.object.name,size:row.object.size,access:grant.access};
        switch (row.phase) {
            case 'ready':
                if (row.expiresAt!==undefined && row.expiresAt<=this.now()) throw new CloudError('RECEIPT_EXPIRED');
                return {...meta,status:'ready',expiresAt:row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
                    completionNotification:'automatic',pollingRequired:false};
            case 'verified':return {...meta,status:'verified'};
            case 'failed':case 'prepared':return {...meta,status:'failed',code:'UPLOAD_NOT_COMPLETED'};
            case 'stored':case 'uploaded_no_link':return {...meta,status:'uploaded_no_link',code:'LINK_UNAVAILABLE'};
            default:return {...meta,status:'unknown',code:'PUT_UNKNOWN'};
        }
    }

    private async transfer(scope:ReceiptScope,initial:FileReceipt,source:Awaited<ReturnType<typeof readSource>>|undefined,
        check:()=>Promise<void>,signal:AbortSignal,completed:(event:FileCompletion)=>void):Promise<FileOutcome> {
        const {grant}=scope;
        let row=initial;
        const save=async(patch:Partial<FileReceipt>)=>{
            row=await this.receipts.save(scope,{...row,...patch},row);
        };
        const checked=async()=>{
            await check();
            if (this.now()>=row.distributeUntil) throw new CloudError('RECEIPT_EXPIRED');
        };
        const finish=async(status:FileOutcome['status'],url?:string,expiresAt?:number,code?:string):Promise<FileOutcome>=>{
            if (status==='ready' || status==='verified') await checked();
            await save({phase:status,completedAt:this.now(),delivery:'pending',expiresAt});
            await checked();
            const result=this.replay(row,grant);
            if (code) result.code=code;
            if (url && grant.access==='public') result.url=url;
            const {mime}=fileHeaders(grant.profile.prefix,row.object,grant.extensions);
            try {completed({type:'fileAssistant/completed',scope,receipt:row,mime,url});} catch { /* Durable pending result, never repeat a PUT. */ }
            return result;
        };
        const version=(versionId?:string)=>versionId ? {...row.object,versionId} : row.object;
        let stored=false;
        const markStored=async(versionId?:string)=>{
            await checked();
            await save({phase:'stored',object:version(versionId)});
            stored=true;
        };
        let client:Awaited<ReturnType<typeof createFileStorage>>|undefined;
        try {
            await checked();
            client=await createFileStorage({...grant,assertCurrent:checked},row.object,signal,{
                ...this.options.storage,
                beforePut:async()=>{
                    if (!source || row.phase!=='prepared') throw new CloudError('UPLOAD_INTENT_REQUIRED');
                    await checked();await source.assertFile();
                    await save({phase:'put_started'});
                    await source.assertFile();
                },
                afterPut:async versionId=>{await save({phase:'verifying',object:version(versionId)});},
                beforeLink:async info=>{if (!stored) await markStored(info.versionId);}
            });
            if (source) {
                try {
                    const written=await client.putIfAbsent(source.bytes,signal);
                    await markStored(written.info.versionId);
                } catch (error) {
                    if (!(error instanceof CloudError) || error.code!=='PUT_UNKNOWN' || row.phase!=='put_started') throw error;
                    // signRead/publicUrl already inspect this exact key. That is the sole recovery HEAD.
                    await checked();await save({phase:'verifying'});
                }
            }
            await checked();
            if (row.action==='verify') {
                const info=await client.inspect(signal);
                if (info.state!=='present') throw new CloudError('OBJECT_CONFLICT');
                await markStored(info.versionId);
                return await finish('verified');
            }
            if (grant.access==='public') return await finish('ready',await client.publicUrl(signal));
            const signed=await client.signRead(row.distributeUntil,signal);
            return await finish('ready',signed.url,signed.expiresAtMs);
        } catch (error) {
            const code=error instanceof CloudError ? error.code : 'STORAGE_UNAVAILABLE';
            const status=stored ? 'uploaded_no_link' : row.phase==='prepared' || code==='FILE_CHANGED' ? 'failed' : 'unknown';
            const fallback:FileOutcome={status,code,operationId:row.operationId,deliveryId:row.deliveryId};
            if (row.completedAt!==undefined) return fallback;
            try {return await finish(status,undefined,undefined,code);}
            catch {return fallback;}
        } finally {client?.dispose();}
    }
}
