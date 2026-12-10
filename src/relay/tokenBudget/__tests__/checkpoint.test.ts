/** @file R13: deterministic checkpoint races using independent stores and a temporary workspace only. */
import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {installVscodeStub} from '../../../chat/__tests__/testUtils/vscodeStub';
const stub=installVscodeStub({values:{}});
const {TokenCountStore,createEmptySession}=require('../store') as typeof import('../store');
const {TokenBudgetService}=require('../service') as typeof import('../service');
const bucket=(id:string)=>createEmptySession(id,'fixture','main',200000);

/** Set up one private v1 file; each store sees the same workspace and uses separate memory. */
async function fixture(t:TestContext) {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'r13-budget-'));stub.workspaceFolderFsPath=root;
    const dir=path.join(root,'.LLSOAI'),file=path.join(dir,'token-count.json');await fs.mkdir(dir);
    const saved=bucket('saved');saved.compact.triggerCount=5;
    const seed=JSON.stringify({version:1,lastUpdated:saved.lastUpdated,sessions:{saved},extra:'keep'});
    await fs.writeFile(file,seed);t.after(()=>fs.rm(root,{recursive:true,force:true}));
    return {file,seed,read:async()=>JSON.parse(await fs.readFile(file,'utf8'))};
}

test('R13 cold clean dispose never rewrites an existing checkpoint',async t=>{
    const f=await fixture(t);await new TokenCountStore().dispose();assert.equal(await fs.readFile(f.file,'utf8'),f.seed);
});

test('R13 cold writers retain existing buckets and never overwrite someone else’s temporary file',async t=>{
    const f=await fixture(t);await fs.writeFile(f.file+'.tmp','sentinel');
    const a=new TokenCountStore(), b=new TokenCountStore();a.saveSession(bucket('a'));b.saveSession(bucket('b'));
    await Promise.all([a.dispose(),b.dispose()]);const disk=await f.read();
    assert.deepEqual(Object.keys(disk.sessions).sort(),['a','b','saved']);assert.equal(disk.extra,'keep');
    assert.equal(await fs.readFile(f.file+'.tmp','utf8'),'sentinel');
});

test('R13 manual compact awaits persisted usage and concurrent clicks send only once',async t=>{
    await fixture(t);let sent=0;const service=new TokenBudgetService({configManager:{} as never,commandSender:async()=>{sent++;}});
    try {assert.deepEqual(await Promise.all([service.compactNow('saved'),service.compactNow('saved')]),[true,false]);
        assert.equal(sent,1);assert.equal(service.getSnapshot('saved')?.compact.triggerCount,6);
    } finally {await service.dispose();}
});

test('R13 stale loaded window cannot revive an archived bucket or roll back a peer update',async t=>{
    const f=await fixture(t);const a=new TokenCountStore(), b=new TokenCountStore();await Promise.all([a.load(),b.load()]);
    a.archiveSession('saved');a.saveSession(bucket('peer'));await a.dispose();
    b.saveSession(bucket('local'));await b.dispose();assert.deepEqual(Object.keys((await f.read()).sessions).sort(),['local','peer']);
});

test('R13 failed commit preserves original bytes and retries pending changes after repair',async t=>{
    const f=await fixture(t);const s=new TokenCountStore();s.saveSession(bucket('new'));
    const api=require('node:fs/promises') as typeof fs;const original=api.rename.bind(api);
    const mock=t.mock.method(api,'rename',async (from:Parameters<typeof fs.rename>[0],to:Parameters<typeof fs.rename>[1])=>{
        if(to===f.file)throw Error('fixture write failure');await original(from,to);
    });
    try {await assert.rejects(s.dispose());assert.equal(await fs.readFile(f.file,'utf8'),f.seed);} finally {mock.mock.restore();}
    await s.dispose();assert.deepEqual(Object.keys((await f.read()).sessions).sort(),['new','saved']);
});

