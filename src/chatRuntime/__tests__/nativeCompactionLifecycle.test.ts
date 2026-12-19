/** @file 原生策略安全重启回归：工具间隙、待应用、resume 与取消。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
const stub = installVscodeStub({ values: { claudeCodeConfigHelper: { 'chat.autoCompact.enabled': true } } });
const lifecycle = require('../cliLifecycle') as typeof import('../cliLifecycle');
const route = require('../routeState') as typeof import('../routeState');
const runtime = require('../../runtime') as typeof import('../../runtime');
const { buildNativeCompactionPolicy } = require('../../nativeCompactionPolicy') as typeof import('../../nativeCompactionPolicy');

test('the first init makes an otherwise unchanged running child reusable only for that cwd and session', () => {
    const { CliProcess } = require('../../chat/cli/cliProcess') as typeof import('../../chat/cli/cliProcess');
    const p = new CliProcess(), config = {cwd:'/fixture',cliPath:'fixture',cliArgs:[],cliEnv:{},transport:'streamJsonStdio' as const,enabled:true};
    Object.assign(p,{currentConfig:config,isRunning:()=>true});
    const resumed = {...config,resumeSessionId:'session-A'};
    p.bindInitialSession('/other','session-A'); assert.equal(p.isRunningWithConfig(resumed),false);
    p.bindInitialSession(config.cwd,'session-A'); assert.equal(p.isRunningWithConfig(resumed),true);
    p.bindInitialSession(config.cwd,'session-B'); assert.equal(p.isRunningWithConfig({...resumed,resumeSessionId:'session-B'}),false);
    assert.equal(p.isRunningWithConfig({...resumed,model:'different'}),false);
});

test('工具调用 HTTP 空隙不能重启，整轮结束后保留会话应用关闭策略', async () => {
    const messages: Array<Record<string, unknown>> = [];
    let enabled = true;
    let starts = 0;
    let compacting = false;
    let busyDuringConfigRead = false;
    const configs: import('../../chat/cli/types').ChatCliConfig[] = [];
    const readConfig = () => {
        const native = buildNativeCompactionPolicy('m', 200000, enabled, {}, [], '2.1.280');
        return { enabled: true, cliPath: '/synthetic-cli', cliArgs: [], model: 'p/m', cwd: '/tmp', transport: 'streamJsonStdio' as const, cliEnv: native.env, nativeCompaction: native.policy };
    };
    lifecycle.createCliLifecycleServices({ getConfigWithRelayEnv: async () => readConfig(), getRoutedConfigsWithRelayEnv: async () => {
        if (busyDuringConfigRead) { busyDuringConfigRead = false; route.noteCliTurn(1); }
        return { normal: readConfig() };
    } } as never);
    const fakeProcess = {
        isRunning: () => starts > 0,
        isRunningWithConfig: () => false,
        start: async (config: import('../../chat/cli/types').ChatCliConfig) => { starts++; configs.push(config); },
        onChunk: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }),
        getCwd: () => '/tmp'
    };
    route.routes.normal.process = fakeProcess as never;
    route.routes.normal.sessionId = 'original-session';
    runtime.setRelayServer({ getActualPort: () => 23456 } as never);
    runtime.setChatViewHost({ postMessage: async (message: Record<string, unknown>) => { messages.push(message); return true; } } as never);
    lifecycle.configureCliLifecycle({
        ensureRelayServerStarted: async () => 23456,
        appendRestartNotice: async () => undefined, getActiveAssistantId: () => undefined, finishActiveAssistantMessage: async () => undefined,
        showChatToast: async () => undefined, clearHttpExpectation() {}, cancelPendingResend() {},
        handleParsedCliEvent: async () => undefined, notifyPermissionDeniedToUser() {}, logMcpInjection() {},
        getCompactionService: () => ({ isCompactionInFlight: () => compacting, releaseCliCompactions() {} } as never)
    });
    try {
        await lifecycle.startChatCliPair();
        assert.equal(starts, 1);
        route.noteCliTurn(1);
        route.setRelayRouteBusy('normal', true, 'probe');
        route.setRelayRouteBusy('normal', false, 'probe');
        assert.equal(route.isAnyRouteBusy(), true);
        enabled = false;
        stub.values.claudeCodeConfigHelper['chat.autoCompact.enabled'] = false;
        lifecycle.scheduleNativeCompactionRefresh();
        await new Promise(resolve => setTimeout(resolve, 400));
        assert.equal(starts, 1, '工具间隙不能强杀');
        assert.equal(messages.filter(message => message.type === 'autoCompact/current').at(-1)?.pending, true);
        route.noteCliTurn(-1);
        compacting = true;
        await lifecycle.applyPendingNativeCompactionPolicy();
        assert.equal(starts, 1, '真实压缩在途不能重启');
        compacting = false;
        await lifecycle.applyPendingNativeCompactionPolicy();
        assert.equal(starts, 2);
        assert.equal(configs[1].resumeSessionId, 'original-session');
        assert.equal(configs[1].cliEnv.DISABLE_AUTO_COMPACT, '1');
        assert.equal(messages.filter(message => message.type === 'autoCompact/current').at(-1)?.pending, false);
        route.noteCliTurn(1);
        assert.equal(await lifecycle.refreshImageToolsCli(), false); assert.equal(starts, 2);
        route.noteCliTurn(-1);
        compacting = true; assert.equal(await lifecycle.refreshImageToolsCli(), false); compacting = false;
        route.pendingAskUserRequests.set('gif-pending', {} as never);
        assert.equal(await lifecycle.refreshImageToolsCli(), false); route.pendingAskUserRequests.clear();
        assert.equal(await lifecycle.refreshImageToolsCli(), true); assert.equal(starts, 3);
        assert.equal(configs[2].resumeSessionId, 'original-session');
        busyDuringConfigRead = true;
        assert.equal(await lifecycle.refreshImageToolsCli(), false, 'A turn admitted during async config reading keeps schema refresh pending');
        assert.equal(starts, 3); route.noteCliTurn(-1);
        const { setCliUpdateInProgress } = await import('../../setup/gate');
        setCliUpdateInProgress(true);
        try { assert.equal(await lifecycle.refreshImageToolsCli(), false); assert.equal(starts, 3); }
        finally { setCliUpdateInProgress(false); }
        const savedProcess = route.routes.normal.process; route.routes.normal.process = undefined;
        assert.equal(await lifecycle.refreshImageToolsCli(), true); assert.equal(starts, 3);
        route.routes.normal.process = savedProcess;
    } finally {
        lifecycle.disposeCliLifecycleServices();
        route.resetAllRouteBusy();
        runtime.setChatViewHost(undefined);
        runtime.setRelayServer(undefined);
    }
});

/** A real adapter subscription serializes output around an asynchronous patch, without waiting for a permission decision. */
test('main output queue preserves final ordering without holding a result behind a permission modal', async () => {
    const old = { ...route.routes.normal }, calls: string[] = [];
    const tick = () => new Promise<void>(resolve => setImmediate(resolve));
    let releasePatch!: () => void, releaseModal!: () => void;
    const patch = new Promise<void>(resolve => { releasePatch = resolve; });
    const modal = new Promise<void>(resolve => { releaseModal = resolve; });
    route.routes.normal.process = { onChunk:()=>({dispose(){}}), onExit:()=>({dispose(){}}) } as never;
    lifecycle.configureCliLifecycle({handleParsedCliEvent: async (event: import('../../chat/cli/cliAdapter').ParsedCliEvent) => {
        if (event.type === 'segments') { calls.push('patch'); await patch; calls.push('applied'); }
        if (event.type === 'tool/permissionRequest') { calls.push('ask'); await modal; calls.push('answered'); }
        if (event.type === 'done') calls.push('result');
    }} as never);
    try {
        lifecycle.rebuildNormalAdapter(); const adapter = route.routes.normal.adapter as any;
        adapter.emitParsed({type:'segments',segments:[]});
        adapter.emitParsed({type:'tool/permissionRequest',requestId:'fixture'});
        adapter.emitParsed({type:'done',turnFinished:true});
        await tick(); assert.deepEqual(calls,['patch']);
        releasePatch(); await tick(); assert.deepEqual(calls,['patch','applied','ask','result']);
        releaseModal(); await tick(); assert.equal(calls.at(-1),'answered');
    } finally {releasePatch(); releaseModal();route.routes.normal.adapterSubscription?.dispose();route.routes.normal.adapter?.dispose();Object.assign(route.routes.normal,old);}
});

