/** @file R22 offline root, device, task-enumeration and completion regressions. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { directoryKey } from '../../sharedFiles/workspaceRoots';
import { ImageTaskStore } from '../taskStore';
import type { ImageTask } from '../types';

installVscodeStub({values:{}});
const vscode = require('vscode');
const entry = require('../entry') as typeof import('../entry');
const {mainRemoteWorkspaceRoot} = require('../../remoteWorkspace/mainRuntime') as typeof import('../../remoteWorkspace/mainRuntime');
const {RemoteWorkspaceService} = require('../../remoteWorkspace/service') as typeof import('../../remoteWorkspace/service');
const {chatSessionState} = require('../../chatRuntime/chatSession') as typeof import('../../chatRuntime/chatSession');
const {routes} = require('../../chatRuntime/routeState') as typeof import('../../chatRuntime/routeState');

/** Build synthetic VS Code resource identities without opening a connection. */
function uri(fsPath:string, authority='', scheme=authority?'vscode-remote':'file'): any {
    return {fsPath,path:fsPath,scheme,authority,with:(c:{path:string})=>uri(c.path,authority,scheme),toString:()=>`${scheme}://${authority}${fsPath}`};
}
/** Use a private host context and never access a real account or provider. */
function context(root:string) {
    const values = new Map<string,unknown>();
    return {globalStorageUri:{fsPath:root}, workspaceState:{get:(k:string,f:unknown)=>values.get(k)??f,update:async(k:string,v:unknown)=>{values.set(k,v);}},secrets:{get:async()=>undefined}} as unknown as import('vscode').ExtensionContext;
}
const manager = {onDidChange:()=>({dispose(){}}),listProviders:()=>[],getResolvedUiLanguage:()=>'en'} as unknown as import('../../configManager').ConfigManager;
/** Put one valid physical root beside an alias, a broken root and a virtual URI. */
async function fixture(t:import('node:test').TestContext) {
    const tmp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'r22-roots-')));
    const cwd=path.join(tmp,'project'), other=path.join(tmp,'project-other'), alias=path.join(tmp,'alias');
    await fs.mkdir(cwd); await fs.mkdir(other); await fs.symlink(cwd,alias,'junction');
    const folders = [uri(path.join(tmp,'missing-long-folder'),'device-A'),uri(other,'','vscode-vfs'),uri(alias,'device-A')].map(uri=>({uri}));
    vscode.workspace.isTrusted=true; vscode.Uri.file=(file:string)=>uri(file);
    Object.defineProperty(vscode.workspace,'workspaceFolders',{configurable:true,get:()=>folders});
    t.after(()=>fs.rm(tmp,{recursive:true,force:true})); return {tmp,cwd,alias,other,folders};
}
/** Generate normal-format inert task metadata. */
function task(scopeId:string,createdAt:number):ImageTask {
    return {version:1,taskId:`20261201T000000000Z_${randomUUID()}`,scopeId,createdAt,status:'succeeded',operation:'generate',size:'1x1',prompt:'fixture',model:'fixture',configRevision:1,images:[]};
}

test('R22 normalize Windows drive letter only; keep different drives and case-sensitive path components distinct',()=>{
    assert.equal(directoryKey('c:\\Work','win32'),directoryKey('C:\\Work','win32'));
    assert.notEqual(directoryKey('d:\\Work','win32'),directoryKey('C:\\Work','win32'));
    assert.notEqual(directoryKey('/Work','darwin'),directoryKey('/work','darwin'));
});

