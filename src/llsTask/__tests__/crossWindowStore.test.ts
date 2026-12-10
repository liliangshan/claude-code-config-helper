/** R08: two independent window stores share one temporary checkpoint, never the user's workflow. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { installVscodeStub } from './vscodeStub';
import type { LlsTaskSnapshot } from '../types';
installVscodeStub();
const { TaskFlowStore } = require('../store') as typeof import('../store');
const { LlsTaskService } = require('../service') as typeof import('../service');

/** Use the same timestamp throughout: wall-clock order cannot decide which window owns a change. */
function snapshot(): LlsTaskSnapshot {
    return {updatedAt:1, planningDocumentPath:'fixture.md', workflow:{title:'fixture', summary:'',
        tasks:['A','B'].map(id=>({id,title:id,description:'',status:'pending'}))}};
}
/** Allocate two unrelated store objects, with one physical v1 file. */
async function windows(t:TestContext) {
    const dir=await fs.mkdtemp(path.join(tmpdir(),'r08-store-')); t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    const file=path.join(dir,'task-flow.json'), a=new TaskFlowStore(file), b=new TaskFlowStore(file);
    await a.save(snapshot());return {file,a,b};
}

test('R08 disjoint edits survive concurrent commits and a later stale close-time flush',async t=>{
    const {file,a,b}=await windows(t);
    const left=(await a.load())!, right=(await b.load())!;
    left.workflow!.tasks[0].status='completed';right.workflow!.tasks[1].status='in_progress';
    await Promise.all([a.save(left),b.save(right)]);
    await a.save(left); await b.save(right);
    const saved=(await new TaskFlowStore(file).load())!;
    assert.deepEqual(saved.workflow!.tasks.map(x=>x.status),['completed','in_progress']);
    assert.equal(saved.planningDocumentPath,'fixture.md');
});

test('R08 conflicting edit and stale clear reject without touching the committed snapshot',async t=>{
    const {file,a,b}=await windows(t);const left=(await a.load())!, right=(await b.load())!;
    left.workflow!.tasks[0].status='completed';right.workflow!.tasks[0].status='in_progress';await a.save(left);
    const committed=await fs.readFile(file);await assert.rejects(b.save(right),/conflict/i);
    await assert.rejects(b.clear(),/conflict/i);assert.ok(committed.equals(await fs.readFile(file)));
    await b.load();await b.clear();await assert.rejects(fs.stat(file),{code:'ENOENT'});
});

test('R08 delayed save cannot resurrect a cleared or identically recreated workflow',async t=>{
    const {file,a,b}=await windows(t);const old=(await b.load())!;
    old.workflow!.tasks[0].status='completed';await a.clear();
    await assert.rejects(b.save(old),/conflict/i);await assert.rejects(fs.stat(file),{code:'ENOENT'});
    await a.save(snapshot());await assert.rejects(b.save(old),/conflict/i);
    assert.equal((await new TaskFlowStore(file).load())?.workflow?.tasks[0].status,'pending');
});

test('R08 late flush from a restored service cannot overwrite a replacement window',async t=>{
    const {file,a,b}=await windows(t);const service=new LlsTaskService({getResolvedUiLanguage:()=> 'en'} as never,b);
    try {
        assert.equal(await service.restore(),true);service.updateTaskStatuses([{taskId:'A',status:'completed'}]);
        const current=(await a.load())!;current.workflow!.tasks[0].status='in_progress';await a.save(current);
        await assert.rejects(service.flush(),/conflict/i);
        assert.equal((await new TaskFlowStore(file).load())?.workflow?.tasks[0].status,'in_progress');
    } finally {service.dispose();}
});

test('R08 explicit recreation with identical tasks starts a new workflow and old dispose cannot replay it',async t=>{
    const {file,a,b}=await windows(t);
    const manager={getResolvedUiLanguage:()=> 'en'} as never;
    const owner=new LlsTaskService(manager,a), stale=new LlsTaskService(manager,b);
    assert.ok(await owner.restore());assert.ok(await stale.restore());
    stale.updateTaskStatuses([{taskId:'B',status:'completed'}]);
    owner.createWorkflow(snapshot().workflow);await owner.flush();
    stale.dispose(); // Drain the actual fire-and-forget dispose write via the public shutdown barrier.
    await assert.rejects(stale.flush(),/conflict/i);owner.dispose();
    assert.deepEqual((await new TaskFlowStore(file).load())?.workflow?.tasks.map(task=>task.status),['pending','pending']);
});

test('R08 a window that observed absence cannot recreate a workflow after a peer creates then clears it',async t=>{
    const {file,a,b}=await windows(t);await a.clear();assert.equal(await b.load(),null);
    await a.save(snapshot());await a.clear();await assert.rejects(b.save(snapshot()),/conflict/i);
    assert.equal(await new TaskFlowStore(file).load(),null);
});

test('R08 legacy v1 fields survive a status edit; foreign files and unowned temp files are untouched',async t=>{
    const {file,a,b}=await windows(t);const v=snapshot();
    const legacy={version:1,savedAt:'2025-01-01T00:00:00Z',extra:'keep',snapshot:{...v,additional:'keep',workflow:{...v.workflow!,
        summary:undefined,tasks:v.workflow!.tasks.map(task=>({...task,description:undefined,extraTask:42}))}}};
    await fs.writeFile(file,JSON.stringify(legacy)); await fs.writeFile(file+'.tmp','other writer');
    const first=(await a.load())!,second=(await b.load())!;
    first.workflow!.tasks[0].status='completed';second.workflow!.tasks[1].status='completed';
    await a.save(first);await b.save(second);const result=JSON.parse(await fs.readFile(file,'utf8'));
    assert.deepEqual(result.snapshot.workflow.tasks.map((x:any)=>x.status),['completed','completed']);
    assert.deepEqual([result.version,result.extra,result.snapshot.additional,result.snapshot.workflow.tasks[0].extraTask],[1,'keep','keep',42]);
    assert.equal(await fs.readFile(file+'.tmp','utf8'),'other writer');
});

test('R08 a rejected background clear warns once and shutdown flush cannot acknowledge it as saved',async t=>{
    const {file,a,b}=await windows(t);
    const service=new LlsTaskService({getResolvedUiLanguage:()=> 'en'} as never,b);
    const warnings:string[]=require('vscode').window.warningMessages;
    try {
        assert.ok(await service.restore());const newer=(await a.load())!;
        newer.workflow!.tasks[0].status='completed';await a.save(newer);
        const committed=await fs.readFile(file), before=warnings.length;
        service.clear();await assert.rejects(service.flush(),/conflict/i);
        await assert.rejects(service.flush(),/conflict/i);
        assert.equal(warnings.length,before+1);assert.match(warnings.at(-1)!,/其他窗口/);
        assert.ok(committed.equals(await fs.readFile(file)));
    } finally { service.dispose(); }
});

test('R08 corrupt data stays intact and filesystem write failure is observable',async t=>{
    const {file,a}=await windows(t);await fs.writeFile(file,'bad fixture');assert.equal(await a.load(),null);
    await assert.rejects(a.save(snapshot()));await assert.rejects(a.clear());assert.equal(await fs.readFile(file,'utf8'),'bad fixture');
    const impossible=new TaskFlowStore(path.join(file,'child.json'));await assert.rejects(impossible.save(snapshot()));
});
