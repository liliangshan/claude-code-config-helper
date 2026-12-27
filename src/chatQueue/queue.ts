/** @file Single-writer desktop queue. Only the runtime adapter supplies readiness, stdin and terminal evidence. */
import type { FileInput } from '../fileAssistant/host';
import { randomUUID } from 'node:crypto';
import { Binding, canContinueItem, Dispatch, nonempty, Outcome, PauseReason, QueueIdentity, QueueItem, queueKey, QueueSnapshot, RemoteQueueOwner, SubmissionReceipt } from './model';
import { attachmentRowId, bindAttachments, canBindAttachments, frozenFiles } from './attachmentProjection';
import { QueueStore } from './store';
import { appendBatchItem, recordBatchResult, updateBatchRow } from './batch';
import { QueueAttachmentError, type QueueAttachmentInput } from './attachments';
import type { ChatComposerAttachment, ChatMessage } from '../chat/protocol';
import { TaskReplies } from './taskReplies';
import type { ReplyProof } from '../chat/cli/replyEvidence';
import type { QueueEvent } from './model';
import { safeMailReply } from '../remoteWorkspace/mailReply';
import { normalizeHistory, type HistoryItem, type HistoryWriter } from './history';

/** Only a user stop confirmed by the owning runtime may advance like success. Its receipt is still cancelled. */
export type Completion = Outcome | 'stopped';

/** A live legacy send may release exactly the work queued behind its own verified result. */
export class LegacyTurn {
    private resolve!: (outcome: Completion) => void;
    readonly result = new Promise<Completion>(resolve => { this.resolve = resolve; });
    /** Promise settlement is one-shot, including cancellations and lost results. */
    finish(outcome: Completion): void { this.resolve(outcome); }
}

type Gate = {
    captureFile?(text:string,remoteBinding?:string):FileInput|undefined;
    predecessor?: () => LegacyTurn | undefined; changed?: () => void; isCurrent: () => boolean; canWrite: () => boolean;
    /** History validation blocks new work without invalidating an already admitted grant. */
    admissionBlocked?: () => boolean;
    /** A live stop blocks physical sends without turning newly submitted work into an orphan. */
    stopping?: () => boolean;
    canReview?: () => boolean; desktopBinding?: () => string | undefined;
    /** The original runtime may yield an idle slot or timer, never a live generation or a permission request. */
    followUp?: (item:QueueItem)=>{attempt:string; release:()=>void}|undefined;
    recovery?: () => import('../chatRuntime/requestRecovery').RequestRecoveryController;
    canDispatchRemote?: (owner: Pick<RemoteQueueOwner,'binding'>) => boolean;
    confirmRemote?:(binding:string)=>Promise<void>;
    committed?:(queue:ChatQueue,event:Omit<QueueEvent,'binding'>)=>void;
    finalReply?:()=>string;
    /** Optional workspace-local history is never dispatch evidence or part of a remote receipt. */
    captureHistory?:()=>HistoryWriter | undefined;
};
/** A remote review addresses the original dispatch, even after a restart without a live process. */
interface RemoteReview {
    itemId:string; revision:number; version:number; executionId:string; binding?:string; hold:boolean; current:()=>boolean;
}
type RemoteImages = { prepareImages?: () => Promise<readonly QueueAttachmentInput[]> };
type RemoteMutation = RemoteImages & { owner: RemoteQueueOwner; current: () => boolean };
type RemoteEdit = RemoteImages & {
    binding: string; current: () => boolean;
    /** Capture the original text only inside a successful, revision-checked desktop edit acquisition. */
    beginDesktop?: (text: string) => Promise<void>;
};
type Submission = { receipt: SubmissionReceipt; dispatch?: Dispatch };
type Change<T> = { changed: boolean; value: T; collect?: boolean; internal?:boolean; retryEnd?:(saved:boolean)=>void;
    continuation?:Continuation; handoff?:()=>boolean };

/** Pass a detached input manifest; runtime callers cannot modify the committed revision. */
function frozenDispatch(s: QueueSnapshot, item: QueueItem): Dispatch {
    const {id:executionId, continuationId} = item.execution!;
    const target = {queueId:s.queueId, executionId, itemId:item.itemId, revision:item.revision};
    // Never resolve or retransmit the original prompt or files for an explicit continuation.
    if (continuationId) return {...target, continuationId, text:'继续'};
    return {...target, text:item.text!, ...(item.attachments ? {attachments:structuredClone(item.attachments)} : {})};
}

/** Freeze the revision once; a receipt or subsequent snapshot is never itself permission to write. */
function bind(s: QueueSnapshot, item: QueueItem): Dispatch {
    item.execution = {id:randomUUID(), stage:'claimed'};
    item.state = 'dispatching';
    s.activeItemId = item.itemId;
    return frozenDispatch(s, item);
}

/** Keep both body and resource references for a known-unwritten corrupt attachment failure. */
function failAttachment(s: QueueSnapshot, item: QueueItem): void {
    item.state = 'failed'; item.failureReason = 'attachment-unavailable';
    s.activeItemId = null; s.pausedReason = 'failed';
}

/** Match terminal evidence to this generation and its one active execution, never the latest visible message. */
function active(s: QueueSnapshot, ref: Binding): QueueItem | undefined {
    if (ref.queueId !== s.queueId) return undefined;
    return s.items.find(i => i.itemId === s.activeItemId && i.execution?.id === ref.executionId
        && i.execution?.continuationId === ref.continuationId);
}

/** The original failure and any explicit hold are needed only until the new stdin write. */
type Continuation = {id:string; current:()=>boolean; hold:PauseReason|null; pauseAfterWrite?:true;
    failed?:{execution:NonNullable<QueueItem['execution']>; row:import('./model').DisplayBatchRow}};

/** Release a known-unwritten claim; a possibly invoked stdin write must never use this transition. */
function unclaim(s: QueueSnapshot, item: QueueItem, follow?:Continuation): void {
    if (item.execution?.continuationId) {
        if (follow?.id===item.execution.continuationId && follow.failed) {
            // No new terminal result: restore the old failed preview and its original receipt key.
            item.execution=follow.failed.execution;
            item.state='failed';s.activeItemId=null;s.pausedReason=follow.hold ?? 'failed';
            const rows=s.displayBatch?.rows, index=rows?.findIndex(row=>row.itemId===item.itemId);
            if (rows && index!==undefined && index>=0) rows[index]=follow.failed.row;
            return;
        }
        // A released workflow no longer owns a live lease. Never fabricate a running owner or replay its input.
        item.execution.stage = 'written'; item.state = 'unknown'; s.pausedReason = follow?.hold ?? 'unknown';
        return;
    }
    if (item.directOnly) { item.state = 'cancelled'; delete item.text; s.activeItemId = null; return; }
    item.state = 'waiting'; item.revision++;
    delete item.execution;
    s.activeItemId = null;
}

/** Capture a single logical transition, including preparation failures and recovery after host death.
 * Never derive an event from a later idle heartbeat, an edit or an old historical row. */
function recordResult(s:QueueSnapshot, item:QueueItem, reply?:()=>string):Omit<QueueEvent,'binding'>|undefined {
    if(!item.execution || !['succeeded','failed','cancelled','unknown'].includes(item.state))return;
    // The original review receipt is already durable (and may still await an ACK).
    if (item.state === 'unknown' && item.execution.continuationId) return;
    const status=item.state as Outcome;
    const event={itemId:item.itemId,executionId:item.execution.id,status,occurredAt:Date.now()};
    const binding=item.remote?.binding ?? item.desktopBinding;
    if(binding){
        const saved:QueueEvent={...event,binding,...(item.execution.receiptId ? {receiptId:item.execution.receiptId} : {})};
        if(reply && item.execution.stage==='written' && (status==='succeeded'||status==='failed')){
            try {const safe=safeMailReply(reply());if(safe.text){saved.result=safe.text;saved.truncated=safe.truncated;}}
            catch { /* Optional prose must never prevent a terminal checkpoint. */ }
        }
        (s.pendingResults??=[]).push(saved);
    }
    return event;
}

