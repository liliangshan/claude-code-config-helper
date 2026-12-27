/** @file Exercise remote operations against an isolated durable queue and controlled stdin. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { encode } from 'jpeg-js';
import { QueueJPEG, QueueMarkdown } from '../attachments';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatQueue } from '../queue';
import { desktopQueueView } from '../protocol';
import { parseRemoteQueueInput, remoteQueueOperation, type RemoteQueueContext, type RemoteQueueInput } from '../remote';

const identity = {workspaceId:'fixture',conversationId:'main',generation:'one'};
const submissionId = 'remote-submission-fixture';

/** Progress is a private projection; it never writes to the FIFO or revives a cleared workflow. */
test('workflow reads are bounded, sanitized, independent and require a live projection', async t => {
    const root = await mkdtemp(join(tmpdir(),'flow-queue-'));
    const queue = await ChatQueue.open(root,identity,{isCurrent:()=>true,canWrite:()=>true,canDispatchRemote:()=>true});
    t.after(async()=>{await queue.close(); await rm(root,{recursive:true,force:true});});
    const version = queue.version;
    const flow = {version:10, tasks:Array.from({length:160},(_,n)=>({id:'local-only-id',
        title:'fixture-private-label',description:'描述'.repeat(350),
        status:n===140?'in_progress' as const:n<140?'completed' as const:'pending' as const}))};
    const context: RemoteQueueContext = {account:'a'.repeat(64),binding:'b'.repeat(64),editor:'phone',current:()=>true,
        liveGrant:()=>true,runAfterReply:()=>{},trackEdit:()=>{},endEdit:()=>{},taskFlow:()=>flow};
    const read=async()=> (await remoteQueueOperation(queue,{op:'read'},context,async()=>assert.fail(),()=>undefined,()=>{})).snapshot!;
    assert.equal((await read()).taskFlow,undefined);
    context.desktopSecrets=async()=>{throw Error('fixture failure');};
    assert.equal((await read()).taskFlow,undefined);
    context.desktopSecrets=async()=>['fixture-private-label'];
    const snapshot=await read(), view=snapshot.taskFlow!;
    assert.equal(snapshot.items.length,0); assert.equal(view.completed,140); assert.equal(view.total,160);
    assert.ok(view.partial && view.tasks.some(s=>s.position===141 && s.status==='in_progress'));
    assert.doesNotMatch(JSON.stringify(view),/local-only-id|fixture-private-label/);
    assert.ok(Buffer.byteLength(JSON.stringify(view))<=48*1024);
    context.desktopSecrets=async()=>{context.taskFlow=()=>undefined;return [];};
    assert.equal((await read()).taskFlow,undefined);
    assert.equal(queue.version,version);
});

/** Clear test data only after the last isolated owner has released its lock. */
test('remote edits and submissions share one durable FIFO with desktop and survive reconnect', async t => {
    const root = await mkdtemp(join(tmpdir(),'remote-queue-'));
    let online = true;
    const gate = {isCurrent:()=>true,canWrite:()=>true,canDispatchRemote:()=>online};
    let queue = await ChatQueue.open(root,identity,gate);
    t.after(async () => { await queue.close(); await rm(root,{recursive:true,force:true}); });
    let detach: (() => Promise<void>) | undefined;
    const phone: RemoteQueueContext = {account:'a'.repeat(64),binding:'b'.repeat(64),editor:'phone-a',current:()=>online,
        liveGrant:()=>online,runAfterReply:()=>{},trackEdit:fn=>{detach=fn;},endEdit:()=>{detach=undefined;}};
    const second = {...phone,editor:'phone-b'};
    const different = {...phone,binding:'c'.repeat(64)};
    const queueId = queue.snapshot().queueId;
    const apply = (r: RemoteQueueInput, c = phone) => remoteQueueOperation(queue,parseRemoteQueueInput({...r,queueId}),c,
        async () => { assert.fail('unexpected stop'); },()=>undefined,()=>{});
    const written: string[] = [];
    const a = (await queue.submit('desktop-a','desktop-private')).dispatch!;
    assert.equal(await queue.write(a,g=>{written.push(g.text);return {}; }),true);
    const submit = {op:'submit',submissionId,prompt:'B',draftRevision:0} as const;
    const accepted = (await apply(submit)).receipt!;
    assert.equal((await apply(submit,second)).receipt?.itemId,accepted.itemId);
    await assert.rejects(apply({...submit,prompt:'conflict'}),/SUBMISSION_CONFLICT/);
    await assert.rejects(apply(submit,different),/SUBMISSION_CONFLICT/);
    await queue.submit('desktop-c','C');
    const list = (await apply({op:'read'})).snapshot!;
    assert.deepEqual(list.items.map(i=>i.sequence),[1,2,3]);
    assert.deepEqual(list.items.map(i=>i.text),[undefined,'B',undefined]);
    assert.ok((await apply({op:'read'},different)).snapshot!.items.every(i=>i.text===undefined));
    const edit = {itemId:accepted.itemId,itemRevision:accepted.revision};
    const rev = (await apply({op:'begin',...edit})).itemRevision!;
    await assert.rejects(apply({op:'save',...edit,itemRevision:rev,prompt:'wrong editor'},second),/QUEUE_CONFLICT/);
    await assert.rejects(apply({op:'remove',...edit,itemRevision:rev},different),/NOT_FOUND/);
    await detach!();
    assert.equal(queue.snapshot().pausedReason,'manual');
    await assert.rejects(apply({op:'save',...edit,itemRevision:rev,prompt:'late'}),/QUEUE_CONFLICT/);
    await queue.finish(a,'succeeded');
    await queue.close(); queue = await ChatQueue.open(root,identity,gate);
    assert.equal((await apply({op:'lookup',submissionId},second)).receipt?.state,'waiting');
    assert.equal((await apply({op:'lookup',submissionId},different)).receipt,null);
    const fresh = queue.snapshot().items[1];
    const restored = (await apply({op:'read'},second)).snapshot!;
    assert.deepEqual(restored.items.map(i=>i.sequence),[1,2]);
    assert.equal(restored.items[0].itemId,accepted.itemId);assert.equal(fresh.sequence,2);
    const again = (await apply({op:'begin',itemId:fresh.itemId,itemRevision:fresh.revision},second)).itemRevision!;
    await apply({op:'save',itemId:fresh.itemId,itemRevision:again,prompt:'B edited'},second);
    await assert.rejects(apply({op:'resume',queueVersion:0}),/QUEUE_CONFLICT/);
    await apply({op:'resume',queueVersion:queue.version});
    const b = (await queue.claim())!;
    online = false;
    assert.equal(await queue.write(b,()=>{assert.fail('must not write after disconnect');}),false);
    assert.equal(queue.snapshot().pausedReason,'remote-unavailable');
    assert.equal(await queue.claim(),undefined);
    online = true;
    await apply({op:'resume',queueVersion:queue.version},second);
    for (const text of ['B edited','C']) {
        const grant = (await queue.claim())!;
        assert.equal(grant.text,text);
        await queue.write(grant,g=>{written.push(g.text);return {};});
        await queue.finish(grant,'succeeded');
    }
    assert.deepEqual(written,['desktop-private','B edited','C']);
    assert.deepEqual((await apply({op:'read'})).snapshot!.items,[]);
    const next = (await queue.submit('desktop-d','D')).dispatch!;
    const batch = (await apply({op:'read'})).snapshot!;
    assert.deepEqual(batch.items.map(i=>[i.itemId,i.sequence]),[[next.itemId,1]]);
    assert.deepEqual(queue.snapshot().items.map(i=>i.sequence),[1,2,3,4]);
    assert.equal((await apply({op:'lookup',submissionId},second)).receipt?.state,'succeeded');
});

