/** @file Exercise independent runtime ownership and the real queue writer with isolated, controlled CLI adapters. */
import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {mkdir,mkdtemp,rm,unlink,writeFile} from 'node:fs/promises';
import type {ChatComposerAttachment} from '../../chat/protocol';
import {controlledCli,writeBarrier} from '../../chatQueue/__tests__/controlledCli';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
import {EditorConversationStore,type EditorConversation} from '../store';
import type {QueueView} from '../../chatQueue/protocol';
import {localEditorOwner,retainEditorOwner} from '../localOwners';
const workspaceStub = installVscodeStub({values:{}});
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
    async function create(id:string, readQueue=true){
        const store=new EditorConversationStore(dir,id);await store.acquire();
        const data:EditorConversation=await EditorConversationStore.exists(dir,id)?await store.load():{version:1,cwd:dir,conversationId:id,title:'offline',revision:0,createdAt:1,updatedAt:1,lastRunState:'idle',messages:[],settings:{normalModel:'p/m',taskFlowModel:'',compactionModel:'',reasoningEffort:'auto',permissionMode:'acceptEdits',cacheTtl:'default',codePreviewEnabled:false,autoCompactEnabled:false,subagentsEnabled:false}};
        if(data.revision===0)await store.save(data);const v=view();const r=new EditorChatRuntime(data,store,v,manager,async()=>{},async()=>{}); const owned=r as any;
        const cli=controlledCli(StreamJsonCliAdapter),{adapter,writes,inputs}=cli;
        t.mock.method(owned,'ensureCli',async()=>{owned.adapter=adapter;});
        const release=retainEditorOwner(r,'left:fixture',v);clean.push(release);
        if (readQueue) await r.receive({type:'queue/read'},'left:fixture');
        const send=(id:string,text:string,who='left:fixture',attachments?:ChatComposerAttachment[])=>r.receive({type:'queue/submit',queueId:v.state().queueId,submissionId:id,text,draftRevision:1,attachments},who);
        const finish=()=>owned.onEvent({type:'done',turnFinished:true,turnResult:{isError:false}});
        return {store,v,r,owned,writes,inputs,release,send,finish,cli};
    }
    return {dir,create,clean};
}

for (const mode of ['missing','reload','busy'] as const) test(`R03 independent: ${mode} keeps the original queue`,{timeout:12000},async t=>{
    const {dir,create}=await independentFixture(t),x=await create(randomUUID());
    const sid=randomUUID();x.r.data.cliSessionId=sid;x.r.data.cliConfigDir=join(dir,'native');
    const history=(require('../nativeHistory') as typeof import('../nativeHistory')).editorProjectHistory(dir,x.r.data.cliConfigDir);
    await mkdir(history,{recursive:true});await writeFile(join(history,sid+'.jsonl'),JSON.stringify({type:'user',sessionId:sid,uuid:randomUUID(),message:{content:'sample'}})+'\n');
    await x.send('first','sample');if(mode!=='busy')await x.finish();
    const before=x.v.state();assert.equal(before.paused,null);assert.equal(x.writes.length,1);
    const attempt=x.r.receive({type:'session/resume',sessionId:mode==='missing'?randomUUID():sid},'left:fixture');
    if(mode==='reload')await attempt;
    else if(mode==='missing')await assert.rejects(attempt,{code:'ENOENT'});
    else await assert.rejects(attempt,/Stop the current task/);
    const after=x.v.state();
    t.diagnostic(`R03 independent ${mode} ${JSON.stringify({from:before.version,to:after.version,paused:after.paused,stdin:x.writes.length})}`);
    assert.deepEqual(after,before);assert.equal(x.writes.length,1);
    if(mode==='busy')await x.finish();
    await x.send('next','sample');assert.equal(x.writes.length,2);await x.finish();
    assert.equal(x.v.state().paused,null);
});

for(const who of ['left:fixture','editor:fixture'])test(`R06 ${who}: scoped read, completed, removed and remounted submissions`,{timeout:12000},async t=>{
    const {create,clean}=await independentFixture(t), x=await create(randomUUID());
    const other=view();clean.push(retainEditorOwner(x.r,'editor:fixture',other));
    const pane=who==='left:fixture'?x.v:other, sibling=who==='left:fixture'?other:x.v;
    await x.r.receive({type:'queue/read'},who);
    const generation=()=>pane.messages.filter(m=>m.type==='queue/snapshot').at(-1).viewGeneration;
    const target={queueId:pane.state().queueId,submissionId:randomUUID(),draftRevision:3,receiptKey:randomUUID(),viewGeneration:generation()};
    const submit={type:'queue/submit',...target,text:'sample'};
    const query={type:'queue/submissionStatus',...target,requestId:randomUUID()};
    await x.r.receive(submit,who);await x.finish();assert.equal(x.writes.length,1);
    const q=await x.r.boundQueue(), before=q.snapshot();
    const count=()=>pane.messages.filter(m=>m.type==='queue/submissionState').length;
    const wake=t.mock.method(x.owned.taskQueue,'wake'),open=t.mock.method(x.owned.taskQueue,'open');
    await x.r.receive(query,who);assert.equal(pane.messages.at(-1).state,'saved');assert.equal(count(),1);
    const wrong=who==='left:fixture'?'editor:fixture':'left:fixture';
    await x.r.receive({...query,viewGeneration:sibling.messages.filter(m=>m.type==='queue/snapshot').at(-1).viewGeneration},wrong);
    assert.equal(sibling.messages.filter(m=>m.type==='queue/submissionState').length,0);
    for(const patch of [{receiptKey:randomUUID()},{queueId:randomUUID()},{draftRevision:5},{text:'invalid'},{viewGeneration:randomUUID()}])await x.r.receive({...query,...patch},who);
    assert.equal(count(),1);assert.deepEqual(q.snapshot(),before);assert.equal(wake.mock.callCount()+open.mock.callCount(),0);
    await x.r.receive(submit,who);await x.r.receive({...submit,text:'different'},who);assert.equal(x.writes.length,1);
    const gate=writeBarrier(),read=q.readSubmission.bind(q);
    const hold=t.mock.method(q,'readSubmission',async(...args:Parameters<typeof read>)=>{const value=await read(...args);await gate.hold();return value;});
    const reading=x.r.receive(query,who);await gate.entered;
    try{await x.r.detachQueueEditor(who);}finally{gate.release();await reading;hold.mock.restore();}
    assert.equal(count(),1);await x.r.receive(query,who);assert.equal(count(),1);
    await x.r.receive({...query,viewGeneration:generation(),requestId:randomUUID()},who);
    assert.equal(pane.messages.at(-1).state,'saved');assert.equal(count(),2);
    await q.pause();const held={...target,submissionId:randomUUID(),receiptKey:randomUUID(),viewGeneration:generation()};
    await x.r.receive({...held,type:'queue/submit',text:'sample'},who);
    const item=pane.state().items[0];await q.edit('remove',item.itemId,item.revision,who);
    await x.r.receive({...held,type:'queue/submissionStatus',requestId:randomUUID()},who);
    assert.equal(pane.messages.at(-1).state,'saved');assert.equal(x.writes.length,1);
});