function advanceVersion(s: QueueSnapshot): void {
    s.queueVersion++;
    if (s.displayBatch) s.displayBatch.atVersion = s.queueVersion;
}

/** Host-owned FIFO for one immutable conversation identity. All state changes commit before resolving. */
export class ChatQueue {
    /** Never serialized. Only this instance's original user submission or explicit edit can grant a file turn. */
    private readonly fileInputs=new Map<string,{revision:number;input:FileInput}>();
    takeFileInput(grant:Dispatch):FileInput|undefined {
        const entry=this.fileInputs.get(grant.itemId);
        if (!entry || !this.ownsClaim(grant) || grant.continuationId) return;
        this.fileInputs.delete(grant.itemId);
        return entry.revision===grant.revision && entry.input.text===grant.text ? entry.input : undefined;
    }
    private serial: Promise<void> = Promise.resolve();
    private closing?: Promise<void>;
    private faulted = false;
    private pendingPauses = 0;
    private pendingSubmissions = 0;
    /** Reserve legacy direct-send admission while a new workspace model is being committed. */
    private pendingModelChanges = 0;
    private invoked?: string;
    /** A continuation cannot be reconstructed from a disk snapshot or a previous Webview. */
    private continuation?: Continuation;
    /** Kept in memory only; a restored unknown must not borrow an unrelated runtime's answer. */
    private history?: { id: string; writer: HistoryWriter; answers: TaskReplies };
    /** Only an inconclusive CLI result can be upgraded by a later result from the
     * same live send. Stops, switch holds and restored checkpoints do not opt in. */
    private admitted?: { id:string; turn:symbol; owner:WeakRef<ChatMessage>; inconclusive:boolean };

    /** The live writer supplies the exact assistant message at stdin admission, never a history scan. */
    public trackAssistant(executionId: string, message: ChatMessage, turn?:symbol): void {
        if (this.invoked !== executionId || message.role !== 'assistant') return;
        if (turn) this.admitted = {id:executionId,turn,owner:new WeakRef(message),inconclusive:false};
        if (this.history?.id !== executionId) return;
        try { this.history.answers.track(message,turn); } catch { /* History must not block the send. */ }
    }
    /** Not a transition. Only change() consumes this evidence, after the run and stage checks. */
    public observeReply(executionId:string, message:ChatMessage, turn:symbol, outcome:Outcome, proof?:ReplyProof):void {
        const admitted = this.admitted;
        if (this.invoked !== executionId || admitted?.id !== executionId || admitted.turn !== turn ||
            admitted.owner.deref() !== message || (proof && proof.turn !== turn)) return;
        admitted.inconclusive = outcome === 'unknown' && !!proof;
        if (this.history?.id !== executionId) return;
        try { this.history.answers.observe(message,turn,outcome,proof); } catch { /* Fail closed on optional text. */ }
    }

    /** Correct only a live, still-unreviewed CLI result. The previous writer lane
     * may still be committing unknown, so check the durable row inside change(). */
    public async lateResult(proof:ReplyProof, outcome:'failed'|'succeeded', segments:ChatMessage['segments'],
        current:(owner:ChatMessage)=>boolean):Promise<boolean> {
        const admitted = this.admitted;
        if (!admitted?.inconclusive || admitted.turn !== proof.turn || this.closing) return false;
        return this.change(s=>{
            const row = s.items.find(i=>i.itemId===s.activeItemId && i.execution?.id===admitted.id);
            const owner = admitted.owner.deref();
            if (!owner || !current(owner) || this.admitted !== admitted || !this.gate.isCurrent() ||
                !admitted.inconclusive || row?.state !== 'unknown' || row.execution?.stage !== 'written' ||
                row.execution.runId !== admitted.id || this.invoked !== admitted.id) return {changed:false,value:false};
            if (this.history?.id === admitted.id) {
                try { this.history.answers.observe(owner,admitted.turn,outcome,proof,segments); }
                catch { /* No optional answer can prevent a verified terminal commit. */ }
            }
            return this.settle(s,row,outcome,true);
        });
    }
    private predecessor?: LegacyTurn;

    /** The disk marker remains conservative on crashes; never clear manual, stopped or replaced holds. */
    private follow(turn: LegacyTurn): void {
        this.predecessor = turn;
        void turn.result.then(outcome => this.change(s => {
            if (this.predecessor !== turn || !this.gate.isCurrent() || this.closing) return {changed:false,value:false};
            this.predecessor = undefined;
            if (s.pausedReason !== 'untracked' || outcome === 'unknown') return {changed:false,value:false};
            s.pausedReason = outcome === 'succeeded' || outcome === 'stopped' ? null : outcome;
            return {changed:true,value:true};
        })).then(changed => { if (changed) this.gate.changed?.(); }).catch(() => { /* Closed or faulted: retain the on-disk hold. */ });
    }
    /** Instantiate only after establishing the writer lease and validating the checkpoint. */
    private constructor(private readonly store: QueueStore, private state: QueueSnapshot, private readonly gate: Gate) {}

    /** Open under the host's private storage. Recovery never interprets a missing runtime as success. */
    public static async open(privateStorage: string, identity: QueueIdentity, gate: Gate, requireCheckpoint = false): Promise<ChatQueue> {
        const store = new QueueStore(privateStorage, queueKey(identity));
        await store.acquire();
        try {
            const s = await store.read(requireCheckpoint);
            const recovered:Omit<QueueEvent,'binding'>[]=[];
            const live = s.items.some(i => ['waiting','editing','dispatching','running','unknown'].includes(i.state) && (i.state !== 'unknown' || s.activeItemId === i.itemId));
            // Older checkpoints may contain a late verified result with an orphaned review marker.
            const orphanedReview=s.pausedReason==='unknown' && !s.activeItemId;
            if (live || orphanedReview) {
                if(orphanedReview)s.pausedReason='manual';
                for (const i of s.items) {
                    if (i.state === 'editing') { i.state = 'waiting'; i.revision++; delete i.editor; }
                    if (i.state === 'dispatching' || i.state === 'running') {
                        i.state = 'unknown';
                        // Even if startup interrupted a follow-up, the original turn was written.
                        if (i.execution?.continuationId) i.execution.stage = 'written';
                        const event=recordResult(s,i);
                        if(event)recovered.push(event);
                    }
                }
                s.pausedReason = s.activeItemId ? 'unknown' : s.pausedReason ?? 'restarted';
                advanceVersion(s);
                await store.save(s);
            }
            // Sweep only after reading/validating a committed checkpoint. Corrupt checkpoints keep their resources.
            await store.collect(s).catch(() => {});
            const queue=new ChatQueue(store, s, gate);
            // Notify only on the first durable transition, never again when reopening an existing unknown.
            for(const event of recovered){
                try { gate.committed?.(queue,event); } catch { /* A view failure cannot undo recovery. */ }
            }
            return queue;
        } catch (error) { await store.release(); throw error; }
    }

    /** A selected queue must remain the exact locked checkpoint, including during selection. */
    public async checkWriter():Promise<void>{
        if(this.closing || this.faulted)throw Error('STALE_TARGET');
        await this.store.check();
    }
    /** Give views an isolated copy of the last committed version, including submission receipts. */
    public snapshot(): QueueSnapshot { return structuredClone(this.state); }
    /** Expose the committed version without cloning the checkpoint for a status heartbeat. */
    public get version(): number { return this.state.queueVersion; }

    /** Read only the oldest event authorized by this exact binding. */
    public nextResult(binding:string):QueueEvent|undefined {
        if(this.closing || this.faulted || !this.gate.isCurrent())return;
        return structuredClone(this.state.pendingResults?.find(e=>e.binding===binding));
    }
    /** Return the opaque queue identity without projecting task bodies. */
    public get id():string {return this.state.queueId;}