/** Desktop snapshots can keep a completed row without making it a remote command or result. */
test('T07: phone and Web read the live FIFO only; desktop batch fields and result lookup remain private',async t=>{
    const root=await mkdtemp(join(tmpdir(),'desktop-results-'));
    const binding='b'.repeat(64);
    const q=await ChatQueue.open(root,identity,{isCurrent:()=>true,canWrite:()=>true,desktopBinding:()=>binding,
        captureHistory:()=>({write:async()=>{},area:'main',rootKey:'c'.repeat(64)})});
    t.after(async()=>{await q.close();await rm(root,{recursive:true,force:true});});
    const a=(await q.submit('a','finished desktop task')).dispatch!;
    await q.write(a,()=>({runId:a.executionId}));
    q.trackAssistant(a.executionId,{id:'final',role:'assistant',createdAt:1,segments:[{kind:'text',text:'desktop-only answer'}]});
    const b=(await q.submit('b','waiting task')).receipt;
    await q.finish(a,'succeeded',a.executionId);
    const desktop=desktopQueueView(q.snapshot());
    assert.equal(desktop.batch?.rows[0].resultPreview,'desktop-only answer');
    assert.equal(desktop.batch?.rows[0].canReadDetail,true);
    assert.deepEqual(desktop.batch?.rows.map(r=>r.number),[1,2]);
    assert.deepEqual(desktop.items.map(i=>[i.itemId,i.sequence]),[[b.itemId,1]]);
    const proof=q.snapshot().displayBatch!.rows[0].detailRef!.integrity!;
    assert.ok(proof.version===1 && proof.sha256.length===64);
    assert.doesNotMatch(JSON.stringify(desktop),/detailRef|executionId|rootKey|completedAt|integrity|detailIndex|sha256/);
    assert.ok(!JSON.stringify(desktop).includes(proof.sha256));
    for (const editor of ['phone','web']) {
        const c:RemoteQueueContext={account:'a'.repeat(64),binding,editor,current:()=>true,liveGrant:()=>true,
            unified:true,desktopSecrets:async()=>[],runAfterReply(){},trackEdit(){},endEdit(){}};
        const {snapshot}=await remoteQueueOperation(q,{op:'read',queueId:q.id},c,async()=>assert.fail(),()=>undefined,()=>{});
        assert.deepEqual(snapshot?.items.map(i=>[i.itemId,i.sequence]),[[b.itemId,1]]);
        assert.ok(!JSON.stringify(snapshot).includes(proof.sha256));
        assert.doesNotMatch(JSON.stringify(snapshot),/"batch"|displayBatch|detailRef|detailIndex|integrity|sha256|rootKey|resultPreview|canReadDetail|desktop-only answer|finished desktop task/);
    }
    assert.throws(()=>parseRemoteQueueInput({op:'result',queueId:q.id,batchId:a.itemId,itemId:a.itemId}));
    assert.equal(q.version,desktop.version);
    const second=await q.claim();assert.ok(second);
    await q.write(second,()=>({runId:second.executionId}));
    q.trackAssistant(second.executionId,{id:'second',role:'assistant',createdAt:2,segments:[{kind:'text',text:'other desktop answer'}]});
    await q.finish(second,'succeeded',second.executionId);
    const idle=desktopQueueView(q.snapshot());
    assert.equal(idle.batch?.completed,2);
    assert.deepEqual(idle.batch?.rows.map(r=>r.resultPreview),['desktop-only answer','other desktop answer']);
    for(const editor of ['phone','web']) {
        const context:RemoteQueueContext={account:'a'.repeat(64),binding,editor,current:()=>true,liveGrant:()=>true,
            unified:true,desktopSecrets:async()=>[],runAfterReply(){},trackEdit(){},endEdit(){}};
        const read=await remoteQueueOperation(q,{op:'read',queueId:q.id},context,async()=>assert.fail(),()=>undefined,()=>{});
        assert.deepEqual(read.snapshot?.items,[]);
        assert.ok(!JSON.stringify(read).includes(proof.sha256));
        assert.doesNotMatch(JSON.stringify(read),/displayBatch|"batch"|detailRef|detailIndex|integrity|sha256|rootKey|previewTruncated|resultPreview|canReadDetail|desktop.*answer|finished desktop task|waiting task/);
    }
    assert.equal(q.version,idle.version);assert.equal(await q.claim(),undefined);
});

