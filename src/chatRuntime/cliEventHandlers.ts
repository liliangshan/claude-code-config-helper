/**
 * Claude CLI stream-json 事件处理与工具授权交互。
 *
 * 拆分自 extension.ts：把「CLI 事件到达 → 分发到会话/Webview」这条入站链路，
 * 以及工具授权请求、AskUserQuestion 问答回写、最终回复日志收敛到一个模块。
 *
 * 依赖方向：本模块位于 routeState / cliLifecycle / chatSession 之上，
 * 上层协作函数通过 {@link configureCliEventHandlers} 注入，
 * 避免反向 import 造成循环依赖。
 */
import { modelResponseAt, parsedTurn } from '../chat/cli/replyEvidence';
import { mainLease, observeQueueResult, staleQueueResult, holdQueuePermission } from '../chatQueue/mainAdmission';
import { holdResendOutput } from './resendStage';
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { FILE_TOOL } from '../fileAssistant/bridge';
import { filePermission } from '../fileAssistant/host';
import { isBuiltinBrowserPermissionTool } from '../browserTools/tools';
import { getImageService, imageScope } from '../imageTools/entry';
import { getRecoveryAdapterIdentity } from './selfHealing';
import { observeMainRemoteEvent } from '../remoteWorkspace/mainRuntime';
import { notifyRemoteChange } from '../remoteWorkspace/registry';
import { restoreMainModelAfterTaskFlow } from './modelSelection';
import { registerQuestion, removeQuestion } from '../remoteWorkspace/questions';

import type { ParsedCliEvent, ToolPermissionRequestEvent } from '../chat/cli/cliAdapter';
import { buildAskUserUpdatedInput, parseAskUserQuestions as parseAskUserQuestionsPure } from '../chat/askUserQuestion';
import type { AskUserQuestionItem, ChatRoute, WebviewToExtension } from '../chat/protocol';
import { Logger } from '../logger';
import { getChatViewHost, getConfigManager } from '../runtime';
import { permissionLabels } from './permissionLabels';
import { applyPendingNativeCompactionPolicy, getChatCliConfigService, getChatCliSessionStore } from './cliLifecycle';
import type { RecoveryIdentity, RequestRecoveryController } from './requestRecovery';
import { requestUsageRegistry } from './requestUsage';
import { observeNativeOutput } from './nativeHistoryBinding';
import { appendAssistantSegments, chatSessionState, finishActiveAssistantMessage, flushPersistedChatSession, getTokenBudgetServiceRef, pushSessionTitleToWebview, schedulePersistChatSession } from './chatSession';
import {
    chatSessionRouteById,
    getSessionIdForRoute,
    getStreamAdapterForRoute,
    hiddenCliResponseTurnsByRoute,
    pendingAskUserRequests,
    type PendingMainQuestion,
    noteCliTurn,
    routes
} from './routeState';

/** cliEventHandlers 需要但仍留在 extension.ts 的协作函数集合。 */
export interface CliEventHandlerDeps {
    /** 向 Webview 推送轻提示。 */
    showChatToast: (level: 'info' | 'success' | 'warn' | 'error', text: string) => Promise<void>;
    /** 后续激活装配注入；身份必须来自进程事件订阅时捕获的回合。 */
    recoveryController?: RequestRecoveryController;
}

/** 已注入的协作函数集合，未装配前访问会抛错。 */
let deps: CliEventHandlerDeps | undefined;

/** 装配 cliEventHandlers 依赖，必须在 activate 早期调用一次。 */
export function configureCliEventHandlers(value: CliEventHandlerDeps): void {
    deps = value;
}

/** 读取已装配的依赖，未装配时抛出明确错误便于定位装配顺序问题。 */
function requireDeps(): CliEventHandlerDeps {
    if (!deps) throw new Error('cliEventHandlers 尚未装配');
    return deps;
}

/**
 * 向用户弹出权限拦截警告并引导调整配置。
 *
 * 仅在用户交互层负责"提示 + 跳转设置"，节流逻辑已在 StreamJsonCliAdapter
 * 内部处理（按 PERMISSION_DENIED_NOTIFY_INTERVAL_MS 节流），因此本函数可以
 * 直接使用 `showWarningMessage` 而无需自行去重。
 *
 * @param resultText 触发本次拦截的 tool_result 原始文本，会截断后用作详情。
 */
