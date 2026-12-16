/** @file Exercise disconnected owners, durable outcomes and multi-view decisions without a real workspace. */
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as tick} from 'node:timers/promises';
import {ChatQueue} from '../queue';
import {remoteQueueOperation,type RemoteQueueContext,type RemoteQueueInput} from '../remote';
import {ConfirmedQueues} from '../../remoteWorkspace/queueAuthority';
import type {RemoteRuntime} from '../../remoteWorkspace/registry';
import {desktopQueueView} from '../protocol';
import {QueueStore} from '../store';

const binding='b'.repeat(64),identity={workspaceId:'isolated',conversationId:'main',generation:'first'};
const phone=(editor:string):RemoteQueueContext=>({binding,account:'a'.repeat(64),current:()=>true,liveGrant:()=>true,unified:true,
    editor,desktopSecrets:async()=>[],runAfterReply(){},trackEdit(){},endEdit(){}});
/** Own a unique temporary checkpoint, independent of any VS Code workspace. */
async function storage(){return mkdtemp(join(tmpdir(),'unified-queue-'));}
/** Close the current writer before removing its private test directory. */
function cleanup(t:TestContext,root:string,close:()=>Promise<void>){
    t.after(async()=>{try{await close();}finally{await rm(root,{recursive:true,force:true});}});
}
/** Poll only an isolated callback, with an explicit failure deadline. */
async function until(done:()=>boolean){const end=Date.now()+2000;while(!done()){if(Date.now()>end)assert.fail('missing queue event');await tick(5);}}

test('restored remote head: no viewer read, original owner confirms once; stale ack cannot consume another result',async t=>{
    const root=await storage(),wire:any[]=[],writes:string[]=[];
    let q:ChatQueue,epoch='old',grant=binding,online=true;
    const runtime={boundQueue:async()=>q} as RemoteRuntime;
    const route=()=>({epoch,computerId:'pc',workspacePath:'file:///isolated',chatArea:'main' as const,conversationId:'main',target:'main:first',targetVersion:1});
    const owner=()=>({runtime,binding,route:route()});
    const auth=new ConfirmedQueues(()=>grant,r=>online && r.epoch===epoch,()=>{
        const requestId=auth.probe(owner());queueMicrotask(()=>auth.registered({...route(),requestId}));
    },f=>wire.push(f),async()=>[]);
    const gate={isCurrent:()=>true,canWrite:()=>true,canDispatchRemote:(o:{binding:string})=>auth.allowed(runtime,o.binding),
        confirmRemote:(b:string)=>auth.confirm(runtime,b),committed:(queue:ChatQueue)=>auth.flush(runtime,queue)};
    q=await ChatQueue.open(root,identity,gate);cleanup(t,root,async()=>{auth.reset();await q.close();});
    await q.pause();const queueId=q.id;
    for(const id of ['B','C'])await remoteQueueOperation(q,{op:'submit',queueId,submissionId:id.repeat(16),draftRevision:1,prompt:id},phone('wap'),async()=>{},()=>undefined,()=>{});
    const old={...route(),requestId:auth.probe(owner())};
    auth.probe(owner());auth.registered(old);assert.ok(auth.allowed(runtime,binding));
    await q.resume(q.version);auth.reset();online=false;assert.equal(await q.claim(),undefined);
    const paused=q.snapshot();assert.equal(paused.pausedReason,'remote-unavailable');await q.close();
    q=await ChatQueue.open(root,identity,gate);epoch='new';online=true;auth.registered(old);
    assert.ok(!auth.allowed(runtime,binding));assert.equal(q.snapshot().pausedReason,'remote-unavailable');
    grant='d'.repeat(64);await assert.rejects(q.resume(q.version),/QUEUE_TARGET_CHANGED/);grant=binding;
    const version=q.version;const controls=await Promise.allSettled([q.resume(version),q.resume(version)]);
    assert.equal(controls.filter(x=>x.status==='fulfilled').length,1);
    const run=async()=>{const g=(await q.claim())!;assert.ok(g);await q.write(g,item=>{writes.push(item.text);return {};});return g;};
    const b=await run();await q.finish(b,'succeeded');await until(()=>wire.length===1);
    const c=await run();assert.equal(wire[0].itemId,b.itemId);assert.equal(q.snapshot().activeItemId,c.itemId);
    auth.reset();online=false;await q.finish(c,'failed');assert.equal(wire.length,1);
    assert.deepEqual((await new QueueStore(root,queueId).read()).pendingResults?.map(e=>e.status),['succeeded','failed']);
    await q.close();q=await ChatQueue.open(root,identity,gate);online=true;epoch='third';
    auth.registered({...route(),requestId:auth.probe(owner())});await until(()=>wire.length===2);
    assert.equal(wire[1].runId,wire[0].runId);await auth.saved(wire[0]);assert.equal(q.snapshot().pendingResults?.length,2);
    const before=q.version;await auth.saved(wire[1]);await until(()=>wire.length===3);assert.equal(wire[2].itemId,c.itemId);
    await auth.saved(wire[2]);assert.equal(q.version,before);assert.equal(q.nextResult(binding),undefined);
    assert.equal(q.snapshot().pausedReason,'failed');assert.deepEqual(writes,['B','C']);
});

