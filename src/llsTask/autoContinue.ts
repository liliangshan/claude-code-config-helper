/** @file LLS CCAI 任务流自动续推调度器。 */

import * as vscode from 'vscode';
import { Logger } from '../logger';
import type { LlsTaskService } from './service';

/**
 * 自动续推时使用的"提交一条用户消息"回调。
 *
 * 优先用于内置 Chat WebView + stream-json CLI 适配器场景：实现侧应直接把
 * `text` 作为一条用户消息塞到 CLI stdin（同时让该消息出现在 Chat UI 中），
 * 完全绕开剪贴板、`claude-vscode.focus`、osascript / SendKeys 等系统级模拟，
 * 解决"非外部 Claude Code 扩展环境下命令不存在 / 焦点抢不到"的问题。
 *
 * @param text 续推提示词文本。
 * @param isCurrent 投递前再次检查取消、任务完成和 CLI 是否已被另一回合占用。
 * @returns 提交完成 Promise。
 */
export type AutoContinueSubmitter = (text: string, isCurrent: () => boolean) => Promise<void>;

/**
 * 自动续推提交前的异步回调。
 *
 * 用于在真正提交续推 prompt 前执行前置动作，例如触发 CLI 原生压缩。
 *
 * @returns 前置动作完成 Promise。
 */
export type AutoContinueBeforeSubmit = () => Promise<void>;

/**
 * 上一轮主对话响应缺失任务流工具调用时的续推延时，单位毫秒。
 *
 * 上游模型（尤其是 OpenAI 兼容侧的国产模型）有时会"幻觉"地用文本声称已经
 * 执行了工具，却没有真正发出 tool_use。原来 30 秒延时太长，用户大概率会
 * 提前手动重发；这里缩短到 4 秒，保证主对话刚结束就能自动重试。
 */
const AUTO_CONTINUE_DELAY_MS = 4_000;

/**
 * 本地任务流工具（create/update_llsccai_task_workflow）拦截执行后的续推延时，
 * 单位毫秒。
 *
 * 此时上一轮 Claude Code 已经看到拦截器伪造的 tool_result 文本，需要等待它
 * 完成内部 turn 结束流程再触发下一轮；4 秒能在用户体感上"连贯执行"，又能
 * 给 Claude Code 留出消化时间，避免抢跑。
 */
const TOOL_CONTINUE_DELAY_MS = 4_000;

/**
 * 命中非任务流工具后「空闲看门狗」的等待时长，单位毫秒。
 *
 * 命中 Write/Edit 等非任务流工具后，本应由 Claude Code 自己发起 tool_result
 * 往返继续干活，扩展不该抢跑。看门狗只在 CLI 这轮结束后「持续静默」超过本
 * 时长（期间没有任何新请求）时，才判定 CLI 真停了并兜底续推一次。
 *
 * 取 30 秒而非 4 秒：CLI 在大任务里写完一个文件后，常常要花十几到几十秒做
 * 内部 turn 收尾、下一步规划、甚至本地工具执行，期间未必立刻发出下一条网络
 * 请求。4 秒太短会在 CLI 其实还要自己往下走时过早抢跑，导致看门狗与 CLI 各
 * 推一轮、出现重复续推观感。30 秒能覆盖绝大多数「CLI 自己接手」的间隙，只在
 * 确实长时间静默时才兜底。
 */
const IDLE_WATCHDOG_DELAY_MS = 30_000;

/** Shared retry allowance for text-only replies and workflow calls with no actual changes. */
export const MAX_CONSECUTIVE_MISSING_TOOL_COUNT = 3;

/**
 * 自动续推调度器。
 *
 * 全局只维护一个定时器；每次 schedule 前都会 cancel 旧定时器。
 * 定时器触发时会重新检查 workflow 是否仍存在、是否未完成，避免过期补刀。
 *
 * 支持两种续推场景：
 *
 * - {@link schedule}：纯文本或无变化回写，限次重试；
 * - {@link scheduleAfterWorkflowTool}：任务流已创建或状态确实改变，重置重试额度。
 */
export class AutoContinueScheduler {
    /** 当前等待中的全局定时器句柄。 */
    private static timer: NodeJS.Timeout | undefined;

