/** Q03: isolated desktop result lookup. No real workspaces, CLI, model calls, or logged payloads. */
import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import fs = require('node:fs/promises');
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
import {ChatQueue} from '../queue';
import {QueueStore} from '../store';
import {TaskReplies} from '../taskReplies';
import {projectBatch} from '../batch';
import * as history from '../history';
import type {Dispatch} from '../model';

const stub=installVscodeStub({values:{}});
const workspace=require('vscode').workspace;
const {captureHistory, readQueueResult}=require('../historyHost') as typeof import('../historyHost');

async function fixture(t: TestContext) {
    const root=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'queue-detail-')));
    const project=join(root,'project'), sibling=join(root,'other');
    await Promise.all([fs.mkdir(project),fs.mkdir(sibling)]);
    stub.workspaceFolderFsPath=project;
    workspace.isTrusted=true;
    const queues:ChatQueue[]=[], writes:string[]=[];
    t.after(async()=>{
        try { for (const q of queues) await q.close(); }
        finally {
            delete workspace.isTrusted;
            stub.workspaceFolderFsPath=undefined;
            await fs.rm(root,{recursive:true,force:true});
        }
    });
    const open=async (conversationId='main', capture=()=>captureHistory(project,'main'),desktopBinding?:()=>string|undefined)=>{
        const q=await ChatQueue.open(root,{workspaceId:'fixture',conversationId,generation:'one'}, {
            isCurrent:()=>true,canWrite:()=>true,captureHistory:capture,desktopBinding,finalReply:()=> 'unrelated last answer'
        });
        queues.push(q);
        return q;
    };
    const write=async (q:ChatQueue, d:Dispatch|undefined)=>{
        assert.ok(d);
        assert.ok(await q.write(d,grant=>{writes.push(grant.itemId);return {runId:grant.executionId};}));
        return d;
    };
    const start=async(q:ChatQueue,text='same title')=>write(q,(await q.submit(randomUUID(),text)).dispatch);
    const answer=(q:ChatQueue,d:Dispatch,text:string)=>q.trackAssistant(d.executionId,
        {id:randomUUID(),role:'assistant',createdAt:1,segments:[{kind:'markdown',text}]});
    const target=(q:ChatQueue,d:Dispatch)=>({queueId:q.id,batchId:q.snapshot().displayBatch!.id,itemId:d.itemId});
    const lookup=(q:ChatQueue,d:Dispatch)=>readQueueResult(q,target(q,d),()=>project,()=>true);
    const dir=join(project,'.LLSOAI','task-history');
    return {root,project,sibling,dir,writes,open,write,start,answer,target,lookup};
}

test('WAP recent results retain the newest 20 granted tasks across batches and a cold reopen without extending the desktop lookup',async t=>{
    const {parseRemoteQueueInput,remoteQueueOperation}=await import('../remote');
    const {readRemoteResults}=await import('../remoteResults');
    const f=await fixture(t),binding='b'.repeat(64),secret='synthetic-private-key';
    let grant=binding,allowed=true;
    const c:import('../remote').RemoteQueueContext={binding,account:'a'.repeat(64),editor:'web',current:()=>true,liveGrant:()=>true,
        recentResults:true,resultsAllowed:()=>allowed,desktopSecrets:async()=>[secret],runAfterReply(){assert.fail();},trackEdit(){assert.fail();},endEdit(){assert.fail();}};
    const open=()=>f.open('main',undefined,()=>grant);
    let q=await open();const queueId=q.id;
    const reader:Parameters<typeof readRemoteResults>[3]=(target,current)=>readQueueResult(q,target,()=>f.project,current);
    const list=parseRemoteQueueInput({op:'recentResults',queueId});
    const detail=(itemId:string)=>parseRemoteQueueInput({op:'recentDetail',queueId,itemId});
    const tasks:Dispatch[]=[];
    for(let n=0;n<22;n++){
        const d=await f.start(q,`same title ${secret}`);tasks.push(d);
        f.answer(q,d,`answer ${n} ${secret} /Users/demo/private.png`);
        await q.finish(d,'succeeded',d.executionId);
    }
    assert.equal(q.snapshot().priorResults?.length,20);
    const saved=tasks[2],oldTarget={queueId,batchId:saved.itemId,itemId:saved.itemId};
    await q.close();q=await open();
    const next=await f.start(q);const before=q.snapshot();
    assert.equal(await readQueueResult(q,oldTarget,()=>f.project,()=>true),null);
    const {snapshot}=await remoteQueueOperation(q,{op:'read'},c,async()=>assert.fail(),()=>undefined,()=>{});
    assert.equal(snapshot?.recentResultsAvailable,true);assert.equal(snapshot?.resultCount,undefined);
    assert.doesNotMatch(JSON.stringify(snapshot),/priorResults|answer|detailRef|executionId|rootKey|integrity/);
    const rows=(await readRemoteResults(q,list,c,async()=>assert.fail())).results!;
    assert.equal(rows.more,false);assert.deepEqual(rows.items.map(i=>i.itemId),tasks.slice(-20).reverse().map(t=>t.itemId));
    assert.ok(rows.items[0].summary?.startsWith('answer 21'));
    const value=(await readRemoteResults(q,detail(saved.itemId),c,reader)).resultDetail!;
    assert.ok(value.text.startsWith('answer 2 ') && value.task?.startsWith('same title'));
    assert.doesNotMatch(JSON.stringify([rows,value]),/synthetic-private|private.png|sha256|detailRef|executionId|rootKey|completedAt/);
    for (const id of [tasks[1].itemId,next.itemId])await assert.rejects(readRemoteResults(q,detail(id),c,reader),/NOT_FOUND/);
    await assert.rejects(readRemoteResults(q,{op:'resultDetail',queueId,itemId:saved.itemId},c,reader),/NOT_FOUND/);
    await assert.rejects(readRemoteResults(q,list,{...c,recentResults:false},reader),/STALE_TARGET/);
    for(const bad of [{...list,itemId:saved.itemId},{...list,limit:100},{...detail(saved.itemId),prior:true},{op:'recentDetail',queueId}])assert.throws(()=>parseRemoteQueueInput(bad));
    grant='c'.repeat(64);assert.deepEqual((await readRemoteResults(q,list,c,reader)).results?.items,[]);grant=binding;
    await assert.rejects(readRemoteResults(q,detail(saved.itemId),c,async(...args)=>{const d=await reader(...args);allowed=false;return d;}),/STALE_TARGET/);allowed=true;
    const ref=before.priorResults!.find(r=>r.itemId===saved.itemId)!.detailRef!;
    const file=join(f.dir,`${ref.completedAt}-${ref.executionId}.json`);
    const original=JSON.parse(await fs.readFile(file,'utf8'));original.result+='tampered';await fs.writeFile(file,JSON.stringify(original));
    await assert.rejects(readRemoteResults(q,detail(saved.itemId),c,reader),/NOT_FOUND/);
    assert.deepEqual(q.snapshot(),before);assert.equal(f.writes.length,23);
});

