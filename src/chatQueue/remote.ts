/** @file Text queue protocol shared by the main and independent remote receivers. */
import { createHash } from 'node:crypto';
import type { ChatQueue } from './queue';
import type { Dispatch, Outcome, PauseReason, QueueItem, QueueSnapshot, RemoteQueueOwner, SubmissionReceipt } from './model';
import { resultRows } from './remoteResults';
import { pendingQueueItems, requiresDirectQueueSend, type QueueView, type QueueRequest } from './protocol';
import type { QueueJPEG, QueueMarkdown } from './attachments';
import { validInputImage } from '../remoteWorkspace/inputImage';
import { safeToolResult, clipToolText } from '../remoteWorkspace/toolResult';
import { projectTaskFlow, type LiveTaskFlow, type TaskFlowView } from '../remoteWorkspace/taskFlow';

export type RemoteQueueImage = {ref:string} | {resourceId:string};

export type RemoteQueueOperation = 'read'|'results'|'resultDetail'|'recentResults'|'recentDetail'|'models'|'setModel'|'submit'|'lookup'|'begin'|'save'|'cancel'|'remove'|'pause'|'resume'|'stop'|'stopItem'|'forceNext'|'continueItem'|'reviewStop'|'reviewResume'|'preview';
export function isResultRead(op:RemoteQueueOperation):op is 'results'|'resultDetail'|'recentResults'|'recentDetail' {
    return op==='results' || op==='resultDetail' || op==='recentResults' || op==='recentDetail';
}
/** Review is an explicit decision on an unknown receipt, never a generic stop or resume. */
function reviewing(op:RemoteQueueOperation): boolean { return op === 'reviewStop' || op === 'reviewResume'; }
export interface RemoteQueueInput {
    op: RemoteQueueOperation; queueId?: string; submissionId?: string; draftRevision?: number;
    itemId?: string; itemRevision?: number; queueVersion?: number; prompt?: string; runId?: string;
    resourceId?:string; images?: RemoteQueueImage[]; reviewId?: string; forceId?:string; continueId?:string; modelKey?:string;
}
export interface RemoteQueueContext {
    /** Present only for a negotiated, trusted directory. Model lists are fetched explicitly, not broadcast. */
    models?: import('../remoteWorkspace/modelPicker').RemoteModelPicker;
    /** Only provided by the current trusted directory owner; never read from the viewer's input. */
    taskFlow?(): LiveTaskFlow | undefined;
    /** Negotiated status acknowledgement; the phone's socket never owns the durable grant. */
    unified?:boolean;
    account: string; binding: string; editor: string; current(): boolean; liveGrant(): boolean;
    /** Schedule the saved grant only after the transport has attempted the receipt. */
    runAfterReply(run: () => void): void;
    /** Acquire a short local editing lease; disconnection releases it earlier. */
    trackEdit(detach: () => Promise<void>): void;
    endEdit(): void;
    /** Negotiated by the controller, restricted to the current directory grant. */
    resultsAllowed?():boolean;
    recentResults?:boolean;
    /** Negotiated only for a current directory binding, not a legacy queue. */
    forceAllowed?():boolean;
    /** Rechecked at the physical write, independently of the controller's initial routing checks. */
    continueAllowed?():boolean;
    /** Host-owned input for desktop redaction, never accepted from a client or persisted in the queue. */
    desktopSecrets?(): Promise<string[]>;
    sendPreview?(bytes:Buffer):Promise<void>;
    downloadImage?(ref: string, index: number): Promise<QueueJPEG | QueueMarkdown>;
}