/** A retained failure stays actionable but never consumes position one ahead of new work. */
test('a failed receipt follows the live head on desktop and mobile',async t=>{
    const root=await mkdtemp(join(tmpdir(),'queue-positions-'));
    const q=await ChatQueue.open(root,identity,{isCurrent:()=>true,canWrite:()=>true,canDispatchRemote:()=>true});
    t.after(async()=>{await q.close();await rm(root,{recursive:true,force:true});});
    const ctx:RemoteQueueContext={account:'a'.repeat(64),binding:'b'.repeat(64),editor:'phone',current:()=>true,
        liveGrant:()=>true,runAfterReply(){},trackEdit(){},endEdit(){}};
    const queueId=q.snapshot().queueId;
    const apply=(input:RemoteQueueInput)=>remoteQueueOperation(q,{queueId,...input},ctx,async()=>assert.fail('unexpected stop'),()=>undefined,()=>{});
    const first=(await apply({op:'submit',submissionId,prompt:'A',draftRevision:1})).dispatch!;
    await q.refuse(first);await q.resume(q.version);
    const next=(await q.submit('next','B')).dispatch!;
    const stored=q.snapshot();
    for(const view of [desktopQueueView(stored),(await apply({op:'read'})).snapshot!]){
        assert.deepEqual(view.items.map(i=>[i.itemId,i.sequence]),[[next.itemId,1],[first.itemId,2]]);
    }
    assert.deepEqual(stored.items.map(i=>[i.itemId,i.sequence]),[[first.itemId,1],[next.itemId,2]]);
});

/** A phone may act only on the original directory's waiting revision; no attachment metadata leaves the computer. */
test('shared desktop tasks: bounded summaries, exclusive full edits, removal, and immutable local attachments', async t=>{
    const root=await mkdtemp(join(tmpdir(),'desktop-shared-'));
    const binding='b'.repeat(64);
    let grant:string|undefined=binding, online=true;
    const gate={isCurrent:()=>true,canWrite:()=>true,desktopBinding:()=>grant,canDispatchRemote:(o:{binding:string})=>online && o.binding===binding};
    let q=await ChatQueue.open(root,identity,gate);
    t.after(async()=>{await q.close();await rm(root,{recursive:true,force:true});});
    const queueId=q.snapshot().queueId;
    const phone:RemoteQueueContext={account:'a'.repeat(64),binding,editor:'phone',current:()=>online,liveGrant:()=>online,
        desktopSecrets:async()=>['synthetic-private-value'],trackEdit(){},endEdit(){},runAfterReply(){}};
    const apply=(input:RemoteQueueInput,ctx=phone)=>remoteQueueOperation(q,parseRemoteQueueInput({...input,queueId}),ctx,
        async()=>assert.fail('must not stop a running task'),()=>undefined,()=>{});
    const active=(await q.submit('desktop-original','Check the workbench')).dispatch!;
    await q.write(active,()=>({}));
    const draft='First line\n'+'Keep the full original. '.repeat(10);
    const file=join(root,'private-file-name.txt');await writeFile(file,'frozen file');
    const waiting=(await q.submit('desktop-next',draft,false,[{path:file},{path:file,selectedText:'frozen selection'}])).receipt;
    const other=(await q.submit('desktop-remove','remove only this row')).receipt;
    const original=q.snapshot().items[1].attachments!;
    const snap=(await apply({op:'read'})).snapshot!;
    assert.equal(snap.items[0].summary,'Check the workbench');assert.equal(snap.items[0].editableHere,false);assert.equal(snap.items[0].canRemove,false);
    assert.ok(snap.items[1].summary?.endsWith('…'));assert.equal(snap.items[1].text,undefined);assert.equal(snap.items[1].owned,false);
    assert.ok(snap.items[1].desktop && snap.items[1].hasLocalAttachments && snap.items[1].editableHere && snap.items[1].canRemove);
    const wire=JSON.stringify(snap);
    for(const value of [root,'private-file-name.txt','frozen selection',original[0].id,original[1].id,binding,draft]) assert.equal(wire.includes(value),false);
    const target={itemId:waiting.itemId,itemRevision:waiting.revision};
    for(const op of ['begin','remove'] as const) await assert.rejects(apply({op,itemId:active.itemId,itemRevision:active.revision}),/QUEUE_CONFLICT/);
    for(const ctx of [{...phone,binding:'c'.repeat(64)},{...phone,desktopSecrets:undefined}]) {
        assert.ok((await apply({op:'read'},ctx)).snapshot!.items.every(i=>!i.summary && !i.editableHere && !i.canRemove));
        await assert.rejects(apply({op:'begin',...target},ctx),/NOT_FOUND/);
        await assert.rejects(apply({op:'remove',...target},ctx),/NOT_FOUND/);
    }
    const locked=await apply({op:'begin',...target});assert.equal(locked.desktopText,draft);
    const save={op:'save' as const,itemId:waiting.itemId,itemRevision:locked.itemRevision!,prompt:'Edited on phone'};
    await assert.rejects(apply(save,{...phone,editor:'sibling'}),/QUEUE_CONFLICT/);
    await assert.rejects(apply({...save,images:[]}),/QUEUE_CONFLICT/);
    await assert.rejects(apply({op:'remove',...target}),/QUEUE_CONFLICT/);
    await q.finish(active,'succeeded');assert.equal(await q.claim(),undefined);
    assert.equal((await apply(save)).desktopText,undefined);
    assert.deepEqual(q.snapshot().items[1].attachments,original);
    await apply({op:'remove',itemId:other.itemId,itemRevision:other.revision});
    assert.equal(q.snapshot().items[2].state,'removed');assert.equal(q.snapshot().items[1].sequence,2);
    const pending=(await q.claim())!;assert.equal(pending.text,save.prompt);
    grant=undefined;
    assert.equal(await q.write(pending,()=>assert.fail('revoked edit was sent')),false);
    assert.equal(q.snapshot().pausedReason,'remote-unavailable');
    await q.close();q=await ChatQueue.open(root,identity,gate);
    await assert.rejects(q.resume(q.version),/STALE_TARGET/);
    grant=binding;await q.resume(q.version);
    const next=(await q.claim())!;assert.equal(next.text,save.prompt);
    const attachments=await q.resolveDispatch(next);
    assert.deepEqual(await Promise.all(attachments.map(a=>readFile(a.path,'utf8'))),['frozen file','frozen selection']);
    assert.equal(await q.write(next,()=>({})),true);await q.finish(next,'succeeded');assert.equal(await q.claim(),undefined);
});

