/**
 * 本地中转服务、token 预算与各 proxy adapter 的装配。
 *
 * 拆分自 extension.ts：把 TokenBudgetService、usage sink、编辑器自动打开观察者、
 * 三个工具 relay handler 与 createRelayRouter 这一整块组装收敛到一个模块，
 * activate 只需调用 {@link setupRelayPipeline} 一次。
 *
 * 依赖方向：本模块位于 relay / chatRuntime 之上，不被它们反向引用。
 */
import * as vscode from 'vscode';

import { FILE_PATH } from '../fileAssistant/bridge';
import { serveFile } from '../fileAssistant/relay';
import { handleImageRelay } from '../imageTools/httpBridge';
import { createHttpToolRelayHandler } from '../httpTools/httpBridge';
import { HttpToolHost } from '../httpTools/httpHost';
import { createBrowserToolRelayHandler } from '../browserTools/httpBridge';
import { BrowserSessionStore } from '../browserTools/sessionStore';
import { handleUpstreamTimeoutAutoContinue, sendHiddenUserMessageToCli } from '../chatRuntime/chatMessaging';
import { setTokenBudgetServiceRef } from '../chatRuntime/chatSession';
import { routes, setRelayRouteBusy, getSessionIdForRoute } from '../chatRuntime/routeState';
import { captureRequestArchive } from '../relay/requestArchive';
import { restoreMainModelAfterTaskFlow } from '../chatRuntime/modelSelection';
import { applyPendingNativeCompactionPolicy } from '../chatRuntime/cliLifecycle';
import { captureRecoveryStart, observeRecoveryRequestOutcome } from '../chatRuntime/selfHealing';
import { isRelayMessagesPath } from '../relay/server';
import { EditorAutoOpener, extractFilePathFromToolInput } from '../editorAutoOpen';
import type { AutoContinueScheduler } from '../llsTask/autoContinue';
import { Logger } from '../logger';
import { AnthropicProxyAdapter } from '../relay/anthropicProxy';
import { DebugRecorder } from '../relay/debugRecorder';
import { OpenAIChatProxyAdapter } from '../relay/openaiChatProxy';
import { OpenAIResponsesProxyAdapter } from '../relay/openaiResponsesProxy';
import { createRelayRouter } from '../relay/router';
import { captureCloudAdmission } from '../cloudStorage/entry';
import { mainCompactionFailures } from '../relay/compactionFailure';
import { TokenBudgetService, type CompactionState } from '../relay/tokenBudget/service';
import { recordChatRequestUsage, chatSessionState } from '../chatRuntime/chatSession';
import { requestUsageRegistry } from '../chatRuntime/requestUsage';
import type { UsageSink } from '../relay/usageReporter';
import { compareRequestUsageOrder, type RequestUsageContext } from '../relay/requestUsage';
import { getChatViewHost, getConfigManager, getLlsTaskService, getRelayServer } from '../runtime';
import { createVscodeToolRelayHandler } from '../vscodeTools/httpBridge';
import { createWakeupToolRelayHandler } from '../wakeupTools/httpBridge';
import { WakeupHost } from '../wakeupTools/wakeupHost';
import { WakeupStore } from '../wakeupTools/wakeupStore';
import { WakeupScheduler } from '../wakeupTools/wakeupScheduler';
import { fireWakeupJob, setWakeupScheduler } from '../wakeup/wakeupWiring';

/**
 * 创建 TokenBudgetService，并把压缩状态与用量变化推送到 Chat Webview。
 *
 * @param context 扩展上下文，用于挂载 dispose 与用量订阅。
 * @returns 已装配好的 token 预算服务。
 */
