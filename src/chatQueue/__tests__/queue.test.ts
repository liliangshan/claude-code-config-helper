/** @file Isolated filesystem + fake stdin contract for desktop chat queues. No VS Code, provider or real CLI. */
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { test, type TestContext } from 'node:test';
import { spawnSync } from 'node:child_process';
import { ChatQueue, LegacyTurn } from '../queue';
import { Dispatch, QueueIdentity, queueKey } from '../model';
import { QueueStore } from '../store';
import { DesktopSubmissions, observeSubmission } from '../submissions';
import { desktopQueueView, type QueueMessage } from '../protocol';
import { randomUUID } from 'node:crypto';

const main: QueueIdentity = {workspaceId:'workspace-1', conversationId:'main', generation:'context-1'};
/** Each test owns a private directory and its own fake run recorder; cleanup never touches workspace data. */
async function fixture(t: TestContext) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-queue-'));
    let current = true, writable = true;
    const writes: string[] = [], handles: ChatQueue[] = [];
    const open = async (id = main) => {
        const q = await ChatQueue.open(dir, id, {isCurrent:() => current, canWrite:() => writable});
        handles.push(q);
        return q;
    };
    t.after(async () => { try { for (const q of handles) await q.close(); } finally { await fs.rm(dir, {recursive:true, force:true}); } });
    const stdin = (d: Dispatch) => { writes.push(d.text); return {runId:d.executionId}; };
    return {dir, open, stdin, writes, current:(v: boolean) => {current = v;}, ready:(v: boolean) => {writable = v;}};
}

test('R06: cold lookup requires original correlation; a durable direct invocation is not a pipe receipt',async t=>{
    const f=await fixture(t),q=await f.open(),journal=new DesktopSubmissions();
    const commit=async(direct:boolean)=>{
        const target={queueId:q.id,submissionId:randomUUID(),receiptKey:randomUUID(),draftRevision:1,viewGeneration:randomUUID()};
        const send={type:'queue/submit' as const,...target,text:direct?'/compact':'sample'};
        const {entry}=journal.begin(send,'main','original')!;
        const granted=await q.submit(target.submissionId,send.text,direct,[],undefined,()=>true,entry.owner);
        const grant=granted.dispatch!;assert.ok(grant);
        assert.ok(await q.write(grant,f.stdin));
        if(direct){const observe=observeSubmission(entry);observe('attempted');observe('confirmed');journal.finishDirect(entry,true);}
        else journal.settle(entry,'saved');
        assert.ok(await q.finish(grant,'succeeded',grant.executionId));
        assert.equal(journal.begin({...send,text:'changed'},'main','original'),undefined);
        return {type:'queue/submissionStatus' as const,...target,requestId:randomUUID()};
    };
    const regular=await commit(false),direct=await commit(true);
    const raw=await fs.readFile(path.join(f.dir,'chat-queues',q.id+'.json'),'utf8');
    assert.ok(!raw.includes(regular.receiptKey) && !JSON.stringify(desktopQueueView(q.snapshot())).includes('desktopReceipt'));
    await q.close();const next=await f.open(),cold=new DesktopSubmissions(),before=next.snapshot();
    const lookup=async(m:typeof regular,area='main',ledger=cold)=>{
        const replies:Extract<QueueMessage,{type:'queue/submissionState'}>[]=[];
        await ledger.lookup({...m,viewGeneration:randomUUID()},area,'replacement',next,()=>true,()=>true,r=>replies.push(r));
        assert.ok(replies.length<=1);return replies[0];
    };
    assert.equal((await lookup(regular)).state,'saved');
    assert.equal((await lookup(direct,'main',journal)).state,'written');
    const ambiguous=await lookup(direct);assert.ok(ambiguous.state==='unknown' && ambiguous.canStartNew);
    assert.equal(await lookup({...regular,draftRevision:2}),undefined);
    assert.equal(await lookup({...regular,receiptKey:randomUUID()}),undefined);assert.equal(await lookup(regular,'left'),undefined);
    await assert.rejects(next.submit(regular.submissionId,'changed',false,[],undefined,undefined,'0'.repeat(64)),/SUBMISSION_CONFLICT/);
    const lock=t.mock.method(QueueStore.prototype,'check',async()=>{throw Error('unavailable');});
    const unavailable=await lookup(regular);assert.equal(unavailable.state,'unknown');assert.ok(!unavailable.canStartNew);lock.mock.restore();
    assert.deepEqual(next.snapshot(),before);assert.equal(f.writes.length,2);
    await next.pause();assert.ok(!(await lookup(direct)).canStartNew);
});

