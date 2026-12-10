/** @file 通用恢复装配桥；旧自愈接口不再拥有重试额度或重发计时器。 */
import { randomUUID } from 'node:crypto';
import * as http from 'node:http';
import { Logger } from '../logger';
import { getRelayServer, getChatViewHost } from '../runtime';
import { RequestRecoveryController, type RecoveryContext, type RecoveryIdentity } from './requestRecovery';
import type { RelayUpstreamRequestInfo } from '../relay/router';
import type { RelayRequestOutcome } from '../relay/requestOutcome';
import { routes } from './routeState';

/** An observation is provisional until the same adapter confirms the SID. Never store input, URLs or credentials here. */
interface FirstRequest {
    owner: RecoveryIdentity;
    sessionId: string;
    compact: boolean;
    outcome?: RelayRequestOutcome;
}
const firstRequests = new Map<string, FirstRequest>();

/** Compare the immutable part of a submission identity; only sessionId may be filled later. */
function sameSubmission(a: RecoveryIdentity | undefined, b: RecoveryIdentity | undefined): boolean {
    return !!a && !!b && a.generation === b.generation && a.cycle === b.cycle && a.turnId === b.turnId && a.cliInstanceId === b.cliInstanceId;
}

/** Copy only identity fields, even if the controller supplied a full RecoveryContext. */
function identityOnly({generation, cycle, turnId, cliInstanceId, sessionId}: RecoveryIdentity): RecoveryIdentity {
    return {generation, cycle, turnId, cliInstanceId, sessionId};
}

/** 生命周期层提供安全中断/恢复和保留会话的发送动作。 */
export interface RecoveryRuntimeActions {
    /** 最终成功通知，用于合并任务流续推。 */
    onSucceeded?(): void;
    submit(context: Readonly<RecoveryContext>, signal: AbortSignal): Promise<void>;
    recoverCli(context: Readonly<RecoveryContext>, signal: AbortSignal, restartRelay: boolean): Promise<void>;
}
let actions: RecoveryRuntimeActions | undefined;
let expectation: ReturnType<typeof setTimeout> | undefined;
const requestIdentities = new Map<string, RecoveryIdentity>();
/** Summary requests are tied to the turn that initiated them, but never counted as ordinary recoverable requests. */
const compactionIdentities = new Map<string, RecoveryIdentity>();
/** 每次提交绑定到具体适配器，事件到达时立即捕获身份。 */
const adapterIdentities = new WeakMap<object, RecoveryIdentity>();
/** The parser can see init before the send is admitted or before the queued UI event updates route state. */
const adapterSessions = new WeakMap<object, string>();

/** Get only a SID actually observed on this adapter, never one inferred from inbound HTTP. */
export function getInitialAdapterSession(adapter: object): string | undefined { return adapterSessions.get(adapter); }

/** Bind this exact adapter, without retaining prompt text in its event identity. */
export function bindRecoveryAdapter(adapter: object, identity: RecoveryIdentity): void {
    adapterIdentities.set(adapter, identityOnly(identity));
}

/** Snapshot the current submission at HTTP admission, before reading the body or awaiting provider lookup. */
export function captureRecoveryStart(): (info: RelayUpstreamRequestInfo) => void {
    const adapter = routes.normal.adapter;
    const owner = adapter && getRecoveryAdapterIdentity(adapter);
    return info => {
        if (owner && adapter === routes.normal.adapter) observeRecoveryRequestStart(info, owner);
    };
}

/** Accept the first SID only from the current adapter, then reconcile matching admissions before later CLI events. */
export function bindFirstRecoverySession(adapter: object, identity: RecoveryIdentity | undefined, sid: string): RecoveryIdentity | undefined {
    if (!sid || adapter !== routes.normal.adapter) return;
    const previous = adapterSessions.get(adapter);
    if (previous && previous !== sid) return;
    adapterSessions.set(adapter, sid);
    if (!identity || !sameSubmission(adapterIdentities.get(adapter), identity)) return;
    const bound = requestRecoveryController.bindSession(identity, sid);
    if (!bound) return;
    bindRecoveryAdapter(adapter, bound);
    const matches = [...firstRequests.entries()].filter(([, item]) => sameSubmission(item.owner, bound) && item.sessionId === sid);
    firstRequests.clear();
    // Register all starts first: an early receipt must not release a different still-outstanding request.
    for (const [id,item] of matches) registerRecoveryRequest(bound, id, item.compact);
    for (const [,item] of matches) if (item.outcome) observeRecoveryRequestOutcome(item.outcome);
    return bound;
}

