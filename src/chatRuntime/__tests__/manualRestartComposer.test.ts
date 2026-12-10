/** @file Manual sidebar CLI restart regressions using the real transcript and simulated process/relay boundaries. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import type { ChatMessage, ExtensionToWebview } from '../../chat/protocol';

installVscodeStub({ values: { claudeCodeConfigHelper: {} } });
const lifecycle = require('../cliLifecycle') as typeof import('../cliLifecycle');
const route = require('../routeState') as typeof import('../routeState');
const session = require('../chatSession') as typeof import('../chatSession');
const runtime = require('../../runtime') as typeof import('../../runtime');

/** Exercise each terminal path and the race where a replacement turn is admitted during stop, without launching a real child. */
test('main CLI restart notices never create a pending reply or clear a replacement generation', async t => {
    for (const outcome of ['idle', 'interrupted', 'relay-stop-error', 'cli-stop-error', 'relay-start-error', 'cli-start-error', 'new-turn'] as const) {
        await t.test(outcome, async () => {
            const frames: ExtensionToWebview[] = [];
            const originalRoute = { ...route.routes.normal }, previousSession = { ...session.chatSessionState };
            let starts = 0;
            const stopOrder: string[] = [];
            const activeAtStart = ['interrupted', 'cli-stop-error', 'new-turn'].includes(outcome);
            const initial: ChatMessage = { id: 'reply-before-restart', role: 'assistant', segments: [{kind:'markdown',text:'original'}], createdAt:1, pending:activeAtStart };
            Object.assign(session.chatSessionState, { messages:[initial], activeAssistantMessageId:activeAtStart ? initial.id : undefined });
            const cfg = { cliPath:'/synthetic-cli', cliEnv:{}, model:'p/m', cwd:'/fixture' };
            lifecycle.createCliLifecycleServices({ getRoutedConfigsWithRelayEnv:async()=>({normal:cfg}) } as never);
            route.routes.normal.sessionId = 'test-session';
            route.routes.normal.process = {
                stop:async()=>{
                    stopOrder.push('cli');
                    if (outcome === 'cli-stop-error') throw Error(outcome);
                    if (outcome === 'new-turn') {
                        route.noteCliTurn(1);
                        const next: ChatMessage = { id:'replacement',role:'assistant',createdAt:2,segments:[],pending:true };
                        session.chatSessionState.messages.push(next); session.chatSessionState.activeAssistantMessageId=next.id;
                    }
                },
                start:async()=>{starts++; if (outcome === 'cli-start-error') throw Error(outcome);},
                onChunk:()=>({dispose(){}}),onExit:()=>({dispose(){}})
            } as never;
            runtime.setRelayServer({getActualPort:()=>12345,stop:async()=>{stopOrder.push('relay');if(outcome==='relay-stop-error')throw Error(outcome);}} as never);
            runtime.setChatViewHost({ postMessage:async(m:ExtensionToWebview)=>{frames.push(m);return true;} } as never);
            lifecycle.configureCliLifecycle({
                appendRestartNotice:session.appendRestartNotice,getActiveAssistantId:()=>session.chatSessionState.activeAssistantMessageId,
                finishActiveAssistantMessage:session.finishActiveAssistantMessage,ensureRelayServerStarted:async()=>{if(outcome==='relay-start-error')throw Error(outcome);return 12345;},
                cancelPendingResend(){},clearHttpExpectation(){},showChatToast:async()=>{},
                notifyPermissionDeniedToUser(){},logMcpInjection(){},handleParsedCliEvent:async()=>{}
            });
            try {
                if(activeAtStart) route.noteCliTurn(1);
                const operation=lifecycle.restartChatRelayAndCli();
                if(outcome==='idle'||outcome==='interrupted') await operation;
                else await assert.rejects(operation, outcome==='new-turn'?/新任务/:new RegExp(outcome));
                const succeeded=outcome==='idle'||outcome==='interrupted';
                assert.equal(starts, succeeded||outcome==='cli-start-error'?1:0);
                const notices=frames.filter(m=>m.type==='message/append').map(m=>m.message);
                assert.ok(notices.length>0 && notices.every(m=>m.role==='system'&&!m.pending));
                assert.equal(notices.some(m=>m.text?.includes('CLI 已重启完成')),succeeded);
                assert.equal(notices.at(-1)?.segments[0].kind,succeeded?'markdown':'error');
                assert.deepEqual(initial.segments,[{kind:'markdown',text:'original'}]);
                const live=outcome==='cli-stop-error'||outcome==='new-turn';
                assert.deepEqual(stopOrder,live?['cli']:['cli','relay']);
                assert.equal(route.isAnyRouteBusy(),live);
                assert.equal(session.chatSessionState.activeAssistantMessageId,live?(outcome==='new-turn'?'replacement':initial.id):undefined);
                assert.ok(!frames.some(m=>m.type==='message/patch'&&(m.pending||m.id==='replacement')));
                if(outcome==='interrupted') assert.equal(initial.pending,false);
            } finally {
                route.routes.normal.adapter?.dispose(); lifecycle.disposeCliLifecycleServices(); runtime.setChatViewHost(undefined);
                runtime.setRelayServer(undefined); route.resetAllRouteBusy(); Object.assign(route.routes.normal,originalRoute); Object.assign(session.chatSessionState,previousSession);
            }
        });
    }
});
