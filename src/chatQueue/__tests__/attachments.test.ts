/** @file Durable attachment contract exercised with real private files and an isolated stdin callback. */
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { QueueAttachmentError } from '../attachments';
import { decodeSnapshot, queueKey } from '../model';
import { ChatQueue } from '../queue';
import { QueueStore } from '../store';

const identity = {workspaceId:'fixture',conversationId:'main',generation:'one'};
const key = queueKey(identity);

/** Use a self-contained filesystem and runtime gate for each scenario. */
async function fixture(t: TestContext) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(),'queue-attachments-'));
    const resourceDir = path.join(dir,'chat-queues',`${key}.attachments`);
    const checkpoint = path.join(dir,'chat-queues',`${key}.json`);
    const owners: ChatQueue[] = [];
    const open = async () => {
        const q = await ChatQueue.open(dir,identity,{isCurrent:() => true,canWrite:() => true});
        owners.push(q); return q;
    };
    t.after(async () => { try { for (const q of owners) await q.close(); } finally { await fs.rm(dir,{recursive:true,force:true}); } });
    const file = async (name: string, bytes: string | Buffer) => {
        const dest = path.join(dir,name);
        await fs.writeFile(dest,bytes);
        return {path:dest,name};
    };
    return {dir,resourceDir,checkpoint,open,file};
}

test('reopens a legacy text checkpoint, then freezes an ordered attachment-only revision without exposing original files', async t => {
    const f = await fixture(t), q = await f.open();
    await q.pause(); const a = await q.submit('a','old text');
    const legacy = JSON.parse(await fs.readFile(f.checkpoint,'utf8'));
    assert.equal(legacy.schema,1);
    await q.close();

    const owner = await f.open();
    const png = await f.file('shot.PNG', Buffer.from([0, 1, 255, 34]));
    const source = await f.file('plan.md','old disk text');
    const selection = {...source,startLine:8,endLine:9,startColumn:5,endColumn:2,selectedText:'unsaved α\nselection'};
    const b = await owner.submit('b','',false,[png,selection]);
    assert.equal(b.dispatch,undefined);
    const disk = await new QueueStore(f.dir,key).read();
    assert.equal(disk.schema,2); assert.equal(disk.items[1].text,'');
    // v3.2.118 rejects before parsing any item. Putting the same body in schema 1 must also fail.
    assert.notEqual(disk.schema,1);
    assert.throws(() => decodeSnapshot(JSON.stringify({...disk,schema:1}),key), /Invalid task queue checkpoint/);
    assert.deepEqual(disk.items[1].attachments?.map(v => v.name),['shot.PNG','plan.md']);
    assert.equal(disk.items[1].attachments?.[1].sourcePath,source.path);
    assert.ok(!(await fs.readFile(f.checkpoint,'utf8')).includes('unsaved α'));
    assert.equal((await owner.submit('b','',false,[png])).receipt.duplicate,true);
    assert.equal((await fs.readdir(f.resourceDir)).length,2);
    await fs.unlink(png.path); await fs.writeFile(source.path,'new disk text');
    await owner.close();

    const reopened = await f.open();
    assert.equal(await reopened.claim(),undefined);
    const s = reopened.snapshot(); assert.equal(s.items[0].itemId,a.receipt.itemId);
    await reopened.resume(s.queueVersion);
    const first = (await reopened.claim())!;
    await reopened.write(first,() => ({})); await reopened.finish(first,'succeeded');
    const second = (await reopened.claim())!;
    assert.equal(second.itemId,b.receipt.itemId);
    second.attachments!.reverse(); // Grant objects cannot alter the authoritative revision.
    const resolved = await reopened.resolveDispatch(second);
    assert.deepEqual(resolved.map(v => v.name),['shot.PNG','plan.md']);
    assert.equal(path.extname(resolved[0].path),'.png'); assert.equal(resolved[1].startLine,undefined);
    assert.deepEqual(await fs.readFile(resolved[0].path),Buffer.from([0,1,255,34]));
    assert.equal(await fs.readFile(resolved[1].path,'utf8'),'unsaved α\nselection');
    assert.equal(await reopened.write(second,(grant, files) => {
        assert.equal(grant.text,''); assert.deepEqual(files,resolved); return {};
    }),true);
    await reopened.finish(second,'succeeded');
    assert.deepEqual(await fs.readdir(f.resourceDir),[]);
    assert.equal((await new QueueStore(f.dir,key).read()).schema,2);
});