    /** 递增全局版本号，用于识别被取消的旧定时器。 */
    private static version = 0;

    /** Consecutive no-progress responses in the main chat only. */
    private static consecutiveMissingCount = 0;

    /** A paused workflow has no pending timer, but is not a successful logical run. */
    public static isPausedForNoProgress(): boolean {
        return AutoContinueScheduler.consecutiveMissingCount > MAX_CONSECUTIVE_MISSING_TOOL_COUNT;
    }

    /** Start a fresh retry budget only for a new accepted user turn, never an automatic continuation. */
    public static beginUserTurn(): void {
        AutoContinueScheduler.consecutiveMissingCount = 0;
    }

    /** Only a bound submitter may deliver unattended continuations. */
    private static submitter: AutoContinueSubmitter | undefined;

    /** 外部注入的续推提交前回调。 */
    private static beforeSubmit: AutoContinueBeforeSubmit | undefined;
    /** 恢复控制器的同步守卫，不引入 runtime 反向依赖。 */
    private static recoveryGuard: (() => boolean) | undefined;
    /** 多次暂停只保留一份续推意图。 */
    private static deferredByRecovery = false;

    /** 装配共享 CLI 恢复互斥条件。 */
    public static setRecoveryGuard(guard: (() => boolean) | undefined): void {
        AutoContinueScheduler.recoveryGuard = guard;
    }

    /** 恢复期间暂停且合并意图，不增加缺失工具计数。 */
    private deferForRecovery(): boolean {
        if (!AutoContinueScheduler.recoveryGuard?.()) return false;
        this.cancel('请求恢复占用 CLI');
        this.notifyRequestStarted();
        AutoContinueScheduler.deferredByRecovery = this.service.hasActiveWorkflow() && !this.service.isWorkflowCompleted();
        return true;
    }

    /** 明确恢复成功后重新检查任务流，已有正常定时器则不重复补发。 */
    public resumeAfterRecovery(): void {
        if (AutoContinueScheduler.recoveryGuard?.() || !AutoContinueScheduler.deferredByRecovery) return;
        AutoContinueScheduler.deferredByRecovery = false;
        if (!this.service.hasActiveWorkflow() || this.service.isWorkflowCompleted() || AutoContinueScheduler.timer) return;
        this.scheduleAfter(TOOL_CONTINUE_DELAY_MS, '恢复后 4 秒', 'workflow');
    }

    /**
     * 空闲看门狗:是否处于「命中非任务流工具后等待 CLI 自己往下走」的观察期。
     *
     * 设计目标:命中 Write/Edit 等非任务流工具时,本应由 Claude Code 自己发起
     * tool_result 往返继续干活,所以不立即续推。但部分情况下 CLI 这轮请求结束后
     * 并不自动续做剩余工作,任务流就卡在半截。于是引入「请求活动看门狗」:
     *   - 命中非任务流工具、这轮结束时 → {@link armIdleWatchdog} 置 true 并启动延时;
     *   - 期间任何新请求进来 → {@link notifyRequestStarted} 把它打回 false(CLI 仍在活动);
     *   - 延时到点仍为 true(这段时间没有任何新请求)→ 判定 CLI 真停了,兜底续推一次。
     *
     * 续推自身会触发新请求,又会把该标志打回 false,因此不会自激连环触发。
     */
    private static idleWatchdogPending = false;

    /** 空闲看门狗延时定时器句柄。 */
    private static idleWatchdogTimer: NodeJS.Timeout | undefined;

    /** Version of a fired timer still waiting for the result, model preparation or input delivery. */
    private static runningVersion?: number;

    /**
     * @param service 任务流服务，用于读取快照与构造继续推进提示。
     * @param currentTurn Outstanding main CLI result; reset or failed delivery resolves false.
     */
    public constructor(private readonly service: LlsTaskService, private readonly currentTurn?: () => Promise<boolean> | undefined) {}

