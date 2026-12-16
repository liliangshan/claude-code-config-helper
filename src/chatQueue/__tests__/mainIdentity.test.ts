/** R02: scoped private bindings and real inter-process queue locks. Synthetic data only. */
import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import * as fs from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {MainIdentityConflict,resolveMainBinding,type MainLocation} from '../mainIdentity';
import {ChatQueue} from '../queue';
import {queueKey} from '../model';
import {OwnedFileLock} from '../../sharedFiles/ownedFileLock';
import checkpoint = require('../../sharedFiles/checkpoint');

async function fixture(t:TestContext){
    const tmp=await fs.mkdtemp(join(tmpdir(),'binding-'));
    const loc:MainLocation={root:join(tmp,'private'),workspaceId:randomUUID(),cwd:join(tmp,'one','project'),configDir:join(tmp,'cli')};
    const sibling=join(tmp,'two','project');
    for(const path of [loc.root,loc.cwd,sibling,loc.configDir!])await fs.mkdir(path,{recursive:true});
    const dir=join(loc.root,'chat-queues'),file=join(dir,'main-bindings.v1.json');
    t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
    const gate={isCurrent:()=>true,canWrite:()=>true};
    return {tmp,loc,dir,file,sibling,gate};
}
const timeout=15000;

test('R02 same SID, equal directory names, separate CLI configuration, storage and canonical aliases',{timeout},async t=>{
    const {loc,tmp,sibling,file}=await fixture(t), sid=randomUUID();
    const ids=new Set<string>();
    for(const site of [loc,{...loc,cwd:sibling},{...loc,configDir:join(tmp,'cli-2')},{...loc,workspaceId:randomUUID()}]){
        const first=await resolveMainBinding(site,sid);ids.add(queueKey(first.identity));
        if(site.configDir!==loc.configDir)await fs.mkdir(site.configDir!);
        assert.deepEqual((await resolveMainBinding(site,sid)).identity,first.identity);
    }
    assert.equal(ids.size,4);
    const alias=join(tmp,'alias');await fs.symlink(loc.cwd,alias,'junction');
    assert.equal((await resolveMainBinding({...loc,cwd:alias},sid)).identity.generation,(await resolveMainBinding(loc,sid)).identity.generation);
    const raw=await fs.readFile(file,'utf8');assert.ok(![sid,loc.cwd,loc.workspaceId,loc.configDir!].some(v=>raw.includes(v)));
    assert.equal(JSON.parse(raw).rows.length,4);
});

test('R02 provisional ownership survives first SID, cannot replace a second owner or a different scope',{timeout},async t=>{
    const {loc,file,sibling}=await fixture(t), sid=randomUUID();
    const first=await resolveMainBinding(loc),saved=first.identity.generation;
    const pointer={scope:first.scope,generation:saved};
    assert.equal((await resolveMainBinding(loc,undefined,{pointer})).identity.generation,saved);
    const bound=await resolveMainBinding(loc,sid,{promote:first});assert.equal(bound.identity.generation,saved);
    assert.equal((await resolveMainBinding(loc,sid,{pointer})).identity.generation,saved);
    const second=await resolveMainBinding(loc,undefined,{fresh:true});assert.notEqual(second.identity.generation,saved);
    const before=await fs.readFile(file);
    await assert.rejects(resolveMainBinding(loc,sid,{promote:second}),MainIdentityConflict);
    await assert.rejects(resolveMainBinding({...loc,cwd:sibling},sid,{promote:second}),MainIdentityConflict);
    await assert.rejects(resolveMainBinding(loc,sid,{pointer:{scope:first.scope,generation:randomUUID()}}),MainIdentityConflict);
    assert.ok(before.equals(await fs.readFile(file)));
});

