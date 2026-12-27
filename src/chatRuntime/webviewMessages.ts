/**
 * Chat Webview 入站消息分发与出站状态推送。
 *
 * 拆分自 extension.ts：把 `handleChatWebviewMessage` 的逐 case 分发、
 * 各类 `postChat*` 出站推送，以及路由 / 权限模式 / 缓存时长切换收敛到一个模块。
 * 逐 case 行为与拆分前保持等价，仅把跨模块调用改为直接 import 或注入回调。
 *
 * 依赖方向：本模块位于 chatRuntime 的最上层；任务流菜单、浏览器自动放行等
 * 仍留在 extension.ts 的函数通过 {@link configureWebviewMessages} 注入，
 * 避免反向 import 造成循环依赖。
 */
import { receiveMainDraft, receiveMainQueue, beginMainResend, beginQueueSwitch, selectMainHistory, stopMainQueue, withMainQueueStop, ownsMainQueueItem } from '../chatQueue/mainHost';
import { needsReview, resendTarget, type ResendStatus } from './resendStage';
import type { QueueRequest } from '../chatQueue/protocol';
import { requestRecoveryController, postRecoveryState } from './selfHealing';
import { mainLease, queuePermissionPending } from '../chatQueue/mainAdmission';
import * as vscode from 'vscode';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { captureFileInput } from '../fileAssistant/host';
import { notifyRemoteChange } from '../remoteWorkspace/registry';
import { mainRemoteRuntime, mainSessionId, mainRemoteWorkspaceRoot, interruptMainRemote } from '../remoteWorkspace/mainRuntime';
import { listNativeHistory } from './nativeHistoryList';

import { receiveImageMessage, resetImageIdentity } from '../imageTools/entry';
import type { ImageWebviewRequest } from '../imageTools/types';
import { COMMANDS, CONFIG_NAMESPACE, type ChatCacheTtl } from '../constants';
import type { ChatMessage, ChatModelOption, LlsTaskSnapshotPayload, ChatQuickPermissionMode, ChatRoute, ChatRoutedModelSelection, ChatUiLanguage, SessionListItem, WebviewToExtension } from '../chat/protocol';
import { requestUsageRegistry } from './requestUsage';
import { Logger } from '../logger';
import { AUTO_COMPACT_SETTING_KEY } from '../nativeCompactionPolicy';
import { getCodePreviewEnabled, setCodePreviewEnabled } from '../editorAutoOpen';
import { getChatViewHost, getConfigManager, getLlsTaskService } from '../runtime';
import {
    mainResumeId,
    currentChatCliSessionIdSync,
    getChatCliConfigService,
    getChatCliSessionStore,
    restartChatCli,
    restartChatCliPair,
    restartChatRelayAndCli,
    selectChatCli,
    stopSidebarForHistorySwitch,
    stopMainCliTurn,
    postNativeCompactionState,
    scheduleNativeCompactionRefresh
} from './cliLifecycle';
import {
    appendAssistantSegments,
    appendLocalChatMessage,
    chatSessionState,
    ensureSidebarHistoryRestored,
    extractSessionTitle,
    getTokenBudgetServiceRef,
    parseSessionJsonl,
    pushSessionTitleToWebview,
    resolveClaudeProjectDir,
    writeSessionCustomTitle
} from './chatSession';
import {
    appendUserMessageAndSend,
    buildPromptWithAttachments,
    buildUserDisplaySegments,
    handleUserResend,
    openWorkspaceFileReference,
    pickChatContextFiles,
    postActiveEditorAttachmentToChat,
    saveChatUploadedBlob,
    importChatClipboardImages,
    sendUserMessageToCli
} from './chatMessaging';
import { handleAskUserAnswers, replayMainQuestions } from './cliEventHandlers';
import {
    findModelDisplayName,
    handleModelsApplyPair,
    isSelectableModel,
    readEffectiveCompactionModelSelection,
    readEffectiveTaskFlowModelSelection,
    saveTaskFlowModelSelection,
    selectChatModel
} from './modelSelection';
import { chatCliCancelState, chatRouteState, chatSessionRouteById, mainComposerRunID, routes } from './routeState';

/** webviewMessages 需要但仍留在 extension.ts 的协作函数集合。 */
export interface WebviewMessagesDeps {
    /** 打开 LLS CCAI 任务流统一菜单。 */
    openLlsCcaiTaskMenu: () => Promise<void>;
    /** 处理任务流恢复提示的用户选择。 */
    handleTaskFlowRestoreChoice: (choice: 'continue' | 'clear' | 'dismiss') => Promise<void>;
    /** 必要时向 Webview 推送任务流恢复提示。 */
    maybePostTaskFlowRestorePrompt: () => Promise<void>;
    /** 向 Webview 推送浏览器工具自动放行状态。 */
    postBrowserAutoApproveState: () => Promise<void>;
    /** 开启浏览器工具自动放行。 */
    enableBrowserAutoApprove: () => Promise<void>;
    /** 提交后启动 Relay 命中等待计时器。 */
    armHttpExpectation: (prompt: string) => void;
    /** 清除 Relay 命中等待计时器。 */
    clearHttpExpectation: (reason: string) => void;
    /** 取消自愈流程排队中的静默重发任务。 */
    cancelPendingResend: (reason: string) => void;
    /** 取消任务流自动续跑调度，参数为取消原因。 */
    cancelAutoContinue: (reason: string) => void;
}

/** 已注入的协作函数集合，未装配前访问会抛错。 */
let deps: WebviewMessagesDeps | undefined;

