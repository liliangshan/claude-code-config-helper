/** Q01: real queue checkpoints, synthetic input and deterministic completion/submit ordering. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { decodeSnapshot, type Dispatch, type QueueSnapshot } from '../model';
import { encodeCheckpoint, projectBatch } from '../batch';
import { ChatQueue } from '../queue';
import { QueueStore } from '../store';

const identity = {workspaceId:'batch-fixture', conversationId:'main', generation:'one'};

function expectBatch(snapshot: QueueSnapshot, ids: string[]) {
    const {displayBatch} = snapshot;
    assert.ok(displayBatch, 'current display batch missing from committed checkpoint');
    assert.equal(displayBatch.id, ids[0]);
    assert.equal(displayBatch.atVersion, snapshot.queueVersion);
    assert.deepEqual(displayBatch.rows.map(row => [row.itemId, row.number]), ids.map((id, i) => [id, i + 1]));
}

async function fixture(t: TestContext, binding?: string) {
    const dir = await mkdtemp(join(tmpdir(), 'queue-batch-'));
    const open = () => ChatQueue.open(dir, identity, {isCurrent:()=>true, canWrite:()=>true, desktopBinding:()=>binding});
    let q = await open();
    const reopen = async () => {
        await q.close();
        q = await open();
        return q;
    };
    t.after(async () => {
        try { await q.close(); } finally { await rm(dir, {recursive:true, force:true}); }
    });
    const writes: string[] = [];
    const write = async (grant?: Dispatch) => {
        assert.ok(grant, 'expected one dispatch');
        assert.equal(await q.write(grant, d => { writes.push(d.text); return {runId:d.executionId}; }), true);
        return grant;
    };
    const finish = async (grant: Dispatch) => {
        assert.equal(await q.finish(grant, 'succeeded', grant.executionId), true);
    };
    const checkpoint = join(dir,'chat-queues',`${q.id}.json`);
    return {q, dir, checkpoint, reopen, writes, write, finish, disk:()=>new QueueStore(dir, q.id).read()};
}

/** Stop at C with A and B committed. Record observations before asserting the new display contract. */
async function throughC(t: TestContext) {
    const f = await fixture(t);
    const {q, write, finish, writes} = f;
    const a = await write((await q.submit('a', 'A')).dispatch);
    const direct = q.snapshot();
    assert.equal(direct.items[0].origin, 'direct');
    const b = await q.submit('b', 'B'), c = await q.submit('c', 'C');
    assert.equal(b.dispatch, undefined); assert.equal(c.dispatch, undefined);
    assert.deepEqual(writes, ['A']);
    const queued = q.snapshot();
    await finish(a);
    const second = await write(await q.claim());
    assert.equal(second.itemId, b.receipt.itemId);
    const afterA = q.snapshot();
    await finish(second);
    const third = await write(await q.claim());
    assert.equal(third.itemId, c.receipt.itemId);
    assert.deepEqual(writes, ['A','B','C']);
    return {...f, direct, queued, afterA, third, ids:[a.itemId, second.itemId, third.itemId]};
}

test('T01: direct A, queued B/C and idle completion stay in place until D commits', async t => {
    const {q, writes, write, finish, disk, direct, queued, afterA, third, ids} = await throughC(t);
    const afterB = q.snapshot();
    await finish(third);
    const completed = await disk();
    assert.deepEqual(completed, q.snapshot());
    assert.equal(q.hasWork(), false); assert.equal(await q.claim(), undefined);
    assert.ok(completed.items.every(i => i.state==='succeeded' && i.text===undefined));
    const d = await write((await q.submit('d','D')).dispatch);
    const replaced = q.snapshot();
    await finish(d);
    assert.equal(await q.claim(), undefined);
    assert.deepEqual(writes, ['A','B','C','D']);
    assert.deepEqual(replaced.items.map(i=>i.sequence), [1,2,3,4]);
    expectBatch(direct, ids.slice(0,1));
    for (const snapshot of [queued, afterA, afterB, completed]) expectBatch(snapshot, ids);
    expectBatch(replaced, [d.itemId]);
    expectBatch(await disk(), [d.itemId]);
});

function barrier() {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    return {wait, release};
}