test('edit atomically replaces an ordered manifest and only releases resources no longer referenced', async t => {
    const f = await fixture(t), q = await f.open();
    const one = await f.file('one.txt','one'), two = await f.file('two.txt','two'), three = await f.file('three.txt','three');
    await q.pause();
    const b = (await q.submit('b','B',false,[one,two])).receipt;
    const c = (await q.submit('c','Follow-up',false,[three])).receipt;
    const original = q.snapshot().items[0].attachments!;
    const other = q.snapshot().items[1].attachments![0];
    const rev = await q.edit('begin',b.itemId,b.revision,'first');
    const before = q.snapshot(), beforeFiles = (await fs.readdir(f.resourceDir)).sort();
    const missing = {path:path.join(f.dir,'gone.txt')};
    await assert.rejects(q.edit('save',b.itemId,rev,'first','bad edit',[three,missing]), QueueAttachmentError);
    await assert.rejects(q.edit('save',b.itemId,rev,'first','foreign resource',[{resourceId:other.id}]), QueueAttachmentError);
    assert.deepEqual(q.snapshot(),before);
    assert.deepEqual(await new QueueStore(f.dir,key).read(),before);
    assert.deepEqual((await fs.readdir(f.resourceDir)).sort(),beforeFiles);
    const saved = await q.edit('save',b.itemId,rev,'first','',[{resourceId:original[1].id},three]);
    const after = q.snapshot();
    assert.deepEqual(after.items.map(i => [i.itemId,i.sequence,i.text]), [[b.itemId,1,''],[c.itemId,2,'Follow-up']]);
    assert.deepEqual(after.items[0].attachments?.map(a => a.name), ['two.txt','three.txt']);
    assert.equal(after.items[0].attachments?.[0].id,original[1].id);
    await assert.rejects(fs.stat(path.join(f.resourceDir,original[0].id)),{code:'ENOENT'});
    await q.edit('remove',b.itemId,saved,'first');
    assert.deepEqual(await fs.readdir(f.resourceDir),[other.id]);
});

for (const damage of ['missing','same-length rewrite'] as const) {
    test(`${damage} at the write boundary cannot send text alone or advance the queue`, async t => {
        const f = await fixture(t), q = await f.open();
        const photo = await f.file('photo.jpg','first');
        const head = (await q.submit('b','Keep this text',false,[photo])).dispatch!;
        await q.submit('c','Must not bypass the head');
        const [resolved] = await q.resolveDispatch(head);
        if (damage === 'missing') await fs.unlink(resolved.path);
        else await fs.writeFile(resolved.path,'other');
        let writes = 0;
        await assert.rejects(q.write(head,() => { writes++; return {}; }),QueueAttachmentError);
        assert.equal(writes,0);
        assert.equal(await q.claim(),undefined);
        await q.close();
        const reopened = await f.open(), s = reopened.snapshot();
        assert.equal(s.pausedReason,'failed');
        assert.deepEqual(s.items.map(i => [i.state,i.text]),[['failed','Keep this text'],['waiting','Must not bypass the head']]);
        assert.equal(s.items[0].failureReason,'attachment-unavailable');
        assert.equal(s.items[0].attachments?.[0].id,head.attachments![0].id);
        assert.equal(await reopened.claim(),undefined);
    });
}

test('history pins survive terminal success and restart, then unreferenced resources are swept', async t => {
    const f = await fixture(t), q = await f.open();
    const input = await f.file('capture.png','image bytes');
    const grant = (await q.submit('a','',false,[input])).dispatch!;
    const [attachment] = await q.resolveDispatch(grant,true);
    await q.write(grant,() => ({}));
    await q.finish(grant,'succeeded');
    const id = grant.attachments![0].id;
    assert.equal(q.snapshot().items[0].attachments,undefined);
    const staged = '37ed4d91-4e6e-4a27-a975-d2df9059d80c.txt';
    await fs.writeFile(path.join(f.resourceDir,staged),'unpublished staging data');
    await q.close();
    const reopened = await f.open();
    assert.deepEqual(await fs.readdir(f.resourceDir),[id]);
    assert.equal(await fs.readFile(attachment.path,'utf8'),'image bytes');
    await reopened.releaseHistoryAttachments(new Set([id]));
    assert.deepEqual(await fs.readdir(f.resourceDir),[]);
});

for (const afterPublish of [false,true]) {
    test(`ambiguous save ${afterPublish ? 'after' : 'before'} rename conserves resources until recovery`, async t => {
        const f = await fixture(t), q = await f.open();
        const input = await f.file('file.txt','snapshot copy');
        const originalSave = QueueStore.prototype.save;
        const save = t.mock.method(QueueStore.prototype,'save',async function(this: QueueStore, state: Parameters<typeof originalSave>[0]) {
            if (afterPublish) await originalSave.call(this,state);
            throw new Error('injected storage failure');
        });
        await assert.rejects(q.submit('a','',false,[input]),/injected storage failure/);
        assert.equal(q.snapshot().items.length,0);
        assert.equal((await fs.readdir(f.resourceDir)).length,1);
        save.mock.restore(); await q.close();
        const reopened = await f.open();
        const s = reopened.snapshot();
        assert.equal(s.items.length,afterPublish ? 1 : 0);
        assert.equal((await fs.readdir(f.resourceDir)).length,afterPublish ? 1 : 0);
        if (afterPublish) {
            assert.equal(s.items[0].state,'unknown');
            assert.equal(s.pausedReason,'unknown');
            assert.equal(await reopened.claim(),undefined);
        }
    });
}