/** Private tasks stay private; redacted data and clipped previews are not writable originals. */
test('desktop snapshots isolate private tasks and never unlock a scrubbed or oversized draft',async t=>{
    const root=await mkdtemp(join(tmpdir(),'desktop-private-'));
    let binding:string|undefined;
    const q=await ChatQueue.open(root,identity,{isCurrent:()=>true,canWrite:()=>true,desktopBinding:()=>binding});
    t.after(async()=>{await q.close();await rm(root,{recursive:true,force:true});});
    await q.pause();await q.submit('private','private unbound task');
    binding='b'.repeat(64);
    const c:RemoteQueueContext={account:'a'.repeat(64),binding,editor:'phone',current:()=>true,liveGrant:()=>true,
        desktopSecrets:async()=>['synthetic-private-value'],trackEdit(){},endEdit(){},runAfterReply(){}};
    const apply=(input:RemoteQueueInput,ctx=c)=>remoteQueueOperation(q,{queueId:q.snapshot().queueId,...input},ctx,async()=>{},()=>undefined,()=>{});
    await q.submit('hidden','do not share synthetic-private-value');await q.submit('too-long','长'.repeat(16001));
    const item=(await q.submit('cancel','Local original')).receipt;
    const rows=(await apply({op:'read'})).snapshot!.items;
    assert.equal(rows[0].desktop,undefined);assert.equal(rows[0].summary,undefined);
    assert.ok(!JSON.stringify(rows).includes('synthetic-private-value'));
    for(const row of rows.slice(1,3)) {
        assert.ok(row.summary && !row.editableHere && row.canRemove);
        await assert.rejects(apply({op:'begin',itemId:row.itemId,itemRevision:row.revision}),/QUEUE_CONFLICT/);
    }
    const begin={op:'begin' as const,itemId:item.itemId,itemRevision:item.revision};
    await assert.rejects(apply(begin,{...c,desktopSecrets:async()=>{binding=undefined;return [];}}),/STALE_TARGET/);
    assert.equal(q.snapshot().items[3].state,'waiting');binding=c.binding;
    const locked=await apply(begin);await apply({op:'cancel',itemId:item.itemId,itemRevision:locked.itemRevision});
    assert.equal(q.snapshot().items[3].desktopEdited,undefined);
    binding=undefined;await q.resume(q.version);
    assert.ok(await q.claim(),'viewing and cancelling must not block local-only dispatch');
});

/** Legacy rows have no grant provenance. A computer save authorizes only that row for the current binding. */
test('desktop upgrade: never claim a legacy draft on read or after changing directory accounts',async t=>{
    const root=await mkdtemp(join(tmpdir(),'desktop-upgrade-'));
    let grant='a'.repeat(64);
    const gate={isCurrent:()=>true,canWrite:()=>true,desktopBinding:()=>grant,canDispatchRemote:()=>true};
    let q=await ChatQueue.open(root,identity,gate);
    t.after(async()=>{await q.close();await rm(root,{recursive:true,force:true});});
    await q.pause();const {receipt}=await q.submit('legacy','Legacy draft');
    const checkpoint=q.snapshot(),queueId=checkpoint.queueId;
    await q.close();delete checkpoint.items[0].desktopBinding;
    await writeFile(join(root,'chat-queues',queueId+'.json'),JSON.stringify(checkpoint));
    q=await ChatQueue.open(root,identity,gate);
    const apply=(input:RemoteQueueInput)=>remoteQueueOperation(q,parseRemoteQueueInput({queueId,...input}),{
        account:'f'.repeat(64),binding:grant,editor:'mobile',current:()=>true,liveGrant:()=>true,
        desktopSecrets:async()=>[],trackEdit(){},endEdit(){},runAfterReply(){}
    },async()=>assert.fail('no live stop'),()=>undefined,()=>{});
    const row=async()=> (await apply({op:'read'})).snapshot!.items[0];
    assert.equal((await row()).summary,undefined);
    await assert.rejects(apply({op:'begin',itemId:receipt.itemId,itemRevision:1}),/NOT_FOUND/);
    const rev=await q.edit('begin',receipt.itemId,1,'desktop');
    await q.edit('save',receipt.itemId,rev,'desktop','Legacy draft');
    assert.equal((await row()).summary,'Legacy draft');assert.equal((await row()).editableHere,true);
    const first=grant;grant='b'.repeat(64);
    assert.equal((await row()).summary,undefined);
    await assert.rejects(apply({op:'remove',itemId:receipt.itemId,itemRevision:3}),/NOT_FOUND/);
    grant=first;
    const lock=await apply({op:'begin',itemId:receipt.itemId,itemRevision:3});
    await apply({op:'save',itemId:receipt.itemId,itemRevision:lock.itemRevision,prompt:'Phone edit'});
    assert.equal(q.snapshot().schema,3);
    await apply({op:'submit',submissionId,draftRevision:1,prompt:'Mobile tail'});
    assert.equal(q.snapshot().schema,3);
    await q.close();q=await ChatQueue.open(root,identity,gate);
    assert.equal((await row()).summary,'Phone edit');assert.equal(q.snapshot().items[1].state,'waiting');
});

/** Count the whole waiting queue, without forwarding more than the bounded set or exposing desktop inputs. */
test('a long queue reports the real waiting count independent of the 12-row snapshot',async t=>{
    const root=await mkdtemp(join(tmpdir(),'queue-count-'));
    const q=await ChatQueue.open(root,identity,{isCurrent:()=>true,canWrite:()=>true});
    t.after(async()=>{await q.close();await rm(root,{recursive:true,force:true});});
    await q.pause();
    for(let i=0;i<17;i++)await q.submit(`desktop-${i}`,'fixture');
    const c:RemoteQueueContext={account:'a'.repeat(64),binding:'b'.repeat(64),editor:'viewer',current:()=>true,liveGrant:()=>true,trackEdit(){},endEdit(){},runAfterReply(){}};
    const {snapshot}=await remoteQueueOperation(q,{op:'read'},c,async()=>{},()=>undefined,()=>{});
    assert.equal(snapshot?.items.length,12);assert.equal(snapshot?.waitingCount,17);assert.equal(snapshot?.truncated,true);
    assert.ok(snapshot?.items.every(i=>!i.owned && i.text===undefined));
});