for (const submitFirst of [true, false]) {
    test(`T02: ${submitFirst ? 'D submit before C finish retains #4' : 'C finish before D submit starts #1'}`, {timeout:10000}, async t => {
        const {q, third, ids, writes, write, finish, disk} = await throughC(t);
        // Hold the first transaction at publication. Its competitor has entered the
        // queue before release, but cannot see or overtake the uncommitted state.
        const entered = barrier(), release = barrier();
        const save = QueueStore.prototype.save;
        const blocked = t.mock.method(QueueStore.prototype, 'save', async function(this: QueueStore, next: QueueSnapshot) {
            entered.release();
            await release.wait;
            return save.call(this, next);
        }, {times:1});
        const before = q.snapshot();
        const submit = () => q.submit('d','D');
        const first = submitFirst ? submit() : finish(third);
        try {
            await entered.wait;
            const second = submitFirst ? finish(third) : submit();
            assert.deepEqual(q.snapshot(), before);
            release.release();
            const results = await Promise.all([first, second]);
            const accepted = results[submitFirst ? 0 : 1];
            assert.ok(accepted);
            assert.equal(!!accepted.dispatch, !submitFirst);
            const expected = [...(submitFirst ? ids : []), accepted.receipt.itemId];
            const committed = await disk();
            const d = await write(accepted.dispatch ?? await q.claim());
            assert.equal(d.itemId, accepted.receipt.itemId);
            await finish(d);
            assert.equal(await q.claim(), undefined);
            assert.deepEqual(writes, ['A','B','C','D']);
            expectBatch(committed, expected);
            expectBatch(q.snapshot(), expected);
        } finally { release.release(); blocked.mock.restore(); }
    });
}

test('T02: replay cannot reset 1/1; simultaneous D/E with identical text open one batch', async t => {
    const {q, write, finish, writes} = await fixture(t);
    const a = await write((await q.submit('a','A')).dispatch);
    await finish(a);
    const completed = q.snapshot();
    const retry = await q.submit('a','A');
    assert.equal(retry.receipt.duplicate, true); assert.equal(retry.receipt.itemId, a.itemId);
    assert.equal(retry.dispatch, undefined); assert.deepEqual(q.snapshot(), completed);
    const [d, duplicate, e] = await Promise.all([q.submit('d','same'), q.submit('d','same'), q.submit('e','same')]);
    assert.ok(d.dispatch); assert.equal(duplicate.dispatch, undefined); assert.equal(e.dispatch, undefined);
    assert.equal(duplicate.receipt.duplicate, true); assert.equal(duplicate.receipt.itemId, d.receipt.itemId);
    assert.notEqual(e.receipt.itemId, d.receipt.itemId);
    const both = q.snapshot();
    assert.equal((await q.submit('a','A')).dispatch, undefined);
    assert.deepEqual(q.snapshot(), both);
    await finish(await write(d.dispatch));
    const last = await write(await q.claim()); assert.equal(last.itemId, e.receipt.itemId);
    await finish(last);
    assert.equal(await q.claim(), undefined); assert.deepEqual(writes, ['A','same','same']);
    expectBatch(completed, [a.itemId]);
    expectBatch(both, [d.receipt.itemId, e.receipt.itemId]);
    expectBatch(q.snapshot(), [d.receipt.itemId, e.receipt.itemId]);
});

test('T03: failure before saving D preserves the committed A/B/C batch in memory and on disk', async t => {
    const {q, third, ids, finish, disk, writes} = await throughC(t);
    await finish(third);
    const completed = await disk();
    const failure = t.mock.method(QueueStore.prototype, 'save', async () => { throw Error('fixture-save-failed'); });
    try { await assert.rejects(q.submit('d','D'), /fixture-save-failed/); }
    finally { failure.mock.restore(); }
    assert.deepEqual(q.snapshot(), completed);
    assert.deepEqual(await disk(), completed);
    assert.deepEqual(writes, ['A','B','C']);
    expectBatch(completed, ids);
});