test('mobile results: one granted batch, paginated metadata, verified detail and no replay on stale reads',async t=>{
    const {parseRemoteQueueInput,remoteQueueOperation}=await import('../remote');
    const {readRemoteResults}=await import('../remoteResults');
    const f=await fixture(t),binding='b'.repeat(64), secret='fixture-private-value';
    let allowed=true;
    const c:import('../remote').RemoteQueueContext={binding,account:'a'.repeat(64),editor:'phone',current:()=>true,liveGrant:()=>true,
        resultsAllowed:()=>allowed,desktopSecrets:async()=>[secret],runAfterReply(){assert.fail();},trackEdit(){assert.fail();},endEdit(){assert.fail();}};
    const q=await f.open('main',undefined,()=>binding);
    const first=await f.start(q,`check ${secret}`);
    for(let n=0;n<10;n++)await q.submit(randomUUID(),'duplicate');
    for(let n=0;n<11;n++){
        const d=n===0?first:await f.write(q,await q.claim());
        f.answer(q,d,`answer ${n} ${secret} /Users/fixture/private.png`);
        await q.finish(d,'succeeded',d.executionId);
    }
    const version=q.version, queueId=q.id, itemId=first.itemId;
    const reader:Parameters<typeof readRemoteResults>[3]=(target,current)=>readQueueResult(q,target,()=>f.project,current);
    const list=parseRemoteQueueInput({op:'results',queueId});
    const one=parseRemoteQueueInput({op:'resultDetail',queueId,itemId});
    for(const bad of [{op:'resultDetail',queueId},{...list,itemId:'../untrusted'},{...one,executionId:'other'},{...one,prompt:'other'}])assert.throws(()=>parseRemoteQueueInput(bad));
    const {snapshot}=await remoteQueueOperation(q,{op:'read'},c,async()=>assert.fail(),()=>undefined,()=>{});
    assert.equal(snapshot?.resultCount,11);assert.equal(snapshot?.waitingCount,0);
    assert.doesNotMatch(JSON.stringify(snapshot),/answer|duplicate|fixture-private|resultPreview|detailRef/);
    const page=(await readRemoteResults(q,list,c,reader)).results!;
    assert.equal(page.items.length,10);assert.equal(page.more,true);assert.equal(page.items[0].number,11);
    const last=(await readRemoteResults(q,{...list,itemId:page.items[9].itemId},c,reader)).results!;
    assert.equal(last.more,false);assert.equal(last.items.length,1);assert.equal(last.items[0].itemId,itemId);
    const value=await readRemoteResults(q,one,c,reader);
    assert.ok(value.resultDetail?.text.startsWith('answer 0'));
    assert.doesNotMatch(JSON.stringify([page,last,value]),/fixture-private|private.png|sha256|detailRef|executionId|rootKey|completedAt/);
    await assert.rejects(readRemoteResults(q,one,{...c,binding:'c'.repeat(64)},reader),/NOT_FOUND/);
    await assert.rejects(readRemoteResults(q,one,c,async(...args)=>{const result=await reader(...args);allowed=false;return result;}),/STALE_TARGET/);
    await assert.rejects(readRemoteResults(q,list,c,reader),/STALE_TARGET/);allowed=true;
    const ref=q.snapshot().displayBatch!.rows[0].detailRef!;
    const file=join(f.dir,`${ref.completedAt}-${ref.executionId}.json`);
    const saved=JSON.parse(await fs.readFile(file,'utf8'));saved.result+='tampered';await fs.writeFile(file,JSON.stringify(saved));
    await assert.rejects(readRemoteResults(q,one,c,reader),/NOT_FOUND/);
    assert.equal(q.version,version);assert.equal(f.writes.length,11);
    await f.start(q);await assert.rejects(readRemoteResults(q,one,c,reader),/NOT_FOUND/);
});