test('delayed registration does not strand an idle submission; crash recovery emits one review and never replays',async t=>{
    const root=await storage(), notices:string[]=[];
    let online=false;
    const gate={isCurrent:()=>true,canWrite:()=>true,canDispatchRemote:()=>online,
        confirmRemote:async(b:string)=>{assert.equal(b,binding);online=true;},
        committed:(_q:ChatQueue,event:{status:string})=>notices.push(event.status)};
    let q=await ChatQueue.open(root,identity,gate);cleanup(t,root,()=>q.close());
    const grant=(await remoteQueueOperation(q,{op:'submit',submissionId:'A'.repeat(16),draftRevision:1,prompt:'A',queueId:q.id},phone('wap'),async()=>{},()=>undefined,()=>{})).dispatch!;
    assert.ok(grant);assert.ok(await q.write(grant,()=>({})));await q.close();
    for(let n=0;n<2;n++){
        q=await ChatQueue.open(root,identity,gate);
        assert.equal(q.nextResult(binding)?.status,'unknown');assert.equal(q.snapshot().pendingResults?.length,1);
        assert.equal(await q.claim(),undefined);assert.equal(desktopQueueView(q.snapshot()).unknownId,grant.executionId);
        if(!n)await q.close();
    }
    assert.deepEqual(notices,['unknown']);
});

test('a delayed verified result keeps a resumable hold, never an orphaned review button',async t=>{
    const root=await storage();
    const q=await ChatQueue.open(root,identity,{isCurrent:()=>true,canWrite:()=>true,desktopBinding:()=>binding});
    cleanup(t,root,()=>q.close());
    const grant=(await q.submit('first','A')).dispatch!;
    await q.submit('second','B');await q.write(grant,()=>({runId:grant.executionId}));
    await q.finish(grant,'unknown',grant.executionId);
    assert.ok(await q.finish(grant,'succeeded',grant.executionId));
    const view=desktopQueueView(q.snapshot());assert.equal(view.unknownId,undefined);assert.equal(view.paused,'manual');
    assert.equal(await q.claim(),undefined);await q.resume(view.version);assert.equal((await q.claim())?.text,'B');
});