/**
 * 会改变当前会话或重启 CLI 的 Webview 消息串行队列。
 *
 * VS Code 不会等待上一条 onDidReceiveMessage 的 Promise；切换会话尚在读取历史、
 * 写 sessionId 和重启 CLI 时，紧接着的发送可能先落到旧进程。队列保证这些操作
 * 严格按 Webview 到达顺序完成，同时不阻塞取消、日志和 AskUserQuestion 回答。
 */
let orderedMessageQueue: Promise<void> = Promise.resolve();
let activeResend:string|undefined;

/** 装配 webviewMessages 依赖，必须在 activate 早期调用一次。 */
export function configureWebviewMessages(value: WebviewMessagesDeps): void {
    deps = value;
}

/** 读取已装配的依赖，未装配时抛出明确错误便于定位装配顺序问题。 */
function requireDeps(): WebviewMessagesDeps {
    if (!deps) throw new Error('webviewMessages 尚未装配');
    return deps;
}


/** 切换当前 Chat 路由并通知 Webview。 */
export async function switchChatRoute(route: ChatRoute, reason: string): Promise<void> {
    if (chatRouteState.active === route) return;
    chatRouteState.active = route;
    Logger.info(`[chat-route] switched to ${route}: reason=${reason}`);
    await getChatViewHost()?.postMessage({ type: 'route/changed', route });
}

/** Stop the exact confirmed remote turn, cancelling local recovery/continuation before stopping its CLI. */
export async function stopMainFromRemote(stillCurrent: () => boolean): Promise<void> {
    if (!stillCurrent()) throw new Error('STALE_TARGET');
    await withMainQueueStop(() => stopMainCliTurn(stillCurrent, () => {
        chatCliCancelState.requested = true;
        requireDeps().clearHttpExpectation('remote_stop');
        requireDeps().cancelPendingResend('remote_stop');
        requireDeps().cancelAutoContinue('remote_stop');
        getTokenBudgetServiceRef()?.releaseCliCompactions(currentChatCliSessionIdSync(), 'remote stop');
    }, () => interruptMainRemote('stopped')));
}

const pendingLocalSends = new Set<AbortController>();

/** Track each queued local send until CLI write or refusal; neither outcome replays the request. */
async function dispatchLocalSend(message: Extract<WebviewToExtension, { type: 'user/send' }>, signal: AbortSignal): Promise<void> {
    let accepted = false;
    try {
        signal.throwIfAborted();
        if ((await import('../setup/gate')).isCliUpdateInProgress()) throw new Error('CLI 更新中，本条消息未发送。请在更新完成后手动发送。');
        const config = getChatCliConfigService()?.getConfig();
        if (config?.cwd) await mainResumeId(config.cwd);
        const fileInput=captureFileInput(mainRemoteRuntime,'main',message.text);
        const prompt = buildPromptWithAttachments(message.text, message.attachments);
        const segments = await buildUserDisplaySegments(prompt, message.attachments);
        signal.throwIfAborted();
        const userRow=await appendLocalChatMessage('user', prompt, segments);
        requireDeps().armHttpExpectation(prompt);
        (await import('../remoteWorkspace/mainRuntime')).beginMainNotificationRun();
        await sendUserMessageToCli(prompt, { userRow, fileInput, composerInput: message.text, signal, sourceAttachments: message.attachments });
        accepted = true;
    } finally {
        if (message.submissionId) await getChatViewHost()?.postMessage({ type: 'composer/sendReceipt', submissionId: message.submissionId, accepted });
    }
}