    /**
     * 判断调度器当前是否「手里有活」，即任务流正在被自动推进。
     *
     * 三个静态字段任一为真即成立：续推定时器在等、空闲看门狗定时器在跑、
     * 或看门狗仍处于观察期。字段本就是进程级单例，因此做成静态方法，
     * 调用方无需持有调度器实例。
     *
     * 主要用于任务流恢复弹窗的守卫：任务流已经在自动跑了，就不该再弹
     * 「是否恢复未完成任务流」的模态框把它盖住。
     *
     * @returns 有续推定时器或看门狗在挂时返回 true。
     */
    public static hasPendingWork(): boolean {
        return !!(
            AutoContinueScheduler.timer
            || AutoContinueScheduler.idleWatchdogTimer
            || AutoContinueScheduler.idleWatchdogPending
            || AutoContinueScheduler.runningVersion === AutoContinueScheduler.version
        );
    }

    /** Identify the exact dormant timer. A fired callback preparing a send cannot yield to a phone click. */
    public static followUpWait(): string | undefined {
        if (this.runningVersion !== undefined) return;
        if (!this.hasPendingWork() && !this.deferredByRecovery) return 'idle';
        return JSON.stringify([this.version, Number(this.timer ?? 0), Number(this.idleWatchdogTimer ?? 0),
            this.idleWatchdogPending, this.deferredByRecovery]);
    }

    /**
     * 注入续推提交回调。
     *
     * 设为 undefined 可恢复"剪贴板 + 模拟回车"旧路径。submitter 是静态字段，
     * 整个扩展进程共享同一份，调用方无需关心调度器实例数量。
     *
     * @param submitter 续推提交回调；传入 undefined 可清空。
     */
    public static setSubmitter(submitter: AutoContinueSubmitter | undefined): void {
        AutoContinueScheduler.submitter = submitter;
        Logger.info(`[LlsTask][AutoContinue] submitter 已${submitter ? '注入' : '清空'}`);
    }

    /**
     * 注入续推提交前回调。
     *
     * 设为 undefined 可清空前置动作。beforeSubmit 是静态字段，整个扩展进程共享。
     *
     * @param beforeSubmit 续推提交前回调；传入 undefined 可清空。
     */
    public static setBeforeSubmit(beforeSubmit: AutoContinueBeforeSubmit | undefined): void {
        AutoContinueScheduler.beforeSubmit = beforeSubmit;
        Logger.info(`[LlsTask][AutoContinue] beforeSubmit 已${beforeSubmit ? '注入' : '清空'}`);
    }

    /**
     * 调度一次 4 秒后的自动续推。
     *
     * 调用前会先取消旧定时器，保证全局同时只有一个定时器。
     *
     * 纯文本、重复状态和无效回写共用重试额度。超过上限后取消旧定时器，
     * 同一轮暂停只通知一次，不重新登记看门狗或延迟续推。
     */
    public schedule(): void {
        if (AutoContinueScheduler.isPausedForNoProgress() || this.deferForRecovery()) return;
        const count = ++AutoContinueScheduler.consecutiveMissingCount;
        Logger.info(`[LlsTask][AutoContinue] 连续无进展 ${count} 轮`);
        if (count > MAX_CONSECUTIVE_MISSING_TOOL_COUNT) {
            this.tripCircuitBreaker(count);
            return;
        }
        this.scheduleAfter(AUTO_CONTINUE_DELAY_MS, '4 秒', 'workflow');
    }

    /**
     * 调度一次本地任务流工具返回后的自动续推。
     */
    public scheduleAfterWorkflowTool(): void {
        this.resetMissingToolCounter('任务流已创建或状态已改变');
        if (this.deferForRecovery()) return;
        this.scheduleAfter(TOOL_CONTINUE_DELAY_MS, '4 秒', 'workflow');
    }

    /**
     * 通知「有新请求进来」,取消空闲看门狗。
     *
     * 只要 relay 收到任意一条新请求,就说明 CLI 仍在活动(自己发起了 tool_result
     * 往返或新一轮对话),无需空闲兜底续推。把看门狗标志打回 false 并清掉延时,
     * 让到点判断直接落空。由 `extension.ts` 在每次 relay 请求开始时调用。
     */
    public notifyRequestStarted(): void {
        if (!AutoContinueScheduler.idleWatchdogPending && !AutoContinueScheduler.idleWatchdogTimer) return;
        AutoContinueScheduler.idleWatchdogPending = false;
        if (AutoContinueScheduler.idleWatchdogTimer) {
            clearTimeout(AutoContinueScheduler.idleWatchdogTimer);
            AutoContinueScheduler.idleWatchdogTimer = undefined;
        }
    }