for(const who of ['left:fixture','editor:fixture'])for(const outcome of ['confirm','callbackError','reject'] as const){
    test(`R06 ${who}: direct ${outcome} needs pipe confirmation`,{timeout:10000},async t=>{
        const {create,clean}=await independentFixture(t),x=await create(randomUUID());
        const pane=who==='left:fixture'?x.v:view();if(pane!==x.v)clean.push(retainEditorOwner(x.r,who,pane));
        await x.r.receive({type:'queue/read'},who);
        const target={queueId:pane.state().queueId,submissionId:randomUUID(),draftRevision:1,receiptKey:randomUUID(),
            viewGeneration:pane.messages.filter(m=>m.type==='queue/snapshot').at(-1).viewGeneration};
        const send={...target,type:'queue/submit',text:'/compact'};
        const query=async()=>{await x.r.receive({...target,type:'queue/submissionStatus',requestId:randomUUID()},who);
            const reply=pane.messages.at(-1);assert.equal(reply.type,'queue/submissionState');return reply.state;};
        const barrier=writeBarrier();x.cli.plan({outcome,...(outcome==='reject'?{before:barrier}:{callback:barrier})});
        const work=x.r.receive(send,who);
        try{await Promise.race([barrier.entered,work.then(()=>assert.fail('missing pipe barrier'))]);assert.equal(await query(),'processing');}
        finally{barrier.release();await work;}
        const expected=outcome==='confirm'?'written':outcome==='reject'?'rejected':'unknown';
        assert.equal(await query(),expected);await x.r.receive(send,who);assert.equal(await query(),expected);
        assert.equal(x.inputs.length,Number(outcome!=='reject'));assert.equal(x.cli.counts().confirmed,Number(outcome==='confirm'));
        if(outcome==='confirm')await x.finish();
    });
}

/** Detail lookup is not queue/read: no opening a writer, acquiring a grant, or calling wake. */
test('T08: a result request on an unattached queue is read-only, including malformed and broadcast requests',async t=>{
    const {create}=await independentFixture(t);
    const x=await create(randomUUID(),false);
    const queue=x.owned.taskQueue;
    const open=t.mock.method(queue,'open');
    const wake=t.mock.method(queue,'wake');
    const publish=t.mock.method(queue,'publish');
    const target={requestId:randomUUID(),queueId:'0'.repeat(64),batchId:randomUUID(),itemId:randomUUID()};
    const request={type:'queue/result' as const,...target};
    const before=x.v.messages.length;
    assert.equal(queue.version,undefined);
    await x.r.receive(request,'left:fixture');
    assert.deepEqual(x.v.messages.slice(before),[{type:'queue/resultDetail',...target,detail:null}]);
    // Untrusted renderer input can include extra fields even though the typed protocol cannot.
    const forged={...request,executionId:randomUUID()};
    await x.r.receive(forged,'left:fixture');
    await x.r.receive({...request,requestId:''},'left:fixture');
    await x.r.receive(request,'not-attached');
    await queue.receive(request,'*',()=>true);
    assert.equal(x.v.messages.length,before+1);
    assert.equal(queue.version,undefined);
    assert.deepEqual([open.mock.callCount(),wake.mock.callCount(),publish.mock.callCount()],[0,0,0]);
    assert.deepEqual(x.writes,[]);
});

test('T07: left and editor share the batch, not result replies or edit ownership',async t=>{
    const {dir,create,clean}=await independentFixture(t);
    const workspace=require('vscode').workspace;
    workspaceStub.workspaceFolderFsPath=dir;workspace.isTrusted=true;
    t.after(()=>{delete workspace.isTrusted;workspaceStub.workspaceFolderFsPath=undefined;});
    const x=await create(randomUUID()), other=await create(randomUUID());
    const editor=view();clean.push(retainEditorOwner(x.r,'editor:fixture',editor));
    await x.send('a','first task');await x.send('b','second task','editor:fixture');
    const {queueId,items:[a,b]}=x.v.state();
    await x.r.receive({type:'queue/edit',action:'begin',queueId,itemId:b.itemId,revision:b.revision},'editor:fixture');
    const result='final reply '.repeat(20).trim();
    await x.owned.onEvent({type:'segments',segments:[{kind:'markdown',text:result}],done:false});
    await x.finish();
    const state=x.v.state(), batch=state.batch!;
    assert.deepEqual(batch,editor.state().batch);
    assert.deepEqual(batch.rows.map(row=>[row.itemId,row.number,row.state]),[[a.itemId,1,'succeeded'],[b.itemId,2,'editing']]);
    assert.deepEqual([batch.completed,batch.total,batch.currentItemId],[1,2,b.itemId]);
    assert.deepEqual(state.items.map(row=>[row.itemId,row.sequence,row.editableHere]),[[b.itemId,1,false]]);
    assert.equal(editor.state().items[0].editableHere,true);
    assert.ok(batch.rows[0].previewTruncated && batch.rows[0].canReadDetail);
    assert.ok(!JSON.stringify(state).includes(result));
    assert.doesNotMatch(JSON.stringify(batch),/detailRef|rootKey|executionId|completedAt|editableHere/);
    const target={requestId:randomUUID(),queueId,batchId:batch.id,itemId:a.itemId};
    const request={type:'queue/result' as const,...target};
    const expected={type:'queue/resultDetail',...target,detail:{task:'first task',result,truncated:false}};
    const wake=t.mock.method(x.owned.taskQueue,'wake');
    const publish=t.mock.method(x.owned.taskQueue,'publish');
    const open=t.mock.method(x.owned.taskQueue,'open');
    const delivered=(v:ReturnType<typeof view>)=>v.messages.filter(m=>m.type==='queue/resultDetail');
    await x.r.receive(request,'editor:fixture');
    assert.deepEqual(delivered(editor),[expected]);assert.deepEqual(delivered(x.v),[]);
    // Request IDs are scoped to the requesting view; a sibling may use the same one.
    await x.r.receive(request,'left:fixture');
    assert.deepEqual(delivered(x.v),[expected]);assert.deepEqual(delivered(editor),[expected]);
    await other.r.receive(request,'left:fixture');
    assert.deepEqual(delivered(other.v),[{...expected,detail:null}]);
    for (const patch of [{batchId:randomUUID()},{itemId:b.itemId},{queueId:other.v.state().queueId}]) {
        await x.r.receive({...request,...patch},'editor:fixture');
        assert.deepEqual(delivered(editor).at(-1),{...expected,...patch,detail:null});
    }
    assert.equal(delivered(x.v).length,1);
    assert.equal(x.owned.taskQueue.version,state.version);
    assert.deepEqual([open.mock.callCount(),wake.mock.callCount(),publish.mock.callCount()],[0,0,0]);
    assert.deepEqual(x.writes,['first task']);assert.deepEqual(other.writes,[]);
    open.mock.restore();wake.mock.restore();publish.mock.restore();
});

