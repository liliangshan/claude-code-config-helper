/** @file Exercise independent runtime ownership and the real queue writer with isolated, controlled CLI adapters. */
import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {mkdir,mkdtemp,rm,unlink,writeFile} from 'node:fs/promises';
import type {ChatComposerAttachment} from '../../chat/protocol';
import {controlledCli} from '../../chatQueue/__tests__/controlledCli';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
import {EditorConversationStore,type EditorConversation} from '../store';
import type {QueueView} from '../../chatQueue/protocol';
import {localEditorOwner,retainEditorOwner} from '../localOwners';
installVscodeStub({values:{}});
const {EditorChatRuntime}=require('../runtime') as typeof import('../runtime');
const extension=require('../../runtime') as typeof import('../../runtime');
const config=require('../../chat/cli/cliConfig') as typeof import('../../chat/cli/cliConfig');
/** Bounded wait for the queued transport invocation, not an inferred task completion. */
async function until(fn:()=>boolean){const end=Date.now()+3000;while(!fn()){if(Date.now()>end)assert.fail('Queue transition timed out');await delay(10);}}
/** Capture the actual messages delivered to one presentation. */
function view(){const messages:any[]=[];return {messages,webview:{postMessage:async(e:any)=>{messages.push(e.message);return true;}},state:()=>messages.filter(m=>m.type==='queue/snapshot').at(-1)?.snapshot as QueueView};}

const {StreamJsonCliAdapter}=require('../../chat/cli/cliAdapter') as typeof import('../../chat/cli/cliAdapter');
/** Prepare a real independent runtime and queue with only the CLI pipe replaced. */
async function independentFixture(t:TestContext) {
    const dir=await mkdtemp(join(tmpdir(),'editor-queue-')),root=join(dir,'private');
    extension.setExtensionContext({storageUri:{fsPath:root,toString:()=>root},workspaceState:{get:()=>undefined,update:async()=>{}}} as never);
    const clean:(()=>Promise<void>)[]=[];t.after(async()=>{try{for(const fn of clean.reverse())await fn();}finally{extension.setExtensionContext(undefined);await rm(dir,{recursive:true,force:true});}});
    t.mock.method(config.ChatCliConfigService.prototype,'getConfig',()=>({cliPath:'offline'} as any));
    const manager={getResolvedUiLanguage:()=>'en',listProviders:()=>[]} as any;
    /** Acquire actual conversation and queue locks while replacing only the CLI transport. */
    async function create(id:string){
        const store=new EditorConversationStore(dir,id);await store.acquire();
        const data:EditorConversation=await EditorConversationStore.exists(dir,id)?await store.load():{version:1,cwd:dir,conversationId:id,title:'offline',revision:0,createdAt:1,updatedAt:1,lastRunState:'idle',messages:[],settings:{normalModel:'p/m',taskFlowModel:'',compactionModel:'',reasoningEffort:'auto',permissionMode:'acceptEdits',cacheTtl:'default',codePreviewEnabled:false,autoCompactEnabled:false,subagentsEnabled:false}};
        if(data.revision===0)await store.save(data);const v=view();const r=new EditorChatRuntime(data,store,v,manager,async()=>{},async()=>{}); const owned=r as any;
        const {adapter,writes,inputs}=controlledCli(StreamJsonCliAdapter);
        t.mock.method(owned,'ensureCli',async()=>{owned.adapter=adapter;});
        const release=retainEditorOwner(r,'left:fixture',v);clean.push(release);
        await r.receive({type:'queue/read'},'left:fixture');
        const send=(id:string,text:string,who='left:fixture',attachments?:ChatComposerAttachment[])=>r.receive({type:'queue/submit',queueId:v.state().queueId,submissionId:id,text,draftRevision:1,attachments},who);
        const finish=()=>owned.onEvent({type:'done',turnFinished:true,turnResult:{isError:false}});
        return {store,v,r,owned,writes,inputs,release,send,finish};
    }
    return {dir,create,clean};
}