export function notifyPermissionDeniedToUser(resultText: string): void {
    const preview = resultText.length > 200 ? `${resultText.slice(0, 200)}…` : resultText;
    const labels = permissionLabels(getConfigManager()?.getResolvedUiLanguage?.());
    const message = `${labels.blocked}\n\n${preview}\n\n${labels.hint}`;
    void vscode.window
        .showWarningMessage(message, labels.open, labels.ignore)
        .then((action) => {
            if (action === labels.open) {
                void vscode.commands.executeCommand(
                    'workbench.action.openSettings',
                    'claudeCodeConfigHelper.chat.permissionMode'
                );
            }
        });
}

/**
 * 处理 CLI 事件并精确绑定请求用量；按变更事件使远程快照失效，不扫描历史，路径之外的输入不上传。
 *
 * @param event 已解析的 CLI 事件。
 * @param source 事件来源路由；taskFlow 复用 normal CLI，事件仍以 `'normal'` 上报。
 */
export async function handleParsedCliEvent(event: ParsedCliEvent, source: ChatRoute = 'normal', recoveryIdentity?: RecoveryIdentity): Promise<void> {
    if (source === 'normal') {
        // A full staging buffer may omit display deltas, never terminal evidence. The
        // fallback captures only the small result metadata, not an oversized segment.
        const terminal = (event.type==='segments' || event.type==='done') && event.turnFinished
            ? {type:'done' as const,turnFinished:true,turnResult:event.turnResult && {
                isError:event.turnResult.isError,subtype:event.turnResult.subtype,sessionId:event.turnResult.sessionId
            }} : undefined;
        if (holdResendOutput(recoveryIdentity,event,()=>applyParsedEvent(event,source,recoveryIdentity),
            terminal ? ()=>applyParsedEvent(terminal,source,recoveryIdentity) : undefined)) return;
    }
    return applyParsedEvent(event,source,recoveryIdentity);
}

