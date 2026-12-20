/** Host-owned display ledger. Never insert a result into ChatMessage[], native history or a CLI prompt. */
import {randomUUID} from 'node:crypto';
import {digest,isId} from '../cloudStorage/config';
import {objectAddress} from '../cloudStorage/providers/address';
import {checkAddress} from '../cloudStorage/providers/transport';
import type {ChatMessage,ChatSegment} from '../chat/protocol';
import type {RemoteRuntime} from '../remoteWorkspace/registry';
import {FILE_TOOL} from './bridge';
import {fileAudience,fileGeneration,fileRemoteOwner} from './host';
import {fileHeaders} from './fileObject';
import {receiptScope,type FileCompletion,type FileTask} from './service';
import type {FileAuthorization} from './authorization';
import type {FileReceipt,FileReceipts,ReceiptScope} from './receipts';

export interface FileResult {
    version:1;
    status:'ready'|'uploaded_no_link'|'unknown'|'failed'|'verified'|'expired'|'unavailable';
    name:string;size:number;mime:string;access:'public'|'signed';expiresAt:number|null;url?:string;
}
export interface FileDisplay {
    id:string;createdAt:number;messageId:string;segmentId:string;requestId?:string;fileResult:FileResult;
}
export type FileFrame={type:'fileAssistant/results';view:string;rows:FileDisplay[]}
    |{type:'fileAssistant/copied';view:string;id:string;requestId:string;ok:boolean};
export type CopyFile={type:'fileAssistant/copy';view:string;id:string;requestId:string};
export interface Placement {messageId:string;segmentId:string;requestId?:string;callHash:string}
export function filePlacements(messageId:string,segments:readonly ChatSegment[]):Placement[] {
    return segments.flatMap(s=>{
        if (s.kind!=='tool' || s.thinking || s.tool?.name!==FILE_TOOL || !s.id) return [];
        const call=s.responseCallId || s.id.replace(/^tool:/,'');
        return call && call.length<=256 && (s.id===call || s.id==='tool:'+call)
            ? [{messageId,segmentId:s.id,requestId:s.requestId,callHash:digest([call])}] : [];
    });
}