    /** Return only a detached locator for a committed result, never a work grant.
     * Reading a result must not open, publish, resume or claim anything. */
    public resultReference(batchId: string, itemId: string, prior = false) {
        const batch = this.state.displayBatch;
        if (this.closing || this.faulted || !this.gate.isCurrent()) return;
        // The desktop and legacy mobile routes may never resolve a previous batch.
        const rows = prior ? this.state.priorResults : batch && batch.id===batchId && batch.atVersion===this.state.queueVersion ? batch.rows : undefined;
        const row = rows?.find(r=>r.itemId === itemId);
        if (!row?.detailRef?.integrity || !row.resultPreview) return;
        const item = this.state.items.find(i=>i.itemId === itemId);
        if (!item || item.directOnly || item.execution?.stage !== 'written' || item.execution.id !== row.detailRef.executionId
            || (item.state !== 'succeeded' && item.state !== 'failed')) return;
        return {ref:{...row.detailRef,integrity:{...row.detailRef.integrity}}, status:item.state, preview:row.resultPreview} as const;
    }

    /** Silent metadata-only commit: an ACK must not invalidate a user's pending pause/edit click. */
    public ackResult(event:QueueEvent):Promise<void> {
        return this.change(s=>{
            const pending=s.pendingResults;
            const index=pending?.findIndex(e=>e.itemId===event.itemId && e.executionId===event.executionId && e.receiptId===event.receiptId && e.status===event.status && e.binding===event.binding);
            if(!pending || index===undefined || index<0)return {changed:false,value:undefined};
            pending.splice(index,1);if(!pending.length)delete s.pendingResults;
            return {changed:true,internal:true,value:undefined};
        });
    }

    /** Reserve the physical send path while a submission commits or confirmed work is pending. */
    public hasWork(): boolean {
        return this.faulted || this.pendingSubmissions > 0 || this.pendingModelChanges > 0 || !!this.state.activeItemId
            || this.state.items.some(i => i.state === 'waiting' || i.state === 'editing');
    }

    /** Read only the local receipt on the writer lane. Unlike a mutation, failure here must
     * never trigger resource collection, queue recovery, a publication or a dispatch. */
    public readSubmission(id:string,current:()=>boolean) {
        const read=this.serial.then(async()=>{
            const valid=()=>!this.closing && !this.faulted && this.gate.isCurrent() && current();
            if(!valid())throw Error('STALE_TARGET');
            await this.store.check();
            if(!valid())throw Error('STALE_TARGET');
            const s=this.state, item=s.items.find(row=>row.submissionId===id);
            return {version:s.queueVersion,exists:!!item,owner:item?.remote?undefined:item?.desktopReceipt,
                direct:!!item?.directOnly,free:!s.activeItemId && !s.pausedReason && !this.hasWork() && !this.pendingPauses};
        });
        this.serial=read.then(()=>{},()=>{});
        return read;
    }

    /** Read after earlier writes settle; a faulted checkpoint cannot confirm that a submission is absent. */
    public readCommitted(current: () => boolean): Promise<QueueSnapshot> {
        return this.change(s => {
            if (!this.gate.isCurrent() || !current()) throw Error('STALE_TARGET');
            return {changed:false,value:s};
        });
    }

    /** Serialize an explicitly selected model with queue submissions, without consuming or resuming any item.
     * A paused queue may be repaired, but may not bypass an active, uncertain or preparing execution. */
    public changeChatModel(version:number, current:()=>boolean, save:(check:()=>void)=>Promise<void>):Promise<void> {
        this.pendingModelChanges++;
        return this.change(async s => {
            const check = () => {
                if (!current() || !this.gate.isCurrent() || this.closing) throw Error('STALE_TARGET');
                if (s.queueVersion!==version) throw Error('QUEUE_CONFLICT');
                if (!this.canReview() || s.activeItemId || this.predecessor ||
                    (!s.pausedReason && s.items.some(i=>i.state==='waiting'||i.state==='editing'))) throw Error('BUSY');
            };
            check();
            await save(check);
            return {changed:false,value:undefined};
        }).finally(()=>{ this.pendingModelChanges--; });
    }

    /** Serialize mutation and disk publication. On ambiguous I/O, freeze this owner until explicit reopen. */
    private change<T>(fn: (s: QueueSnapshot) => Change<T> | Promise<Change<T>>): Promise<T> {
        if (this.closing) return Promise.reject(new Error('Queue is closing'));
        const run = this.serial.then(async () => {
            if (this.faulted) throw new Error('Queue storage unavailable; reopen to reconcile');
            try { await this.store.check(); } catch (error) { this.faulted = true; throw error; }
            const next = this.snapshot();
            let result: Change<T>;
            try { result = await fn(next); }
            catch (error) {
                // Preparation has not published anything: the last committed references are still authoritative.
                await this.store.collect(this.state).catch(() => {});
                throw error;
            }
            if (result.changed) {
                if (!result.internal) advanceVersion(next);
                // There is exactly one active item. Compare it by immutable offset, not by the visible row.
                const prior=this.state.items.find(i=>i.itemId===this.state.activeItemId);
                const row=prior && next.items[prior.sequence-1];
                const claimed = next.activeItemId && (result.continuation || next.activeItemId !== this.state.activeItemId)
                    ? next.items.find(item => item.itemId === next.activeItemId) : undefined;
                const restoredFailure=prior?.state==='dispatching' && row?.state==='failed' && this.continuation?.failed;
                const event=!restoredFailure && row && prior && row.state!==prior.state && row.execution?.id===prior.execution?.id
                    ? recordResult(next,row,row.state === 'failed' ? undefined : this.gate.finalReply) : undefined;
                // A failure receipt may carry a verified explanation, never the
                // conversation-wide fallback (which may be a progress update).
                const history = event && this.history?.id === event.executionId ? this.history : undefined;
                let record:HistoryItem|undefined;
                if (history && prior && event && event.status !== 'unknown') {
                    try {
                        // Only written turns own answers. Preparation failures may still
                        // have a history entry with no final result or detail reference.
                        const answers = row?.execution?.stage !== 'written' ? {result:''}
                            : result.handoff && event.status==='cancelled' ? history.answers.previewStop() : history.answers.finish(event.status);
                        if (event.status === 'failed' && answers.result) {
                            const receipt = next.pendingResults?.at(-1);
                            if (receipt?.executionId === event.executionId && receipt.status === 'failed') {
                                const safe = safeMailReply(answers.result);
                                if (safe.text) { receipt.result = safe.text; receipt.truncated = safe.truncated; }
                            }
                        }
                        record=normalizeHistory(history.writer.area,{status:event.status,completedAt:event.occurredAt,
                            task:prior.text ?? '',...answers,attachments:prior.attachments?.map(a=>a.name) ?? []});
                        recordBatchResult(next,prior,event,record,history.writer.rootKey);
                    } catch { /* Optional display text must not block the terminal commit. */ }
                }
                // A failed sync can follow a successful rename. Do not collect against either version until reopened.
                let staleHandoff=false;
                try {
                    await this.store.save(next);
                    // A timer may fire, the session may change, or a grant may be revoked during fsync.
                    // Keep the old runtime and checkpoint authoritative until the exact idle slot yields.
                    if (result.handoff && !result.handoff()) {
                        const restored=this.snapshot();
                        restored.queueVersion=next.queueVersion;
                        advanceVersion(restored);
                        await this.store.save(restored);
                        this.state=restored;
                        staleHandoff=true;
                    }
                } catch (error) { this.faulted = true; result.retryEnd?.(false); throw error; }
                if (staleHandoff) throw Error('STALE_TARGET');
                this.state = next;
                if (result.continuation) {
                    this.continuation = result.continuation;
                    this.invoked = undefined;
                    this.admitted = undefined;
                } else if (row?.state !== 'dispatching') this.continuation = undefined;
                // Never release a retry on failed I/O or before the corresponding queue decision is durable.
                result.retryEnd?.(true);
                if(event) {
                    try {this.gate.committed?.(this,event);} catch { /* Durable evidence remains pending. */ }
                }
                // The pre-commit row still has the submitted text and attachment names. Never use
                // current editor focus, the next queued input, or the last reply on a preparation error.
                try {
                    if (claimed?.execution && !claimed.directOnly && this.history?.id !== claimed.execution.id) {
                        const writer = this.gate.captureHistory?.();
                        if (writer) this.history = {id:claimed.execution.id, writer, answers:new TaskReplies()};
                    }
                    if (record && history && event) await history.writer.write(event.executionId,record);
                } catch { /* Optional history must not fault the durable queue or replay stdin. */ }
                if (!next.activeItemId) { this.history = undefined; this.admitted = undefined; }
                if (result.collect) await this.store.collect(next).catch(() => {});
            }
            return result.value;
        });
        this.serial = run.then(() => {}, () => {});
        return run;
    }