test('left and editor share one writer: edit owner destruction pauses, sibling runs independently, late completion cannot advance the next run',async t=>{
    const {dir,create,clean}=await independentFixture(t);
    const id=randomUUID();const x=await create(id),y=await create(randomUUID());
    await assert.rejects(new EditorConversationStore(dir,id).acquire(),{code:'EEXIST'});
    const second=view(),shared=localEditorOwner(dir,id)!; assert.equal(shared,x.r);
    const detach=retainEditorOwner(shared,'editor:fixture',second);clean.push(detach);
    await shared.receive({type:'queue/read'},'editor:fixture');assert.deepEqual(second.state(),x.v.state());
    await x.send('a','A');const first=x.owned.taskQueue.execution;
    const pathPrompt='/Users/fixture/test-1/example.png再看下这个';
    await x.send('b',pathPrompt,'editor:fixture');await x.send('c','C'); await y.send('a','Other A');
    await x.send('command','/compact keep the key details');
    assert.deepEqual(x.writes,['A']);assert.deepEqual(y.writes,['Other A']);assert.notEqual(y.v.state().queueId,x.v.state().queueId);
    assert.ok(!x.v.messages.some(m=>m.type==='queue/receipt'&&m.submissionId==='b'));
    assert.ok(second.messages.some(m=>m.type==='queue/receipt'&&m.submissionId==='b'&&m.accepted));
    assert.ok(x.v.messages.some(m=>m.type==='queue/receipt'&&m.submissionId==='command'&&!m.accepted));
    const b=second.state().items.find(i=>i.text===pathPrompt)!;
    await shared.receive({type:'queue/edit',action:'begin',queueId:second.state().queueId,itemId:b.itemId,revision:b.revision},'editor:fixture');
    assert.equal(second.state().items.find(i=>i.itemId===b.itemId)?.editableHere,true);
    assert.equal(x.v.state().items.find(i=>i.itemId===b.itemId)?.editableHere,false);
    await detach();await x.finish();assert.equal(x.v.state().paused,'manual');assert.deepEqual(x.writes,['A']);
    await shared.receive({type:'queue/resume',queueId:x.v.state().queueId,version:x.v.state().version},'left:fixture');
    await until(()=>x.writes.length===2);await x.owned.taskQueue.finish(first,'succeeded');assert.equal(x.owned.taskQueue.execution.text,pathPrompt);assert.deepEqual(x.writes,['A',pathPrompt]);
    await x.release();assert.equal(localEditorOwner(dir,id),undefined);
    const restored=await create(id);assert.equal(restored.v.state().paused,'unknown');assert.deepEqual(restored.v.state().items.map(i=>[i.text,i.state]),[[pathPrompt,'unknown'],['C','waiting']]);assert.deepEqual(restored.writes,[]);
    const previous=restored.v.state().queueId, sid=randomUUID();
    restored.r.data.cliSessionId=sid;restored.r.data.cliConfigDir=join(dir,'native');
    const history=(require('../nativeHistory') as typeof import('../nativeHistory')).editorProjectHistory(dir,restored.r.data.cliConfigDir);
    await mkdir(history,{recursive:true});await writeFile(join(history,sid+'.jsonl'),JSON.stringify({type:'user',uuid:randomUUID(),message:{role:'user',content:'original history'}})+'\n');
    await restored.r.receive({type:'session/clear'},'left:fixture');assert.notEqual(previous,restored.v.state().queueId);assert.deepEqual(restored.v.state().items,[]);
    await restored.r.receive({type:'queue/submit',queueId:previous,submissionId:'late',text:'old target',draftRevision:3},'left:fixture');assert.deepEqual(restored.writes,[]);
    await restored.r.receive({type:'session/resume',sessionId:sid},'left:fixture');assert.equal(restored.v.state().queueId,previous);
    assert.deepEqual(restored.v.state().items.map(i=>[i.text,i.state]),[[pathPrompt,'unknown'],['C','waiting']]);assert.deepEqual(restored.writes,[]);
    await y.finish();assert.deepEqual(y.writes,['Other A']);
});