/** Revalidate the original physical turn even when the public queue version is unchanged. */
test('a remote force stop can end one idle wait without stopping the CLI or clearing a manual hold',async t=>{
    const root=await mkdtemp(join(tmpdir(),'queue-wait-'));
    let attempt='original',released=0;
    const q=await ChatQueue.open(root,identity,{isCurrent:()=>true,canWrite:()=>true,canDispatchRemote:()=>true,
        followUp:()=>({attempt,release(){released++;}})});
    t.after(async()=>{await q.close();await rm(root,{recursive:true,force:true});});
    const c:RemoteQueueContext={account:'a'.repeat(64),binding:'b'.repeat(64),editor:'phone',current:()=>true,liveGrant:()=>true,
        unified:true,forceAllowed:()=>true,continueAllowed:()=>true,trackEdit(){},endEdit(){},runAfterReply(){}};
    const apply=(r:RemoteQueueInput)=>remoteQueueOperation(q,{...r,queueId:q.id},c,async()=>assert.fail('live stop'),()=>'',()=>{},
        {session:()=>'original-session',outcome:()=>'unknown',release:()=>assert.fail('idle cleanup'),forceNext:async()=>assert.fail('CLI stop')});
    const grant=(await apply({op:'submit',submissionId,prompt:'A',draftRevision:1})).dispatch!;
    await q.write(grant,()=>({runId:grant.executionId}));await q.submit('next','B');await q.pause();
    const read=async()=> (await apply({op:'read'})).snapshot!.items[0];
    const row=await read();assert.ok(row.forceId && row.continueId && row.forceId!==row.continueId && !row.canStopItem);
    const request={op:'forceNext' as const,queueVersion:q.version,itemId:row.itemId,itemRevision:row.revision,forceId:row.forceId};
    await assert.rejects(apply({...request,forceId:row.continueId}),/STALE_TARGET/);
    attempt='replacement';await assert.rejects(apply(request),/STALE_TARGET/);assert.equal(released,0);
    await apply({...request,forceId:(await read()).forceId});assert.equal(released,1);
    assert.deepEqual(q.snapshot().items.map(i=>i.state),['cancelled','waiting']);assert.equal(q.snapshot().pausedReason,'manual');
    await assert.rejects(apply(request));assert.equal(released,1);assert.equal(await q.claim(),undefined);
});

test('forceNext: no fallback, no stale turn, no implicitly resumed manual hold',async t=>{
    const root=await mkdtemp(join(tmpdir(),'force-next-'));
    const q=await ChatQueue.open(root,identity,{isCurrent:()=>true,canWrite:()=>true,canDispatchRemote:()=>true});
    t.after(async()=>{await q.close();await rm(root,{recursive:true,force:true});});
    const queueId=q.id;
    let live='', attempt='first', stops=0, allowed=true;
    const c:RemoteQueueContext={account:'a'.repeat(64),binding:'b'.repeat(64),editor:'phone',current:()=>true,liveGrant:()=>true,
        unified:true,forceAllowed:()=>allowed,trackEdit(){},endEdit(){},runAfterReply(){}};
    const apply=(input:RemoteQueueInput,ctx=c)=>remoteQueueOperation(q,parseRemoteQueueInput({queueId,...input}),ctx,
        async()=>assert.fail('no generic stop'),()=>live,()=>{},{outcome:()=>undefined,release:()=>assert.fail('no idle cleanup'),
            forceTarget:id=>id===grant.executionId?attempt:undefined,forceNext:async current=>{
                assert.ok(current());stops++;await q.finish(grant,'stopped',grant.executionId);
            }});
    const grant=(await remoteQueueOperation(q,{op:'submit',queueId,submissionId,prompt:'A',draftRevision:1},c,async()=>{},()=>'',()=>{})).dispatch!;
    await q.write(grant,()=>({runId:grant.executionId}));await q.submit('tail','B');
    const key=async(ctx=c)=>(await apply({op:'read'},ctx)).snapshot!.items[0].forceId;
    const forceId=await key();assert.match(forceId!,/^[a-f0-9]{64}$/);
    const force={op:'forceNext' as const,queueId,queueVersion:q.version,itemId:grant.itemId,itemRevision:grant.revision,forceId};
    for(const patch of [{forceId:undefined},{forceId:grant.executionId},{runId:grant.executionId},{op:'stopItem'},{reviewId:grant.executionId},{prompt:''},{itemRevision:0}]){
        assert.throws(()=>parseRemoteQueueInput({...force,...patch}),/INVALID_REQUEST/);
    }
    const other={...c,binding:'c'.repeat(64)};
    assert.equal(await key(other),undefined);await assert.rejects(apply(force,other),/NOT_FOUND/);
    allowed=false;assert.equal(await key(),undefined);await assert.rejects(apply(force),/STALE_TARGET/);allowed=true;
    live='later';assert.equal(await key(),undefined);await assert.rejects(apply(force),/STALE_TARGET/);live='';
    attempt='retry';assert.notEqual(await key(),forceId);await assert.rejects(apply(force),/STALE_TARGET/);
    await q.pause('manual');await assert.rejects(apply(force),/QUEUE_CONFLICT/);assert.equal(stops,0);
    await apply({...force,queueVersion:q.version,forceId:await key()});assert.equal(stops,1);
    assert.deepEqual(q.snapshot().items.map(i=>i.state),['cancelled','waiting']);assert.equal(q.snapshot().pausedReason,'manual');
    await assert.rejects(apply(force));assert.equal(stops,1);assert.equal(await q.claim(),undefined);
});

