/**
 * 双路由（normal / taskFlow）Chat CLI 运行期状态。
 *
 * 拆分自 extension.ts：原本散落的 40 余个模块级 `let` 在这里收敛为一个
 * `routes` 记录对象——容器本身是 `const`，字段可变，既满足「禁止导出可变 let」
 * 的约束，又让调用方保持 `routes.normal.process = x` 这样的直接读写语义。
 *
 * 依赖方向：本模块处于 chatRuntime 的最底层，只允许 import runtime 与类型，
 * 不得反向 import cliLifecycle / webviewMessages 等上层模块。
 */
import type * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import type { StreamJsonCliAdapter } from '../chat/cli/cliAdapter';
import { clearQuestions } from '../remoteWorkspace/questions';
import type { CliProcess } from '../chat/cli/cliProcess';
import type { ChatCliConfig } from '../chat/cli/types';
import type { ChatRoute } from '../chat/protocol';
import { notifyRemoteChange } from '../remoteWorkspace/registry';
import { Logger } from '../logger';
import { getChatViewHost } from '../runtime';

/** 单条路由的全部运行期状态。 */
export interface ChatRouteRuntime {
    /** Chat CLI 长连接子进程实例。 */
    process?: CliProcess;
    /** stream-json 协议适配器实例，随 CLI 启停重建。 */
    adapter?: StreamJsonCliAdapter;
    /** 适配器事件订阅。 */
    adapterSubscription?: vscode.Disposable;
    /** CLI 进程状态订阅。 */
    statusSubscription?: vscode.Disposable;
    /** CLI 进程退出订阅。 */
    exitSubscription?: vscode.Disposable;
    /** 该路由是否正在执行任务。 */
    busy: boolean;
    /** relay 侧在途请求数，busy 由其是否大于 0 推导。 */
    /** Outstanding HTTP IDs for this route; a reset invalidates all old end receipts. */
    relayRequests: Set<string>;
    relayActiveCount: number;
    /** 已投递但尚未收到整轮 result 的消息数，工具间 HTTP 空隙不能视为空闲。 */
    pendingTurns: number;
    /** 最近一次 session/init 拿到的 session_id，供 usageSink 同步读取。 */
    sessionId: string;
    /** 按需启动配置缓存（仅 plan / review 使用）。 */
    launchConfigCache?: ChatCliConfig;
    /** 闲置释放计时器（仅 plan / review 使用）。 */
    idleDisposeTimer?: NodeJS.Timeout;
}

/** 创建一条路由的初始运行期状态。 */
function createRouteRuntime(): ChatRouteRuntime {
    return { busy: false, relayRequests: new Set(), relayActiveCount: 0, pendingTurns: 0, sessionId: '' };
}

/** 两条路由（normal / taskFlow）的运行期状态容器。 */
export const routes: Record<ChatRoute, ChatRouteRuntime> = {
    normal: createRouteRuntime(),
    taskFlow: createRouteRuntime()
};

/** 需要静默吞掉的内部 CLI 响应轮数，按路由分别统计。 */
export const hiddenCliResponseTurnsByRoute: Record<ChatRoute, number> = { normal: 0, taskFlow: 0 };

/** session_id 到 CLI 路由的内存映射，用于 token budget 压缩时选中正确 resetter。 */
export const chatSessionRouteById = new Map<string, ChatRoute>();

/** plan/review workflow 结束后保留进程的闲置窗口。 */
export const PLAN_REVIEW_IDLE_DISPOSE_MS = 10 * 60 * 1000;

/** 当前用户消息应发送到的 Chat CLI 路由（容器可变字段，避免导出可变 let）。 */
export const chatRouteState: { active: ChatRoute } = { active: 'normal' };

/** 用户是否主动取消了当前 CLI 回合；CLI 退出时据此区分「主动取消」与「异常退出」。 */
export const chatCliCancelState: { requested: boolean } = { requested: false };

/** An unanswered question belongs to the adapter and conversation which issued it, even if the view is recreated. */
export interface PendingMainQuestion {
    route: ChatRoute;
    input: unknown;
    adapter: StreamJsonCliAdapter;
    epoch?: string;
    viewId: string; // Fresh even when a replacement CLI reuses the protocol requestId.
    releaseRecovery?: () => void;
}
export const pendingAskUserRequests = new Map<string, PendingMainQuestion>();

/** Discard all main-chat question capabilities and release only their originating recovery blockers. */
export function clearMainQuestions(): void {
    const old = [...pendingAskUserRequests.values()];
    pendingAskUserRequests.clear();
    clearQuestions(pendingAskUserRequests);
    for (const question of old) question.releaseRecovery?.();
}


/** 是否有任意一条路由正在执行任务。 */
export function isAnyRouteBusy(): boolean {
    return routes.normal.busy || routes.taskFlow.busy || routes.normal.pendingTurns > 0;
}

let composerRunId = '';
let composerInput = '';

// A relay request may end long before its CLI turn. Only the final result releases
// continuations; a process reset or failed send invalidates them instead.
let pendingCliTurn: { result: Promise<boolean>; settle: (finished: boolean) => void } | undefined;