test('R11-B: equal previews never authorize another body, suffix, source, truncation or appended output',async t=>{
    const f=await fixture(t),q=await f.open(),prefix='文'.repeat(160);
    const a=await f.start(q,'first'),tasks=['first','second'];await q.submit('b',tasks[1]);
    const results=[prefix+'A',prefix+'B'];
    f.answer(q,a,results[0]);await q.finish(a,'succeeded',a.executionId);
    const b=await f.write(q,await q.claim());f.answer(q,b,results[1]);await q.finish(b,'succeeded',b.executionId);
    const saved=q.snapshot(),batch=saved.displayBatch!;
    assert.ok(batch.rows.every(r=>r.resultPreview===prefix && r.previewTruncated));
    const ref=batch.rows[0].detailRef!,file=join(f.dir,`${ref.completedAt}-${ref.executionId}.json`);
    const bytes=await fs.readFile(file),original=JSON.parse(bytes.toString());
    const open=t.mock.method(fs,'open'),list=t.mock.method(fs,'readdir');
    const read=async(d:Dispatch,expected:boolean)=>{
        const offset=open.mock.callCount(),value=await f.lookup(q,d);
        assert.equal(!!value,expected);assert.equal(open.mock.callCount(),offset+1);
        const target=batch.rows[d===a?0:1].detailRef!;
        assert.ok(open.mock.calls[offset].arguments[0]===join(f.dir,`${target.completedAt}-${d.executionId}.json`));
        if(value)assert.ok(value.task===tasks[d===a?0:1] && value.result===results[d===a?0:1]);
    };
    try{
        await read(a,true);await read(b,true);
        for(const patch of [{task:tasks[1]},{result:results[1]},{area:'editor'},{truncated:true},{result:results[0]+'C'},
            {task:tasks[0]+'\u0001'},{result:results[0]+'\u0001'}]){
            const changed={...original,...patch};
            // A checksum written by the workspace file itself is not evidence.
            await fs.writeFile(file,JSON.stringify({...changed,integrity:history.detailIntegrity(a.executionId,changed)}));
            await read(a,false);await read(b,true);
            await fs.writeFile(file,bytes);await read(a,true);
        }
        assert.equal(list.mock.callCount(),0);
    } finally {open.mock.restore();list.mock.restore();}
    assert.deepEqual(q.snapshot(),saved);assert.equal(f.writes.length,2);
    assert.ok(bytes.equals(await fs.readFile(file)));
});

test('R11-B: the exact normalized record supplies V1, preview and file once; current filtering runs after verification',async t=>{
    const f=await fixture(t),q=await f.open('parallel',()=>captureHistory(f.project,'parallel'));
    const d=await f.start(q,'first password=synthetic-only');
    f.answer(q,d,'文'.repeat(159)+'🙂'+'尾'.repeat(63838)+'🙂'+'末');
    const normalize=t.mock.method(history,'normalizeHistory'),publish=t.mock.method(history,'writeHistoryRecord');
    await q.finish(d,'succeeded',d.executionId);
    assert.equal(normalize.mock.callCount(),1);assert.equal(publish.mock.callCount(),1);
    assert.equal(normalize.mock.calls[0].result,publish.mock.calls[0].arguments[2]);
    const saved=q.snapshot(),row=saved.displayBatch!.rows[0],ref=row.detailRef!,proof=ref.integrity!;
    const file=join(f.dir,`${ref.completedAt}-${ref.executionId}.json`);
    const item=JSON.parse(await fs.readFile(file,'utf8'));
    assert.ok(item.area==='parallel' && item.result.length===63999 && item.truncated && !item.task.includes('synthetic-only'));
    assert.ok(!('integrity' in item) && !('sha256' in item));
    const digest=createHash('sha256').update(JSON.stringify([1,'parallel',d.executionId,item.completedAt,'succeeded',item.task,item.result,true]),'utf8').digest('hex');
    assert.ok(proof.version===1 && proof.sha256===digest && row.resultPreview?.length===159);
    const detached=q.resultReference(saved.displayBatch!.id,d.itemId)!;
    Object.assign(detached.ref.integrity,{sha256:'0'.repeat(64)});
    const detail=await f.lookup(q,d);assert.ok(detail?.truncated && detail.result===item.result);
    const policy=require('../../remoteWorkspace/toolResult') as typeof import('../../remoteWorkspace/toolResult');
    const filter=policy.safeToolResult;
    const changed=t.mock.method(policy,'safeToolResult',(...args:Parameters<typeof filter>)=>{
        const value=filter(...args);return {...value,text:value.text.replace(/^文+/,'[filtered]')};
    });
    try{assert.ok((await f.lookup(q,d))?.result.startsWith('[filtered]'));}finally{changed.mock.restore();}
    assert.deepEqual(q.snapshot(),saved);assert.equal(f.writes.length,1);
});

