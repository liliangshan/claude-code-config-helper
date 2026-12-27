/** @file Main Webview intents -> real queue + real main send/terminal handlers -> controlled offline stdin. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import type { ChatComposerAttachment } from '../../chat/protocol';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import type { QueueMessage, QueueView } from '../protocol';
import { controlledCli } from './controlledCli';
import { TaskReplies } from '../taskReplies';
import { QueueLink, registerQueueAuthority } from '../link';
import type { ChatQueue } from '../queue';
import type { RemoteRuntime } from '../../remoteWorkspace/registry';
const workspaceStub = installVscodeStub({values:{}});
const runtime = require('../../runtime') as typeof import('../../runtime');
const route = require('../../chatRuntime/routeState') as typeof import('../../chatRuntime/routeState');
const lifecycle = require('../../chatRuntime/cliLifecycle') as typeof import('../../chatRuntime/cliLifecycle');
const chat = require('../../chatRuntime/chatSession') as typeof import('../../chatRuntime/chatSession');
const events = require('../../chatRuntime/cliEventHandlers') as typeof import('../../chatRuntime/cliEventHandlers');
const healing = require('../../chatRuntime/selfHealing') as typeof import('../../chatRuntime/selfHealing');
const webview = require('../../chatRuntime/webviewMessages') as typeof import('../../chatRuntime/webviewMessages');
const main = require('../../remoteWorkspace/mainRuntime') as typeof import('../../remoteWorkspace/mainRuntime');
const host = require('../mainHost') as typeof import('../mainHost');
const { StreamJsonCliAdapter } = require('../../chat/cli/cliAdapter') as typeof import('../../chat/cli/cliAdapter');

test('main and parallel queue successes sync without VS Code popups; other outcomes still notify',async t=>{
    const win=require('vscode').window;
    const {showInformationMessage,showWarningMessage}=win;
    t.after(()=>Object.assign(win,{showInformationMessage,showWarningMessage}));
    const info=t.mock.fn(),warnings=t.mock.fn(),flush=t.mock.fn();
    win.showInformationMessage=info;win.showWarningMessage=warnings;
    t.after(registerQueueAuthority({allowed:()=>true,confirm:async()=>{},flush}));
    const queue={} as ChatQueue;
    const event={itemId:'item',executionId:'run',occurredAt:Date.now()};
    for (const conversationId of ['main','parallel']) {
        const link=new QueueLink({data:{conversationId,cwd:'/fixture'}} as RemoteRuntime);
        link.committed(queue,{...event,status:'succeeded'});
    }
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(flush.mock.callCount(),2);
    assert.equal(info.mock.callCount(),0);assert.equal(warnings.mock.callCount(),0);
    const link=new QueueLink(main.mainRemoteRuntime);
    for (const status of ['failed','unknown','cancelled'] as const) link.committed(queue,{...event,status});
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(flush.mock.callCount(),5);
    assert.equal(info.mock.callCount(),1);assert.equal(warnings.mock.callCount(),2);
});

test('real CLI text provenance: progress and result survive mixed inline thinking, echoes and diagnostic fallback',t=>{
    const {adapter}=controlledCli(StreamJsonCliAdapter);
    t.after(()=>adapter.dispose());
    const records=[
        {type:'message_start',message:{id:'start',role:'assistant'}},
        {type:'content_block_start',index:0,content_block:{type:'thinking',thinking:'not visible'}},
        {type:'content_block_stop',index:0},
        {type:'content_block_start',index:1,content_block:{type:'text',text:'first'}},
        {type:'content_block_delta',index:1,delta:{type:'text_delta',text:' update'}},
        {type:'content_block_stop',index:1},{type:'message_stop'},
        {type:'assistant',message:{id:'start',content:[{type:'text',text:'first update'}]}},
        {type:'user',message:{content:[{type:'text',text:'echo'}]}},
        {type:'diagnostic',text:'no newline'},
        {type:'assistant',message:{id:'next',content:[{type:'text',text:'<think>private</think>second update'}]}},
        {type:'assistant',message:{id:'finish',content:[{type:'text',text:'done'}]}},
        {type:'result',result:'done',is_error:false}
    ];
    const events=adapter.parseOutput({source:'stdout',text:records.map(r=>JSON.stringify(r)).join('\n')+'\n',receivedAt:1});
    const answers=new TaskReplies();
    answers.track({id:'current',role:'assistant',createdAt:1,segments:events.flatMap(e=>e.type==='segments'?e.segments:[])});
    assert.deepEqual(answers.finish('succeeded'),{replies:['first update','second update'],result:'done',truncated:false});
});

for (const mode of ['display','empty','dedup','usage','stream','wrapper','hidden','nested','stderr','diagnostic','wrongTurn','wrongObject','cancel'] as const) {
    test(`R07: parsed ${mode} carries only the admitted final answer`,async t=>{
        const {adapter}=controlledCli(StreamJsonCliAdapter);t.after(()=>adapter.dispose());
        const turn=Symbol('physical');await adapter.sendUserMessage('fixture',undefined,turn);
        const parse=(...records:object[])=>adapter.parseOutput({source:'stdout',receivedAt:1,text:records.map(r=>JSON.stringify(r)).join('\n')+'\n'});
        const assistant=(id:string,text:string,stop_reason?:string)=>({type:'assistant',message:{id,role:'assistant',stop_reason,content:[{type:'text',text}]}});
        const ok=mode==='diagnostic'||mode==='stderr';
        const parsed=parse(assistant('start','progress'));
        if(mode==='nested') parsed.push(...parse({...assistant('sub','ignore','end_turn'),parent_tool_use_id:'child'}));
        if(mode==='hidden') parsed.push(...parse({type:'assistant',message:{id:'hidden',content:[{type:'tool_use',name:'Agent',id:'child',input:{}}]}}));
        if(mode==='diagnostic')parsed.push(...parse({type:'diagnostic',text:'ignore\n'}));
        if(mode==='stderr')parsed.push(...adapter.parseOutput({source:'stderr',receivedAt:2,text:'ignore\n'}));
        if(['stream','wrapper','wrongTurn','wrongObject','cancel'].includes(mode)) {
            parsed.push(...parse({type:'assistant',message:{id:'tools',stop_reason:'tool_use',content:[{type:'tool_use',name:'Read',id:'call',input:{}}]}},
                {type:'user',message:{content:[{type:'tool_result',tool_use_id:'call',content:'ignore'}]}},
                {type:'message_start',message:{id:'final',role:'assistant'}},
                {type:'content_block_start',index:0,content_block:{type:'text',text:'fi'}},
                {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'nal'}},
                {type:'content_block_stop',index:0}));
            if(mode!=='wrapper')parsed.push(...parse({type:'message_delta',delta:{stop_reason:'end_turn'}}));
            parsed.push(...parse({type:'message_stop'},assistant('final','final',mode==='wrapper'?'end_turn':undefined)));
        }
        const [end]=parse({type:'result',is_error:ok?false:true,
            result:mode==='dedup'||ok?'progress':mode==='empty'||mode==='usage'?undefined:'ignore',
            usage:mode==='usage'?{input_tokens:1,output_tokens:1}:undefined});
        assert.ok((end.type==='done'||end.type==='segments') && end.turnFinished && end.turnResult?.reply);
        assert.equal(end.turnResult.reply.turn,turn);assert.ok(!JSON.stringify(end.turnResult).includes('reply'));
        if(mode==='empty'||mode==='dedup')assert.equal(end.type,'done');
        const row={role:'assistant' as const,id:'row',createdAt:1,segments:[...parsed,end].flatMap(e=>e.type==='segments'?e.segments:[])};
        const answers=new TaskReplies();answers.track(row,turn);
        answers.observe(mode==='wrongObject'?{...row}:row,mode==='wrongTurn'?Symbol():turn,ok?'succeeded':'failed',end.turnResult.reply);
        row.segments.push({kind:'text',text:'late'});
        const result=answers.finish(mode==='cancel'?'cancelled':ok?'succeeded':'failed');
        assert.equal(result.result,ok?'progress':mode==='stream'||mode==='wrapper'?'final':'');
        assert.doesNotMatch(JSON.stringify(result),/ignore/);
        if(mode!=='wrongTurn' && mode!=='wrongObject')assert.doesNotMatch(JSON.stringify(result),/late/);
        if(!ok)assert.equal(result.replies[0],'progress');else assert.deepEqual(result.replies,[]);
        assert.equal(answers.finish('succeeded').result,'');
    });
}

/** Wait for an observable, bounded host transition rather than assuming a sleep proves a successful send. */
async function until(done:()=>boolean) { const end=Date.now()+3000; while (!done()) { if(Date.now()>end) assert.fail('Timed out waiting for queue state'); await delay(10); } }