const opaque = /^[A-Za-z0-9_-]{16,80}$/;
/** Independently validate the allowlisted client intent, rejecting paths and download URLs. */
export function parseRemoteQueueInput(v: unknown): RemoteQueueInput {
    // Neither physical action can be reinterpreted as a skip, stop or generic resume.
    if (v && typeof v === 'object' && !Array.isArray(v) && 'op' in v && (v.op === 'forceNext' || v.op === 'continueItem')) {
        const r = v as RemoteQueueInput;
        const key = r.op === 'forceNext' ? 'forceId' : 'continueId';
        const fields = ['op','queueId','queueVersion','itemId','itemRevision',key];
        const digest = (x:unknown) => typeof x==='string' && /^[a-f0-9]{64}$/.test(x);
        if (Object.keys(v).length!==fields.length || Object.keys(v).some(k=>!fields.includes(k))
            || !digest(r.queueId) || !digest(r[key]) || typeof r.itemId!=='string' || !opaque.test(r.itemId)
            || !Number.isSafeInteger(r.itemRevision) || r.itemRevision!<1 || !Number.isSafeInteger(r.queueVersion) || r.queueVersion!<0) throw Error('INVALID_REQUEST');
        return r;
    }
    if (!v || typeof v !== 'object' || Array.isArray(v)
        || Object.keys(v).some(k => !['op','queueId','submissionId','draftRevision','itemId','itemRevision','queueVersion','prompt','runId','images','resourceId','reviewId','modelKey'].includes(k))) {
        throw Error('INVALID_REQUEST');
    }
    const r = v as RemoteQueueInput;
    const id = (x: unknown) => typeof x === 'string' && opaque.test(x);
    const version = (x: unknown) => Number.isSafeInteger(x) && Number(x) >= 0;
    if (isResultRead(r.op)) {
        const needsItem=r.op==='resultDetail' || r.op==='recentDetail';
        if (typeof r.queueId !== 'string' || !/^[0-9a-f]{64}$/.test(r.queueId) || Object.keys(v).some(k=>!['op','queueId','itemId'].includes(k))
            || (r.op==='recentResults' && 'itemId' in r) || ((needsItem || 'itemId' in r) && !id(r.itemId))) throw Error('INVALID_REQUEST');
        return r;
    }
    const review = reviewing(r.op);
    if (r.op === 'models' || r.op === 'setModel') {
        const validKey = (s:unknown) => typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
        const count=Object.keys(v).length;
        if (!validKey(r.queueId) || (r.op==='models' ? count!==2 : count!==4 || !version(r.queueVersion) || !validKey(r.modelKey))) throw Error('INVALID_REQUEST');
        return r;
    }
    if (r.modelKey !== undefined) throw Error('INVALID_REQUEST');
    if ((!review && !['read','submit','lookup','begin','save','cancel','remove','pause','resume','stop','stopItem','preview'].includes(r.op))
        || (review ? !id(r.reviewId) : r.reviewId !== undefined)
        || (r.op !== 'read' && (typeof r.queueId !== 'string' || !/^[0-9a-f]{64}$/.test(r.queueId)))
        || (['submit','lookup'].includes(r.op) && !id(r.submissionId))
        || (r.op === 'submit' && !version(r.draftRevision))
        || ((review || ['begin','save','cancel','remove','preview','stopItem'].includes(r.op)) && (!id(r.itemId) || !version(r.itemRevision) || !r.itemRevision))
        || ((review || ['pause','resume','stop','stopItem'].includes(r.op)) && !version(r.queueVersion))
        || ((review || r.op === 'stopItem') && (r.runId !== undefined || r.submissionId !== undefined || r.draftRevision !== undefined))
        || (r.op === 'stop' && !id(r.runId))) throw Error('INVALID_REQUEST');
    if (r.op === 'preview' ? typeof r.resourceId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(?:jpg|md)$/.test(r.resourceId) : r.resourceId !== undefined) throw Error('INVALID_REQUEST');
    if (r.images !== undefined) {
        const seen = new Set<string>();
        if ((r.op !== 'submit' && r.op !== 'save') || !Array.isArray(r.images) || r.images.length > 5) throw Error('INVALID_IMAGE');
        for (const image of r.images) {
            if (!image || typeof image !== 'object' || Object.keys(image).length !== 1) throw Error('INVALID_IMAGE');
            if ('ref' in image && validInputImage(image.ref)) continue;
            if (r.op !== 'save' || !('resourceId' in image) || typeof image.resourceId !== 'string'
                || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(?:jpg|md)$/.test(image.resourceId) || seen.has(image.resourceId)) throw Error('INVALID_IMAGE');
            seen.add(image.resourceId);
        }
    }
    if (r.op === 'submit' || r.op === 'save') {
        r.prompt ??= '';
        if (typeof r.prompt !== 'string' || r.prompt.length > 16000 || (!r.prompt.trim() && !r.images?.length && (r.op === 'submit' || r.images !== undefined))) throw Error('INVALID_TASK');
        if (requiresDirectQueueSend({text:r.prompt})) throw Error('QUEUE_COMMAND_UNSUPPORTED');
    } else if (r.prompt !== undefined) throw Error('INVALID_REQUEST');
    return r;
}