/** Serialize sends behind history switches; cancellation, tool replies and navigation remain immediate. */
export async function handleChatWebviewMessage(message: WebviewToExtension): Promise<void> {
    if (message.type.startsWith('mainHistory/')) {
        // A pure view request must never pause or wake the queue, cancel recovery, restart or replay UI actions.
        if (message.type === 'mainHistory/viewport' || message.type === 'mainHistory/older' || message.type === 'mainHistory/newer' || message.type === 'mainHistory/latest' || message.type === 'mainHistory/native') {
            await getChatViewHost()?.receiveMainHistory(message);
        }
        return;
    }
    if (getChatViewHost()?.mainHistoryReadOnly && (message.type==='user/send' || message.type==='user/resend' || message.type==='queue/submit' || message.type==='queue/continueItem' || message.type==='queue/forceContinue' || message.type==='queue/forceNext')) return;
    if (message.type==='composer/pendingDraft' || message.type==='composer/recoverDraft') return receiveMainDraft(message);
    if (message.type.startsWith('queue/')) return receiveMainQueue(message as QueueRequest);
    const host = getChatViewHost();
    if (activeResend && message.type === 'user/send') {
        if (message.submissionId) await host?.postMessage({type:'composer/sendReceipt',submissionId:message.submissionId,accepted:false});
        return;
    }
    if (message.type === 'user/resend') {
        const {id,generation,text}=message;
        const view=host?.getRemoteOfficeTarget?.(),rows=chatSessionState.messages;
        const row=rows.find(m=>m.id===id),epoch=chatSessionState.remoteTargetEpoch;
        if (!host || !view || !generation) return;
        const requestId=message.requestId ?? randomUUID(); // older paged Webviews
        if(typeof requestId!=='string' || !/^[\w.:-]{1,128}$/.test(requestId))return;
        const sameView=()=>host===getChatViewHost() && view===host.getRemoteOfficeTarget();
        let unavailable=row?.attachmentUnavailable===true;
        const reply=async(status:ResendStatus)=>{
            if(!sameView())return;
            const missing=status==='rejected' && unavailable;
            await host.postMessage({type:'user/resendResult',requestId,id,generation,status,
                ...(missing?{attachmentUnavailable:true as const}:{}),
                ...(status==='confirmed'?{nextGeneration:host.mainHistoryGeneration}:{})});
            if(status!=='confirmed' && !missing && sameView() && generation===host.mainHistoryGeneration)await showChatToast('warn',status==='unknown'
                ? '发送结果待核对，已保留原消息，请勿重复发送。':'本次未重发，已保留原消息和编辑稿。请核对会话、附件和队列状态。');
        };
        if (activeResend===requestId) return;
        if (!row || !host.canResend(id,generation) || (message.managed && !row.privateAttachmentPrompt) ||
            !Object.keys(message).every(k=>['type','id','generation','requestId','text','managed'].includes(k))) {
            if (message.requestId && generation===host.mainHistoryGeneration) await reply('rejected');
            return;
        }
        const current=()=>sameView() && epoch===chatSessionState.remoteTargetEpoch && rows===chatSessionState.messages
            && rows.includes(row) && host.canResend(id,generation);
        const target=resendTarget(id,chatSessionState.cwd,chatSessionState.sessionId,epoch);
        if(needsReview(target))return reply('unknown');
        let reservation:ReturnType<typeof beginMainResend>;
        try {reservation=beginMainResend(row,current);}catch{return reply('rejected');}
        activeResend=requestId;
        const run=orderedMessageQueue.then(async()=>{
            let endHistory:(()=>void)|undefined;
            let status:ResendStatus='rejected';
            try {
                if(current()){
                    endHistory=host.beginHistorySwitch();
                    status=await handleUserResend(row,text,requestId,target,reservation,current,()=>{unavailable=true;});
                }
            } finally {
                try {endHistory?.();}finally{activeResend=undefined;reservation.release();await reply(status);}
            }
        });
        orderedMessageQueue=run.catch(()=>undefined);
        return run;
    }
    // Register the ordered operation before any asynchronous work, even a lazy import.
    // A failed target check must leave recovery, office dialogs and the live CLI intact.
    if (message.type === 'session/clear' || message.type === 'session/resume') {
        const endSwitch = beginQueueSwitch();
        let endHistory: (() => void) | undefined;
        try {
            endHistory = host?.beginHistorySwitch?.();
        } catch (error) {
            await endSwitch();
            throw error;
        }
        const run = orderedMessageQueue.then(async () => {
            try { await dispatchChatWebviewMessage(message); }
            finally {
                try { endHistory?.(); } finally { await endSwitch(); }
            }
        });
        orderedMessageQueue = run.catch(() => undefined);
        return run;
    }
    // A cancelled queued submission must never reach stdin after a long prepare/compaction wait.
    if (message.type === 'user/cancel') {
        const runId = mainComposerRunID(), target = mainRemoteRuntime.remoteTarget();
        const generation=host?.mainHistoryGeneration, view=host?.getRemoteOfficeTarget?.();
        if (message.viewGeneration!==generation) return;
        if (message.queueItemId !== undefined && (!runId || !ownsMainQueueItem(message.queueItemId))) return;
        for (const controller of pendingLocalSends) controller.abort();
        // Capture the clicked turn before any await. A delayed stop may never select its successor.
        if (runId) return mainRemoteRuntime.stopRemote!(() => mainComposerRunID() === runId && mainRemoteRuntime.remoteTarget() === target
            && host===getChatViewHost() && host?.getRemoteOfficeTarget?.()===view && host?.mainHistoryGeneration===generation);
        await stopMainQueue().catch(() => {});
        if (mainComposerRunID() || mainRemoteRuntime.remoteTarget() !== target) return;
    }
    if (message.type.startsWith('remoteOffice/')) {
        const host = getChatViewHost();
        const cwd = mainRemoteWorkspaceRoot();
        const view = host?.getRemoteOfficeTarget();
        const target = mainRemoteRuntime.remoteTarget();
        if (host && view) await (await import('../remoteWorkspace/entry')).receiveRemoteOffice('main', message as import('../remoteWorkspace/officeProtocol').RemoteOfficeRequest,
            { cwd, chatArea: 'main', conversationId: 'main' }, response => { void view.postMessage({ type: 'from-extension', message: response }); },
            () => getChatViewHost() === host && host.getRemoteOfficeTarget() === view && mainRemoteRuntime.remoteTarget() === target && mainRemoteWorkspaceRoot() === cwd);
        return;
    }
    if (message.type.startsWith('imageGeneration/')) return receiveImageMessage('main', message as ImageWebviewRequest);
    // 在入队前取消恢复，避免旧恢复趁附件读取或会话切换排队期间发送。
    if (['user/send', 'user/cancel', 'model/select'].includes(message.type)) {
        requireDeps().cancelPendingResend(`webview:${message.type}`);
    }
    // 代码预览只影响显示，不改变会话；避免被等待压缩或长时间附件处理阻塞。
    if (message.type === 'user/cancel' || message.type === 'askUser/answers' || message.type === 'log' || message.type === 'codePreview/select' || message.type === 'help/open') {
        return dispatchChatWebviewMessage(message);
    }
    const controller = message.type === 'user/send' ? new AbortController() : undefined;
    if (controller) pendingLocalSends.add(controller);
    const run = orderedMessageQueue.then(() => message.type === 'user/send' && controller
        ? dispatchLocalSend(message, controller.signal) : dispatchChatWebviewMessage(message))
        .finally(() => { if (controller) pendingLocalSends.delete(controller); });
    // 单条消息失败只交给对应调用方，队列继续服务后续消息。
    orderedMessageQueue = run.catch(() => undefined);
    return run;
}

/** ChatViewHost owns the bounded projection; requested pages never enter this initialization path. */
async function postMainSession(replace = false): Promise<void> {
    await getChatViewHost()?.postMessage({ type: 'session/init', messages: chatSessionState.messages,
        cliPath: getChatCliConfigService()?.getConfig().cliPath ?? '', ...(replace ? { replace: true } : {}) });
}

/**
 * 实际分发一条 Chat Webview 消息。
 *
 * @param message WebviewToExtension 协议消息。
 */
