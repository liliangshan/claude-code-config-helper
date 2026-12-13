/** @file Offline main-chat adapter: the host owns scheduling; the Webview owns only its draft. */
import { getChatViewHost, getExtensionContext, getLlsTaskService } from '../runtime';
import { mainRemoteRuntime, mainQueueBackgroundBusy } from '../remoteWorkspace/mainRuntime';
import { QueueLink } from './link';
import { finalAssistantReply } from '../remoteWorkspace/finalReply';
import { chatSessionState } from '../chatRuntime/chatSession';
import { hasConversationSend } from '../remoteWorkspace/activity';
import { desktopQueueBinding, notifyRemoteChange } from '../remoteWorkspace/registry';
import { mainRemoteToken } from '../remoteWorkspace/mainToken';
import { isAnyRouteBusy, pendingAskUserRequests, routes } from '../chatRuntime/routeState';
import { requestRecoveryController } from '../chatRuntime/selfHealing';
import { getTokenBudgetServiceRef, appendLocalChatMessage } from '../chatRuntime/chatSession';
import { buildPromptWithAttachments, buildUserDisplaySegments, sendUserMessageToCli } from '../chatRuntime/chatMessaging';
import { AutoContinueScheduler } from '../llsTask/autoContinue';
import { isCliUpdateInProgress } from '../setup/gate';
import type { ChatComposerAttachment } from '../chat/protocol';
import { ChatQueue } from './queue';
import { queueKey, type Dispatch } from './model';
import { queueMessage, desktopQueueView, requiresDirectQueueSend, type QueueRequest } from './protocol';
import { handleQueueAttachment } from './desktopAttachments';
import { QueueAttachmentError } from './attachments';
import { remoteQueueOperation, type RemoteQueueContext, type RemoteQueueInput } from './remote';
import { reserveMain, releaseMain, mainLease, queuePermissionPending, type MainLease } from './mainAdmission';

interface Host { target:string; key:string; queue:ChatQueue; link:QueueLink; timer?:NodeJS.Timeout; pumping:boolean; stopping?:boolean; waiting?:{lease:MainLease; grant:Dispatch; delivered:Promise<void>}; abort?:AbortController }
let host:Host|undefined, opening:Promise<Host>|undefined, closing = false, changing = 0;
/** A generation belongs to the displayed main history, independent of the first SID announcement and ordinary cd. */
function target():string { return mainRemoteRuntime.remoteTarget(); }
function here(h:Host):boolean { return !closing && !changing && h === host && h.target === target(); }
/** Check real occupancy (including an unfinished remote command), never equate idleness with terminal evidence. */
function ready(ownPreparing = false):boolean {
    return !isCliUpdateInProgress() && !isAnyRouteBusy() && !pendingAskUserRequests.size && !queuePermissionPending() && !AutoContinueScheduler.hasPendingWork()
        && !requestRecoveryController.hasPendingRecovery() && !getTokenBudgetServiceRef()?.isCompactionInFlight(routes.normal.sessionId)
        && (!mainRemoteToken.commandId || mainRemoteToken.completed === true)
        && (ownPreparing || !hasConversationSend(mainRemoteToken)) && !mainQueueBackgroundBusy();
}
/** Idle cleanup requires the original in-memory writer, not merely a missing run ID. */
function idleMain(h:Host,w=h.waiting){
    return {
        outcome:(id:string)=>w && h.waiting===w && mainLease()===w.lease && w.grant.executionId===id && !h.abort && !h.stopping
            && here(h) && ready() && !getLlsTaskService()?.hasActiveWorkflow() && w.lease.terminal!=='stopped'
            ? w.lease.terminal ?? 'unknown' as const : undefined,
        release:()=>{if(w && h.waiting===w){releaseMain(w.lease);h.waiting=undefined;}}
    };
}
/** Publish the live positions and retained failures, not the unbounded receipt history. */
function publish(h:Host):void {
    if (!here(h)) return;
    const source=h.queue.snapshot();
    const snapshot = desktopQueueView(source,id=>idleMain(h).outcome(id));
    for(const row of snapshot.items)if(row.state==='editing')row.editableHere=source.items.find(i=>i.itemId===row.itemId)?.editor==='main-view';
    void getChatViewHost()?.postMessage({type:'queue/snapshot',snapshot});
    notifyRemoteChange();
}
/** Storage/ownership failure is visible and never retried by an automatic dispatch loop. */
function warn(text:string):void { void getChatViewHost()?.postMessage({type:'toast',level:'warn',text}); }
/** Retire the old owner, abort pending preparations, and keep its durable work recoverable. */
async function retire(h:Host):Promise<void> {
    clearTimeout(h.timer); h.abort?.abort(); if (host === h) host = undefined;
    if (h.waiting) releaseMain(h.waiting.lease);
    await h.queue.close();
}
/** Acquire once per target and fail closed across windows. The queue directory never lives under the source tree. */
async function open():Promise<Host> {
    if (changing || closing) throw new Error('会话正在切换，草稿已保留。');
    if (host && here(host)) return host;
    if (opening) return opening;
    const epoch = target(), storage = getExtensionContext()?.storageUri;
    if (!storage) throw new Error('当前窗口没有工作区私有存储，不能保存队列。');
    const identity = {workspaceId:storage.toString(),conversationId:'main',generation:epoch};
    opening = (async () => {
        if (host) await retire(host);
        let h:Host;
        const link=new QueueLink(mainRemoteRuntime);
        const queue = await ChatQueue.open(storage.fsPath,identity,{isCurrent:() => here(h),canWrite:() => !h.stopping && ready(!!h.abort && mainLease() === h.waiting?.lease),
            stopping:() => !!h.stopping,
            // A restored unknown has no process lease; never release a live main turn by reviewing it.
            canReview:() => !h.waiting && !h.abort && !mainLease(),
            predecessor:() => mainRemoteToken.target === epoch && !mainRemoteToken.completed ? mainRemoteToken.predecessor : undefined,
            changed:() => { if (here(h)) { publish(h); wake(h); } },
            desktopBinding:() => desktopQueueBinding(mainRemoteRuntime),
            canDispatchRemote:link.allowed,confirmRemote:link.confirm,committed:link.committed,
            finalReply:()=>finalAssistantReply(chatSessionState.messages)});
        h = {target:epoch,key:queueKey(identity),queue,pumping:false,link};
        if (closing || changing || target() !== epoch) { await h.queue.close(); throw new Error('会话已改变'); }
        host = h; return h;
    })();
    try { return await opening; } finally { opening = undefined; }
}
/** Transfer an ambiguous terminal turn to queue review, not to a second, independent manual retry.
 * Only the durable original grant may retire its own terminal recovery. Never cancel a pending retry,
 * a new generation, or a different adapter. The first session ID may have arrived after admission.
 */