/** A stranded logical item is not permission to kill the next CLI run, discard unknown results or replay work. */
test('idle stop binds queue, item, revision, owner and live execution and holds all successors',async t=>{
    const root=await mkdtemp(join(tmpdir(),'idle-stop-'));
    const q=await ChatQueue.open(root,identity,{isCurrent:()=>true,canWrite:()=>true,canDispatchRemote:()=>true});
    t.after(async()=>{await q.close();await rm(root,{recursive:true,force:true});});
    const queueId=q.snapshot().queueId;
    const c:RemoteQueueContext={account:'a'.repeat(64),binding:'b'.repeat(64),editor:'phone',current:()=>true,liveGrant:()=>true,trackEdit(){},endEdit(){},runAfterReply(){}};
    let live='', owned='', releases=0;
    const apply=(input:RemoteQueueInput,ctx=c)=>remoteQueueOperation(q,parseRemoteQueueInput({queueId,...input}),ctx,
        async()=>assert.fail('idle cleanup must not signal a CLI'),()=>live,()=>{},{outcome:id=>id===owned?'unknown':undefined,release:()=>{releases++;}});
    const a=(await apply({op:'submit',submissionId,prompt:'A',draftRevision:1})).dispatch!;
    await q.write(a,()=>({runId:a.executionId}));await q.submit('tail','B');owned=a.executionId;
    const stop={op:'stopItem',itemId:a.itemId,itemRevision:a.revision,queueVersion:q.version} as const;
    assert.throws(()=>parseRemoteQueueInput({...stop,queueId,runId:'unrelated-run-fixture'}),/INVALID_REQUEST/);
    assert.throws(()=>parseRemoteQueueInput({...stop,queueId,itemRevision:0}),/INVALID_REQUEST/);
    assert.equal((await apply({op:'read'})).snapshot?.items[0].canStopItem,true);
    const foreign={...c,binding:'c'.repeat(64)};
    assert.equal((await apply({op:'read'},foreign)).snapshot?.items[0].canStopItem,undefined);
    await assert.rejects(apply(stop,foreign),/NOT_FOUND/);
    await assert.rejects(apply({...stop,queueVersion:q.version-1}),/QUEUE_CONFLICT/);
    await assert.rejects(apply({...stop,itemRevision:a.revision+1}),/QUEUE_CONFLICT/);
    await assert.rejects(apply({...stop,itemId:'different-item-fixture'}),/NOT_FOUND/);
    live='new-live-run-fixture';await assert.rejects(apply(stop),/STALE_TARGET/);live='';
    owned='changed';await assert.rejects(apply(stop),/STALE_TARGET/);owned=a.executionId;
    assert.equal(releases,0);await apply(stop);assert.equal(releases,1);
    assert.deepEqual(q.snapshot().items.map(i=>i.state),['unknown','waiting']);
    await assert.rejects(apply(stop),/QUEUE_CONFLICT/);
    await assert.rejects(apply({op:'resume',queueVersion:q.version}),/REVIEW_REQUIRED/);
    assert.equal(await q.claim(),undefined);
});

/** The continuation target belongs to one committed version, session, binding and physical attempt. */
test('continueItem: no fallback to skip, no stale or unnegotiated write, no original payload',async t=>{
    const root=await mkdtemp(join(tmpdir(),'queue-follow-'));
    const q=await ChatQueue.open(root,identity,{isCurrent:()=>true,canWrite:()=>true,canDispatchRemote:()=>true});
    t.after(async()=>{await q.close();await rm(root,{recursive:true,force:true});});
    let sid='original', live='', allowed=true;
    const c:RemoteQueueContext={account:'a'.repeat(64),binding:'b'.repeat(64),editor:'phone',current:()=>true,liveGrant:()=>true,
        unified:true,continueAllowed:()=>allowed,trackEdit(){},endEdit(){},runAfterReply(){}};
    const apply=(r:RemoteQueueInput,ctx=c)=>remoteQueueOperation(q,parseRemoteQueueInput({queueId:q.id,...r}),ctx,
        async()=>assert.fail('no process stop'),()=>live,()=>{},{outcome:()=>undefined,release(){},session:()=>sid});
    const first=(await apply({op:'submit',submissionId,prompt:'A',draftRevision:1})).dispatch!;
    await q.write(first,()=>({runId:first.executionId}));
    await apply({op:'submit',submissionId:'successor-submission',prompt:'B',draftRevision:1});
    await q.finish(first,'unknown',first.executionId);
    const read=async(ctx=c)=>(await apply({op:'read'},ctx)).snapshot!.items[0];
    const action={op:'continueItem' as const,queueVersion:q.version,itemId:first.itemId,itemRevision:first.revision,continueId:(await read()).continueId};
    assert.match(action.continueId!,/^[a-f0-9]{64}$/);
    for(const patch of [{prompt:''},{images:[]},{runId:'other'},{forceId:action.continueId},{reviewId:first.executionId},
        {op:'reviewResume'},{op:'resume'},{op:'forceNext'},{continueId:'bad'},{itemRevision:0},{queueVersion:-1}]) {
        assert.throws(()=>parseRemoteQueueInput({queueId:q.id,...action,...patch}),/INVALID_REQUEST/);
    }
    for (const ctx of [{...c,unified:false},{...c,continueAllowed:undefined},{...c,binding:'c'.repeat(64)}]) {
        assert.equal((await read(ctx)).continueId,undefined);
        await assert.rejects(apply(action,ctx),/STALE_TARGET|NOT_FOUND/);
    }
    sid='';assert.equal((await read()).continueId,undefined);assert.equal((await read()).reviewId,first.executionId);
    sid='replacement';await assert.rejects(apply(action),/STALE_TARGET/);sid='original';
    live='other';await assert.rejects(apply(action),/STALE_TARGET/);live='';
    const withdrawn=(await apply(action)).dispatch!;allowed=false;
    assert.equal(await q.write(withdrawn,()=>assert.fail('revoked before write')),false);allowed=true;
    assert.equal(q.snapshot().pausedReason,'unknown');await assert.rejects(apply(action),/QUEUE_CONFLICT/);
    const next={...action,queueVersion:q.version,continueId:(await read()).continueId};
    assert.notEqual(next.continueId,action.continueId);
    const grant=(await apply(next)).dispatch!;await assert.rejects(apply(next),/QUEUE_CONFLICT/);
    assert.equal(grant.text,'继续');assert.equal(grant.attachments,undefined);assert.equal(grant.itemId,first.itemId);
    await q.write(grant,()=>({runId:grant.executionId}));assert.equal(await q.claim(),undefined);
    await q.finish(grant,'succeeded',grant.executionId);assert.equal((await q.claim())?.text,'B');
});

