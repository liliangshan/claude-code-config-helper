/** @file Isolated history and queue integration fixtures. Never read actual workspace records. */
import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import * as fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import { ChatQueue } from '../queue';
import { historyRootKey, readHistory, writeHistory, writeHistoryRecord, type HistoryWriter } from '../history';

const writer=(project:string,area:HistoryWriter['area']):HistoryWriter=>({
    rootKey:historyRootKey(project),area,write:(id,item)=>writeHistoryRecord(project,id,item)
});

async function fixture(t: TestContext) {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'lls-task-results-')));
    const project = join(root, 'workspace'), other = join(root, 'sibling');
    await Promise.all([fs.mkdir(project),fs.mkdir(other)]);
    const queues: ChatQueue[] = [];
    t.after(async () => {
        try { for (const q of queues) await q.close(); }
        finally { await fs.rm(root,{recursive:true,force:true}); }
    });
    return {root,project,other,queues,dir:join(project,'.LLSOAI','task-history')};
}

const row = (n: number) => ({task:`task-${n}`,result:`result-${n}`,status:'succeeded' as const,completedAt:1800000000000+n,attachments:[]});

test('workspace history is cursor-paged, newest first and private across projects and concurrent writers',async t=>{
    const {project,other,dir} = await fixture(t);
    assert.deepEqual(await readHistory(project),{items:[]});
    assert.deepEqual(await fs.readdir(project),[]);
    await Promise.all(Array.from({length:23},(_,i)=>writeHistory(project,i%2?'main':'parallel',randomUUID(),row(i))));
    await writeHistory(other,'editor',randomUUID(),row(123));
    const first=await readHistory(project);
    assert.equal(first.items.length,10);assert.equal(first.items[0].task,'task-22');assert.ok(first.next);
    await writeHistory(project,'main',randomUUID(),row(24));
    const second=await readHistory(project,first.next), last=await readHistory(project,second.next);
    assert.equal(second.items.length,10);assert.equal(last.items.length,3);assert.equal(last.next,undefined);
    assert.deepEqual([...first.items,...second.items,...last.items].map(i=>i.result),Array.from({length:23},(_,i)=>`result-${22-i}`));
    assert.equal((await readHistory(other)).items.length,1);
    assert.equal((await fs.readdir(dir)).length,24);
    await assert.rejects(readHistory(project,'../outside'));
    await assert.rejects(writeHistory(project,'main','../outside',row(15)));
});

test('only committed terminal executions record the frozen revision and final answer, not stale or intermediate turns',async t=>{
    const {root,project,dir,queues} = await fixture(t);
    const identity={workspaceId:'w',conversationId:'main',generation:'first'};
    let reply='earlier answer';
    const q=await ChatQueue.open(root,identity,{isCurrent:()=>true,canWrite:()=>true,finalReply:()=>reply,
        captureHistory:()=>writer(project,'main')});
    queues.push(q);
    const a=(await q.submit('a','first task')).dispatch!;
    await q.write(a,()=>({runId:a.executionId}));
    q.trackAssistant(a.executionId,{id:'first',role:'assistant',createdAt:1,segments:[{kind:'markdown',text:reply}]});
    const b=(await q.submit('b','old draft')).receipt;
    const rev=await q.edit('begin',b.itemId,b.revision,'test');
    await q.edit('save',b.itemId,rev,'test','edited task');
    assert.equal(await q.finish(a,'succeeded','stale'),false);
    assert.equal((await readHistory(project)).items.length,0);
    await q.finish(a,'succeeded',a.executionId);
    const active=(await q.claim())!;
    await q.write(active,()=>({}));
    assert.equal(await q.finish(a,'succeeded',a.executionId),false);
    await q.finish(active,'unknown');
    assert.equal((await fs.readdir(dir)).length,1);
    q.trackAssistant(a.executionId,{id:'stale',role:'assistant',createdAt:2,segments:[{kind:'text',text:'stale answer'}]});
    q.trackAssistant(active.executionId,{id:'continued',role:'assistant',createdAt:3,segments:[{kind:'text',text:'checking'}]});
    reply='final answer';
    q.trackAssistant(active.executionId,{id:'last',role:'assistant',createdAt:4,segments:[{kind:'text',text:reply}]});
    await q.finish(active,'succeeded');
    const saved=await readHistory(project);
    assert.equal(saved.items.length,2);
    assert.equal(saved.items.find(i=>i.task==='edited task')?.result,reply);
    assert.deepEqual(saved.items.find(i=>i.task==='edited task')?.replies,['checking']);
    assert.doesNotMatch(JSON.stringify(saved),/stale answer/);
    assert.equal(saved.items.find(i=>i.task==='first task')?.result,'earlier answer');
    assert.ok(q.snapshot().items.every(i=>i.text===undefined));
    assert.equal(q.snapshot().pendingResults,undefined);
});

