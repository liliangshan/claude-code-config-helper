/** @file Offline main-chat adapter: the host owns scheduling; the Webview owns only its draft. */
import { getChatViewHost, getExtensionContext, getLlsTaskService } from '../runtime';
import { mainRemoteRuntime, mainHasBackgroundTasks, interruptMainRemote } from '../remoteWorkspace/mainRuntime';
import { DesktopSubmissions, observeSubmission, submissionReceipt } from './submissions';
import { cliOutcome } from '../chat/cli/replyEvidence';
import type { CliTurnResult } from '../chat/cli/cliAdapter';
import type { RecoveryIdentity } from '../chatRuntime/requestRecovery';
import type { CliWriteObserver } from '../chat/cli/types';
import { QueueLink } from './link';
import { finalAssistantReply } from '../remoteWorkspace/finalReply';
import { captureHistory, historyPage, readQueueResult, replyQueueResult } from './historyHost';
import { readRemoteResults } from './remoteResults';
import { getChatCliConfigService, getChatCliSessionStore, mainResumeId } from '../chatRuntime/cliLifecycle';
import { chatSessionState, confirmsNativeSession, flushPersistedChatSession, persistMainSelection, resolveClaudeProjectDir, type PersistedChatSession } from '../chatRuntime/chatSession';
import { MainIdentityConflict, resolveMainBinding, mainScope, validMainSid, type MainLocation, type MainBinding } from './mainIdentity';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { hasConversationSend } from '../remoteWorkspace/activity';
import { desktopQueueBinding, notifyRemoteChange } from '../remoteWorkspace/registry';
import { mainRemoteToken } from '../remoteWorkspace/mainToken';
import { isAnyRouteBusy, mainComposerRunID, pendingAskUserRequests, routes } from '../chatRuntime/routeState';
import { getRecoveryAdapterIdentity, requestRecoveryController } from '../chatRuntime/selfHealing';
import { getTokenBudgetServiceRef, appendLocalChatMessage } from '../chatRuntime/chatSession';
import { buildPromptWithAttachments, buildUserDisplaySegments, sendUserMessageToCli } from '../chatRuntime/chatMessaging';
import { AutoContinueScheduler } from '../llsTask/autoContinue';
import { getAutoContinueScheduler } from '../taskFlow/taskFlowCommands';
import { isCliUpdateInProgress } from '../setup/gate';
import type { ChatComposerAttachment, ChatMessage, MainDraftRequest } from '../chat/protocol';
import { fileResults } from '../cloudStorage/entry';
import { captureFileInput } from '../fileAssistant/host';
import { ChatQueue } from './queue';
import { desktopQueueError, readDesktopQueue } from './legacyLock';
import { queueKey, type Dispatch } from './model';
import { desktopQueueView, modelResponseUpdate, requiresDirectQueueSend, type QueueRequest } from './protocol';
import { handleQueueAttachment } from './desktopAttachments';
import { attachmentRowId, bindAttachments, cacheAttachmentRow, canBindAttachments } from './attachmentProjection';
import { QueueAttachmentError } from './attachments';
import { desktopRecovery, recoverDesktop, isResultRead, remoteQueueOperation, type RemoteQueueContext, type RemoteQueueInput } from './remote';
import { staleQueueResult, reserveMain, releaseMain, mainLease, queuePermissionPending, reserveResend, resendPending, releaseResend, ownsResend, type MainLease } from './mainAdmission';

interface Host { binding:MainBinding; location:MainLocation; sid?:string; conflict?:boolean; target:string; key:string; queue:ChatQueue; link:QueueLink; timer?:NodeJS.Timeout; pumping:boolean; stopping?:boolean; waiting?:{lease:MainLease; grant:Dispatch; delivered:Promise<void>}; abort?:AbortController }
let host:Host|undefined, opening:Promise<Host>|undefined, closing = false, changing = 0;
let switchGeneration = 0, refreshAfterSwitch = false;
// Count arrivals synchronously, before open() yields. A later resend cannot steal an
// earlier submit's place while it is still preparing its durable receipt.
const submissions=new DesktopSubmissions();
let incomingSubmissions = 0;
/** Use the running CLI's fixed launch directory, not shell cd or the focused editor. */
function historyCwd(): string | undefined {
    const process = routes.normal.process;
    return (process?.isRunning() ? process.getCwd?.() : undefined) || chatSessionState.cwd || getChatCliConfigService()?.getConfig().cwd;
}