/** Buffered output must re-enter the same parser consumer, not pass through admission twice. */
async function applyParsedEvent(event: ParsedCliEvent, source: ChatRoute, recoveryIdentity?: RecoveryIdentity): Promise<void> {
    const recovery = deps?.recoveryController;
    const identity = recoveryIdentity;
    const lease = mainLease();
    const output = event.type === 'done' || event.type === 'segments';
    const parsed = parsedTurn(event);
    if (output && lease?.owner && (staleQueueResult(identity,event.turnResult?.sessionId) ||
        (parsed && parsed !== lease.reply?.turn))) return;
    if (output && parsed && source === 'normal' && (!lease || lease.terminal)) {
        // A second result must not create an assistant bubble, decrement the CLI
        // counter again, or finish a successor. Only the original unknown can change.
        if (event.turnFinished && identity && event.turnResult?.reply?.turn === parsed &&
            (!lease || lease.terminal === 'unknown')) {
            const {lateMainResult} = await import('../chatQueue/mainHost');
            await lateMainResult(identity,event.turnResult,event.type === 'segments' ? event.segments : []);
        }
        if (event.turnFinished) return;
    }
    const reply = output && event.turnFinished && source==='normal' && !hiddenCliResponseTurnsByRoute[source]
        ? chatSessionState.messages.find(row=>row.id===chatSessionState.activeAssistantMessageId) : undefined;
    if (source==='normal' && !hiddenCliResponseTurnsByRoute[source] && (event.type==='segments' || event.type==='done')
        && (event.turnFinished || (event.type==='segments' && event.nativeReceipt))) {
        const row=chatSessionState.messages.find(m=>m.id===chatSessionState.activeAssistantMessageId);
        observeNativeOutput(row,identity?.turnId,event.type==='segments'?event.nativeReceipt:undefined,
            !!event.turnFinished && !event.turnResult?.isError && (!event.turnResult?.sessionId || event.turnResult.sessionId===chatSessionState.sessionId));
    }
    try {
    switch (event.type) {
        case 'api/retry':
            if (identity && (!event.sessionId || event.sessionId === identity.sessionId)) {
                recovery?.onCliApiRetry(identity, { status: event.errorStatus, code: event.errorCode });
            }
            await appendAssistantSegments(event.segments, false);
            return;
        case 'segments':
            {
                for (const segment of event.segments) {
                    if (identity && segment.kind === 'tool' && segment.tool?.name !== 'System' && segment.id) {
                        recovery?.setBlocked(identity, `tool:${segment.id}`, ['pending', 'running'].includes(segment.tool?.status || ''));
                    }
                    requestUsageRegistry.bindSegment(getSessionIdForRoute(source), segment);
                }
            }
            if (hiddenCliResponseTurnsByRoute[source] > 0) {
                if (event.turnFinished) hiddenCliResponseTurnsByRoute[source] = Math.max(0, hiddenCliResponseTurnsByRoute[source] - 1);
                return;
            }
            // Text may be buffered until block_stop. Count only a parsed response from this owned turn.
            if (source === 'normal' && parsed && lease?.owner && !lease.terminal && parsed === lease.reply?.turn) {
                const at = modelResponseAt(event);
                if (at) lease.modelResponse?.(at);
            }
            // message_stop ends an API message, not the CLI turn. Keep tool results, final prose and usage on the same reply.
            if (event.segments.length) {
                const patch = appendAssistantSegments(event.segments, false);
                // The patch selects/creates its owner before its first I/O wait. Never finish a replacement turn.
                const ownerId = chatSessionState.activeAssistantMessageId;
                await patch;
                if (event.turnFinished && ownerId) await finishActiveAssistantMessage(ownerId);
            } else if (event.turnFinished) await finishActiveAssistantMessage();
            // The owner invalidates after merging, including history-only patches.
            return;
        case 'done':
            if (!event.turnFinished) return;
            if (hiddenCliResponseTurnsByRoute[source] > 0) {
                hiddenCliResponseTurnsByRoute[source] = Math.max(0, hiddenCliResponseTurnsByRoute[source] - 1);
                return;
            }
            await finishActiveAssistantMessage();
            return;
        case 'error':
            await finishActiveAssistantMessage();
            Logger.error(`Chat CLI 事件错误：${event.message}${event.detail ? ` :: ${event.detail}` : ''}`);
            await requireDeps().showChatToast('error', event.detail ? `${event.message}：${event.detail}` : event.message);
            return;
        case 'session/init': {
            const adapter=routes.normal.adapter,epoch=chatSessionState.remoteTargetEpoch;
            const first=!chatSessionState.sessionId;
            const {bindMainSession}=await import('../chatQueue/mainHost');
            const current=()=>adapter===routes.normal.adapter && epoch===chatSessionState.remoteTargetEpoch;
            if (!current() || !await bindMainSession(event.sessionId,event.launchCwd,adapter) || !current()) return;
            chatSessionRouteById.set(event.sessionId, source);
            // taskFlow 复用 normal CLI 进程，session_id 同时记到两条路由，
            // 保证 usageSink 在活动路由为 taskFlow 时也能拿到正确会话。
            if (chatSessionState.sessionId && chatSessionState.sessionId !== event.sessionId) chatSessionState.remoteTargetEpoch = randomUUID();
            routes.normal.sessionId = event.sessionId;
            routes.taskFlow.sessionId = event.sessionId;
            chatSessionState.sessionId = event.sessionId;
            chatSessionState.cwd = event.launchCwd;
            chatSessionState.reportedCwd = event.cwd;
            void getChatViewHost()?.bindMainHistory?.();
            notifyRemoteChange();
            const stillSelected=()=>adapter===routes.normal.adapter && chatSessionState.sessionId===event.sessionId
                && chatSessionState.cwd===event.launchCwd;
            // Persist the promoted private pointer immediately, not at the next output debounce.
            if(first && chatSessionState.queueGeneration){
                try {await flushPersistedChatSession();}
                catch {schedulePersistChatSession();Logger.warn('首次会话绑定已保存，缓存指针待刷新。');}
                if(!stillSelected())return;
            }else schedulePersistChatSession();
            // In-memory identity must survive a failed project write; never resume a different session silently.
            try { await getChatCliSessionStore()?.writeSessionId(event.launchCwd, event.sessionId, source); }
            catch { Logger.warn('无法保存项目会话标识；本次仍使用当前 CLI 会话。'); }
            if(!stillSelected())return;
            if (getImageService()) await imageScope(event.launchCwd, 'main', event.sessionId, 'Chat').catch(() => {});
            if(stillSelected())void pushSessionTitleToWebview(event.launchCwd, event.sessionId);
            return;
        }
        case 'compact/status':
            if (identity) recovery?.setBlocked(identity, 'compaction', event.status === 'compacting');
            handleCliCompactStatus(event, source);
            return;
        case 'tool/permissionRequest':
            const releasePermission = holdQueuePermission();
            if (identity) recovery?.setBlocked(identity, `permission:${event.requestId}`, true);
            try {
                await handleToolPermissionRequest(event, source, identity);
            } finally {
                releasePermission();
                if (identity && !pendingAskUserRequests.has(event.requestId)) recovery?.setBlocked(identity, `permission:${event.requestId}`, false);
            }
            return;
        default:
            return;
    }
    } finally {
        const adapter = routes.normal.adapter;
        const bound = adapter && getRecoveryAdapterIdentity(adapter);
        const exact = source === 'normal' && !!identity && !!bound && identity.turnId === bound.turnId
            && identity.generation === bound.generation && identity.cycle === bound.cycle && identity.cliInstanceId === bound.cliInstanceId
            && (event.type === 'done' || event.type === 'segments') && (!event.turnResult?.sessionId || event.turnResult.sessionId === bound.sessionId);
        observeMainRemoteEvent(event,exact);
        // 只在 CLI 整轮 result 后释放投递标记；自动压缩由 CLI 自己执行。
        if ((event.type === 'segments' || event.type === 'done') && event.turnFinished) {
            const result = event.turnResult;
            if (identity && (!result?.sessionId || result.sessionId === identity.sessionId)) {
                // A terminal CLI result also ends a missing compact/status pair, not other tool or HTTP blockers.
                recovery?.setBlocked(identity,'compaction',false);
                recovery?.onCliTurnFinished(identity, result?.isError);
            }
            noteCliTurn(-1);
            if (getTokenBudgetServiceRef()?.isCompactionInFlight(getSessionIdForRoute(source))) {
                getTokenBudgetServiceRef()?.finishNativeCompaction(getSessionIdForRoute(source), false, 'CLI turn ended without compact result');
            }
            await restoreMainModelAfterTaskFlow('cli-result');
            await applyPendingNativeCompactionPolicy();
            if (source==='normal' && lease && mainLease()===lease) observeQueueResult(event, identity, reply);
            notifyRemoteChange();
        }
    }
}

