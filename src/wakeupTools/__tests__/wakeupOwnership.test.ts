/** R09: real temporary v1 checkpoints, synthetic callbacks and virtual deadlines only. */
import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {tmpdir} from 'node:os';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
import type {WakeupJob} from '../wakeupStore';
installVscodeStub({values:{}});
const {WakeupScheduler}=require('../wakeupScheduler') as typeof import('../wakeupScheduler');
const {WakeupStore}=require('../wakeupStore') as typeof import('../wakeupStore');
const {WakeupHost}=require('../wakeupHost') as typeof import('../wakeupHost');

/** Synchronize at an actual disk or admission boundary rather than sleeping until a race happens. */
function latch() { let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return {promise,resolve}; }

/** Give two windows one private file and separate stores, timers and dispatch callbacks. */
async function windows(t:TestContext) {
    const root=await fs.mkdtemp(path.join(tmpdir(),'r09-wake-')); t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const file=path.join(root,'wakeups.json'), a=new WakeupStore(file), b=new WakeupStore(file);
    const fired:number[]=[];
    const dispatch=async (j:WakeupJob)=>{fired.push(j.firedCount!);};
    const left=new WakeupScheduler(a,dispatch), right=new WakeupScheduler(b,dispatch);
    t.after(()=>{left.dispose();right.dispose();});
    const job:WakeupJob={id:'fixture',createdAt:new Date(0).toISOString(),fireAt:new Date(1000).toISOString(),prompt:'fixture',intervalSeconds:60,remainingFires:3};
    return {file,a,b,left,right,fired,job};
}

for(const action of ['cancel','dispose'] as const)test(`R09 ${action} during repeat commit cannot rearm or dispatch after invalidation`,async t=>{
    const w=await windows(t); t.mock.timers.enable({apis:['Date','setTimeout'],now:2000});
    await w.a.add(w.job);
    const entered=latch(),resume=latch();const api=require('node:fs/promises') as typeof fs, rename=api.rename.bind(api);
    let first=true;t.mock.method(api,'rename',async (from:Parameters<typeof fs.rename>[0],to:Parameters<typeof fs.rename>[1])=>{
        if(first&&to===w.file){first=false;entered.resolve();await resume.promise;}await rename(from,to);
    });
    const restoring=w.left.restore();await entered.promise;
    const stopping=action==='cancel'?w.left.cancel(w.job.id):Promise.resolve(w.left.dispose());
    resume.resolve();await restoring;await stopping;
    assert.equal((w.left as any).timers.size,0);assert.deepEqual(w.fired,[]);
    // The next window sees no cancelled job. After disposal it may take only the persisted next round.
    t.mock.timers.tick(61000);await w.right.restore();
    assert.deepEqual(w.fired,action==='cancel'?[]:[2]);
    assert.equal((await w.b.load()).length,action==='cancel'?0:1);
});

for(const repeat of [false,true])test(`R09 two windows observing the same due round dispatch once (repeat=${repeat})`,async t=>{
    const w=await windows(t);t.mock.timers.enable({apis:['Date'],now:2000});
    await w.a.add(repeat?w.job:{...w.job,intervalSeconds:undefined,remainingFires:1});
    // Both restores have already read the same round. A lock around writes alone is insufficient.
    const ready=latch();let readers=0;
    for(const store of [w.a,w.b]){
        const load=store.load.bind(store);let first=true;
        t.mock.method(store,'load',async()=>{const jobs=await load();if(first){first=false;if(++readers===2)ready.resolve();await ready.promise;}return jobs;});
    }
    await Promise.all([w.left.restore(),w.right.restore()]);
    assert.deepEqual(w.fired,[1]);
    const pending=await w.b.load();assert.equal(pending.length,repeat?1:0);
    if(repeat){assert.equal(pending[0].firedCount,1);assert.equal(pending[0].remainingFires,2);}
});

test('R09 peer cancellation wins before claim, including a restore holding an older snapshot',async t=>{
    const w=await windows(t); t.mock.timers.enable({apis:['Date','setTimeout'],now:0});
    await w.a.add(w.job);
    const read=latch(),resume=latch(),load=w.b.load.bind(w.b);
    t.mock.method(w.b,'load',async()=>{const jobs=await load();read.resolve();await resume.promise;return jobs;});
    const restoring=w.right.restore();await read.promise;
    try { assert.equal(await w.left.cancel(w.job.id),true);t.mock.timers.tick(2000); }
    finally { resume.resolve(); }
    await restoring;
    assert.deepEqual(w.fired,[]);assert.equal((w.right as any).timers.size,0);
    assert.deepEqual(await load(),[]);
});

test('R09 unrelated concurrent schedules survive and a failed callback is not replayed by a peer',async t=>{
    const w=await windows(t);t.mock.timers.enable({apis:['Date'],now:2000});
    const one={...w.job,remainingFires:1}, later={...one,id:'later',fireAt:new Date(90000).toISOString()};
    await Promise.all([w.a.add(one),w.b.add(later)]);
    let attempts=0;const failing=new WakeupScheduler(w.a,async()=>{attempts++;throw new Error('fixture');});
    try { await failing.restore();await w.right.restore(); }
    finally { failing.dispose(); }
    assert.equal(attempts,1);assert.deepEqual(w.fired,[]);
    assert.deepEqual((await w.b.load()).map(j=>j.id),['later']);
});

test('R09 failed checkpoint commit never reports scheduled, cancelled or fired',async t=>{
    const w=await windows(t);t.mock.timers.enable({apis:['Date'],now:2000});await w.a.add(w.job);
    const api=require('node:fs/promises') as typeof fs, rename=api.rename.bind(api);
    t.mock.method(api,'rename',async (from:Parameters<typeof fs.rename>[0],to:Parameters<typeof fs.rename>[1])=>{
        if(to===w.file)throw Object.assign(Error('fixture'),{code:'EIO'});await rename(from,to);
    });
    const host=new WakeupHost(w.left);
    const schedule=await host.execute('lls-ccai-schedule-wakeup',{delaySeconds:60,prompt:'fixture'});
    const cancel=await host.execute('lls-ccai-cancel-wakeup',{id:w.job.id});
    assert.equal(schedule.isError,true);assert.equal(cancel.isError,true);
    await assert.rejects(w.right.restore());assert.deepEqual(w.fired,[]);
    assert.deepEqual((await w.b.load()).map(j=>[j.id,j.firedCount??0]),[['fixture',0]]);
});