    /** Wait for a delayed status acknowledgement only when a fresh remote submission could dispatch now. */
    public async confirmSubmission(binding:string,current:()=>boolean):Promise<void> {
        if(this.state.pausedReason || this.hasWork() || !this.gate.confirmRemote || this.gate.canDispatchRemote?.({binding}))return;
        if(!current() || !this.gate.isCurrent())throw Error('STALE_TARGET');
        await this.gate.confirmRemote(binding);
        if(!current() || !this.gate.isCurrent())throw Error('STALE_TARGET');
    }

    /** Freeze input before publishing a receipt; a duplicate never prepares files or receives another grant. */
    public submit(submissionId: string, text: string, directOnly = false, input: readonly QueueAttachmentInput[] = [], remote?: RemoteMutation, viewCurrent?:()=>boolean, desktopReceipt?:string, localFileSource=false): Promise<Submission> {
        const preceding = this.gate.predecessor?.();
        // Capture before asynchronous preparation. Never give an offline draft to a later login.
        const fileInput=!directOnly && (remote || localFileSource) && this.gate.captureFile?.(text,remote?.owner.binding);
        const desktop = !remote && !directOnly ? this.gate.desktopBinding?.() : undefined;
        const checkAdmission = () => {
            if (this.closing || this.gate.admissionBlocked?.() || !this.gate.isCurrent() || (remote && !remote.current()) || (viewCurrent && !viewCurrent())) {
                throw new Error('STALE_TARGET');
            }
        };
        this.pendingSubmissions++;
        return this.change<Submission>(async s => {
            checkAdmission();
            if (!nonempty(submissionId) || typeof text !== 'string' || !Array.isArray(input)
                || (!nonempty(text) && !input.length && !remote?.prepareImages) || (directOnly && (input.length || remote?.prepareImages))) throw new Error('INVALID_TASK');
            const old = s.items.find(i => i.submissionId === submissionId);
            const receipt = (i: QueueItem, duplicate: boolean): SubmissionReceipt => ({submissionId, itemId:i.itemId,
                revision:i.revision, queueVersion:s.queueVersion + (duplicate ? 0 : 1), duplicate});
            if (old) {
                if (!remote && (old.remote || old.desktopReceipt!==desktopReceipt || !!old.directOnly!==directOnly)) throw Error('SUBMISSION_CONFLICT');
                if (remote && (!old.remote || old.remote.binding !== remote.owner.binding || old.remote.fingerprint !== remote.owner.fingerprint)) throw new Error('SUBMISSION_CONFLICT');
                return {changed:false, value:{receipt:receipt(old, true)}};
            }
            const inputs = remote?.prepareImages ? await remote.prepareImages() : input;
            checkAdmission();
            if (!nonempty(text) && !inputs.length) throw new Error('INVALID_TASK');
            const attachments = inputs.length ? await this.store.attachments.prepare(inputs) : undefined;
            checkAdmission();
            const empty = !s.activeItemId && !s.items.some(i => i.state === 'waiting' || i.state === 'editing');
            const authorized = !remote || this.gate.canDispatchRemote?.(remote.owner) === true;
            const stopping = this.gate.stopping?.() === true;
            const turn = preceding ?? this.gate.predecessor?.();
            const direct = !stopping && !turn && authorized && empty && !s.pausedReason && !this.pendingPauses && this.gate.canWrite();
            if (directOnly && !direct) throw new Error('斜杠命令只能在会话空闲时直接发送，草稿已保留。');
            // During a live stop, the owner will wake us after its checkpoint. Still track any legacy predecessor.
            if (empty && !direct && !s.pausedReason && !this.pendingPauses && (!stopping || turn)) {
                s.pausedReason = 'untracked';
                if (turn) this.follow(turn);
            }
            if (desktopReceipt!==undefined && (remote || !/^[a-f0-9]{64}$/.test(desktopReceipt))) throw Error('INVALID_TASK');
            const item: QueueItem = {submissionId, itemId:randomUUID(), sequence:s.items.length + 1, revision:1,
                ...(desktopReceipt ? {desktopReceipt} : {}),
                origin:direct ? 'direct' : 'queued', state:'waiting', text, ...(directOnly ? {directOnly:true} : {}),
                ...(attachments ? {attachments} : {}), ...(remote ? {remote:remote.owner} : {})};
            if (!remote && !directOnly) item.desktopBinding = desktop && desktop === this.gate.desktopBinding?.() ? desktop : null;
            if ((attachments || remote) && s.schema===1) s.schema = 2;
            const retry=empty && this.invoked && this.gate.recovery?.().failedAttempt(this.invoked);
            appendBatchItem(s, item, retry ? this.invoked : undefined);
            s.items.push(item);
            if (fileInput) this.fileInputs.set(item.itemId,{revision:item.revision,input:fileInput});
            return {changed:true, value:{receipt:receipt(item, false), dispatch:direct ? bind(s, item) : undefined}};
        }).finally(() => { this.pendingSubmissions--; });
    }

    /** Match the directory that owned the original desktop submission, never a later login or replacement area. */
    public sharedDesktop(item: QueueItem, binding: string): boolean {
        return !item.remote && !item.directOnly && !!item.desktopBinding && item.desktopBinding === binding
            && this.gate.desktopBinding?.() === binding && this.gate.isCurrent() && !this.closing;
    }

    /** A remote item and a shared desktop item use the same binding test, never the originating viewer ID. */
    public manageable(item:QueueItem,binding:string):boolean {
        return item.remote?.binding===binding || this.sharedDesktop(item,binding);
    }
    /** A phone cannot use a queue-wide operation to release a private or differently bound head. */
    public controls(s:QueueSnapshot,binding:string):boolean {
        const first=s.items.find(i=>i.itemId===s.activeItemId) ?? s.items.find(i=>i.state==='waiting'||i.state==='editing');
        return !first || this.manageable(first,binding);
    }
    /** Merely viewing or cancelling a desktop edit must not make local tasks depend on a connection. */
    private remoteBlocked(item: QueueItem): boolean {
        if (item.remote) return !this.gate.canDispatchRemote?.(item.remote);
        if (!item.desktopEdited) return false;
        const binding = item.desktopBinding;
        return !binding || !this.sharedDesktop(item,binding) || !this.gate.canDispatchRemote?.({binding});
    }

    /** A delayed delivery may cross a history change that revoked its not-yet-written claim. */
    public ownsClaim(ref: Dispatch): boolean {
        const item = active(this.state, ref);
        return !this.closing && !this.faulted && item?.state === 'dispatching' && item.revision === ref.revision
            && (!ref.continuationId || (this.continuation?.id===ref.continuationId && this.continuation.current()));
    }

    /** Claim exactly the current head. A locked head blocks the rest; concurrent wakes share no grant. */
    public claim(): Promise<Dispatch | undefined> {
        return this.change(s => {
            const head = s.items.find(i => i.state === 'waiting' || i.state === 'editing');
            if (this.closing || this.gate.admissionBlocked?.() || this.pendingPauses || s.pausedReason || s.activeItemId || !head
                || !this.gate.isCurrent()) return {changed:false, value:undefined};
            if (this.remoteBlocked(head)) {
                s.pausedReason = 'remote-unavailable';
                return {changed:true, value:undefined};
            }
            if (head.state !== 'waiting' || !this.gate.canWrite()) return {changed:false, value:undefined};
            return {changed:true, value:bind(s, head)};
        });
    }