/** Deactivation must not drop the last process handle while exit is unconfirmed, even if a sibling close fails. */
test('shutdown waits for every owned child and retains an unconfirmed handle', async () => {
    const {closeRouteProcesses} = await import('../../activation/shutdown');
    const oldNormal = route.routes.normal.process, oldFlow = route.routes.taskFlow.process;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const pending = {close: () => gate}, failed = {close: async () => {throw Error('stop failed');}};
    route.routes.normal.process = pending as never; route.routes.taskFlow.process = failed as never;
    try {
        let settled = false;
        const check = assert.rejects(closeRouteProcesses(), /未能确认/).then(() => { settled = true; });
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(settled, false); assert.equal(route.routes.normal.process, pending);
        release(); await check;
        assert.equal(route.routes.normal.process, undefined); assert.equal(route.routes.taskFlow.process, failed);
    } finally {release(); route.routes.normal.process = oldNormal; route.routes.taskFlow.process = oldFlow;}
});

/** Reject expired clicks; only the owned process exit clears the active generation. */
test('main stop keeps the running button until the owned process exits', async t => {
    const { LlsTaskService } = await import('../../llsTask/service');
    const service = new LlsTaskService({} as never);
    t.after(() => service.dispose());
    t.mock.method(runtime, 'getLlsTaskService', () => service);
    service.markWorkflowCreationPending();
    const previous = { ...route.routes.normal };
    let stops = 0, done = false, release!: () => void, entered!: () => void;
    const stopping = new Promise<void>(resolve => { entered = resolve; });
    const exit = new Promise<void>(resolve => { release = resolve; });
    // Install this test's own lifecycle callbacks rather than depending on a preceding test's setup.
    lifecycle.configureCliLifecycle({clearHttpExpectation() {}, getActiveAssistantId: () => 'fixture-reply', finishActiveAssistantMessage: async () => {}} as never);
    route.routes.normal.process = { isRunning: () => true, stop: async () => { stops++; entered(); await exit; } } as never;
    try {
        route.noteCliTurn(1);
        const earlier = route.mainComposerRunID();
        route.noteCliTurn(-1);
        route.noteCliTurn(1);
        const latest = route.mainComposerRunID();
        assert.notEqual(latest, earlier);
        await assert.rejects(lifecycle.stopMainCliTurn(() => route.mainComposerRunID() === earlier, () => {}, () => {}), /STALE_TARGET/);
        assert.equal(stops, 0);
        const operation = lifecycle.stopMainCliTurn(() => route.mainComposerRunID() === latest, () => {}, () => { done = true; });
        await stopping;
        assert.equal(route.mainComposerRunID(), latest);
        assert.equal(done, false);
        assert.equal(service.hasPendingWorkflowCreation(), true);
        release(); await operation;
        assert.equal(service.hasPendingWorkflowCreation(), false);
        assert.equal(done, true);
        assert.equal(stops, 1);
        assert.equal(route.mainComposerRunID(), '');
    } finally {
        release();
        Object.assign(route.routes.normal, previous);
        route.resetAllRouteBusy();
    }
});