/**
 * 将 CLI 原生压缩状态交给单一协调器广播，避免 status 与摘要请求重复通知。
 * @param event 原生开始、完成或失败事件。
 * @param source CLI 来源路由。
 */
export function handleCliCompactStatus(
    event: Extract<ParsedCliEvent, { type: 'compact/status' }>,
    source: ChatRoute
): void {
    const sessionId = event.sessionId || getSessionIdForRoute(source);
    const service = getTokenBudgetServiceRef();
    if (event.status === 'compacting') {
        service?.noteExternalCompaction(sessionId);
        return;
    }
    service?.finishNativeCompaction(sessionId, event.compactResult === 'success', event.compactError || event.compactResult || 'compact failed');
}

/**
 * 处理 Claude CLI stdio 工具授权请求。
 *
 * 当前实现先使用 VS Code 模态确认框打通官方 `can_use_tool` 授权闭环：CLI 发出
 * `control_request` 后，本函数向用户展示工具名与关键参数；用户选择允许/拒绝后，
 * 再通过 `StreamJsonCliAdapter.respondToToolPermission` 写回 `control_response`。
 * 这样 Bash 等需要授权的工具在非交互 stream-json 模式下也能继续执行。
 * 本扩展已登记的浏览器MCP工具不再重复弹确认，VS Code内置浏览器自身的确认仍照常处理。
 *
 * 特例：`AskUserQuestion` 的答案按 CLI 约定必须经授权通道的
 * `updatedInput.answers` 回传，因此不弹通用确认框，而是把 questions 转发给
 * Chat Webview 渲染选择弹窗，并保持 CLI 阻塞直到 `askUser/answers` 回包。
 *
 * @param event 适配器解析出的工具授权请求事件。
 */