    /**
     * 启动空闲看门狗:命中非任务流工具、本轮结束后等待 CLI 是否自己往下走。
     *
     * 置 {@link idleWatchdogPending} 为 true 并起 {@link IDLE_WATCHDOG_DELAY_MS} 延时。延时到点时:
     *   - 若期间有新请求把标志打回 false → 不续推(CLI 自己接手了);
     *   - 若标志仍为 true 且任务流活跃未完成 → 走 {@link schedule} 兜底续推一次
     *     (计入熔断,连续无进展最终会熔断,避免任务流卡死又不至于无限自激)。
     */
    public armIdleWatchdog(): void {
        if (AutoContinueScheduler.isPausedForNoProgress() || this.deferForRecovery()) return;
        if (AutoContinueScheduler.idleWatchdogTimer) {
            clearTimeout(AutoContinueScheduler.idleWatchdogTimer);
        }
        AutoContinueScheduler.idleWatchdogPending = true;
        AutoContinueScheduler.idleWatchdogTimer = setTimeout(() => {
            AutoContinueScheduler.idleWatchdogTimer = undefined;
            if (!AutoContinueScheduler.idleWatchdogPending) return;
            AutoContinueScheduler.idleWatchdogPending = false;
            if (!this.service.hasActiveWorkflow() || this.service.isWorkflowCompleted()) {
                Logger.info('[LlsTask][AutoContinue] 空闲看门狗到点:任务流已完成或不存在,跳过续推');
                return;
            }
            Logger.info('[LlsTask][AutoContinue] 30 秒内无新请求，登记兜底续推；仍须等待 CLI 整轮 result');
            this.schedule();
        }, IDLE_WATCHDOG_DELAY_MS);
    }

    /**
     * 重置"连续缺失工具调用"计数器。
     *
     * 任何确认模型重新进入工具调用循环的健康路径都应调用本方法，避免之前
     * 累计的几次缺失把后续续推过早熔断。也可在外部（如 service.clear()
     * 启动新任务流时）显式调用以确保从干净状态开始计数。
     *
     * @param reason 重置原因，便于日志追踪。
     */
    public resetMissingToolCounter(reason: string): void {
        if (AutoContinueScheduler.consecutiveMissingCount === 0) return;
        Logger.info(`[LlsTask][AutoContinue] 重置缺失工具续推计数（原因：${reason}）`);
        AutoContinueScheduler.consecutiveMissingCount = 0;
    }

    /**
     * 触发"连续缺失工具调用"熔断。
     *
     * 取消已登记的续推定时器，弹出 VS Code 警告通知，让用户决定下一步动作。
     * 一旦熔断生效，需要由健康路径（模型重新调用工具）或外部主动调用
     * {@link resetMissingToolCounter} 才会恢复自动续推。
     *
     * @param count 触发熔断时的累计缺失次数，用于日志记录。
     */
    private tripCircuitBreaker(count: number): void {
        this.cancel(`连续 ${count} 轮无进展，熔断自动续推`);
        const texts = this.service.getTexts();
        const message = texts.missingToolCircuitBreaker;
        Logger.warn(`[LlsTask][AutoContinue] 熔断生效：${message}`);
        void vscode.window.showWarningMessage(message);
    }

    /**
     * 按指定延时调度自动续推。
     *
     * @param delayMs 延迟毫秒数。
     * @param label 日志中展示的延迟标签。
     * @param kind 续推种类，目前只保留 `workflow`。
     */
    private scheduleAfter(delayMs: number, label: string, kind: 'workflow'): void {
        this.cancel(`重新调度 ${label} 自动续推`);
        if (!this.service.hasActiveWorkflow()) return;
        const myVersion = ++AutoContinueScheduler.version;
        AutoContinueScheduler.timer = setTimeout(() => {
            void this.runIfCurrent(myVersion);
        }, delayMs);
        Logger.info(`[LlsTask][AutoContinue] 已调度 ${label} 自动续推（kind=${kind}）`);
    }

