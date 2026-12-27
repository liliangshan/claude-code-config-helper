/** @file One local task dispatcher per independent runtime, shared by all its presentations. */
import { cliOutcome, type ReplyProof } from '../chat/cli/replyEvidence';
import type { CliTurnResult } from '../chat/cli/cliAdapter';
import type { ChatComposerAttachment, ChatMessage } from '../chat/protocol';
import { captureFileInput,type FileInput } from '../fileAssistant/host';
import { ChatQueue, type Completion } from './queue';
import type { Dispatch, Outcome, QueueIdentity } from './model';
import { queueKey } from './model';
import { QueuePreparationError, desktopQueueView, modelResponseUpdate, requiresDirectQueueSend, type QueueMessage, type QueueRequest, type QueueView } from './protocol';
import { handleQueueAttachment } from './desktopAttachments';
import { QueueAttachmentError } from './attachments';
import { desktopRecovery, recoverDesktop, isResultRead, remoteQueueOperation, type RemoteQueueInput, type RemoteQueueContext } from './remote';
import { notifyRemoteChange, type RemoteRuntime } from '../remoteWorkspace/registry';
import { DesktopSubmissions, observeSubmission, submissionReceipt } from './submissions';
import type { CliWriteObserver } from '../chat/cli/types';
import { QueueLink } from './link';
import { captureHistory, historyPage, readQueueResult, replyQueueResult } from './historyHost';
import { readRemoteResults } from './remoteResults';
import { desktopQueueError, readDesktopQueue } from './legacyLock';

interface Hooks {
    runtime:RemoteRuntime;
    finalReply():string;
    historyArea(): 'parallel' | 'editor';
    /** Current workspace-private directory and host-owned conversation generation. */
    location(): {root:string; id:QueueIdentity} | undefined;
    /** Capture only the explicitly registered directory for this independent conversation. */
    desktopBinding?(): string | undefined;
    predecessor?():import('./queue').LegacyTurn|undefined;
    /** Only the runtime holding this exact grant can attest to an idle dispatch. */
    idleOutcome(grant:Dispatch):Outcome|undefined;
    recovery?():import('../chatRuntime/requestRecovery').RequestRecoveryController;
    forceTarget?(grant:Dispatch):string|undefined;
    forceNext?(grant:Dispatch):Promise<void>;
    /** Forget only the original logical dispatch after its durable stop. */
    settled(grant:Dispatch):void;
    ready(ownWrite:boolean):boolean;
    /** Resolve only a dormant task-flow timer or a pending retry of this runtime. */
    followUp?(id:string,grant?:Dispatch):{attempt:string;release:()=>void}|undefined;
    /** An explicit stop in progress is a temporary write gate, not an untracked predecessor. */
    stopping():boolean;
    send(grant:Dispatch,text:string,attachments?:ChatComposerAttachment[],observe?:CliWriteObserver,fileInput?:FileInput):Promise<void>;
    publish(snapshot:QueueView, editorFor:(item:string)=>string|undefined):void;
    reply(view:string,message:QueueMessage|{type:'toast';level:'warn';text:string}):void;
}
interface Slot { key:string; q:ChatQueue; link:QueueLink }