/** Only the original idle parallel chat can consume a choice; neither a sibling nor the main defaults change. */
test('mobile model picker: scoped options, stale choices, concurrent execution and persisted selection',async t=>{
    const {create}=await independentFixture(t),x=await create(randomUUID()),sibling=await create(randomUUID());
    const {remoteModelPicker}=require('../../remoteWorkspace/modelPicker') as typeof import('../../remoteWorkspace/modelPicker');
    const {parseRemoteQueueInput}=require('../../chatQueue/remote') as typeof import('../../chatQueue/remote');
    const manager=x.owned.manager;
    const options=[{modelId:'m',displayName:'Current'},{modelId:'family/new',displayName:'Next'},{modelId:'hidden',isUserSelectable:false},
        {modelId:'secret',displayName:'fixture-private-label'},{modelId:'off',enabled:false},{modelId:'url',displayName:'https://example.invalid'}];
    manager.listProviders=()=>[{id:'p',name:'Local',models:options},{id:'disabled',name:'Other',enabled:false,models:options}];
    const queueId=x.v.state().queueId;
    const ctx:import('../../chatQueue/remote').RemoteQueueContext={account:'a'.repeat(64),binding:'b'.repeat(64),editor:'phone',current:()=>true,
        liveGrant:()=>true,trackEdit(){},endEdit(){},runAfterReply:run=>run()};
    const picker=(scope:string)=>remoteModelPicker(manager,x.r,scope,async()=>['fixture-private-label'],()=>!x.r.remoteBusy());
    const apply=(op:string,extra={},context=ctx)=>x.r.receiveRemoteQueue(parseRemoteQueueInput({queueId,op,...extra}),context);
    assert.equal((await apply('read')).snapshot?.modelsAvailable,undefined);
    await assert.rejects(apply('models'),/STALE_TARGET/);
    ctx.models=picker('first');
    const initial=(await apply('read')).snapshot!;
    assert.equal(initial.modelsAvailable,true);assert.equal(initial.currentModelLabel,'Local · Current');
    assert.ok(!JSON.stringify(initial).includes('Local · Next'));
    options[0].displayName='fixture-private-label';
    assert.equal((await apply('read')).snapshot?.currentModelLabel,'');
    options[0].displayName='Current';
    const list=(await apply('models')).models!;
    assert.deepEqual(list.options.map(i=>[i.label,i.selected]),[['Local · Current',true],['Local · Next',false]]);
    assert.equal(list.partial,true);
    const choice={modelKey:list.options[1].key,queueVersion:x.v.state().version};
    assert.throws(()=>parseRemoteQueueInput({op:'setModel',queueId,...choice,providerId:'other'}),/INVALID_REQUEST/);
    assert.throws(()=>parseRemoteQueueInput({op:'setModel',queueId,...choice,modelKey:'family/new'}),/INVALID_REQUEST/);
    await assert.rejects(apply('setModel',choice,{...ctx,models:picker('another')}),/QUEUE_CONFLICT/);
    options[1].enabled=false;await assert.rejects(apply('setModel',choice),/QUEUE_CONFLICT/);options[1].enabled=true;
    await x.send('a','A');await assert.rejects(apply('setModel',{...choice,queueVersion:x.v.state().version}),/BUSY|STALE_TARGET/);
    await x.finish();await assert.rejects(apply('setModel',choice),/QUEUE_CONFLICT/);
    const version=x.v.state().version;
    const result=await apply('setModel',{...choice,queueVersion:version});
    assert.equal(result.appliedModelKey,choice.modelKey);assert.equal((await x.store.load()).settings.normalModel,'p/family/new');
    assert.equal(x.v.state().version,version);assert.equal(sibling.r.data.settings.normalModel,'p/m');assert.deepEqual(x.writes,['A']);
    await assert.rejects(apply('setModel',{...choice,queueVersion:version}),/QUEUE_CONFLICT/);
    assert.equal((await apply('read')).snapshot?.currentModelLabel,'Local · Next');
    assert.equal((await apply('models')).models!.options.find(i=>i.selected)?.label,'Local · Next');
    await x.send('b','B');assert.deepEqual(x.writes,['A','B']);await x.finish();
});