test('T07: a pending detail cannot follow a remounted view or a replacement batch', {timeout:15000},async t=>{
    const {dir,create,clean}=await independentFixture(t);
    const workspace=require('vscode').workspace;
    workspaceStub.workspaceFolderFsPath=dir;workspace.isTrusted=true;
    t.after(()=>{delete workspace.isTrusted;workspaceStub.workspaceFolderFsPath=undefined;});
    const x=await create(randomUUID()), editor=view();
    const editorId='editor:remount';
    const detach=retainEditorOwner(x.r,editorId,editor);
    clean.push(detach);
    await x.send('original','original task');
    await x.owned.onEvent({type:'segments',segments:[{kind:'markdown',text:'original answer'}],done:false});
    await x.finish();
    const {queueId,batch}=x.v.state();assert.ok(batch?.rows[0].canReadDetail);
    const target={type:'queue/result' as const,queueId,batchId:batch.id,itemId:batch.rows[0].itemId};
    const files=require('../../chatQueue/history') as typeof import('../../chatQueue/history');
    const read=files.readHistoryItem;
    const duringRead=async (viewId:string, change:()=>Promise<void>)=>{
        const requestId=randomUUID();
        let entered!:()=>void, release!:()=>void;
        const started=new Promise<void>(resolve=>{entered=resolve;});
        const gate=new Promise<void>(resolve=>{release=resolve;});
        const held=t.mock.method(files,'readHistoryItem',async (...args:Parameters<typeof read>)=>{
            const detail=await read(...args);
            entered();await gate;return detail;
        });
        const pending=x.r.receive({...target,requestId},viewId);
        try {
            await started;
            await change();
        } finally {release();held.mock.restore();await pending;}
        for (const page of [x.v,editor]) {
            assert.ok(!page.messages.some(m=>m.type==='queue/resultDetail' && m.requestId===requestId));
        }
    };
    await duringRead('left:fixture',()=>x.r.detachQueueEditor('left:fixture'));
    await duringRead(editorId,async()=>{
        await detach();
        // Even the same view ID and host object must not revive an older read.
        clean.push(retainEditorOwner(x.r,editorId,editor));
    });
    await x.r.receive({...target,requestId:'fresh'},editorId);
    assert.equal(editor.messages.at(-1).detail?.result,'original answer');
    await duringRead(editorId,()=>x.send('replace','replacement task'));
    assert.notEqual(editor.state().batch?.id,batch.id);
    assert.deepEqual(x.writes,['original task','replacement task']);
    await x.finish();
});

/** A second conversation in the same trusted workspace can read a result but cannot dispatch it. */
test('left task history is shared across conversations, not across workspaces or presentations',async t=>{
    const {dir,create}=await independentFixture(t);
    const workspace=require('vscode').workspace;
    workspaceStub.workspaceFolderFsPath=dir;
    workspace.isTrusted=true;
    t.after(()=>{delete workspace.isTrusted;workspaceStub.workspaceFolderFsPath=undefined;});
    const a=await create(randomUUID()), b=await create(randomUUID());
    await a.send('submit-history','original task');
    await a.owned.onEvent({type:'segments',segments:[
        {kind:'markdown',text:'not final'},
        {kind:'tool',id:'call',tool:{name:'Read',status:'success'}},
        {kind:'markdown',text:'not visible',thinking:{text:'not visible',complete:true}},
        {kind:'markdown',text:'final visible answer'}
    ],done:false});
    await a.finish();
    const query=async()=>{
        const requestId=randomUUID();
        await b.r.receive({type:'queue/history',requestId},'left:fixture');
        return b.v.messages.find(m=>m.type==='queue/historyPage'&&m.requestId===requestId)?.page;
    };
    const page=await query();
    assert.deepEqual(page.items.map((i:any)=>[i.task,i.result,i.area,i.status]),[['original task','final visible answer','parallel','succeeded']]);
    assert.deepEqual(page.items[0].replies,['not final']);
    assert.doesNotMatch(JSON.stringify(page),/not visible/);
    assert.ok(!a.v.messages.some(m=>m.type==='queue/historyPage'));
    workspace.isTrusted=false;
    assert.equal(await query(),null);
    workspace.isTrusted=true;
    const sibling=join(dir,'other');await mkdir(sibling);
    workspaceStub.workspaceFolderFsPath=sibling;
    assert.equal(await query(),null);
    assert.deepEqual(b.writes,[]);
});