test('R02 index writer contention, publication failure, corrupt index and missing checkpoint fail closed',{timeout},async t=>{
    const {loc,file,dir,gate}=await fixture(t),sid=randomUUID();
    const a=await resolveMainBinding(loc,sid),before=await fs.readFile(file);
    const lock=new OwnedFileLock(file+'.lock');await lock.acquire();
    try{await assert.rejects(resolveMainBinding(loc,randomUUID()),{code:'EEXIST'});}finally{await lock.release();}
    const replace=checkpoint.replaceCheckpoint;
    const fail=t.mock.method(checkpoint,'replaceCheckpoint',async(...args:Parameters<typeof replace>)=>{
        if(args[0]===file)throw Error('fixture publish');return replace(...args);
    });
    try{await assert.rejects(resolveMainBinding(loc,randomUUID()),/fixture publish/);}finally{fail.mock.restore();}
    assert.ok((await fs.readFile(file)).equals(before));
    assert.equal((await resolveMainBinding(loc,sid)).identity.generation,a.identity.generation);
    const path=join(dir,queueKey(a.identity)+'.json');await fs.unlink(path);
    await assert.rejects(ChatQueue.open(loc.root,a.identity,gate,true),{code:'ENOENT'});
    await assert.rejects(fs.stat(path),{code:'ENOENT'});
    await fs.writeFile(file,'{');await assert.rejects(resolveMainBinding(loc,sid),MainIdentityConflict);
    await fs.unlink(file);await assert.rejects(resolveMainBinding(loc,sid),MainIdentityConflict);
    await assert.rejects(fs.stat(file),{code:'ENOENT'});
});

/** Each helper invocation boots a separate process with its own module singletons.
 * The parent passes only synthetic paths and IDs. The child never prints a transcript. */
const boot=String.raw`
const path=require('node:path'),fs=require('node:fs/promises'),assert=require('node:assert/strict');
const {loc,sid,other,mode,expected}=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
const load=name=>require(path.join(process.argv[1],name));
load('chat/__tests__/testUtils/vscodeStub').installVscodeStub({values:{},workspaceFolderFsPath:loc.cwd});
const rt=load('runtime'),session=load('chatRuntime/chatSession'),life=load('chatRuntime/cliLifecycle');
const queue=load('chatQueue/mainHost'),routes=load('chatRuntime/routeState').routes;
const {ChatViewHost}=load('chat/chatViewHost'),host=new ChatViewHost({});
const store=new (load('chat/cli/sessionStore').ChatCliSessionStore)();
const web=load('chatRuntime/webviewMessages'),live=session.chatSessionState;
const stateFile=path.join(loc.root,'cache.json');let cache,snap,warnings=0,stdin=0;
const open=()=>queue.boundMainQueue();
const noop=()=>{};
(async()=>{
    cache=await fs.readFile(stateFile,'utf8').then(JSON.parse).catch(()=>undefined);
    rt.setExtensionContext({storageUri:{fsPath:loc.root,toString:()=>loc.workspaceId},workspaceState:{
        get:key=>key==='claudeRouter.chat.session.v1'?cache:undefined,
        update:async(key,value)=>{if(key==='claudeRouter.chat.session.v1'){cache=structuredClone(value);await fs.writeFile(stateFile,JSON.stringify(value));}}}});
    host.target={view:{show:noop},webview:{postMessage:async({message})=>{
        if(message.type==='queue/snapshot')snap=message.snapshot;
        if(message.type==='toast' && message.text.includes('未能确认原队列归属'))warnings++;return true;
    }}};
    rt.setChatViewHost(host);
    session.configureChatSession({getModelLabelForRoute:()=>''});
    web.configureWebviewMessages({clearHttpExpectation:noop,cancelPendingResend:noop,cancelAutoContinue:noop});
    life.getChatCliConfigService=()=>({getConfig:()=>({cwd:loc.cwd,cliPath:'fixture',cliEnv:{CLAUDE_CONFIG_DIR:loc.configDir}})});
    life.getChatCliSessionStore=()=>store;
    life.restartChatCliPair=life.stopSidebarForHistorySwitch=async()=>{};
    life.ensureChatCliStarted=async()=>{stdin++;throw Error('unexpected dispatch');};
    session.restorePersistedChatSession();
    await session.ensureSidebarHistoryRestored();
    routes.normal.sessionId=routes.taskFlow.sessionId=live.sessionId||'';
    await host.open(live.messages,'');
    if(mode==='first-init'){
        const events=load('chatRuntime/cliEventHandlers');
        const before=live.queueGeneration;assert.ok(before && !live.sessionId);
        await events.handleParsedCliEvent({type:'session/init',sessionId:sid,launchCwd:loc.cwd,cwd:loc.cwd},'normal');
        assert.equal(live.sessionId,sid);assert.equal(live.queueGeneration,before);
        assert.equal(cache.sessionId,sid);assert.equal(cache.queueGeneration,before);
        const current=await open();assert.equal(current.id,expected);assert.equal(current.snapshot().items.length,1);
        assert.equal(stdin,0);return;
    }
    if(mode==='locked'){
        await assert.rejects(open(),{code:'EEXIST'});return;
    }
    if(mode==='conflict'){
        await assert.rejects(open());return;
    }
    const q=await open();
    await web.handleChatWebviewMessage({type:'queue/read'});
    if(mode==='leave'){
        assert.equal(live.sessionId,sid);assert.equal(q.id,expected);assert.equal(snap.items.length,1);
        await web.handleChatWebviewMessage({type:'session/resume',sessionId:other});
        assert.equal(live.sessionId,other);assert.notEqual(snap.queueId,expected);
    }else if(mode==='return'){
        assert.equal(live.sessionId,other);assert.notEqual(q.id,expected);
        await web.handleChatWebviewMessage({type:'session/resume',sessionId:sid});
        assert.equal(snap.queueId,expected);assert.equal(snap.paused,'manual');assert.equal(snap.items.length,1);
    }else if(mode==='unproven'){
        assert.notEqual(q.id,expected);assert.equal(snap.items.length,0);assert.equal(warnings,1);
    }else if(mode==='unknown'){
        assert.equal(q.id,expected);assert.equal(snap.paused,'unknown');assert.equal(snap.items[0].state,'unknown');
        assert.equal(snap.items[1].state,'waiting');assert.equal(await q.claim(),undefined);
    }else throw Error('fixture mode');
    assert.equal(stdin,0);
})().then(()=>process.exitCode=0,()=>process.exitCode=1).finally(async()=>{
    await queue.closeMainQueue();host.dispose();rt.setChatViewHost(undefined);rt.setExtensionContext(undefined);
});`;

