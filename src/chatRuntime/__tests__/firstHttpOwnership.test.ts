/** R05: exercise the sidebar send/adapter/relay boundaries with synthetic frames and a fake clock. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { PassThrough } from 'node:stream';
import { createRequestUsageContext } from '../../relay/requestUsage';
installVscodeStub({values:{}});
const healing = require('../selfHealing') as typeof import('../selfHealing');
const route = require('../routeState') as typeof import('../routeState');
const lifecycle = require('../cliLifecycle') as typeof import('../cliLifecycle');
const messaging = require('../chatMessaging') as typeof import('../chatMessaging');
const controller = healing.requestRecoveryController;

/** Use the production send path and adapter subscription without a CLI, persistent session, relay or network. */
async function fixture(t: TestContext) {
    t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
    const previous={...route.routes.normal}; let writes=0, recoveries=0;
    const disposable=()=>({dispose(){}});
    route.routes.normal.process={onChunk:disposable,onExit:disposable,bindInitialSession(){},send:async()=>{writes++;}} as never;
    route.routes.normal.sessionId='';
    lifecycle.configureCliLifecycle({handleParsedCliEvent:async()=>{}} as never);
    t.mock.method(lifecycle,'ensureChatCliStarted',async()=>{});
    healing.configureRecoveryRuntime({recoverCli:async()=>{recoveries++;},submit:async()=>{recoveries++;}});
    lifecycle.rebuildNormalAdapter();
    t.after(()=>{
        healing.cancelPendingResend('fixture cleanup');route.routes.normal.adapterSubscription?.dispose();
        route.routes.normal.adapter?.dispose();Object.assign(route.routes.normal,previous);route.resetAllRouteBusy();
    });
    const send=()=>messaging.sendUserMessageToCli('fixture',{hidden:true});
    const init=(sid:string)=>{(route.routes.normal.adapter as any).emitParsed({type:'session/init',launchCwd:'/fixture',cwd:'/fixture',sessionId:sid});};
    await send();
    return {init,send,writes:()=>writes,recoveries:()=>recoveries};
}
/** Register a metadata-only observation; no HTTP request is sent by this test. */
function start(sid:string, compact=false) {
    const usage=createRequestUsageContext({metadata:{session_id:sid}},'normal','p','m',compact);
    healing.captureRecoveryStart()({route:'normal',providerId:'p',modelId:'m',usageContext:usage});
    return usage;
}

test('normal recovery and relay transitions update state without routine INFO logs', async t=>{
    const {Logger}=require('../../logger') as typeof import('../../logger');
    const f=await fixture(t);
    const info=t.mock.method(Logger,'info',()=>{});
    const own=start('native');f.init('native');
    assert.equal(controller.getSnapshot()?.state,'running');
    for(const name of ['normal','taskFlow'] as const){
        assert.ok(route.setRelayRouteBusy(name,true,'fixture'));
        assert.equal(route.routes[name].busy,true);
        assert.ok(route.setRelayRouteBusy(name,false,'fixture'));
        assert.equal(route.routes[name].busy,false);
    }
    healing.observeRecoveryRequestOutcome({context:own,status:'completed'});
    assert.equal(info.mock.callCount(),0);
});

test('R05 HTTP before init becomes accepted only after matching SID and keeps recovery behind the live request', async t=>{
    const f=await fixture(t); const other=start('other'), own=start('native');
    assert.equal(controller.getSnapshot()?.deliveryState,'unknown');
    f.init('native'); const turn=controller.getSnapshot()!;
    assert.equal(turn.state,'running'); assert.equal(turn.deliveryState,'accepted');
    t.mock.timers.tick(120001); assert.equal(f.recoveries(),0); assert.equal(f.writes(),1);
    controller.onCliTurnFinished(turn,true,{status:503});
    healing.observeRecoveryRequestOutcome({context:other,status:'error',retryable:false});
    t.mock.timers.tick(120001); assert.equal(f.recoveries(),0);
    healing.observeRecoveryRequestOutcome({context:own,status:'completed'});
    t.mock.timers.tick(1); await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(f.recoveries(),1,'the matching receipt alone releases the in-flight guard');
});

test('R05 early terminal receipt stays with its candidate and applies only after confirmation', async t=>{
    const f=await fixture(t); const own=start('native');
    healing.observeRecoveryRequestOutcome({context:own,status:'error',retryable:false,code:'fixture_failure'});
    assert.equal(controller.getSnapshot()?.deliveryState,'unknown');f.init('native');
    assert.equal(controller.getSnapshot()?.state,'non_retryable');
    assert.equal(controller.getSnapshot()?.lastFailure?.code,'fixture_failure');
    t.mock.timers.tick(1000000); assert.equal(f.recoveries(),0);assert.equal(f.writes(),1);
});