test('R11-B: a forged locator or a changed proof during the read cannot reach the requesting view',async t=>{
    const f=await fixture(t),q=await f.open(),d=await f.start(q);
    f.answer(q,d,'short');await q.finish(d,'succeeded',d.executionId);
    const request={type:'queue/result' as const,requestId:randomUUID(),...f.target(q,d)};
    const {replyQueueResult}=await import('../historyHost');
    const before=q.snapshot(),sent:unknown[]=[];
    const send=(fields:object={})=>replyQueueResult({...request,...fields},q,()=>f.project,()=>true,m=>sent.push(m));
    const initial=q.resultReference.bind(q);
    const monitor=t.mock.method(history,'readHistoryItem');
    for(const field of ['integrity','detailIndex','executionId','rootKey','sha256','path'])await send({[field]:'invalid'});
    assert.equal(monitor.mock.callCount(),0);assert.equal(sent.length,0);
    for(const at of [3,4]){
        let calls=0;
        const changed=t.mock.method(q,'resultReference',(...args:Parameters<typeof initial>)=>{
            const locator=initial(...args);
            if(locator && ++calls>=at)Object.assign(locator.ref.integrity,{sha256:'0'.repeat(64)});
            return locator;
        });
        try{await send();assert.equal(sent.length,0);assert.equal(calls,4);}finally{changed.mock.restore();}
    }
    await send();assert.equal(sent.length,1);assert.equal(monitor.mock.callCount(),3);
    assert.doesNotMatch(JSON.stringify(sent),/integrity|sha256|detailIndex|rootKey|executionId/);
    assert.deepEqual(q.snapshot(),before);assert.equal(f.writes.length,1);
});

test('R11-B: a pre-integrity locator remains summary only on reopen without re-signing the history file',async t=>{
    const f=await fixture(t),q=await f.open(),d=await f.start(q);
    f.answer(q,d,'short');await q.finish(d,'succeeded',d.executionId);
    const saved=q.snapshot(),ref=saved.displayBatch!.rows[0].detailRef!;
    delete ref.integrity;
    const checkpoint=join(f.root,'chat-queues',q.id+'.json'),file=join(f.dir,`${ref.completedAt}-${ref.executionId}.json`);
    const bytes=JSON.stringify(saved),old=await fs.readFile(file,'utf8');
    await q.close();await fs.writeFile(checkpoint,bytes);
    const owner=await f.open(),before=owner.snapshot(),row=projectBatch(before)!.rows[0];
    assert.ok(!row.canReadDetail && row.resultPreview==='short' && row.title===saved.displayBatch!.rows[0].title);
    const open=t.mock.method(fs,'open');
    try{assert.equal(await f.lookup(owner,d),null);assert.equal(open.mock.callCount(),0);}finally{open.mock.restore();}
    assert.equal((await history.readHistory(f.project)).items[0].result,'short');
    assert.ok((await fs.readFile(checkpoint,'utf8'))===bytes && (await fs.readFile(file,'utf8'))===old);
    assert.equal(f.writes.length,1);assert.equal(owner.version,saved.queueVersion);assert.equal(await owner.claim(),undefined);
});