/** Return the current main CLI turn's terminal signal, or undefined when no result is outstanding. */
export function currentCliTurnResult(): Promise<boolean> | undefined { return pendingCliTurn?.result; }

/** Settle waiters once, without letting an interrupted process authorize a new send. */
function settleCliTurn(finished: boolean): void {
    pendingCliTurn?.settle(finished);
    pendingCliTurn = undefined;
}

/** Return the explicit input for this generation only, never an attachment-expanded or internal prompt. */
export function mainComposerInput(): string { return composerRunId && isAnyRouteBusy() ? composerInput : ''; }

/** Return the token of the exact active main composer generation. */
export function mainComposerRunID(): string {
    if (!isAnyRouteBusy()) { composerRunId = ''; composerInput = ''; }
    else if (!composerRunId) composerRunId = randomUUID();
    return composerRunId;
}

/** Update remote and local observers from the same generation state, including transitions between heartbeats. */
function publishComposerRunning(route?: ChatRoute): void {
    const running = !!mainComposerRunID();
    notifyRemoteChange();
    void getChatViewHost()?.postMessage({ type: 'chat/running', running, route });
}

/**
 * relay 请求进出时调整指定路由的在途计数并同步 busy 状态。
 *
 * @param route 目标路由。
 * @param busy true 表示新增一个在途请求，false 表示结束一个。
 * @param requestId Router-issued ID shared only by the start/end callbacks of the same HTTP request.
 * @returns True only for an actual change; duplicate and pre-reset receipts are no-ops.
 */
export function setRelayRouteBusy(route: ChatRoute, busy: boolean, requestId: string): boolean {
    const state = routes[route];
    if (!requestId || state.relayRequests.has(requestId) === busy) return false;
    if (busy) state.relayRequests.add(requestId); else state.relayRequests.delete(requestId);
    state.relayActiveCount = state.relayRequests.size;
    state.busy = state.relayActiveCount > 0;
    Logger.info(`Chat CLI 执行状态(${route})：${state.busy ? '执行中' : '空闲'}，active=${state.relayActiveCount}`);
    publishComposerRunning(route);
    return true;
}

/** 取指定路由的 CLI 子进程实例。 */
export function getCliProcessForRoute(route: ChatRoute): CliProcess | undefined {
    return routes[route].process;
}

/** 取指定路由的 stream-json 适配器实例。 */
export function getStreamAdapterForRoute(route: ChatRoute): StreamJsonCliAdapter | undefined {
    return routes[route].adapter;
}

/** 取指定路由最近一次已知的 session_id，未初始化时为空串。 */
export function getSessionIdForRoute(route: ChatRoute): string {
    return routes[route].sessionId;
}

/** 判断指定路由是否正在执行任务。 */
export function isRouteBusy(route: ChatRoute): boolean {
    return routes[route].busy || routes.normal.pendingTurns > 0;
}

/**
 * 登记整轮投递/结束，保护原生设置重启不打断工具执行。
 * @param delta 投递 +1，result 或发送失败 -1。
 * @param input 已确认的输入框原文；内部回合不传，不使用 CLI 拼装的提示。
 * @param finished false when stdin failed rather than a CLI result arriving.
 */
export function noteCliTurn(delta: 1 | -1, input = '', finished = true): void {
    if (delta === 1 && !pendingCliTurn) {
        let settle!: (finished: boolean) => void;
        const result = new Promise<boolean>(resolve => { settle = resolve; });
        pendingCliTurn = { result, settle };
    }
    routes.normal.pendingTurns = Math.max(0, routes.normal.pendingTurns + delta);
    if (delta === 1) { composerRunId = randomUUID(); composerInput = input; }
    else if (routes.normal.pendingTurns === 0) { composerRunId = ''; composerInput = ''; settleCliTurn(finished); }
    Logger.debug(`[task-flow] CLI turn ${delta === 1 ? 'sent' : finished ? 'finished' : 'aborted'}, pending=${routes.normal.pendingTurns}`);
    publishComposerRunning();
}

/** 强制把指定路由的在途计数与 busy 状态归零，并同步给 webview。 */
export function resetRouteBusy(route: ChatRoute): void {
    const state = routes[route];
    state.relayRequests.clear();
    state.relayActiveCount = 0;
    state.busy = false;
    state.pendingTurns = 0;
    if (route === 'normal') settleCliTurn(false);
    publishComposerRunning(route);
}

/** 归零全部两条路由（normal / taskFlow）的 busy 状态。 */
export function resetAllRouteBusy(): void {
    resetRouteBusy('normal');
    resetRouteBusy('taskFlow');
}

/** 根据旧 sessionId 找到触发 token 压缩的 CLI 路由，未命中时回退当前活动路由。 */
export function resolveRouteForSessionId(sessionId: string | undefined): ChatRoute {
    if (!sessionId) return chatRouteState.active;
    return chatSessionRouteById.get(sessionId) ?? chatRouteState.active;
}