async function dispatchChatWebviewMessage(message: WebviewToExtension): Promise<void> {
    if ((await import('../setup/gate')).isCliUpdateInProgress() && ['user/resend', 'request/retry', 'cli/restart', 'cli/restartOnly', 'session/resume', 'session/clear'].includes(message.type)) {
        await showChatToast('warn', 'CLI 更新中，请等待会话重启完成。'); return;
    }
    switch (message.type) {
        case 'request/retry': {
            // Never rotate the recovery identity while the queue still owns the old physical turn.
            const busy = mainComposerRunID() || mainLease() || queuePermissionPending() ||
                getTokenBudgetServiceRef()?.isCompactionInFlight(routes.normal.sessionId);
            if (!busy && message.identity?.sessionId && message.identity.sessionId===routes.normal.sessionId &&
                requestRecoveryController.retryManually(message.identity)) return;
            await postRecoveryState();
            await showChatToast('warn',busy ? '上一轮仍在处理，请等待结束或先停止任务。本次未重试。' : '重试目标已变化或会话尚未就绪，本次未发送。');
            return;
        }
        case 'webview/ready':
            await ensureSidebarHistoryRestored();
            await postChatUiLanguage();
            await postMainSession();
            if (chatSessionState.messages.some(row=>row.role==='user' && needsReview(resendTarget(row.id,chatSessionState.cwd,
                chatSessionState.sessionId,chatSessionState.remoteTargetEpoch)))) {
                await showChatToast('warn','上次重发的发送结果待核对，请勿重复发送。');
            }
            await getChatViewHost()?.postMessage({ type: 'chat/running', running: !!mainComposerRunID() });
            await replayMainQuestions();
            const titleCwd = getChatCliConfigService()?.getConfig().cwd;
            const titleSessionId = routes.normal.sessionId || (titleCwd ? await getChatCliSessionStore()?.readSessionId(titleCwd, 'normal') : '');
            if (titleCwd && titleSessionId) await pushSessionTitleToWebview(titleCwd, titleSessionId);
            if (getChatViewHost()?.getRemoteOfficeTarget?.()) await receiveMainQueue({type:'queue/read'});
            await postRecoveryState();
            await postChatModelOptions();
            await postChatTaskFlowModelOptions();
            await postModelsSnapshot();
            await getChatViewHost()?.postMessage({ type: 'route/changed', route: chatRouteState.active });
            await postChatPermissionMode();
            await postChatReasoningEffort();
            await postChatCacheTtl();
            await postChatSubagentsEnabled();
            await postChatAutoCompactEnabled();
            await postChatCodePreviewEnabled();
            await postChatTaskFlowStatus();
            await postActiveEditorAttachmentToChat();
            await requireDeps().maybePostTaskFlowRestorePrompt();
            await requireDeps().postBrowserAutoApproveState();
            return;
        case 'file/pick':
            await pickChatContextFiles();
            return;
        case 'file/importClipboardImages':
            await importChatClipboardImages(message);
            return;
        case 'file/uploadBlob':
            await saveChatUploadedBlob(message);
            return;
        case 'model/select':
            await selectChatModel(message.providerId, message.modelId);
            return;
        case 'permissionMode/select':
            await selectChatPermissionMode(message.mode);
            return;
        case 'subagents/select':
            await selectChatSubagentsEnabled(message.enabled);
            return;
        case 'codePreview/select':
            await selectChatCodePreviewEnabled(message.enabled);
            return;
        case 'autoCompact/select':
            await selectChatAutoCompactEnabled(message.enabled);
            return;
        case 'reasoningEffort/select':
            await selectChatReasoningEffort(message.effort);
            return;
        case 'cacheTtl/select':
            await selectChatCacheTtl(message.ttl);
            return;
        case 'taskFlow/model/select':
            await selectChatTaskFlowModel(message.modelId);
            return;
        case 'help/open':
            await vscode.commands.executeCommand(COMMANDS.openHelp);
            return;
        case 'config/open':
            await vscode.commands.executeCommand(COMMANDS.openConfigPanel);
            return;
        case 'taskFlow/retryCreate': {
            const service = getLlsTaskService();
            const prompt = service?.retryWorkflowCreation();
            if (!prompt) return;
            try {
                await appendUserMessageAndSend(prompt, { forceRoute: 'taskFlow' });
            } catch (error) {
                service?.failWorkflowCreationRetry(error instanceof Error ? error.message : String(error));
            }
            return;
        }
        case 'taskFlow/open':
            await requireDeps().openLlsCcaiTaskMenu();
            return;
        case 'browser/enableAutoApprove':
            await requireDeps().enableBrowserAutoApprove();
            return;
        case 'taskFlow/restoreChoice':
            await requireDeps().handleTaskFlowRestoreChoice(message.choice);
            return;
        case 'cli/selectPath':
            await selectChatCli();
            await postChatUiLanguage();
            await postMainSession();
            return;
        case 'cli/restartOnly': // Compatibility for a Webview loaded before the unified restart action.
        case 'cli/restart':
            requireDeps().cancelAutoContinue('manual_cli_restart');
            await restartChatRelayAndCli();
            return;
        case 'askUser/answers':
            handleAskUserAnswers(message);
            return;
        case 'route/select':
            await handleRouteSelect(message.route);
            return;
        case 'models/applyPair':
            await handleModelsApplyPair(message.normal, message.taskFlow, message.compaction);
            return;
        case 'user/cancel': {
            // Only the pre-admission fallback reaches here. Never retarget a newer turn.
            if (mainComposerRunID()) return;
            interruptMainRemote(false, true);
            chatCliCancelState.requested = true;
            requireDeps().clearHttpExpectation('user_cancel');
            requireDeps().cancelPendingResend('user_cancel');
            requireDeps().cancelAutoContinue('user_cancel');
            getLlsTaskService()?.cancelWorkflowCreation();
            getTokenBudgetServiceRef()?.releaseCliCompactions(currentChatCliSessionIdSync(), 'user cancelled');
            // Queued sends have already been aborted. No admitted turn exists to signal or mark stopped.
            await appendAssistantSegments([{ kind: 'markdown', text: '\n（已请求取消当前输出）\n' }], true);
            return;
        }
        case 'session/clear': {
            const office=await import('../remoteWorkspace/officeDialog');
            const config=getChatCliConfigService()?.getConfig();
            const cwd=config?.cwd ?? chatSessionState.cwd ?? '';
            await selectMainHistory({cwd,configDir:config?.cliEnv?.CLAUDE_CONFIG_DIR,messages:[]},async()=>{
                office.cancelOfficeDialog('main');
                await stopSidebarForHistorySwitch();
            },()=>resetImageIdentity(cwd,'main'));
            // The workflow is workspace-owned, but an unfulfilled creation belongs to the departing conversation.
            getLlsTaskService()?.cancelWorkflowCreation();
            requestUsageRegistry.clearRequestUsageBindings();
            routes.normal.sessionId = '';
            routes.taskFlow.sessionId = '';
            chatSessionRouteById.clear();
            notifyRemoteChange();
            requireDeps().clearHttpExpectation('session_clear');
            requireDeps().cancelPendingResend('session_clear');
            await getChatViewHost()?.postMessage({ type: 'session/title', title: '', sessionId: '' });
            // The CLI pointer is already cleared. Keep the independent CC workflow intact.
            requireDeps().cancelAutoContinue('session/clear');
            try {
                await restartChatCliPair({ silent: true });
                Logger.info('[session/clear] Chat CLI pair 已后台重启为全新空上下文');
            } catch (err) {
                Logger.warn('[session/clear] Chat CLI pair 重启失败：' + (err instanceof Error ? err.message : String(err)));
            }
            await postChatUiLanguage();
            await postMainSession();
            return;
        }
        case 'session/set-title': {
            const cwd = getChatCliConfigService()?.getConfig().cwd;
            if (!cwd) {
                Logger.warn('[session/set-title] 无 cwd，跳过写回');
                return;
            }
            const targetId = (message.sessionId || routes.normal.sessionId || '').trim();
            const activeId = routes.normal.sessionId || await getChatCliSessionStore()?.readSessionId(cwd, 'normal') || '';
            if (!targetId || targetId !== activeId) {
                Logger.warn('[session/set-title] 无可用或已切换的 sessionId，跳过写回');
                return;
            }
            await writeSessionCustomTitle(cwd, targetId, message.title || '');
            return;
        }
        case 'session/resume': {
            const targetSessionId = message.sessionId;
            if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetSessionId)) throw new Error('Invalid history session ID');
            const editorHistory = await import('../editorChat/entry');
            if (await editorHistory.isEditorCliSessionOwned(targetSessionId)) {
                await showChatToast('warn', '该会话正在左侧或编辑区使用，请先停止对应会话再恢复。'); return;
            }
            const config = getChatCliConfigService()?.getConfig();
            const cwd = config?.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
            const jsonlPath = path.join(resolveClaudeProjectDir(cwd, config?.cliEnv.CLAUDE_CONFIG_DIR), `${targetSessionId}.jsonl`);
            Logger.info(`[session/resume] 解析历史 JSONL：cwd=${cwd} path=${jsonlPath}`);
            // Read and validate before stopping the old process or replacing any cached transcript.
            const historyMessages = await parseSessionJsonl(jsonlPath, { strict: true, expectedSessionId: targetSessionId });
            const resumeTitle = await extractSessionTitle(jsonlPath);
            const office = await import('../remoteWorkspace/officeDialog');
            const latest = getChatCliConfigService()?.getConfig();
            const root = latest?.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
            if (root !== cwd || latest?.cliEnv.CLAUDE_CONFIG_DIR !== config?.cliEnv.CLAUDE_CONFIG_DIR) {
                throw new Error('History workspace changed');
            }
            const leaving = mainSessionId() !== targetSessionId;
            await selectMainHistory({cwd,configDir:config?.cliEnv.CLAUDE_CONFIG_DIR,sid:targetSessionId,messages:historyMessages},async()=>{
                office.cancelOfficeDialog('main');
                requireDeps().clearHttpExpectation('session_resume');
                requireDeps().cancelPendingResend('session_resume');
                await stopSidebarForHistorySwitch();
            },async()=>{
                if (!leaving) requestUsageRegistry.restoreSegmentUsage(targetSessionId, historyMessages, chatSessionState.messages);
                await resetImageIdentity(cwd, 'main');
            });
            if (leaving) getLlsTaskService()?.cancelWorkflowCreation();
            requestUsageRegistry.clearRequestUsageBindings();
            routes.normal.sessionId = targetSessionId;
            routes.taskFlow.sessionId = targetSessionId;
            chatSessionRouteById.clear(); chatSessionRouteById.set(targetSessionId, 'normal');
            notifyRemoteChange();
            Logger.info(`[session/resume] 推送历史消息：sessionId=${targetSessionId}, messages=${historyMessages.length}`);
            await postMainSession(true);
            await getChatViewHost()?.postMessage({ type: 'session/title', title: resumeTitle, sessionId: targetSessionId });
            try { await restartChatCliPair({ silent: true }); }
            catch (error) {
                Logger.warn('[session/resume] 历史已载入，但 CLI 重启失败：' + (error instanceof Error ? error.message : String(error)));
                await showChatToast('error', '历史已载入，但 CLI 重启失败：' + (error instanceof Error ? error.message : String(error)));
            }
            return;
        }
        case 'file/open':
            await openWorkspaceFileReference(message.path, message.line, message.endLine, undefined, message.markdown === true);
            return;
        case 'tokenBudget/compactNow': {
            const sessionId = currentChatCliSessionIdSync();
            Logger.info(`[tokenBudget] 收到 Chat 压缩会话请求：sessionId=${sessionId || '(none)'}`);
            const started = sessionId ? await getTokenBudgetServiceRef()?.compactNow(sessionId, () => currentChatCliSessionIdSync() === sessionId) : false;
            Logger.info(`[tokenBudget] Chat 压缩会话请求处理结果：started=${started ? 'true' : 'false'}`);
            if (!started && currentChatCliSessionIdSync() === sessionId) {
                await getChatViewHost()?.postMessage({
                    type: 'compaction/failed',
                    sessionId: sessionId ?? '',
                    error: '当前上下文暂时无法压缩：请先发送至少一轮消息，或等待当前响应结束。'
                });
                if (currentChatCliSessionIdSync() === sessionId) await showChatToast('warn', '当前上下文暂时无法压缩：请先发送至少一轮消息，或等待当前响应结束。');
            }
            return;
        }
        case 'log':
            Logger[message.level](`[Chat Webview] ${message.message}`);
            if (message.message.startsWith('[boot]')) {
                Logger.info('收到 Chat Webview boot 日志，兜底刷新默认上下文文件');
                await postActiveEditorAttachmentToChat();
            }
            return;
        case 'sessions/list': {
            const config = getChatCliConfigService()?.getConfig();
            const cwd = config?.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
            const directory = resolveClaudeProjectDir(cwd, config?.cliEnv?.CLAUDE_CONFIG_DIR);
            let sessions: SessionListItem[];
            try { sessions = await listNativeHistory(directory, 'sidebar'); }
            catch { sessions = []; } // Preserve the sidebar's empty-list receipt on directory-level failure.
            await getChatViewHost()?.postMessage({ type: 'sessions/list/result', sessions });
            return;
        }
        default:
            return;
    }
}