test('T04/T06: stopping B keeps A readable and cannot transfer a partial result to C',async t=>{
    const f=await fixture(t),q=await f.open();
    const a=await f.start(q,'same title');
    await q.submit('b','same title');await q.submit('c','same title');
    f.answer(q,a,'first final');await q.finish(a,'succeeded',a.executionId);
    const b=await f.write(q,await q.claim());
    f.answer(q,b,'discard unfinished output');
    assert.ok(await q.finish(b,'stopped',b.executionId));
    const c=await f.write(q,await q.claim());
    assert.equal(await q.finish(b,'succeeded',b.executionId),false);
    const before=q.snapshot();
    assert.equal(before.activeItemId,c.itemId);
    assert.deepEqual(projectBatch(before)?.rows.map(r=>[r.number,r.state,r.canReadDetail]),
        [[1,'succeeded',true],[2,'cancelled',false],[3,'running',false]]);
    assert.equal((await f.lookup(q,a))?.result,'first final');
    assert.equal(await f.lookup(q,b),null);assert.equal(await f.lookup(q,c),null);
    assert.deepEqual(q.snapshot(),before);
    f.answer(q,c,'third final');await q.finish(c,'succeeded',c.executionId);
    const ended=projectBatch(q.snapshot())!;
    assert.deepEqual([ended.phase,ended.completed,ended.total],['ended',2,3]);
    assert.deepEqual(ended.rows.map(r=>r.resultPreview),['first final',undefined,'third final']);
    assert.deepEqual(f.writes,[a.itemId,b.itemId,c.itemId]);
});

for (const mode of ['late','reviewed','otherRun','lostOwner'] as const) test(`R07: ${mode} cannot consume another execution or advance its successor`, async t=>{
    const f=await fixture(t), q=await f.open();
    const {controlledCli}=await import('./controlledCli');
    const {StreamJsonCliAdapter}=await import('../../chat/cli/cliAdapter');
    const {adapter,inputs}=controlledCli(StreamJsonCliAdapter);t.after(()=>adapter.dispose());
    const d=(await q.submit('a','subject')).dispatch!,turn=Symbol();
    let write!:Promise<void>;
    const owner={id:'owner',role:'assistant' as const,createdAt:1,segments:[{kind:'markdown' as const,text:'progress'}]};
    await q.write(d,()=>{q.trackAssistant(d.executionId,owner,turn);write=adapter.sendUserMessage(d.text,undefined,turn);return {runId:d.executionId};});
    await write;await q.submit('b','waiting');
    const parse=(fields:object)=>{
        const [e]=adapter.parseOutput({source:'stdout',receivedAt:1,text:JSON.stringify({type:'result',uuid:randomUUID(),...fields})+'\n'});
        assert.ok((e.type==='done'||e.type==='segments') && e.turnFinished && e.turnResult?.reply);
        return {proof:e.turnResult.reply,segments:e.type==='segments'?e.segments:[]};
    };
    const finish=t.mock.method(TaskReplies.prototype,'finish');
    q.observeReply(d.executionId,owner,turn,'unknown',parse({}).proof);
    assert.ok(await q.finish(d,'unknown',d.executionId));assert.equal(finish.mock.callCount(),0);
    assert.equal(await q.finish(d,'succeeded','wrong'),false);
    if(mode==='reviewed')await q.reviewUnknown({...d,version:q.version,hold:true,current:()=>true});
    const saved=q.snapshot(), {proof,segments}=parse({is_error:false,result:'verified'});
    const perform=()=>q.lateResult(mode==='otherRun'?{...proof,turn:Symbol()}:proof,'succeeded',segments,row=>mode!=='lostOwner' && row===owner);
    const results=await Promise.all([perform(),perform()]);
    assert.equal(inputs.length,1);assert.equal(q.snapshot().items[1].state,'waiting');
    assert.equal(results.filter(Boolean).length,mode==='late'?1:0);
    if(mode==='late'){
        assert.equal(finish.mock.callCount(),1);assert.equal(q.snapshot().pausedReason,'manual');
        assert.equal((await f.lookup(q,d))?.result,'verified');
        const page=await history.readHistory(f.project);assert.equal(page.items.length,1);
        assert.deepEqual(page.items[0].replies,['progress']);assert.equal(page.items[0].result,'verified');
    }else{
        assert.deepEqual(q.snapshot(),saved);assert.equal(finish.mock.callCount(),0);
        assert.equal(await f.lookup(q,d),null);assert.equal((await history.readHistory(f.project)).items.length,0);
    }
});