    /**
     * 取消当前等待中的自动续推定时器。
     *
     * @param reason 取消定时器的调用来源或原因。
     */
    public cancel(reason = '未指定原因'): void {
        AutoContinueScheduler.deferredByRecovery = false;
        this.notifyRequestStarted(); // Invalidate the 30s watchdog too (including manual stop before it fires).
        AutoContinueScheduler.version += 1;
        if (AutoContinueScheduler.timer) {
            clearTimeout(AutoContinueScheduler.timer);
            AutoContinueScheduler.timer = undefined;
            Logger.info(`[LlsTask][AutoContinue] 已取消自动续推定时器：${reason}`);
        }
    }

    /**
     * 扩展停用时的一次性总清理：续推定时器、空闲看门狗、熔断计数全部归零。
     *
     * 三者都挂在静态字段上，而扩展宿主 reload 未必重建模块实例；只 cancel() 定时器
     * 会把「看门狗待触发」和「连续缺失计数」这两份脏状态带进下一次 activate，
     * 表现为刚启动就误熔断或凭空续推一次。
     */
    public disposeAll(): void {
        this.cancel('扩展停用');
        // 复用 notifyRequestStarted 的语义：撤销看门狗标志并清掉延时。
        this.notifyRequestStarted();
        AutoContinueScheduler.consecutiveMissingCount = 0;
    }

    /**
     * 在定时器触发后执行快照检查并提交续推提示。
     *
     * 提交策略：
     *
     * 1. 优先调用 {@link AutoContinueScheduler.submitter}（内置 Chat 链路注入）
     *    直接把续推提示词作为新一轮用户消息提交到 CLI——同时在 Chat UI 中
     *    生成对应的 user 消息条目，不依赖系统级模拟回车，也不会抢焦点。
     * 2. 没有 submitter 时回退到旧的剪贴板 + `claude-vscode.focus` +
     *    `editor.action.clipboardPasteAction` + 系统级模拟回车路径，以兼容
     *    外部 Claude Code 扩展旁路用法。
     *
     * 没有已绑定发送入口时不自动粘贴或发送。
     *
     * @param expectedVersion 定时器创建时捕获的版本号。
     */
    private async runIfCurrent(expectedVersion: number): Promise<void> {
        if (expectedVersion !== AutoContinueScheduler.version) return;
        AutoContinueScheduler.timer = undefined;
        const eligible = () => expectedVersion === AutoContinueScheduler.version && !this.deferForRecovery()
            && this.service.hasActiveWorkflow() && !this.service.isWorkflowCompleted();
        if (!eligible()) return;
        AutoContinueScheduler.runningVersion = expectedVersion;
        try {
            const turn = this.currentTurn?.();
            if (turn) {
                Logger.info('[LlsTask][AutoContinue] 仍在等待 CLI result，暂不投递续推');
                if (!await turn) return; // Reset, cancellation or failed stdin is not a successful handoff.
            }
            const canSend = () => eligible() && !this.currentTurn?.();
            if (!canSend()) return;
            const beforeSubmit = AutoContinueScheduler.beforeSubmit;
            if (beforeSubmit) await beforeSubmit();
            if (!canSend()) return;
            const prompt = this.resolvePromptForCurrentKind();
            if (!prompt) return;
            const submitter = AutoContinueScheduler.submitter;
            if (submitter) {
                Logger.info(`[LlsTask][AutoContinue] 通过 submitter 提交续推消息，长度=${prompt.length}`);
                await submitter(prompt, canSend);
            } else {
                Logger.warn('[LlsTask][AutoContinue] 无绑定的会话发送入口，续推未发送。');
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            Logger.error('[LlsTask][AutoContinue] 自动续推失败：' + message);
        } finally {
            if (AutoContinueScheduler.runningVersion === expectedVersion) AutoContinueScheduler.runningVersion = undefined;
        }
    }

    /**
     * 解析 workflow 续推提示词。
     *
     * 若 workflow 已不存在或已完成则返回空串，调度器据此放弃本次续推。
     *
     * @returns 续推提示词；不需要续推时返回空串。
     */
    private resolvePromptForCurrentKind(): string {
        if (!this.service.hasActiveWorkflow() || this.service.isWorkflowCompleted()) return '';
        const snapshot = this.service.getSnapshot();
        if (!snapshot.workflow) return '';
        return this.service.buildContinuePrompt(snapshot);
    }
}