/** 返回事件订阅对应的身份副本；未登记不得猜配。 */
export function getRecoveryAdapterIdentity(adapter: object): RecoveryIdentity | undefined {
    const identity = adapterIdentities.get(adapter);
    return identity ? { ...identity } : undefined;
}

/** 单例控制器；所有恢复统一消耗五档额度。 */
export const requestRecoveryController = new RequestRecoveryController({
    now: () => Date.now(),
    setTimer: (callback, delay) => setTimeout(callback, delay),
    clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
    recover: async (context, signal) => {
        if (!actions) throw new Error('Recovery runtime not configured');
        if (context.lastFailure?.stage === 'cli_to_relay') {
            const healthy = await probeRelayHealth();
            signal.throwIfAborted();
            await actions.recoverCli(context, signal, !healthy);
            signal.throwIfAborted();
        }
        await actions.submit(context, signal);
        signal.throwIfAborted();
    },
    notify: state => {
        Logger.info(`[request-recovery] state=${state.state} turn=${state.turnId} generation=${state.generation} attempt=${state.attemptsUsed} next=${state.nextRetryAt ?? '-'}`);
        if (state.state === 'awaiting_request') {
            clearHttpExpectation('awaiting_request');
            const identity = { ...state };
            expectation = setTimeout(() => { expectation = undefined; void onHttpExpectationTimeout(identity); }, 120000);
        } else clearHttpExpectation(`state:${state.state}`);
        void postRecoveryState();
        if (state.state === 'succeeded') actions?.onSucceeded?.();
    }
});

/** 推送当前内存状态，排除原始提交和错误正文。 */
export async function postRecoveryState(): Promise<void> {
    const snapshot = requestRecoveryController.getSnapshot();
    if (!snapshot) { await getChatViewHost()?.postMessage({ type: 'request/recovery', state: null }); return; }
    const { originalPrompt: _prompt, lastFailure: _failure, ...state } = snapshot;
    await getChatViewHost()?.postMessage({ type: 'request/recovery', state });
}

/** 装配动作，不在模块导入时启动进程或模型请求。 */
export function configureRecoveryRuntime(value: RecoveryRuntimeActions): void { actions = value; }

/** 登记新提交并清理普通请求和压缩请求身份，内部恢复不得重新登记回合。 */
export function beginRecoveryTurn(input: Pick<RecoveryContext, 'sessionId' | 'cliInstanceId' | 'route' | 'originalPrompt' | 'deliveryState'>): RecoveryIdentity {
    clearHttpExpectation('new_turn');
    firstRequests.clear(); requestIdentities.clear(); compactionIdentities.clear();
    const identity = requestRecoveryController.beginTurn({ ...input, turnId: randomUUID() });
    return identity;
}

/** 兼容旧调用；计时统一移至实际发送入口，不能重复登记 prompt。 */
export function armHttpExpectation(_prompt: string): void {}

/** 清除观测计时，不清除逻辑回合与恢复额度。 */
export function clearHttpExpectation(_reason: string): void {
    if (expectation !== undefined) clearTimeout(expectation);
    expectation = undefined;
}

/** 取消计时及所有普通/压缩请求的迟到恢复，保留聊天历史。 */
export function cancelPendingResend(reason: string): void {
    clearHttpExpectation(reason);
    firstRequests.clear(); requestIdentities.clear(); compactionIdentities.clear();
    requestRecoveryController.cancelRecovery(reason);
}

/** 只读健康探测，不调用模型接口，不产生 relay hit。 */
export async function probeRelayHealth(): Promise<boolean> {
    const port = getRelayServer()?.getActualPort();
    if (!port) return false;
    return new Promise(resolve => {
        const req = http.get({ hostname: '127.0.0.1', port, path: '/_lls/health', timeout: 3000 }, res => {
            res.resume();
            resolve(res.statusCode === 204);
        });
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.on('error', () => resolve(false));
    });
}

