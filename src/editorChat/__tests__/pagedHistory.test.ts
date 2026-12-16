/** @file Offline history migration, ownership, integrity and navigation checks. No user sessions or CLI calls. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { EditorConversationStore, type EditorConversation } from '../store';
import { ConversationWindow } from '../conversationWindow';
import { interruptHistory, hasStoredRows } from '../pagedHistory';

/** Each case owns a separate checkpoint and a real writer, never the open editor's storage. */
async function fixture(t: TestContext, count=165) {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(),'editor-pages-'));
    const id=randomUUID(), store=new EditorConversationStore(cwd,id);
    t.after(async()=>{try { await store.release(); } finally { await fs.rm(cwd,{recursive:true,force:true}); }});
    await store.acquire();
    const dir=await store.resolveDirectory();
    const data:EditorConversation={version:1, conversationId:id, cwd, title:'fixture', revision:1, createdAt:1, updatedAt:1,
        queueGeneration:randomUUID(), cliSessionId:randomUUID(), lastRunState:'idle',
        settings:{normalModel:'p/a',taskFlowModel:'',compactionModel:'',reasoningEffort:'auto',permissionMode:'default',
            subagentsEnabled:false,autoCompactEnabled:false,codePreviewEnabled:false,cacheTtl:'default'},
        messages:Array.from({length:count},(_,i)=>({id:`m${i}`,role:'user',createdAt:i,text:`line ${i}`,segments:[]}))};
    return {store,data,dir,file:path.join(dir,'meta.json'),bodies:path.join(dir,'history-bodies')};
}

test('R08: hydrate the host binding from an immutable page, never from the compact stub',async t=>{
    const {data,store,file,bodies}=await fixture(t);
    const binding={queueId:'a'.repeat(64),itemId:randomUUID(),executionId:randomUUID(),revision:1,digest:'b'.repeat(64)};
    const row=data.messages[0];
    Object.assign(row,{privateAttachmentPrompt:true,attachmentBinding:binding,segments:[{kind:'markdown',text:row.text},
        {kind:'fileRef',text:'sample.txt',filePath:path.join(data.cwd,'private'),sourceText:'hidden'}]});
    await store.save(data);
    const manifest=JSON.parse(await fs.readFile(file,'utf8'));
    assert.ok(manifest.messages[0].privateAttachmentPrompt && !manifest.messages[0].attachmentBinding);
    const serialized=await fs.readFile(path.join(bodies,manifest.messages[0].historyBody.sha256+'.json'),'utf8');
    assert.ok(!serialized.includes('filePath') && !serialized.includes('sourceText'));
    const loaded=await store.load(), first=loaded.messages[0];
    assert.ok(first.privateAttachmentPrompt && hasStoredRows([first]));
    const [full]=await store.page([first]);
    assert.deepEqual(full.attachmentBinding,binding);assert.equal(full.text,row.text);
    assert.deepEqual(full.segments[1],{kind:'fileRef',text:'sample.txt'});
    loaded.revision++; await store.save(loaded);
    assert.deepEqual((await store.page([(await store.load()).messages[0]]))[0],full);
});

test('paging retains identity and drafts stay private; a picker summary cannot replace a history',async t=>{
    const {store,data,dir,file,bodies}=await fixture(t);
    const original=structuredClone(data.messages);
    data.draft={text:'private draft',attachments:[]};await store.save(data);
    assert.ok(hasStoredRows(data.messages));
    const summary=(await EditorConversationStore.list(data.cwd))[0].conversation!;
    assert.deepEqual(summary.messages,[]);
    await assert.rejects(store.save({...summary,revision:2}),/list entry/);
    const loaded=await store.load();assert.equal(loaded.queueGeneration,data.queueGeneration);
    assert.equal(loaded.cliSessionId,data.cliSessionId);assert.equal(loaded.draft,undefined);
    const view=new ConversationWindow();let page=view.latest(loaded.messages),cursor=original.length;
    for(;;){
        assert.deepEqual(await store.page(page),original.slice(cursor-page.length,cursor));cursor-=page.length;
        if(!view.state(loaded.messages).older)break;
        page=view.older(loaded.messages);
    }
    assert.equal(cursor,0);
    const before=await fs.readdir(bodies);loaded.revision++;loaded.title='new title';await store.save(loaded);
    assert.deepEqual(await fs.readdir(bodies),before);
    assert.doesNotMatch(await fs.readFile(file,'utf8'),/private draft/);
    await store.archive(data);
    const folder=path.join(dir,'archive');const [archive]=await fs.readdir(folder);
    const archived=JSON.parse(await fs.readFile(path.join(folder,archive),'utf8'));
    assert.equal(archived.draft,undefined);assert.deepEqual(archived.messages,original);
});