/** A recovered checkpoint has no live lease; decisions must bind the exact original execution and never replay it. */
for (const op of ['reviewStop','reviewResume'] as const) test(`${op}: only the current owner may resolve a restarted unknown; preserve its receipt`,async t=>{
    const root=await mkdtemp(join(tmpdir(),'review-queue-'));
    let ready=true, authorized=true, occupied=false, live='', valid=true;
    const gate={isCurrent:()=>true,canWrite:()=>ready,canReview:()=>!occupied,canDispatchRemote:()=>authorized};
    let q=await ChatQueue.open(root,identity,gate);
    t.after(async()=>{await q.close();await rm(root,{recursive:true,force:true});});
    const queueId=q.snapshot().queueId;
    const c:RemoteQueueContext={account:'a'.repeat(64),binding:'b'.repeat(64),editor:'phone',current:()=>valid,liveGrant:()=>authorized,trackEdit(){},endEdit(){},runAfterReply(){}};
    const apply=(input:RemoteQueueInput,ctx=c)=>remoteQueueOperation(q,parseRemoteQueueInput({queueId,...input}),ctx,
        async()=>assert.fail('review must not signal a process'),()=>live,()=>{});
    const a=(await apply({op:'submit',submissionId,prompt:'A',draftRevision:1})).dispatch!;
    if (op==='reviewResume') await q.write(a,()=>({runId:a.executionId}));
    await apply({op:'submit',submissionId:'successor-submission',prompt:'B',draftRevision:1});
    await q.close();q=await ChatQueue.open(root,identity,gate);
    const snap=(await apply({op:'read'})).snapshot!;
    assert.equal(snap.paused,'unknown');assert.equal(snap.waitingCount,1);
    assert.equal(snap.items[0].reviewId,a.executionId);assert.equal(snap.items[0].canStopItem,undefined);
    assert.equal(snap.items[1].reviewId,undefined);
    const action={op,queueVersion:snap.version,itemId:a.itemId,itemRevision:a.revision,reviewId:a.executionId};
    for(const bad of [{reviewId:undefined},{reviewId:'bad'},{runId:'fixture-run-000000'},{queueVersion:undefined},{itemRevision:0},{op:'resume'},{op:'stopItem'}]) {
        assert.throws(()=>parseRemoteQueueInput({queueId,...action,...bad}),/INVALID_REQUEST/);
    }
    const foreign={...c,binding:'c'.repeat(64)};
    assert.equal((await apply({op:'read'},foreign)).snapshot!.items[0].reviewId,undefined);
    await assert.rejects(apply(action,foreign),/NOT_FOUND/);
    await assert.rejects(apply({...action,reviewId:'another-execution-fixture'}),/QUEUE_CONFLICT/);
    await assert.rejects(apply({...action,queueVersion:q.version-1}),/QUEUE_CONFLICT/);
    await assert.rejects(apply({...action,itemRevision:2}),/QUEUE_CONFLICT/);
    await assert.rejects(apply({...action,itemId:snap.items[1].itemId}),/NOT_FOUND/);
    await assert.rejects(apply({op:'resume',queueVersion:q.version}),/REVIEW_REQUIRED/);
    valid=false;await assert.rejects(apply(action),/STALE_TARGET/);valid=true;
    live='other-live-run-fixture';assert.equal((await apply({op:'read'})).snapshot!.items[0].reviewId,undefined);
    await assert.rejects(apply(action),/STALE_TARGET/);live='';
    occupied=true;await assert.rejects(apply(action),/BUSY/);occupied=false;
    ready=false;await assert.rejects(apply(action),/BUSY/);ready=true;
    if(op==='reviewResume') {authorized=false;await assert.rejects(apply(action),/STALE_TARGET/);authorized=true;}
    assert.equal(q.snapshot().activeItemId,a.itemId);assert.equal(q.version,snap.version);
    await apply(action);
    const remaining=(await apply({op:'read'})).snapshot!;
    assert.deepEqual(remaining.items.map(i=>[i.itemId,i.sequence]),[[snap.items[1].itemId,1]]);
    assert.equal(q.snapshot().activeItemId,null);assert.equal(q.version,snap.version+1);
    assert.equal(q.snapshot().pausedReason,op==='reviewStop'?'stopped':null);
    assert.equal((await apply({op:'lookup',submissionId})).receipt?.state,'unknown');
    assert.equal(await q.finish(a,'succeeded',a.executionId),false);
    await assert.rejects(apply(action),/QUEUE_CONFLICT/);
    if(op==='reviewStop') {
        assert.equal(await q.claim(),undefined);await q.close();q=await ChatQueue.open(root,identity,gate);
        assert.equal(q.snapshot().pausedReason,'stopped');assert.equal(q.snapshot().activeItemId,null);
        await apply({op:'resume',queueVersion:q.version});
    }
    const b=(await q.claim())!;assert.equal(b.text,'B');assert.equal(await q.claim(),undefined);
});