test('R06: an ambiguous post-rename failure cannot become rejection on a faulted writer',async t=>{
    const f=await fixture(t),q=await f.open(),journal=new DesktopSubmissions();
    const target={queueId:q.id,submissionId:randomUUID(),receiptKey:randomUUID(),draftRevision:1};
    const {entry}=journal.begin({type:'queue/submit',...target,text:'sample'},'editor','view')!;
    const save=QueueStore.prototype.save;
    const sync=t.mock.method(QueueStore.prototype,'save',async function(this:QueueStore,s:Parameters<typeof save>[0]){
        await save.call(this,s);throw Error('sync failed');
    });
    await assert.rejects(q.submit(target.submissionId,'sample',false,[],undefined,()=>true,entry.owner),/sync failed/);
    sync.mock.restore();await journal.failed(entry,q,target.submissionId,()=>true);assert.equal(entry.state,'unknown');
    const states:string[]=[];
    const read=(owner:ChatQueue)=>journal.lookup({type:'queue/submissionStatus',...target,requestId:randomUUID()},'editor','view',owner,
        ()=>true,()=>true,r=>{states.push(r.state);assert.ok(!r.canStartNew);});
    await read(q);await q.close();const recovered=await f.open();await read(recovered);
    assert.deepEqual(states,['unknown','saved']);assert.equal(recovered.snapshot().pausedReason,'unknown');assert.equal(f.writes.length,0);
});

test('R03: admission fence permits terminal commits and cannot turn a disconnected head into a manual pause',{timeout:6000},async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'queue-admission-'));
    let blocked=false,online=true;
    const q=await ChatQueue.open(root,main,{isCurrent:()=>true,admissionBlocked:()=>blocked,canWrite:()=>true,canDispatchRemote:()=>online});
    t.after(async()=>{await q.close();await fs.rm(root,{recursive:true,force:true});});
    const first=(await q.submit('a','sample')).dispatch!;
    const owner={account:'a'.repeat(64),binding:'b'.repeat(64),fingerprint:'c'.repeat(64)};
    await q.submit('b','sample',false,[],{owner,current:()=>true});
    let writes=0;
    blocked=true;
    assert.ok(await q.write(first,g=>{writes++;return {runId:g.executionId};}));
    assert.ok(await q.finish(first,'succeeded',first.executionId));
    const saved=q.snapshot();online=false;
    await assert.rejects(q.submit('c','sample'),/STALE_TARGET/);
    assert.equal(await q.claim(),undefined);assert.deepEqual(q.snapshot(),saved);
    blocked=false;assert.equal(await q.claim(),undefined);
    const offline=q.snapshot();assert.equal(offline.pausedReason,'remote-unavailable');
    await q.holdForSwitch(false);await q.holdForSwitch();assert.deepEqual(q.snapshot(),offline);assert.equal(writes,1);
    t.diagnostic(`R03 queue offline ${JSON.stringify({from:offline.queueVersion,to:q.version,paused:q.snapshot().pausedReason,stdin:writes})}`);
});

test('transient relay occupancy after claim keeps FIFO and cannot requeue a written prompt',async t=>{
    const f=await fixture(t),q=await f.open();
    const first=(await q.submit('a','A')).dispatch!;await q.submit('b','B');f.ready(false);
    assert.equal(await q.deferUnstarted(first),true);assert.equal(q.snapshot().pausedReason,null);
    assert.equal(await q.claim(),undefined);f.ready(true);
    const next=(await q.claim())!;assert.equal(next.itemId,first.itemId);assert.notEqual(next.executionId,first.executionId);
    assert.equal(await q.write(first,f.stdin),false);assert.ok(await q.write(next,f.stdin));
    assert.equal(await q.deferUnstarted(next),false);assert.equal(await q.claim(),undefined);
    await q.finish(next,'succeeded',next.executionId);await q.write((await q.claim())!,f.stdin);
    assert.deepEqual(f.writes,['A','B']);
});