/** Open the same in-chat title dialog from the command palette; no separate native input box is used. */
export async function renameSidebarChat(): Promise<void> {
    const host = getChatViewHost();
    if (!host) return;
    const current = host.getSessionTitle();
    const sessionId = current.sessionId || routes.normal.sessionId;
    if (!sessionId) return;
    await host.postMessage({ type: 'session/edit-title', title: current.title, sessionId });
}

/**
 * 读取配置页中可选模型并推送到 Chat Webview。
 */
export async function postChatModelOptions(): Promise<void> {
    const manager = getConfigManager();
    if (!manager) return;
    const current = manager.getCurrentModel();
    const models: ChatModelOption[] = [];
    for (const provider of manager.listProviders()) {
        for (const model of provider.models) {
            if (!isSelectableModel(provider, model)) continue;
            models.push({
                providerId: provider.id,
                providerName: provider.name,
                modelId: model.modelId,
                displayName: model.displayName || model.modelId,
                selected: current?.providerId === provider.id && current.modelId === model.modelId
            });
        }
    }
    await getChatViewHost()?.postMessage({ type: 'model/options', models, current });
}

/**
 * 把任务流模型标识解析为 ChatRoutedModelSelection 结构，供 Webview 渲染。
 *
 * `modelId` 形如 `providerId/modelId`；未配置时 enabled=false、modelId 为空串，
 * Webview 据此展示「未配置（跟随主模型）」。
 *
 * @param rawModelId 工作区配置里的任务流模型标识。
 * @returns 解析后的选择状态。
 */