/** Project only saved composer text (never a resolved prompt, file, selection or path manifest).
 * A truncated or scrubbed representation must never become the editable draft. */
function desktopText(raw: string, secrets: string[]) {
    const safe = safeToolResult(raw,secrets);
    const cleaned = safe.text.replace(/[\u0080-\u009f\u202a-\u202e\u2066-\u2069]/gu,'');
    const line = cleaned.replace(/\s+/gu,' ').trim();
    const clipped = clipToolText(line,120);
    const summary = clipped + (clipped.length < line.length || safe.truncated ? '…' : '');
    const editable = !safe.truncated && cleaned === raw && !requiresDirectQueueSend({text:raw})
        && Buffer.byteLength(JSON.stringify(raw)) <= 60*1024;
    return {summary,editable};
}

/** Client-visible fields only. Local attachment records, binding digests and edit leases stay on the host. */
type RemoteQueueRow = Pick<QueueItem,'itemId'|'revision'|'sequence'|'state'|'text'|'failureReason'> & {
    owned:boolean; manageable:boolean; canEdit:boolean; canCopy:boolean; editableHere:boolean; desktop?:boolean; summary?:string; canRemove?:boolean;
    canStopItem?:boolean; forceId?:string; reviewId?:string; continueId?:string; hasLocalAttachments?:boolean; images?:{resourceId:string;name:string}[];
};

/** Dispatch is consumed by the runtime before the reply is forwarded. Desktop text is only returned on begin. */
export type RemoteQueueResult = {
    results?:{items:Array<ReturnType<typeof resultRows>[number] & {summary?:string}>;more:boolean};
    resultDetail?:{itemId:string;text:string;truncated:boolean;task?:string};
    dispatch?:Dispatch;
    receipt?:(Omit<SubmissionReceipt,'duplicate'> & {duplicate?:boolean; draftRevision?:number; state?:QueueItem['state']}) | null;
    snapshot?:{queueId:string; version:number; paused:PauseReason|null; items:RemoteQueueRow[]; waitingCount:number; resultCount?:number; resultSet?:string; recentResultsAvailable?:boolean; truncated:boolean; runId?:string; canControl:boolean; canStop:boolean; modelsAvailable?:boolean; currentModelLabel?:string; taskFlow?:TaskFlowView};
    models?:import('../remoteWorkspace/modelPicker').ModelList;
    appliedModelKey?:string;
    itemRevision?:number;
    desktopText?:string;
};

type IdleOwner = {
    outcome:(executionId:string)=>Outcome|undefined; release:()=>void;
    session?:()=>string|undefined; confirmSession?:(sid:string)=>Promise<boolean>;
    forceTarget?:(id:string)=>string|undefined; forceNext?:(current:()=>boolean)=>Promise<void>;
};

/** Seal a single physical attempt, not a position, and never expose native session or process IDs. */
function attemptId(op:'continueItem'|'forceNext', q:ChatQueue, row:QueueItem, binding:string|undefined, attempt:string, sid?:string) {
    return createHash('sha256').update(JSON.stringify([op,q.id,q.version,binding,sid,row.itemId,row.revision,
        row.execution!.id,row.execution!.continuationId,row.state,attempt])).digest('hex');
}
function stopTarget(q:ChatQueue, row:QueueItem, idle:IdleOwner, binding?:string) {
    const ex=row.execution;
    if (!ex || ex.stage!=='written' || ex.runId!==ex.id) return;
    const outcome=row.state==='running' && idle.outcome(ex.id);
    const physical=row.state==='running' && !outcome && idle.forceTarget?.(ex.id);
    // A dormant wait can be retired without killing a CLI that owns a different background job.
    const wait=row.state==='running' && (!outcome || outcome==='unknown') && !physical && q.followUpAttempt(row);
    const attempt=row.state==='failed' ? q.failedAttempt(row) : physical ? 'cli:'+physical : wait ? 'wait:'+wait : undefined;
    return attempt ? {id:attemptId('forceNext',q,row,binding,attempt),wait} : undefined;
}
async function stopAttempt(q:ChatQueue,row:QueueItem,idle:IdleOwner,binding:string|undefined,version:number,current:()=>boolean) {
    const target=stopTarget(q,row,idle,binding);
    if (!target || !current()) throw Error('STALE_TARGET');
    if (row.state==='failed') return q.endFailedRetry(row.itemId,row.revision,version,binding,current);
    if (target.wait) return q.stopWait(row,target.wait,current);
    if (!idle.forceNext) throw Error('STALE_TARGET');
    await idle.forceNext(current);
}