test('T06: one finish supplies the terminal checkpoint and the exact original history, including after reopening',async t=>{
    const f=await fixture(t), q=await f.open();
    const d=await f.start(q,'inspect password=fixture-only-task');
    const finish=t.mock.method(TaskReplies.prototype,'finish');
    f.answer(q,d,'intermediate report');
    const text='文'.repeat(159)+'🙂 final answer\npassword=fixture-only-secret';
    f.answer(q,d,'<think>hidden</think>'+text);
    assert.equal(await q.finish(d,'succeeded','wrong-run'),false);
    assert.equal(await q.finish(d,'unknown',d.executionId),true);
    assert.equal(finish.mock.callCount(),0);
    assert.equal(await f.lookup(q,d),null);
    const saves=t.mock.method(QueueStore.prototype,'save');
    assert.equal(await q.finish(d,'succeeded',d.executionId),true);
    assert.equal(await q.finish(d,'succeeded',d.executionId),false);
    assert.equal(finish.mock.callCount(),1);assert.equal(saves.mock.callCount(),1);
    const committed=saves.mock.calls[0].arguments[0];
    const row=committed.displayBatch!.rows[0];
    assert.equal(committed.items[0].state,'succeeded');assert.equal(committed.items[0].text,undefined);
    assert.equal(row.resultPreview,'文'.repeat(159));assert.equal(row.previewTruncated,true);
    assert.ok(row.detailRef && row.detailRef.executionId===d.executionId);
    assert.equal(row.detailRef.rootKey,history.historyRootKey(f.project));
    assert.deepEqual(await fs.readdir(f.dir),[`${row.detailRef.completedAt}-${d.executionId}.json`]);
    assert.doesNotMatch(JSON.stringify(row),/fixture-only|intermediate|hidden|final answer/);
    assert.doesNotMatch(JSON.stringify(projectBatch(committed)),/rootKey|executionId|detailRef|final answer/);
    assert.ok(projectBatch(committed)!.rows[0].canReadDetail);
    await q.close();
    const reopened=await f.open(), before=reopened.snapshot();
    const result=await f.lookup(reopened,d);
    assert.ok(result && result.result.includes('🙂 final answer') && !result.truncated);
    assert.deepEqual(Object.keys(result).sort(),['result','task','truncated']);
    assert.doesNotMatch(JSON.stringify(result),/fixture-only|hidden|intermediate|unrelated/);
    assert.deepEqual(reopened.snapshot(),before);assert.deepEqual(f.writes,[d.itemId]);
    assert.equal(saves.mock.callCount(),1);assert.equal(finish.mock.callCount(),1);
});

test('T06: identical titles and completion times never select the last reply or another conversation',async t=>{
    const f=await fixture(t), q=await f.open(), other=await f.open('other');
    const a=await f.start(q), b=await f.start(other);
    const next=await q.submit('next','same title');
    f.answer(q,a,'first final'); f.answer(other,b,'other final');
    const clock=t.mock.method(Date,'now',()=>1800000000001);
    try {
        await q.finish(a,'succeeded',a.executionId);
        await other.finish(b,'succeeded',b.executionId);
    } finally {clock.mock.restore();}
    const c=await f.write(q,await q.claim());assert.equal(c.itemId,next.receipt.itemId);
    f.answer(q,a,'stale'); f.answer(q,c,'last final');
    await q.finish(c,'succeeded',c.executionId);
    assert.deepEqual(projectBatch(q.snapshot())?.rows.map(r=>r.resultPreview),['first final','last final']);
    const before=q.snapshot();
    const enumerate=t.mock.method(fs,'readdir',async()=>{throw Error('must not list history');});
    try {
        assert.equal((await f.lookup(q,a))?.result,'first final');
        assert.equal((await f.lookup(q,c))?.result,'last final');
        assert.equal((await f.lookup(other,b))?.result,'other final');
        const target=f.target(q,a);
        for (const patch of [{queueId:other.id},{batchId:randomUUID()},{itemId:b.itemId}]) {
            assert.equal(await readQueueResult(q,{...target,...patch},()=>f.project,()=>true),null);
        }
        assert.equal(enumerate.mock.callCount(),0);
    } finally {enumerate.mock.restore();}
    assert.deepEqual(q.snapshot(),before);assert.deepEqual(f.writes,[a.itemId,b.itemId,c.itemId]);
});

test('T06: a missing final, an error, a cancellation and an unwritten task never borrow progress',async t=>{
    const f=await fixture(t), q=await f.open();
    const first=await f.start(q);f.answer(q,first,'previous answer');await q.finish(first,'succeeded',first.executionId);
    for(const kind of ['empty','tool','other-request','error','cancel','pending','unwritten'] as const){
        const {dispatch:d}=await q.submit(randomUUID(),kind);assert.ok(d);
        if(kind==='unwritten') {
            assert.ok(await q.refuse(d));
        } else {
            await f.write(q,d);
            if(kind!=='empty')q.trackAssistant(d.executionId,{id:randomUUID(),role:'assistant',createdAt:2,pending:kind==='pending',segments:[
                {kind:'text',text:'progress only',requestId:'one'},
                ...(kind==='error' ? [{kind:'error' as const,text:'internal error'}]
                    :kind==='tool' ? [{kind:'tool' as const}]
                    :kind==='other-request' ? [{kind:'image' as const,requestId:'two'}] : [])
            ]});
            assert.ok(await q.finish(d,kind==='error'?'failed':kind==='cancel'?'stopped':'succeeded',d.executionId));
        }
        const row=q.snapshot().displayBatch!.rows[0];
        assert.equal(row.itemId,d.itemId);assert.equal(row.resultPreview,undefined);assert.equal(row.detailRef,undefined);
        assert.equal(await f.lookup(q,d),null);
        if(q.snapshot().pausedReason)await q.resume(q.version);
    }
    assert.equal(f.writes.length,7);assert.equal(await q.claim(),undefined);
});

