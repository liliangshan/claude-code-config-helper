/** @file Desktop-only, bounded submission evidence. No prompts, file paths or Webview handles are retained. */
import {createHash,randomUUID} from 'node:crypto';
import type {CliWriteObserver} from '../chat/cli/types';
import type {ChatQueue} from './queue';
import {requiresDirectQueueSend,type QueueRequest,type QueueMessage,type SubmissionState,type SubmissionTarget} from './protocol';

type Submit=Extract<QueueRequest,{type:'queue/submit'}>;
type Lookup=Extract<QueueRequest,{type:'queue/submissionStatus'}>;
type Reply=Extract<QueueMessage,{type:'queue/submissionState'}>;
const opaque=(value:unknown):value is string=>typeof value==='string' && /^[\w.:-]{1,128}$/.test(value);
const valid=(m:SubmissionTarget)=>opaque(m.queueId) && opaque(m.submissionId) && Number.isSafeInteger(m.draftRevision) && m.draftRevision>=0
    && (m.receiptKey===undefined || (opaque(m.receiptKey) && m.receiptKey.length>=16));
const validView=(m:{viewGeneration?:string})=>m.viewGeneration===undefined || opaque(m.viewGeneration);
const fields=new Set(['type','requestId','queueId','submissionId','draftRevision','receiptKey','viewGeneration']);
const lifetime=15*60*1000,capacity=512;

/** The random correlation key is kept by the originating VS Code page. Only a scoped
 * digest is retained in the private checkpoint; sibling presentations get neither. */
function proof(m:SubmissionTarget,area:string,view:string):string {
    return createHash('sha256').update(JSON.stringify([1,area,m.queueId,m.submissionId,m.draftRevision,m.receiptKey??view])).digest('hex');
}
export interface Submission {
    readonly owner:string;
    readonly direct:boolean;
    readonly view:string;
    readonly generation?:string;
    readonly fingerprint:string;
    state:SubmissionState;
    attempted:boolean;
    confirmed:boolean;
    updated:number;
}
export function observeSubmission(entry:Submission):CliWriteObserver {
    return phase=>{
        if(phase==='attempted')entry.attempted=true;
        if(phase==='confirmed' && entry.attempted)entry.confirmed=true;
    };
}