// All nine source/controller pairs operate through the actual desktop writer or authenticated remote adapter.
const clients=['desktop','wap','mini'] as const;
for(const source of clients)for(const operator of clients)test(`shared ${source} → ${operator}: edit, remove, pause, live stop and review`,async t=>{
    const root=await storage(),writes:string[]=[],events:string[]=[];
    const gate={isCurrent:()=>true,canWrite:()=>true,desktopBinding:()=>binding,canDispatchRemote:()=>true,
        committed:(_q:ChatQueue,event:{status:string})=>events.push(event.status)};
    const q=await ChatQueue.open(root,identity,gate),queueId=q.id;
    cleanup(t,root,()=>q.close());
    const local=operator==='desktop';
    let live:string|undefined;
    const apply=(r:RemoteQueueInput,client:string=operator,stop:(current:()=>boolean)=>Promise<void>=async()=>{assert.fail('unexpected signal');})=>
        remoteQueueOperation(q,{queueId,...r},phone(client),stop,()=>live,()=>{});
    /** Submit from a separate viewer identity even when the operating device has the same client type. */
    async function submit(label:string){
        const submissionId=`${source}-${label}`.padEnd(20,'0');
        const r=source==='desktop'?await q.submit(submissionId,label):await apply({op:'submit',submissionId,draftRevision:1,prompt:label},source+'-sender');
        return r.receipt!;
    }
    /** Keep the real host version fence on every pause and resume. */
    async function control(op:'pause'|'resume'){
        if(!local)await apply({op,queueVersion:q.version});
        else if(op==='pause')await q.pause('manual',{version:q.version,current:()=>true});
        else await q.resume(q.version);
    }
    await control('pause');
    const a=await submit('A'),b=await submit('B'),c=await submit('C');
    const rows=(await apply({op:'read'},'inspector')).snapshot!;
    assert.ok(rows.canControl && rows.items.every(i=>i.manageable && i.canEdit && i.canRemove));
    const foreign=await remoteQueueOperation(q,{op:'read'},{...phone('other'),binding:'f'.repeat(64)},async()=>{},()=>undefined,()=>{});
    assert.equal(foreign.snapshot!.canControl,false);assert.ok(foreign.snapshot!.items.every(i=>!i.manageable && !i.canEdit && !i.canRemove && !i.text && !i.summary));
    if(local){
        const revision=await q.edit('begin',a.itemId,a.revision,operator);
        await q.edit('save',a.itemId,revision,operator,'edited');
        await q.edit('remove',c.itemId,c.revision,operator);
    }else{
        const begin=await apply({op:'begin',itemId:a.itemId,itemRevision:a.revision});
        await apply({op:'save',itemId:a.itemId,itemRevision:begin.itemRevision,prompt:'edited'});
        await apply({op:'remove',itemId:c.itemId,itemRevision:c.revision});
    }
    assert.equal(events.length,0);await control('resume');
    const grant=(await q.claim())!;
    await q.write(grant,g=>{writes.push(g.text);live=g.executionId;return {runId:live};});
    const stop=async(current:()=>boolean)=>{assert.ok(current());assert.ok(await q.finish(grant,'stopped',live));live=undefined;};
    if(local)await stop(()=>live===grant.executionId);
    else await apply({op:'stop',queueVersion:q.version,runId:live},operator,stop);
    const next=(await q.claim())!;assert.equal(next.itemId,b.itemId);
    const afterStop=desktopQueueView(q.snapshot());
    assert.deepEqual(afterStop.batch?.rows.map(row=>[row.number,row.itemId,row.state]),
        [[1,a.itemId,'cancelled'],[2,b.itemId,'dispatching']]);
    assert.equal(afterStop.batch?.currentItemId,b.itemId);
    assert.deepEqual(afterStop.items.map(row=>[row.sequence,row.itemId]),[[1,b.itemId]]);
    await q.write(next,g=>{writes.push(g.text);return {};});
    await q.finish(next,'unknown');
    const view=desktopQueueView(q.snapshot()),review=(await apply({op:'read'})).snapshot!.items[0];
    assert.equal(review.reviewId,next.executionId);assert.equal(view.unknownId,review.reviewId);
    await assert.rejects(control('resume'),/REVIEW_REQUIRED/);
    if(local)await q.reviewUnknown({itemId:b.itemId,revision:b.revision,version:q.version,executionId:next.executionId,hold:true,current:()=>true});
    else await apply({op:'reviewStop',itemId:b.itemId,itemRevision:b.revision,queueVersion:q.version,reviewId:review.reviewId});
    assert.equal(q.snapshot().pausedReason,'stopped');await control('resume');
    assert.equal(await q.claim(),undefined);assert.deepEqual(writes,['edited','B']);assert.deepEqual(events,['cancelled','unknown']);
    assert.deepEqual(q.snapshot().pendingResults?.map(e=>e.itemId),[a.itemId,b.itemId]);
});