    /** Resolve exactly the claimed revision. Pin it before a runtime can publish references in chat history. */
    public async resolveDispatch(ref: Dispatch, retainForHistory = false): Promise<ChatComposerAttachment[]> {
        let unavailable = false;
        const attachments = await this.change(async s => {
            const i = active(s, ref);
            if (!i || i.state !== 'dispatching' || i.itemId !== ref.itemId || i.revision !== ref.revision || !this.gate.isCurrent() || this.closing) {
                throw new Error('队列任务或原会话已改变，本条未发送。');
            }
            if (i.execution?.continuationId) return {changed:false, value:[]};
            let resolved: ChatComposerAttachment[];
            try { resolved = await this.store.attachments.resolve(i.attachments ?? []); }
            catch (error) {
                if (!(error instanceof QueueAttachmentError)) throw error;
                unavailable = true; failAttachment(s, i);
                return {changed:true, value:[]};
            }
            if (!this.gate.isCurrent() || this.closing || this.pendingPauses) throw new Error('队列已暂停或目标已改变，本条未发送。');
            const prior = new Set(i.historyAttachmentIds);
            const ids = [...new Set([...prior, ...(i.attachments ?? []).map(a => a.id)])];
            const changed = retainForHistory && ids.length > prior.size;
            if (changed) {
                i.historyAttachmentIds = ids;
                // No source paths, selection text or binary data enter this manifest.
                if (!i.remote && !i.directOnly && i.attachments && canBindAttachments(i.attachments) && !prior.size) {
                    i.historyManifest={revision:i.revision,executionId:ref.executionId,messageId:attachmentRowId(ref),files:frozenFiles(i.attachments)};
                }
            }
            return {changed, value:resolved};
        });
        if (unavailable) throw new QueueAttachmentError();
        return attachments;
    }

    /** A Webview supplies only a message ID and edited body. Rebuild the ordered
     * manifest from the owning checkpoint, never from a caller's paths or bytes. */
    public resendAttachments(row: ChatMessage, nextId:string, current:()=>boolean): Promise<{
        files:ChatComposerAttachment[]; binding:NonNullable<ChatMessage['attachmentBinding']>
    }> {
        return this.change(async s => {
            const link=row.attachmentBinding;
            const item=link && s.items.find(i=>i.itemId===link.itemId);
            const manifest=item?.historyManifest;
            const valid=()=>!this.closing && this.gate.isCurrent() && current();
            if (!valid() || row.role!=='user' || row.privateAttachmentPrompt!==true || !link || link.queueId!==s.queueId ||
                !item || item.remote || item.directOnly || item.revision!==link.revision || item.execution?.stage!=='written' ||
                item.execution.id!==link.executionId || item.execution.runId!==link.executionId ||
                !['running','succeeded','cancelled','failed'].includes(item.state) || !manifest ||
                manifest.messageId!==attachmentRowId(link) || manifest.executionId!==link.executionId || manifest.revision!==link.revision ||
                !manifest.files.length || manifest.files.length!==item.historyAttachmentIds?.length ||
                !manifest.files.every((a,index)=>a.id===item.historyAttachmentIds![index]) ||
                bindAttachments({...link,attachments:manifest.files},row.id).digest!==link.digest) throw new QueueAttachmentError();
            // Also check the durable owner: do not repair a changed checkpoint by
            // implicitly treating a stale in-memory grant as authoritative.
            const disk=await this.store.read(true);
            const saved=disk.items[item.sequence-1];
            if (disk.queueVersion!==s.queueVersion || saved?.itemId!==item.itemId || saved.revision!==item.revision ||
                saved.execution?.id!==link.executionId || saved.execution.stage!=='written' || saved.execution.runId!==link.executionId ||
                saved.state!==item.state || JSON.stringify(saved.historyManifest)!==JSON.stringify(manifest) || !valid()) throw new QueueAttachmentError();
            const files=await this.store.attachments.resolve(manifest.files);
            if (!valid()) throw new QueueAttachmentError();
            return {changed:false,value:{files,binding:bindAttachments({...link,attachments:manifest.files},nextId)}};
        });
    }

    /** Resolve a saved attachment only in the exact displayed revision. Preview does not change queue state. */
    public preview(itemId: string, revision: number, resourceId: string, maxBytes: number): Promise<ChatComposerAttachment | undefined> {
        return this.change(async s => {
            const item = s.items.find(i => i.itemId === itemId && i.revision === revision);
            const a = item?.attachments?.find(v => v.id === resourceId);
            if (!a || !this.gate.isCurrent()) throw new QueueAttachmentError('附件已变化，请查看当前任务。');
            if (a.size > maxBytes) return {changed:false, value:undefined};
            const [attachment] = await this.store.attachments.resolve([a]);
            return {changed:false, value:attachment};
        });
    }

    /** Serve an explicitly requested mobile JPEG under the writer lease and the exact saved revision. */
    public async previewRemote(itemId:string, revision:number, resourceId:string, binding:string,
        current:()=>boolean, send:(bytes:Buffer)=>Promise<void>): Promise<void> {
        await this.change(async s => {
            const item = s.items.find(i => i.itemId === itemId && i.remote?.binding === binding && i.revision === revision);
            const photo = item?.attachments?.find(a => a.id === resourceId && (a.remoteImage || a.remoteMarkdown));
            const valid = () => !this.closing && this.gate.isCurrent() && current();
            if (!photo || !valid()) throw Error('NOT_FOUND');
            const bytes = await this.store.attachments.mobilePreview(photo);
            if (!valid()) throw Error('STALE_TARGET');
            await send(bytes);
            return {changed:false,value:undefined};
        });
    }

    /** Release history references only when their owning history has been removed. Live items keep their own references. */
    public releaseHistoryAttachments(ids: ReadonlySet<string>): Promise<void> {
        return this.change(s => {
            let changed = false;
            for (const i of s.items) {
                if (!i.historyAttachmentIds) continue;
                const remaining = i.historyAttachmentIds.filter(id => !ids.has(id));
                if (remaining.length === i.historyAttachmentIds.length) continue;
                changed = true;
                delete i.historyManifest;
                if (remaining.length) i.historyAttachmentIds = remaining;
                else delete i.historyAttachmentIds;
            }
            return {changed, value:undefined, collect:changed};
        });
    }

    /** Invoke once at the actual stdin boundary, AFTER any asynchronous preparation. Callback must write synchronously
     * and return the known runtime ID, if any; do not return a promise or wait for task completion here. An exception
     * after invoking may mean partial delivery. The persisted claim then becomes unknown, never eligible for replay. */
    public async write(ref: Binding, stdin: (grant: Dispatch, attachments: ChatComposerAttachment[]) => {runId?: string}): Promise<boolean> {
        let uncertain = false, unavailable = false;
        const written = await this.change(async s => {
            const i = active(s, ref);
            if (!i || i.state !== 'dispatching' || this.invoked === ref.executionId) return {changed:false, value:false};
            const remoteBlocked = () => this.remoteBlocked(i);
            const continuation = i.execution?.continuationId;
            const blocked = () => this.closing || this.pendingPauses || s.pausedReason || !this.gate.isCurrent() || !this.gate.canWrite() || remoteBlocked()
                || (continuation && (this.continuation?.id !== continuation || !this.continuation.current() || this.gate.admissionBlocked?.()));
            const rejectWrite = () => {
                unclaim(s, i, this.continuation);
                s.pausedReason ??= remoteBlocked() ? 'remote-unavailable' : 'untracked';
                return {changed:true, value:false};
            };
            if (blocked()) return rejectWrite();
            let attachments: ChatComposerAttachment[] = [];
            if (i.attachments && !continuation) {
                try { attachments = await this.store.attachments.resolve(i.attachments); }
                catch (error) {
                    if (!(error instanceof QueueAttachmentError)) throw error;
                    unavailable = true; failAttachment(s, i);
                    return {changed:true, value:false};
                }
                if (blocked()) return rejectWrite();
            }
            this.invoked = ref.executionId;
            try {
                const {runId} = stdin(frozenDispatch(s, i), attachments);
                if (runId !== undefined && (!nonempty(runId) || (continuation && runId !== ref.executionId))) throw new Error('Invalid runtime ID');
                i.execution!.stage = 'written';
                if (!continuation) i.execution!.runId = runId;
                i.state = 'running';
                const hold=this.continuation?.pauseAfterWrite ? 'manual' : this.continuation?.hold;
                if (continuation && hold && hold!=='unknown' && hold!=='failed') s.pausedReason=hold;
                return {changed:true, value:true};
            } catch {
                if (continuation) i.execution!.stage = 'written';
                uncertain = true; i.state = 'unknown'; s.pausedReason = 'unknown';
                return {changed:true, value:false};
            }
        });
        if (unavailable) throw new QueueAttachmentError();
        if (uncertain) throw new Error('CLI write outcome unknown; queue paused');
        return written;
    }