/** Local views can manage private items too. Never synthesize a remote grant for a Webview. */
export function desktopRecovery(q:ChatQueue,s:QueueSnapshot,idle:IdleOwner):QueueView['recovery'] {
    if (s.queueVersion!==q.version) return;
    const row=s.activeItemId ? s.items.find(i=>i.itemId===s.activeItemId) : s.pausedReason && s.items.find(i=>i.state==='failed' && q.failedAttempt(i));
    if (!row || row.state==='dispatching') return;
    const forceId=stopTarget(q,row,idle)?.id, sid=idle.session?.();
    const wait=sid && q.followUpAttempt(row);
    const continueId=wait ? attemptId('continueItem',q,row,undefined,wait,sid) : undefined;
    return forceId || continueId ? {itemId:row.itemId,revision:row.revision,forceId,continueId,retry:row.state==='failed'} : undefined;
}

export async function recoverDesktop(q:ChatQueue,m:Extract<QueueRequest,{attemptId:string}>,idle:IdleOwner,
    current:()=>boolean,runId:()=>string|undefined):Promise<Dispatch|undefined> {
    const valid=()=>current() && !runId() && m.queueId===q.id && q.version===m.version;
    const s=await q.readCommitted(valid);
    const row=s.items.find(i=>i.itemId===m.itemId && i.revision===m.revision);
    if (!row || !m.attemptId || !valid() || (s.activeItemId ? s.activeItemId!==m.itemId : row.state!=='failed')) throw Error('STALE_TARGET');
    if (m.type==='queue/forceContinue') {
        const sid=idle.session?.();
        if (!sid || (idle.confirmSession && !await idle.confirmSession(sid))) throw Error('STALE_TARGET');
        const selected=()=>current() && idle.session?.()===sid;
        const attempt=q.followUpAttempt(row);
        if (!valid() || !selected() || !attempt || attemptId('continueItem',q,row,undefined,attempt,sid)!==m.attemptId) throw Error('STALE_TARGET');
        return q.continueAttempt(row.itemId,row.revision,m.version,undefined,attempt,selected,runId);
    }
    const exact=()=>valid() && stopTarget(q,row,idle)?.id===m.attemptId;
    await stopAttempt(q,row,idle,undefined,m.version,exact);
    return undefined;
}