/** Never schedules from a Webview. One writer lease and one physical invocation for a claimed revision. */
export class IndependentQueue {
    private readonly submissions=new DesktopSubmissions();
    private slot?:Slot;
    private opening?:Promise<Slot>;
    private generation=0;
    private fenced=0;
    private closed=false;
    private atWrite=false;
    private pumping=false;
    private again=false;
    private active?:{slot:Slot;grant:Dispatch;invoked:boolean};
    /** Runtime owns readiness, target identity, the final stdin callback and presentation routing. */
    constructor(private readonly hooks:Hooks) {}
    /** Opaque process-local reservation used to arbitrate parallel remote/desktop inputs. */
    get execution():Dispatch|undefined {return this.active?.grant;}
    /** Compare against the current runtime generation, never an incoming Webview path. */
    private current(s:Slot):boolean { const l=this.hooks.location(); return !this.closed&&this.slot===s&&!!l&&queueKey(l.id)===s.key; }
    /** Open only after checking identity and acquiring disk ownership. A second window cannot take it over. */
    private async open():Promise<Slot> {
        if(this.closed||this.fenced) throw Error('会话正在切换，草稿已保留。');
        if(this.slot&&this.current(this.slot))return this.slot;
        if(this.opening)return this.opening;
        const l=this.hooks.location(), epoch=this.generation;
        if(!l)throw Error('没有可用的工作区私有存储，草稿已保留。');
        const open=async()=>{
            if(this.slot)await this.release();
            const key=queueKey(l.id);
            let s:Slot;
            const link=new QueueLink(this.hooks.runtime);
            const q=await ChatQueue.open(l.root,l.id,{isCurrent:()=>this.current(s),canWrite:()=>this.hooks.ready(this.atWrite),
                // Reviewing a recovered checkpoint must not displace an in-memory dispatch or a pending write.
                admissionBlocked:()=>this.fenced>0,
                stopping:this.hooks.stopping,
                canReview:()=>!this.active && !this.atWrite,
                followUp:item=>{
                    const a=this.active,id=item.execution?.id;
                    if (!id || this.atWrite || this.fenced || !this.current(s)) return;
                    if (item.state==='running' ? (!a || a.slot!==s || !a.invoked || a.grant.executionId!==id
                        || a.grant.continuationId!==item.execution?.continuationId) : !!a) return;
                    const wait=this.hooks.followUp?.(id,a?.grant);
                    if (!wait) return;
                    return {attempt:wait.attempt,release:()=>{
                        wait.release();
                        if(a && this.active===a){this.active=undefined;this.hooks.settled(a.grant);}
                    }};
                },
                recovery:this.hooks.recovery,
                predecessor:this.hooks.predecessor, changed:()=>{if(this.current(s)){this.publish(s);this.wake();}},
                captureFile:(text,binding)=>this.hooks.historyArea()==='parallel' ? captureFileInput(this.hooks.runtime,'parallel',text,binding) : undefined,
                desktopBinding:this.hooks.desktopBinding,
                captureHistory:()=>captureHistory(this.hooks.runtime.data.cwd, this.hooks.historyArea()),
                canDispatchRemote:link.allowed,confirmRemote:link.confirm,committed:link.committed,finalReply:this.hooks.finalReply});
            s={key,q,link}; this.slot=s;
            if(epoch!==this.generation||!this.current(s)){await this.release();throw Error('会话已改变');} return s;
        };
        this.opening=open();try{return await this.opening;}finally{this.opening=undefined;}
    }
    /** Reuse identical idle evidence for local and remote stop requests. */
    private idle(s:Slot,a=this.active){
        const generation=this.generation;
        return {
            session:()=>!this.fenced && generation===this.generation && this.current(s) ? this.hooks.runtime.data.cliSessionId : undefined,
            outcome:(id:string)=>a && a===this.active && a.slot===s && a.invoked && a.grant.executionId===id && this.current(s)
                ? this.hooks.idleOutcome(a.grant) : undefined,
            forceTarget:(id:string)=>a && a===this.active && a.slot===s && a.invoked && a.grant.executionId===id
                && !this.atWrite && !this.fenced && this.current(s) && this.hooks.forceNext ? this.hooks.forceTarget?.(a.grant) : undefined,
            forceNext:async (current:()=>boolean)=>{
                if(!a || !this.hooks.forceNext || !current())throw Error('STALE_TARGET');
                await this.hooks.forceNext(a.grant);
            },
            release:()=>{ if(a && this.active===a){this.active=undefined;this.hooks.settled(a.grant);} }
        };
    }
    /** Publish live work, retained failed text and the latest pause marker. Only its owner can edit an item. */
    private publish(s:Slot):void {
        if(!this.current(s))return;
        const v=s.q.snapshot();
        const editors=new Map(v.items.filter(i=>i.state==='editing').map(i=>[i.itemId,i.editor]));
        const idle=this.idle(s);
        const snapshot=desktopQueueView(v,idle.outcome,this.active?.grant,!!this.hooks.runtime.data.cliSessionId);
        const recovery=!this.hooks.runtime.remoteRunID?.() && desktopRecovery(s.q,v,idle);
        if(recovery)snapshot.recovery=recovery;
        this.hooks.publish(snapshot,item=>editors.get(item));
        notifyRemoteChange();
    }
    /** Route an authenticated remote operation through the existing independent dispatcher. */
    async receiveRemote(r:RemoteQueueInput,c:RemoteQueueContext,stop:(current:()=>boolean)=>Promise<void>,runId:()=>string) {
        if (isResultRead(r.op)) {
            const slot=this.slot, generation=this.generation;
            const current=()=>!!slot && !this.fenced && this.generation===generation && this.current(slot) && c.current();
            if (!slot || !current()) throw Error('STALE_TARGET');
            return readRemoteResults(slot.q,r,{...c,current},(target,valid)=>
                readQueueResult(slot.q,target,()=>this.hooks.runtime.data.cwd,valid));
        }
        const s=await this.open();
        if(this.fenced||!this.current(s)||!c.current())throw Error('STALE_TARGET');
        s.link.observe(c);
        const {dispatch,...response}=await remoteQueueOperation(s.q,r,c,stop,runId,()=>this.publish(s),this.idle(s));
        c.runAfterReply(()=>{
            if (!dispatch) return this.wake();
            void this.deliver(s,dispatch).then(async ok=>{
                if (!ok && dispatch.continuationId && await s.q.refuse(dispatch)) this.publish(s);
            }).catch(()=>{});
        });
        return response;
    }
    /** Restore pending receipts for this exact independent generation without showing its editor. */
    async boundQueue():Promise<ChatQueue>{return (await this.open()).q;}
    /** A paused or editing queue still owns its position ahead of legacy direct sends. */
    hasPending():boolean {return this.fenced>0 || (!!this.slot && this.current(this.slot) && this.slot.q.hasWork());}
    /** Reject delayed draft updates from an earlier queue without opening storage. */
    matches(id:string):boolean {return !this.fenced && !!this.slot && this.slot.key===id && this.current(this.slot);}
    /** Return the version of this conversation's live private queue without loading a history. */
    get version():number|undefined {return this.slot && this.current(this.slot) ? this.slot.q.version : undefined;}
    /** Handle only this runtime's view intent. Receipts go back to their own view, snapshots to all attached views. */
    async receive(m:QueueRequest,view:string,live:()=>boolean):Promise<void> {
        if (this.fenced && m.type === 'queue/read') return; // outermost release refreshes all presentations
        if (m.type === 'queue/result') {
            const slot = this.slot, generation = this.generation;
            const current = () => view !== '*' && live() && !this.closed && !this.fenced && generation === this.generation
                && slot === this.slot && (!slot || this.current(slot));
            return replyQueueResult(m, slot?.q, () => this.hooks.runtime.data.cwd, current,
                message => this.hooks.reply(view,message));
        }
        if (m.type === 'queue/history') {
            if (!live() || this.closed) return;
            return historyPage(m, () => this.hooks.runtime.data.cwd, message => {
                if (live() && !this.closed) this.hooks.reply(view, message);
            });
        }
        const area=view.startsWith('left:')?'left':'editor';
        const owner=this.slot, epoch=this.generation;
        const current=()=>view!=='*' && live() && !this.closed && !this.fenced && epoch===this.generation
            && owner===this.slot && !!owner && this.current(owner);
        if(m.type==='queue/submissionStatus'){
            return this.submissions.lookup(m,area,view,owner?.q,current,
                ()=>!this.active && !this.atWrite && !this.pumping && this.hooks.ready(false),
                state=>this.hooks.reply(view,state));
        }
        const record=m.type==='queue/submit' && view!=='*' && live() ? this.submissions.begin(m,area,view) : undefined;
        let admitted=false;
        const receipt=()=>{
            if(!record || m.type!=='queue/submit' || !live() || this.closed || epoch!==this.generation || (owner && owner!==this.slot))return;
            const reply=submissionReceipt(m,record.entry);
            if(reply)this.hooks.reply(view,reply);
        };
        if(m.type==='queue/submit'){
            if(!record)return;
            if(record.duplicate){receipt();return;}
        }
        try{
            const location=m.type==='queue/read' && view!=='*' ? this.hooks.location() : undefined;
            const s=location
                ? await readDesktopQueue(()=>this.open(),()=>{
                    const next=this.hooks.location();
                    return live() && !this.closed && !this.fenced && epoch===this.generation && !this.slot && !this.active
                        && !!next && next.root===location.root && queueKey(next.id)===queueKey(location.id);
                })
                : await this.open();
            if(this.fenced||!live()||!this.current(s)||(m.type!=='queue/read'&&m.queueId!==s.key))throw Error('原会话已改变，草稿已保留。');
            if(m.type==='queue/submit'){
                const entry=record!.entry,directOnly=entry.direct;
                admitted=true;
                const {dispatch}=await s.q.submit(m.submissionId,m.text,directOnly,directOnly?[]:m.attachments,undefined,current,entry.owner,area==='left');
                if(!directOnly){this.submissions.settle(entry,'saved');receipt();}
                this.publish(s);
                if(dispatch){
                    const ok=await this.deliver(s,dispatch,directOnly?m.attachments:undefined,directOnly?observeSubmission(entry):undefined);
                    if(directOnly){this.submissions.finishDirect(entry,ok);receipt();}
                }else if(directOnly){this.submissions.settle(entry,'unknown');receipt();}
            }else if(m.type==='queue/edit'){
                if(m.action==='save'&&typeof m.text==='string'&&requiresDirectQueueSend({text:m.text}))throw Error('斜杠命令只能在会话空闲时直接发送。');
                await s.q.edit(m.action,m.itemId,m.revision,view,m.text,m.attachments,undefined,current,area==='left');
            }else if(m.type==='queue/pick'||m.type==='queue/preview'){
                await handleQueueAttachment(s.q,m,view,()=>live()&&this.current(s),v=>this.hooks.reply(view,v));return;
            }else if(m.type==='queue/forceContinue'||m.type==='queue/forceNext'){
                const grant=await recoverDesktop(s.q,m,this.idle(s),current,()=>this.hooks.runtime.remoteRunID?.());
                if(grant){
                    this.publish(s);
                    if(!current() || !await this.deliver(s,grant))await s.q.refuse(grant);
                }
            }else if(m.type==='queue/continueItem'){
                // An independent runtime can be shared by two views; only the clicked session may continue.
                const sid=this.hooks.runtime.data.cliSessionId;
                const selected=()=>!!sid && current() && this.hooks.runtime.data.cliSessionId===sid;
                const grant=await s.q.continueUnknown(m,selected);
                this.publish(s);
                if(!selected() || !await this.deliver(s,grant))await s.q.refuse(grant);
            }else if(m.type==='queue/stopItem'||m.type==='queue/reviewStop'){
                if(!m.executionId)throw Error('QUEUE_CONFLICT');
                if(m.type==='queue/stopItem'){
                    const idle=this.idle(s);
                    await s.q.stopItem(m.itemId,m.revision,m.version,undefined,live,idle.outcome,m.executionId);
                    idle.release();
                }else await s.q.reviewUnknown({...m,hold:true,current:live});
            }else if(m.type==='queue/pause'||m.type==='queue/resume'){
                if(m.version!==s.q.snapshot().queueVersion)throw Error('队列已更新，请按当前状态操作。');
                if(m.type==='queue/pause')await s.q.pause('manual',{version:m.version,current:live});else await s.q.resume(m.version,m.acknowledgeUnknown);
            }
            this.publish(s);this.wake();
        }catch(error){
            if(m.type==='queue/submit' && record && record.entry.state==='processing'){
                if(!admitted && (this.fenced || (owner && owner.key!==m.queueId)))this.submissions.settle(record.entry,'rejected');
                else await this.submissions.failed(record.entry,owner?.q,m.submissionId,current);
                receipt();
            }
            if(!live() || this.closed || epoch!==this.generation)return;
            if(m.type==='queue/forceContinue'||m.type==='queue/forceNext')this.refreshActions();
            if(m.type==='queue/read')this.hooks.reply(view,{type:'queue/snapshot',snapshot:null});
            this.hooks.reply(view,{type:'toast',level:'warn',text:desktopQueueError(error)});
        }
    }
    /** Reserve the original runtime before any async preparation; pre-write failure and ambiguity are distinct. */
    private async deliver(s:Slot,grant:Dispatch,attachments?:ChatComposerAttachment[],observe?:CliWriteObserver):Promise<boolean>{
        if(!this.current(s) || !s.q.ownsClaim(grant))return false;
        if(!this.hooks.ready(false) && !this.active && !this.hooks.stopping()){
            if (await s.q.deferUnstarted(grant)) { this.publish(s);this.wake();return false; }
            if (!this.current(s) || !s.q.ownsClaim(grant)) return false;
        }
        const a={slot:s,grant,invoked:false};this.active=a;
        try {
            const saved = grant.attachments?.length ? await s.q.resolveDispatch(grant,true) : attachments;
            if (!this.current(s) || this.active !== a) return false;
            await this.hooks.send(grant,grant.text,saved,observe,s.q.takeFileInput(grant));
            if (!a.invoked) throw Error('任务未写入 CLI');
            return true;
        } catch (error) {
            if (this.active === a) {
                try {
                    const changed = a.invoked
                        ? await s.q.finish(grant,'unknown',grant.executionId)
                        : await s.q.refuse(grant);
                    if ((changed || error instanceof QueueAttachmentError) && this.current(s)) this.hooks.reply('*', {type:'toast',level:'warn',text:a.invoked
                        ? '发送结果待核对，队列已暂停，不会自动重发。'
                        : error instanceof QueueAttachmentError ? error.message
                        : error instanceof QueuePreparationError ? error.userMessage : '并行任务未写入 CLI，队列已暂停。请检查当前会话的 CLI 或模型配置。'});
                } finally { this.active=undefined; this.publish(s); }
            }
            return false;
        }
    }
    /** The callback invokes the actual stdin operation synchronously after the final owner and target checks. */
    async write(grant:Dispatch,invoke:()=>Promise<void>):Promise<void>{
        const a=this.active;if(!a||a.grant!==grant||!this.current(a.slot))throw Error('过期的发送');
        let pipe:Promise<void>|undefined;this.atWrite=true;
        try{const ok=await a.slot.q.write(grant,()=>{a.invoked=true;pipe=invoke();void pipe.catch(()=>{});return {runId:grant.executionId};});
            if(!ok)throw Error('队列已暂停');}finally{this.atWrite=false;}
        await pipe;this.publish(a.slot);
    }
    /** Bind only this runtime's actual write, not a message selected by a presentation. */
    /** Only the live grant may update its desktop clock; never publish or wake the queue here. */
    modelResponse(grant:Dispatch, at:number):void {
        const active=this.active;
        if (active?.grant !== grant || !active.invoked || this.fenced || this.closed || active.slot !== this.slot) return;
        const update=modelResponseUpdate(grant,at);
        if (update && this.current(active.slot)) this.hooks.reply('*',update);
    }
    trackAssistant(grant: Dispatch, message: ChatMessage, turn:symbol): void {
        const active = this.active;
        if (active?.grant === grant && active.invoked) active.slot.q.trackAssistant(grant.executionId, message, turn);
    }
    observeReply(grant:Dispatch,message:ChatMessage,turn:symbol,outcome:Outcome,proof?:ReplyProof):void {
        const a = this.active;
        if (a?.grant === grant && a.invoked && this.current(a.slot)) a.slot.q.observeReply(grant.executionId,message,turn,outcome,proof);
    }
    /** A late receipt can resolve an unknown in the original slot, never open a slot or dispatch. */
    async lateResult(result:CliTurnResult, segments:ChatMessage['segments'], current:(owner:ChatMessage)=>boolean):Promise<void> {
        const s=this.slot, status=cliOutcome(result);
        if (!s || !result.reply || status==='unknown' || this.fenced || this.active || !this.current(s)) return;
        if (await s.q.lateResult(result.reply,status,segments,owner=>!this.active && !this.fenced && this.current(s) && current(owner))) this.publish(s);
    }
    /** A captured logical execution, not the mutable current task, is required to advance the queue. */
    async finish(grant:Dispatch|undefined,outcome:Completion,hold=false):Promise<void>{
        const a=this.active;if(!a||a.grant!==grant||!a.invoked)return;
        if(await a.slot.q.finish(a.grant,outcome,a.grant.executionId,hold)&&this.active===a){this.active=undefined;this.publish(a.slot);this.wake();}
    }
    /** An idle timer can retain a written dispatch without changing its disk version. */
    refreshActions():void {
        const s=this.slot;
        if (s && !this.fenced && this.current(s) && (this.active || s.q.snapshot().pausedReason)) this.publish(s);
    }
    /** Coalesce readiness signals. The disk claim, not the signal, grants permission to write. */
    wake():void {
        const s=this.slot;if(!s||this.fenced||!this.current(s)||this.active||!this.hooks.ready(false))return;
        if(this.pumping){this.again=true;return;}
        const v=s.q.snapshot();if(v.pausedReason||v.activeItemId||v.items.find(i=>i.state==='waiting'||i.state==='editing')?.state!=='waiting')return;
        this.pumping=true;
        void s.q.claim().then(async g=>{this.publish(s);if(g)await this.deliver(s,g);}).catch(()=>{this.hooks.reply('*',{type:'toast',level:'warn',text:'队列未能安全写入，已停止自动派发。'});}).finally(()=>{this.pumping=false;if(this.again){this.again=false;this.wake();}});
    }
    /** Close the write gate synchronously before asking the CLI to stop. */
    stop():Promise<void>{const s=this.slot;return s?s.q.pause('stopped').then(()=>this.publish(s)):Promise.resolve();}
    /** A destroyed edit owner cannot silently unlock its old saved text for execution. */
    async detach(view:string):Promise<void>{const s=this.slot;if(!s)return;await s.q.detachEditor(view);this.publish(s);}
    /** No durable change until the runtime has validated a history or confirmed a reset. */
    fence():()=>Promise<boolean> {
        this.fenced++;
        this.generation++;
        let done:Promise<boolean>|undefined;
        const release=async()=>{
            try {
                const s=this.slot;
                if(s && !this.current(s))await this.release();
            } finally {this.fenced--;}
            return !this.fenced && !this.closed;
        };
        return ()=>done ??= release();
    }
    /** Switch cancellation is distinct from an explicit user stop, even for a shared editor. */
    async holdForSwitch(leaving:boolean):Promise<void> {
        await this.slot?.q.holdForSwitch(leaving);
    }
    /** Retain checkpoints and release only this runtime's writer. Interrupted writes restore as unknown. */
    private async release():Promise<void>{const s=this.slot;this.slot=undefined;this.active=undefined;if(s)await s.q.close();}
    /** Invalidate pending opens and reservations before closing the owning runtime. */
    async close():Promise<void>{this.closed=true;this.generation++;await this.opening?.catch(()=>{});await this.release();}
}