/** Runtime-local evidence. A processing entry is never evicted to admit a second writer. */
export class DesktopSubmissions {
    private readonly records=new Map<string,Submission>();
    private readonly views=new WeakMap<object,string>();
    viewId(view:object):string {
        let id=this.views.get(view);if(!id){id=randomUUID();this.views.set(view,id);}return id;
    }
    private trim():void {
        const now=Date.now();
        for(const [key,r] of this.records)if(r.state!=='processing' && now-r.updated>=lifetime)this.records.delete(key);
    }
    private key(m:SubmissionTarget):string{return JSON.stringify([m.queueId,m.submissionId]);}
    begin(m:Submit,area:string,view:string):{entry:Submission;duplicate:boolean}|undefined {
        this.trim();
        if(!valid(m) || !validView(m) || typeof m.text!=='string' || (m.attachments!==undefined && !Array.isArray(m.attachments)))return;
        const key=this.key(m),owner=proof(m,area,view),old=this.records.get(key);
        // Do not retain the draft. Identical transport redeliveries may only replay evidence.
        const fingerprint=createHash('sha256').update(JSON.stringify([m.text,m.attachments??[]])).digest('hex');
        if(old && (old.state!=='rejected' || m.receiptKey!==undefined)){
            if(old.owner!==owner || old.view!==view || old.fingerprint!==fingerprint || old.generation!==m.viewGeneration)return;
            return {entry:old,duplicate:true};
        }
        if(this.records.size>=capacity){
            const discard=[...this.records].find(([,record])=>record.state!=='processing');
            if(!discard)return;
            this.records.delete(discard[0]);
        }
        const entry:Submission={owner,direct:requiresDirectQueueSend(m),state:'processing',view,generation:m.viewGeneration,
            attempted:false,confirmed:false,updated:Date.now(),fingerprint};
        this.records.set(key,entry);return {entry,duplicate:false};
    }
    settle(entry:Submission,state:SubmissionState):void {
        if(entry.state!=='processing')return;
        entry.state=state;entry.updated=Date.now();
    }
    /** A written checkpoint means invoked, not confirmed. A duplicate without the pipe
     * evidence must never be reported as a failed command that is safe to retry. */
    finishDirect(entry:Submission,delivered:boolean):void {
        this.settle(entry,entry.confirmed?'written':entry.attempted || delivered?'unknown':'rejected');
    }
    /** Absence only proves refusal after the submitting operation has returned, on
     * the original healthy writer. A failed sync after rename is not a refusal. */
    async failed(entry:Submission,q:ChatQueue|undefined,id:string,live:()=>boolean):Promise<void>{
        if(entry.state!=='processing')return;
        if(entry.direct && entry.confirmed){this.settle(entry,'written');return;}
        if(q && live() && !entry.attempted){
            const disk=await q.readSubmission(id,live).catch(()=>undefined);
            if(disk && !disk.exists){this.settle(entry,'rejected');return;}
        }
        this.settle(entry,'unknown');
    }
    /** Read only an already attached writer. No miss, timeout or lock failure starts work. */
    async lookup(m:Lookup,area:string,view:string,q:ChatQueue|undefined,live:()=>boolean,
        ready:()=>boolean,reply:(message:Reply)=>void):Promise<void>{
        if(!live() || !q || view==='*' || q.id!==m.queueId || !valid(m) || !validView(m) || !opaque(m.requestId)
            || Object.keys(m).some(key=>!fields.has(key)))return;
        this.trim();
        const {queueId,submissionId,draftRevision,requestId,viewGeneration}=m;
        const owner=proof(m,area,view), record=this.records.get(this.key(m));
        // A main remount has a new renderer. The scoped proof, retained only in this
        // presentation's VS Code state, is required to reattach to an old submission.
        if(record && (record.owner!==owner || (record.view!==view && (area!=='main' || !m.receiptKey))
            || (!m.receiptKey && record.generation!==viewGeneration)))return;
        const send=(state:SubmissionState,version?:number,canStartNew=false)=>{
            if(!live())return;
            reply({type:'queue/submissionState',queueId,submissionId,draftRevision,requestId,state,
                ...(viewGeneration?{viewGeneration}:{}),...(version!==undefined?{version}:{}),...(canStartNew?{canStartNew:true}:{})});
        };
        // Never queue a read behind a held attachment copy or pipe callback.
        if(record?.state==='processing'){send('processing');return;}
        const disk=await q.readSubmission(submissionId,live).catch(()=>undefined);
        if(!live() || this.records.get(this.key(m))!==record)return;
        if(!disk){send('unknown');return;}
        if(disk.exists && disk.owner!==owner)return;
        if(disk.exists && !disk.direct && (record || m.receiptKey))send('saved',disk.version);
        else if(record?.state==='written' && disk.direct && record.confirmed)send('written',disk.version);
        else if(record?.state==='rejected' && (!disk.exists || (disk.direct && !record.attempted)))send('rejected',disk.version);
        else send('unknown',disk.version,disk.free && ready());
    }
}

/** Both adapters use the same delivery semantics. Never synthesize a positive receipt
 * for a duplicate direct command solely because it has a checkpoint. */
export function submissionReceipt(m:Submit,entry:Submission):Extract<QueueMessage,{type:'queue/receipt'}>|undefined {
    if(entry.state==='processing')return;
    return {type:'queue/receipt',queueId:m.queueId,submissionId:m.submissionId,draftRevision:m.draftRevision,
        ...(m.receiptKey?{receiptKey:m.receiptKey}:{}),kind:entry.direct?'written':'saved',accepted:entry.state==='saved'||entry.state==='written',
        ...(entry.state==='unknown'?{state:'unknown' as const}:{}),...(m.viewGeneration?{viewGeneration:m.viewGeneration}:{})};
}
