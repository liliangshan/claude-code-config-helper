/** R07: exercise actual manager admission and owned close paths with private temporary checkpoints. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { EditorConversationStore, type EditorConversation } from '../store';
const stub = installVscodeStub({values:{claudeCodeConfigHelper:{'chat.editorSessions.maxOpen':1}}});
const vscode = require('vscode');
vscode.ViewColumn = {Active:-1};
const { EditorChatManager } = require('../manager') as typeof import('../manager');
const { EditorChatRuntime } = require('../runtime') as typeof import('../runtime');
const { ChatCliConfigService } = require('../../chat/cli/cliConfig') as typeof import('../../chat/cli/cliConfig');
const { routes } = require('../../chatRuntime/routeState') as typeof import('../../chatRuntime/routeState');

/** Real store/manager and panel event; do not start a real CLI or touch an installed extension. */
async function fixture(t:TestContext) {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(),'r07-owner-')));
    const id=randomUUID(), store=new EditorConversationStore(cwd,id);
    const data:EditorConversation={version:1,conversationId:id,cwd,title:'fixture',createdAt:1,updatedAt:1,revision:0,messages:[],lastRunState:'idle',
        settings:{normalModel:'p/m',taskFlowModel:'',compactionModel:'',autoCompactEnabled:false,subagentsEnabled:false,codePreviewEnabled:false,permissionMode:'acceptEdits',reasoningEffort:'auto',cacheTtl:'default'}};
    await store.acquire(); await store.save(data); await store.release();
    const lock=path.join(await store.resolveDirectory(),'runtime.lock');
    stub.workspaceFolderFsPath=cwd;vscode.workspace.isTrusted=true;
    vscode.Uri.joinPath=(base:{fsPath:string},...parts:string[])=>({fsPath:path.join(base.fsPath,...parts)});
    const errors:string[]=[], owners:InstanceType<typeof EditorChatRuntime>[]=[];
    vscode.window.showErrorMessage=async(m:string)=>{errors.push(m);};vscode.window.showWarningMessage=vscode.window.showErrorMessage;
    let disposePanel=()=>{};
    const panel=()=>({title:'fixture',onDidDispose:(fn:()=>void)=>{disposePanel=fn;},dispose(){},reveal(){},webview:{asWebviewUri:()=>'',onDidReceiveMessage(){},postMessage:async()=>true}} as any);
    vscode.window.createWebviewPanel=panel;
    const manager=new EditorChatManager({extensionUri:{fsPath:path.resolve(__dirname,'../../..')}} as never,{getResolvedUiLanguage:()=> 'en'} as never);
    t.mock.method(EditorChatRuntime.prototype,'start',async function(this:InstanceType<typeof EditorChatRuntime>){owners.push(this);});
    t.mock.method(ChatCliConfigService.prototype,'getConfig',()=>({cliPath:'/fixture'}) as never);
    t.after(async()=>{
        await manager.shutdown().catch(()=>{});
        // Even a failing baseline must release this fixture's timers; the fixture never launches a process.
        for(const rt of owners){const owned=rt as any;clearInterval(owned.checkpoint);await owned.store.release().catch(()=>{});}
        await fs.rm(cwd,{recursive:true,force:true});
    });
    return {cwd,id,data,store,manager,lock,panel,owners,errors,dispose:()=>disposePanel(),entries:(manager as any).active as Map<string,any>};
}

/** A stale lock is not a second session. Reading the list never unlinks it; admission revalidates it. */
for (const mode of ['restore','open'] as const) test(`reboot lock: ${mode} reopens the original editor, not a replacement UUID`,async t=>{
    const probe=require('../../sharedFiles/lockHost') as typeof import('../../sharedFiles/lockHost');
    const earlier={scope:'a'.repeat(64),host:'b'.repeat(32),boot:'c'.repeat(32)};
    const boot=t.mock.method(probe,'lockHost',async()=>earlier);
    const f=await fixture(t);await f.store.acquire();const saved=await fs.readFile(f.lock);await f.store.release();
    await fs.writeFile(f.lock,saved);boot.mock.mockImplementation(async()=>({...earlier,boot:'d'.repeat(32),scope:'e'.repeat(64)}));
    assert.equal((await EditorConversationStore.list(f.cwd))[0].occupied,false);assert.ok((await fs.readFile(f.lock)).equals(saved));
    if(mode==='restore')await f.manager.restore(f.panel(),{cwd:f.cwd,editorConversationId:f.id});
    else await f.manager.open();
    assert.equal(f.owners.length,1);assert.equal(f.owners[0].data.conversationId,f.id);
    assert.ok(!(await fs.readFile(f.lock)).equals(saved));assert.equal((await EditorConversationStore.list(f.cwd))[0].occupied,true);
});