/** The remote epoch is an operation fence, not a disk key. Never route via reported shell cwd. */
function target():string { return mainRemoteRuntime.remoteTarget(); }
function location(cwd?:string,configDir?:string):MainLocation {
    const storage=getExtensionContext()?.storageUri;
    if(!storage)throw Error('当前窗口没有工作区私有存储，不能保存队列。');
    const config=getChatCliConfigService()?.getConfig();
    const folders=vscode.workspace.workspaceFolders;
    const launch=cwd || historyCwd() || (folders?.length===1 ? folders[0].uri.fsPath : undefined);
    if(!launch)throw new MainIdentityConflict();
    return {root:storage.fsPath,workspaceId:storage.toString(),cwd:launch,configDir:configDir ?? config?.cliEnv?.CLAUDE_CONFIG_DIR};
}
function sameLocation(a:MainLocation,b:MainLocation):boolean {
    return a.root===b.root && a.workspaceId===b.workspaceId && a.cwd===b.cwd && a.configDir===b.configDir;
}
// Validation gates new admissions only. Already admitted turns still own their writer and results.
function here(h:Host):boolean {
    if (closing || !h || h!==host || h.target!==target() || h.sid!==chatSessionState.sessionId) return false;
    try {return sameLocation(location(),h.location);} catch {return false;}
}
function remember(binding:MainBinding):void {
    const changed=chatSessionState.queueGeneration!==binding.identity.generation;
    chatSessionState.queueGeneration=binding.identity.generation;
    chatSessionState.queueScope=binding.scope;
    if (changed) fileResults()?.refresh();
}
/** Only the saved, still-selected legacy conversation may claim its exact old checkpoint. */
async function resolveCurrent(loc:MainLocation,sid?:string):Promise<MainBinding> {
    if(sid!==undefined && !validMainSid(sid))throw new MainIdentityConflict();
    const cached=getExtensionContext()?.workspaceState.get<PersistedChatSession>('claudeRouter.chat.session.v1');
    const exact=cached?.version===1 && cached.sessionId===sid && cached.cwd===loc.cwd;
    if(exact && (cached.queueGeneration!==undefined || cached.queueScope!==undefined)){
        if(!cached.queueGeneration || !cached.queueScope)throw new MainIdentityConflict();
        return resolveMainBinding(loc,sid,{pointer:{generation:cached.queueGeneration,scope:cached.queueScope}});
    }
    let legacyEpoch:string|undefined;
    if(exact && sid && cached.remoteTargetEpoch && cached.remoteTargetEpoch===chatSessionState.remoteTargetEpoch
        && await getChatCliSessionStore()?.readSessionId(loc.cwd,'normal')===sid
        && await confirmsNativeSession(join(resolveClaudeProjectDir(loc.cwd,loc.configDir),sid+'.jsonl'),sid)) {
        legacyEpoch=cached.remoteTargetEpoch;
    }
    return resolveMainBinding(loc,sid,{legacyEpoch});
}
/** Check real occupancy (including an unfinished remote command), never equate idleness with terminal evidence. */
function ready(ownPreparing = false,replaceWait=false):boolean {
    return !isCliUpdateInProgress() && !isAnyRouteBusy() && !pendingAskUserRequests.size && !queuePermissionPending()
        && (replaceWait || (!AutoContinueScheduler.hasPendingWork() && !requestRecoveryController.hasPendingRecovery()))
        && !getTokenBudgetServiceRef()?.isCompactionInFlight(routes.normal.sessionId)
        && (!mainRemoteToken.commandId || mainRemoteToken.completed === true)
        && (ownPreparing || !hasConversationSend(mainRemoteToken));
}
/** Idle cleanup requires the original in-memory writer, not merely a missing run ID. */
function idleMain(h:Host,w=h.waiting){
    return {
        session:()=>here(h) && (!routes.normal.sessionId || routes.normal.sessionId===h.sid) ? h.sid : undefined,
        confirmSession:async (sid:string)=>await mainResumeId(h.location.cwd).catch(()=>undefined)===sid,
        outcome:(id:string)=>w && h.waiting===w && mainLease()===w.lease && w.grant.executionId===id && !h.abort && !h.stopping
            && here(h) && ready() && !getLlsTaskService()?.hasActiveWorkflow() && w.lease.terminal!=='stopped'
            ? w.lease.terminal ?? 'unknown' as const : undefined,
        // The last admitted composer generation identifies this physical attempt even after its live ID clears.
        // Recheck on the CLI start lane. withMainQueueStop itself owns h.stopping during that second check.
        forceTarget:(id:string)=>{
            const adapter=routes.normal.adapter;
            if (!w || h.waiting!==w || mainLease()!==w.lease || w.grant.executionId!==id || !w.lease.owner || !adapter
                || staleQueueResult(getRecoveryAdapterIdentity(adapter)) || !routes.normal.process?.isRunning() || !here(h)
                || h.abort || changing || resendPending() || isCliUpdateInProgress() || hasConversationSend(mainRemoteToken)
                || adapter.inNotificationTurn || mainHasBackgroundTasks() || isAnyRouteBusy()
                || mainRemoteToken.commandId || pendingAskUserRequests.size || queuePermissionPending() || terminalOutcome(w)) return;
            return w.lease.runId;
        },
        forceNext:async (current:()=>boolean)=>{
            if(h.stopping || h.pumping || !current())throw Error('STALE_TARGET');
            await mainRemoteRuntime.stopRemote!(current);
        },
        release:()=>{if(w && h.waiting===w){releaseMain(w.lease);h.waiting=undefined;}}
    };
}
const lastAvailability = new WeakMap<Host,string>();
/** Publish the live positions and retained failures, not the unbounded receipt history. */
function publish(h:Host):void {
    if (!here(h)) return;
    const source=h.queue.snapshot();
    const idle=idleMain(h);
    const snapshot = desktopQueueView(source,idle.outcome,h.waiting?.grant,!!h.sid);
    const recovery=!mainComposerRunID() && !h.stopping ? desktopRecovery(h.queue,source,idle) : undefined;
    if (recovery) snapshot.recovery=recovery;
    lastAvailability.set(h,JSON.stringify([snapshot.idleId,snapshot.recovery]));
    const editors = new Set(source.items.filter(i=>i.state==='editing' && i.editor==='main-view').map(i=>i.itemId));
    for (const row of snapshot.items) if (row.state==='editing') row.editableHere=editors.has(row.itemId);
    void getChatViewHost()?.postMessage({type:'queue/snapshot',snapshot});
    warnUnverified(h);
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
/** Acquire the target writer while the old host still owns its slot. Inactive candidates
 * cannot publish, pump, authorize actions or deliver recovered results to the old runtime. */
async function acquire(loc:MainLocation,binding:MainBinding,sid:string|undefined,epoch:string):Promise<Host> {
    let h:Host;
    const link=new QueueLink(mainRemoteRuntime);
    const queue=await ChatQueue.open(loc.root,binding.identity,{
        captureFile:(text,binding)=>captureFileInput(mainRemoteRuntime,'main',text,binding),
        isCurrent:()=>here(h) && !h.conflict,
        canWrite:()=>!h.stopping && !h.conflict && ready(!!h.abort && mainLease()===h.waiting?.lease),
        admissionBlocked:()=>changing>0 || resendPending() || !!h.conflict,
        stopping:()=>!!h.stopping,
        canReview:()=>!h.waiting && !h.abort && !mainLease(),
        followUp:item=>{
            const w=h.waiting,id=item.execution?.id;
            if (!id || h.abort || h.stopping || changing || resendPending() || !here(h) || !ready(false,true)) return;
            const timer=AutoContinueScheduler.followUpWait(), scheduler=getAutoContinueScheduler();
            if (!timer || (timer!=='idle' && !scheduler)) return;
            const wait=requestRecoveryController.followUpWait(id,timer!=='idle');
            if (!wait) return;
            if (item.state==='running') {
                const outcome=w && terminalOutcome(w);
                if (!w || mainLease()!==w.lease || w.grant.executionId!==id || !w.lease.owner || !routes.normal.adapter
                    || w.grant.continuationId!==item.execution?.continuationId || staleQueueResult(getRecoveryAdapterIdentity(routes.normal.adapter))
                    || (outcome && outcome!=='unknown')) return;
            } else if (w || mainLease()) return;
            return {attempt:JSON.stringify([w?.lease.runId,w?.lease.owner?.turnId,w?.lease.owner?.cycle,wait,timer]),release:()=>{
                if (timer!=='idle') scheduler?.cancel('explicit queue follow-up');
                if (wait!=='idle') requestRecoveryController.cancelRecovery('explicit queue follow-up');
                if (w && h.waiting===w) { releaseMain(w.lease); h.waiting=undefined; }
            }};
        },
        recovery:()=>requestRecoveryController,
        predecessor:()=>mainRemoteToken.target===h.target && !mainRemoteToken.completed ? mainRemoteToken.predecessor : undefined,
        changed:()=>{if(here(h)){publish(h);wake(h);}},
        desktopBinding:()=>desktopQueueBinding(mainRemoteRuntime),
        canDispatchRemote:link.allowed,confirmRemote:link.confirm,
        committed:(q,event)=>{if(h && here(h))link.committed(q,event);},
        captureHistory:()=>captureHistory(historyCwd(),'main'),finalReply:()=>finalAssistantReply(chatSessionState.messages)
    },true);
    h={target:epoch,key:queue.id,queue,pumping:false,link,binding,location:loc,sid};
    return h;
}
function warnUnverified(h:Host):void {
    const presenter=getChatViewHost();
    if(h.binding.unverified && presenter){
        h.binding.unverified=false;
        void presenter.postMessage({type:'toast',level:'warn',viewGeneration:presenter.mainHistoryGeneration,
            text:'未能确认原队列归属，旧记录已保留。当前会话将使用独立队列。'});
    }
}
/** The binding and the private pointer must both be durable before first admission. */
async function open():Promise<Host> {
    if (changing || closing) throw new Error('会话正在切换，草稿已保留。');
    if (host && here(host)) {
        if(host.conflict)throw new MainIdentityConflict();
        return host;
    }
    if (opening) return opening;
    const epoch=target(),loc=location(),sid=chatSessionState.sessionId;
    const valid=()=>!closing && !changing && epoch===target() && sid===chatSessionState.sessionId && sameLocation(loc,location());
    opening=(async()=>{
        const binding=await resolveCurrent(loc,sid);
        if(!valid())throw Error('STALE_TARGET');
        if(host)await retire(host);
        const candidate=await acquire(loc,binding,sid,epoch);
        try {
            if(!valid())throw Error('STALE_TARGET');
            remember(binding);
            await flushPersistedChatSession();
            if(!valid())throw Error('STALE_TARGET');
            host=candidate;
        } catch(error){await candidate.queue.close();throw error;}
        warnUnverified(candidate);
        return candidate;
    })();
    try { return await opening; } finally { opening = undefined; }
}
/** Reserve an exact target before stopping the departing CLI. Both queue locks remain
 * owned through pointer publication; the candidate cannot dispatch until installed. */
export async function selectMainHistory(next:{cwd:string;configDir?:string;sid?:string;messages:ChatMessage[]},
    stop:()=>Promise<void>, reset:()=>Promise<unknown>):Promise<void> {
    await opening?.catch(()=>{});
    const previous=host, source=target(), oldSid=chatSessionState.sessionId || routes.normal.sessionId;
    const {cwd,sid,messages}=next, epoch=randomUUID();
    const loc=getExtensionContext()?.storageUri ? location(cwd,next.configDir) : undefined;
    const store=getChatCliSessionStore();
    const check=()=>{
        const cfg=getChatCliConfigService()?.getConfig();
        if(closing || host!==previous || source!==target() || (cfg?.cwd && cfg.cwd!==cwd)
            || (loc && !sameLocation(loc,location(cwd))))throw Error('STALE_TARGET');
    };
    let candidate:Host|undefined, installed=false;
    try {
        if(loc){
            // Resolve the departing owner as well on a cold switch (legacy pointer migration).
            if(previous && here(previous)){
                const old=await resolveMainBinding(previous.location,previous.sid,{pointer:{scope:previous.binding.scope,generation:previous.binding.identity.generation}});
                if(queueKey(old.identity)!==previous.key)throw new MainIdentityConflict();
            }else if(!previous && oldSid && validMainSid(oldSid) && chatSessionState.cwd===cwd){
                await resolveCurrent(loc,oldSid);
            }
            check();
            const binding=await resolveMainBinding(loc,sid,{fresh:!sid});
            check();
            if(previous && previous.key===queueKey(binding.identity)){
                if(!here(previous) || previous.conflict || previous.sid!==sid)throw new MainIdentityConflict();
                candidate=previous;
            }else candidate=await acquire(loc,binding,sid,'main:'+epoch);
        }
        if(candidate){
            if(await mainScope(candidate.location)!==candidate.binding.scope)throw new MainIdentityConflict();
            await candidate.queue.checkWriter();
        }
        check();
        await stopForHistoryChange(stop,!sid || sid!==oldSid || candidate!==previous);
        check();await reset();check();
        const pointer={cwd,reportedCwd:cwd,sessionId:sid,remoteTargetEpoch:epoch,messages,
            queueScope:candidate?.binding.scope,queueGeneration:candidate?.binding.identity.generation};
        // Write the CLI pointer only after the target lock is held. Roll it back if
        // workspaceState cannot commit. Never substitute a fresh writer for a failed save.
        let wrote=false;
        try {
            if(cwd && store){
                if(sid)await store.writeSessionId(cwd,sid,'normal');else await store.clearSessionId(cwd,'normal');
                wrote=true;
            }
            check();await persistMainSelection(pointer);check();
        }catch(error){
            try {
                if(wrote && store){
                    if(oldSid)await store.writeSessionId(cwd,oldSid,'normal');else await store.clearSessionId(cwd,'normal');
                }
                await flushPersistedChatSession();
            }catch{if(previous)previous.conflict=true;warn('会话指针保存结果待核对，已停止自动派发。');}
            throw error;
        }
        interruptMainRemote(false);
        Object.assign(chatSessionState,pointer,{activeAssistantMessageId:undefined});
        if(candidate)candidate.target='main:'+epoch;
        host=candidate;installed=true;
        if(previous && previous!==candidate)await retire(previous);
        // Publish the ownership notice only with the new generation's first snapshot.
    }finally{
        if(!installed && candidate && candidate!==previous)await candidate.queue.close();
    }
}

/** The first native announcement may name an anonymous writer, never relabel a
 * different conversation. On conflict leave both checkpoints and their locks intact. */
export async function bindMainSession(sid:string,cwd:string,adapter:unknown):Promise<boolean>{
    if(!getExtensionContext()?.storageUri)return true;
    const epoch=target();
    if(opening)await opening.catch(()=>{});
    // The CLI may announce its first SID before webview/ready after a restart. Acquire
    // the cached provisional writer first; never attach that pointer to a fresh disk key.
    if(!host && !chatSessionState.sessionId && chatSessionState.queueGeneration){
        try {await open();}catch{warn('未能确认原队列归属，已保留原记录。');return false;}
    }
    const h=host;
    const current=()=>!closing && target()===epoch && h===host && adapter===routes.normal.adapter;
    if(!current())return false;
    if(!h)return validMainSid(sid) && (!chatSessionState.sessionId || chatSessionState.sessionId===sid);
    if(h.sid===sid && !h.conflict && h.location.cwd===cwd && here(h))return true;
    try{
        if(!validMainSid(sid) || h.sid || !here(h) || h.conflict || !sameLocation(h.location,location(cwd)))throw new MainIdentityConflict();
        const bound=await resolveMainBinding(h.location,sid,{promote:h.binding});
        if(!current() || !here(h) || queueKey(bound.identity)!==h.key)throw new MainIdentityConflict();
        h.binding=bound;h.sid=sid;remember(bound);
        return true;
    }catch{
        if(current()){
            h.conflict=true;
            await h.queue.holdForSwitch().catch(()=>{});
            warn('未能确认原队列归属，请核对历史会话。原队列已保留，不会合并或自动重发。');
        }
        return false;
    }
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

/** A late CLI receipt is read-only with respect to stdin. It must match both the
 * still-bound adapter and the original live message; a review or switch wins. */
export async function lateMainResult(identity:RecoveryIdentity, result:CliTurnResult, segments:ChatMessage['segments']):Promise<void> {
    const h=host, adapter=routes.normal.adapter, status=cliOutcome(result);
    if (!h || !adapter || !result.reply?.turn || status==='unknown') return;
    const current=()=>{
        const bound=getRecoveryAdapterIdentity(adapter);
        return !changing && !h.stopping && !h.conflict && here(h) && routes.normal.adapter===adapter && !!bound
            && bound.turnId===identity.turnId && bound.cliInstanceId===identity.cliInstanceId
            && bound.generation===identity.generation && bound.cycle===identity.cycle && bound.sessionId===identity.sessionId
            && (!result.sessionId || result.sessionId===identity.sessionId);
    };
    if (!current()) return;
    const waiting=h.waiting;
    if (waiting && waiting.lease.terminal==='unknown' && waiting.lease.reply?.turn===result.reply.turn) {
        if (h.abort) await waiting.delivered;
        if (!current() || h.waiting !== waiting || mainLease() !== waiting.lease || waiting.lease.terminal !== 'unknown') return;
        // The timer may not yet have published the inconclusive result.
        await settleMainTurn(h,waiting,'unknown');
    }
    if (mainLease() || !current()) return;
    if (await h.queue.lateResult(result.reply,status,segments,owner=>current() && !mainLease()
        && chatSessionState.messages.includes(owner)) && here(h)) publish(h);
}

/** Execute a frozen grant on the original chain. Start() invokes the actual adapter synchronously, then awaits its pipe receipt. */
async function deliver(h:Host, grant:Dispatch, attachments?:ChatComposerAttachment[], composerText = grant.text, observe?:CliWriteObserver):Promise<boolean> {
    if (!here(h) || h.stopping || !h.queue.ownsClaim(grant)) return false;
    let invoked = false;
    const abort = new AbortController();
    const lease:MainLease = {id:grant.executionId,
        modelResponse:at => {
            if (h.waiting?.lease !== lease || h.stopping || host !== h || changing) return;
            const update = modelResponseUpdate(grant,at);
            if (update && here(h)) void getChatViewHost()?.postMessage(update);
        },
        trackAssistant:(message,turn) => h.queue.trackAssistant(grant.executionId,message,turn),
        observeReply:(message,turn,status,proof) => h.queue.observeReply(grant.executionId,message,turn,status,proof),
        write:async start => {
            let pipe:Promise<void>|undefined;
            const ok = await h.queue.write(grant, () => {
                invoked = true; pipe = start(); void pipe.catch(() => {});
                return {runId:grant.executionId};
            });
            if (!ok) throw new Error('队列已暂停或目标不再可写');
            await pipe;
        }
    };
    let completeDelivery!:()=>void;
    const delivered = new Promise<void>(resolve => { completeDelivery = resolve; });
    try {
        // A relay can arrive during the claim fsync. Nothing has been displayed, resolved or sent yet.
        if (isAnyRouteBusy() && !routes.normal.pendingTurns && !mainLease()) {
            if (await h.queue.deferUnstarted(grant) || !here(h) || !h.queue.ownsClaim(grant)) return false;
        }
        if (!ready()) throw new Error('已有其他任务占用主区，本次未写入');
        reserveMain(lease); h.waiting = {lease,grant,delivered}; h.abort = abort;
        const current = () => here(h) && !abort.signal.aborted && mainLease() === lease;
        const saved = grant.attachments?.length ? await h.queue.resolveDispatch(grant,true) : attachments;
        const prompt = buildPromptWithAttachments(composerText,saved,!!grant.attachments);
        await sendUserMessageToCli(prompt,{composerInput:composerText, queueLease:lease,signal:abort.signal,isTargetCurrent:current,sourceAttachments:saved,observe,
            fileInput:h.queue.takeFileInput(grant),fileDispatch:grant,
            beforeSend:async () => {
                const segments = await buildUserDisplaySegments(grant.attachments ? composerText : prompt,saved,!!grant.attachments);
                if (!current() || !ready(true)) throw new Error('原会话暂不可写');
                const id=attachmentRowId(grant);
                const managed=grant.attachments?.length ? {id,binding:canBindAttachments(grant.attachments)
                    ? bindAttachments(grant,id) : undefined} : undefined;
                lease.user = await appendLocalChatMessage('user',managed ? composerText : prompt,segments,undefined,!!managed,managed);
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
    if (!here(h) || changing || resendPending() || h.timer || h.pumping) return;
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
/** Only evidence for this execution can end it. An intermediate successful workflow turn is not final. */
function terminalOutcome(w:NonNullable<Host['waiting']>):MainLease['terminal'] {
    const recovery = requestRecoveryController.getSnapshot();
    if (recovery && recovery.turnId === w.lease.owner?.turnId && ['recovering','waiting_recovery','native_retry'].includes(recovery.state)) return;
    const outcome = w.lease.terminal;
    if (outcome !== 'succeeded') return outcome;
    // A terminal failure of the dedicated summary cannot be turned into a successful task
    // by an empty success wrapper. Otherwise ready() waits for manual retry forever.
    if (recovery?.lastFailure?.stage==='compaction' && requestRecoveryController.failedAttempt(w.grant.executionId)) return 'failed';
    if (!ready()) return;
    if (!getLlsTaskService()?.hasActiveWorkflow()) return outcome;
    return AutoContinueScheduler.isPausedForNoProgress() ? 'failed' : undefined;
}
/** A single pump per host; terminal and head transitions use the queue's versioned serialized lane. */
async function pump(h:Host):Promise<void> {
    if (!here(h) || changing || resendPending() || h.pumping || h.stopping) return;
    h.pumping = true;
    try {
        const w = h.waiting;
        if (w && !h.abort) {
            const outcome = terminalOutcome(w);
            if (outcome) await settleMainTurn(h,w,outcome);
            else if (!mainComposerRunID()) {
                // A lost run ID or a replacement recovery timer need not change the checkpoint version.
                const idle=idleMain(h,w), recovery=desktopRecovery(h.queue,h.queue.snapshot(),idle);
                const availability=JSON.stringify([idle.outcome(w.grant.executionId) ? w.grant.executionId : undefined,recovery]);
                if (lastAvailability.get(h)!==availability) publish(h);
            }
        }
        if (here(h) && !changing && !resendPending() && !h.waiting && ready() && !h.queue.snapshot().pausedReason) {
            const grant = await h.queue.claim();
            if (grant || h.queue.snapshot().pausedReason) publish(h);
            if (grant) await deliver(h,grant);
        }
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
    if (original) original.lease.stopping=true;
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
        if (original) delete original.lease.stopping;
        h.stopping = false;
        if (here(h)) { publish(h); wake(h); }
    }
}
/** Reserve before the ordered Webview lane yields. An already admitted submission wins;
 * later desktop/remote sends and timer wakes must not jump the handoff. */
export function beginMainResend(row:ChatMessage, current:()=>boolean) {
    const h=host, w=h?.waiting, run=mainComposerRunID(), epoch=target();
    const process=routes.normal.process, adapter=routes.normal.adapter, owner=w?.lease.owner;
    const sid=chatSessionState.sessionId, cwd=chatSessionState.cwd, routeSid=routes.normal.sessionId;
    const sourceCurrent=()=>{
        const configured=getChatCliConfigService()?.getConfig().cwd;
        return !changing && !closing && !opening && host===h && target()===epoch && current()
            && chatSessionState.sessionId===sid && chatSessionState.cwd===cwd && routes.normal.sessionId===routeSid
            && (!sid || !routeSid || routeSid===sid) && (!cwd || !configured || cwd===configured);
    };
    const check=()=>{
        if (!sourceCurrent() || isCliUpdateInProgress()
            || pendingAskUserRequests.size || queuePermissionPending() || AutoContinueScheduler.hasPendingWork()
            || requestRecoveryController.hasPendingRecovery() || getTokenBudgetServiceRef()?.isCompactionInFlight(routes.normal.sessionId)
            || mainHasBackgroundTasks() || (mainRemoteToken.commandId && !mainRemoteToken.completed)
            || getLlsTaskService()?.hasActiveWorkflow()) throw Error('RESEND_BUSY');
    };
    check();
    if (incomingSubmissions || (h && (!here(h) || h.stopping || h.abort || h.pumping)) || mainLease()!==w?.lease || hasConversationSend(mainRemoteToken)
        || (!h && getExtensionContext()?.storageUri) || (!w && (run || h?.queue.hasWork()))) throw Error('RESEND_BUSY');
    const owned=()=>{
        if(!w)return !mainLease() && !mainComposerRunID();
        const bound=adapter && getRecoveryAdapterIdentity(adapter);
        return h?.waiting===w && mainLease()===w.lease && w.lease.owner===owner && w.lease.user===row && !!owner && !!bound
            && owner.turnId===bound.turnId && owner.generation===bound.generation && owner.cycle===bound.cycle
            && owner.cliInstanceId===bound.cliInstanceId && process===routes.normal.process && adapter===routes.normal.adapter;
    };
    const checkQueue=()=>{
        check();
        const s=h?.queue.snapshot();
        if (!owned() || s?.pausedReason || s?.items.some(i=>i.state==='waiting'||i.state==='editing'))throw Error('RESEND_BUSY');
        if(w){
            const active=s?.items.find(i=>i.itemId===s.activeItemId);
            if(!active || active.remote || active.state!=='running' || active.itemId!==w.grant.itemId || active.revision!==w.grant.revision
                || active.execution?.id!==w.grant.executionId || active.execution.runId!==w.grant.executionId
                || (!w.lease.terminal && (!run || w.lease.runId!==run || mainComposerRunID()!==run || !process?.isRunning()))
                || (w.lease.terminal && w.lease.terminal!=='succeeded')) throw Error('RESEND_BUSY');
        }else if(s?.activeItemId)throw Error('RESEND_BUSY');
    };
    checkQueue();
    const ticket=reserveResend();
    const canWrite=()=>{
        try { check(); } catch { return false; }
        return ownsResend(ticket) && !mainLease() && !h?.waiting && !h?.queue.hasWork() && !h?.queue.snapshot().pausedReason && ready(true);
    };
    return {ticket, owner,
        valid:()=>ownsResend(ticket) && sourceCurrent() && !mainLease() && !h?.waiting,
        async attachments(nextId:string){
            const original=cacheAttachmentRow(row);
            if(!original.privateAttachmentPrompt)return;
            if(!h || (w && (w.lease.user!==row || original.attachmentBinding?.executionId!==w.grant.executionId))) throw new QueueAttachmentError();
            return h.queue.resendAttachments(original,nextId,()=>ownsResend(ticket) && sourceCurrent());
        },
        async transfer(stop:(valid:()=>boolean)=>Promise<void>){
            if (cwd) {
                const selected=await mainResumeId(cwd);
                if (sid && selected && sid!==selected) throw Error('STALE_TARGET');
                checkQueue();
            }
            if(h)await h.queue.readCommitted(()=>ownsResend(ticket) && current());
            checkQueue();
            if(h && w){
                await w.delivered;
                checkQueue();
                if(!w.lease.terminal){
                    const valid=()=>{
                        try{ checkQueue(); }catch{return false;}
                        return ownsResend(ticket) && !w.lease.terminal && mainComposerRunID()===run;
                    };
                    await withMainQueueStop(async()=>{
                        try{await stop(valid);}catch(error){
                            if(!(error instanceof Error && error.message==='STALE_TARGET' && w.lease.terminal==='succeeded'))throw error;
                        }
                    });
                }
                // stopMainCliTurn detaches the old adapter. A result captured before that detach
                // belongs to the original lease, even when it arrived during process.stop().
                if(h.waiting===w && mainLease()===w.lease && w.lease.owner===owner && terminalOutcome(w)==='succeeded') {
                    await settleMainTurn(h,w,'succeeded');
                }
                const old=h.queue.snapshot().items.find(i=>i.itemId===w.grant.itemId);
                if(old?.execution?.id!==w.grant.executionId || !['succeeded','cancelled'].includes(old.state))throw Error('RESEND_BUSY');
            }
            if(!canWrite())throw Error('RESEND_BUSY');
        },
        canWrite,
        release(){releaseResend(ticket);if(h && here(h))wake(h);}
    };
}
export type MainResend = ReturnType<typeof beginMainResend>;

/** Before admission there is no confirmed stop. Keep a cancelled preparation pending, not replayable. */
export function stopMainQueue():Promise<void> {
    const h = host; if (!h || !here(h) || !h.abort || h.stopping) return Promise.resolve();
    h.abort.abort(); return h.queue.pause('stopped').then(() => publish(h));
}
/** Invalidate earlier detail reads immediately. Only the outermost release re-evaluates
 * the current queue, and it never resumes work or copies pause state from a snapshot. */
export function beginQueueSwitch():()=>Promise<void> {
    switchGeneration++;
    changing++;
    let done:Promise<void>|undefined;
    const originalTarget = target();
    if (opening) refreshAfterSwitch = true;
    const release = async () => {
        try {
            if (target() !== originalTarget) refreshAfterSwitch = true;
            if (host && host.target !== target()) await retire(host);
        } finally {
            changing--;
            if (!changing && !closing) {
                await opening?.catch(() => {});
                if (!changing && !closing) {
                    // A rejected request on a cold view must not open or recover an unrelated checkpoint.
                    const refresh = refreshAfterSwitch;
                    refreshAfterSwitch = false;
                    if (host && here(host)) { publish(host); wake(host); }
                    else if (refresh) await receiveMainQueue({type:'queue/read'});
                }
            }
        }
    };
    return () => done ??= release();
}

/** Called on the ordered lane only after validating the selected history. The old identity
 * remains current until the stop and any outstanding writer checkpoint have both settled. */
export async function stopForHistoryChange(stop:()=>Promise<void>, leaving:boolean):Promise<void> {
    const h = host;
    if (!h || !here(h)) return stop();
    if (h.stopping) throw Error('STALE_TARGET');
    h.stopping = true;
    try {
        const w = h.waiting;
        if (w && !h.abort && w.lease === mainLease()) {
            const outcome = terminalOutcome(w);
            if (outcome) await settleMainTurn(h,w,outcome);
        }
        // A write not yet invoked can be returned to waiting. Never retry an issued pipe write.
        await h.queue.holdForSwitch(leaving);
        h.abort?.abort();
        if (w && !w.lease.owner) await w.delivered;
        await stop();
        if (w && w.lease.owner) await w.delivered;
        if (w && h.waiting === w && mainLease() === w.lease) {
            await settleMainTurn(h,w,terminalOutcome(w) ?? 'unknown');
        }
    } catch (error) {
        warn('切换会话未完成，请核对原会话及任务状态；不会自动重发。');
        throw error;
    } finally {
        h.stopping = false;
    }
}
/** Expose the same queue to an authenticated remote intent without requiring a visible Webview. */
export async function receiveMainRemoteQueue(r: RemoteQueueInput, c: RemoteQueueContext) {
    const generation=switchGeneration, epoch=target();
    const reading=isResultRead(r.op);
    const h = reading ? host : await open();
    if (!h) throw Error('STALE_TARGET');
    const active=()=>generation===switchGeneration && epoch===target() && !changing && !resendPending() && here(h) && !h.conflict;
    const current=()=>active() && c.current();
    if (!current()) throw Error('STALE_TARGET');
    const pinned={...c,current,liveGrant:()=>epoch===target() && here(h) && !h.conflict && c.liveGrant()};
    if (reading) return readRemoteResults(h.queue,r,pinned,(target,valid)=>readQueueResult(h.queue,target,historyCwd,valid));
    h.link.observe(pinned);
    const {dispatch,...response} = await remoteQueueOperation(h.queue,r,pinned,valid => mainRemoteRuntime.stopRemote!(valid),
        () => mainRemoteRuntime.remoteRunID?.(),() => {if(active())publish(h);},idleMain(h));
    if (!current()) {
        if (dispatch?.continuationId && await h.queue.refuse(dispatch)) publish(h);
        throw Error('STALE_TARGET');
    }
    c.runAfterReply(() => {
        if (!active() && !dispatch?.continuationId) return;
        if (!dispatch) return wake(h);
        void deliver(h,dispatch).then(async ok=>{
            if (!ok && dispatch.continuationId && await h.queue.refuse(dispatch)) publish(h);
        }).catch(()=>warn('队列未能安全写入。'));
    });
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
    return changing > 0 || resendPending() || !!opening || (!!host && here(host) && host.queue.hasWork());
}

/** Return only the current queue revision, without opening a checkpoint or exposing item data. */
export function mainQueueVersion(): number | undefined {
    return host && here(host) ? host.queue.version : undefined;
}

/** Close local scheduling before extension shutdown; never clear private snapshots. */
export async function closeMainQueue():Promise<void> { closing = true; await opening?.catch(() => {}); if (host) await retire(host); }
// One volatile composer slot on the selected writer, separate from submission evidence.
// Like an editor draft, it dies with its owner and is never serialized or broadcast.
const drafts=new WeakMap<Host,Extract<MainDraftRequest,{type:'composer/pendingDraft'}>>();
export function receiveMainDraft(m:MainDraftRequest):void {
    const h=host,presenter=getChatViewHost();
    if(!h || changing || !here(h) || h.key!==m.queueId || !presenter?.getRemoteOfficeTarget?.()
        || !m.viewGeneration || presenter.mainHistoryGeneration!==m.viewGeneration
        || typeof m.receiptKey!=='string' || !/^[\w.:-]{16,128}$/.test(m.receiptKey))return;
    const previous=drafts.get(h);
    const same=previous?.submissionId===m.submissionId && previous?.receiptKey===m.receiptKey;
    if(m.type==='composer/recoverDraft'){
        if(same && previous?.draft)void presenter.postMessage({type:'composer/recoveredDraft',queueId:h.key,
            submissionId:m.submissionId,viewGeneration:m.viewGeneration,draft:previous.draft});
    }else if(!m.draft){
        if(same)drafts.delete(h);
    }else if(typeof m.draft.text==='string' && Array.isArray(m.draft.attachments))drafts.set(h,m);
}

/** Receive a typed intention from the actual main view. Invalid/stale requests retain the draft and cannot retarget. */
export async function receiveMainQueue(m:QueueRequest):Promise<void> {
    if (changing && m.type === 'queue/read') { refreshAfterSwitch = true; return; }
    const presenter=getChatViewHost(), view=presenter?.getRemoteOfficeTarget?.(), generation=switchGeneration;
    const owner=host, displayed=presenter?.mainHistoryGeneration;
    if(m.type!=='queue/read' && m.viewGeneration!==displayed)return;
    const sameView=()=>generation===switchGeneration && !closing && getChatViewHost()===presenter
        && presenter?.getRemoteOfficeTarget?.()===view && presenter?.mainHistoryGeneration===displayed;
    const current=()=>sameView() && !changing && host===owner && (!owner || (here(owner) && !owner.conflict));
    if (m.type === 'queue/result') {
        if (!presenter || !view) return;
        const {viewGeneration: _view,...request}=m;
        return replyQueueResult(request,owner?.queue,historyCwd,current,message=>{void presenter.postMessage(message);});
    }
    if (m.type === 'queue/history') {
        if(!current())return;
        return historyPage(m,historyCwd,message=>{if(current())void presenter?.postMessage(message);});
    }
    if (m.type==='queue/submissionStatus') {
        if (!presenter || !view) return;
        return submissions.lookup(m,'main',submissions.viewId(view),owner?.queue,current,
            ()=>!incomingSubmissions && !resendPending() && !mainLease() && !owner?.stopping && ready(),
            reply=>{void presenter.postMessage(reply);});
    }
    const submission = m.type==='queue/submit';
    const record=submission && view ? submissions.begin(m,'main',submissions.viewId(view)) : undefined;
    let admitted=false;
    const receipt=()=>{
        if(!submission || !record || !sameView() || (owner && owner!==host))return;
        const reply=submissionReceipt(m,record.entry);
        if(reply)void presenter?.postMessage(reply);
    };
    if(submission){
        if(!record)return;
        if(record.duplicate){receipt();return;}
        incomingSubmissions++;
    }
    try {
        const selected = m.type==='queue/read' && presenter && view ? {target:target(),sid:chatSessionState.sessionId,cwd:historyCwd()} : undefined;
        const h = selected ? await readDesktopQueue(open,()=>sameView() && !changing && !mainLease() && !host
            && target()===selected.target && chatSessionState.sessionId===selected.sid && historyCwd()===selected.cwd) : await open();
        const live=()=>sameView() && !changing && here(h) && !h.conflict;
        if (!live() || (resendPending() && m.type!=='queue/read') || (m.type !== 'queue/read' && m.queueId !== h.key)) throw new Error('原会话已改变，草稿已保留。');
        if (m.type === 'queue/submit') {
            const entry=record!.entry;
            const directOnly=entry.direct;
            admitted=true;
            const r=await h.queue.submit(m.submissionId,m.text,directOnly,directOnly?[]:m.attachments,undefined,live,entry.owner,true);
            if(!directOnly){submissions.settle(entry,'saved');receipt();}
            publish(h);
            if(r.dispatch){
                const ok=await deliver(h,r.dispatch,directOnly?m.attachments:undefined,r.dispatch.text,
                    directOnly?observeSubmission(entry):undefined);
                if(directOnly){submissions.finishDirect(entry,ok);receipt();}
            }else if(directOnly){submissions.settle(entry,'unknown');receipt();}
        } else if (m.type === 'queue/edit') {
            if (m.action === 'save' && typeof m.text === 'string' && requiresDirectQueueSend({text:m.text})) throw new Error('斜杠命令只能在会话空闲时直接发送。');
            await h.queue.edit(m.action,m.itemId,m.revision,'main-view',m.text,m.attachments,undefined,live,true);
        } else if (m.type === 'queue/pick' || m.type === 'queue/preview') {
            await handleQueueAttachment(h.queue,m,'main-view',live,v=>{if(live())void presenter?.postMessage(v);});
        } else if (m.type==='queue/forceContinue' || m.type==='queue/forceNext') {
            const selected=()=>!!view && owner===h && live() && !presenter?.mainHistoryReadOnly;
            const grant=await recoverDesktop(h.queue,m,idleMain(h),selected,mainComposerRunID);
            if (grant) {
                publish(h);
                if (!selected() || !await deliver(h,grant)) await h.queue.refuse(grant);
            }
        } else if (m.type === 'queue/continueItem') {
            // A continuation must resume the displayed CLI session, never a new or fallback conversation.
            const sid = h.sid;
            const selected = () => !!sid && !!view && h === owner && live() && !presenter?.mainHistoryReadOnly
                && h.sid === sid && (!routes.normal.sessionId || routes.normal.sessionId === sid);
            if (!selected() || await mainResumeId(h.location.cwd) !== sid) throw Error('STALE_TARGET');
            const grant = await h.queue.continueUnknown(m, selected);
            publish(h);
            if (!selected() || !await deliver(h,grant)) await h.queue.refuse(grant);
        } else if (m.type==='queue/stopItem' || m.type==='queue/reviewStop') {
            if(!m.executionId)throw Error('QUEUE_CONFLICT');
            if(m.type==='queue/stopItem'){
                const idle=idleMain(h);
                await h.queue.stopItem(m.itemId,m.revision,m.version,undefined,live,idle.outcome,m.executionId);
                idle.release();
            }else await h.queue.reviewUnknown({...m,hold:true,current:live});
        } else if (m.type === 'queue/pause' || m.type === 'queue/resume') {
            if (m.version !== h.queue.snapshot().queueVersion) throw new Error('队列已更新，请按当前状态操作。');
            if (m.type === 'queue/pause') await h.queue.pause('manual',{version:m.version,current:live});
            else await h.queue.resume(m.version,m.acknowledgeUnknown,undefined,undefined,live);
        }
        if(live())publish(h);
        wake(h);
    } catch (e) {
        if(submission && record && record.entry.state==='processing'){
            if(!admitted && (changing || resendPending() || (owner && owner.key!==m.queueId)))submissions.settle(record.entry,'rejected');
            else await submissions.failed(record.entry,owner?.queue,m.submissionId,current);
            receipt();
        }
        if(!sameView())return;
        if (m.type === 'queue/read') void getChatViewHost()?.postMessage({type:'queue/snapshot',snapshot:null});
        warn(desktopQueueError(e));
        if (host) publish(host);
    } finally {
        if (submission) incomingSubmissions--;
    }
}