async function hostFixture(t:TestContext,proof=true){
    const f=await fixture(t),sid=randomUUID(),other=randomUUID(),epoch=randomUUID();
    const {loc}=f;
    const {installVscodeStub}=require('../../chat/__tests__/testUtils/vscodeStub') as typeof import('../../chat/__tests__/testUtils/vscodeStub');
    installVscodeStub({values:{}});
    const {resolveClaudeProjectDir}=require('../../chatRuntime/chatSession') as typeof import('../../chatRuntime/chatSession');
    const {ChatCliSessionStore}=require('../../chat/cli/sessionStore') as typeof import('../../chat/cli/sessionStore');
    const dir=resolveClaudeProjectDir(loc.cwd,loc.configDir);await fs.mkdir(dir,{recursive:true});
    for(const id of [sid,other])await fs.writeFile(join(dir,id+'.jsonl'),JSON.stringify({uuid:randomUUID(),type:'user',sessionId:id,message:{content:'sample'}})+'\n');
    const identity={workspaceId:loc.workspaceId,conversationId:'main',generation:'main:'+epoch};
    const expected=queueKey(identity);
    const cache={version:1,updatedAt:1,cwd:loc.cwd,reportedCwd:loc.cwd,sessionId:sid,remoteTargetEpoch:proof?epoch:undefined,
        messages:[{role:'user',id:'sample',segments:[{kind:'text',text:'sample'}],createdAt:1}]};
    await new ChatCliSessionStore().writeSessionId(loc.cwd,sid);
    const cacheFile=join(loc.root,'cache.json');await fs.writeFile(cacheFile,JSON.stringify(cache));
    const run=(mode:string,expectedKey=expected)=>{
        const result=spawnSync(process.execPath,['-e',boot,join(__dirname,'../..')],{
            cwd:loc.cwd,input:JSON.stringify({loc,sid,other,expected:expectedKey,mode}),encoding:'utf8',timeout:6500,
            env:{HOME:f.tmp,USERPROFILE:f.tmp,CLAUDE_CONFIG_DIR:loc.configDir,TMPDIR:f.tmp,PATH:process.env.PATH}});
        assert.equal(result.status,0,mode);
    };
    return {...f,run,cacheFile,expected,identity,sid};
}