test('T04: saved edits change one title; removing the first and last rows never recycles numbers', async t => {
    const {q, disk, reopen, write, finish, writes} = await fixture(t);
    await q.pause();
    const a = (await q.submit('a','A')).receipt;
    const b = (await q.submit('b','B')).receipt;
    const c = (await q.submit('c','C')).receipt;
    const edit = await q.edit('begin',b.itemId,b.revision,'view');
    const cancelled = await q.edit('cancel',b.itemId,edit,'view');
    assert.equal(projectBatch(q.snapshot())?.rows[1].title,'B');
    const second = await q.edit('begin',b.itemId,cancelled,'view');
    await assert.rejects(q.edit('save',b.itemId,edit,'view','stale'),/QUEUE_CONFLICT/);
    await q.edit('save',b.itemId,second,'view','B edited');
    await q.edit('remove',a.itemId,a.revision,'view');
    await q.edit('remove',c.itemId,c.revision,'view');
    const saved = await disk();
    assert.equal(saved.displayBatch?.id,a.itemId);
    assert.equal(saved.displayBatch?.nextNumber,4);
    assert.deepEqual(saved.displayBatch?.rows.map(r=>[r.number,r.title]),[[2,'B edited']]);
    const restored = await reopen();
    const d = (await restored.submit('d','D')).receipt;
    const view = projectBatch(restored.snapshot())!;
    assert.equal(view.id,a.itemId); assert.equal(view.currentItemId,b.itemId);
    assert.deepEqual(view.rows.map(r=>[r.number,r.itemId]),[[2,b.itemId],[4,d.itemId]]);
    assert.equal(await restored.claim(),undefined);
    await restored.resume(restored.version);
    await finish(await write(await restored.claim()));
    await finish(await write(await restored.claim()));
    assert.deepEqual(writes,['B edited','D']);
    const done = await disk();
    assert.deepEqual(done.items.map(i=>[i.sequence,i.state]),[[1,'removed'],[2,'succeeded'],[3,'removed'],[4,'succeeded']]);
    assert.equal(projectBatch(done)?.phase,'complete');
    assert.deepEqual(projectBatch(done)?.rows.map(r=>r.number),[2,4]);
});

test('T04: stopped and failed receipts stay visible, not successful or dispatchable; pausing alone does not extend a batch', async t => {
    const {q,write,finish,disk,writes} = await fixture(t);
    const first = await write((await q.submit('a','A')).dispatch);
    const b = (await q.submit('b','B')).receipt;
    await q.submit('c','C');
    await finish(first);
    await q.edit('remove',b.itemId,b.revision,'view');
    const gap = projectBatch(await disk())!;
    assert.deepEqual([gap.completed,gap.total,gap.phase],[1,2,'active']);
    assert.deepEqual(gap.rows.map(row=>[row.number,row.state]),[[1,'succeeded'],[3,'waiting']]);
    const c = await write(await q.claim());
    assert.equal(gap.currentItemId,c.itemId);
    await q.submit('d','D');
    assert.ok(await q.finish(c,'stopped',c.executionId));
    const d = await q.claim(); assert.ok(d);
    assert.ok(await q.refuse(d));
    const ended = projectBatch(await disk())!;
    assert.deepEqual([ended.phase,ended.completed,ended.total,ended.currentItemId],['ended',1,3,undefined]);
    assert.deepEqual(ended.rows.map(r=>[r.number,r.state]),[[1,'succeeded'],[3,'cancelled'],[4,'failed']]);
    assert.equal(q.hasWork(),false);
    const e = (await q.submit('e','E')).receipt;
    expectBatch(q.snapshot(),[e.itemId]);
    assert.equal(q.snapshot().pausedReason,'failed');assert.equal(await q.claim(),undefined);
    await q.edit('remove',d.itemId,d.revision,'view');
    expectBatch(await disk(),[e.itemId]);
    await q.edit('remove',e.itemId,e.revision,'view');
    assert.equal(projectBatch(await disk()),undefined);
    assert.deepEqual(writes,['A','C']);
});

