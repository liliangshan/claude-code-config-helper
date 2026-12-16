/**
 * 扩展停用期的统一释放链路。
 *
 * 拆分自 extension.ts：把 deactivate 里「刷盘会话 → 取消各类定时器 → 释放各条
 * 路由的 adapter 与进程 → 释放 Webview/服务/ConfigManager → 清空全局单例」
 * 这条固定顺序的释放流程收敛到一个模块。
 *
 * 依赖方向：本模块位于所有功能模块之上，不被它们反向引用。
 */
import { shutdownRemoteWorkspace } from '../remoteWorkspace/entry';
import { shutdownImages } from '../imageTools/entry';
import { shutdownCloudStorage } from '../cloudStorage/entry';
import { shutdownEditorChat } from '../editorChat/entry';
import { flushPersistedChatSession, getTokenBudgetServiceRef, setTokenBudgetServiceRef } from '../chatRuntime/chatSession';
import { Logger } from '../logger';
import { disposeCliLifecycleServices } from '../chatRuntime/cliLifecycle';
import type { ChatRoute } from '../chat/protocol';
import { clearMainQuestions, routes } from '../chatRuntime/routeState';
import { cancelPendingResend, clearHttpExpectation, requestRecoveryController } from '../chatRuntime/selfHealing';
import * as runtime from '../runtime';
import { getAutoContinueScheduler, setAutoContinueScheduler } from '../taskFlow/taskFlowCommands';
import { getWakeupScheduler, setWakeupScheduler } from '../wakeup/wakeupWiring';

/** 释放顺序固定：先 adapter 订阅与 adapter，再 CLI 进程，避免退出事件回调打到已释放对象。 */
const ROUTE_DISPOSE_ORDER: readonly ChatRoute[] = ['normal', 'taskFlow'];

/** 释放全部路由的 adapter 订阅与 adapter 实例。 */
function disposeRouteAdapters(): void {
    for (const kind of ROUTE_DISPOSE_ORDER) {
        const route = routes[kind];
        route.adapterSubscription?.dispose();
        route.adapterSubscription = undefined;
        route.adapter?.dispose();
        route.adapter = undefined;
    }
}

/** Await owned children (a synchronous VS Code dispose may already have started the same shutdown).
 * Release handles only after confirmation. Other routes still clean up if one cannot stop.
 */
export async function closeRouteProcesses(): Promise<void> {
    const failures = await Promise.allSettled(ROUTE_DISPOSE_ORDER.map(async kind => {
        const route = routes[kind], child = route.process;
        if (!child) return;
        await child.close();
        if (route.process === child) route.process = undefined;
    }));
    if (failures.some(result => result.status === 'rejected')) throw new Error('停用时未能确认 CLI 子进程退出');
}

/**
 * 执行扩展停用的全部释放动作。
 *
 * 停用时会刷盘 Chat 会话，并释放 Chat、任务流服务、Webview Provider 与 ConfigManager。
 *
 * 会话落盘改为 await：原先 fire-and-forget，VS Code 可能在 workspaceState.update
 * 完成前就结束宿主，导致最后一轮对话丢失。落盘是单次 update，耗时可忽略。
 *
 * @returns 全部释放动作完成后 resolve。
 */
export async function shutdownExtension(): Promise<void> {
    await (await import('../chatQueue/mainHost')).closeMainQueue().catch(() => Logger.warn('本地任务队列关闭未完成。'));
    await shutdownRemoteWorkspace().catch(() => Logger.warn('Remote workspace shutdown could not finish.'));
    await shutdownCloudStorage().catch(() => Logger.warn('Cloud image shutdown could not finish.'));
    await shutdownImages().catch(() => Logger.warn('Image task shutdown could not finish.'));
    await shutdownEditorChat().catch(error => Logger.warn(`Editor chat shutdown: ${String(error)}`));
    cancelPendingResend('deactivate');
    requestRecoveryController.dispose();
    await flushPersistedChatSession().catch((err: unknown) => {
        Logger.warn(`停用时会话落盘失败：${err instanceof Error ? err.message : String(err)}`);
    });
    clearHttpExpectation('deactivate');
    cancelPendingResend('deactivate');
    // 用 disposeAll 而非 cancel：还要清掉空闲看门狗与熔断计数，避免脏状态跨 reload。
    getAutoContinueScheduler()?.disposeAll();
    setAutoContinueScheduler(undefined);
    getWakeupScheduler()?.dispose();
    setWakeupScheduler(undefined);

    disposeRouteAdapters();
    clearMainQuestions();
    // Do not abandon other resources on a failed stop; surface it after all disposals.
    let stopFailure: unknown;
    try { await closeRouteProcesses(); } catch (error) { stopFailure = error; }
    await runtime.getRelayServer()?.dispose();
    runtime.setRelayServer(undefined);

    runtime.getChatViewHost()?.dispose();
    runtime.setChatViewHost(undefined);
    disposeCliLifecycleServices();

    runtime.getConfigViewProvider()?.dispose();
    runtime.setConfigViewProvider(undefined);
    const taskService = runtime.getLlsTaskService();
    let checkpointFailure: unknown;
    try { await getTokenBudgetServiceRef()?.dispose(); setTokenBudgetServiceRef(undefined); } catch (error) { checkpointFailure = error; }
    try { await taskService?.flush(); } catch (error) { checkpointFailure ??= error; }
    taskService?.dispose();
    runtime.setLlsTaskService(undefined);
    runtime.getConfigManager()?.dispose();
    runtime.setConfigManager(undefined);
    runtime.setExtensionContext(undefined);
    runtime.setSettingsWriter(undefined);
    if (stopFailure) throw stopFailure;
    if (checkpointFailure) throw checkpointFailure;
}