test('R03: validated switch withdraws only unwritten claims and does not rewrite idle or held checkpoints',{timeout:5000},async t=>{
    const f=await fixture(t),q=await f.open();await q.holdForSwitch();assert.equal(q.version,0);
    const first=(await q.submit('a','sample')).dispatch!;assert.ok(q.ownsClaim(first));
    await q.holdForSwitch();const saved=q.snapshot();assert.equal(saved.pausedReason,'stopped');
    assert.equal(saved.items[0].state,'waiting');assert.ok(!q.ownsClaim(first));
    await q.holdForSwitch();assert.deepEqual(q.snapshot(),saved);
    assert.equal(await q.write(first,f.stdin),false);assert.equal(f.writes.length,0);
    await q.resume(q.version);const next=(await q.claim())!;assert.notEqual(next.executionId,first.executionId);
    assert.ok(await q.write(next,f.stdin));await q.finish(next,'succeeded',next.executionId);
    const done=q.snapshot();await q.holdForSwitch();assert.deepEqual(q.snapshot(),done);assert.equal(f.writes.length,1);
});

/** A model save holds off direct sends and dispatch, but cannot release paused work or a missing receipt. */
test('model choice and queue sends serialize without resuming paused or unknown work',async t=>{
    const f=await fixture(t),q=await f.open();
    let release!:()=>void, entered!:()=>void;
    const saving=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
    const change=q.changeChatModel(q.version,()=>true,async check=>{entered();await gate;check();});
    await saving;assert.ok(q.hasWork());
    const sent=q.submit('a','A');release();await change;
    const first=(await sent).dispatch!;await q.write(first,f.stdin);
    await q.finish(first,'unknown',first.executionId);
    await assert.rejects(q.changeChatModel(q.version,()=>true,async()=>assert.fail('changed during review')),/BUSY/);
    await q.resume(q.version,first.executionId);await q.pause();await q.submit('b','B');
    const before=q.snapshot();await q.changeChatModel(q.version,()=>true,async check=>check());
    assert.deepEqual(q.snapshot(),before);assert.equal(await q.claim(),undefined);
    f.current(false);await assert.rejects(q.changeChatModel(q.version,()=>true,async()=>{}),/STALE_TARGET/);
});

test('direct A and duplicate submissions: only committed edited B, then C, each written exactly once', async t => {
    const f = await fixture(t), q = await f.open();
    const [a, duplicateA] = await Promise.all([q.submit('a','A'), q.submit('a','A')]);
    assert.ok(a.dispatch); assert.equal(duplicateA.dispatch, undefined);
    assert.equal(duplicateA.receipt.itemId, a.receipt.itemId);
    assert.equal(q.snapshot().items[0].state, 'dispatching');
    assert.deepEqual(await Promise.all([q.write(a.dispatch, f.stdin), q.write(a.dispatch, f.stdin)]), [true,false]);
    assert.equal(q.snapshot().items[0].state, 'running');
    const [b, again, c] = await Promise.all([q.submit('b','same'), q.submit('b','same'), q.submit('c','same')]);
    assert.equal(b.dispatch, undefined); assert.equal(again.receipt.duplicate, true); assert.equal(again.receipt.itemId, b.receipt.itemId);
    assert.notEqual(c.receipt.itemId, b.receipt.itemId); assert.deepEqual(f.writes,['A']);
    const rev = await q.edit('begin', b.receipt.itemId, 1, 'v');
    await assert.rejects(q.edit('save', b.receipt.itemId, rev, 'other-view', 'bad'));
    await assert.rejects(q.edit('save', b.receipt.itemId, 1, 'v', 'stale'));
    assert.equal(await q.finish(a.dispatch, 'succeeded', 'wrong-run'), false);
    assert.equal(await q.claim(), undefined);
    assert.equal(await q.finish(a.dispatch, 'succeeded', a.dispatch.executionId), true);
    assert.equal(await q.claim(), undefined); // cannot leapfrog an editing head
    await q.edit('save', b.receipt.itemId, rev, 'v', '修改后的 B');
    f.ready(false); assert.equal(await q.claim(), undefined); f.ready(true);
    const [next, redundant] = await Promise.all([q.claim(), q.claim()]);
    assert.ok(next); assert.equal(redundant, undefined); assert.equal(await q.write(next, f.stdin), true);
    assert.equal(await q.finish(a.dispatch, 'succeeded', a.dispatch.executionId), false);
    assert.equal(await q.claim(), undefined);
    assert.equal(await q.finish(next, 'succeeded', next.executionId), true);
    const last = await q.claim(); assert.ok(last); assert.equal(await q.write(last, f.stdin), true);
    assert.equal(await q.finish(last, 'succeeded', last.executionId), true);
    assert.deepEqual(f.writes, ['A','修改后的 B','same']);
    const disk = await new QueueStore(f.dir, queueKey(main)).read();
    assert.deepEqual(disk, q.snapshot()); assert.ok(disk.items.every(i => i.state === 'succeeded' && i.text === undefined));
    assert.equal((await q.submit('b','same')).dispatch, undefined);
});