/** No path, expiry, role or status from an editor checkpoint can mint a file result. */
export function resultId(row:FileReceipt) {return 'file-result-'+row.deliveryId;}
function checkedUrl(scope:ReceiptScope,row:FileReceipt,original?:string) {
    const expected=objectAddress(scope.grant.profile,row.object.key);
    const value=scope.grant.access==='public' ? expected.href : original;
    if (!value || value.length>4096 || /[\s\\<>"`#\p{Cc}]/u.test(value)) return;
    const parsed=new URL(value);
    checkAddress(parsed,expected);
    if (scope.grant.access==='signed' ? !parsed.search : !!parsed.search || (original!==undefined && value!==original)) return;
    return value;
}
interface VolatileLink {owner:string;revision:number;url:string;expires:number;epoch?:string;audienceEpoch?:string}
interface ResultOptions {
    now?:()=>number;
    remote?:(runtime:RemoteRuntime)=>FileTask['remote'];
}
type Area=FileTask['area'];
type Context={runtime:RemoteRuntime;area:Area;conversationId:string;generation:string;target:string;sid?:string;cwd:string;remote?:FileTask['remote']};
export type ResultList={rows:FileDisplay[];current():boolean;record():Promise<void>};
const empty=():ResultList=>({rows:[],current:()=>false,record:async()=>{}});

/** The existing atomic terminal row doubles as a durable outbox. Only temporary URLs need an in-memory overlay. */
export class FileResults {
    private readonly links=new Map<string,VolatileLink>();
    private readonly recording=new Map<string,Promise<void>>();
    private readonly subscribers=new Set<(callHash?:string)=>void>();
    private readonly now:()=>number;
    private readonly remote:NonNullable<ResultOptions['remote']>;
    private closed=false;
    private timer?:NodeJS.Timeout;
    constructor(private readonly receipts:FileReceipts,private readonly auth:Pick<FileAuthorization,'captureFileGrant'>,options:ResultOptions={}) {
        this.now=options.now ?? Date.now;this.remote=options.remote ?? fileRemoteOwner;
    }
    dispose(){this.closed=true;clearTimeout(this.timer);this.links.clear();this.refresh();this.subscribers.clear();}
    watch(listener:(callHash?:string)=>void){this.subscribers.add(listener);return ()=>{this.subscribers.delete(listener);};}
    refresh(callHash?:string){for (const listener of this.subscribers) try {listener(callHash);} catch { /* One closed presentation cannot block others. */ }}
    private prune() {
        clearTimeout(this.timer);
        const now=this.now();let next=Infinity;
        for (const [id,entry] of this.links) {
            if (entry.expires<=now) this.links.delete(id);
            else next=Math.min(next,entry.expires);
        }
        if (next<Infinity) {
            this.timer=setTimeout(()=>{this.prune();this.refresh();},Math.max(1,next-now));this.timer.unref();
        }
    }
    /** Called synchronously after the final pending checkpoint, before the tool can return to the CLI. */
    completed({type,scope,receipt:row,url,audienceEpoch}:FileCompletion,epoch?:string) {
        if (type!=='fileAssistant/completed' || this.closed || !row.callHash || !row.completedAt || row.delivery!=='pending') return;
        if (scope.grant.access==='signed' && row.phase==='ready' && row.expiresAt && row.expiresAt>this.now()) {
            const checked=checkedUrl(scope,row,url);
            if (checked) this.links.set(row.deliveryId,{owner:scope.owner,revision:scope.grant.grantRevision,url:checked,expires:row.expiresAt,epoch,audienceEpoch});
            this.prune();
        }
        this.refresh(row.callHash);
    }
    /** The connection's ephemeral proof never survives a reconnect. Public URLs can be rebuilt from a verified key. */
    disconnect() {
        for (const [id,entry] of this.links) if (entry.epoch) this.links.delete(id);
        this.prune();this.refresh();
    }
    private context(runtime:RemoteRuntime,area:Area):Context {
        return {runtime,area,conversationId:runtime.data.conversationId,cwd:runtime.localFileRoot?.() ?? runtime.data.cwd,generation:fileGeneration(runtime),
            target:runtime.remoteTarget(),sid:runtime.data.cliSessionId,remote:this.remote(runtime)};
    }
    private same(ctx:Context) {
        if (this.closed) return false;
        const other=this.context(ctx.runtime,ctx.area);
        return other.cwd===ctx.cwd && other.conversationId===ctx.conversationId && other.generation===ctx.generation && other.target===ctx.target && other.sid===ctx.sid
            && JSON.stringify(other.remote)===JSON.stringify(ctx.remote);
    }
    private display(scope:ReceiptScope,row:FileReceipt,place:Placement,epoch?:string):FileDisplay|undefined {
        const {grant}=scope;
        if (!row.completedAt || !row.delivery || !['ready','verified','uploaded_no_link','unknown','failed'].includes(row.phase)) return;
        const {name,size}=row.object;
        const {mime}=fileHeaders(grant.profile.prefix,row.object,grant.extensions);
        const result:FileResult={version:1,status:row.phase as FileResult['status'],name,size,mime,access:grant.access,expiresAt:row.expiresAt??null};
        if (result.status==='ready') {
            const entry=this.links.get(row.deliveryId);
            if (this.now()>=Math.min(row.distributeUntil,row.expiresAt??Infinity)) result.status='expired';
            else {
                const original=entry && entry.owner===scope.owner && entry.revision===grant.grantRevision && entry.epoch===epoch
                    && entry.expires===row.expiresAt ? entry.url : undefined;
                const url=checkedUrl(scope,row,original);
                if (url) result.url=url;else result.status='unavailable';
            }
        }
        return {id:resultId(row),createdAt:row.completedAt,messageId:place.messageId,segmentId:place.segmentId,requestId:place.requestId,fileResult:result};
    }
    private stamp(ctx:Context,grant:ReceiptScope['grant']) {
        if (!ctx.sid || !ctx.remote || ctx.target!==ctx.remote.target) return;
        return digest(['files-v1',fileAudience(ctx.remote),ctx.area,ctx.conversationId,ctx.generation,ctx.sid,grant.key,grant.grantRevision,grant.storageId,
            grant.profile.targetFingerprint,grant.profile.credentialRevision,grant.policyRevision,grant.access,grant.ttlMinutes]);
    }
    /** A routing generation is neither a bearer credential nor an instruction to share. */
    async channel(runtime:RemoteRuntime,area:Area,live:()=>boolean) {
        const ctx=this.context(runtime,area);
        if (!ctx.remote || !ctx.sid) return;
        const current=()=>live() && this.same(ctx);
        const grant=await this.auth.captureFileGrant(ctx.cwd,current);
        return grant && current() ? this.stamp(ctx,grant) : undefined;
    }
    /** The ACK identifies a committed snapshot; re-resolve authority instead of retaining its signed links in flight. */
    async synced(runtime:RemoteRuntime,area:Area,stamp:string,ids:readonly string[],live:()=>boolean) {
        const ctx=this.context(runtime,area),current=()=>live() && this.same(ctx);
        if (!ctx.remote || !ctx.sid || !ids.length || !current()) return;
        const grant=await this.auth.captureFileGrant(ctx.cwd,current);
        if (!grant || !current() || stamp!==this.stamp(ctx,grant)) return;
        const audience=fileAudience(ctx.remote);
        for (const remote of [undefined,ctx.remote]) {
            const scope=receiptScope(grant,{area,conversationId:runtime.data.conversationId,generation:ctx.generation,remote});
            for (const row of await this.receipts.read(scope)) {
                if (!row.delivery || row.delivery==='synced' || !ids.includes(resultId(row)) || row.sessionHash!==digest([ctx.sid]) || row.audience!==audience) continue;
                await this.recording.get(row.deliveryId);
                await grant.assertCurrent();
                if (!current()) return;
                const fresh=(await this.receipts.read(scope)).find(r=>r.deliveryId===row.deliveryId);
                if (fresh && fresh.delivery!=='synced' && current()) await this.receipts.save(scope,{...fresh,delivery:'synced'},fresh);
            }
        }
    }
    /** Join only call anchors present in the selected host page. Duplicate or missing witnesses are never guessed. */
    async list(runtime:RemoteRuntime,area:Area,places:readonly Placement[],live:()=>boolean,wireGrant?:string):Promise<ResultList> {
        if (this.closed || !places.length || !live()) return empty();
        const ctx=this.context(runtime,area);
        const current=()=>live() && this.same(ctx);
        const grant=await this.auth.captureFileGrant(ctx.cwd,current);
        if (!grant || !current() || (wireGrant!==undefined && wireGrant!==this.stamp(ctx,grant))) return empty();
        const audience=wireGrant && ctx.remote ? fileAudience(ctx.remote) : undefined;
        const byCall=new Map<string,Placement|undefined>();
        for (const p of places) byCall.set(p.callHash,byCall.has(p.callHash)?undefined:p);
        const matched=new Map<string,{row:FileReceipt;scope:ReceiptScope;place:Placement;epoch?:string}|undefined>();
        const session=ctx.sid ? digest([ctx.sid]) : undefined;
        for (const remote of ctx.remote ? [undefined,ctx.remote] : [undefined]) {
            const scope=receiptScope(grant,{area,conversationId:runtime.data.conversationId,generation:ctx.generation,remote});
            const rows=await this.receipts.read(scope);
            if (!current()) return empty();
            for (const row of rows) {
                if (!row.callHash || (row.sessionHash && row.sessionHash!==session)) continue;
                if (wireGrant!==undefined && (!audience || row.audience!==audience || !session || row.sessionHash!==session)) continue;
                const place=byCall.get(row.callHash);
                if (!place) continue;
                if (row.delivery) matched.set(row.callHash,matched.has(row.callHash)?undefined:{row,scope,place,epoch:remote?.epoch});
            }
        }
        await grant.assertCurrent();
        if (!current()) return empty();
        const matches=places.flatMap(p=>{const hit=matched.get(p.callHash);return hit ? [hit] : [];});
        // Resolve the ephemeral overlay *after* the last await, never across an expiry or disconnect.
        const rows=matches.flatMap(({scope,row,place,epoch})=>{
            const display=this.display(scope,row,place,epoch);
            if (!display) return [];
            if (audience && display.fileResult.access==='signed' && display.fileResult.status==='ready'
                && this.links.get(row.deliveryId)?.audienceEpoch!==ctx.remote?.epoch) {
                display.fileResult.status='unavailable';delete display.fileResult.url;
            }
            return [display];
        });
        const record=async()=>{
            for (const {row,scope} of matches) {
                if (!current() || row.delivery!=='pending') continue;
                // A failed CAS or lost renderer leaves the durable pending row for the next mount.
                let pending=this.recording.get(row.deliveryId);
                if (!pending) {
                    pending=this.receipts.save(scope,{...row,delivery:'recorded'},row).then(()=>{},()=>{})
                        .finally(()=>this.recording.delete(row.deliveryId));
                    this.recording.set(row.deliveryId,pending);
                }
                await pending;
            }
        };
        return {rows,current,record};
    }
}

export function hasFileCall(rows:readonly ChatMessage[],call:string):boolean {
    const hash=digest([call]);
    return placements(rows).filter(anchor=>anchor.callHash===hash).length===1;
}
export function placements(rows:readonly ChatMessage[]) {
    return rows.flatMap(row=>row.role==='assistant' ? filePlacements(row.id,row.segments) : []);
}

type SourceFrame={type:string;messages?:ChatMessage[];replacement?:ChatMessage[];message?:ChatMessage;
    id?:string;segments?:ChatSegment[];dropIds?:string[];direction?:string;error?:unknown};

/** One renderer, one visible set. Retain only identifiers, never a reference to message bodies or Webview URLs. */
export class FilePresentation {
    private readonly anchors=new Map<string,Placement[]>();
    private view=randomUUID();
    private revision=0;
    private stopped=false;
    private readonly release:()=>void;
    private showing=false;
    private busy=false;
    private dirty=false;
    private target='';
    private history?:WeakRef<ChatMessage[]>;
    constructor(private readonly results:FileResults,private readonly runtime:RemoteRuntime,private readonly area:Area,
        private readonly visible:(id:string)=>boolean,private readonly send:(frame:FileFrame)=>Promise<boolean>) {
        this.release=results.watch(hash=>{
            if (!hash || [...this.anchors.values()].some(group=>group.some(place=>place.callHash===hash))) this.schedule();
        });
    }
    dispose(){this.stopped=true;this.release();this.anchors.clear();this.history=undefined;}
    private current() {
        return !this.stopped && this.history?.deref()===this.runtime.data.messages && this.target===this.runtime.remoteTarget();
    }
    /** Synchronous and cheap on non-file stream patches. Never withhold or rewrite a CLI patch. */
    observe(frame:SourceFrame):string|undefined {
        const reset=frame.type==='session/init' || frame.type==='messages/truncate';
        if (reset) {
            this.history=new WeakRef(this.runtime.data.messages);this.target=this.runtime.remoteTarget();
            this.revision++;this.view=randomUUID();this.showing=false;
            if (frame.type==='session/init' || frame.replacement) this.anchors.clear();
        }
        if (!this.current()) return;
        let changed=reset;
        if (frame.type==='mainHistory/page' && !frame.error && (frame.direction==='latest' || frame.direction==='native')) {
            this.anchors.clear();changed=true;
        }
        if (reset || frame.type==='mainHistory/page' || frame.type==='message/append' || frame.type==='messages/dropHead') {
            // The host, not Webview data, selects the live transcript. Main paging has an ACKed screen + an offer.
            for (const id of this.anchors.keys()) if (!this.visible(id)) {this.anchors.delete(id);changed=true;}
            const rows=frame.messages ?? frame.replacement ?? (frame.message ? [frame.message]
                : frame.type==='messages/truncate' ? this.runtime.data.messages.filter(m=>this.visible(m.id)) : []);
            for (const row of rows) {
                const places=placements([row]);
                if (places.length) {this.anchors.set(row.id,places);changed=true;}
            }
        } else if (frame.type==='message/patch' && frame.id && frame.segments?.length) {
            const incoming=filePlacements(frame.id,frame.segments);
            if (!incoming.length) return;
            const retained=this.anchors.get(frame.id) ?? [];
            for (const place of incoming) if (!retained.some(p=>p.segmentId===place.segmentId && p.requestId===place.requestId)) retained.push(place);
            this.anchors.set(frame.id,retained);changed=true;
        }
        if (changed) this.schedule();
        return reset ? this.view : undefined;
    }
    private selected(){return [...this.anchors].flatMap(([id,items])=>this.visible(id)?items:[]);}
    private schedule() {
        if (!this.current() || (!this.anchors.size && !this.showing)) return;
        this.revision++;this.dirty=true;
        if (this.busy) return;
        this.busy=true;
        void this.flush().catch(()=>{}).finally(()=>{
            this.busy=false;
            if (this.dirty && this.current()) this.schedule();
        });
    }
    private async flush() {
        while (this.current() && this.dirty) {
            this.dirty=false;
            const version=this.revision,live=()=>this.current() && version===this.revision;
            const list=await this.results.list(this.runtime,this.area,this.selected(),live).catch(empty);
            if (!live()) continue;
            const rows=list.current()?list.rows:[];
            if (!this.showing && !rows.length) continue;
            if (!await this.send({type:'fileAssistant/results',view:this.view,rows}) || !live()) continue;
            this.showing=!!rows.length;
            if (this.showing && list.current()) await list.record();
        }
    }
    /** Resolve again at the clipboard boundary. No URL or path is accepted from the Webview. */
    async copy(request:CopyFile,write:(value:string)=>PromiseLike<void>) {
        if (!this.current() || request.view!==this.view || Object.keys(request).some(k=>!['type','view','id','requestId'].includes(k))
            || !isId(request.requestId) || typeof request.id!=='string'
            || !request.id.startsWith('file-result-') || !isId(request.id.slice('file-result-'.length))) return;
        const {id,requestId,view}=request;
        const revision=this.revision;
        const live=()=>this.current() && view===this.view && this.revision===revision;
        let ok=false;
        try {
            const list=await this.results.list(this.runtime,this.area,this.selected(),live);
            const row=list.rows.find(r=>r.id===id),file=row?.fileResult;
            if (row && file?.status==='ready' && file.url && (!file.expiresAt || file.expiresAt>Date.now())
                && this.visible(row.messageId) && list.current() && live()) {
                await write(file.url);ok=true;
            }
        } catch { /* No clipboard content or transport errors in logs. */ }
        if (!this.current() || view!==this.view) return;
        if (!ok) this.schedule();
        await this.send({type:'fileAssistant/copied',view,id,requestId,ok}).catch(()=>false);
    }
}