/** A parallel desktop task keeps its slot and original runtime across remote edit, save and removal. */
test('only the bound parallel queue accepts phone changes to desktop waiting tasks',async t=>{
    const {create}=await independentFixture(t), x=await create(randomUUID()), sibling=await create(randomUUID());
    const registry=require('../../remoteWorkspace/registry') as typeof import('../../remoteWorkspace/registry');
    const binding='b'.repeat(64);
    const release=registry.registerQueueDirectoryOwner(runtime=>runtime===x.r ? binding : undefined);
    t.after(release);
    const ctx:import('../../chatQueue/remote').RemoteQueueContext={account:'a'.repeat(64),binding,editor:'phone',current:()=>true,
        liveGrant:()=>true,desktopSecrets:async()=>[],trackEdit(){},endEdit(){},runAfterReply:fn=>fn()};
    await x.send('a','Running');await x.send('b','Original');await x.send('c','Remove');await sibling.send('d','Other');
    const snapshot=(await x.r.receiveRemoteQueue({op:'read'},ctx)).snapshot!;
    const [active,waiting,remove]=snapshot.items;
    assert.equal(active.summary,'Running');assert.equal(active.editableHere,false);
    assert.ok(waiting.editableHere && remove.canRemove);
    assert.equal((await sibling.r.receiveRemoteQueue({op:'read'},ctx)).snapshot!.items[0].summary,undefined);
    const queueId=snapshot.queueId;
    const lock=await x.r.receiveRemoteQueue({op:'begin',queueId,itemId:waiting.itemId,itemRevision:waiting.revision},ctx);
    assert.equal(lock.desktopText,'Original');assert.equal(x.v.state().items[1].editableHere,false);
    await x.r.receiveRemoteQueue({op:'save',queueId,itemId:waiting.itemId,itemRevision:lock.itemRevision,prompt:'Changed'},ctx);
    assert.equal(x.v.state().items[1].text,'Changed');
    await x.r.receiveRemoteQueue({op:'remove',queueId,itemId:remove.itemId,itemRevision:remove.revision},ctx);
    assert.deepEqual(x.v.state().items.map(i=>i.sequence),[1,2]);
    await x.finish();await until(()=>x.writes.length===2);await x.finish();
    assert.deepEqual(x.writes,['Running','Changed']);assert.deepEqual(sibling.writes,['Other']);await sibling.finish();
});