test('R07: unverified failure never borrows a fallback, including a prior physical turn',async t=>{
    const {root,project,queues}=await fixture(t);
    const q=await ChatQueue.open(root,{workspaceId:'fixture',conversationId:'main',generation:'one'},
        {isCurrent:()=>true,canWrite:()=>true,desktopBinding:()=> 'c'.repeat(64),finalReply:()=> 'unrelated',
            captureHistory:()=>writer(project,'main')});
    queues.push(q);
    const d=(await q.submit('task','subject')).dispatch!;
    await q.write(d,()=>({runId:d.executionId}));
    const first={id:'first',role:'assistant' as const,createdAt:1,segments:[{kind:'text' as const,text:'progress'}]};
    const second={...first,id:'second',segments:[{kind:'text' as const,text:'update'}]};
    const a=Symbol(),b=Symbol();q.trackAssistant(d.executionId,first,a);
    q.observeReply(d.executionId,first,a,'succeeded');q.trackAssistant(d.executionId,second,b);
    q.observeReply(d.executionId,first,a,'failed');
    assert.equal(await q.finish(d,'failed',d.executionId),true);
    assert.equal(await q.finish(d,'failed',d.executionId),false);
    const state=q.snapshot(),row=state.displayBatch!.rows[0];
    assert.ok(!row.detailRef && !row.resultPreview && !state.pendingResults?.[0].result);
    assert.equal(state.pausedReason,'failed');
    const saved=await readHistory(project);
    assert.equal(saved.items.length,1);assert.equal(saved.items[0].result,'');
    assert.deepEqual(saved.items[0].replies,['progress','update']);
});

test('failures before delivery and cancellations never archive an unrelated reply; slash commands are omitted',async t=>{
    const {root,project,queues}=await fixture(t);
    const q=await ChatQueue.open(root,{workspaceId:'one',conversationId:'parallel',generation:'q'},
        {isCurrent:()=>true,canWrite:()=>true,finalReply:()=> 'previous turn',
            captureHistory:()=>writer(project,'parallel')});
    queues.push(q);
    const failed=(await q.submit('a','not written')).dispatch!;
    assert.ok(await q.refuse(failed));
    await q.resume(q.version);
    const cancelled=(await q.submit('b','stopped task')).dispatch!;
    await q.write(cancelled,()=>({}));
    q.trackAssistant(cancelled.executionId,{id:'interrupted',role:'assistant',createdAt:1,pending:true,segments:[
        {kind:'markdown',text:'progress before stop'}, {kind:'markdown',text:'hidden',thinking:{text:'hidden',complete:false}}
    ]});
    await q.finish(cancelled,'stopped');
    const command=(await q.submit('command','/compact',true)).dispatch!;
    await q.write(command,()=>({}));
    await q.finish(command,'succeeded');
    const rows=(await readHistory(project)).items;
    assert.equal(rows.length,2);
    assert.equal(rows.find(i=>i.task==='not written')?.status,'failed');
    assert.equal(rows.find(i=>i.task==='stopped task')?.status,'cancelled');
    assert.deepEqual(rows.find(i=>i.task==='stopped task')?.replies,['progress before stop']);
    assert.deepEqual(rows.find(i=>i.task==='not written')?.replies,[]);
    assert.ok(rows.every(i=>!i.result));
});