test('R07: terminal answers are filtered before clipping, including failed tasks with a visible explanation',async t=>{
    const f=await fixture(t), q=await f.open();
    const d=await f.start(q);
    const {controlledCli}=await import('./controlledCli');
    const {StreamJsonCliAdapter}=await import('../../chat/cli/cliAdapter');
    const {adapter}=controlledCli(StreamJsonCliAdapter);t.after(()=>adapter.dispose());
    const turn=Symbol();await adapter.sendUserMessage('fixture',undefined,turn);
    const text='<think>hidden</think>Unable to finish.\npassword=fixture-private\ndata:image/png;base64,QUJDREVGRw==\n'+'尾'.repeat(64100);
    const input=[{type:'assistant',message:{id:'explanation',stop_reason:'end_turn',content:[{type:'text',text}]}},
        {type:'result',is_error:true,result:'diagnostic'}];
    const events=adapter.parseOutput({source:'stdout',receivedAt:0,text:input.map(v=>JSON.stringify(v)).join('\n')+'\n'});
    const terminal=events.at(-1);assert.ok(terminal && (terminal.type==='done'||terminal.type==='segments') && terminal.turnFinished);
    const message={id:'owner',role:'assistant' as const,createdAt:1,segments:events.flatMap(e=>e.type==='segments'?e.segments:[])};
    q.trackAssistant(d.executionId,message,turn);
    q.observeReply(d.executionId,message,turn,'failed',terminal.turnResult?.reply);
    await q.finish(d,'failed',d.executionId);
    const snapshot=q.snapshot(), row=snapshot.displayBatch!.rows[0];
    assert.equal(snapshot.pausedReason,'failed');
    assert.ok(row.resultPreview && row.resultPreview.startsWith('Unable to finish.'));
    assert.ok(row.resultPreview.length<=160 && row.previewTruncated);
    const detail=await f.lookup(q,d);
    assert.ok(detail && detail.truncated && detail.result.length<=64000);
    assert.doesNotMatch(JSON.stringify([row,detail]),/hidden|fixture-private|QUJDREVGRw|data:image/);
    assert.deepEqual(q.snapshot(),snapshot);assert.equal(await q.claim(),undefined);
});

test('T08: a missing, mismatched or unsafe file cannot replace the saved preview or trigger another write',async t=>{
    const f=await fixture(t), q=await f.open();
    const d=await f.start(q);
    f.answer(q,d,'original result');await q.finish(d,'succeeded',d.executionId);
    const before=q.snapshot(), row=before.displayBatch!.rows[0], ref=row.detailRef!;
    const file=join(f.dir,`${ref.completedAt}-${ref.executionId}.json`);
    const original=await fs.readFile(file,'utf8'), data=JSON.parse(original);
    const decoy=join(f.dir,`${ref.completedAt}-${randomUUID()}.json`);
    await fs.writeFile(decoy,JSON.stringify({...data,result:'different execution'}));
    await fs.unlink(file);
    assert.equal(await f.lookup(q,d),null);
    assert.equal(await history.readHistoryItem(f.project,{...ref,executionId:'../other'},'succeeded'),null);
    assert.equal(await history.readHistoryItem(f.project,{...ref,completedAt:ref.completedAt+1},'succeeded'),null);
    for (const text of ['{',JSON.stringify({...data,status:'failed'}),JSON.stringify({...data,completedAt:ref.completedAt+1}),
        JSON.stringify({...data,result:'wrong result'}),JSON.stringify({...data,result:'x'.repeat(64001)}),' '.repeat(1024*1024+1)]) {
        await fs.writeFile(file,text);
        assert.equal(await f.lookup(q,d),null);
    }
    const outside=join(f.sibling,'foreign.json');await fs.writeFile(outside,original);
    await fs.unlink(file);await fs.link(outside,file);
    assert.equal(await f.lookup(q,d),null);
    await fs.unlink(file);
    if (process.platform!=='win32') {
        await fs.symlink(outside,file);assert.equal(await f.lookup(q,d),null);await fs.unlink(file);
    }
    await fs.writeFile(file,original);
    assert.equal((await f.lookup(q,d))?.result,'original result');
    await fs.rename(f.dir,join(f.project,'moved-history'));
    assert.equal(await f.lookup(q,d),null);
    await assert.rejects(fs.stat(f.dir),{code:'ENOENT'});
    assert.deepEqual(q.snapshot(),before);assert.equal(projectBatch(q.snapshot())?.rows[0].resultPreview,'original result');
    assert.deepEqual(f.writes,[d.itemId]);assert.equal(await q.claim(),undefined);
});