/** The same physical item keeps its edit target as earlier rows disappear from both presentations. */
test('independent queue positions compact on removal, completion and reuse without changing item identities',async t=>{
    const {create}=await independentFixture(t), x=await create(randomUUID());
    const ctx:import('../../chatQueue/remote').RemoteQueueContext={account:'a'.repeat(64),binding:'b'.repeat(64),editor:'phone',
        current:()=>true,liveGrant:()=>true,trackEdit(){},endEdit(){},runAfterReply:fn=>fn()};
    const queueId=x.v.state().queueId;
    /** Compare the desktop and phone snapshot for this conversation, never just the rendered numbers. */
    const positions=async(ids:string[])=>{
        const remote=(await x.r.receiveRemoteQueue({op:'read'},ctx)).snapshot!;
        for(const view of [x.v.state(),remote]){
            assert.equal(view.queueId,queueId);
            assert.deepEqual(view.items.map(i=>[i.itemId,i.sequence]),ids.map((id,n)=>[id,n+1]));
        }
    };
    await x.send('a','A');await x.send('b','B');await x.send('c','C');
    const [a,b,c]=x.v.state().items;await positions([a.itemId,b.itemId,c.itemId]);
    await x.r.receive({type:'queue/edit',queueId,itemId:c.itemId,revision:c.revision,action:'begin'},'left:fixture');
    const revision=x.v.state().items[2].revision;
    await x.r.receive({type:'queue/edit',queueId,itemId:b.itemId,revision:b.revision,action:'remove'},'left:fixture');
    await positions([a.itemId,c.itemId]);await x.finish();await positions([c.itemId]);
    assert.equal(x.v.state().items[0].revision,revision);
    await x.r.receive({type:'queue/edit',queueId,itemId:c.itemId,revision,action:'save',text:'C edited'},'left:fixture');
    await until(()=>x.writes.length===2);await x.finish();await positions([]);
    await x.send('d','D');await positions([x.v.state().items[0].itemId]);
    assert.deepEqual(x.writes,['A','C edited','D']);await x.finish();
});

/** Recreate an idle composer with a still-owned, written queue row after an interrupted terminal callback. */
test('an idle parallel dispatch is settled by its own receipt without stopping a sibling or running the next task',async t=>{
    const {create}=await independentFixture(t), x=await create(randomUUID()), other=await create(randomUUID());
    let afterReply:(()=>void)|undefined;
    const context:import('../../chatQueue/remote').RemoteQueueContext={account:'a'.repeat(64),binding:'b'.repeat(64),editor:'viewer',current:()=>true,
        liveGrant:()=>true,trackEdit(){},endEdit(){},runAfterReply:run=>{afterReply=run;}};
    const queueId=x.v.state().queueId;
    await x.r.receiveRemoteQueue({op:'submit',queueId,submissionId:randomUUID(),draftRevision:1,prompt:'A'},context);
    afterReply!();await until(()=>x.v.state().items.some(i=>i.state==='running'));
    await x.send('b','B');await other.send('c','C');
    const sibling=other.r.remoteRunID();assert.ok(sibling);
    const read=async()=> (await x.r.receiveRemoteQueue({op:'read'},context)).snapshot!;
    const running=await read();assert.ok(running.runId);assert.equal(running.items[0].canStopItem,undefined);
    const action={op:'stopItem' as const,queueId,queueVersion:running.version,itemId:running.items[0].itemId,itemRevision:running.items[0].revision};
    await assert.rejects(x.r.receiveRemoteQueue(action,context),/STALE_TARGET/);
    // The original turn was verified, but the history checkpoint interrupted normal queue settlement.
    x.owned.busy=false;x.owned.turnFinished=true;x.owned.composerRunId='';x.owned.queueEvidence='succeeded';
    const idle=await read();assert.equal(idle.items[0].canStopItem,true);assert.equal(idle.runId,undefined);
    const cancel=t.mock.method(x.r,'cancel',async()=>{assert.fail('must not kill a process for an idle dispatch');});
    try {
        await x.r.receiveRemoteQueue(action,context);
        const stopped=await read();assert.equal(stopped.paused,'stopped');assert.equal(stopped.waitingCount,1);
        assert.deepEqual(stopped.items.map(i=>i.state),['waiting']);assert.equal(x.owned.queueTurn,undefined);
        assert.equal(x.owned.taskQueue.execution,undefined);assert.equal(other.r.remoteRunID(),sibling);
        await assert.rejects(x.r.receiveRemoteQueue(action,context),/QUEUE_CONFLICT/);
        assert.deepEqual(x.writes,['A']);assert.deepEqual(other.writes,['C']);
    }finally{cancel.mock.restore();}
});