export async function handleToolPermissionRequest(event: ToolPermissionRequestEvent, source: ChatRoute, recovery?: RecoveryIdentity): Promise<void> {
    const adapter = getStreamAdapterForRoute(source);
    if (!adapter) {
        Logger.warn(`收到 ${source} 工具授权请求但 stream-json 适配器不存在：requestId=${event.requestId}`);
        return;
    }
    if (event.toolName === 'AskUserQuestion') {
        const questions = parseAskUserQuestions(event.input);
        if (!questions.length) {
            adapter.respondToToolPermission(event.requestId, {behavior:'deny', message:'提问格式无效，未提交答案。'});
            return;
        }
        const existing = pendingAskUserRequests.get(event.requestId);
        if (existing && isLiveQuestion(event.requestId, existing)) return;
        if (existing) consumeMainQuestion(event.requestId, existing);
        const pending = { route: source, input: event.input, adapter, viewId:randomUUID(), epoch: chatSessionState.remoteTargetEpoch,
            releaseRecovery: recovery ? () => deps?.recoveryController?.setBlocked(recovery,`permission:${event.requestId}`,false) : undefined };
        pendingAskUserRequests.set(event.requestId, pending);
        registerQuestion(pendingAskUserRequests, event.requestId, event.input,
            () => isLiveQuestion(event.requestId, pending),
            (answers, notes) => submitAskUserAnswers({ type:'askUser/answers', requestId:pending.viewId, route:source, answers, notes }, true),
            () => { void getChatViewHost()?.postMessage({type:'askUser/closed',requestId:pending.viewId}); });
        notifyRemoteChange();
        if (!await postPendingQuestion(event.requestId, pending) && isLiveQuestion(event.requestId, pending)) {
            // No text/parameters in the native notification. Dismissing it leaves ready/remote answers available.
            const open = '打开主聊天', deny = '拒绝本次提问';
            void Promise.resolve(vscode.window.showInformationMessage?.('主聊天有一条待回答的问题，尚未提交答案。', open, deny)).then(async choice => {
                if (!isLiveQuestion(event.requestId, pending)) return;
                if (choice === open) {
                    await getChatViewHost()?.ensureVisible(false);
                    await postPendingQuestion(event.requestId, pending);
                } else if (choice === deny) {
                    consumeMainQuestion(event.requestId, pending);
                    adapter.respondToToolPermission(event.requestId, {behavior:'deny',message:'用户拒绝本次提问。'});
                }
            }).catch(() => Logger.warn('主聊天问题仍待回答，可重新打开聊天。'));
        }
        return;
    }
    if (event.toolName===FILE_TOOL) {
        const decision=await filePermission(routes.normal.process?.fileChannel,event);
        if (adapter===getStreamAdapterForRoute(source)) await adapter.respondToToolPermission(event.requestId,decision);
        return;
    }
    if (isBuiltinBrowserPermissionTool(event.toolName)) {
        adapter.respondToToolPermission(event.requestId, {
            behavior: 'allow', updatedInput: event.input, updatedPermissions: []
        });
        return;
    }
    // bypass 模式下 stdio 通道仅为拦截 AskUserQuestion 而保留；
    // 其余工具授权请求直接自动放行，维持「跳过权限检查」的非交互体验。
    if (getChatCliConfigService()?.getConfig().permissionMode === 'bypassPermissions') {
        Logger.info(`bypassPermissions 模式自动放行工具授权：requestId=${event.requestId}, tool=${event.toolName}`);
        adapter.respondToToolPermission(event.requestId, {
            behavior: 'allow',
            updatedInput: event.input,
            updatedPermissions: []
        });
        return;
    }
    const labels = permissionLabels(getConfigManager()?.getResolvedUiLanguage?.());
    const {allow, deny} = labels;
    const message = buildToolPermissionPromptMessage(event, labels);
    Logger.info(`等待用户确认工具授权：requestId=${event.requestId}, tool=${event.toolName}`);
    const choice = await vscode.window.showWarningMessage(message, { modal: true }, allow, deny).then(value => value, () => undefined);
    if (getStreamAdapterForRoute(source) !== adapter) return;
    if (choice === allow) {
        adapter.respondToToolPermission(event.requestId, {
            behavior: 'allow',
            updatedInput: event.input,
            updatedPermissions: []
        });
        await requireDeps().showChatToast('success', `${labels.allowed}: ${event.toolName}`);
        return;
    }
    adapter.respondToToolPermission(event.requestId, {
        behavior: 'deny',
        message: '用户拒绝了本次工具调用。',
        interrupt: false
    });
    await requireDeps().showChatToast('warn', `${labels.denied}: ${event.toolName}`);
}

/**
 * 构造展示给用户的工具授权确认文案。
 *
 * 为避免 VS Code 弹窗过长，工具输入会被格式化并截断；对于 Bash 命令优先展示
 * `command` 字段，方便用户快速判断是否允许。
 *
 * @param event 工具授权请求事件。
 * @param labels Dialog labels captured for the UI language when this request opened.
 * @returns 可直接传给 showWarningMessage 的提示文本。
 */
export function buildToolPermissionPromptMessage(event: ToolPermissionRequestEvent, labels = permissionLabels(getConfigManager()?.getResolvedUiLanguage?.())): string {
    const title = event.title || event.displayName || `${event.toolName}: ${labels.title}`;
    const reason = event.decisionReason || event.description || labels.reason;
    const inputPreview = formatToolPermissionInput(event.input);
    const blockedPath = event.blockedPath ? `\n\n${labels.path}: ${event.blockedPath}` : '';
    return `${title}\n\n${labels.tool}: ${event.toolName}\n${labels.why}: ${reason}${blockedPath}\n\n${labels.input}:\n${inputPreview}`;
}