test('T05: reopening a finished batch is read-only; direct-only commands do not open or replace it', async t => {
    const {q,third,ids,finish,write,reopen,checkpoint,writes} = await throughC(t);
    await finish(third);
    const before = await readFile(checkpoint);
    const savedVersion = q.version;
    const save = t.mock.method(QueueStore.prototype,'save');
    const next = await reopen();
    assert.equal(save.mock.callCount(),0);save.mock.restore();
    assert.equal(next.version,savedVersion);assert.ok(before.equals(await readFile(checkpoint)));
    expectBatch(next.snapshot(),ids);
    const command = await write((await next.submit('cmd','/compact',true)).dispatch);
    expectBatch(next.snapshot(),ids);
    await finish(command);
    const again = await reopen();
    expectBatch(again.snapshot(),ids);
    assert.equal(projectBatch(again.snapshot())?.phase,'complete');
    assert.equal(again.hasWork(),false);assert.equal(await again.claim(),undefined);
    const d = (await again.submit('d','D')).receipt;
    expectBatch(again.snapshot(),[d.itemId]);
    assert.deepEqual(writes,['A','B','C','/compact']);
});

/** Multiple physical follow-ups keep one task, one original receipt and one final result. */
test('Continue survives a restart, late evidence, double clicks and a second interrupted turn',async t=>{
    const {q,write,writes,finish,reopen,disk}=await fixture(t,'a'.repeat(64));
    const first=await write((await q.submit('first','original')).dispatch), next=(await q.submit('next','second')).receipt;
    await q.finish(first,'unknown',first.executionId);
    const owner=await reopen(), target={...first,version:owner.version}, current=()=>true;
    for (const bad of [{itemId:next.itemId},{revision:2},{executionId:'old'},{version:0},{queueId:'old'}]) {
        await assert.rejects(owner.continueUnknown({...target,...bad},current),/QUEUE_CONFLICT|STALE_TARGET/);
    }
    const [one,two]=await Promise.allSettled([owner.continueUnknown(target,current),owner.continueUnknown(target,current)]);
    assert.ok(one.status==='fulfilled' && two.status==='rejected');
    const follow=one.value;assert.equal(follow.itemId,first.itemId);assert.ok(follow.continuationId);
    assert.equal(await owner.write(first,()=>assert.fail('stale write')),false);
    assert.equal(await owner.refuse(first),false);assert.equal(await owner.claim(),undefined);
    await write(follow);assert.equal(await owner.finish(first,'succeeded',first.executionId),false);
    assert.equal(await owner.finish(follow,'unknown',follow.executionId),true);
    const second=await owner.continueUnknown({...target,version:owner.version},current);
    assert.notEqual(second.continuationId,follow.continuationId);await write(second);
    assert.equal(await owner.finish(follow,'failed',follow.executionId),false);
    assert.deepEqual((await disk()).pendingResults?.map(e=>e.status),['unknown']);
    assert.deepEqual(projectBatch(await disk())?.rows.map(r=>[r.title,r.state]),[['original','running'],['second','waiting']]);
    await finish(second);const saved=await disk();expectBatch(saved,[first.itemId,next.itemId]);
    assert.deepEqual(saved.pendingResults?.map(e=>e.status),['unknown','succeeded']);
    assert.equal(projectBatch(saved)?.completed,1);await write(await owner.claim());
    assert.deepEqual(writes,['original','继续','继续','second']);
});

for (const written of [false,true]) test(`T05: reopening ${written?'running':'claimed'} work keeps finished rows and review ownership`, async t => {
    const {q,write,finish,reopen,disk,writes} = await fixture(t);
    const a = await write((await q.submit('a','A')).dispatch);
    await q.submit('b','B');
    const c = (await q.submit('c','C')).receipt;
    await q.edit('begin',c.itemId,c.revision,'lost-view');
    await finish(a);
    const b = await q.claim();assert.ok(b);
    if (written) await write(b);
    const previous = q.version;
    const owner = await reopen();
    const recovered = await disk();
    assert.equal(recovered.queueVersion,previous+1);
    expectBatch(recovered,[a.itemId,b.itemId,c.itemId]);
    const view = projectBatch(recovered)!;
    assert.deepEqual(view.rows.map(row=>row.state),['succeeded','unknown','waiting']);
    assert.deepEqual([view.phase,view.completed,view.currentItemId],['active',1,b.itemId]);
    assert.equal(recovered.items[2].editor,undefined);
    assert.equal(await owner.claim(),undefined);
    const d = (await owner.submit('d','D')).receipt;
    expectBatch(owner.snapshot(),[a.itemId,b.itemId,c.itemId,d.itemId]);
    await owner.resume(owner.version,b.executionId);
    const reviewed = await disk();
    assert.equal(reviewed.items[1].state,'unknown');
    assert.equal(projectBatch(reviewed)?.rows[1].state,'skipped');
    assert.equal(projectBatch(reviewed)?.currentItemId,c.itemId);
    assert.equal(await owner.finish(b,'succeeded',b.executionId),false);
    await finish(await write(await owner.claim()));
    await finish(await write(await owner.claim()));
    const ended = projectBatch((await reopen()).snapshot())!;
    assert.deepEqual([ended.phase,ended.completed,ended.total],['ended',3,4]);
    assert.deepEqual(writes,written?['A','B','C','D']:['A','C','D']);
});

