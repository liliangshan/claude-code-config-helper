/** @file Durable attachment contract exercised with real private files and an isolated stdin callback. */
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import {attachmentRowId, bindAttachments, projectAttachmentRow} from '../attachmentProjection';
import type {ChatMessage} from '../../chat/protocol';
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

test('R08: re-open the exact revision and ordered selections; a new message needs its own binding', async t=>{
    const f=await fixture(t), q=await f.open();
    const left=await f.file('a.md','original'),right=await f.file('b.md','another');
    const grant=(await q.submit('ordered','',false,[{...left,name:'same.md',selectedText:'selection',startLine:2,endLine:3},
        {...right,name:'same.md'}])).dispatch!;
    const files=await q.resolveDispatch(grant,true);
    const id=attachmentRowId(grant), binding=bindAttachments(grant,id);
    const row:ChatMessage={id,role:'user',createdAt:1,segments:[],privateAttachmentPrompt:true,attachmentBinding:binding,text:''};
    const send=(queue:ChatQueue,input=row)=>queue.resendAttachments(input,'next',()=>true);
    await assert.rejects(send(q),QueueAttachmentError);
    await q.write(grant,()=>({runId:grant.executionId}));await q.finish(grant,'succeeded',grant.executionId);
    await q.close();await fs.rename(left.path,left.path+'.moved');await fs.unlink(right.path);
    const owner=await f.open(), version=owner.version;
    const manifest=owner.snapshot().items[0].historyManifest!;
    assert.ok(manifest && !JSON.stringify(manifest).includes(f.dir) && !JSON.stringify(manifest).includes('selection'));
    const next=await send(owner);assert.deepEqual(next.files,files);
    assert.ok(next.binding.digest!==binding.digest && !projectAttachmentRow(row).attachmentBinding);
    assert.ok((await fs.readFile(next.files[0].path,'utf8'))==='selection' && (await fs.readFile(next.files[1].path,'utf8'))==='another');
    await assert.rejects(send(owner,{...row,id:'next'}),QueueAttachmentError);
    assert.deepEqual((await send(owner,{...row,id:'next',attachmentBinding:next.binding})).files,files);
    for (const update of [{queueId:'0'.repeat(64)},{revision:2},{itemId:'foreign'},{executionId:'foreign'},
        bindAttachments({...grant,attachments:grant.attachments!.slice().reverse()},id)]) {
        await assert.rejects(send(owner,{...row,attachmentBinding:{...binding,...update}}),QueueAttachmentError);
    }
    await assert.rejects(owner.resendAttachments(row,'next',()=>false),QueueAttachmentError);
    assert.equal(owner.version,version);
    await owner.releaseHistoryAttachments(new Set([manifest.files[0].id]));
    assert.ok(!owner.snapshot().items[0].historyManifest);await assert.rejects(send(owner),QueueAttachmentError);
});

for(const fault of ['same-size','link','hardlink','removed','manifest','revision','order'] as const){
    test(`R08: reject frozen resource or durable proof damage (${fault})`,async t=>{
        const f=await fixture(t),q=await f.open();
        const a=await f.file('a.txt','one'),b=await f.file('b.txt','two');
        const grant=(await q.submit('proof','body',false,[a,b])).dispatch!;
        const id=attachmentRowId(grant),row:ChatMessage={id,createdAt:1,segments:[],role:'user',privateAttachmentPrompt:true,attachmentBinding:bindAttachments(grant,id)};
        const [copy]=await q.resolveDispatch(grant,true);
        await q.write(grant,()=>({runId:grant.executionId}));await q.finish(grant,'succeeded',grant.executionId);
        const disk=JSON.parse(await fs.readFile(f.checkpoint,'utf8'));
        if(fault==='same-size')await fs.writeFile(copy.path,'two');
        else if(fault==='hardlink')await fs.link(copy.path,path.join(f.dir,'second'));
        else if(fault==='removed'||fault==='link'){
            await fs.unlink(copy.path);if(fault==='link')await fs.symlink(a.path,copy.path);
        }else{
            const item=disk.items[0];
            if(fault==='manifest')delete item.historyManifest;
            if(fault==='revision')item.historyManifest.revision++;
            if(fault==='order')item.historyManifest.files.reverse();
            assert.equal(decodeSnapshot(JSON.stringify(disk),key).items[0].historyManifest,undefined);
            await fs.writeFile(f.checkpoint,JSON.stringify(disk));
        }
        const before=await fs.readFile(f.checkpoint);
        await assert.rejects(q.resendAttachments(row,'next',()=>true));
        assert.ok(before.equals(await fs.readFile(f.checkpoint)));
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