test('R22 main ownership skips broken and virtual roots but requires the exact physical launch directory',async t=>{
    const {cwd,alias,other}=await fixture(t); const previous={...chatSessionState}, old=routes.normal.process;
    try {
        routes.normal.process={isRunning:()=>true,getCwd:()=>alias} as never;
        Object.assign(chatSessionState,{cwd,reportedCwd:cwd}); assert.equal(mainRemoteWorkspaceRoot(),cwd);
        const child=path.join(cwd,'child'); await fs.mkdir(child);
        chatSessionState.cwd=child; assert.equal(mainRemoteWorkspaceRoot(),'');
        chatSessionState.cwd=cwd; chatSessionState.reportedCwd=other; assert.equal(mainRemoteWorkspaceRoot(),'');
        routes.normal.process={isRunning:()=>true,getCwd:()=>other} as never;
        chatSessionState.cwd=other; assert.equal(mainRemoteWorkspaceRoot(),'');
    } finally {Object.assign(chatSessionState,previous); routes.normal.process=old;}
});

test('R22 restore keeps only the exact open directory and scheme/authority for this computer',async t=>{
    const {tmp,cwd}=await fixture(t); const ctx=context(tmp), service=new RemoteWorkspaceService(ctx,manager), internal=service as any;
    try {
        internal.account={base:'https://example.invalid',userId:'fixture',computer:{id:'A'}};
        const saved={cwd,workspacePath:uri(cwd,'device-A').toString(),conversationId:'main',chatArea:'main',target:'main:fixture'};
        await ctx.workspaceState.update('remoteWorkspace.bindings.v1',{[internal.accountScope()]:[saved,{...saved,workspacePath:uri(cwd,'device-B').toString()},{...saved,workspacePath:uri(cwd).toString()}]});
        await internal.restoreBindings();
        assert.equal(internal.bindings.length,1);
        const {queueGrant,...rest}=internal.bindings[0];
        assert.deepEqual(rest,saved);
        assert.match(queueGrant,/^[a-f0-9-]{36}$/);
        await internal.restoreBindings();
        assert.deepEqual(internal.bindings,[{...saved,queueGrant}]);
    } finally {await service.close();}
});

test('R22 enumeration isolates incomplete and unrelated entries and retries the next scan without rewriting them',async t=>{
    const {cwd,other}=await fixture(t); const store=new ImageTaskStore(cwd), second=new ImageTaskStore(other);
    const scope='a'.repeat(64), ok=task(scope,1), partial=task(scope,2), foreign=task('b'.repeat(64),3);
    await store.acquire(); await second.acquire();
    try {
        await store.save(ok,true); await store.save(foreign,true); await second.save(task(scope,4),true);
        const dir=path.join(cwd,'.LLSOAI/openapi-image-generation/tasks');
        const write=(name:string,text:string)=>fs.writeFile(path.join(dir,name),text);
        await write('other.json',JSON.stringify(ok)); await write(`${task(scope,5).taskId}.json`,JSON.stringify(ok));
        await write(`${task(scope,6).taskId}.json`,JSON.stringify({projectName:'fixture',schemaVersion:1}));
        await write(`${task(scope,7).taskId}.json`,'bad json'); await write('checkpoint.tmp',JSON.stringify(partial));
        const text=JSON.stringify(partial), file=path.join(dir,partial.taskId+'.json');
        const writer=await fs.open(file,'wx');
        try {
            await writer.writeFile(text.slice(0,10)); assert.deepEqual((await store.list(scope)).map(x=>x.taskId),[ok.taskId]);
            await assert.rejects(store.get(scope,partial.taskId)); await assert.rejects(store.get(scope,foreign.taskId));
            await writer.writeFile(text.slice(10));
        } finally {await writer.close();}
        assert.deepEqual((await store.list(scope)).map(x=>x.taskId),[partial.taskId,ok.taskId]);
        assert.equal(await fs.readFile(path.join(dir,'other.json'),'utf8'),JSON.stringify(ok));
    } finally {await store.release(); await second.release();}
});