function toTaskFlowSelection(rawModelId: string): ChatRoutedModelSelection {
    const modelId = (rawModelId || '').trim();
    if (!modelId) return { enabled: false, modelId: '' };
    return { enabled: true, modelId };
}

/**
 * 读取任务流模型下拉框可选项，并推送当前工作区配置解析出的选择。
 */
export async function postChatTaskFlowModelOptions(): Promise<void> {
    const manager = getConfigManager();
    if (!manager) return;
    const current = toTaskFlowSelection(readEffectiveTaskFlowModelSelection());
    const models: ChatModelOption[] = [];
    for (const provider of manager.listProviders()) {
        for (const model of provider.models) {
            if (!isSelectableModel(provider, model)) continue;
            models.push({
                providerId: provider.id,
                providerName: provider.name,
                modelId: model.modelId,
                displayName: model.displayName || model.modelId,
                selected: current.enabled && `${provider.id}/${model.modelId}` === current.modelId
            });
        }
    }
    await getChatViewHost()?.postMessage({ type: 'taskFlow/model/options', models, current });
}

/**
 * 从 Chat 输入框下方任务流下拉框切换任务流模型（仅写入工作区配置）。
 *
 * @param modelId 形如 `providerId/modelId`；空字符串表示清除配置、回退主模型。
 */
export async function selectChatTaskFlowModel(modelId: string): Promise<void> {
    await saveTaskFlowModelSelection(modelId);
    await postChatTaskFlowModelOptions();
    const effective = readEffectiveTaskFlowModelSelection();
    if (!effective) {
        Logger.info('Chat 输入框清除任务流模型配置，后续任务流回退主模型');
        await showChatToast('success', '任务流模型已清除，将跟随主模型');
        return;
    }
    Logger.info(`Chat 输入框切换任务流模型：${findModelDisplayName(effective)}`);
    await showChatToast('success', `任务流模型已切换为：${findModelDisplayName(effective)}`);
}

/**
 * 一次性推送普通 + 任务流 + 压缩三栏模型可选项与当前选择，用于「模型选择弹窗」。
 *
 * 与 `postChatModelOptions` / `postChatTaskFlowModelOptions` 共用底层 provider/model
 * 数据源，但合并为一条 `models/snapshot` 消息，避免弹窗打开时刷新闪动。
 */