function createTokenBudgetService(context: vscode.ExtensionContext): TokenBudgetService {
    const configManager = getConfigManager()!;
    const service = new TokenBudgetService({
        configManager,
        commandSender: async (command: string) => {
            await sendHiddenUserMessageToCli(command, 'normal');
        },
        notifier: {
            notifyCompactionState: (state: CompactionState) => {
                if (state.kind === 'started') {
                    void getChatViewHost()?.postMessage({
                        type: 'compaction/started',
                        sessionId: state.sessionId,
                        beforeTokens: state.beforeTokens
                    });
                } else if (state.kind === 'finished') {
                    void getChatViewHost()?.postMessage({
                        type: 'compaction/finished',
                        oldSessionId: state.oldSessionId,
                        newSessionId: state.newSessionId,
                        beforeTokens: state.beforeTokens,
                        afterTokens: state.afterTokens,
                        summary: state.summary
                    });
                } else {
                    void getChatViewHost()?.postMessage({
                        type: 'compaction/failed',
                        sessionId: state.sessionId,
                        error: state.error
                    });
                }
            }
        }
    });
    setTokenBudgetServiceRef(service);
    context.subscriptions.push({ dispose: () => { void service.dispose().catch(() => Logger.warn('[tokenBudget] 关闭时预算计数未保存。')); } });
    // 把每次 token 用量变更推送给 webview，让 bypass 下拉右侧的 token-meter
    // 渲染「used / limit · pct%」。订阅本身在扩展生命周期内一直保持。
    context.subscriptions.push(service.onDidChangeUsage((snapshot) => {
        void getChatViewHost()?.postMessage({
            type: 'tokenBudget/usage',
            sessionId: snapshot.sessionId,
            used: snapshot.current.totalInputForBudget + snapshot.current.outputTokens,
            limit: snapshot.contextLimit,
            threshold: snapshot.threshold,
            source: snapshot.lastSource
        });
    }));
    return service;
}

/**
 * 构造三个 proxy 共用的 usage sink。
 *
 * Bind usage to the registered request and current session; older reports update their own messages,
 * but cannot replace the latest context meter or a newly selected conversation.
 *
 * @param tokenBudgetService 已创建的 token 预算服务。
 */
export function createUsageSink(tokenBudgetService: TokenBudgetService): UsageSink {
    let latestRequest: { generation: number; context: RequestUsageContext } | undefined;
    return (report) => {
        const context = report.context;
        const session = getSessionIdForRoute('normal') || chatSessionState.sessionId;
        if (!context?.sessionId || context.sessionId !== session || context.compactCommandTriggered
            || !requestUsageRegistry.getSummary(context.requestId)) return;
        const { sessionId, providerId, modelId } = context;
        if (report.summary) {
            void recordChatRequestUsage(report.summary).catch(error => Logger.warn(`[usage] 保存请求统计失败：${String(error)}`));
        }
        // 无 usage 的失败报告不能清零会话计量或触发自动压缩。
        if (report.inputTokens === undefined && report.outputTokens === undefined
            && report.cacheReadInputTokens === undefined && report.cacheCreationInputTokens === undefined) return;
        const generation = requestUsageRegistry.generationToken();
        if (latestRequest?.generation === generation && latestRequest.context.sessionId === sessionId && compareRequestUsageOrder(context, latestRequest.context) < 0) return;
        latestRequest = { generation, context };
        tokenBudgetService.afterRecv({
            sessionId,
            providerId,
            modelId,
            compactCommandTriggered: context.compactCommandTriggered,
            usage: report,
            requestBodyAtSend: ''
        });
    };
}

/**
 * 创建定时唤醒调度器与其 relay handler，并注册到全局与 context。
 *
 * @param context 扩展上下文，用于挂载调度器 dispose。
 * @returns 定时唤醒工具的 relay handler。
 */
function createWakeupPipeline(context: vscode.ExtensionContext): ReturnType<typeof createWakeupToolRelayHandler> {
    const scheduler = new WakeupScheduler(new WakeupStore(), fireWakeupJob);
    setWakeupScheduler(scheduler);
    context.subscriptions.push(scheduler);
    return createWakeupToolRelayHandler(new WakeupHost(scheduler));
}

/**
 * 装配本地中转服务的全部请求处理链路。
 *
 * 请求先尝试带能力认证的 HTTP 工具及其他内置工具 relay handler，
 * 都未命中时才交给 Chat 的 proxy router。
 * 专用压缩失败释放压缩等待并取消自动续推，不转入普通聊天恢复。
 *
 * @param context 扩展上下文。
 * @param autoContinueScheduler 自动续推调度器，proxy adapter 需要用它感知任务流。
 */
