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

/** 复现旧版两种超限：前一轮仍有后台卡片，当前单条回复独自超过 64 MiB。 */
test('oversized live replies stay patchable and survive paging without duplicate tool text',async t=>{
    const {store,data,file,bodies}=await fixture(t,0);
    const mib=1024*1024, resultText='界😀\n'+ 'x'.repeat(mib/4);
    const old:EditorConversation['messages'][number]={id:'old',role:'assistant',createdAt:1,pending:false,
        segments:[{kind:'tool',id:'late',tool:{name:'Bash',status:'running'}},
            ...Array.from({length:68},()=>({kind:'markdown' as const,text:resultText}))]};
    const live:EditorConversation['messages'][number]={id:'live',role:'assistant',createdAt:2,pending:true,
        segments:Array.from({length:132},(_,n)=>({id:`call-${n}`,kind:'tool',requestId:`r${n}`,
            tool:{name:'Read',status:'success',detail:'{}',resultText},sourceText:`{}\n\n---\n${resultText}`}))};
    data.messages.push(old,live);data.lastRunState='running';
    await store.save(data);
    assert.equal(data.messages[0],old);assert.equal(data.messages[1],live);
    const first=JSON.parse(await fs.readFile(file,'utf8'));
    assert.equal(first.version,3);assert.equal(first.messages.length,2);
    const ref=first.messages[1].historyBody;
    assert.ok(ref.bytes<35*mib && ref.chunks.length>1);
    assert.ok(ref.chunks.every((p:{bytes:number})=>p.bytes<=512*1024));
    assert.ok((await fs.stat(file)).size<2*mib);
    const files=await fs.readdir(bodies);
    assert.deepEqual((await store.load(true)).messages,[]);
    live.segments.push({kind:'markdown',text:'after checkpoint'});
    data.revision++;await store.save(data);
    assert.deepEqual(await fs.readdir(bodies),files,'append only updates the mutable tail');
    const recovered=await store.load();
    assert.equal(recovered.messages[1].pending,false);
    assert.equal(live.pending,true);
    assert.equal(recovered.messages[1].segments[101].sourceText,live.segments[101].sourceText);
    assert.equal(recovered.messages[1].segments.at(-1)?.text,'after checkpoint');
    assert.equal((await store.page([recovered.messages[0]]))[0].segments[0].tool?.status,'interrupted');
    assert.equal(old.segments[0].tool?.status,'running');
    old.segments[0].tool={name:'Bash',status:'success',resultText:'late result'};
    live.pending=false;
    data.messages.push({id:'next',role:'user',createdAt:3,segments:[]});
    data.revision++;await store.save(data);
    assert.ok(hasStoredRows(data.messages.slice(0,2)));
    const reopened=await store.load();const view=new ConversationWindow();
    assert.equal(view.latest(reopened.messages)[0].id,'next');
    const [reply]=await store.page(view.older(reopened.messages));
    assert.equal(reply.id,live.id);assert.deepEqual(reply.segments,live.segments);
    const [earlier]=await store.page(view.older(reopened.messages));
    assert.equal(earlier.segments[0].tool?.resultText,'late result');
});

/** 独立覆盖多条小于单条阈值的在途消息，避免总量超过热区时误淘汰工具所有者。 */
test('active history spills to bodies instead of blocking the next save at 80 MiB',async t=>{
    const {store,data,file}=await fixture(t,0);
    const text='x'.repeat(5*1024*1024);
    for(let i=0;i<17;i++)data.messages.push({id:`m${i}`,role:'assistant',createdAt:i,pending:true,segments:[{kind:'markdown',text}]});
    await store.save(data);
    assert.ok((await fs.stat(file)).size<17*1024*1024);
    assert.ok(data.messages.every(row=>row.pending && row.segments[0].text===text));
    data.messages[0].segments.push({kind:'markdown',text:'late'});
    data.revision++;await store.save(data);
    const loaded=await store.load();
    assert.equal((await store.page([loaded.messages[0]]))[0].segments[1].text,'late');
});