    /** A relay may open between claiming a waiting head and starting its preparation. Release only
     * a provably untouched grant. Preserve the revision, input capability and FIFO order for re-claim. */
    public deferUnstarted(ref:Dispatch):Promise<boolean> {
        return this.change(s=>{
            const item=active(s,ref);
            if (!item || item.itemId!==ref.itemId || item.revision!==ref.revision || item.state!=='dispatching'
                || item.execution?.stage!=='claimed' || item.execution.continuationId || this.invoked===ref.executionId
                || item.directOnly || item.historyManifest || this.closing || !this.gate.isCurrent() || this.remoteBlocked(item))
                return {changed:false,value:false};
            item.state='waiting';delete item.execution;s.activeItemId=null;
            return {changed:true,value:true};
        });
    }

    /** Mark a failed preparation without losing the submitted text or making it eligible for replay. */
    public refuse(ref: Binding): Promise<boolean> {
        return this.change(s => {
            const i = active(s, ref);
            if (i?.state !== 'dispatching' || this.invoked === ref.executionId) return {changed:false,value:false};
            if (i.execution?.continuationId) {
                unclaim(s, i, this.continuation);
                return {changed:true,value:true};
            }
            if (this.remoteBlocked(i)) {
                unclaim(s, i, this.continuation); s.pausedReason = 'remote-unavailable';
                return {changed:true,value:true};
            }
            i.state = 'failed'; if (i.directOnly) delete i.text;
            s.activeItemId = null; s.pausedReason = 'failed';
            return {changed:true,value:true};
        });
    }

    /** Explicitly close only the selected, idle, still-owned dispatch. A missing result stays unknown for local review. */
    public stopItem(id:string, revision:number, version:number, binding:string|undefined, current:()=>boolean,
        outcome:(executionId:string)=>Outcome|undefined, expectedExecution?:string):Promise<void> {
        return this.change(s => {
            if (!this.gate.isCurrent() || this.closing || !current()) throw Error('STALE_TARGET');
            if (s.queueVersion !== version) throw Error('QUEUE_CONFLICT');
            const item = s.items.find(i => i.itemId === s.activeItemId && i.itemId === id);
            if (!item || (binding!==undefined && !this.manageable(item,binding))) throw Error('NOT_FOUND');
            if(expectedExecution!==undefined && item.execution?.id!==expectedExecution)throw Error('QUEUE_CONFLICT');
            if (item.state !== 'running' || item.revision !== revision || item.execution?.stage !== 'written') throw Error('QUEUE_CONFLICT');
            const evidence = outcome(item.execution.id);
            if (!evidence) throw Error('STALE_TARGET');
            return this.settle(s, item, evidence, true);
        }).then(() => {});
    }

    /** Keep receipt, attachment lifetime and the dispatch hold in the same durable transaction. */
    private settle(s:QueueSnapshot, i:QueueItem, completion:Completion, hold:boolean):Change<boolean> {
        const outcome = completion === 'stopped' ? 'cancelled' : completion;
        const activeAttachments = i.attachments;
        i.state = outcome;
        if (outcome !== 'unknown') {
            s.activeItemId = null;
            if (outcome !== 'failed' || i.directOnly) { delete i.text; delete i.attachments; }
        }
        // Never call resume here: manual pause, lost edit ownership and other holds must survive a stop.
        // A stop-retry decision may release the failure hold, never a previous manual pause.
        const manualRetryHold = outcome==='failed' && s.pausedReason==='manual' && i.execution && this.gate.recovery?.().failedAttempt(i.execution.id);
        if (completion !== 'stopped' && outcome !== 'succeeded' && !manualRetryHold) s.pausedReason = outcome;
        // A late verified success has no unknown row left to review. Keep the hold, but allow ordinary resume.
        else if (s.pausedReason === 'unknown') s.pausedReason = 'manual';
        else if (hold) s.pausedReason ??= 'stopped';
        return {changed:true, value:true, collect:!!activeAttachments && !i.attachments};
    }

    /** Commit the exact outcome and any required hold together. A concurrent resume cannot overtake a failed history save. */
    public finish(ref: Binding, outcome: Completion, runId?: string, hold = false): Promise<boolean> {
        return this.change(s => {
            const i = active(s, ref);
            if (!i || (i.state !== 'running' && i.state !== 'unknown') || (i.state === 'unknown' && (outcome === 'unknown' || outcome === 'stopped'))
                || (i.execution!.runId !== undefined && i.execution!.runId !== runId)) return {changed:false, value:false};
            return this.settle(s, i, outcome, hold);
        });
    }

    /** Begin, save, cancel or remove with compare-and-swap semantics on the same lane as claim(). */
    public edit(action: 'begin'|'save'|'cancel'|'remove', itemId: string, revision: number, editor: string, text?: string,
        input?: readonly QueueAttachmentInput[], remote?: RemoteEdit, viewCurrent?:()=>boolean,localFileSource=false): Promise<number> {
        // A desktop save can publish an older draft. Never silently move it to an account selected mid-save.
        const fileInput=action==='save' && (remote || localFileSource) && typeof text==='string' && this.gate.captureFile?.(text,remote?.binding);
        const savingFor = !remote && action==='save' ? this.gate.desktopBinding?.() : undefined;
        return this.change(async s => {
            if (!this.gate.isCurrent() || !nonempty(editor) || (remote && !remote.current()) || (viewCurrent && !viewCurrent())) throw new Error('STALE_TARGET');
            const i = s.items.find(v => v.itemId === itemId);
            if (!i) throw Error(remote ? 'NOT_FOUND' : 'QUEUE_CONFLICT');
            const desktopEdit = remote && !i.remote ? remote : undefined;
            if (desktopEdit) {
                if (!desktopEdit.beginDesktop || !this.sharedDesktop(i,desktopEdit.binding)) throw Error('NOT_FOUND');
                if (desktopEdit.prepareImages || input !== undefined || (action==='remove' && i.state!=='waiting' && i.state!=='failed')) throw Error('QUEUE_CONFLICT');
            } else if (remote && i.remote?.binding !== remote.binding) throw Error('NOT_FOUND');
            if (i.revision !== revision) throw new Error('QUEUE_CONFLICT');
            const owned = i.state === 'editing' && i.editor === editor;
            const previous = i.attachments;
            // A removed failure must not leave an invisible retry holding the queue. Discard
            // only that execution's terminal retry after save, without lifting the pause.
            const removed = action==='remove' && i.state==='failed' ? i.execution : undefined;
            const attempt = removed && this.failedAttempt(i);
            if (action === 'begin' && i.state === 'waiting') {
                if (desktopEdit) {
                    await desktopEdit.beginDesktop!(i.text ?? '');
                    if (!desktopEdit.current() || !this.sharedDesktop(i,desktopEdit.binding)) throw Error('STALE_TARGET');
                }
                i.state = 'editing'; i.editor = editor;
            }
            else if (action === 'save' && owned && typeof text === 'string') {
                const mobile = remote?.prepareImages;
                if (mobile && previous?.some(a => !a.remoteImage && !a.remoteMarkdown)) throw new Error('QUEUE_CONFLICT');
                const inputs = mobile ? await mobile() : input;
                if (!this.gate.isCurrent() || this.closing || (remote && !remote.current()) || (viewCurrent && !viewCurrent())) throw new Error('STALE_TARGET');
                const attachments = inputs === undefined ? previous : await this.store.attachments.prepare(inputs, previous);
                if (!nonempty(text) && !attachments?.length) throw new Error('INVALID_TASK');
                if (!this.gate.isCurrent() || this.closing || (remote && !remote.current()) || (viewCurrent && !viewCurrent())) throw new Error('STALE_TARGET');
                if (attachments?.length) { i.attachments = attachments; if (s.schema === 1) s.schema = 2; }
                else delete i.attachments;
                if (desktopEdit) {
                    // A previous host must not dispatch the remote revision as an ordinary offline desktop task.
                    if (!this.sharedDesktop(i,desktopEdit.binding)) throw Error('STALE_TARGET');
                    if (text !== i.text) { i.desktopEdited = true; s.schema = 3; }
                } else if (!i.remote && !i.directOnly) {
                    // Explicitly saving on the computer approves that revision locally, including older drafts.
                    if (i.desktopEdited && (!savingFor || savingFor!==i.desktopBinding || !this.sharedDesktop(i,savingFor))) throw Error('QUEUE_TARGET_CHANGED');
                    delete i.desktopEdited;
                    i.desktopBinding = savingFor && savingFor === this.gate.desktopBinding?.() ? savingFor : null;
                }
                i.text = text; i.state = 'waiting'; delete i.editor;
            }
            else if (action === 'cancel' && owned) { i.state = 'waiting'; delete i.editor; }
            else if (action === 'remove' && (i.state === 'waiting' || i.state === 'failed' || owned)) {
                i.state = 'removed'; delete i.text; delete i.attachments; delete i.failureReason; delete i.editor; delete i.execution;
                delete i.historyManifest;
            }
            else throw new Error('QUEUE_CONFLICT');
            this.fileInputs.delete(i.itemId);
            if (fileInput) this.fileInputs.set(i.itemId,{revision:i.revision+1,input:fileInput});
            if (action === 'save' || action === 'remove') updateBatchRow(s, i);
            return {changed:true, value:++i.revision, collect:!!previous && previous !== i.attachments,
                retryEnd:removed && attempt ? this.gate.recovery!().reserveRetryEnd(removed.id,attempt) : undefined};
        });
    }