/** Remote review after a real close/reopen publishes the same state to the desktop without touching a sibling. */
for(const op of ['reviewStop','reviewResume'] as const) test(`parallel ${op} after restart never invokes the original input again`,async t=>{
    const {create}=await independentFixture(t),id=randomUUID(),x=await create(id),sibling=await create(randomUUID());
    let wake:(()=>void)|undefined;
    const c:import('../../chatQueue/remote').RemoteQueueContext={account:'a'.repeat(64),binding:'b'.repeat(64),editor:'mobile',current:()=>true,
        liveGrant:()=>true,trackEdit(){},endEdit(){},runAfterReply:fn=>{wake=fn;}};
    const queueId=x.v.state().queueId;
    await x.r.receiveRemoteQueue({op:'submit',queueId,submissionId:randomUUID(),draftRevision:1,prompt:'original'},c);
    wake!();await until(()=>x.v.state().items.some(i=>i.state==='running'));
    // The waiting desktop item must have been shared by the same directory before the restart.
    const registry=require('../../remoteWorkspace/registry') as typeof import('../../remoteWorkspace/registry');
    t.after(registry.registerQueueDirectoryOwner(runtime=>runtime.data.conversationId===id?c.binding:undefined));
    await x.send('second','next');await x.release();await sibling.send('sibling','other');
    const other=sibling.r.remoteRunID();assert.ok(other);
    const y=await create(id);
    const snap=(await y.r.receiveRemoteQueue({op:'read'},c)).snapshot!;
    const item=snap.items[0];assert.ok(item.reviewId);assert.equal(item.reviewId,y.v.state().unknownId);
    const decision={op,queueId,queueVersion:snap.version,itemId:item.itemId,itemRevision:item.revision,reviewId:item.reviewId};
    await y.r.receiveRemoteQueue(decision,c);wake!();
    assert.equal(y.v.state().unknownId,undefined);assert.equal(sibling.r.remoteRunID(),other);
    assert.deepEqual(x.writes,['original']);
    if(op==='reviewStop') {
        assert.equal(y.v.state().paused,'stopped');assert.deepEqual(y.writes,[]);
        assert.deepEqual(y.v.state().items.map(i=>i.state),['waiting']);
        await y.r.receiveRemoteQueue({op:'resume',queueId,queueVersion:y.v.state().version},c);wake!();
    }
    await until(()=>y.writes.length===1);assert.deepEqual(y.writes,['next']);
    await assert.rejects(y.r.receiveRemoteQueue(decision,c),/STALE_TARGET|QUEUE_CONFLICT/);
    await y.finish();await sibling.finish();assert.deepEqual(y.writes,['next']);
});

/** A disk-full history save must not leave a terminal queue item running or write the next task. */
for (const result of ['success','unknown','cancel'] as const) test(`history checkpoint fails during ${result}: retain successors and settle only the captured grant`, async t=>{
    const {create}=await independentFixture(t), x=await create(randomUUID());
    await x.send('a','A');await x.send('b','B');
    const save=t.mock.method(x.store,'save',async()=>{throw Object.assign(new Error('fixture history full'),{code:'ENOSPC'});});
    try {
        if (result==='cancel') await x.r.cancel(true);
        else await assert.rejects(result==='success'?x.finish():x.owned.onEvent({type:'done',turnFinished:true}),/fixture history full/);
        assert.equal(x.owned.taskQueue.execution,undefined);
        assert.equal(x.r.remoteRunID(),'');
        assert.equal(x.v.state().paused,result==='success'?'stopped':result==='cancel'?'cancelled':'unknown');
        assert.equal(x.v.state().items.some(i=>i.state==='running'),false);
        assert.ok(x.v.state().items.some(i=>i.state==='waiting' && i.text==='B'));
        assert.deepEqual(x.writes,['A']);
    } finally { save.mock.restore(); }
});