/** An actual close failure consumes the slot until the SAME runtime can confirm stop and release. */
for (const stage of ['stop','release'] as const) test(`R07 manager retries owned ${stage} on admission; no second CLI before release`,async t=>{
    const f=await fixture(t);await f.manager.open(); const rt=f.owners[0],entry=f.entries.get(f.id);
    let mayFinish=false,stops=0,releases=0;
    const ownerStore=(rt as any).store as EditorConversationStore, release=ownerStore.release.bind(ownerStore);
    (rt as any).cli={stop:async()=>{stops++;if(stage==='stop'&&!mayFinish)throw Error('fixture stop');},dispose(){}};
    t.mock.method(ownerStore,'release',async()=>{releases++;if(stage==='release'&&!mayFinish)throw Error('fixture release');await release();});
    f.dispose();await entry.closing?.catch(()=>{});
    assert.equal(rt.ownershipReleased,false);assert.equal(f.entries.size,1);
    await assert.rejects(new EditorConversationStore(f.cwd,f.id).acquire(),{code:'EEXIST'});
    await assert.rejects(f.manager.open());assert.equal(f.owners.length,1);
    if(stage==='stop')assert.equal(releases,0);
    const rev=f.data.revision, finalRevision=rt.data.revision;
    mayFinish=true;await f.manager.open();assert.equal(f.owners.length,2);assert.equal(rt.ownershipReleased,true);
    assert.equal(f.entries.size,1);assert.equal(f.owners[1].data.conversationId,f.id);
    if(stage==='release'){assert.equal(stops,1);assert.equal(rt.data.revision,finalRevision,'retry only unlocks; no repeated final checkpoint');}
    else assert.ok(rt.data.revision>rev);
});

/** The actual close path must not turn a failed unlink into success just because the fd was already closed. */
test('R07 transient unlink error retries the same lock; changed and damaged owners stay blocked',async t=>{
    const f=await fixture(t);await f.store.acquire();const original=await fs.readFile(f.lock,'utf8');
    const api=require('node:fs/promises') as typeof fs, unlink=api.unlink.bind(api);
    let fail=true;t.mock.method(api,'unlink',async (file:Parameters<typeof fs.unlink>[0])=>{if(fail&&file===f.lock)throw Object.assign(Error('busy'),{code:'EBUSY'});return unlink(file);});
    await assert.rejects(f.store.release(),{code:'EBUSY'});fail=false;
    try {
        for(const foreign of ['{broken',JSON.stringify({...JSON.parse(original),ownerToken:randomUUID()})]){
            await fs.writeFile(f.lock,foreign);await assert.rejects(f.store.release());assert.equal(await fs.readFile(f.lock,'utf8'),foreign);
            await assert.rejects(new EditorConversationStore(f.cwd,f.id).acquire(),{code:'EEXIST'});
        }
        await fs.writeFile(f.lock,original);await f.store.release();await assert.rejects(fs.stat(f.lock),{code:'ENOENT'});
    }finally{await f.store.release().catch(()=>{});}
});

/** A vanished lock pathname cannot bypass a stopped-but-unconfirmed local owner, even through another store. */
test('R07 missing lock cannot admit another owner until the original runtime confirms child exit',async t=>{
    const f=await fixture(t);await f.manager.open();const rt=f.owners[0];let exited=false;
    (rt as any).cli={stop:async()=>{if(!exited)throw Error('exit not confirmed');},dispose(){}};
    await fs.unlink(f.lock);f.dispose();await f.entries.get(f.id).closing.catch(()=>{});
    const competitor=new EditorConversationStore(f.cwd,f.id);
    try {
        assert.equal(rt.ownershipReleased,false);assert.equal(f.entries.size,1);
        await assert.rejects(competitor.acquire(),{code:'EEXIST'});
        await assert.rejects(f.manager.open());assert.equal(f.owners.length,1);
        exited=true;await f.manager.open();assert.equal(rt.ownershipReleased,true);assert.equal(f.owners.length,2);
    } finally {exited=true;await competitor.release();}
});

/** An old mtime and a dead-PID response cannot authorize removal of a malformed or already claimed lock. */
test('R07 damaged identity or competing recovery leaves the lock intact',async t=>{
    const f=await fixture(t);const token=randomUUID(), valid=JSON.stringify({ownerToken:token,pid:12345,createdAt:1});
    const probe=t.mock.method(process,'kill',(()=>{throw Object.assign(Error('fixture'),{code:'ESRCH'});}) as typeof process.kill);
    for(const bad of ['{broken',JSON.stringify({pid:12345,createdAt:1,ownerToken:''})]) {
        await fs.writeFile(f.lock,bad);await fs.utimes(f.lock,1,1);
        await assert.rejects(f.store.recover());assert.ok((await fs.readFile(f.lock,'utf8'))===bad);
    }
    assert.equal(probe.mock.callCount(),0);
    await fs.writeFile(f.lock,valid);const claim=path.join(path.dirname(f.lock),`.recover-${token}`);
    await fs.link(f.lock,claim);await assert.rejects(f.store.recover(),{code:'EEXIST'});
    assert.ok((await fs.readFile(f.lock,'utf8'))===valid);await fs.unlink(claim);
    await f.store.recover();await assert.rejects(fs.stat(f.lock),{code:'ENOENT'});
});

/** Restored panels perform the same SID admission checks as new opens, before allocating a runtime. */
for(const blocker of ['sidebar','other-editor'] as const)test(`R07 restore rejects SID already owned by ${blocker}`,async t=>{
    const f=await fixture(t),sid=randomUUID(), other=new EditorConversationStore(f.cwd,randomUUID());
    await f.store.acquire();await f.store.save({...f.data,revision:1,cliSessionId:sid});await f.store.release();
    const saved={...routes.normal};
    try {
        if(blocker==='sidebar'){routes.normal.sessionId=sid;routes.normal.process={isRunning:()=>true} as never;}
        else {await other.acquire();await other.save({...f.data,conversationId:other.id,cliSessionId:sid});}
        await f.manager.restore(f.panel(),{cwd:f.cwd,editorConversationId:f.id});
        assert.equal(f.owners.length,0);assert.equal(f.entries.size,0);assert.equal(f.errors.length,1);
        await assert.rejects(fs.stat(f.lock),{code:'ENOENT'});
    }finally{Object.assign(routes.normal,saved);await other.release();}
});