/** Serialize remote operations on the same queue as the local composer. Results contain only consented text. */
export async function remoteQueueOperation(q: ChatQueue, r: RemoteQueueInput, c: RemoteQueueContext,
    stop: (current: () => boolean) => Promise<void>, runId: () => string | undefined, publish: () => void,
    idle?:IdleOwner):Promise<RemoteQueueResult> {
    // Only the host can bind a follow-up to the CLI session. The viewer gets a one-revision target, never the SID.
    const continuation = async (i:QueueItem,version:number) => {
        if (!c.unified || !c.continueAllowed?.() || runId() || !q.manageable(i,c.binding)) return;
        const sid=idle?.session?.();
        if (!idle || !sid || (idle.confirmSession && !await idle.confirmSession(sid))) return;
        // A session-bound follow-up is not a review decision. A dormant retry can block reviewId.
        const current=()=>c.current() && !!c.continueAllowed?.() && q.manageable(i,c.binding) && idle.session?.()===sid;
        if (!current() || q.version!==version || runId()) return;
        const attempt=q.followUpAttempt(i);
        if (!attempt) return;
        const id=attemptId('continueItem',q,i,c.binding,attempt,sid);
        return {id,current,attempt};
    };
    // Never send an execution ID or a stale composer ID to the client. Pin the exact physical attempt,
    // including a retry within the same queue revision, and re-evaluate before stopping the process.
    const forceId = (i:QueueItem) => {
        if (!c.unified || !c.forceAllowed?.() || !idle?.forceNext || !c.current() || runId() || !q.manageable(i,c.binding)) return;
        return stopTarget(q,i,idle,c.binding)?.id;
    };
    if (!c.current() || (r.op !== 'read' && q.snapshot().queueId !== r.queueId)) throw Error('STALE_TARGET');
    // Read-only results use the already-bound host path, never the edit or dispatch path below.
    if (isResultRead(r.op)) throw Error('INVALID_REQUEST');
    if (r.op === 'models' || r.op === 'setModel') {
        const picker=c.models;
        if (!picker) throw Error('STALE_TARGET');
        if (r.op==='models') {
            const models=await picker.list();
            if (!c.current()) throw Error('STALE_TARGET');
            return {models};
        }
        await q.changeChatModel(r.queueVersion!,()=>c.current() && !runId(),check=>picker.select(r.modelKey!,check));
        if (!c.current()) throw Error('QUEUE_OUTCOME_UNKNOWN');
        return {appliedModelKey:r.modelKey};
    }
    if (r.op === 'preview') {
        if (!c.sendPreview) throw Error('INVALID_REQUEST');
        await q.previewRemote(r.itemId!,r.itemRevision!,r.resourceId!,c.binding,c.current,c.sendPreview);
        return {};
    }
    const prepareImages = r.images === undefined ? undefined : async () => {
        const inputs: (QueueJPEG | QueueMarkdown | {resourceId:string})[] = [];
        for (const [index,image] of r.images!.entries()) {
            if (!c.current()) throw Error('STALE_TARGET');
            if ('resourceId' in image) inputs.push({resourceId:image.resourceId});
            else {
                if (!c.downloadImage) throw Error('INPUT_IMAGE_UNAVAILABLE');
                inputs.push(await c.downloadImage(image.ref,index));
            }
        }
        return inputs;
    };
    try {
        if (r.op === 'submit') {
            // A viewer may reach a newly committed host before its status acknowledgement arrives.
            // Wait outside the writer lane rather than recording a spurious untracked pause on an idle queue.
            if(c.unified)await q.confirmSubmission(c.binding,c.current);
            // Keep legacy text fingerprints stable. Use content digests, not date buckets, for image retries.
            const digests = r.images?.map(i => 'ref' in i ? i.ref.slice(11) : i.resourceId);
            const owner: RemoteQueueOwner = {account:c.account,binding:c.binding,
                fingerprint:createHash('sha256').update(JSON.stringify(digests?.length ? [r.prompt,digests] : [r.prompt])).digest('hex')};
            const accepted = await q.submit(r.submissionId!,r.prompt!,false,[],{owner,current:c.current,prepareImages});
            return {receipt:{...accepted.receipt,draftRevision:r.draftRevision},dispatch:accepted.dispatch};
        }
        if (r.op === 'lookup') {
            const s = await q.readCommitted(c.current);
            const i = s.items.find(i => i.submissionId === r.submissionId && i.remote?.binding === c.binding);
            return {receipt:i ? {submissionId:i.submissionId,itemId:i.itemId,revision:i.revision,queueVersion:s.queueVersion,state:i.state} : null};
        }
        if (r.op === 'read') {
            const s = await q.readCommitted(c.current);
            const pending = pendingQueueItems(s);
            const failed = s.items.filter(i => i.state === 'failed' && q.manageable(i,c.binding));
            const waitingCount = pending.filter(i => i.state === 'waiting' || i.state === 'editing').length;
            // A blocked retry must remain actionable even when twelve waiting rows fill the page.
            const retry = failed.find(i=>q.failedAttempt(i));
            const ordered = retry ? [retry,...pending,...failed.filter(i=>i!==retry).slice(-3)] : pending.concat(failed.slice(-4));
            const visible = ordered.slice(0,12);
            // Fetch redaction inputs once for this viewer, including an otherwise empty queue with a workflow.
            const secrets = c.desktopSecrets && (c.taskFlow?.() || visible.some(i => q.sharedDesktop(i,c.binding)))
                ? await c.desktopSecrets().catch(() => undefined) : undefined;
            // Re-read the workflow after async work so a clear or a lost directory grant cannot leak stale steps.
            const currentModelLabel = await c.models?.currentLabel(secrets).catch(()=>'');
            if (!c.current()) throw Error('STALE_TARGET');
            let taskFlow: TaskFlowView | undefined;
            if (secrets && c.taskFlow) {
                try { taskFlow = projectTaskFlow(c.taskFlow(), secrets); }
                catch { /* Never forward raw step content if redaction fails. Keep queue operations available. */ }
            }
            const items: RemoteQueueRow[] = [];
            let bytes = 0;
            for (const i of visible) {
                const own = i.remote?.binding === c.binding;
                const desktop = secrets && q.sharedDesktop(i,c.binding) ? desktopText(i.text ?? '', secrets) : undefined;
                const manageable=own || !!desktop;
                const editable=(own || desktop?.editable===true) && (i.state==='waiting' || (i.state==='editing' && i.editor===`${c.editor}:${i.itemId}`));
                const copy=manageable && i.state==='failed' && !!i.text && (own || (desktop?.editable===true && desktop.summary===i.text));
                // Number the visible FIFO, not the immutable receipt log. Clients target itemId + revision.
                const force = manageable && (i.itemId===s.activeItemId || i===retry) && s.queueVersion===q.version ? forceId(i) : undefined;
                const review = manageable && i.state==='unknown' && i.itemId===s.activeItemId && s.pausedReason && i.execution
                    && !runId() && q.canReview() ? i.execution.id : undefined;
                const follow = manageable && (i.itemId===s.activeItemId || i===retry) && i.state!=='dispatching' && !runId()
                    ? await continuation(i,s.queueVersion) : undefined;
                if (!c.current()) throw Error('STALE_TARGET');
                const item = {itemId:i.itemId,revision:i.revision,sequence:items.length+1,state:i.state,owned:own,
                    ...(force ? {forceId:force} : {}),
                    manageable,canEdit:editable && i.state==='waiting',canCopy:copy,editableHere:editable,
                    canRemove:manageable && (i.state==='waiting'||i.state==='failed'),
                    ...(manageable ? {failureReason:i.failureReason} : {}),
                    ...(desktop ? {desktop:true,summary:desktop.summary,hasLocalAttachments:!!i.attachments?.length} : {}),
                    // Idle cleanup is a distinct capability, not permission to stop an unnamed process.
                    ...(!force && manageable && i.state==='running' && i.itemId===s.activeItemId && i.execution?.stage==='written'
                        && !runId() && idle?.outcome(i.execution.id) ? {canStopItem:true} : {}),
                    // The caller must acknowledge this exact unknown execution, not the most recent run.
                    ...(review ? {reviewId:review} : {}),
                    ...(follow ? {continueId:follow.id} : {}),
                    ...(own ? {text:i.text,failureReason:i.failureReason,
                        images:i.attachments?.filter(a => a.remoteImage || a.remoteMarkdown).map(a => ({resourceId:a.id,name:a.name})),
                        hasLocalAttachments:i.attachments?.some(a => !a.remoteImage && !a.remoteMarkdown) || undefined} : {})};
                bytes += Buffer.byteLength(JSON.stringify(item));
                if (bytes > 120 * 1024) break;
                items.push(item);
            }
            const active=s.items.find(i=>i.itemId===s.activeItemId);
            const results = resultRows(q,s,c);
            return {snapshot:{canControl:q.controls(s,c.binding),canStop:!active || q.manageable(active,c.binding),queueId:s.queueId,version:s.queueVersion,paused:s.pausedReason,items,waitingCount,truncated:pending.length + failed.length > items.length,runId:runId() || undefined,
                ...(c.recentResults && c.resultsAllowed?.() && c.desktopSecrets ? {recentResultsAvailable:true} : {}),
                ...(results.length ? {resultCount:results.length, resultSet:results[results.length-1].itemId} : {}),
                ...(taskFlow ? {taskFlow} : {}),
                ...(c.models ? {modelsAvailable:true,currentModelLabel} : {})}};
        }
        if (r.op === 'continueItem') {
            const s=await q.readCommitted(c.current);
            const item=s.items.find(i=>i.itemId===r.itemId && (i.itemId===s.activeItemId || (!s.activeItemId && i.state==='failed')));
            if (!item || !q.manageable(item,c.binding)) throw Error('NOT_FOUND');
            if (s.queueVersion!==r.queueVersion || item.revision!==r.itemRevision) throw Error('QUEUE_CONFLICT');
            const follow=await continuation(item,s.queueVersion);
            if (!follow || follow.id!==r.continueId || runId()) throw Error('STALE_TARGET');
            const dispatch=await q.continueAttempt(item.itemId,item.revision,s.queueVersion,c.binding,follow.attempt,follow.current,runId);
            return {dispatch};
        }
        if (r.op === 'reviewStop' || r.op === 'reviewResume') {
            if (r.runId !== undefined || !r.reviewId) throw Error('INVALID_REQUEST');
            await q.reviewUnknown({itemId:r.itemId!,revision:r.itemRevision!,version:r.queueVersion!,executionId:r.reviewId,
                binding:c.binding,hold:r.op==='reviewStop',current:()=>c.current() && !runId()});
            return {};
        }
        if (r.op === 'forceNext') {
            const seen=await q.readCommitted(c.current);
            const item=seen.items.find(i=>i.itemId===r.itemId && (i.itemId===seen.activeItemId || (!seen.activeItemId && i.state==='failed')));
            if (!item || !q.manageable(item,c.binding)) throw Error('NOT_FOUND');
            if (seen.queueVersion!==r.queueVersion || item.revision!==r.itemRevision) throw Error('QUEUE_CONFLICT');
            const current=()=>q.version===seen.queueVersion && !!r.forceId && forceId(item)===r.forceId;
            if (!current()) throw Error('STALE_TARGET');
            if (!idle) throw Error('STALE_TARGET');
            await stopAttempt(q,item,idle,c.binding,seen.queueVersion,current);
            return {};
        }
        if (r.op === 'stopItem') {
            if (!idle || r.runId !== undefined) throw Error('INVALID_REQUEST');
            await q.stopItem(r.itemId!,r.itemRevision!,r.queueVersion!,c.binding,
                () => c.current() && !runId(), idle.outcome);
            idle.release();
            return {};
        }
        if (r.op === 'stop') {
            // Validate the selected generation on the writer lane. The runtime fences the actual stop;
            // unlike a manual pause, it must not overwrite a pre-existing hold or leave a new one behind.
            const current = () => c.current() && runId() === r.runId;
            const seen = await q.readCommitted(current);
            if (seen.queueVersion !== r.queueVersion) throw Error('QUEUE_CONFLICT');
            const active=seen.items.find(i=>i.itemId===seen.activeItemId);
            if(c.unified && active && !q.manageable(active,c.binding)) throw Error('NOT_FOUND');
            await stop(() => current() && q.version === seen.queueVersion);
        } else if (r.op === 'pause') await q.pause('manual',{version:r.queueVersion!,current:c.current,binding:c.unified?c.binding:undefined});
        else if (r.op === 'resume') await q.resume(r.queueVersion!,undefined,c.current,c.unified?c.binding:undefined);
        else {
            // Only the holder of a successfully committed edit lease receives the complete desktop draft.
            let draft: string | undefined;
            const editor = `${c.editor}:${r.itemId}`;
            const revision = await q.edit(r.op,r.itemId!,r.itemRevision!,editor,r.prompt,undefined,{
                binding:c.binding,current:c.current,prepareImages,
                beginDesktop:c.desktopSecrets && (async text => {
                    const secrets = await c.desktopSecrets!();
                    if (!desktopText(text,secrets).editable) throw Error('QUEUE_CONFLICT');
                    draft = text;
                })
            });
            if (r.op === 'begin') c.trackEdit(() => q.detachEditor(editor).finally(publish));
            else c.endEdit();
            if (!c.current()) throw Error('QUEUE_OUTCOME_UNKNOWN');
            const reply: {itemRevision:number; desktopText?:string} = {itemRevision:revision};
            if (draft !== undefined) reply.desktopText = draft;
            return reply;
        }
        return {};
    } finally { publish(); }
}