async function finishOwned(h:Host, grant:Dispatch, lease:MainLease, outcome:NonNullable<MainLease['terminal']>):Promise<void> {
    const owner=lease.owner;
    const saved=await h.queue.finish(grant,outcome,grant.executionId);
    if (!saved || outcome!=='unknown' || !owner || !here(h) || mainLease()!==lease || h.waiting?.grant!==grant) return;
    const current=requestRecoveryController.getSnapshot();
    if (current && (current.state==='non_retryable' || current.state==='exhausted')
        && current.turnId===owner.turnId && current.generation===owner.generation && current.cycle===owner.cycle
        && current.cliInstanceId===owner.cliInstanceId && (!owner.sessionId || owner.sessionId===current.sessionId)) {
        requestRecoveryController.cancelRecovery('queue_review_required');
    }
}

/** Execute a frozen grant on the original chain. Start() invokes the actual adapter synchronously, then awaits its pipe receipt. */
async function deliver(h:Host, grant:Dispatch, attachments?:ChatComposerAttachment[], composerText = grant.text):Promise<boolean> {
    if (!here(h)) return false;
    let invoked = false;
    const abort = new AbortController();
    const lease:MainLease = {id:grant.executionId, write:async start => {
        let pipe:Promise<void>|undefined;
        const ok = await h.queue.write(grant, () => {
            invoked = true; pipe = start(); void pipe.catch(() => {});
            return {runId:grant.executionId};
        });
        if (!ok) throw new Error('队列已暂停或目标不再可写');
        await pipe;
    }};
    let completeDelivery!:()=>void;
    const delivered = new Promise<void>(resolve => { completeDelivery = resolve; });
    try {
        if (!ready()) throw new Error('已有其他任务占用主区，本次未写入');
        reserveMain(lease); h.waiting = {lease,grant,delivered}; h.abort = abort;
        const current = () => here(h) && !abort.signal.aborted && mainLease() === lease;
        const saved = grant.attachments?.length ? await h.queue.resolveDispatch(grant,true) : attachments;
        const prompt = buildPromptWithAttachments(composerText,saved,!!grant.attachments);
        await sendUserMessageToCli(prompt,{composerInput:composerText, queueLease:lease,signal:abort.signal,isTargetCurrent:current,
            beforeSend:async () => {
                const segments = await buildUserDisplaySegments(grant.attachments ? composerText : prompt,saved,!!grant.attachments);
                if (!current() || !ready(true)) throw new Error('原会话暂不可写');
                await appendLocalChatMessage('user',prompt,segments,undefined,!!grant.attachments);
            }});
        return true;
    } catch (error) {
        if (here(h)) {
            if (invoked) await finishOwned(h,grant,lease,'unknown');
            else await h.queue.refuse(grant);
            warn(invoked ? '写入结果待核对，后续任务已暂停，不会自动重发。' : error instanceof QueueAttachmentError ? error.message : '本条未写入 CLI，请查看队列和当前会话。');
        }
        releaseMain(lease); if (h.waiting?.lease === lease) h.waiting = undefined;
        return false;
    } finally {
        if (h.abort === abort) h.abort = undefined;
        completeDelivery();
        if (here(h)) { publish(h); wake(h); }
    }
}
/** Check recorded terminal evidence and readiness separately. Timer only revisits live work, never infers success from elapsed time. */
function wake(h:Host):void {
    if (!here(h) || h.timer || h.pumping) return;
    const s = h.queue.snapshot();
    if (!h.waiting && (s.pausedReason || s.items.find(i => i.state === 'waiting' || i.state === 'editing')?.state !== 'waiting')) return;
    h.timer = setTimeout(() => { h.timer = undefined; void pump(h).catch(() => warn('队列未能落盘，已停止自动派发。')); },150);
    h.timer.unref();
}
/** Persist the captured terminal evidence before releasing this run's writer and publishing its successor. */
async function settleMainTurn(h:Host, w:NonNullable<Host['waiting']>, outcome:NonNullable<MainLease['terminal']>):Promise<void> {
    await finishOwned(h,w.grant,w.lease,outcome);
    releaseMain(w.lease);
    if (h.waiting===w) h.waiting=undefined;
    publish(h);
}
/** A single pump per host; terminal and head transitions use the queue's versioned serialized lane. */
async function pump(h:Host):Promise<void> {
    if (!here(h) || h.pumping || h.stopping) return;
    h.pumping = true;
    try {
        const w = h.waiting;
        if (w && !h.abort) {
            const recovery = requestRecoveryController.getSnapshot();
            const retrying = recovery?.turnId === w.lease.owner?.turnId && recovery && ['recovering','waiting_recovery','native_retry'].includes(recovery.state);
            const outcome = w.lease.terminal;
            if (outcome && !retrying && (outcome !== 'succeeded' || (ready() && !getLlsTaskService()?.hasActiveWorkflow()))) {
                await settleMainTurn(h,w,outcome);
            }
        }
        if (!h.waiting && ready() && !h.queue.snapshot().pausedReason) { const g = await h.queue.claim(); if (g || h.queue.snapshot().pausedReason) publish(h); if (g) await deliver(h,g); }
    } finally { h.pumping = false; }
    wake(h);
}
/** Check the item displayed at click time, not a successor occupying the same composer. */
export function ownsMainQueueItem(itemId:string):boolean {
    return !!host && here(host) && !!host.waiting && host.waiting.lease === mainLease() && host.waiting.grant.itemId === itemId;
}
/** Block only this runtime until the process and assistant checkpoint have both finished. A live
 * dispatch remains the durable owner throughout; after a crash it still recovers as unknown. */