export function setupRelayPipeline(
    context: vscode.ExtensionContext,
    autoContinueScheduler: AutoContinueScheduler
): void {
    const configManager = getConfigManager()!;
    const llsTaskService = getLlsTaskService()!;
    const relayServer = getRelayServer()!;
    const tokenBudgetService = createTokenBudgetService(context);
    const usageSink = createUsageSink(tokenBudgetService);

    const editorAutoOpener = new EditorAutoOpener();
    const observeFileTool = (toolName: string, input: unknown): void => {
        const filePath = extractFilePathFromToolInput(toolName, input);
        if (!filePath) return;
        void editorAutoOpener.observeToolUse({ toolName, filePath });
    };

    // 调试落盘默认关闭，用函数注入而非布尔值，保证用户改配置后立即生效、无需重启 relay。
    const debugRecorder = new DebugRecorder(() => configManager.getRelayDebugRecordEnabled());
    const adapterDeps = { configManager, llsTaskService, autoContinueScheduler };
    const buildAdapterArgs = () => [
        debugRecorder,
        adapterDeps,
        (report: Parameters<UsageSink>[0]) => usageSink(report),
        tokenBudgetService,
        observeFileTool
    ] as const;

    const chatRelayHandler = createRelayRouter({
        debugRecorder,
        captureCloud: req => {
            const cli=routes.normal.process;
            const current=cli?.captureMainRelay?.(req.headers);
            if (!cli || !current) return;
            return captureCloudAdmission(cli.getCwd(),()=>routes.normal.process===cli && current(),cli);
        },
        captureArchiveTarget: () => {
            const cli = routes.normal.process;
            if (!cli?.isRunning()) return undefined;
            const owner = getSessionIdForRoute('normal') || chatSessionState.sessionId || `main:${chatSessionState.remoteTargetEpoch ?? 'initial'}`;
            return captureRequestArchive(cli.getCwd(), 'main', owner);
        },
        compactionFailures: mainCompactionFailures,
        configManager,
        llsTaskService,
        autoContinueScheduler,
        adapters: [
            new AnthropicProxyAdapter(...buildAdapterArgs()),
            new OpenAIChatProxyAdapter(...buildAdapterArgs()),
            new OpenAIResponsesProxyAdapter(...buildAdapterArgs())
        ],
        onUpstreamTimeout: (kind) => {
            void handleUpstreamTimeoutAutoContinue(kind).catch((err: unknown) => {
                Logger.error(`上游超时自动 Continue 失败：${err instanceof Error ? err.message : String(err)}`);
            });
        },
        onUpstreamRequestOutcome: outcome => {
            observeRecoveryRequestOutcome(outcome);
            if (outcome.retryable === false && outcome.context?.compactCommandTriggered) {
                tokenBudgetService.finishNativeCompaction(outcome.context.sessionId, false, 'Dedicated compaction model failed; automatic retry is disabled.');
                autoContinueScheduler.cancel('dedicated_compaction_failed');
                autoContinueScheduler.notifyRequestStarted();
            }
        },
        inNotificationTurn:()=>!!routes.normal.adapter?.inNotificationTurn,
        captureRecoveryStart,
        onUpstreamRequestStart: (info) => {
            // Busy accounting includes summaries; the router separately notifies the ordinary-turn watchdog.
            if (info.usageContext) setRelayRouteBusy(info.route, true, info.usageContext.requestId);
        },
        onUpstreamRequestEnd: ({ route, usageContext }) => {
            if (!usageContext || !setRelayRouteBusy(route, false, usageContext.requestId)) return;
            void restoreMainModelAfterTaskFlow('relay-idle');
            // 只尝试待应用配置；生命周期模块仍检查整轮/权限/压缩状态。
            void applyPendingNativeCompactionPolicy().catch(error => Logger.warn(`应用待重启压缩策略失败：${String(error)}`));
        }
    });

    const httpHost = new HttpToolHost({ isTrusted: () => vscode.workspace.isTrusted });
    context.subscriptions.push(httpHost);
    const httpToolRelayHandler = createHttpToolRelayHandler(httpHost);
    const browserToolRelayHandler = createBrowserToolRelayHandler(undefined, new BrowserSessionStore(context.secrets));
    const vscodeToolRelayHandler = createVscodeToolRelayHandler();
    const wakeupToolRelayHandler = createWakeupPipeline(context);

    relayServer.setHandler(async (req, res) => {
        if (req.method === 'GET' && req.url === '/_lls/health') { res.writeHead(204); res.end(); return; }
        // Admit message requests synchronously, before unrelated tool dispatchers can yield to a replacement turn.
        if (req.method === 'POST' && isRelayMessagesPath((req.url ?? '').split('?', 1)[0])) return chatRelayHandler(req, res);
        if (req.url?.startsWith(FILE_PATH)) return serveFile(req,res,routes.normal.process?.fileChannel);
        if (await httpToolRelayHandler(req, res)) return;
        if (await handleImageRelay(req, res)) return;
        if (await browserToolRelayHandler(req, res)) return;
        if (await vscodeToolRelayHandler(req, res)) return;
        if (await wakeupToolRelayHandler(req, res)) return;
        await chatRelayHandler(req, res);
    });
    // 请求命中由带身份的 router 回调处理。
}