test('R13 corrupt or unsupported checkpoint is never mistaken for empty; repair permits retry',async t=>{
    const f=await fixture(t);const s=new TokenCountStore();s.saveSession(bucket('new'));
    for(const raw of ['{','{"version":2,"sessions":{}}']) {
        await fs.writeFile(f.file,raw);await assert.rejects(s.dispose());assert.equal(await fs.readFile(f.file,'utf8'),raw);
    }
    await fs.writeFile(f.file,f.seed);await s.dispose();assert.ok((await f.read()).sessions.saved);
});

/** Pause an actual rename from the debounce timer; shutdown must await both this write and the newer revision. */
test('R13 timer commit racing with a later save and dispose drains both revisions', {timeout:5000}, async t=>{
    const f=await fixture(t);const s=new TokenCountStore();await s.load();
    t.mock.timers.enable({apis:['setTimeout']});
    let entered!:()=>void, resume!:()=>void;
    const committing=new Promise<void>(r=>{entered=r;}), gate=new Promise<void>(r=>{resume=r;});
    const api=require('node:fs/promises') as typeof fs, rename=api.rename.bind(api);const sources:string[]=[];
    t.mock.method(api,'rename',async (from:Parameters<typeof fs.rename>[0],to:Parameters<typeof fs.rename>[1])=>{
        if(to===f.file){sources.push(String(from));if(sources.length===1){entered();await gate;}}
        await rename(from,to);
    });
    const saved=s.getSession('saved')!;saved.current.outputTokens=10;s.saveSession(saved);
    t.mock.timers.tick(200);await committing;
    saved.current.outputTokens=20;s.saveSession(saved);const closed=s.dispose();resume();await closed;
    assert.equal((await f.read()).sessions.saved.current.outputTokens,20);assert.equal(new Set(sources).size,2);
    assert.deepEqual(await fs.readdir(path.dirname(f.file)),['token-count.json']);
});

/** A late disk read must not discard existing history or publish a command for a chat that is no longer selected. */
test('R13 cold usage, manual admission and shutdown share the read barrier',async t=>{
    const f=await fixture(t);let sends=0;const service=new TokenBudgetService({configManager:{getProvider:()=>undefined} as never,commandSender:async()=>{sends++;}});
    let resume!:()=>void;const gate=new Promise<void>(r=>{resume=r;});
    const api=require('node:fs/promises') as typeof fs, original=api.readFile.bind(api);let reads=0;
    t.mock.method(api,'readFile',async (...args:Parameters<typeof fs.readFile>)=>{
        if(args[0]===f.file && ++reads===1) await gate;return original(...args);
    });
    const req={sessionId:'saved',providerId:'fixture',modelId:'main'};
    service.beforeSend({...req,anthropicBody:'{}'});service.afterRecv({...req,usage:{inputTokens:33},requestBodyAtSend:''});
    const admitted=service.compactNow('saved');const closing=service.dispose();
    try {assert.equal(reads,1);assert.equal(sends,0);} finally {resume();}
    assert.equal(await admitted,false);await closing;const saved=(await f.read()).sessions.saved;
    assert.equal(sends,0);assert.equal(saved.current.totalInputForBudget,33);assert.equal(saved.compact.triggerCount,5);
    assert.deepEqual(saved.history.map((entry:{phase:string})=>entry.phase),['request','response']);
});

/** A read error is retryable without recreating the service; a failed admission never writes to the CLI. */
test('R13 failed initial read can be retried by the next manual request',async t=>{
    const f=await fixture(t);let sends=0;const service=new TokenBudgetService({configManager:{} as never,commandSender:async()=>{sends++;}});
    await fs.writeFile(f.file,'{');await assert.rejects(service.compactNow('saved'));assert.equal(sends,0);
    await fs.writeFile(f.file,f.seed);assert.equal(await service.compactNow('saved',()=>false),false);
    assert.equal(await service.compactNow('saved'),true);assert.equal(sends,1);await service.dispose();
});