for (const editFirst of [true,false]) test(`concurrent edit and claim: ${editFirst ? 'edit' : 'dispatch'} wins`, async t => {
    const f = await fixture(t), q = await f.open();
    await q.pause();
    const {receipt:b} = await q.submit('b', 'B'); await q.submit('c', 'C');
    await q.resume(q.snapshot().queueVersion);
    const edit = () => q.edit('begin', b.itemId, b.revision, 'view');
    if (editFirst) {
        const [rev, grant] = await Promise.all([edit(), q.claim()]);
        assert.equal(grant, undefined); assert.equal(q.snapshot().items[0].state,'editing');
        await q.edit('cancel', b.itemId, rev, 'view'); assert.equal((await q.claim())?.text, 'B');
    } else {
        const [grant] = await Promise.all([q.claim(), assert.rejects(edit())]);
        assert.ok(grant); await assert.rejects(q.edit('remove',b.itemId,b.revision,'view'));
        await q.write(grant,f.stdin); assert.deepEqual(f.writes,['B']);
    }
});

test('delete and stale resume do not cancel running work; explicit failure pauses successors', async t => {
    const f = await fixture(t), q = await f.open(), a = (await q.submit('a','A')).dispatch!;
    await q.write(a,f.stdin); const b = (await q.submit('b','B')).receipt;
    await q.submit('c','C'); await q.pause(); const beforeDelete = q.snapshot().queueVersion;
    await q.edit('remove',b.itemId,b.revision,'v'); await assert.rejects(q.resume(beforeDelete));
    assert.equal(q.snapshot().items[0].state,'running'); assert.equal(q.snapshot().items[1].text,undefined);
    await q.finish(a,'failed',a.executionId); assert.equal(q.snapshot().pausedReason,'failed');
    assert.equal(await q.claim(),undefined); await q.resume(q.snapshot().queueVersion);
    assert.equal((await q.claim())?.text,'C'); assert.deepEqual(f.writes,['A']);
});

test('failed text survives reopening but continuing never replays it; removal clears only that item', async t => {
    const f = await fixture(t), q = await f.open();
    const failed = (await q.submit('a','Keep failed text')).dispatch!;
    await q.submit('b','Next task');
    assert.equal(await q.refuse(failed),true);
    await q.close();
    const reopened = await f.open(), before = reopened.snapshot();
    assert.equal(before.pausedReason,'failed');
    assert.deepEqual(before.items.map(i=>[i.state,i.text]),[['failed','Keep failed text'],['waiting','Next task']]);
    assert.equal(await reopened.claim(),undefined);
    await reopened.resume(before.queueVersion);
    assert.equal((await reopened.claim())?.text,'Next task');
    assert.deepEqual(f.writes,[]);
    const item = before.items[0];
    await reopened.edit('remove',item.itemId,item.revision,'v');
    assert.equal(reopened.snapshot().items[0].text,undefined);
    assert.equal(reopened.snapshot().items[1].text,'Next task');
    await reopened.close();
    assert.equal((await f.open()).snapshot().items[0].state,'removed');
});

test('stop closes admission synchronously even for an already scheduled write; target checked again at stdin', async t => {
    const f = await fixture(t), q = await f.open(), a = (await q.submit('a','A')).dispatch!;
    const [wrote] = await Promise.all([q.write(a,f.stdin), q.pause('stopped')]);
    assert.equal(wrote,false); assert.equal(q.snapshot().items[0].state,'waiting'); assert.equal(await q.claim(),undefined);
    await q.resume(q.snapshot().queueVersion); const next = (await q.claim())!;
    assert.notEqual(next.executionId,a.executionId); f.current(false);
    assert.equal(await q.write(next,f.stdin),false); assert.deepEqual(f.writes,[]);
    await assert.rejects(q.submit('b','B')); assert.equal(q.snapshot().items.length,1);
});