/**
 * 格式化工具授权请求参数并限制长度。
 *
 * @param input 工具原始输入。
 * @returns 截断后的可读参数文本。
 */
export function formatToolPermissionInput(input: unknown): string {
    const limit = 1200;
    let text: string;
    if (input && typeof input === 'object' && !Array.isArray(input)) {
        const record = input as Record<string, unknown>;
        const command = record.command;
        if (typeof command === 'string' && command.trim()) {
            text = command;
        } else {
            text = JSON.stringify(input, null, 2);
        }
    } else if (typeof input === 'string') {
        text = input;
    } else {
        text = JSON.stringify(input, null, 2) ?? String(input);
    }
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * 从 AskUserQuestion 授权请求的原始 input 中解析出结构化问题列表。
 *
 * 实现委托给 askUserQuestion.ts 的纯函数（便于单测）。
 *
 * @param input control_request 的工具输入。
 * @returns 规范化后的问题列表。
 */
export function parseAskUserQuestions(input: unknown): AskUserQuestionItem[] {
    return parseAskUserQuestionsPure(input);
}

/**
 * 处理 Webview 弹窗提交的 AskUserQuestion 答案。
 *
 * 按 CLI 约定把 answers（问题文本 → 选项文本）合并进原始工具输入的
 * `answers` 字段、notes 合并进 `annotations`，随后以 allow 写回
 * control_response 解除 CLI 阻塞；CLI 会把答案打包成 tool_result 继续推理。
 *
 * @param message Webview 回传的 askUser/answers 消息。
 */
export function handleAskUserAnswers(message: Extract<WebviewToExtension, { type: 'askUser/answers' }>): void {
    void submitAskUserAnswers(message, false).catch(() => Logger.warn('AskUserQuestion answer delivery failed'));
}

/** Check the exact pending object, adapter and workspace-bound conversation before displaying or answering. */
function isLiveQuestion(id: string, pending: PendingMainQuestion): boolean {
    return pendingAskUserRequests.get(id) === pending && getStreamAdapterForRoute(pending.route) === pending.adapter
        && chatSessionState.remoteTargetEpoch === pending.epoch;
}

/** Post a presentation only. Failure never dispatches a reply or substitutes a generic approval. */
async function postPendingQuestion(requestId: string, pending: PendingMainQuestion): Promise<boolean> {
    const view = getChatViewHost();
    if (!view || !isLiveQuestion(requestId,pending)) return false;
    return view.postMessage({ type:'askUser/request',requestId:pending.viewId,route:pending.route,questions:parseAskUserQuestions(pending.input) }).catch(() => false);
}

/** Rehydrate only outstanding questions when the view is recreated; the UI deduplicates by requestId. */
export async function replayMainQuestions(): Promise<void> {
    for (const [id,pending] of pendingAskUserRequests) {
        if (isLiveQuestion(id,pending)) await postPendingQuestion(id,pending);
        else consumeMainQuestion(id,pending);
    }
}

/** Consume before any asynchronous write, so remote, desktop and fallback actions have one winner. */
function consumeMainQuestion(id: string, pending: PendingMainQuestion): void {
    if (pendingAskUserRequests.get(id) !== pending) return;
    pendingAskUserRequests.delete(id); removeQuestion(pendingAskUserRequests,id);
    pending.releaseRecovery?.();
    notifyRemoteChange();
}

/** Consume the original main-chat request once; remote replies await stdin delivery rather than assuming success. */
async function submitAskUserAnswers(message: Extract<WebviewToExtension, { type: 'askUser/answers' }>, confirmed: boolean): Promise<void> {
    const entry = [...pendingAskUserRequests].find(([, value]) => value.viewId === message.requestId);
    if (!entry || entry[1].route !== message.route || !isLiveQuestion(entry[0],entry[1])) {
        if (confirmed) throw new Error('QUESTION_EXPIRED');
        return;
    }
    const [requestId, pending] = entry;
    const adapter = pending.adapter;
    consumeMainQuestion(requestId,pending);
    const updatedInput = buildAskUserUpdatedInput(pending.input, message.answers, message.notes);
    const response = { behavior: 'allow' as const, updatedInput, updatedPermissions: [] };
    await adapter.respondToToolPermissionConfirmed(requestId, response);
}