    /** Release edits held by a destroyed view atomically, retaining saved bodies and pausing before unlocking the head. */
    public detachEditor(view:string):Promise<void> {
        return this.change(s => {
            const edits=s.items.filter(i=>i.state==='editing' && i.editor===view);
            for(const i of edits){i.state='waiting';delete i.editor;i.revision++;}
            if (edits.length) {
                // A legacy predecessor must not release an abandoned editor's last saved text.
                this.predecessor = undefined;
                if (!s.pausedReason || s.pausedReason === 'untracked') s.pausedReason = 'manual';
            }
            return {changed:edits.length>0,value:undefined};
        });
    }

    /** Only a validated departure can orphan work. Check under the writer lock, after any
     * in-flight submission or terminal commit. Do not replace an existing review or user hold. */
    public holdForSwitch(leaving = true): Promise<void> {
        this.pendingPauses++;
        return this.change(s => {
            if (!leaving && !s.activeItemId) return {changed:false, value:undefined};
            const active = s.items.find(i => i.itemId === s.activeItemId);
            const unwritten = active?.state === 'dispatching' && this.invoked !== active.execution?.id;
            if (unwritten) unclaim(s, active, this.continuation);
            this.predecessor = undefined;
            const pending = !!s.activeItemId || s.items.some(i => i.state === 'waiting' || i.state === 'editing');
            const hold = pending && !s.pausedReason;
            if (hold) s.pausedReason = 'stopped';
            return {changed: unwritten || hold, value: undefined};
        }).finally(() => { this.pendingPauses--; });
    }

    /** Close admission synchronously before stop/cancel. A claimed but certainly unwritten head stays pending. */
    public pause(reason: Extract<PauseReason, 'manual'|'stopped'> = 'manual', expected?: {version:number; current:()=>boolean; binding?:string}): Promise<void> {
        if (!expected) this.pendingPauses++;
        return this.change(s => {
            if (expected && (!expected.current() || !this.gate.isCurrent())) throw new Error('STALE_TARGET');
            if (expected && expected.version !== s.queueVersion) throw new Error('QUEUE_CONFLICT');
            if(expected?.binding && !this.controls(s,expected.binding))throw Error('STALE_TARGET');
            const i = s.items.find(v => v.itemId === s.activeItemId);
            if (i?.state === 'dispatching' && this.invoked !== i.execution?.id) unclaim(s, i, this.continuation);
            // Preserve a manual hold even when stopping fails or a history switch interrupts dispatch.
            if (i?.state !== 'unknown') {
                this.predecessor = undefined;
                if (reason === 'manual' || s.pausedReason !== 'manual') s.pausedReason = reason;
            }
            return {changed:true, value:undefined};
        }).finally(() => { if (!expected) this.pendingPauses--; });
    }

    /** A restored unknown is reviewable without a live lease. Recheck the physical send gate under the writer lock. */
    public canReview(): boolean {
        return !this.closing && !this.faulted && !this.pendingPauses && this.gate.isCurrent()
            && this.gate.canWrite() && (this.gate.canReview?.() ?? true);
    }

    /** Reconfirm only the original head. Do not hold the writer lock across a transport handshake. */
    private async confirmHead(version:number):Promise<void>{
        if(this.state.queueVersion!==version || !this.gate.confirmRemote)return;
        const head=this.state.items.find(i=>i.state==='waiting'||i.state==='editing');
        const binding=head?.remote?.binding ?? (head?.desktopEdited ? head.desktopBinding : undefined);
        if(binding && head && this.remoteBlocked(head)) await this.gate.confirmRemote(binding);
    }

    /** Resolve a fresh host-only handoff, without accepting a UI claim of idleness or ownership. */
    private followUpSlot(item:QueueItem) {
        const ex=item.execution,s=this.state;
        if (!ex || item.directOnly || ex.stage!=='written' || ex.runId!==ex.id || this.closing || this.faulted || this.pendingPauses
            || this.predecessor || this.gate.admissionBlocked?.() || this.gate.stopping?.() || !this.gate.isCurrent() || this.remoteBlocked(item)) return;
        if (item.state==='failed') {
            if (!this.failedAttempt(item) || !s.displayBatch?.rows.some(r=>r.itemId===item.itemId)) return;
        } else if (item.itemId!==s.activeItemId || (item.state!=='running' && item.state!=='unknown')) return;
        if (this.gate.followUp) return this.gate.followUp(item);
        return canContinueItem(item) && this.canReview() ? {attempt:'idle',release:()=>{}} : undefined;
    }

    /** The viewer receives only a digest of this attempt, not a session or CLI identifier. */
    public followUpAttempt(item:QueueItem):string|undefined {return this.followUpSlot(item)?.attempt;}

    /** Replace only the exact idle wait. The original item blocks all successors throughout the handoff. */
    public continueAttempt(itemId:string,revision:number,version:number,binding:string|undefined,attempt:string,current:()=>boolean,runId:()=>string|undefined):Promise<Dispatch> {
        return this.change(s=>{
            if (!current() || runId() || s.queueVersion!==version) throw Error('STALE_TARGET');
            const item=s.items.find(i=>i.itemId===itemId);
            if (!item || item.revision!==revision || (binding!==undefined && !this.manageable(item,binding))) throw Error('QUEUE_CONFLICT');
            const original=this.state.items[item.sequence-1];
            if (!attempt || this.followUpAttempt(original)!==attempt) throw Error('STALE_TARGET');
            const claim=this.reserveFollowUp(s,item,current);
            // Permission for the failed task does not grant permission to release a private successor.
            if (binding!==undefined && original.state==='failed' && !this.controls(this.state,binding)) claim.continuation!.pauseAfterWrite=true;
            claim.handoff=()=>{
                if (!current() || runId()) return false;
                const slot=this.followUpSlot(original);
                if (!slot || slot.attempt!==attempt) return false;
                slot.release();
                return true;
            };
            return claim;
        });
    }

    /** End just the waiting task. No signal is sent to a CLI that may still own other background jobs. */
    public stopWait(row:QueueItem,attempt:string,current:()=>boolean):Promise<void> {
        return this.change(s=>{
            const item=s.items.find(i=>i.itemId===s.activeItemId && i.itemId===row.itemId);
            if (!current() || !item || item.state!=='running' || item.revision!==row.revision || !attempt
                || item.execution?.id!==row.execution?.id || item.execution?.continuationId!==row.execution?.continuationId
                || this.followUpAttempt(item)!==attempt) throw Error('STALE_TARGET');
            const settled=this.settle(s,item,'stopped',false);
            return {...settled,value:undefined,handoff:()=>{
                if (!current()) return false;
                const slot=this.followUpSlot(row);
                if (slot?.attempt!==attempt) return false;
                slot.release();
                return true;
            }};
        });
    }

