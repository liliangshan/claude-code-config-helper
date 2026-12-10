/** R10: verify wakeup admission, per-round delivery evidence and restart behavior without real sessions. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({values:{}});
const {WakeupStore}=require('../wakeupStore') as typeof import('../wakeupStore');
const {WakeupScheduler}=require('../wakeupScheduler') as typeof import('../wakeupScheduler');
const {WakeupHost}=require('../wakeupHost') as typeof import('../wakeupHost');

/** Isolate both the schedule and per-round receipt in a private directory. */
async function fixture(t:TestContext) {
    const root=await fs.mkdtemp(path.join(tmpdir(),'r10-delivery-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const file=path.join(root,'wakeups.json');return {file,store:new WakeupStore(file)};
}

test('R10 rejects an unrepresentable repeat horizon before saving and keeps a valid long delay',async t=>{
    const {store}=await fixture(t);t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
    const scheduler=new WakeupScheduler(store,async()=>{});t.after(()=>scheduler.dispose());const host=new WakeupHost(scheduler);
    for(const args of [{delaySeconds:1,intervalSeconds:1e20,repeatCount:2},{delaySeconds:1e20},
        {at:'+275760-09-13T00:00:00.000Z',repeatCount:2,intervalSeconds:1},{at:'invalid',delaySeconds:30}]) {
        const result=await host.execute('lls-ccai-schedule-wakeup',{prompt:'fixture',...args});
        assert.equal(result.isError,true);assert.match(result.content[0].text,/date|range|future/i);assert.equal((await store.load()).length,0);
    }
    const wake=await scheduler.schedule({prompt:'fixture',delaySeconds:30*86400});
    t.mock.timers.tick(2147483647);assert.equal((await store.load())[0].id,wake.id);
});

for(const outcome of ['not_delivered','delivered','unknown'] as const)test(`R10 claimed round retains ${outcome} across restore without replay`,async t=>{
    const {store,file}=await fixture(t);let writes=0;
    const scheduler=new WakeupScheduler(store,async (_job,observe)=>{
        if(outcome==='not_delivered')throw Error('before sending');
        observe('attempted');writes++;if(outcome==='unknown')throw Error('fixture disconnected');observe('confirmed');
    });t.after(()=>scheduler.dispose());
    await store.add({id:'fixture-id',prompt:'PRIVATE_FIXTURE',createdAt:new Date(0).toISOString(),fireAt:new Date(1000).toISOString()});
    await scheduler.restore();
    const cold=new WakeupStore(file),peer=new WakeupScheduler(cold,async()=>{writes++;});t.after(()=>peer.dispose());
    await peer.restore();assert.equal(writes,outcome==='not_delivered'?0:1);
    const result=await new WakeupHost(peer).execute('lls-ccai-list-wakeups',{includeReceipts:true});
    assert.match(result.content[0].text,new RegExp(`round=1 .*${outcome}`));assert.doesNotMatch(result.content[0].text,/PRIVATE_FIXTURE/);
});

test('R10 restore does not claim overdue work before chat preparation settles',async t=>{
    const {store}=await fixture(t);let calls=0,release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
    const scheduler=new WakeupScheduler(store,async()=>{calls++;});t.after(()=>scheduler.dispose());
    await store.add({id:'fixture',prompt:'fixture',createdAt:new Date(0).toISOString(),fireAt:new Date(1).toISOString()});
    const load=t.mock.method(store,'load');const restoring=scheduler.restore(gate);
    try {await Promise.resolve();assert.equal(load.mock.callCount(),0);assert.equal(calls,0);} finally {release();await restoring;}
    assert.equal(calls,1);
});

/** A claim and its uncertainty are one checkpoint, including when the host dies before recording a final outcome. */
test('R10 cold restore after claim keeps unknown and cannot dispatch that round again',async t=>{
    const {file,store}=await fixture(t);
    const job={id:'claimed',createdAt:new Date(0).toISOString(),fireAt:new Date(1).toISOString(),prompt:'PRIVATE_FIXTURE',reason:'PRIVATE_REASON',remainingFires:2,intervalSeconds:600};
    await store.add(job);
    const {fired,next}=await store.claimDue(job,()=>true);assert.ok(fired && next);
    const peer=new WakeupScheduler(new WakeupStore(file),async()=>assert.fail('replayed claim'));t.after(()=>peer.dispose());
    await peer.restore();assert.equal((await peer.list())[0].firedCount,1);
    const listing=await new WakeupHost(peer).execute('lls-ccai-list-wakeups',{includeReceipts:true});
    assert.match(listing.content[0].text,/round=1 status=unknown/);assert.doesNotMatch(listing.content[0].text,/PRIVATE_/);
    assert.deepEqual(Object.keys((await peer.listReceipts())[0]).sort(),['createdAt','fireAt','id','round','status']);
});

/** A failed chat-preparation barrier leaves the original job available to a subsequent healthy activation. */
test('R10 preparation rejection does not consume a round',async t=>{
    const {store}=await fixture(t);const scheduler=new WakeupScheduler(store,async()=>assert.fail('unexpected send'));t.after(()=>scheduler.dispose());
    await store.add({id:'pending',prompt:'fixture',createdAt:new Date(0).toISOString(),fireAt:new Date(1).toISOString()});
    await assert.rejects(scheduler.restore(Promise.reject(new Error('fixture gate'))),/fixture gate/);
    assert.equal((await store.load()).length,1);assert.deepEqual(await store.listReceipts(),[]);
});