test('T08: only the trusted root captured at claim can provide a detail, even with a matching file in a sibling',async t=>{
    const f=await fixture(t), q=await f.open();
    const d=await f.start(q);f.answer(q,d,'local result');await q.finish(d,'succeeded',d.executionId);
    const before=q.snapshot();
    await fs.cp(f.dir,join(f.sibling,'.LLSOAI','task-history'),{recursive:true});
    workspace.isTrusted=false;
    assert.equal(await f.lookup(q,d),null);
    assert.equal(captureHistory(f.project,'main'),undefined);
    workspace.isTrusted=true;stub.workspaceFolderFsPath=f.sibling;
    assert.equal(await readQueueResult(q,f.target(q,d),()=>f.sibling,()=>true),null);
    stub.workspaceFolderFsPath=f.project;
    assert.equal(await readQueueResult(q,f.target(q,d),()=>f.project,()=>false),null);
    assert.equal((await f.lookup(q,d))?.result,'local result');
    assert.deepEqual(before,q.snapshot());assert.deepEqual(f.writes,[d.itemId]);
});

test('T06: optional history and summary failures cannot roll back, duplicate or block the next execution',async t=>{
    const f=await fixture(t);
    const broken:history.HistoryWriter={area:'main',rootKey:history.historyRootKey(f.project),
        write:async()=>{throw Error('fixture history unavailable');}};
    const q=await f.open('write-error',()=>broken);
    const d=await f.start(q);f.answer(q,d,'visible without the file');
    const b=await q.submit('b','second');
    assert.ok(await q.finish(d,'succeeded',d.executionId));
    const saved=await new QueueStore(f.root,q.id).read();
    assert.equal(saved.items[0].state,'succeeded');
    assert.equal(saved.displayBatch!.rows[0].resultPreview,'visible without the file');
    assert.equal(await f.lookup(q,d),null);
    const next=await f.write(q,await q.claim());assert.equal(next.itemId,b.receipt.itemId);
    f.answer(q,next,'not available');
    const faulty=t.mock.method(TaskReplies.prototype,'finish',()=>{throw Error('fixture extraction failed');});
    try {assert.ok(await q.finish(next,'succeeded',next.executionId));} finally {faulty.mock.restore();}
    const batch=projectBatch(q.snapshot())!;
    assert.equal(batch.phase,'complete');assert.equal(batch.rows[1].resultPreview,undefined);
    assert.equal(batch.rows[1].canReadDetail,false);assert.equal(await q.claim(),undefined);
    assert.deepEqual(f.writes,[d.itemId,next.itemId]);
    await assert.rejects(fs.stat(f.dir),{code:'ENOENT'});
});

/** Hold the response, not a queue lock. The caller may lose its row while the file is in flight. */
test('T08: a sibling can advance during lookup; stale views, trust loss and batch replacement discard the result', {timeout:10000},async t=>{
    const f=await fixture(t), q=await f.open();
    const a=await f.start(q);
    await q.submit('b','next task');
    f.answer(q,a,'answer A');await q.finish(a,'succeeded',a.executionId);
    const target=f.target(q,a);
    const read=history.readHistoryItem;
    let live=true;
    const duringRead=async (change:()=>Promise<void>)=>{
        let entered!:()=>void,release!:()=>void;
        const started=new Promise<void>(resolve=>{entered=resolve;});
        const resume=new Promise<void>(resolve=>{release=resolve;});
        const slow=t.mock.method(history,'readHistoryItem',async (...args:Parameters<typeof read>)=>{
            const value=await read(...args);
            entered();await resume;return value;
        });
        const pending=readQueueResult(q,target,()=>f.project,()=>live);
        try {
            await started;
            await change();
        } finally {release();slow.mock.restore();}
        return pending;
    };
    const detail=await duringRead(async()=>{
        const b=await f.write(q,await q.claim());
        f.answer(q,b,'answer B');await q.finish(b,'succeeded',b.executionId);
    });
    assert.equal(detail?.result,'answer A');
    assert.equal(await duringRead(async()=>{live=false;}),null);
    live=true;
    assert.equal(await duringRead(async()=>{workspace.isTrusted=false;}),null);
    workspace.isTrusted=true;
    assert.equal(await duringRead(async()=>{await f.start(q,'replacement');}),null);
    assert.equal(await readQueueResult(q,target,()=>f.project,()=>true),null);
    assert.equal(f.writes.length,3);
});

test('T06: no trusted capture means no borrowed result or history, even if trust returns later',async t=>{
    const f=await fixture(t), q=await f.open();
    workspace.isTrusted=false;
    const d=await f.start(q);
    workspace.isTrusted=true;
    f.answer(q,d,'not captured');
    assert.ok(await q.finish(d,'succeeded',d.executionId));
    const batch=projectBatch(q.snapshot())!;
    assert.equal(batch.phase,'complete');assert.equal(batch.rows[0].resultPreview,undefined);
    assert.equal(batch.rows[0].canReadDetail,false);assert.equal(await f.lookup(q,d),null);
    assert.deepEqual(f.writes,[d.itemId]);await assert.rejects(fs.stat(f.dir),{code:'ENOENT'});
});