/** Drive the real router from an in-memory stream. Admission happens synchronously, before the test supplies the body. */
function admitRequest() {
    const {createRelayRouter}=require('../../relay/router') as typeof import('../../relay/router');
    const router=createRelayRouter({
        configManager:{getProviderWithSecret:async()=>({id:'p',apiType:'anthropic',enabled:true,models:[]})} as never,
        adapters:[{apiType:'anthropic',handle:async()=>{}}],
        captureRecoveryStart:healing.captureRecoveryStart,
        onUpstreamRequestOutcome:healing.observeRecoveryRequestOutcome
    });
    const req=Object.assign(new PassThrough(),{method:'POST',url:'/normal/v1/messages',headers:{}});
    const result=router(req as never,{statusCode:200} as never);
    return async (sid:string,side=false)=>{
        req.end(JSON.stringify({model:'p/m',metadata:{session_id:sid},messages:[{role:'user',content:'fixture'}],
            ...(side?{output_config:{format:{type:'json_schema'}}}:{})}));
        await result;
    };
}

for (const replaceAdapter of [false,true]) test(`R05 delayed admission cannot attach to a new turn with the same SID (replaceAdapter=${replaceAdapter})`,async t=>{
    const f=await fixture(t);
    const oldAdapter=route.routes.normal.adapter!, oldOwner=healing.getRecoveryAdapterIdentity(oldAdapter)!;
    const oldReceipt=start('native'), finishOld=admitRequest();
    if (replaceAdapter) lifecycle.rebuildNormalAdapter();
    await f.send();
    if (replaceAdapter) assert.equal(healing.bindFirstRecoverySession(oldAdapter,oldOwner,'native'),undefined);
    f.init('native');
    await finishOld('native');
    healing.observeRecoveryRequestOutcome({context:oldReceipt,status:'error',retryable:false});
    const current=controller.getSnapshot()!; assert.notEqual(current.turnId,oldOwner.turnId);
    assert.equal(current.deliveryState,'unknown'); assert.equal(current.state,'awaiting_request');
    t.mock.timers.tick(240001); controller.onCliTurnFinished(current,true,{status:503});
    t.mock.timers.tick(1000000); await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(controller.getSnapshot()?.state,'non_retryable'); assert.equal(f.writes(),2); assert.equal(f.recoveries(),0);
});

test('R05 SID observed before send survives queued UI init; side, SID-less and wrong-session requests are not acknowledgements',async t=>{
    const f=await fixture(t); lifecycle.rebuildNormalAdapter(); f.init('native');
    assert.equal(route.routes.normal.sessionId,'','the queued display handler is deliberately not updating the route');
    await f.send(); assert.equal(controller.getSnapshot()?.sessionId,'native');
    await admitRequest()('native',true); await admitRequest()(''); await admitRequest()('other');
    assert.equal(controller.getSnapshot()?.deliveryState,'unknown');
    await admitRequest()('native'); assert.equal(controller.getSnapshot()?.deliveryState,'accepted');
    t.mock.timers.tick(240001); assert.equal(f.writes(),2); assert.equal(f.recoveries(),0);
});

test('R05 a replacement adapter cannot use the previous route SID as delivery evidence', async t=>{
    const f=await fixture(t);f.init('old-native');route.routes.normal.sessionId='old-native';
    lifecycle.rebuildNormalAdapter();await f.send();
    const stale=start('old-native'), own=start('new-native');
    assert.equal(controller.getSnapshot()?.deliveryState,'unknown');
    f.init('new-native');assert.equal(controller.getSnapshot()?.sessionId,'new-native');
    healing.observeRecoveryRequestOutcome({context:stale,status:'error',retryable:false});
    assert.equal(controller.getSnapshot()?.state,'running');
    healing.observeRecoveryRequestOutcome({context:own,status:'completed'});
    t.mock.timers.tick(240001);assert.equal(f.writes(),2);assert.equal(f.recoveries(),0);
});

test('R05 stale HTTP end after a reset cannot decrement the replacement request or clear its busy state',()=>{
    try {
        route.setRelayRouteBusy('normal',true,'old');route.resetRouteBusy('normal');
        route.setRelayRouteBusy('normal',true,'new');route.setRelayRouteBusy('normal',false,'old');
        assert.equal(route.routes.normal.relayActiveCount,1);assert.ok(route.isRouteBusy('normal'));
        route.setRelayRouteBusy('normal',false,'new');assert.equal(route.isRouteBusy('normal'),false);
    } finally {route.resetRouteBusy('normal');}
});