/** A confirmed user stop cancels only its own dispatch, without ever lifting an independent hold. */
for (const mode of ['live','manual','detached','unexpected'] as const) test(`active stop: ${mode}`, async t => {
    const f=await fixture(t), q=await f.open();
    const a=(await q.submit('a','A')).dispatch!;await q.write(a,f.stdin);
    const b=(await q.submit('b','B')).receipt;
    if (mode==='manual') await q.pause();
    if (mode==='detached') { await q.edit('begin',b.itemId,b.revision,'view'); await q.detachEditor('view'); }
    assert.equal(await q.finish(a,'stopped','wrong-run'),false);
    assert.equal(await q.finish(a,mode==='unexpected'?'cancelled':'stopped',a.executionId),true);
    const s=q.snapshot();assert.equal(s.items[0].state,'cancelled');assert.equal(s.activeItemId,null);
    assert.equal(s.pausedReason,mode==='live'?null:mode==='unexpected'?'cancelled':'manual');
    assert.equal((await q.claim())?.text,mode==='live'?'B':undefined);
    assert.equal(await q.finish(a,'stopped',a.executionId),false);
});

/** Normal cancellation is not explicit stop evidence. A later result cannot lift a different hold. */
for (const outcome of ['succeeded','stopped','failed','cancelled','unknown','manual'] as const) test(`legacy predecessor: ${outcome}`,async t=>{
    const f=await fixture(t), turn=new LegacyTurn();
    let busy=true;
    const q=await ChatQueue.open(f.dir,main,{isCurrent:()=>true,canWrite:()=>!busy,predecessor:()=>busy?turn:undefined});
    try {
        await q.submit('b','B'); await q.submit('c','C');
        assert.equal(await q.claim(),undefined);
        if(outcome==='manual')await q.pause();
        busy=false; assert.equal(await q.claim(),undefined);
        turn.finish(outcome==='manual'?'succeeded':outcome);turn.finish('succeeded');
        await new Promise(resolve=>setImmediate(resolve));
        const first=await q.claim();
        const advance=outcome==='succeeded'||outcome==='stopped';
        assert.equal(first?.text,advance?'B':undefined);
        if(!advance)assert.equal(q.snapshot().pausedReason,outcome==='unknown'?'untracked':outcome);
    } finally {await q.close();}
});

test('losing an edit lease remains paused after legacy success',async t=>{
    const f=await fixture(t), turn=new LegacyTurn();
    let busy=true;
    const q=await ChatQueue.open(f.dir,main,{isCurrent:()=>true,canWrite:()=>!busy,predecessor:()=>busy?turn:undefined});
    try {
        const {receipt}=await q.submit('b','B');
        await q.edit('begin',receipt.itemId,receipt.revision,'viewer');
        await q.detachEditor('viewer');busy=false;turn.finish('succeeded');
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(await q.claim(),undefined);
        assert.equal(q.snapshot().pausedReason,'manual');
    }finally{await q.close();}
});

test('busy without a bound predecessor is not released by idle alone', async t => {
    const f = await fixture(t), q = await f.open(); f.ready(false);
    const b = await q.submit('b','B'); assert.equal(b.dispatch,undefined);
    f.ready(true); assert.equal(q.snapshot().pausedReason,'untracked'); assert.equal(await q.claim(),undefined);
});

test('second writer denied; workspace, runtime and generation each isolate dispatch and storage', async t => {
    const f = await fixture(t), q = await f.open(); await assert.rejects(f.open(), {code:'EEXIST'});
    const a = (await q.submit('a','A')).dispatch!;
    for (const id of [{...main,workspaceId:'other'}, {...main,conversationId:'editor/../main'}, {...main,generation:'next'}]) {
        const other = await f.open(id); assert.equal(other.snapshot().items.length,0);
        const x = (await other.submit('a','X')).dispatch!; assert.notEqual(x.queueId,a.queueId);
        assert.equal(await other.write(a,f.stdin),false); assert.equal(await other.finish(a,'succeeded'),false);
    }
    assert.deepEqual(f.writes,[]); await q.close(); await assert.rejects(q.submit('c','C'));
});