export async function withMainQueueStop(stop:()=>Promise<void>):Promise<void> {
    const h = host;
    if (!h || !here(h)) return stop();
    if (h.stopping) throw Error('STALE_TARGET');
    const original = h.waiting;
    h.stopping = true;
    try {
        await stop();
        // A click can arrive after stdin but before its disk checkpoint. Wait only for an invoked
        // write, never for unrelated CLI startup. A rejected pipe records unknown and drops its lease.
        if (original?.lease.owner && original.lease.terminal === 'stopped') await original.delivered;
        if (original && here(h) && h.waiting === original && mainLease() === original.lease
            && original.lease.terminal === 'stopped' && !h.abort) {
            await settleMainTurn(h,original,'stopped');
        }
    } catch (error) {
        if (here(h) && !(error instanceof Error && error.message === 'STALE_TARGET')) {
            await h.queue.pause('stopped').catch(() => {});
        }
        throw error;
    } finally {
        h.stopping = false;
        if (here(h)) { publish(h); wake(h); }
    }
}
/** Before admission there is no confirmed stop. Keep a cancelled preparation pending, not replayable. */
export function stopMainQueue():Promise<void> {
    const h = host; if (!h || !here(h) || !h.abort || h.stopping) return Promise.resolve();
    h.abort.abort(); return h.queue.pause('stopped').then(() => publish(h));
}
/** Fence immediately across explicit context changes. A completed switch publishes the new generation only. */
export function beginQueueSwitch():()=>Promise<void> {
    changing++; const h = host; h?.abort?.abort(); const stopped = h?.queue.pause();
    void stopped?.catch(() => {}); // End-switch awaits and reports this failure after the ordered history action.
    return async () => { try { await stopped; if (h && h.target !== target()) await retire(h); } finally { changing--; }
        if (!changing && !closing) await receiveMainQueue({type:'queue/read'});
    };
}
/** Expose the same queue to an authenticated remote intent without requiring a visible Webview. */
export async function receiveMainRemoteQueue(r: RemoteQueueInput, c: RemoteQueueContext) {
    const h = await open();
    if (!here(h) || !c.current()) throw Error('STALE_TARGET');
    h.link.observe(c);
    const {dispatch,...response} = await remoteQueueOperation(h.queue,r,c,current => mainRemoteRuntime.stopRemote!(current),
        () => mainRemoteRuntime.remoteRunID?.(),() => publish(h),idleMain(h));
    c.runAfterReply(() => { if (dispatch) void deliver(h,dispatch).catch(() => warn('队列未能安全写入。')); else wake(h); });
    return response;
}