/** 跨字节边界的单片段、可逆去重、自定义复制文本、归档和损坏拦截必须一起成立。 */
test('chunked history validates all files and restores exact copy text in standalone archives',async t=>{
    const {store,data,file,dir,bodies}=await fixture(t,0);
    const text='🙂值'.repeat(1300000);
    const row:EditorConversation['messages'][number]={id:'big',role:'assistant',createdAt:2,pending:true,segments:[
        {kind:'markdown',text},
        {kind:'tool',id:'a',sourceText:'same',tool:{name:'Read',status:'success',resultText:'same'}},
        {kind:'tool',id:'b',sourceText:'custom',tool:{name:'Read',status:'success',resultText:'other'}}
    ]};
    data.messages.push(row);await store.save(data);
    const checkpoint=await fs.readFile(file,'utf8');
    const manifest=JSON.parse(checkpoint),ref=manifest.messages[0].historyBody;
    assert.ok(ref.chunks.some((part:{more?:true})=>part.more));
    assert.deepEqual((await store.load()).messages[0].segments,row.segments);
    row.pending=false;data.messages.push({id:'next',role:'user',createdAt:3,segments:[{kind:'text',text:'y'.repeat(8*1024*1024)}]});
    data.revision++;await store.save(data);
    const loaded=await store.load();assert.ok(hasStoredRows([loaded.messages[0]]));
    await store.archive(loaded);
    const folder=path.join(dir,'archive'),archives=await fs.readdir(folder);
    const copy=JSON.parse(await fs.readFile(path.join(folder,archives[0]),'utf8'));
    assert.deepEqual(copy.messages[0],row);assert.equal(copy.version,1);
    const durable=await fs.readFile(file,'utf8');
    const chunk=JSON.parse(durable).messages[0].historyBody.chunks[2];
    await fs.writeFile(path.join(bodies,chunk.sha256+'.json'),Buffer.alloc(chunk.bytes,1));
    await assert.rejects(store.page([loaded.messages[0]]),/checksum/);
    await assert.rejects(store.archive(loaded),/checksum/);
    assert.deepEqual(await fs.readdir(folder),archives);
    assert.equal(await fs.readFile(file,'utf8'),durable);
    ref.chunks.reverse();await fs.writeFile(file,JSON.stringify(manifest));
    await assert.rejects(store.load(true),/Invalid history chunk/);
});

/** 模拟首次转换时中断，失败不得修改旧清单或提前替换内存对象；重试不能丢掉在途补丁。 */
test('failed first chunk publication preserves the checkpoint and retries with live patches',async t=>{
    const {store,data,file}=await fixture(t,1);
    await store.save(data);const original=await fs.readFile(file,'utf8');
    const row:EditorConversation['messages'][number]={id:'chunked',role:'assistant',createdAt:1,pending:true,
        segments:[{kind:'markdown',text:'x'.repeat(9*1024*1024)}]};
    data.messages.push(row);data.revision++;
    const api=require('node:fs/promises') as typeof fs,rename=api.rename.bind(api);
    const fault=t.mock.method(api,'rename',async(from:Parameters<typeof fs.rename>[0],to:Parameters<typeof fs.rename>[1])=>{
        if(String(to).includes('history-bodies'))throw Error('chunk write failed');
        return rename(from,to);
    });
    try {await assert.rejects(store.save(data),/chunk write failed/);} finally {fault.mock.restore();}
    assert.equal(await fs.readFile(file,'utf8'),original);assert.equal(data.messages[1],row);
    const writing=store.save(data);
    row.segments.push({kind:'markdown',text:'late patch'});
    await writing;assert.equal((await store.load()).messages[1].segments.length,1);
    data.revision++;await store.save(data);
    assert.equal((await store.load()).messages[1].segments[1].text,'late patch');
});

/** Never use a stale cached revision as permission to overwrite a changed checkpoint. */
test('external replacement during ownership is detected even if revision was reused', async t=>{
    const {store,data,file}=await fixture(t,2);
    await store.save(data);const other=JSON.stringify({...data,title:'other writer'});
    await fs.writeFile(file+'.other',other);await fs.rename(file+'.other',file);
    data.revision++;await assert.rejects(store.save(data),/changed since load/);
    // 外部替换与磁盘写满不同，手动重启也不能绕过这项检查。
    await assert.rejects(store.verifyRestartOwner(),/changed since load/);
    assert.equal(await fs.readFile(file,'utf8'),other);
});