/** Flow continuations create a new user/assistant pair, but never a second queue item. */
test('left history folds an automatic turn into one task with a separate final reply',async t=>{
    const {dir,create}=await independentFixture(t);
    const workspace=require('vscode').workspace;
    workspaceStub.workspaceFolderFsPath=dir; workspace.isTrusted=true;
    t.after(()=>{delete workspace.isTrusted;workspaceStub.workspaceFolderFsPath=undefined;});
    const x=await create(randomUUID());
    await x.send('flow','one task');
    x.owned.service.createWorkflow({tasks:[{id:'one',status:'in_progress'}]});
    await x.owned.onEvent({type:'segments',segments:[{kind:'markdown',text:'before tool'},{kind:'tool',id:'run',tool:{name:'Read',status:'success'}},{kind:'markdown',text:'turn one'}]});
    x.owned.continuation.scheduleAfterWorkflowTool();
    await x.finish();
    await until(()=>x.writes.length===2);
    x.owned.service.updateTaskStatuses([{taskId:'one',status:'completed'}]);
    await x.owned.onEvent({type:'segments',segments:[{kind:'markdown',text:'turn two'}]});
    await x.finish();
    await x.r.receive({type:'queue/history',requestId:'continued'},'left:fixture');
    const items=x.v.messages.find(m=>m.type==='queue/historyPage'&&m.requestId==='continued').page.items;
    assert.deepEqual(items.map((r:any)=>[r.task,r.replies,r.result]),[['one task',['before tool','turn one'],'turn two']]);
});

/** A local workflow pause must keep the checkpoint, stop the logical run and hold its successor. */
test('left: unchanged workflow updates do not release queued work or trigger transport recovery', async t => {
    const { create } = await independentFixture(t);
    const x = await create(randomUUID());
    await x.send('a', 'A');
    await x.send('b', 'B');
    const { service, continuation } = x.owned;
    service.createWorkflow({ tasks: [{ id: 'step-14', status: 'in_progress' }] });
    const { interceptAnthropicResponse } = require('../../llsTask/interceptor') as typeof import('../../llsTask/interceptor');
    const body = JSON.stringify({ content: [{ type: 'tool_use', name: 'update_llsccai_task_workflow',
        input: { updates: [{ taskId: '14', status: 'completed' }] } }], stop_reason: 'tool_use' });
    for (let i = 0; i < 4; i++) {
        continuation.notifyRequestStarted();
        interceptAnthropicResponse(body, 'application/json', { service, autoContinueScheduler: continuation });
        await x.finish();
        if (i < 3) await until(() => x.writes.length === i + 2);
    }
    await until(() => x.v.state().paused === 'failed');
    assert.equal(x.writes.length, 4);
    assert.ok(x.writes.slice(1).every(text => text.includes('taskId: "step-14"')));
    assert.equal(x.owned.continuationTimer, undefined);
    assert.equal(x.owned.recovery.hasPendingRecovery(), false);
    assert.equal(x.owned.flowPaused, true);
    assert.equal(service.getSnapshot().workflow.tasks[0].status, 'in_progress');
    assert.equal(x.v.messages.filter(m => m.type === 'toast' && m.text === service.getTexts().missingToolCircuitBreaker).length, 1);
    assert.deepEqual(x.v.state().items.map(i => i.state), ['waiting', 'failed']);
    await x.r.receive({ type: 'queue/resume', queueId: x.v.state().queueId, version: x.v.state().version }, 'left:fixture');
    await until(() => x.writes.length === 5);
    assert.equal(x.writes.at(-1), 'B');
    assert.equal(continuation.pausedForNoProgress, false);
    service.updateTaskStatuses([{ taskId: 'step-14', status: 'completed' }]);
    await x.finish();
});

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