/** 未命中不等于 CLI 已终止；未完成安全中断装配前仅记录停滞证据。 */
export async function onHttpExpectationTimeout(identity?: RecoveryIdentity): Promise<void> {
    const current = requestRecoveryController.getSnapshot();
    if (!identity || !current || !sameSubmission(current, identity) || current.sessionId !== identity.sessionId) return;
    if (current.state !== 'awaiting_request' || current.deliveryState === 'unknown') return;
    const healthy = await probeRelayHealth();
    const latest = requestRecoveryController.getSnapshot();
    if (!latest || !sameSubmission(latest, identity) || latest.sessionId !== identity.sessionId || latest.state !== 'awaiting_request') return;
    Logger.warn(`[request-recovery] CLI 未命中网关，恢复时先终止旧进程：healthy=${healthy}`);
    requestRecoveryController.onExpectedRequestTimeout(identity);
}

/** Register only a confirmed session/request pair; ordinary HTTP delivery and compact blockers are distinct. */
function registerRecoveryRequest(owner: RecoveryIdentity, requestId: string, compact: boolean): void {
    if (compact) {
        compactionIdentities.set(requestId, identityOnly(owner));
        clearHttpExpectation('compaction_started');
        requestRecoveryController.setBlocked(owner, `compaction:${requestId}`, true);
    } else {
        requestIdentities.set(requestId, identityOnly(owner));
        requestRecoveryController.onRelayRequestStarted(owner, requestId);
    }
}

/** Stage only explicitly identified HTTP requests for the admitted turn; HTTP never assigns the CLI session ID. */
export function observeRecoveryRequestStart(info: RelayUpstreamRequestInfo, owner?: RecoveryIdentity): void {
    const c = requestRecoveryController.getSnapshot();
    const usage = info.usageContext;
    if (!c || c.state === 'cancelled' || !usage?.requestId || !usage.sessionId || info.route !== usage.route) return;
    if (owner && !sameSubmission(c, owner)) return;
    // Task-flow sends also use the normal CLI endpoint, but a taskFlow endpoint cannot belong to a normal send.
    if (info.route !== 'normal' && info.route !== c.route) return;
    if (!c.sessionId) {
        if (c.state !== 'awaiting_request' || !owner || owner.sessionId || firstRequests.has(usage.requestId)) return;
        firstRequests.set(usage.requestId, {owner:identityOnly(owner), sessionId:usage.sessionId, compact:usage.compactCommandTriggered});
        return;
    }
    if (c.sessionId === usage.sessionId) registerRecoveryRequest(c, usage.requestId, usage.compactCommandTriggered);
}

/** 按入口身份上报结果；专用压缩失败终止自动恢复，迟到结果不作用于新回合。 */
export function observeRecoveryRequestOutcome(result: RelayRequestOutcome): void {
    const usage = result.context;
    if (!usage) return;
    const candidate = firstRequests.get(usage.requestId);
    if (candidate) {
        if (!candidate.outcome && candidate.sessionId === usage.sessionId && candidate.compact === usage.compactCommandTriggered) candidate.outcome = result;
        return;
    }
    const compactIdentity = compactionIdentities.get(usage.requestId);
    if (usage?.compactCommandTriggered) {
        compactionIdentities.delete(usage.requestId);
        if (compactIdentity) {
            if (result.retryable === false) {
                clearHttpExpectation('compaction_failed');
                requestRecoveryController.stopAutomaticRetry(compactIdentity, { stage: 'compaction', code: 'dedicated_compaction_failed', status: result.upstreamStatus });
            }
            requestRecoveryController.setBlocked(compactIdentity, `compaction:${usage.requestId}`, false);
        }
        return;
    }
    const requestId = usage?.requestId;
    const identity = requestId && requestIdentities.get(requestId);
    if (!requestId || !identity) return;
    requestIdentities.delete(requestId);
    requestRecoveryController.onRelayRequestFinished(identity, requestId, result.status === 'error' ? {
        stage: result.stage, status: result.upstreamStatus && result.upstreamStatus >= 400 ? result.upstreamStatus : result.mappedStatus,
        code: result.code, retryAfter: result.retryAfter, ...(result.retryable === false ? { retryable: false } : {})
    } : undefined);
}