export async function postModelsSnapshot(): Promise<void> {
    const manager = getConfigManager();
    if (!manager) return;
    const currentNormal = manager.getCurrentModel() ?? null;
    const currentTaskFlow = toTaskFlowSelection(readEffectiveTaskFlowModelSelection());
    const currentCompaction = readEffectiveCompactionModelSelection();
    const normalModels: ChatModelOption[] = [];
    const taskFlowModels: ChatModelOption[] = [];
    const compactionModels: ChatModelOption[] = [];
    for (const provider of manager.listProviders()) {
        for (const model of provider.models) {
            if (!isSelectableModel(provider, model)) continue;
            const baseOption: ChatModelOption = {
                providerId: provider.id,
                providerName: provider.name,
                modelId: model.modelId,
                displayName: model.displayName || model.modelId,
                selected: false
            };
            normalModels.push({
                ...baseOption,
                selected: currentNormal?.providerId === provider.id && currentNormal.modelId === model.modelId
            });
            taskFlowModels.push({
                ...baseOption,
                selected: currentTaskFlow.enabled && `${provider.id}/${model.modelId}` === currentTaskFlow.modelId
            });
            compactionModels.push({
                ...baseOption,
                selected: currentCompaction.enabled && currentCompaction.modelId === `${provider.id}/${model.modelId}`
            });
        }
    }
    await getChatViewHost()?.postMessage({
        type: 'models/snapshot',
        normalModels,
        taskFlowModels,
        compactionModels,
        currentNormal: currentNormal ? { providerId: currentNormal.providerId, modelId: currentNormal.modelId } : null,
        currentTaskFlow,
        currentCompaction
    });
}

/**
 * 处理 webview 路由徽章 / 顶部按钮发回的手动路由切换。
 *
 * taskFlow 复用 normal CLI 进程，切换只改变 `chatRouteState.active`，下一条用户
 * 消息即按该路由解析出的任务流模型发起（未配置时回退主模型）。
 *
 * @param route 用户希望切换到的路由。
 */
export async function handleRouteSelect(route: ChatRoute): Promise<void> {
    await switchChatRoute(route, 'user-route-select');
}

/**
 * 读取当前 Chat CLI 权限模式并推送到 Chat Webview。
 */
export async function postChatPermissionMode(): Promise<void> {
    const mode = getChatCliConfigService()?.getConfig().permissionMode ?? 'acceptEdits';
    await getChatViewHost()?.postMessage({ type: 'permissionMode/current', mode });
}

/** 将持久化子智能体状态回推给输入框开关。 */
export async function postChatSubagentsEnabled(): Promise<void> {
    const manager = getConfigManager();
    if (!manager) return;
    await getChatViewHost()?.postMessage({ type: 'subagents/current', enabled: manager.getChatSubagentsEnabled() });
}