/** The batch keeps submitted positions even as the actionable FIFO advances. */
function expectDesktopBatch(view: QueueView, ids: string[], titles: string[], states: string[]) {
    const completed = states.filter(state=>state==='succeeded').length;
    const {batch} = view;
    assert.ok(batch, `missing ${completed}/${ids.length} desktop batch: ${view.items.length} actionable rows remain`);
    assert.equal(batch.id, ids[0]);
    assert.deepEqual([batch.completed,batch.total,batch.phase], [completed,ids.length,completed===ids.length?'complete':'active']);
    assert.deepEqual(batch.rows.map(r=>[r.itemId,r.number,r.state,r.title]),
        ids.map((id,i)=>[id,i+1,states[i],titles[i]]));
}

test('offline main: A, edited B with frozen attachments, and attachment-only C reach stdin once', async t => {
    const dir=await mkdtemp(join(tmpdir(),'queue-main-test-')), replies:QueueMessage[]=[];
    const png=join(dir,'draft.png'), note=join(dir,'selection.txt'), final=join(dir,'approved.txt');
    await writeFile(png,'frozen screenshot'); await writeFile(note,'source text'); await writeFile(final,'approved file');
    let snapshot!:QueueView;
    runtime.setExtensionContext({storageUri:{fsPath:dir,toString:()=>dir},workspaceState:{get:()=>undefined,update:async()=>{}}} as never);
    let renderer = {};
    runtime.setChatViewHost({getRemoteOfficeTarget:()=>renderer,postMessage:async (m:QueueMessage)=>{
        replies.push(m);if(m.type==='queue/snapshot'&&m.snapshot)snapshot=m.snapshot;return true;
    }} as never);
    chat.configureChatSession({getModelLabelForRoute:()=>''} as never);
    const {adapter,writes,inputs} = controlledCli(StreamJsonCliAdapter);
    t.mock.method(lifecycle,'ensureChatCliStarted',async()=>{route.routes.normal.adapter ??= adapter;});
    lifecycle.configureCliLifecycle({getActiveAssistantId:()=>undefined,finishActiveAssistantMessage:async()=>{}} as never);
    webview.configureWebviewMessages({clearHttpExpectation(){},cancelPendingResend:healing.cancelPendingResend,cancelAutoContinue(){}} as never);
    route.routes.normal.adapter=adapter as never;
    events.configureCliEventHandlers({recoveryController:healing.requestRecoveryController,showChatToast:async()=>{}});
    t.after(async()=>{await host.closeMainQueue();healing.cancelPendingResend('test');await chat.flushPersistedChatSession();runtime.setExtensionContext(undefined); runtime.setChatViewHost(undefined); await rm(dir,{recursive:true,force:true});});
    const workspace = require('vscode').workspace;
    // Keep private queue attachments outside the project, just like VS Code workspaceStorage.
    workspaceStub.workspaceFolderFsPath=await mkdtemp(join(dir,'project-'));
    workspace.isTrusted=true;
    t.after(()=>{delete workspace.isTrusted;workspaceStub.workspaceFolderFsPath=undefined;});
    const send=webview.handleChatWebviewMessage;
    // Looking up an expired panel before the first queue/read must not acquire a writer.
    const cold = {type:'queue/result' as const,requestId:'cold',queueId:'0'.repeat(64),batchId:'old',itemId:'old'};
    assert.equal(host.mainQueueVersion(),undefined);
    await send(cold);
    assert.deepEqual(replies.at(-1),{...cold,type:'queue/resultDetail',detail:null});
    assert.equal(host.mainQueueVersion(),undefined);assert.equal(writes.length,0);
    await send({type:'queue/read'}); const queueId=snapshot.queueId;
    const submit=(id:string,text:string,attachments?:ChatComposerAttachment[])=>send({type:'queue/submit',queueId,submissionId:id,text,draftRevision:3,attachments});
    // Exercise the real direct-send command path before a queued turn; only an exact CLI result releases it.
    const result={type:'done',turnFinished:true,turnResult:{isError:false}} as const;
    await main.mainRemoteRuntime.sendRemote('legacy first','fixture-command-legacy',()=>true);
    await submit('after-legacy','after legacy');
    assert.deepEqual(writes,['legacy first']);
    await events.handleParsedCliEvent(result,'normal',healing.getRecoveryAdapterIdentity(adapter)!);
    assert.equal(main.mainRemoteRuntime.remoteOutcome?.status,'succeeded');
    main.mainRemoteRuntime.acknowledgeRemote('fixture-command-legacy');
    await until(()=>writes.length===2);
    assert.deepEqual(writes,['legacy first','after legacy']);
    await chat.appendAssistantSegments([
        {kind:'markdown',text:'checking the fixture'},
        {kind:'tool',id:'read-first',tool:{name:'Read',status:'success'}},
        {kind:'markdown',text:'private',thinking:{text:'private',complete:true}},
        {kind:'markdown',text:'second update\n\n> 💭 omitted\n> omitted too\n'},
        {kind:'tool',id:'read-second',tool:{name:'Read',status:'success'}},
        {kind:'markdown',text:'<think>excluded</think>final queue reply'}
    ],false);
    await events.handleParsedCliEvent(result,'normal',healing.getRecoveryAdapterIdentity(adapter)!);
    await until(()=>snapshot.items.length===0);
    const previousVersion=snapshot.version;
    await send({type:'queue/history',requestId:'history-read'});
    const history = replies.at(-1);
    assert.ok(history?.type==='queue/historyPage' && history.page);
    assert.deepEqual(history.page.items.map(i=>[i.task,i.result,i.area,i.status]),[['after legacy','final queue reply','main','succeeded']]);
    assert.deepEqual(history.page.items[0].replies,['checking the fixture','second update']);
    assert.doesNotMatch(JSON.stringify(history.page),/private|omitted|excluded/);
    assert.equal(snapshot.version,previousVersion);
    assert.equal(writes.length,2);

    await t.test('T07/T08: main details are read-only and cannot follow a replaced renderer',async t=>{
        const batch=snapshot.batch!;
        assert.equal(batch.phase,'complete');assert.equal(batch.rows[0].canReadDetail,true);
        const request={type:'queue/result' as const,requestId:'original-result',queueId,batchId:batch.id,itemId:batch.rows[0].itemId};
        const before=replies.length;
        await send(request);
        assert.deepEqual(replies.slice(before),[{...request,type:'queue/resultDetail',
            detail:{task:'after legacy',result:'final queue reply',truncated:false}}]);
        for (const patch of [{queueId:'a'.repeat(64)},{batchId:'wrong-batch'},{itemId:'wrong-item'}]) {
            const stale={...request,...patch};
            await send(stale);
            assert.deepEqual(replies.at(-1),{...stale,type:'queue/resultDetail',detail:null});
        }
        const afterReads=replies.length;
        for (const patch of [{path:'foreign'},{executionId:'other'},{completedAt:1},{requestId:''},{itemId:1}]) {
            await send({...request,...patch} as never);
        }
        assert.equal(replies.length,afterReads);
        const files=require('../history') as typeof import('../history');
        const read=files.readHistoryItem;
        const swapped=t.mock.method(files,'readHistoryItem',async (...args:Parameters<typeof read>)=>{
            const detail=await read(...args);
            assert.ok(detail);renderer={};return detail;
        });
        try {
            await send({...request,requestId:'old-renderer'});
            assert.equal(swapped.mock.callCount(),1);
        } finally {swapped.mock.restore();}
        assert.equal(replies.length,afterReads);
        assert.equal(host.mainQueueVersion(),previousVersion);
        assert.equal(writes.length,2);
    });

    // The main queue is a process singleton. Run this timeline after the legacy turn
    // drains, using fresh submission IDs and the same real adapter as the cases below.
    const start = writes.length;
    const answers = ['A','B','C','D'].map(key=>`${key} ${'synthetic '.repeat(24)}${key}-end`);
    const completeTurn = async (index:number) => {
        const owner = healing.getRecoveryAdapterIdentity(adapter);
        assert.ok(owner);
        await chat.appendAssistantSegments([{kind:'markdown',text:answers[index]}],false);
        await events.handleParsedCliEvent(result,'normal',owner);
    };
    const running = (text:string) => snapshot.items.some(i=>i.state==='running' && i.text===text);
    await submit('batch-a','A'); await until(()=>running('A'));
    const direct = snapshot;
    await submit('batch-b','B'); await submit('batch-c','C');
    const queued = snapshot;
    const ids = queued.items.map(i=>i.itemId);
    assert.equal(ids.length,3); assert.equal(ids[0],direct.items[0].itemId);
    assert.deepEqual(writes.slice(start),['A']);
    await completeTurn(0); await until(()=>running('B'));
    const afterA = snapshot;
    assert.deepEqual(afterA.items.map(i=>i.itemId),ids.slice(1));
    await completeTurn(1); await until(()=>running('C'));
    const afterB = snapshot;
    assert.deepEqual(afterB.items.map(i=>i.itemId),ids.slice(2));
    await completeTurn(2); await until(()=>snapshot.items.length===0);
    const idle = snapshot;
    assert.equal(idle.paused,null); assert.equal(host.mainQueueHasPending(),false);
    assert.deepEqual(writes.slice(start),['A','B','C']);
    await t.test('T06/T10: each idle row reads its own full reply without stdin, claims or model locks',async()=>{
        const version=idle.version, q=await host.boundMainQueue();
        assert.equal(q.hasWork(),false);
        for (const i of [2,0,1]) {
            const row=idle.batch!.rows[i];
            assert.ok(row.previewTruncated && row.canReadDetail && answers[i].startsWith(row.resultPreview!));
            assert.ok(!JSON.stringify(idle).includes(answers[i]));
            const target={queueId,batchId:idle.batch!.id,itemId:row.itemId,requestId:`idle-${i}`};
            await send({type:'queue/result',...target});
            const reply=replies.at(-1);
            assert.ok(reply?.type==='queue/resultDetail' && reply.requestId===target.requestId
                && reply.detail?.result===answers[i] && reply.detail.task===['A','B','C'][i]);
        }
        let saved=0;
        await q.changeChatModel(version,()=>true,async check=>{check();saved++;});
        assert.equal(saved,1);assert.equal(q.version,version);assert.equal(await q.claim(),undefined);
        assert.equal(writes.length-start,3);assert.deepEqual(snapshot,idle);
    });
    // A failed preparation must not publish D or clear the completed batch.
    const rejectedAt = replies.length;
    await submit('batch-d','D',[{path:join(dir,'absent.png')}]);
    assert.ok(replies.slice(rejectedAt).some(r=>r.type==='queue/receipt' && r.submissionId==='batch-d' && !r.accepted));
    await send({type:'queue/read'});
    const refused = snapshot;
    assert.deepEqual(refused,idle);
    await submit('batch-c','C');
    assert.deepEqual(snapshot,idle);
    assert.deepEqual(writes.slice(start),['A','B','C']);
    const acceptedAt = replies.length;
    await submit('batch-d','D'); await until(()=>running('D'));
    const next = snapshot;
    assert.ok(replies.slice(acceptedAt).some(r=>r.type==='queue/receipt' && r.submissionId==='batch-d' && r.accepted && r.kind==='saved'));
    assert.equal(next.items.length,1); assert.ok(!ids.includes(next.items[0].itemId));
    await completeTurn(3); await until(()=>snapshot.items.length===0);
    const single = snapshot;
    assert.deepEqual(writes.slice(start),['A','B','C','D']);
    assert.equal(inputs.length-start,4);
    const oldTarget={type:'queue/result' as const,queueId,batchId:idle.batch!.id,itemId:ids[0],requestId:'after-replacement'};
    await send(oldTarget);
    assert.deepEqual(replies.at(-1),{...oldTarget,type:'queue/resultDetail',detail:null});
    await submit('batch-d','D');
    assert.deepEqual(snapshot,single);
    assert.equal(inputs.length-start,4);
    t.diagnostic(`Q06 main batchStdin=${inputs.length-start} detail=0 refused=0 duplicate=0`);

    // Keep the original FIFO, attachment, stop and recovery assertions independent
    // of the new display expectations, even on a host without a batch projection.
    const verifyTimeline = async () => {
        const titles=['A','B','C'];
        await t.test('T01: direct A and both waiters share the desktop batch',()=>{
            expectDesktopBatch(direct,ids.slice(0,1),['A'],['running']);
            expectDesktopBatch(queued,ids,titles,['running','waiting','waiting']);
        });
        await t.test('T01: completed rows remain visible while the actionable FIFO advances',()=>{
            expectDesktopBatch(afterA,ids,titles,['succeeded','running','waiting']);
            expectDesktopBatch(afterB,ids,titles,['succeeded','succeeded','running']);
        });
        await t.test('T03: idle and rejected D retain 3/3 even with no actionable rows',()=>{
            for (const view of [idle,refused]) expectDesktopBatch(view,ids,titles,['succeeded','succeeded','succeeded']);
        });
        await t.test('T01: accepted D alone starts at #1 and stays visible at 1/1',()=>{
            const [d]=next.items;
            expectDesktopBatch(next,[d.itemId],['D'],['running']);
            expectDesktopBatch(single,[d.itemId],['D'],['succeeded']);
        });
    };

    await t.test('R06: completed ordinary receipt is read-only and scoped to the originating renderer',async sub=>{
        const q=await host.boundMainQueue(),before=q.snapshot(),n=inputs.length;
        const query={type:'queue/submissionStatus' as const,queueId,submissionId:'batch-a',draftRevision:3,requestId:'lookup-a'};
        const claim=sub.mock.method(q,'claim'),enqueue=sub.mock.method(q,'submit');
        const count=replies.length;
        await send(query);
        assert.deepEqual(replies.slice(count),[{...query,type:'queue/submissionState',state:'saved',version:q.version}]);
        await send({...query,draftRevision:2});await send({...query,queueId:'other'});
        await send({...query,text:'sample'} as never);await send({...query,executionId:'untrusted'} as never);
        const old=renderer;renderer={};await send(query);renderer=old;
        assert.equal(replies.length,count+1);assert.deepEqual(q.snapshot(),before);
        assert.equal(claim.mock.callCount()+enqueue.mock.callCount(),0);assert.equal(inputs.length,n);
    });
    // A workflow breaker must not keep the lease forever or let a successful CLI result dispatch the next row.
    const { AutoContinueScheduler } = require('../../llsTask/autoContinue') as typeof import('../../llsTask/autoContinue');
    const { LlsTaskService } = require('../../llsTask/service') as typeof import('../../llsTask/service');
    const service = new LlsTaskService({ getResolvedUiLanguage: () => 'en' } as never);
    const scheduler = new AutoContinueScheduler(service);
    runtime.setLlsTaskService(service);
    const win = require('vscode').window;
    const warn = win.showWarningMessage;
    win.showWarningMessage = async () => undefined;
    t.after(() => { win.showWarningMessage = warn; scheduler.disposeAll(); service.dispose(); runtime.setLlsTaskService(undefined); });
    await submit('workflow','workflow');
    await submit('held','held');
    service.createWorkflow({ tasks: [{ id: 'actual', status: 'in_progress' }] });
    for (let i = 0; i < 4; i++) scheduler.schedule();
    assert.equal(AutoContinueScheduler.isPausedForNoProgress(), true);
    await events.handleParsedCliEvent(result,'normal',healing.getRecoveryAdapterIdentity(adapter)!);
    await until(() => snapshot.paused === 'failed');
    assert.deepEqual(snapshot.items.map(i => i.state), ['waiting','failed']);
    assert.equal(writes.at(-1), 'workflow');
    assert.equal(service.hasActiveWorkflow(), true);
    await send({type:'queue/resume',queueId,version:snapshot.version});
    await until(() => writes.at(-1) === 'held');
    assert.equal(AutoContinueScheduler.isPausedForNoProgress(), false);
    service.updateTaskStatuses([{ taskId: 'actual', status: 'completed' }]);
    await events.handleParsedCliEvent(result,'normal',healing.getRecoveryAdapterIdentity(adapter)!);
    await until(() => !snapshot.items.some(i => i.state === 'running'));
    const failed = snapshot.items.find(i => i.state === 'failed')!;
    await send({type:'queue/edit',queueId,itemId:failed.itemId,revision:failed.revision,action:'remove'});
    await until(() => snapshot.items.length === 0);
    const prior = writes.splice(0); inputs.splice(0);
    await submit('a','A'); assert.deepEqual(writes,['A']);
    assert.deepEqual(snapshot.items.map(i=>i.sequence),[1],'a new batch starts at one in the same queue');
    const ownerA=healing.getRecoveryAdapterIdentity(adapter)!;
    const pathPrompt = '/Users/fixture/test-1/example.png再看下这个';
    await submit('b','B',[{path:png},{path:note,selectedText:'unsaved selection',startLine:3,endLine:3}]);
    await submit('c','',[{path:png}]);
    await unlink(png); await writeFile(note,'changed source text');
    assert.ok(replies.some(r=>r.type==='queue/receipt' && r.submissionId==='c' && r.accepted));
    assert.equal(snapshot.items.find(i=>i.text==='' && i.attachments?.length===1)?.state,'waiting');
    assert.deepEqual(snapshot.items.map(i=>i.sequence),[1,2,3]);
    const b=snapshot.items.find(i=>i.text==='B')!;
    assert.ok(b.attachments?.[0].image);
    assert.ok(!JSON.stringify(b).includes(dir));
    await send({type:'queue/edit',queueId,itemId:b.itemId,revision:b.revision,action:'begin'});
    await submit('file','do not strip',[{path:png}]);
    assert.ok(replies.some(r=>r.type==='queue/receipt' && r.submissionId==='file' && !r.accepted));
    await submit('command','/compact keep the key details');
    assert.ok(replies.some(r=>r.type==='queue/receipt' && r.submissionId==='command' && !r.accepted));
    assert.equal(snapshot.items.length,3);
    await assert.rejects(main.mainRemoteRuntime.sendRemote!('remote','remote-id',()=>true),/UNRESOLVED_TASK/);
    await events.handleParsedCliEvent({type:'done'},'normal',ownerA); assert.deepEqual(writes,['A']);
    await events.handleParsedCliEvent(result,'normal',ownerA);
    await until(()=>!snapshot.items.some(i=>i.text==='A'));
    assert.deepEqual(snapshot.items.map(i=>i.sequence),[1,2]);
    assert.equal(snapshot.items[0].itemId,b.itemId);
    route.pendingAskUserRequests.set('q',{} as never);
    const target={queueId,itemId:b.itemId,revision:snapshot.items[0].revision};
    await send({type:'queue/edit',...target,action:'save',text:'/compact'});
    assert.equal(snapshot.items[0].state,'editing');
    await send({type:'queue/edit',...target,action:'save',text:'B edited',attachments:[{resourceId:b.attachments![1].resourceId},{path:final}]});
    await unlink(final);
    await delay(160); assert.deepEqual(writes,['A']);route.pendingAskUserRequests.delete('q');
    await until(()=>writes.length===2); const ownerB=healing.getRecoveryAdapterIdentity(adapter)!;
    assert.notEqual(ownerB.turnId,ownerA.turnId);
    await events.handleParsedCliEvent(result,'normal',ownerA); await delay(160); assert.equal(writes.length,2);
    assert.match(writes[1],/\n\nB edited$/);
    const encode = (s:string) => Buffer.from(s).toString('base64');
    assert.deepEqual(inputs[1].files,['unsaved selection','approved file'].map(encode));
    await events.handleParsedCliEvent(result,'normal',ownerB); await until(()=>writes.length===3);
    assert.deepEqual(inputs[2].files,[encode('frozen screenshot')]);
    assert.match(writes[2],/^@[^\n]+$/);
    // stdin precedes the durable written checkpoint and its UI publication. Wait for both.
    await until(()=>snapshot.batch?.rows[2]?.state==='running');
    assert.deepEqual(snapshot.batch?.rows.map(r=>[r.number,r.state,r.attachmentCount]),
        [[1,'succeeded',0],[2,'succeeded',2],[3,'running',1]]);
    t.diagnostic(`Q06 main attachmentStdin=${inputs.length} files=${inputs.map(i=>i.files.length).join(',')}`);
    // Hold the real stop path open. A message sent during exit must follow the existing waiter.
    let release!:()=>void, entered!:()=>void, stops=0;
    const stopping=new Promise<void>(resolve=>{entered=resolve;}), exit=new Promise<void>(resolve=>{release=resolve;});
    route.routes.normal.process={isRunning:()=>true,stop:async()=>{stops++;entered();await exit;}} as never;
    await submit('d',pathPrompt);
    const clicked={type:'user/cancel' as const,queueItemId:snapshot.items[0].itemId};
    const stop=send(clicked);await stopping;
    await submit('e','E');await delay(175);
    assert.equal(writes.length,3);assert.equal(snapshot.paused,null);
    release();await stop;
    await until(()=>writes.length===4);assert.equal(writes[3],pathPrompt);
    assert.deepEqual(snapshot.items.map(i=>i.sequence),[1,2]);
    await send(clicked);assert.equal(stops,1,'stale stop must not target the successor');
    await events.handleParsedCliEvent(result,'normal',healing.getRecoveryAdapterIdentity(adapter)!);
    await until(()=>writes.length===5);assert.equal(writes[4],'E');
    // With no waiters the first new submission goes through without pressing Resume.
    await send({type:'user/cancel'});
    assert.equal(snapshot.items.length,0);assert.equal(snapshot.paused,null);
    await submit('f','F');assert.equal(writes[5],'F');
    // The mobile live stop has the same result, but cannot lift a deliberate pause.
    await submit('g','G');await send({type:'queue/pause',queueId,version:snapshot.version});
    const ctx:import('../remote').RemoteQueueContext={account:'a'.repeat(64),binding:'b'.repeat(64),editor:'mobile',current:()=>true,
        liveGrant:()=>true,trackEdit(){},endEdit(){},runAfterReply:fn=>fn()};
    const intent={op:'stop' as const,queueId,queueVersion:snapshot.version,runId:route.mainComposerRunID()};
    await host.receiveMainRemoteQueue(intent,ctx);
    await until(()=>!snapshot.items.some(i=>i.state==='running'));
    assert.equal(snapshot.paused,'manual');assert.equal(writes.length,6);
    assert.deepEqual(snapshot.items.map(i=>i.state),['waiting']);
    await send({type:'queue/resume',queueId,version:snapshot.version});await until(()=>writes.length===7);
    assert.equal(writes[6],'G');await assert.rejects(host.receiveMainRemoteQueue(intent,ctx),/STALE_TARGET|QUEUE_CONFLICT/);
    await submit('h','H');
    await host.receiveMainRemoteQueue({...intent,queueVersion:snapshot.version,runId:route.mainComposerRunID()},ctx);
    await until(()=>writes.length===8);assert.equal(writes[7],'H');assert.equal(stops,4);
    await events.handleParsedCliEvent(result,'normal',healing.getRecoveryAdapterIdentity(adapter)!);
    await until(()=>snapshot.items.length===0);assert.equal(snapshot.paused,null);
    // A failed stop is not a successful cancellation. Even an eventual success cannot clear its hold.
    await submit('i','I');await submit('j','J');
    route.routes.normal.process={isRunning:()=>true,stop:async()=>{throw Error('exit not confirmed');}} as never;
    await assert.rejects(send({type:'user/cancel',queueItemId:snapshot.items[0].itemId}),/exit not confirmed/);
    assert.equal(snapshot.paused,'stopped');assert.equal(writes.length,9);
    await events.handleParsedCliEvent(result,'normal',healing.getRecoveryAdapterIdentity(adapter)!);
    await until(()=>!snapshot.items.some(i=>i.state==='running'));
    assert.equal(writes.length,9);assert.equal(snapshot.items[0].state,'waiting');
    const visible=chat.chatSessionState.messages.filter(i=>i.role==='user');
    assert.deepEqual(visible.map(i=>i.text),[...prior,'A','B edited','',...writes.slice(3)]);
    assert.ok(visible.slice(prior.length+1,prior.length+3).every(row=>row.privateAttachmentPrompt && !JSON.stringify(row).includes('.attachments')));
    assert.equal(await readFile(join(dir,'selection.txt'),'utf8'),'changed source text');
    await verifyTimeline();
    // An active workflow can retain the written task between CLI turns, even with no live composer token.
    const registry=require('../../remoteWorkspace/registry') as typeof import('../../remoteWorkspace/registry');
    t.after(registry.registerQueueDirectoryOwner(r=>r===main.mainRemoteRuntime ? ctx.binding : undefined));
    const phone={...ctx,unified:true,forceAllowed:()=>true,desktopSecrets:async()=>[]};
    await send({type:'queue/edit',action:'remove',queueId,itemId:snapshot.items[0].itemId,revision:snapshot.items[0].revision});
    await send({type:'queue/resume',queueId,version:snapshot.version});
    await until(()=>!snapshot.paused && !snapshot.items.length);
    await submit('force-a','first');await submit('force-b','second');
    const priorWrites=writes.length;
    let exits=0,unlock!:()=>void,signal!:()=>void;
    const enteredStop=new Promise<void>(resolve=>{signal=resolve;}),gate=new Promise<void>(resolve=>{unlock=resolve;});
    route.routes.normal.process={isRunning:()=>true,stop:async()=>{exits++;signal();await gate;}} as never;
    const read=async()=> (await host.receiveMainRemoteQueue({op:'read'},phone)).snapshot!;
    assert.equal((await read()).items[0].forceId,undefined);
    route.resetAllRouteBusy();
    const workflow=t.mock.method(service,'hasActiveWorkflow',()=>true);
    const stranded=await read(),first=stranded.items[0];
    assert.ok(!stranded.runId && !first.canStopItem && first.forceId);
    const request={op:'forceNext' as const,queueId,queueVersion:stranded.version,itemId:first.itemId,itemRevision:first.revision,forceId:first.forceId};
    await assert.rejects(host.receiveMainRemoteQueue({...request,forceId:'0'.repeat(64)},phone),/STALE_TARGET/);
    const held=host.receiveMainRemoteQueue(request,phone);
    await Promise.race([enteredStop,held.then(()=>assert.fail('missing process stop'))]);
    assert.equal(exits,1);assert.equal(writes.length,priorWrites);
    await assert.rejects(host.receiveMainRemoteQueue(request,phone));
    workflow.mock.restore();unlock();await held;await until(()=>writes.length===priorWrites+1);
    assert.deepEqual(writes.slice(-2),['first','second']);assert.equal(snapshot.paused,null);
    await assert.rejects(host.receiveMainRemoteQueue(request,phone));assert.equal(exits,1);
    await events.handleParsedCliEvent(result,'normal',healing.getRecoveryAdapterIdentity(adapter)!);await until(()=>!snapshot.items.length);
    // An error ends the physical turn but can leave its manual retry blocking the next queue claim.
    await submit('failed-a','before');await submit('failed-b','after');
    const errorOwner=healing.getRecoveryAdapterIdentity(adapter)!, count=writes.length;
    healing.requestRecoveryController.stopAutomaticRetry(errorOwner,{stage:'compaction',code:'dedicated_compaction_failed'});
    await events.handleParsedCliEvent({type:'done',turnFinished:true,turnResult:{isError:true}},'normal',errorOwner);
    await until(()=>snapshot.paused==='failed');
    const afterError=await read(), failedRow=afterError.items.find(i=>i.state==='failed')!;
    assert.ok(!afterError.runId && healing.requestRecoveryController.hasPendingRecovery());
    assert.ok(failedRow.forceId,'terminal retry needs its own stop capability');
    const end={op:'forceNext' as const,queueId,queueVersion:afterError.version,itemId:failedRow.itemId,itemRevision:failedRow.revision,forceId:failedRow.forceId};
    await assert.rejects(host.receiveMainRemoteQueue({...end,forceId:'0'.repeat(64)},phone));
    assert.equal(writes.length,count);assert.ok(healing.requestRecoveryController.hasPendingRecovery());
    await host.receiveMainRemoteQueue(end,phone);await until(()=>writes.length===count+1);
    assert.equal(exits,1,'a failed retry is not a process stop');
    assert.deepEqual(writes.slice(-2),['before','after']);assert.equal(snapshot.paused,null);
    assert.equal(snapshot.items.find(i=>i.itemId===failedRow.itemId)?.state,'failed');
    await assert.rejects(host.receiveMainRemoteQueue(end,phone));assert.equal(exits,1);
    await events.handleParsedCliEvent(result,'normal',healing.getRecoveryAdapterIdentity(adapter)!);
    await until(()=>!snapshot.items.some(i=>i.state==='running'));
});
