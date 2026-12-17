/** @file Completion turns reuse the real user-message transport only after an ownership guard admits them. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';

installVscodeStub({ values: {} });
const messaging = require('../chatMessaging') as typeof import('../chatMessaging');
const lifecycle = require('../cliLifecycle') as typeof import('../cliLifecycle');
const session = require('../chatSession') as typeof import('../chatSession');
const { routes, resetAllRouteBusy } = require('../routeState') as typeof import('../routeState');
const { requestRecoveryController, clearHttpExpectation } = require('../selfHealing') as typeof import('../selfHealing');
const { mainCompactionFailures } = require('../../relay/compactionFailure') as typeof import('../../relay/compactionFailure');

test('a manual retry unlocks only its own failed summary at actual stdin admission',async t=>{
    const old={...routes.normal},oldMessages=session.chatSessionState.messages,active=session.chatSessionState.activeAssistantMessageId;
    const sid='manual-compact-test',other='unrelated-compact-test';
    t.after(()=>{mainCompactionFailures.reset(sid);mainCompactionFailures.reset(other);requestRecoveryController.cancelRecovery('cleanup');clearHttpExpectation('cleanup');resetAllRouteBusy();Object.assign(routes.normal,old);session.chatSessionState.messages=oldMessages;session.chatSessionState.activeAssistantMessageId=active;});
    const healing=require('../selfHealing') as typeof import('../selfHealing');
    const controller=requestRecoveryController;
    let attempts=0,blocked=true;
    t.mock.method(lifecycle,'ensureChatCliStarted',async()=>{});
    routes.normal.sessionId=sid;routes.normal.adapter={sendUserMessage:async()=>{attempts++;blocked=mainCompactionFailures.hasFailed(sid);}} as never;
    session.configureChatSession({getModelLabelForRoute:()=>''});session.chatSessionState.messages=[];
    healing.configureRecoveryRuntime({recoverCli:async()=>assert.fail('no restart'),submit:messaging.submitRecoveryMessage});
    const owner=controller.beginTurn({cliInstanceId:'test',sessionId:sid,turnId:'turn',originalPrompt:'fixture',route:'normal',deliveryState:'accepted'});
    mainCompactionFailures.fail(sid);mainCompactionFailures.fail(other);
    controller.stopAutomaticRetry(owner,{stage:'compaction',code:'dedicated_compaction_failed'});
    assert.equal(controller.retryManually({...owner,cycle:4}),false);assert.ok(mainCompactionFailures.hasFailed(sid));
    assert.ok(controller.retryManually(owner));assert.equal(controller.retryManually(owner),false);
    const end=Date.now()+2000;while(!attempts && Date.now()<end)await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal(attempts,1);assert.ok(mainCompactionFailures.hasFailed(other));assert.equal(blocked,false);
});

test('main image completion creates one normal user-input turn and failed guards never send to another history', async t => {
    const oldMessages = session.chatSessionState.messages, oldActive = session.chatSessionState.activeAssistantMessageId;
    const oldAdapter = routes.normal.adapter, oldSession = routes.normal.sessionId;
    const sent: string[] = [], order: string[] = [];
    t.mock.method(lifecycle, 'ensureChatCliStarted', async () => { order.push('ready'); });
    routes.normal.adapter = { sendUserMessage: async (text: string) => { order.push('send'); sent.push(text); } } as any;
    routes.normal.sessionId = 'test-history'; session.chatSessionState.messages = [];
    session.configureChatSession({ getModelLabelForRoute: () => 'model' });
    messaging.configureChatMessaging({ openBuiltInChat: async () => {}, switchChatRoute: async () => {}, armHttpExpectation() {}, clearHttpExpectation() {}, cancelPendingResend() {}, showChatToast: async () => {} });
    try {
        mainCompactionFailures.fail('test-history');
        await messaging.sendUserMessageToCli('[image-generation-result]\n{}', { beforeSend: async () => { order.push('guard'); }, isTargetCurrent: () => true });
        assert.equal(mainCompactionFailures.hasFailed('test-history'), false, 'Explicit submissions unlock the preceding failed compaction');
        assert.equal(sent.length, 1); assert.equal(session.chatSessionState.messages.length, 1); assert.equal(routes.normal.pendingTurns, 1);
        assert.ok(order.indexOf('guard') < order.indexOf('send')); resetAllRouteBusy();
        const count = session.chatSessionState.messages.length;
        await assert.rejects(messaging.sendUserMessageToCli('stale result', { beforeSend: async () => { throw new Error('changed history'); } }), /changed history/);
        assert.equal(sent.length, 1); assert.equal(session.chatSessionState.messages.length, count);
        await assert.rejects(messaging.sendUserMessageToCli('changed during startup', { beforeSend: async () => {}, isTargetCurrent: () => false }), /target changed/);
        assert.equal(sent.length, 1, 'Final synchronous target check must run immediately before CLI stdin');
    } finally {
        requestRecoveryController.cancelRecovery('test cleanup'); clearHttpExpectation('test cleanup'); resetAllRouteBusy();
        routes.normal.adapter = oldAdapter; routes.normal.sessionId = oldSession;
        session.chatSessionState.messages = oldMessages; session.chatSessionState.activeAssistantMessageId = oldActive;
    }
});