/** Recover the saved session with the real projection and controlled stdin, never a second submission. */
for (const who of ['left:fixture','editor:fixture']) test(`${who}: continue the same unknown task, without its original attachment`,async t=>{
    const {dir,create,clean}=await independentFixture(t), id=randomUUID(), original=await create(id);
    const file=join(dir,'original.png');await writeFile(file,'fixture');
    const sid=randomUUID();original.r.data.cliSessionId=sid;
    await original.send('first','original','left:fixture',[{path:file}]);await original.send('later','next');
    const first=original.v.state().items[0];assert.equal(original.inputs[0].files.length,1);await original.release();
    const x=await create(id), other=view();clean.push(retainEditorOwner(x.r,'editor:fixture',other));
    await x.r.receive({type:'queue/read'},who);
    const pane=who==='left:fixture'?x.v:other,state=pane.state();assert.equal(state.canContinue,true);
    const viewGeneration=pane.messages.filter(m=>m.type==='queue/snapshot').at(-1).viewGeneration;
    const request={type:'queue/continueItem',viewGeneration,version:state.version,queueId:state.queueId,
        itemId:first.itemId,revision:first.revision,executionId:state.unknownId};
    await x.r.receive({...request,viewGeneration:'stale'},who);assert.deepEqual(x.inputs,[]);
    await x.r.receive(request,who);await x.r.receive(request,who);
    assert.deepEqual(x.inputs,[{prompt:'继续',files:[]}]);assert.equal(x.r.data.cliSessionId,sid);
    assert.deepEqual(x.v.state(),other.state());assert.equal(x.v.state().items[0].itemId,first.itemId);
    assert.equal(x.v.state().items[0].text,'original');assert.equal(x.v.state().items[0].attachments?.length,1);
    assert.deepEqual(x.v.state().items.map(i=>i.state),['running','waiting']);
    await x.finish();await until(()=>x.writes.length===2);assert.deepEqual(x.writes,['继续','next']);await x.finish();
    assert.equal(x.v.state().batch?.phase,'complete');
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
test('parallel remote continuation: a lost grant before delivery restores the same checkpoint',async t=>{
    const {create}=await independentFixture(t),id=randomUUID(),x=await create(id),binding='b'.repeat(64);
    const registry=require('../../remoteWorkspace/registry') as typeof import('../../remoteWorkspace/registry');
    t.after(registry.registerQueueDirectoryOwner(r=>r.data.conversationId===id?binding:undefined));
    x.r.data.cliSessionId=randomUUID();await x.send('first','original');await x.send('second','next');await x.release();
    const y=await create(id);let start!:()=>void,allowed=true;
    const ctx:import('../../chatQueue/remote').RemoteQueueContext={binding,account:'a'.repeat(64),editor:'mobile',current:()=>true,
        unified:true,continueAllowed:()=>allowed,desktopSecrets:async()=>[],liveGrant:()=>true,trackEdit(){},endEdit(){},runAfterReply:fn=>{start=fn;}};
    for (const revoked of [true,false]) {
        const s=(await y.r.receiveRemoteQueue({op:'read'},ctx)).snapshot!,row=s.items[0];assert.ok(row.continueId);
        const request={op:'continueItem' as const,queueId:s.queueId,queueVersion:s.version,itemId:row.itemId,itemRevision:row.revision,continueId:row.continueId};
        await y.r.receiveRemoteQueue(request,ctx);assert.deepEqual(y.inputs,[]);allowed=!revoked;start();
        if(revoked){await until(()=>y.v.state().paused==='unknown');assert.deepEqual(y.inputs,[]);allowed=true;continue;}
        await until(()=>y.v.state().items[0].state==='running');assert.deepEqual(y.inputs,[{prompt:'继续',files:[]}]);
        assert.equal(y.v.state().items[0].itemId,row.itemId);await y.finish();await until(()=>y.writes.length===2);
        assert.deepEqual(y.writes,['继续','next']);await y.finish();
    }
});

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

for(const action of ['forceNext','resume','stop','remove','paused'] as const)test(`parallel compaction failure: ${action} ends only the matching retry`,async t=>{
    const {create}=await independentFixture(t), x=await create(randomUUID());
    const registry=require('../../remoteWorkspace/registry') as typeof import('../../remoteWorkspace/registry');
    const binding='b'.repeat(64);t.after(registry.registerQueueDirectoryOwner(r=>r===x.r ? binding : undefined));
    const ctx:import('../../chatQueue/remote').RemoteQueueContext={account:'a'.repeat(64),binding,editor:'phone',current:()=>true,
        unified:true,forceAllowed:()=>true,desktopSecrets:async()=>[],liveGrant:()=>true,trackEdit(){},endEdit(){},runAfterReply:fn=>fn()};
    const read=async()=> (await x.r.receiveRemoteQueue({op:'read'},ctx)).snapshot!;
    await x.send('first','A');await x.send('second','B');
    await x.owned.onEvent({type:'compact/status',status:'compacting'});
    const id=randomUUID();x.owned.relay.onRequest(id);
    x.owned.relay.onOutcome({context:{requestId:id,compactCommandTriggered:true},retryable:false,status:'error'});
    await x.owned.events;
    const live=await read();assert.ok(live.runId && live.canStop);
    if(action==='stop'){
        assert.equal(live.items[0].state,'running','relay failure must not retire the live CLI');
        await x.r.receiveRemoteQueue({op:'stop',queueId:live.queueId,queueVersion:live.version,runId:live.runId},ctx);
    }else{
        if(action==='paused')await x.r.receiveRemoteQueue({op:'pause',queueId:live.queueId,queueVersion:live.version},ctx);
        await x.owned.onEvent({type:'done',turnFinished:true,turnResult:{isError:true}});await x.owned.events;
        const s=await read(), row=s.items.find(i=>i.state==='failed')!;
        assert.ok(row && !s.runId && s.paused===(action==='paused'?'manual':'failed'));assert.equal(x.writes.length,1);
        if(action==='forceNext' || action==='paused'){
            assert.ok(row.forceId);await x.r.receiveRemoteQueue({op:'forceNext',queueId:s.queueId,queueVersion:s.version,itemId:row.itemId,itemRevision:row.revision,forceId:row.forceId},ctx);
        }else if(action==='remove'){
            await x.r.receiveRemoteQueue({op:'remove',queueId:s.queueId,itemId:row.itemId,itemRevision:row.revision},ctx);
        }else await x.r.receiveRemoteQueue({op:'resume',queueId:s.queueId,queueVersion:s.version},ctx);
        if(action==='remove' || action==='paused'){
            const held=await read();assert.equal(held.paused,action==='paused'?'manual':'failed');
            assert.equal(x.owned.recovery.hasPendingRecovery(),false);assert.equal(x.writes.length,1);
            assert.equal(held.items.some(i=>i.itemId===row.itemId),action==='paused');
            await x.r.receiveRemoteQueue({op:'resume',queueId:s.queueId,queueVersion:held.version},ctx);
        }
    }
    assert.equal(x.owned.compacting,false);assert.equal(x.owned.recovery.hasPendingRecovery(),false);
    await until(()=>x.writes.length===2);assert.deepEqual(x.writes,['A','B']);await x.finish();
});

/** The phone takes ownership of a dormant follow-up, not a process stop or a review decision. */
for(const state of ['unknown','running','failed'] as const) test(`mobile force continue replaces only the ${state} wait`,async t=>{
    const {create}=await independentFixture(t),x=await create(randomUUID()),binding='b'.repeat(64);
    const registry=require('../../remoteWorkspace/registry') as typeof import('../../remoteWorkspace/registry');
    t.after(registry.registerQueueDirectoryOwner(r=>r===x.r ? binding : undefined));
    const ctx:import('../../chatQueue/remote').RemoteQueueContext={account:'a'.repeat(64),binding,editor:'phone',current:()=>true,
        unified:true,continueAllowed:()=>true,forceAllowed:()=>true,desktopSecrets:async()=>[],liveGrant:()=>true,trackEdit(){},endEdit(){},runAfterReply:fn=>fn()};
    const read=async()=> (await x.r.receiveRemoteQueue({op:'read'},ctx)).snapshot!;
    x.r.data.cliSessionId=randomUUID();await x.send('first','A');
    if(state!=='failed')await x.send('second','B');
    assert.equal((await read()).items[0].continueId,undefined);
    if(state==='running'){
        x.owned.busy=false;x.owned.post({type:'chat/running',running:false});
        x.owned.continuationTimer=setTimeout(()=>assert.fail('old continuation was not cancelled'),10000);
    }else{
        if(state==='failed')x.owned.recovery.stopAutomaticRetry(x.owned.recoveryIdentity,{stage:'compaction',code:'dedicated_compaction_failed'});
        await x.owned.onEvent({type:'done',turnFinished:true,turnResult:state==='failed'?{isError:true}:{}});await x.owned.events;
    }
    if(state==='failed')await x.send('second','B'); // Appending after the failure must not hide the retry.
    if(state==='unknown')x.owned.continuationTimer=setTimeout(()=>assert.fail('stranded workflow timer fired'),10000);
    const s=await read(),row=s.items[0];assert.equal(row.state,state);assert.ok(row.continueId);
    assert.equal(row.reviewId,undefined);
    const request={op:'continueItem' as const,queueId:s.queueId,queueVersion:s.version,itemId:row.itemId,itemRevision:row.revision,continueId:row.continueId};
    if(state==='running'){
        clearTimeout(x.owned.continuationTimer);
        x.owned.continuationTimer=setTimeout(()=>assert.fail('replacement timer was not cancelled'),10000);
        await assert.rejects(x.r.receiveRemoteQueue(request,ctx),/STALE_TARGET/);
        assert.equal(x.writes.length,1);assert.ok(x.owned.continuationTimer);
        request.continueId=(await read()).items[0].continueId!;
    }
    await x.r.receiveRemoteQueue(request,ctx);await until(()=>x.writes.length===2 && !!x.r.remoteRunID());
    assert.equal(x.owned.continuationTimer,undefined);assert.equal(x.owned.recovery.hasPendingRecovery(),false);
    assert.deepEqual(x.inputs.slice(1),[{prompt:'继续',files:[]}]);assert.equal((await read()).items[0].itemId,row.itemId);
    await assert.rejects(x.r.receiveRemoteQueue(request,ctx));await x.finish();await until(()=>x.writes.length===3);
    assert.deepEqual(x.writes,['A','继续','B']);await x.finish();
    if(state==='failed'){
        const queue=await x.r.boundQueue(),out=queue.snapshot().pendingResults!.filter(e=>e.itemId===row.itemId);
        assert.deepEqual(out.map(e=>e.status),['failed','succeeded']);assert.ok(out[1].receiptId && out[1].receiptId!==out[0].executionId);
    }
});

test('parallel queue advances past a running process and handles a late job exit independently',async t=>{
    const {create}=await independentFixture(t),x=await create(randomUUID());
    await x.send('first','A');await x.send('second','B');
    await x.owned.onEvent({type:'backgroundTasks/snapshot',tasks:[{taskId:'still-running',taskType:'local_bash',description:'fixture'}]});
    assert.deepEqual(x.writes,['A']);await x.finish();await until(()=>x.writes.length===2 && !!x.r.remoteRunID());
    const run=x.r.remoteRunID();assert.deepEqual(x.writes,['A','B']);assert.equal(x.v.state().paused,null);
    await x.owned.onEvent({type:'backgroundTasks/update',taskId:'still-running',patch:{status:'completed'}});
    assert.equal(x.r.remoteRunID(),run);await x.finish();assert.equal(x.v.state().items.length,0);
});

for(const action of ['forceContinue','forceNext'] as const)test(`parallel desktop ${action} is scoped to a single idle attempt`,async t=>{
    const {create}=await independentFixture(t),x=await create(randomUUID());
    x.r.data.cliSessionId=randomUUID();await x.send('first','A');await x.send('second','B');
    x.owned.cli={isRunning:()=>true,stop:async()=>assert.fail('must not kill an unrelated background job'),dispose(){}};
    x.owned.background.add('older-process');x.owned.busy=false;x.owned.post({type:'chat/running',running:false});
    x.owned.continuationTimer=setTimeout(()=>assert.fail('old timer was not cancelled'),10000);
    await x.r.receive({type:'queue/read'},'left:fixture');
    const s=x.v.state(),r=s.recovery!;assert.ok(r.forceId && r.continueId);
    const request={type:'queue/'+action,viewGeneration:x.v.messages.filter(m=>m.type==='queue/snapshot').at(-1).viewGeneration,
        itemId:r.itemId,queueId:s.queueId,version:s.version,revision:r.revision,attemptId:action==='forceNext'?r.forceId:r.continueId};
    const click=(patch={})=>x.r.receive({...request,...patch},'left:fixture');
    await click({viewGeneration:'stale'});await click({attemptId:'bad'});await click({revision:r.revision+1});assert.deepEqual(x.writes,['A']);
    await click();await click();await until(()=>x.writes.length===2 && !!x.r.remoteRunID());
    assert.equal(x.owned.continuationTimer,undefined);assert.equal(x.owned.background.has('older-process'),true);
    if(action==='forceContinue'){
        assert.deepEqual(x.inputs[1],{prompt:'继续',files:[]});await x.finish();await until(()=>x.writes.length===3);
    }
    assert.equal(x.writes.at(-1),'B');await x.finish();assert.equal(x.v.state().items.length,0);
    x.owned.cli=undefined;
});

/** Between two attempts a real process may still own the written task, despite no visible composer run. */
test('parallel forceNext waits for exit and releases exactly the original task',async t=>{
    const {create}=await independentFixture(t),x=await create(randomUUID()),other=await create(randomUUID());
    const registry=require('../../remoteWorkspace/registry') as typeof import('../../remoteWorkspace/registry');
    const binding='b'.repeat(64);t.after(registry.registerQueueDirectoryOwner(r=>r===x.r ? binding : undefined));
    const ctx:import('../../chatQueue/remote').RemoteQueueContext={account:'a'.repeat(64),binding,editor:'phone',current:()=>true,
        unified:true,forceAllowed:()=>true,desktopSecrets:async()=>[],liveGrant:()=>true,trackEdit(){},endEdit(){},runAfterReply:fn=>fn()};
    await x.send('first','A');await x.send('second','B');await other.send('other','C');
    const peer=other.r.remoteRunID();let count=0,release!:()=>void,entered!:()=>void;
    const ready=new Promise<void>(resolve=>{entered=resolve;}),exit=new Promise<void>(resolve=>{release=resolve;});
    x.owned.cli={isRunning:()=>true,stop:async()=>{count++;entered();await exit;},dispose(){}};
    const read=async()=> (await x.r.receiveRemoteQueue({op:'read'},ctx)).snapshot!;
    assert.equal((await read()).items[0].forceId,undefined);
    x.owned.busy=false;x.owned.post({type:'chat/running',running:false});
    x.owned.continuationTimer=setTimeout(()=>assert.fail('continuation not cancelled'),10000);
    const view=await read(), row=view.items[0];assert.ok(row.forceId && !row.canStopItem && !view.runId);
    const req={op:'forceNext' as const,queueId:view.queueId,queueVersion:view.version,itemId:row.itemId,itemRevision:row.revision,forceId:row.forceId};
    const work=x.r.receiveRemoteQueue(req,ctx);await Promise.race([ready,work.then(()=>assert.fail('no exit wait'))]);
    assert.equal(x.owned.continuationTimer,undefined);assert.deepEqual(x.writes,['A']);
    await assert.rejects(x.r.receiveRemoteQueue(req,ctx));release();await work;await until(()=>x.writes.length===2);
    await assert.rejects(x.r.receiveRemoteQueue(req,ctx));assert.equal(count,1);assert.equal(other.r.remoteRunID(),peer);
    assert.deepEqual(x.writes,['A','B']);assert.equal(x.v.state().paused,null);await x.finish();await other.finish();
});

/** A disconnected tool may still be waiting on the VS Code host when its CLI has already exited. */
for (const source of ['local','mobile'] as const)
for (const when of ['during','after'] as const) test(`post-stop ${source} ${when}: a blocked browser call cannot retain the next phone submission`,{timeout:12000},async t=>{
    const {create}=await independentFixture(t), x=await create(randomUUID());
    const relay=x.owned.relay as import('../relay').EditorRelay;
    const old=writeBarrier(), current=writeBarrier(), exit=writeBarrier();
    const ctx:import('../../chatQueue/remote').RemoteQueueContext={account:'a'.repeat(64),binding:'b'.repeat(64),editor:'phone',current:()=>true,
        unified:true,forceAllowed:()=>true,desktopSecrets:async()=>[],liveGrant:()=>true,trackEdit(){},endEdit(){},runAfterReply:fn=>fn()};
    const {registerQueueAuthority}=require('../../chatQueue/link') as typeof import('../../chatQueue/link');
    t.after(registerQueueAuthority({allowed:(runtime,binding)=>runtime===x.r && binding===ctx.binding,confirm:async()=>{},flush(){}}));
    const queueId=x.v.state().queueId;
    const submit=(submissionId:string,prompt:string)=>x.r.receiveRemoteQueue({op:'submit',submissionId,prompt,queueId,draftRevision:1},ctx);
    const read=async()=> (await x.r.receiveRemoteQueue({op:'read'},ctx)).snapshot!;
    let toolCalls=0, stops=0;
    const signals:AbortSignal[]=[];
    await relay.start();relay.configure(x.r.data.settings);
    t.mock.method(x.owned.browser,'execute',async(_name:string,_args:unknown,signal:AbortSignal)=>{
        signals.push(signal);
        await (++toolCalls===1?old:current).hold();
        return {content:[]};
    });
    const tool=()=>fetch(relay.url+'/tools',{method:'POST',headers:{connection:'close'},body:JSON.stringify({bridge:'llsccaiBrowser',name:'browser_open',arguments:{url:'https://fixture.invalid'}})})
        .then(response=>response.status,()=>0);
    try {
        await submit(randomUUID(),'A');await until(()=>x.v.state().items[0]?.state==='running' && !x.owned.sendInProgress);
        x.owned.cli={isRunning:()=>true,stop:async()=>{stops++;await exit.hold();},dispose(){}};
        const first=await read();assert.ok(first.runId);
        const disconnected=tool();await old.entered;assert.equal(relay.inFlight,1);
        const stop=source==='mobile' ? x.r.receiveRemoteQueue({op:'stop',queueId,queueVersion:first.version,runId:first.runId},ctx)
            : x.r.receive({type:'user/cancel',queueItemId:x.owned.taskQueue.execution.itemId},'left:fixture');
        await exit.entered;
        const id=randomUUID();
        if(when==='during')await submit(id,'B');
        assert.equal(x.writes.length,1);exit.release();await stop;await disconnected;
        if(when==='after')await submit(id,'B');
        const view=await read();
        assert.equal(relay.inFlight,0,'a revoked browser request must not hold the writer');
        assert.equal(signals[0]?.aborted,true);assert.equal(view.paused,null);
        await until(()=>x.writes.length===2 && x.v.state().items[0]?.state==='running' && !x.owned.sendInProgress);
        const next=await read(), second=x.r.remoteRunID();
        assert.ok(second && second!==first.runId);assert.equal(next.runId,second);assert.equal(next.waitingCount,0);
        t.diagnostic(`post-stop source=${source} timing=${when} pending=${relay.inFlight} waiting=${next.waitingCount} paused=${next.paused??'no'} live=${!!next.runId} writes=${x.writes.length}`);
        await submit(id,'B');assert.deepEqual(x.writes,['A','B']);assert.equal(stops,1);
        // The old handler returns while the next turn still has its own live request.
        relay.configure(x.r.data.settings);const waiting=tool();await current.entered;
        await x.finish();assert.equal(x.r.remoteRunID(),second);
        old.release();await new Promise<void>(resolve=>setImmediate(resolve));await x.owned.events;
        assert.equal(relay.inFlight,1);assert.equal(signals[1]?.aborted,false);assert.equal(x.r.remoteRunID(),second);
        current.release();assert.equal(await waiting,200);await until(()=>x.v.state().items.length===0);
        assert.equal(relay.inFlight,0);assert.equal(x.writes.length,2);
    } finally {exit.release();old.release();current.release();}
});

/** A persisted pre-fix wait is not a new submission. Reopen must require a deliberate resume. */
for (const hold of ['untracked','restarted'] as const) test(`post-stop recover ${hold}: resume the saved phone item exactly once`,async t=>{
    const {create}=await independentFixture(t), id=randomUUID(), x=await create(id);
    const ctx:import('../../chatQueue/remote').RemoteQueueContext={account:'a'.repeat(64),binding:'b'.repeat(64),editor:'phone',current:()=>true,
        unified:true,forceAllowed:()=>true,liveGrant:()=>true,trackEdit(){},endEdit(){},runAfterReply:fn=>fn()};
    const {registerQueueAuthority}=require('../../chatQueue/link') as typeof import('../../chatQueue/link');
    t.after(registerQueueAuthority({allowed:(r,b)=>r.data.conversationId===id && b===ctx.binding,confirm:async()=>{},flush(){}}));
    const queueId=x.v.state().queueId, submissionId=randomUUID();
    const pending=t.mock.getter(x.owned.relay,'inFlight',()=>1); // the old CLI's residual occupancy
    const saved=await x.r.receiveRemoteQueue({op:'submit',queueId,submissionId,draftRevision:1,prompt:'fixture'},ctx);
    assert.equal(x.v.state().paused,'untracked');assert.equal(x.writes.length,0);
    if(hold==='restarted') await x.r.receiveRemoteQueue({op:'resume',queueId,queueVersion:x.v.state().version},ctx);
    pending.mock.restore();await x.release();
    const y=await create(id), s=(await y.r.receiveRemoteQueue({op:'read'},ctx)).snapshot!;
    assert.equal(s.paused,hold);assert.equal(s.waitingCount,1);assert.equal(s.canControl,true);
    assert.equal(s.items[0].itemId,saved.receipt!.itemId);assert.equal(s.items[0].forceId,undefined);
    assert.equal(x.writes.length+y.writes.length,0);
    await y.r.receiveRemoteQueue({op:'resume',queueId,queueVersion:s.version},ctx);
    await until(()=>y.writes.length===1 && y.v.state().items[0]?.state==='running');
    assert.equal(y.v.state().items[0]?.itemId,saved.receipt!.itemId);
    await y.finish();assert.equal(y.v.state().items.length,0);assert.equal(y.writes.length,1);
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
    const finished=recipient.state().batch!;
    assert.deepEqual([finished.phase,finished.completed,finished.total],['complete',3,3]);
    assert.deepEqual(finished.rows.map(row=>[row.number,row.attachmentCount,row.state]),
        [[1,1,'succeeded'],[2,2,'succeeded'],[3,1,'succeeded']]);
    assert.equal(finished.rows[1].title,'B′');
    assert.ok(!JSON.stringify(finished).includes(dir));
    t.diagnostic(`Q06 ${area} attachmentStdin=${x.inputs.length} files=${x.inputs.map(i=>i.files.length).join(',')}`);
});

/** Same input on two views must not imply the same execution. Reopen without starting a new turn. */
for (const area of ['left','editor'] as const) test(`T01/T03/T06/T10 ${area}: idle results, reopen and one successful replacement`,async t=>{
    const {dir,create,clean}=await independentFixture(t);
    const workspace=require('vscode').workspace;
    workspaceStub.workspaceFolderFsPath=dir;workspace.isTrusted=true;
    t.after(()=>{delete workspace.isTrusted;workspaceStub.workspaceFolderFsPath=undefined;});
    const id=randomUUID(),who=`${area}:fixture`;
    const open=async()=>{
        const x=await create(id),pane=area==='left'?x.v:view();
        const detach=area==='editor'?retainEditorOwner(x.r,who,pane):undefined;
        if(detach)clean.push(detach);
        await x.r.receive({type:'queue/read'},who);
        return {x,pane,detach};
    };
    const {x,pane,detach}=await open();
    const prompts=['A','B','C'], answers=prompts.map(key=>`${key} ${'fixture '.repeat(30)}${key}-end`);
    for(const prompt of prompts)await x.send(prompt,prompt,who);
    assert.deepEqual(x.writes,['A']);
    const batch=pane.state().batch!;
    for(let i=0;i<3;i++) {
        await until(()=>x.writes.length===i+1 && pane.state().items[0]?.state==='running');
        const running=pane.state();
        assert.equal(running.items[0].sequence,1);
        assert.equal(running.items[0].itemId,batch.rows[i].itemId);
        assert.deepEqual(running.batch?.rows.map(r=>r.number),[1,2,3]);
        assert.equal(running.batch?.completed,i);
        await x.owned.onEvent({type:'segments',segments:[{kind:'markdown',text:answers[i]}],done:false});
        await x.finish();
    }
    await until(()=>!pane.state().items.length);
    const idle=pane.state();
    assert.equal(idle.batch?.completed,3);assert.equal(idle.batch?.phase,'complete');
    assert.equal(x.owned.taskQueue.hasPending(),false);
    assert.ok(idle.batch.rows.every(r=>r.canReadDetail && r.previewTruncated));
    assert.ok(!answers.some(answer=>JSON.stringify(idle).includes(answer)));
    assert.deepEqual(x.writes,prompts);
    await detach?.(); await x.release();
    const {x:y,pane:restored}=await open();
    assert.deepEqual(restored.state().batch,idle.batch);assert.equal(y.inputs.length,0);
    const version=restored.state().version;
    for(const i of [1,2,0]) {
        const request={type:'queue/result' as const,requestId:randomUUID(),queueId:idle.queueId,batchId:batch.id,itemId:batch.rows[i].itemId};
        await y.r.receive(request,who);
        const reply=restored.messages.at(-1);
        assert.ok(reply.type==='queue/resultDetail' && reply.requestId===request.requestId && reply.detail?.result===answers[i]);
    }
    assert.equal(restored.state().version,version);
    await y.send('D','D',who,[{path:join(dir,'missing.txt')}]);
    assert.ok(restored.messages.some(m=>m.type==='queue/receipt' && m.submissionId==='D' && !m.accepted));
    assert.deepEqual(restored.state().batch,idle.batch);assert.equal(y.inputs.length,0);
    await y.send('D','D',who);await y.send('D','D',who);
    const replacement=restored.state().batch!;
    assert.notEqual(replacement.id,batch.id);
    assert.deepEqual([replacement.completed,replacement.total,replacement.rows[0].number],[0,1,1]);
    await y.finish();assert.equal(restored.state().batch?.completed,1);
    assert.deepEqual([...x.writes,...y.writes],['A','B','C','D']);
    t.diagnostic(`Q06 ${area} batchStdin=${x.inputs.length+y.inputs.length} reopen=0 detail=0 refused=0 duplicate=0`);
});