/** A real local click and a versioned mobile stop must wait for exit, then write each successor just once. */
for (const source of ['local','mobile'] as const) test(`parallel ${source}: stop current continues FIFO without a resume`,async t=>{
    const {create}=await independentFixture(t),x=await create(randomUUID()),other=await create(randomUUID());
    const ctx:import('../../chatQueue/remote').RemoteQueueContext={account:'a'.repeat(64),binding:'b'.repeat(64),editor:'mobile',current:()=>true,
        liveGrant:()=>true,trackEdit(){},endEdit(){},runAfterReply:fn=>fn()};
    await x.send('a','A');await x.send('b','B');await other.send('o','Other');
    const otherRun=other.r.remoteRunID(), grant=x.owned.taskQueue.execution;
    let release!:()=>void, entered!:()=>void;
    const stopping=new Promise<void>(r=>{entered=r;}),exit=new Promise<void>(r=>{release=r;});
    const stopProcess=x.owned.stopProcess.bind(x.owned);
    t.mock.method(x.owned,'stopProcess',async()=>{entered();await exit;await stopProcess();});
    const queueId=x.v.state().queueId;
    const intent={op:'stop' as const,queueId,queueVersion:x.v.state().version,runId:x.r.remoteRunID()};
    const clicked={type:'user/cancel' as const,queueItemId:grant.itemId};
    const stop=source==='mobile'?x.r.receiveRemoteQueue(intent,ctx):x.r.receive(clicked,'left:fixture');
    await stopping;await x.send('c','C');assert.deepEqual(x.writes,['A']);
    release();await stop;await until(()=>x.writes.length===2);
    const successor=x.r.remoteRunID();assert.ok(successor);
    await x.r.receive(clicked,'left:fixture');assert.equal(x.r.remoteRunID(),successor);
    assert.equal(x.v.state().paused,null);assert.deepEqual(x.writes,['A','B']);
    await assert.rejects(x.r.receiveRemoteQueue(intent,ctx),/STALE_TARGET|QUEUE_CONFLICT/);
    await x.owned.taskQueue.finish(grant,'stopped');assert.equal(x.owned.taskQueue.execution.text,'B');
    await x.finish();await until(()=>x.writes.length===3);assert.deepEqual(x.writes,['A','B','C']);
    await x.r.receive({type:'user/cancel'},'left:fixture');assert.equal(x.v.state().paused,null);
    await x.send('d','D');assert.deepEqual(x.writes,['A','B','C','D']);
    await x.send('e','E');await x.r.receive({type:'queue/pause',queueId,version:x.v.state().version},'left:fixture');
    await x.r.cancel(true);assert.equal(x.v.state().paused,'manual');assert.equal(x.writes.length,4);
    assert.deepEqual(x.v.state().items.map(i=>i.state),['waiting']);
    assert.equal(other.r.remoteRunID(),otherRun);await other.finish();
});

/** A failed termination does not release a waiter. A later confirmed stop can act on the same run. */
test('independent stop failure retains the live owner and blocks all successors',async t=>{
    const {create}=await independentFixture(t),x=await create(randomUUID());
    await x.send('a','A');await x.send('b','B');const run=x.r.remoteRunID();assert.ok(run);
    const failure=t.mock.method(x.owned,'stopProcess',async()=>{throw Error('exit not confirmed');});
    await assert.rejects(x.r.cancel(true),/exit not confirmed/);failure.mock.restore();
    await x.send('c','C');assert.equal(x.r.remoteRunID(),run);assert.deepEqual(x.writes,['A']);
    await x.r.cancel(true);await until(()=>x.writes.length===2);assert.deepEqual(x.writes,['A','B']);
});