test('real rename failure does not acknowledge, publish an in-memory item, or leave temporary files', async t => {
    const f = await fixture(t), q = await f.open();
    const dir = path.join(f.dir,'chat-queues'), dest = path.join(dir,`${queueKey(main)}.json`);
    // A directory at the destination forces atomic rename to fail even if the test runs as root.
    await fs.mkdir(dest); const before = q.snapshot();
    await assert.rejects(q.submit('a','A')); assert.deepEqual(q.snapshot(),before);
    assert.ok(!(await fs.readdir(dir)).some(name => name.endsWith('.tmp')));
    await fs.rmdir(dest); await assert.rejects(q.submit('a','A')); await q.close();
    const reopened = await f.open(); assert.equal(reopened.snapshot().items.length,0);
    const a = (await reopened.submit('a','A')).dispatch!; await reopened.write(a,f.stdin); assert.deepEqual(f.writes,['A']);
});

test('post-stdin persistence failure freezes the writer; recovery marks the durable claim unknown', async t => {
    const f = await fixture(t), q = await f.open(), a = (await q.submit('a','A')).dispatch!;
    await q.submit('b','B'); const save = t.mock.method(QueueStore.prototype,'save', async () => { throw new Error('disk full'); });
    await assert.rejects(q.write(a,f.stdin), /disk full/); await assert.rejects(q.write(a,f.stdin));
    save.mock.restore(); await q.close(); const reopened = await f.open();
    const s = reopened.snapshot(); assert.equal(s.items[0].state,'unknown'); assert.equal(s.items[0].execution!.id,a.executionId);
    assert.equal(await reopened.claim(),undefined); assert.equal(await reopened.write(a,f.stdin),false);
    await assert.rejects(reopened.resume(s.queueVersion)); await reopened.resume(s.queueVersion,a.executionId);
    const next = (await reopened.claim())!; assert.equal(await reopened.write(next,f.stdin),true);
    assert.equal(await reopened.finish(a,'succeeded'),false); assert.equal(reopened.snapshot().items[0].state,'unknown');
    assert.deepEqual(f.writes,['A','B']);
});

test('stdin exception after possible delivery is unknown; duplicate submit or write does not replay', async t => {
    const f = await fixture(t), q = await f.open(), a = (await q.submit('a','A')).dispatch!;
    await assert.rejects(q.write(a,d => { f.stdin(d); throw new Error('stream closed'); }), /unknown/);
    assert.equal(q.snapshot().pausedReason,'unknown'); assert.equal((await q.submit('a','A')).dispatch,undefined);
    assert.equal(await q.write(a,f.stdin),false); assert.deepEqual(f.writes,['A']);
});

/** An interrupted click is never permission to replay the original task, even when its files are gone. */
for (const mode of ['pause','switch','refuse','detach','restart','throw','failed'] as const) test(`Continue: ${mode} keeps the successor blocked`,async t=>{
    const f=await fixture(t), q=await f.open(), file=path.join(f.dir,'original.txt');
    await fs.writeFile(file,'original attachment');
    const first=(await q.submit('a','A',false,[{path:file}])).dispatch!;
    await q.write(first,f.stdin);await q.submit('b','B');await q.finish(first,'unknown',first.executionId);
    await fs.unlink(file);let live=true;
    const view=desktopQueueView(q.snapshot());assert.ok(view.canContinue);
    assert.equal(desktopQueueView(q.snapshot(),undefined,undefined,false).canContinue,false);
    const target={...first,version:q.version};f.ready(false);await assert.rejects(q.continueUnknown(target,()=>true),/BUSY/);f.ready(true);
    const grant=await q.continueUnknown(target,()=>live);assert.equal(grant.text,'继续');assert.equal(grant.attachments,undefined);
    assert.deepEqual(await q.resolveDispatch(grant,true),[]);
    if(mode==='pause')await q.pause();
    if(mode==='switch')await q.holdForSwitch();
    if(mode==='refuse')await q.refuse(grant);
    if(mode==='detach')live=false;
    if(mode==='throw')await assert.rejects(q.write(grant,()=>{throw Error('pipe failure');}),/unknown/);
    if(mode==='failed'){
        await q.write(grant,(g,files)=>{assert.deepEqual(files,[]);return f.stdin(g);});
        assert.ok(await q.finish(grant,'failed',grant.executionId));
    }
    if(mode!=='restart')assert.equal(await q.write(grant,f.stdin),false);
    await q.close();const reopened=await f.open(),s=reopened.snapshot();
    assert.deepEqual(s.items.map(i=>[i.text,i.state]),[['A',mode==='failed'?'failed':'unknown'],['B','waiting']]);
    assert.equal(s.items[0].attachments?.length,1);assert.equal(await reopened.claim(),undefined);
    assert.equal(await reopened.write(grant,f.stdin),false);assert.deepEqual(f.writes,mode==='failed'?['A','继续']:['A']);
    if(mode!=='failed')assert.equal(desktopQueueView(s).canContinue,true);
});

