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