test('R11-B: a versioned index stays outside the strict legacy display format; bad proofs keep rows',async t=>{
    const {q,write,finish,writes}=await fixture(t);
    const d=await write((await q.submit('a','A')).dispatch);await q.submit('b','B');await finish(d);
    const source=q.snapshot(),first=source.displayBatch!.rows[0];
    const ref={executionId:d.executionId,completedAt:1800000000000,rootKey:'c'.repeat(64)};
    Object.assign(first,{resultPreview:'preview',previewTruncated:true,detailRef:{...ref,integrity:{version:1,sha256:'f'.repeat(64)}}});
    const bytes=encodeCheckpoint(source),disk=JSON.parse(bytes);
    assert.equal(disk.schema,source.schema);assert.equal(disk.displayBatch.format,1);
    assert.ok(!JSON.stringify(disk.displayBatch).includes('detailRef') && !JSON.stringify(disk.displayBatch).includes('integrity'));
    assert.deepEqual(decodeSnapshot(bytes,q.id),source);
    const index=disk.detailIndex,entry=index.rows[0];
    const expectSummary=(index:unknown)=>{
        const restored=decodeSnapshot(JSON.stringify({...disk,detailIndex:index}),q.id);
        assert.equal(restored.displayBatch!.rows[0].resultPreview,first.resultPreview);
        assert.equal(restored.displayBatch!.rows[0].detailRef,undefined);
        assert.equal(projectBatch(restored)?.rows[0].canReadDetail,false);
        assert.deepEqual(restored.items,source.items);assert.equal(restored.queueVersion,source.queueVersion);
        assert.equal(restored.displayBatch?.rows.length,2);assert.ok(!('detailIndex' in restored));
    };
    for(const bad of [undefined,null,{}, {...index,version:2},{...index,batchId:'other'}, {...index,atVersion:index.atVersion-1},
        {...index,unknown:1},{...index,rows:[entry,entry]}, {...index,rows:[null]}, {...index,rows:[{...entry,itemId:'other'}]},
        {...index,rows:[{...entry,ref:{...entry.ref,executionId:'wrong'}}]}])expectSummary(bad);
    for(const integrity of [undefined,null,{}, {version:2,sha256:'f'.repeat(64)}, {version:1,sha256:'A'.repeat(64)},
        {version:1,sha256:'f'.repeat(63)}, {version:1,sha256:'f'.repeat(65)}, {version:1,sha256:'f'.repeat(64),extra:1}]){
        expectSummary({...index,rows:[{...entry,ref:{...ref,integrity}}]});
    }
    assert.deepEqual(writes,['A']);
});