test('Continue cannot send into an unverified original claim or a slash command',async t=>{
    const f=await fixture(t), q=await f.open();
    const cmd=(await q.submit('command','/compact',true)).dispatch!;
    await q.write(cmd,f.stdin);await q.finish(cmd,'unknown',cmd.executionId);
    assert.equal(desktopQueueView(q.snapshot()).canContinue,false);
    await assert.rejects(q.continueUnknown({...cmd,version:q.version},()=>true),/QUEUE_CONFLICT/);
    await q.resume(q.version,cmd.executionId);const a=(await q.submit('a','A')).dispatch!;
    await q.close();const reopened=await f.open();assert.equal(desktopQueueView(reopened.snapshot()).canContinue,false);
    await assert.rejects(reopened.continueUnknown({...a,version:reopened.version},()=>true),/QUEUE_CONFLICT/);
    assert.deepEqual(f.writes,['/compact']);
});

test('restart restores last saved edit, pauses waiting work and preserves deduplication', async t => {
    const f = await fixture(t), q = await f.open(); await q.pause(); const b = (await q.submit('b','saved')).receipt;
    await q.resume(q.snapshot().queueVersion); await q.edit('begin',b.itemId,b.revision,'old-view'); await q.close();
    const reopened = await f.open(); const s = reopened.snapshot(); assert.equal(s.pausedReason,'restarted');
    assert.deepEqual([s.items[0].state,s.items[0].text,s.items[0].editor],['waiting','saved',undefined]);
    assert.equal((await reopened.submit('b','saved')).receipt.itemId,b.itemId); assert.equal(await reopened.claim(),undefined);
    await assert.rejects(reopened.edit('remove',b.itemId,b.revision,'old-view'));
});

for (const afterWrite of [false,true]) test(`owner process exits ${afterWrite ? 'after' : 'before'} stdin: no replay on takeover`,
    {skip: !['darwin','linux'].includes(process.platform) && 'Unverifiable dead owners are retained on this platform'}, async t => {
    const f = await fixture(t);
    const child = spawnSync(process.execPath,['-e',`
        const { ChatQueue } = require(process.argv[1]);
        (async () => {
            const q = await ChatQueue.open(process.argv[2], JSON.parse(process.argv[3]), {isCurrent:()=>true, canWrite:()=>true});
            const {dispatch} = await q.submit('a','A'); await q.submit('b','B');
            if (process.argv[4] === 'true') await q.write(dispatch,d => { require('node:fs').writeSync(1,d.text); return {}; });
            process.exit(0); // deliberately DO NOT close the owner's lock
        })().catch(() => process.exit(1));
    `, require.resolve('../queue'),f.dir,JSON.stringify(main),String(afterWrite)], {encoding:'utf8',timeout:10000});
    assert.equal(child.status,0,child.stderr); assert.equal(child.stdout,afterWrite ? 'A' : '');
    const reopened = await f.open(), s = reopened.snapshot();
    assert.equal(s.items[0].state,'unknown'); assert.equal(s.items[0].execution!.stage,afterWrite ? 'written' : 'claimed');
    assert.equal(s.items[1].state,'waiting'); assert.equal(await reopened.claim(),undefined);
    assert.equal((await reopened.submit('a','A')).dispatch,undefined);
    assert.equal(await reopened.write({queueId:s.queueId, executionId:s.items[0].execution!.id},f.stdin),false);
    assert.deepEqual(f.writes,[]);
});

test('malformed checkpoint is retained, not reset to a new dispatchable queue', async t => {
    const f = await fixture(t), q = await f.open(); await q.submit('a','A'); await q.close();
    const file = path.join(f.dir,'chat-queues',`${queueKey(main)}.json`);
    const body = JSON.stringify({...q.snapshot(), activeItemId:null}); await fs.writeFile(file,body);
    await assert.rejects(f.open(), /Invalid task queue checkpoint/); assert.equal(await fs.readFile(file,'utf8'),body);
});