test('R22 host lists and delivers an owned result beside invalid roots and files; no foreign scope or project result',async t=>{
    const {tmp,cwd,alias,other,folders}=await fixture(t);
    const {ImageToolHost}=await import('../imageToolHost'); const host=new ImageToolHost(context(tmp),manager);
    const scope={id:'c'.repeat(64),cwd:alias,title:'fixture'}, owned=task(scope.id,1),store=new ImageTaskStore(cwd);
    const otherStore=new ImageTaskStore(other); await store.acquire(); await otherStore.acquire();
    try {
        await store.save(owned,true); await store.save(task('d'.repeat(64),2),true); await otherStore.save(task(scope.id,3),true);
        await fs.writeFile(path.join(cwd,'.LLSOAI/openapi-image-generation/tasks',task(scope.id,4).taskId+'.json'),'{');
        const list=await host.execute(scope,'openapi_list_images',{},'fixture',()=>true);
        assert.equal(list.isError,undefined); assert.deepEqual(JSON.parse(String(list.content[0].text)).items.map((x:ImageTask)=>x.taskId),[owned.taskId]);
        const done:string[]=[], cards:string[][]=[];
        await host.receive({type:'imageGeneration/tasksList',requestId:'1'},{scope:async()=>scope,post:m=>{if(m.type==='imageGeneration/taskUpdate')cards.push(m.tasks.map(x=>x.taskId));},complete:async(_s,x)=>{done.push(x.taskId);return true;}});
        assert.deepEqual(cards,[[owned.taskId]]); assert.deepEqual(done,[owned.taskId]);
        assert.equal((await host.execute({...scope,cwd:other},'openapi_list_images',{},'2',()=>true)).isError,true);
        folders.push({uri:uri(cwd,'device-B')});
        assert.equal((await host.execute(scope,'openapi_list_images',{},'3',()=>true)).isError,true,'ambiguous device must not be selected by folder order');
    } finally {await store.release();await otherStore.release();await host.close();}
});

test('R22 retain a random local history receipt but never use a device-independent legacy SID hash as ownership',async t=>{
    const {tmp,cwd,folders}=await fixture(t); folders[2]={uri:uri(cwd)};
    const ctx=context(tmp), key=(sid:string)=>createHash('sha256').update(JSON.stringify([cwd,'main',sid])).digest('hex');
    const localId='e'.repeat(64), field='llsccai.imageGeneration.scopes.v1';
    await ctx.workspaceState.update(field,{[key('random')]:localId,[key('derived')]:key('derived')});
    try {
        await entry.configureImages(ctx,manager);
        assert.equal((await entry.imageScope(cwd,'main','random','local')).id,localId);
        assert.notEqual((await entry.imageScope(cwd,'main','derived','local')).id,key('derived'));
        folders[2]={uri:uri(cwd,'device-B')};
        assert.notEqual((await entry.imageScope(cwd,'main','random','remote')).id,localId);
    } finally {await entry.shutdownImages();}
});

test('R22 first lookup of the same native history on two device stores does not share a scope; a physical alias reuses it',async t=>{
    const {tmp,cwd,alias,folders}=await fixture(t); const a=context(tmp),b=context(tmp);
    const store = new ImageTaskStore(cwd); await store.acquire();
    try {
        await entry.configureImages(a,manager); const scope=await entry.imageScope(cwd,'main','fixture-history','A');
        assert.equal((await entry.imageScope(alias,'main','fixture-history','A')).id,scope.id);
        const saved=task(scope.id,1); await store.save(saved,true);
        folders[2]={uri:uri(alias,'device-B')};
        const sameStorageOtherDevice=await entry.imageScope(cwd,'main','fixture-history','B');
        assert.notEqual(sameStorageOtherDevice.id,scope.id); assert.deepEqual(await store.list(sameStorageOtherDevice.id),[]);
        folders[2]={uri:uri(alias,'device-A')};
        await entry.shutdownImages(); await entry.configureImages(b,manager);
        const independent=await entry.imageScope(cwd,'main','fixture-history','B');
        assert.notEqual(independent.id,scope.id); assert.deepEqual(await store.list(independent.id),[]);
        await entry.shutdownImages(); await entry.configureImages(a,manager);
        assert.equal((await entry.imageScope(cwd,'main','fixture-history','A')).id,scope.id);
        assert.deepEqual((await store.list(scope.id)).map(x=>x.taskId),[saved.taskId]);
    } finally {await store.release();await entry.shutdownImages();}
});