/** Preserve legacy command acknowledgement ordering during an explicit stop and an immediate new send. */
test('independent legacy stop wakes only when the original command is acknowledged',async t=>{
    const {create}=await independentFixture(t),x=await create(randomUUID()),id=randomUUID();
    await x.r.sendRemote('first',id,()=>true);
    await x.r.cancel(true);await x.send('next','second');
    assert.equal(x.r.remoteOutcome?.status,'cancelled');assert.deepEqual(x.writes,['first']);
    x.r.acknowledgeRemote(id);await until(()=>x.writes.length===2);
    assert.deepEqual(x.writes,['first','second']);await x.finish();
});

/** An acknowledged legacy command is not a success unless its exact CLI result proves it. */
for (const exact of [true,false]) test(`independent legacy predecessor with explicit success: ${exact}`,async t=>{
    const {create}=await independentFixture(t), x=await create(randomUUID());
    const id=randomUUID();
    await x.r.sendRemote('first',id,()=>true);
    await x.send('next','second');
    assert.deepEqual(x.writes,['first']);
    if(exact) await x.finish();
    else await x.owned.onEvent({type:'done',turnFinished:true});
    x.r.acknowledgeRemote(id);
    if(exact){
        await until(()=>x.writes.length===2);
        assert.deepEqual(x.writes,['first','second']);
        await x.finish();
    }else{
        await x.r.receive({type:'queue/read'},'left:fixture');
        assert.equal(x.v.state().paused,'untracked');
        assert.deepEqual(x.writes,['first']);
    }
});

for (const area of ['left','editor']) test(`${area}: A → edited B → attachment-only C, with only the saved bytes`, async t => {
    const {dir,create,clean} = await independentFixture(t), x = await create(randomUUID());
    const recipient = area === 'left' ? x.v : view(), who = `${area}:fixture`;
    if (area === 'editor') clean.push(retainEditorOwner(x.r,who,recipient));
    await x.r.receive({type:'queue/read'},who);
    const queueId = recipient.state().queueId;
    const old = join(dir,'old.png'), keep = join(dir,'keep.txt'), replace = join(dir,'replace.jpg');
    await writeFile(old,'old image'); await writeFile(keep,'old file'); await writeFile(replace,'new image');
    await x.send('a','A',who,[{path:keep}]);
    await x.send('b','B',who,[{path:old},{path:keep,selectedText:'selected text'}]);
    await x.send('c','',who,[{path:old}]);
    await x.send('slash','/compact',who);
    assert.equal(x.inputs.length,1);
    assert.match(x.inputs[0].prompt,/\n\nA$/);
    assert.equal(x.inputs[0].files[0],Buffer.from('old file').toString('base64'));
    assert.ok(recipient.messages.some(m=>m.type==='queue/receipt'&&m.submissionId==='slash'&&!m.accepted));
    const b = recipient.state().items.find(i=>i.text==='B')!;
    const item = () => recipient.state().items.find(i=>i.itemId===b.itemId)!;
    const edit = (action:'begin'|'cancel'|'save', text?:string, attachments?:Array<{resourceId:string}|ChatComposerAttachment>) =>
        x.r.receive({type:'queue/edit',queueId,itemId:b.itemId,revision:item().revision,action,text,attachments},who);
    await edit('begin'); await edit('cancel');
    assert.deepEqual(item().attachments,b.attachments);
    await edit('begin'); await edit('save','B′',[{resourceId:b.attachments![1].resourceId},{path:replace}]);
    await unlink(old); await unlink(keep); await unlink(replace);
    await x.finish(); await until(()=>x.inputs.length===2);
    assert.match(x.inputs[1].prompt,/\n\nB′$/);
    assert.deepEqual(x.inputs[1].files,['selected text','new image'].map(s=>Buffer.from(s).toString('base64')));
    await x.finish(); await until(()=>x.inputs.length===3);
    assert.match(x.inputs[2].prompt,/^@[^\n]+$/);
    assert.deepEqual(x.inputs[2].files,[Buffer.from('old image').toString('base64')]);
    await x.finish(); await until(()=>recipient.state().items.length===0);
    assert.equal(x.inputs.length,3);
});