/** Stop is correlated to a live run; desktop-only items cannot be acknowledged remotely. */
test('live stop checks the run and queue revision; desktop-only unknowns remain private after the run ends', async t => {
    const root = await mkdtemp(join(tmpdir(),'remote-stop-'));
    const q = await ChatQueue.open(root,identity,{isCurrent:()=>true,canWrite:()=>true});
    t.after(async () => { await q.close(); await rm(root,{recursive:true,force:true}); });
    const c: RemoteQueueContext = {account:'a'.repeat(64),binding:'b'.repeat(64),editor:'phone',current:()=>true,
        liveGrant:()=>true,runAfterReply:()=>{},trackEdit:()=>{},endEdit:()=>{}};
    const a = (await q.submit('desktop-a','A')).dispatch!;
    await q.write(a,()=>({}));
    const run = 'current-run-fixture';
    let stops = 0;
    const apply = (r: RemoteQueueInput) => remoteQueueOperation(q,r,c,async check=>{
        assert.ok(check()); stops++; await q.finish(a,'stopped');
    },()=>stops ? undefined : run,()=>{});
    const queueId = q.snapshot().queueId;
    const stop = {op:'stop',queueVersion:q.version,queueId,runId:run} as const;
    await assert.rejects(apply({...stop,runId:'different-run-fixture'}),/STALE_TARGET/);
    await assert.rejects(apply({...stop,queueVersion:0}),/QUEUE_CONFLICT/);
    assert.equal(stops,0);
    await apply(stop); assert.equal(stops,1);
    assert.equal(q.snapshot().items[0].state,'cancelled');
    assert.equal(q.snapshot().pausedReason,null);
    const b = (await q.submit('desktop-b','B')).dispatch!;
    await assert.rejects(q.write(b,()=>{throw Error('indeterminate transport');}),/unknown/);
    await assert.rejects(apply({op:'resume',queueVersion:q.version,queueId}),/REVIEW_REQUIRED/);
    const restored = (await apply({op:'read'})).snapshot!;
    assert.equal(restored.items[0].reviewId,undefined);
    await assert.rejects(apply({op:'reviewStop',queueId,queueVersion:q.version,itemId:b.itemId,itemRevision:b.revision,reviewId:b.executionId}),/NOT_FOUND/);
    assert.equal(q.snapshot().pausedReason,'unknown');
});

test('queue JPEG and Markdown commit together, support scoped preview, and deduplicate before downloading', async t => {
    const root = await mkdtemp(join(tmpdir(),'queue-jpegs-'));
    let authorized = true;
    let expired = false;
    let calls = 0;
    const jpeg = (r: number) => Buffer.from(encode({width:1,height:1,data:Buffer.from([r,0,0,255])},88).data);
    const name='更新说明.MD';
    const files = [jpeg(60),Buffer.from('# Markdown\n\n说明')];
    const ref = (bytes: Buffer) => `2026-12-11/${createHash('sha256').update(bytes).digest('hex')}`;
    const images = files.map((b,i) => ({ref:ref(b)+(i ? `.${Buffer.from(name).toString('hex')}.md` : '')}));
    const gate = {isCurrent:()=>true,canWrite:()=>true,canDispatchRemote:()=>authorized};
    let q = await ChatQueue.open(root,identity,gate);
    t.after(async () => { await q.close(); await rm(root,{recursive:true,force:true}); });
    const c: RemoteQueueContext = {account:'a'.repeat(64),binding:'b'.repeat(64),editor:'phone',current:()=>authorized,
        liveGrant:()=>authorized,runAfterReply:()=>{},trackEdit:()=>{},endEdit:()=>{},downloadImage:async (id,index)=>{
            calls++;
            if (expired || id !== images[index]?.ref) throw Error('INPUT_IMAGE_UNAVAILABLE');
            return index ? new QueueMarkdown(files[index],name) : new QueueJPEG(files[index],`image-${index+1}.jpg`);
        }};
    const queueId = q.snapshot().queueId;
    const apply = (intent: RemoteQueueInput, context = c) => remoteQueueOperation(q,parseRemoteQueueInput({...intent,queueId}),context,
        async()=>{},()=>undefined,()=>{});
    const draft = {op:'submit',submissionId,prompt:'',draftRevision:0,images} as const;
    await q.pause();
    await assert.rejects(apply(draft,{...c,downloadImage:async (_id,index)=>{
        if (index === 1) throw Error('INPUT_IMAGE_UNAVAILABLE');
        return new QueueJPEG(files[0],'first.jpg');
    }}),/INPUT_IMAGE_UNAVAILABLE/);
    assert.equal((await apply({op:'lookup',submissionId})).receipt,null);
    const receipt = (await apply(draft)).receipt!;
    assert.equal(calls,2);
    expired = true;
    const duplicate = (await apply(draft)).receipt;
    assert.ok(duplicate && 'duplicate' in duplicate && duplicate.duplicate);
    assert.equal(calls,2);
    await assert.rejects(apply({...draft,images:[...images].reverse()}),/SUBMISSION_CONFLICT/);
    const item = (await apply({op:'read'})).snapshot!.items[0];
    const itemId = receipt.itemId;
    assert.equal(item.images?.length,2);
    assert.equal(item.hasLocalAttachments,undefined);
    const doc=item.images![1];
    assert.equal(doc.name,name);
    assert.match(doc.resourceId,/\.md$/);
    let preview: Buffer|undefined;
    const previewInput: RemoteQueueInput={op:'preview',itemId,itemRevision:item.revision,resourceId:doc.resourceId};
    const viewer={...c,sendPreview:async(bytes: Buffer)=>{preview=bytes;}};
    await apply(previewInput,viewer);
    assert.deepEqual(preview,files[1]);
    const itemRevision = (await apply({op:'begin',itemId,itemRevision:item.revision})).itemRevision!;
    await assert.rejects(apply(previewInput,viewer),/NOT_FOUND|QUEUE_CONFLICT/);
    const editing = q.snapshot();
    const save: RemoteQueueInput = {op:'save',itemId,itemRevision,prompt:'updated',images:[images[0]]};
    await assert.rejects(apply(save),/INPUT_IMAGE_UNAVAILABLE/);
    assert.deepEqual(q.snapshot(),editing);
    await assert.rejects(apply(save,{...c,downloadImage:async()=>{authorized=false;return new QueueJPEG(files[0],'revoked.jpg');}}),/STALE_TARGET/);
    authorized = true;
    assert.deepEqual(q.snapshot(),editing);
    await apply({...save,images:[...item.images!].reverse().map(({resourceId})=>({resourceId}))});
    await q.close(); q = await ChatQueue.open(root,identity,gate);
    assert.equal((await apply({op:'lookup',submissionId})).receipt?.state,'waiting');
    await apply({op:'resume',queueVersion:q.version});
    const grant = (await q.claim())!;
    assert.equal(grant.text,'updated');
    const saved = await q.resolveDispatch(grant);
    assert.deepEqual(await Promise.all(saved.map(a=>readFile(a.path))),[...files].reverse());
    let writes = 0;
    assert.equal(await q.write(grant,(_,attachments)=>{writes++; assert.deepEqual(attachments,saved); return {};}),true);
    assert.equal(writes,1);
});