test('R02 legacy current pointer migrates in place; separate processes switch A to B, restart, then return to A',{timeout:30000},async t=>{
    const {loc,dir,gate,identity,run,expected,cacheFile}=await hostFixture(t);
    const q=await ChatQueue.open(loc.root,identity,gate);
    try {await q.pause();await q.submit('pending','sample');run('locked');}finally{await q.close();}
    const path=join(dir,expected+'.json');const old=JSON.parse(await fs.readFile(path,'utf8'));
    run('leave');run('return');
    const cache=JSON.parse(await fs.readFile(cacheFile,'utf8'));
    assert.equal(cache.queueGeneration,identity.generation);
    assert.notEqual('main:'+cache.remoteTargetEpoch,identity.generation);
    const saved=JSON.parse(await fs.readFile(path,'utf8'));
    assert.deepEqual(saved.items,old.items);assert.equal(saved.displayBatch.id,old.displayBatch.id);
    const conflicting={...cache,queueGeneration:randomUUID()};
    await fs.writeFile(cacheFile,JSON.stringify(conflicting));run('conflict');
    assert.ok((await fs.readFile(path,'utf8'))===JSON.stringify(saved));
});

test('R02 legacy checkpoint without a verified epoch is preserved and never adopted',{timeout},async t=>{
    const {loc,gate,identity,expected,dir,run}=await hostFixture(t,false);
    const q=await ChatQueue.open(loc.root,identity,gate);
    try {await q.pause();await q.submit('old','sample');}finally{await q.close();}
    const file=join(dir,expected+'.json'),before=await fs.readFile(file);run('unproven');
    assert.ok(before.equals(await fs.readFile(file)));
});

test('R02 running interruption is recovered once as unknown and never replays its successor',{timeout:20000},async t=>{
    const {loc,gate,identity,run}=await hostFixture(t);
    const q=await ChatQueue.open(loc.root,identity,gate);let writes=0;
    try {
        const grant=(await q.submit('a','sample')).dispatch!;
        assert.ok(await q.write(grant,g=>{writes++;return {runId:g.executionId};}));
        await q.submit('b','sample');
    }finally{await q.close();}
    run('unknown');run('unknown');assert.equal(writes,1);
});

test('R02 first SID before Webview startup after restarting an anonymous queue',{timeout:20000},async t=>{
    const {loc,gate,cacheFile,run,sid}=await hostFixture(t);
    const {ChatCliSessionStore}=require('../../chat/cli/sessionStore') as typeof import('../../chat/cli/sessionStore');
    await new ChatCliSessionStore().clearSessionId(loc.cwd);
    const provisional=await resolveMainBinding(loc,undefined,{fresh:true});
    const q=await ChatQueue.open(loc.root,provisional.identity,gate,true);
    try{await q.pause();await q.submit('held','sample');}finally{await q.close();}
    const cache={version:1,updatedAt:1,cwd:loc.cwd,reportedCwd:loc.cwd,remoteTargetEpoch:randomUUID(),
        queueScope:provisional.scope,queueGeneration:provisional.identity.generation,messages:[]};
    await fs.writeFile(cacheFile,JSON.stringify(cache));run('first-init',q.id);
    const reopened=await resolveMainBinding(loc,sid);
    assert.equal(queueKey(reopened.identity),q.id);assert.equal(reopened.provisional,false);
    assert.equal(JSON.parse(await fs.readFile(cacheFile,'utf8')).sessionId,sid);
});