/** Restore the outbox even without an attached Webview. Never implicitly resume recovered work. */
export async function boundMainQueue():Promise<ChatQueue>{return (await open()).queue;}
/** Release the destroyed editor before a subsequent presentation can dispatch its old draft. */
export async function detachMainQueueEditor():Promise<void>{
    const h=host;if(!h || !here(h))return;
    await h.queue.detachEditor('main-view');publish(h);
}
/** Prevent older remote direct-send requests from overtaking confirmed work. */
export function mainQueueHasPending(): boolean {
    return !!opening || (!!host && here(host) && host.queue.hasWork());
}

/** Return only the current queue revision, without opening a checkpoint or exposing item data. */
export function mainQueueVersion(): number | undefined {
    return host && here(host) ? host.queue.version : undefined;
}

/** Close local scheduling before extension shutdown; never clear private snapshots. */
export async function closeMainQueue():Promise<void> { closing = true; await opening?.catch(() => {}); if (host) await retire(host); }
/** Receive a typed intention from the actual main view. Invalid/stale requests retain the draft and cannot retarget. */
export async function receiveMainQueue(m:QueueRequest):Promise<void> {
    const receipt = (accepted:boolean, kind:'saved'|'written') => {
        if (m.type === 'queue/submit') void getChatViewHost()?.postMessage({type:'queue/receipt',queueId:m.queueId,submissionId:m.submissionId,draftRevision:m.draftRevision,accepted,kind});
    };
    try {
        const h = await open();
        if (!here(h) || (m.type !== 'queue/read' && m.queueId !== h.key)) throw new Error('原会话已改变，草稿已保留。');
        if (m.type === 'queue/submit') {
            if (typeof m.text !== 'string' || !Number.isSafeInteger(m.draftRevision)) throw new Error('提交内容无效');
            const directOnly = requiresDirectQueueSend(m);
            if (m.attachments !== undefined && !Array.isArray(m.attachments)) throw new Error('附件列表无效');
            const r = await h.queue.submit(m.submissionId,m.text,directOnly,directOnly ? [] : m.attachments);
            if (!directOnly) receipt(true,'saved');
            publish(h);
            if (r.dispatch) { const ok = await deliver(h,r.dispatch,directOnly ? m.attachments : undefined); if (directOnly) receipt(ok,'written'); }
            else if (directOnly) receipt(false,'written');
        } else if (m.type === 'queue/edit') {
            if (m.action === 'save' && typeof m.text === 'string' && requiresDirectQueueSend({text:m.text})) throw new Error('斜杠命令只能在会话空闲时直接发送。');
            await h.queue.edit(m.action,m.itemId,m.revision,'main-view',m.text,m.attachments);
        } else if (m.type === 'queue/pick' || m.type === 'queue/preview') {
            const view = getChatViewHost();
            await handleQueueAttachment(h.queue,m,'main-view',() => here(h) && getChatViewHost() === view,v => { void view?.postMessage(v); });
        } else if (m.type==='queue/stopItem' || m.type==='queue/reviewStop') {
            if(!m.executionId)throw Error('QUEUE_CONFLICT');
            if(m.type==='queue/stopItem'){
                const idle=idleMain(h);
                await h.queue.stopItem(m.itemId,m.revision,m.version,undefined,()=>here(h),idle.outcome,m.executionId);
                idle.release();
            }else await h.queue.reviewUnknown({...m,hold:true,current:()=>here(h)});
        } else if (m.type === 'queue/pause' || m.type === 'queue/resume') {
            if (m.version !== h.queue.snapshot().queueVersion) throw new Error('队列已更新，请按当前状态操作。');
            if (m.type === 'queue/pause') await h.queue.pause('manual',{version:m.version,current:()=>here(h)}); else await h.queue.resume(m.version,m.acknowledgeUnknown);
        }
        publish(h); wake(h);
    } catch (e) {
        receipt(false,'saved');
        if (m.type === 'queue/read') void getChatViewHost()?.postMessage({type:'queue/snapshot',snapshot:null});
        warn(e instanceof Error && !('code' in e) ? queueMessage(e.message) : '本地队列不可写，请核对工作区或其他窗口；草稿未清除。');
        if (host) publish(host);
    }
}