/** 保存子智能体开关并回推真实状态；失败时恢复显示，不重启 CLI。 */
export async function selectChatSubagentsEnabled(enabled: boolean): Promise<void> {
    const manager = getConfigManager();
    if (!manager) throw new Error('配置管理器尚未初始化');
    try {
        await manager.setChatSubagentsEnabled(enabled);
    } catch (error) {
        await showChatToast('error', `子智能体开关保存失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
        await postChatSubagentsEnabled();
    }
}

/**
 * 回填工作区代码预览开关，供初始化、设置变更和保存失败恢复显示使用。
 * @returns 真实工作区状态推送完成。
 */
export async function postChatCodePreviewEnabled(): Promise<void> {
    await getChatViewHost()?.postMessage({ type: 'codePreview/current', enabled: getCodePreviewEnabled() });
}

/**
 * 保存代码预览工作区开关；不重启 CLI，保存失败后恢复真实状态。
 * @param enabled 用户选择的开关状态。
 * @returns 保存和回填完成。
 */
export async function selectChatCodePreviewEnabled(enabled: boolean): Promise<void> {
    try {
        await setCodePreviewEnabled(enabled);
    } catch {
        const labels: Record<string, string> = {
            en: 'Could not save code preview. Open a workspace and check its settings permissions.',
            'zh-cn': '代码预览设置保存失败，请打开工作区并检查设置文件权限。',
            'zh-tw': '程式碼預覽設定儲存失敗，請開啟工作區並檢查設定檔權限。',
            ko: '코드 미리보기 설정을 저장할 수 없습니다. 작업 영역과 설정 파일 권한을 확인하세요.',
            ja: 'コードプレビュー設定を保存できません。ワークスペースと設定ファイルの権限を確認してください。',
            fr: 'Impossible d’enregistrer l’aperçu du code. Ouvrez un espace de travail et vérifiez les droits des paramètres.',
            de: 'Codevorschau konnte nicht gespeichert werden. Öffnen Sie einen Arbeitsbereich und prüfen Sie die Einstellungsberechtigungen.'
        };
        await showChatToast('error', labels[getConfigManager()?.getResolvedUiLanguage() ?? 'en'] ?? labels.en);
    } finally {
        await postChatCodePreviewEnabled();
    }
}

/** 回推原生开关与实际应用状态，忙碌时明确显示待重启。 */
export async function postChatAutoCompactEnabled(): Promise<void> {
    await postNativeCompactionState();
}

/**
 * 保存原生自动压缩开关，安全空闲时 resume 重启，忙碌时待应用。
 *
 * 写入 workspace 级 `chat.autoCompact.enabled`；无工作区时回退到全局设置。
 * 关闭只设置子进程 DISABLE_AUTO_COMPACT，手动 /compact 保留。
 *
 * @param enabled 是否开启原生自动压缩托管。
 */
export async function selectChatAutoCompactEnabled(enabled: boolean): Promise<void> {
    try {
        const target = vscode.workspace.workspaceFolders?.length
            ? vscode.ConfigurationTarget.Workspace
            : vscode.ConfigurationTarget.Global;
        await vscode.workspace.getConfiguration(CONFIG_NAMESPACE).update(AUTO_COMPACT_SETTING_KEY, enabled === true, target);
        scheduleNativeCompactionRefresh();
    } catch (error) {
        await showChatToast('error', `自动压缩开关保存失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
        await postChatAutoCompactEnabled();
    }
}

/** 推送当前工作区思考等级，初始化及保存失败时以真实配置回填。 */
export async function postChatReasoningEffort(): Promise<void> {
    const manager = getConfigManager();
    if (!manager) return;
    await getChatViewHost()?.postMessage({ type: 'reasoningEffort/current', effort: manager.getChatReasoningEffort() });
}

/**
 * 保存工作区思考等级，下一次请求立即生效，不重启 CLI。
 * @param effort 用户选择的思考等级。
 * @returns 保存及界面回填完成。
 */
export async function selectChatReasoningEffort(effort: string): Promise<void> {
    const manager = getConfigManager();
    if (!manager) throw new Error('配置管理器尚未初始化');
    try {
        await manager.setChatReasoningEffort(effort);
    } catch (error) {
        const messages: Record<string, string> = {
            en: 'Failed to save reasoning effort',
            'zh-cn': '思考等级保存失败',
            'zh-tw': '思考等級儲存失敗',
            ko: '추론 수준 저장 실패',
            ja: '推論レベルの保存に失敗しました',
            fr: 'Échec de l’enregistrement du niveau de raisonnement',
            de: 'Denktiefe konnte nicht gespeichert werden'
        };
        const label = messages[manager.getResolvedUiLanguage()] ?? messages.en;
        await showChatToast('error', `${label}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
        await postChatReasoningEffort();
    }
}

/** 读取缓存时长并回填模型选择弹窗。 */
export async function postChatCacheTtl(): Promise<void> {
    const manager = getConfigManager();
    if (!manager) return;
    await getChatViewHost()?.postMessage({ type: 'cacheTtl/current', ttl: manager.getChatCacheTtl() });
}

/**
 * 读取当前 LLS CCAI / CC 任务流快照并推送到 Chat Webview。
 *
 * Webview 会根据该状态在聊天上方显示或隐藏 Todo 状态卡片；任务流创建、更新、
 * 清空以及缺失工具标记变化都会触发该函数，从而保证界面与服务状态一致。
 */
export async function postChatTaskFlowStatus(): Promise<void> {
    const taskService = getLlsTaskService();
    if (!taskService) return;
    const snapshot = taskService.getSnapshot() as LlsTaskSnapshotPayload;
    const viewHost = getChatViewHost();
    const delivered = await viewHost?.postMessage({ type: 'taskFlow/status', snapshot });
    if (!delivered && snapshot.workflow && viewHost && getChatCliConfigService() && !viewHost.hasResolvedView()) {
        await viewHost.open(chatSessionState.messages, getChatCliConfigService()!.getConfig().cliPath);
    }
}

/**
 * 读取当前解析后的 UI 语言并推送给 Chat Webview。
 *
 * Chat 前端会用该消息更新静态文案、动态工具卡片、usage footer 与空状态等
 * 本地渲染内容；这里只发送语言，不重复发送 session/init，避免聊天区滚动闪跳。
 */
export async function postChatUiLanguage(): Promise<void> {
    const manager = getConfigManager();
    if (!manager) return;
    await getChatViewHost()?.postMessage({ type: 'i18n/update', language: manager.getResolvedUiLanguage() as ChatUiLanguage });
}

/**
 * 从 Chat 输入框切换 Claude CLI 权限模式，写入配置并自动重启长连接。
 *
 * @param mode 用户在快捷下拉框中选择的权限模式。
 */
export async function selectChatPermissionMode(mode: ChatQuickPermissionMode): Promise<void> {
    if (mode !== 'acceptEdits' && mode !== 'bypassPermissions') throw new Error('Invalid quick permission mode');
    if (!getChatCliConfigService()) throw new Error('Chat CLI 配置服务尚未初始化');
    await getChatCliConfigService()!.updatePermissionMode(mode);
    await postChatPermissionMode();
    Logger.info(`Chat 输入框切换权限模式：${mode}，将通过 --permission-mode 重启 CLI`);
    await restartChatCli({ silent: true });
    await getChatViewHost()?.postMessage({type:'permissionMode/applied', mode});
}

/**
 * 保存模型选择弹窗里的缓存时长选择。
 *
 * 仅写入 globalState 并回推当前值给 Webview；缓存时长在每次请求时由 relay 实时读取，
 * 无需重启 CLI 或重载窗口即可生效。
 *
 * @param ttl 缓存时长选择：`'default'` 不改写、`'5m'` 归一化为 5 分钟、`'1h'` 归一化为 1 小时。
 */
export async function selectChatCacheTtl(ttl: ChatCacheTtl): Promise<void> {
    const manager = getConfigManager();
    if (!manager) throw new Error('配置管理器尚未初始化');
    await manager.setChatCacheTtl(ttl);
    await postChatCacheTtl();
    Logger.info(`Chat 模型弹窗切换缓存时长：${ttl}`);
}

/**
 * 在内置 Chat Webview 内展示提示，不使用 VS Code 系统通知。
 *
 * @param level 提示级别。
 * @param text 提示文本。
 */
export async function showChatToast(level: 'info' | 'success' | 'warn' | 'error', text: string): Promise<void> {
    await getChatViewHost()?.postMessage({ type: 'toast', level, text });
}