test('T05: missing, stale or corrupt display data recovers live work only, never repairs execution data', async t => {
    const {q,write,finish,checkpoint,reopen,writes} = await fixture(t);
    const a = await write((await q.submit('a','A')).dispatch);
    const b = (await q.submit('b','B')).receipt;
    const c = (await q.submit('c','C')).receipt;
    await finish(a);
    const source = q.snapshot(), batch = source.displayBatch!;
    const [first,second,third] = batch.rows;
    const detailRef = {executionId:'wrong-run',completedAt:Date.now(),rootKey:'a'.repeat(64)};
    const broken = [undefined,null,42,{...batch,format:2},{...batch,atVersion:source.queueVersion-1},
        {...batch,id:'unknown'},{...batch,nextNumber:3},{...batch,nextNumber:100},{...batch,rows:null},
        {...batch,rows:[first,second]},{...batch,rows:[first,null,third]},{...batch,rows:[first,third,second]},
        {...batch,rows:[first,second,second]},{...batch,rows:[first,{...second,number:1},third]},
        {...batch,rows:[first,{...second,itemId:'other'},third]},
        {...batch,rows:[{...first,detailRef},second,third]},
        {...batch,rows:[{...first,title:'x'.repeat(121)},second,third]},
        {...batch,rows:[{...first,resultPreview:'x'.repeat(161)},second,third]},
        {...batch,rows:[first,{...second,resultPreview:'not executed'},third]},
        {...batch,rows:[{...first,sourcePath:'not-allowed'},second,third]}, {...batch,extra:'unexpected'}];
    for (const displayBatch of broken) {
        const restored = decodeSnapshot(JSON.stringify({...source,displayBatch}),q.id);
        expectBatch(restored,[b.itemId,c.itemId]);
        assert.deepEqual(restored.items,source.items);
        assert.equal(restored.queueVersion,source.queueVersion);
        assert.deepEqual(projectBatch(restored)?.rows.map(row=>row.title),['B','C']);
    }
    assert.throws(()=>decodeSnapshot(JSON.stringify({...source,activeItemId:a.itemId,displayBatch:null}),q.id),/Invalid task queue checkpoint/);
    await q.close();
    await writeFile(checkpoint,JSON.stringify({...source,displayBatch:undefined}));
    const owner = await reopen();
    const saved = owner.snapshot();
    expectBatch(saved,[b.itemId,c.itemId]);
    assert.equal(saved.pausedReason,'restarted'); assert.equal(await owner.claim(),undefined);
    await owner.resume(owner.version);
    await finish(await write(await owner.claim()));
    await finish(await write(await owner.claim()));
    assert.deepEqual(writes,['A','B','C']);
    const complete = owner.snapshot();
    assert.equal(decodeSnapshot(JSON.stringify({...complete,displayBatch:batch}),owner.id).displayBatch,undefined);
});

test('T05: display titles survive release without retaining attachment resources or the original prompt', async t => {
    const {q,dir,write,finish,disk,reopen} = await fixture(t);
    const file = join(dir,'notice.md');
    await writeFile(file,'fixture-only-attachment-content');
    const first = await write((await q.submit('a','',false,[{path:file}])).dispatch);
    const resource = q.snapshot().items[0].attachments![0].id;
    const text = `Inspect ${file} password=fixture-only-credential`;
    await q.submit('b',text);
    await q.submit('c','x'.repeat(119)+'🙂'+'tail');
    await finish(first);
    const b = await write(await q.claim());assert.equal(b.text,text);await finish(b);
    await finish(await write(await q.claim()));
    const state = await disk(), rows = state.displayBatch!.rows;
    assert.deepEqual([rows[0].title,rows[0].attachmentCount],['notice.md',1]);
    assert.equal(rows[2].title,'x'.repeat(119));
    assert.ok(!JSON.stringify(rows).includes(resource) && !JSON.stringify(rows).includes(dir));
    assert.doesNotMatch(JSON.stringify(rows),/fixture-only|sourcePath|historyAttachmentIds/);
    assert.ok(state.items.every(i=>!i.attachments && !i.text));
    assert.deepEqual(await readdir(join(dir,'chat-queues',`${q.id}.attachments`)),[]);
    assert.deepEqual((await reopen()).snapshot().displayBatch,state.displayBatch);
});

test('T05: result acknowledgements are version-neutral, even after the next batch starts', async t => {
    const binding = 'b'.repeat(64);
    const {q,write,finish,disk} = await fixture(t,binding);
    const first = await write((await q.submit('a','A')).dispatch);
    await finish(first);
    const event = q.nextResult(binding)!;
    assert.equal(event.itemId,first.itemId);
    assert.ok(!('displayBatch' in event) && !('title' in event));
    const second = await write((await q.submit('b','B')).dispatch);
    await finish(second);
    const before = q.snapshot();
    await q.ackResult(event);await q.ackResult(event);
    const after = await disk();
    assert.equal(after.queueVersion,before.queueVersion);
    assert.deepEqual(after.displayBatch,before.displayBatch);
    assert.deepEqual(after.items,before.items);
    assert.deepEqual(after.pendingResults?.map(r=>r.itemId),[second.itemId]);
    expectBatch(after,[second.itemId]);
});