test('a failed publication preserves v1 and retries from the original byte ranges',async t=>{
    const {store,data,file,dir}=await fixture(t,19);
    data.messages[0].text='legacy 😀\\" } ], { "messages": [ \n'.repeat(40000);
    for(const item of data.messages.slice(1))item.text='x'.repeat(1024*1024);
    await fs.writeFile(file,JSON.stringify(data));
    const old=await fs.stat(file);const loaded=await store.load();assert.ok(hasStoredRows(loaded.messages));
    assert.equal((await store.page([loaded.messages[0]]))[0].text,data.messages[0].text);
    const api=require('node:fs/promises') as typeof fs, rename=api.rename.bind(api);
    const fault=t.mock.method(api,'rename',async (from:Parameters<typeof fs.rename>[0],to:Parameters<typeof fs.rename>[1])=>{
        if(to===file)throw Error('synthetic commit failure');return rename(from,to);
    });
    loaded.revision++;
    try {await assert.rejects(store.save(loaded),/synthetic commit failure/);} finally {fault.mock.restore();}
    assert.equal((await fs.stat(file)).ino,old.ino);assert.equal((await store.load()).revision,1);
    assert.equal((await fs.readdir(dir)).some(n=>n.endsWith('.tmp')),false);
    await store.save(loaded);
    const next=await store.load();assert.equal(next.revision,2);
    assert.equal((await store.page([next.messages[0]]))[0].text,data.messages[0].text);
    await assert.rejects(store.save(loaded),/revision conflict/);
});

/** Picker messages must not include engine-generated fragments of a damaged private conversation. */
test('invalid JSON remains untouched and no excerpt appears in the picker', async t => {
    const {store, data, file} = await fixture(t, 1);
    const invalid = '{"version":1,"messages":[private-fixture-value]}';
    await fs.writeFile(file, invalid, {flag:'wx'});
    await assert.rejects(store.load(), /Invalid history JSON/);
    const [entry] = await EditorConversationStore.list(data.cwd);
    assert.match(entry.error!, /Invalid history JSON/);
    assert.doesNotMatch(entry.error!, /private-fixture/);
    assert.equal(await fs.readFile(file, 'utf8'), invalid);
});

/** Corrupt cold data must fail visibly without replacing the last good manifest or archiving empty stubs. */
test('a corrupt history page is not displayed or archived as an empty message',async t=>{
    const {store,data,file,bodies,dir}=await fixture(t);
    await store.save(data);
    const before=await fs.readFile(file,'utf8');
    const ref=JSON.parse(before).messages[0].historyBody;
    await fs.writeFile(path.join(bodies,ref.sha256+'.json'),Buffer.alloc(ref.bytes,32));
    const restored=await store.load();
    await assert.rejects(store.page([restored.messages[0]]),/checksum/);
    await assert.rejects(store.archive(restored),/checksum/);
    assert.deepEqual(await fs.readdir(path.join(dir,'archive')),[]);
    assert.equal(await fs.readFile(file,'utf8'),before);
});

/** Earlier snapshots never clear a result that arrived while their private files were being synced. */
test('a late patch survives queued saves; unfinished tool calls remain resident',async t=>{
    const {store,data}=await fixture(t);
    data.messages[1]={id:'tool',role:'assistant',createdAt:1,segments:[{id:'call',kind:'tool',tool:{name:'Bash',status:'running'}}]};
    const first=store.save(data);
    data.messages[0].text='changed during the write';
    await first;
    assert.equal(data.messages[0].text,'changed during the write');
    assert.equal(data.messages[1].segments[0].tool?.status,'running');
    data.messages[1].segments[0].tool!.status='success';
    data.revision++;await store.save(data);
    const saved=await store.load();const [changed,completed]=await store.page(saved.messages.slice(0,2));
    assert.equal(changed.text,'changed during the write');assert.equal(completed.segments[0].tool?.status,'success');
});

/** Only unfinished calls are interrupted; never promote uncertain work to a successful completion. */
test('restoration marks only pending and running tools and preserves verified evidence',async t=>{
    const {store,data}=await fixture(t,1);
    data.lastRunState='running';
    data.messages[0]={id:'t',role:'assistant',createdAt:1,pending:true,
        segments:(['pending','running','failed','success','permission_denied'] as const).map(status=>({kind:'tool',tool:{name:'Bash',status}}))};
    await store.save(data);
    const restored=await store.load();
    assert.ok(interruptHistory(restored.messages));assert.equal(interruptHistory(restored.messages),false);
    assert.equal(restored.messages[0].pending,false);
    assert.deepEqual(restored.messages[0].segments.map(x=>x.tool?.status),['interrupted','interrupted','failed','success','permission_denied']);
    assert.equal(restored.lastRunState,'running');
});

/** Never use a stale cached revision as permission to overwrite a changed checkpoint. */
test('external replacement during ownership is detected even if revision was reused', async t=>{
    const {store,data,file}=await fixture(t,2);
    await store.save(data);const other=JSON.stringify({...data,title:'other writer'});
    await fs.writeFile(file+'.other',other);await fs.rename(file+'.other',file);
    data.revision++;await assert.rejects(store.save(data),/changed since load/);
    assert.equal(await fs.readFile(file,'utf8'),other);
});