    /** Both local review and remote handoff reserve one new physical write of the fixed follow-up. */
    private reserveFollowUp(s:QueueSnapshot,item:QueueItem,current:()=>boolean):Change<Dispatch> {
        const continuation:Continuation={id:randomUUID(),current,hold:s.pausedReason};
        if (item.state==='failed') {
            const row=s.displayBatch?.rows.find(r=>r.itemId===item.itemId);
            if (!row) throw Error('STALE_TARGET');
            continuation.failed={execution:{...item.execution!},row};
            // A previous terminal failure may still await its own ACK. Never reuse that notification key.
            item.execution!.receiptId=randomUUID();
            updateBatchRow(s,item);
        }
        item.execution!.continuationId=continuation.id;
        item.execution!.stage='claimed';
        item.state='dispatching';
        s.activeItemId=item.itemId;
        s.pausedReason=null;
        return {changed:true,value:frozenDispatch(s,item),continuation};
    }

    /** Explicit desktop follow-up: reserve the same active task, without acknowledging or replaying it. */
    public async continueUnknown(target: Pick<Dispatch,'queueId'|'itemId'|'revision'|'executionId'> & {version:number}, current:()=>boolean):Promise<Dispatch> {
        const checked = (s:QueueSnapshot) => {
            if (this.closing || !current() || !this.gate.isCurrent() || this.gate.admissionBlocked?.() || target.queueId!==s.queueId) throw Error('STALE_TARGET');
            const item = s.items.find(i => i.itemId===s.activeItemId && i.itemId===target.itemId);
            if (s.queueVersion!==target.version || !item || item.revision!==target.revision || !target.executionId
                || item.execution?.id!==target.executionId || !s.pausedReason || !canContinueItem(item)) throw Error('QUEUE_CONFLICT');
            if (!this.canReview() || this.gate.stopping?.() || this.predecessor) throw Error('BUSY');
            return item;
        };
        const original = checked(this.state);
        const binding = original.remote?.binding ?? (original.desktopEdited ? original.desktopBinding : undefined);
        if (binding && this.remoteBlocked(original)) await this.gate.confirmRemote?.(binding);
        return this.change(s=>{
            const item = checked(s);
            if (this.remoteBlocked(item)) throw Error('STALE_TARGET');
            return this.reserveFollowUp(s,item,current);
        });
    }

    /** Acknowledge only the active receipt of this binding. Keep the unknown outcome and never replay its input. */
    public async reviewUnknown(review: RemoteReview): Promise<void> {
        if(!review.hold && review.current())await this.confirmHead(review.version);
        return this.change(s => {
            if (!review.current() || !this.gate.isCurrent()) throw Error('STALE_TARGET');
            if (s.queueVersion !== review.version) throw Error('QUEUE_CONFLICT');
            const item = s.items.find(i => i.itemId === s.activeItemId && i.itemId === review.itemId);
            if (!item || (review.binding!==undefined && !this.manageable(item,review.binding))) throw Error('NOT_FOUND');
            if (item.state !== 'unknown' || !s.pausedReason || item.revision !== review.revision
                || !item.execution || item.execution.id !== review.executionId) throw Error('QUEUE_CONFLICT');
            if (!this.canReview()) throw Error('BUSY');
            s.activeItemId = null;
            if (!review.hold) {
                if(review.binding && !this.controls(s,review.binding)) throw Error('QUEUE_TARGET_CHANGED');
                return this.resumeRemaining(s);
            }
            s.pausedReason = 'stopped';
            return {changed:true, value:undefined};
        });
    }

    /** Return only an in-memory terminal retry for this writer. A failed receipt on disk by itself grants nothing. */
    public failedAttempt(item:QueueItem):string|undefined {
        if (this.closing || this.faulted || !this.gate.isCurrent() || this.state.activeItemId || !this.state.pausedReason ||
            item.state!=='failed' || item.execution?.stage!=='written' || item.execution.id!==this.invoked ||
            item.execution.runId!==item.execution.id || this.gate.canReview?.()===false) return;
        return this.gate.recovery?.().failedAttempt(item.execution.id);
    }

    /** End only the failed attempt the viewer selected. Preserve its receipt and any unrelated hold. */
    public async endFailedRetry(itemId:string, revision:number, version:number, binding:string|undefined, current:()=>boolean):Promise<void> {
        const controls=(s:QueueSnapshot)=>binding===undefined || this.controls(s,binding);
        if (current() && this.state.pausedReason==='failed' && controls(this.state)) await this.confirmHead(version);
        return this.change(s=>{
            if (!current() || !this.gate.isCurrent() || s.queueVersion!==version) throw Error('STALE_TARGET');
            const row=s.items.find(i=>i.itemId===itemId);
            if (!row || row.revision!==revision || (binding!==undefined && !this.manageable(row,binding))) throw Error('NOT_FOUND');
            const attempt=this.failedAttempt(row);
            if (!attempt || !row.execution) throw Error('QUEUE_CONFLICT');
            if (s.pausedReason==='failed') {
                if (controls(s)) this.resumeRemaining(s);
                else s.pausedReason='stopped';
            }
            return {changed:true,value:undefined,retryEnd:this.gate.recovery!().reserveRetryEnd(row.execution.id,attempt)};
        });
    }

    /** Release the pause only for the original authorized queue head, after the review check has succeeded. */
    private resumeRemaining(s: QueueSnapshot): Change<void> {
        const head = s.items.find(v => v.state === 'waiting' || v.state === 'editing');
        if (head && this.remoteBlocked(head)) throw new Error('STALE_TARGET');
        if (this.predecessor && this.gate.predecessor?.() === this.predecessor) throw Error('BUSY');
        this.predecessor = undefined;
        const changed = s.pausedReason !== null;
        s.pausedReason = null;
        return {changed, value:undefined};
    }

    /** Explicitly resume remaining work at a viewed version. Skipping an unknown requires its exact ID and
     * preserves its original unknown receipt; fresh dispatches can only target later waiting items. */
    public async resume(version: number, acknowledgeUnknown?: string, remoteCurrent?: () => boolean, binding?:string, viewCurrent?:()=>boolean): Promise<void> {
        if ((!remoteCurrent || remoteCurrent()) && (!viewCurrent || viewCurrent())) await this.confirmHead(version);
        return this.change(s => {
            if (!this.gate.isCurrent() || (remoteCurrent && !remoteCurrent()) || (viewCurrent && !viewCurrent())) throw new Error('STALE_TARGET');
            if (version !== s.queueVersion) throw new Error('QUEUE_CONFLICT');
            const i = s.items.find(v => v.itemId === s.activeItemId);
            if (remoteCurrent && i?.state==='unknown') throw Error('REVIEW_REQUIRED');
            if (binding && !this.controls(s,binding)) throw Error('STALE_TARGET');
            if (i?.state === 'unknown') {
                if (remoteCurrent || i.execution!.id !== acknowledgeUnknown || !this.canReview()) throw new Error('REVIEW_REQUIRED');
                s.activeItemId = null;
            } else if (acknowledgeUnknown !== undefined) throw new Error('Unknown execution changed');
            // Continuing skips a failed turn; do not leave its in-memory retry blocking the writer.
            const failed=!i && s.pausedReason && this.invoked ? s.items.find(row=>row.state==='failed' && row.execution?.id===this.invoked) : undefined;
            const attempt=failed && this.failedAttempt(failed);
            if (failed && attempt && binding && !this.manageable(failed,binding)) throw Error('QUEUE_TARGET_CHANGED');
            const result=this.resumeRemaining(s);
            if (failed && attempt && result.changed) result.retryEnd=this.gate.recovery!().reserveRetryEnd(failed.execution!.id,attempt);
            return result;
        });
    }

    /** Drain earlier commits, stop new admissions, then release the lifetime writer. No runtime replay on close. */
    public close(): Promise<void> {
        return this.closing ??= this.serial.then(() => this.store.release());
    }
}