test('only visible replies go to local history; tools, thinking, errors and prompts never reach the file or receipt',async t=>{
    const {root,project,dir,queues}=await fixture(t);
    const q=await ChatQueue.open(root,{workspaceId:'w',conversationId:'main',generation:'bound'},
        {isCurrent:()=>true,canWrite:()=>true,desktopBinding:()=> 'a'.repeat(64),finalReply:()=> 'done',
            captureHistory:()=>writer(project,'main')});
    queues.push(q);
    const grant=(await q.submit('task','check progress')).dispatch!;
    await q.write(grant,()=>({}));
    q.trackAssistant(grant.executionId,{id:'user',role:'user',createdAt:1,segments:[{kind:'text',text:'omit-user'}]});
    q.trackAssistant(grant.executionId,{id:'current',role:'assistant',createdAt:2,segments:[
        {kind:'text',text:'start',requestId:'one'},
        {kind:'code',language:'ts',text:'const n = 1;',requestId:'one'},
        {kind:'markdown',text:'omit-structured',thinking:{text:'omit-structured',complete:true}},
        {kind:'markdown',text:'omit-by-id',id:'thinking:3:0'},
        {kind:'markdown',text:'> 💭 omit-quote\n> omit-next-line\n\nsecond',requestId:'two'},
        {kind:'fileRef',sourceText:'omit-file'}, {kind:'error',text:'omit-error'},
        {kind:'permission',text:'omit-permission'}, {kind:'usage',text:'omit-usage'},
        {kind:'tool',text:'omit-tool',tool:{name:'Read',status:'success',input:{file:'omit-param'}}},
        {kind:'markdown',text:'updated\npassword=omit-credential\ndata:image/png;base64,QUJDREVGRw=='},
        {kind:'tool'}, {kind:'markdown',text:'<think>omit-inline</think>done'}
    ]});
    await q.finish(grant,'succeeded');
    const files=await fs.readdir(dir);
    assert.equal(files.length,1);
    const raw=await fs.readFile(join(dir,files[0]),'utf8');
    assert.doesNotMatch(raw,/omit-|QUJDREVGRw|💭|<think>/);
    const [item]=(await readHistory(project)).items;
    assert.deepEqual(item.replies?.slice(0,2),['start\n```ts\nconst n = 1;\n```','second']);
    assert.equal(item.replies?.length,3);assert.match(item.replies![2],/^updated\n/);
    assert.equal(item.result,'done');
    assert.equal(q.snapshot().pendingResults?.[0].result,'done');
    assert.doesNotMatch(JSON.stringify(q.snapshot()),/start|second|updated|omit-|replies/);
});

test('older files need no migration; bounded reply arrays never crowd out the final answer',async t=>{
    const {project,dir}=await fixture(t);
    await writeHistory(project,'editor',randomUUID(),{...row(2),replies:['x '.repeat(31900),'y '.repeat(501)]});
    await writeHistory(project,'parallel',randomUUID(),{...row(3),replies:Array(201).fill('ok')});
    for(const [n,replies] of [[1,undefined],[4,'wrong'],[5,[{text:'bad'}]],[6,Array(201).fill('no')],[7,['a'.repeat(64001)]]] as const){
        const item={...row(n),area:'main',truncated:false,replies};
        await fs.writeFile(join(dir,`${item.completedAt}-${randomUUID()}.json`),JSON.stringify(item));
    }
    const {items,partial}=await readHistory(project);
    assert.equal(partial,true);
    assert.deepEqual(items.map(i=>[i.task,i.result,i.truncated,i.replies?.length]),[
        ['task-3','result-3',true,200],['task-2','result-2',true,2],['task-1','result-1',false,0]
    ]);
    assert.equal(items[1].replies?.join('').length,64000);
});

test('ignore invalid records, never follow links, and do not include attachment bodies or credentials',async t=>{
    const {project,other,dir}=await fixture(t);
    await writeHistory(project,'main',randomUUID(),{...row(1),task:'password=synthetic-private',
        result:'data:image/png;base64,QUJDREVGRw==',attachments:['example.txt']});
    await fs.writeFile(join(dir,`1800000000002-${randomUUID()}.json`),'{');
    const foreign=join(other,'outside.json');
    await fs.writeFile(foreign,JSON.stringify({...row(3),area:'main',truncated:false}));
    await fs.link(foreign,join(dir,`1800000000003-${randomUUID()}.json`));
    const page=await readHistory(project);
    assert.equal(page.partial,true);assert.equal(page.items.length,1);
    assert.deepEqual(page.items[0].attachments,['example.txt']);
    assert.doesNotMatch(JSON.stringify(page),/synthetic-private|QUJDREVGRw/);
    await fs.symlink(project,join(other,'.LLSOAI'),process.platform==='win32'?'junction':'dir');
    await assert.rejects(writeHistory(other,'main',randomUUID(),row(4)));
    await assert.rejects(readHistory(other));
});
