/** R06: hidden sends retain their logical route without selecting it in the sidebar. No CLI or upstream service. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { ChatRoute } from '../../chat/protocol';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({ values: {} });
const messaging = require('../chatMessaging') as typeof import('../chatMessaging');
const lifecycle = require('../cliLifecycle') as typeof import('../cliLifecycle');
const session = require('../chatSession') as typeof import('../chatSession');
const route = require('../routeState') as typeof import('../routeState');
const healing = require('../selfHealing') as typeof import('../selfHealing');
const { switchChatRoute } = require('../webviewMessages') as typeof import('../webviewMessages');
const runtime = require('../../runtime') as typeof import('../../runtime');

/** Bind the production send and selection paths to a recording adapter, without starting a process. */
function fixture(t: TestContext, failWrite = false) {
    const { routes, chatRouteState } = route;
    const original = { adapter: routes.normal.adapter, sid: routes.normal.sessionId, active: chatRouteState.active };
    const writes: Array<{target: string | undefined; visible: ChatRoute}> = [], changes: ChatRoute[] = [];
    routes.normal.sessionId = 'fixture-session'; chatRouteState.active = 'normal';
    routes.normal.adapter = { sendUserMessage: async () => {
        writes.push({target: healing.requestRecoveryController.getSnapshot()?.route, visible: chatRouteState.active});
        if (failWrite) throw new Error('fixture stdin failed');
    }} as never;
    t.mock.method(runtime, 'getChatViewHost', () => ({postMessage: async (m: import('../../chat/protocol').ExtensionToWebview) => {
        if (m.type === 'route/changed') changes.push(m.route);
        return true;
    }}) as never);
    t.mock.method(lifecycle, 'ensureChatCliStarted', async () => {});
    messaging.configureChatMessaging({ switchChatRoute } as messagingDeps);
    t.after(() => {
        healing.cancelPendingResend('fixture cleanup'); route.resetAllRouteBusy();
        routes.normal.adapter = original.adapter; routes.normal.sessionId = original.sid; chatRouteState.active = original.active;
    });
    return { writes, changes };
}
type messagingDeps = import('../chatMessaging').ChatMessagingDeps;

/** Hold compaction settlement so a user selection occurs after admission but before route attribution / stdin. */
function holdCompaction(t: TestContext) {
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const settled = new Promise<void>(resolve => { release = resolve; });
    t.mock.method(session, 'getTokenBudgetServiceRef', () => ({
        isCompactionInFlight: () => true,
        waitForCompactionSettled: async () => { entered(); await settled; return 'success'; }
    }) as never);
    return { waiting, release };
}

/** Both normal and failed stdin writes must keep their original route without undoing the user's later selection. */
for (const fail of [false, true]) test(`R06 user switches during a hidden send; failWrite=${fail}`, async t => {
    const {writes, changes} = fixture(t, fail); const gate = holdCompaction(t);
    const sending = messaging.sendHiddenUserMessageToCli('fixture'); // Default route is normal at entry.
    try { await gate.waiting; await switchChatRoute('taskFlow', 'fixture user selection'); }
    finally { gate.release(); }
    if (fail) await assert.rejects(sending, /fixture stdin failed/); else await sending;
    assert.deepEqual({writes, selected:route.chatRouteState.active, changes}, {
        writes:[{target:'normal', visible:'taskFlow'}], selected:'taskFlow', changes:['taskFlow']
    });
    assert.equal(route.routes.normal.pendingTurns, fail ? 0 : 1);
});

/** An explicitly targeted hidden command must not even temporarily select that route. */
test('R06 explicit hidden destination stays private while the send is suspended', async t => {
    const {writes, changes} = fixture(t); const gate = holdCompaction(t);
    const sending = messaging.sendHiddenUserMessageToCli('fixture', 'taskFlow');
    await gate.waiting; const whileWaiting = route.chatRouteState.active;
    gate.release(); await sending;
    assert.deepEqual({whileWaiting,writes,changes}, {whileWaiting:'normal',writes:[{target:'taskFlow',visible:'normal'}],changes:[]});
});

/** A user-visible forced send still selects its destination and opens a reply on that route. */
test('R06 visible task-flow send keeps its existing route selection', async t => {
    const {writes, changes} = fixture(t);
    const replies: ChatRoute[] = [];
    t.mock.method(session, 'createActiveAssistantMessage', async (target: ChatRoute) => {
        replies.push(target);
        return {id:'fixture-reply', role:'assistant', createdAt:0, route:target, segments:[]};
    });
    await messaging.sendUserMessageToCli('fixture', {forceRoute:'taskFlow'});
    assert.deepEqual(changes, ['taskFlow']);
    assert.deepEqual(replies, ['taskFlow']);
    assert.deepEqual(writes, [{target:'taskFlow', visible:'taskFlow'}]);
});
