/** File sharing uses host storage and its own opt-in, not the image/cleanup or model grant. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceFolder, ExtensionContext } from 'vscode';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { FileAuthorization, type FileHost } from '../../fileAssistant/authorization';
import type { FileTargetProbe } from '../types';
import { OfflineBucket } from './offlineBucket';
import { createFileStorage } from '../providers/fileStorage';
import { newFileObject } from '../../fileAssistant/fileObject';

const vscodeStub=installVscodeStub({values:{}});
const {CloudConfigStore} = require('../configStore') as typeof import('../configStore');
const alive = () => true;
const accept = async () => true;
const draft = {name:'Test storage',kind:'aws-s3',bucket:'only-in-offline-tests',region:'us-east-1',prefix:'sample/'};
const folder = (fsPath:string,authority='') => ({uri:{scheme:authority?'vscode-remote':'file',authority,fsPath}} as WorkspaceFolder);
const signed:FileTargetProbe = async (target,_secret,check) => {
    await check();
    assert.equal(target.prefix,'sample/file-assistant/v1/');
    assert.equal(target.onFailure,'stop');
    assert.ok(Object.isFrozen(target) && !('secretRef' in target) && !('publicRead' in target));
    return {access:'signed',extensions:['txt','pdf']};
};
const anonymous:FileTargetProbe = async () => ({access:'public',extensions:['txt']});

async function fixture(t:TestContext) {
    const base=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'file-config-')));
    t.after(()=>fs.rm(base,{recursive:true,force:true}));
    const home=join(base,'host'),a=join(base,'first'),b=join(base,'second');
    await Promise.all([fs.mkdir(a),fs.mkdir(b)]);
    const vault=new Map<string,string>();
    const [accessKeyId,secretAccessKey]=[randomUUID(),randomUUID()];
    const replace={action:'replace',credentials:{mode:'long-term',accessKeyId,secretAccessKey}} as const;
    const env={active:true,trusted:true,persistent:true,folders:[folder(a),folder(b)],reads:0,writes:0,now:100};
    const secrets={
        async get(ref:string) {env.reads++;return vault.get(ref);},
        async store(ref:string,value:string) {env.writes++;vault.set(ref,value);},
        async delete(ref:string) {vault.delete(ref);}
    };
    const host:FileHost={domain:'offline',folders:()=>env.folders,active:()=>env.active,
        persistent:()=>env.persistent,trusted:()=>env.trusted};
    function open() {
        const store=new CloudConfigStore(home,secrets,()=>env.now);
        return {store,auth:new FileAuthorization(store,host)};
    }
    const {store,auth}=open();
    const revision=async()=>(await store.list()).revision;
    async function save(name='A') {
        return (await store.save(await revision(),undefined,{...draft,name},replace,alive,{versioned:true,publicRead:false})).id;
    }
    async function enable(probe:FileTargetProbe=signed) {
        const id=await save();
        await auth.testFileTarget(await revision(),id,alive,probe);
        await auth.setFileAssistant(await revision(),true,alive,accept);
        env.reads=0;
        const scope=await auth.captureFileGrant(a,alive);
        assert.ok(scope);
        return {id,scope};
    }
    return {env,store,auth,a,b,home,vault,replace,secrets,open,save,revision,enable,file:join(home,'cloud-storage','catalog.json')};
}

test('D03: explicit file probe binds only the tested formats, never enables, and cancellation prevents publication',async t=>{
    const {auth,save,revision,a,env}=await fixture(t);
    const id=await save(), bucket=new OfflineBucket('aws-s3'), signal=new AbortController().signal;
    const result=await auth.probeFileTarget(await revision(),id,alive,signal,['txt','pdf'],{transport:bucket.transport});
    assert.equal(result.access,'signed');assert.deepEqual(result.extensions,['txt','pdf']);
    assert.equal((await auth.fileAssistantSnapshot()).enabled,false);
    await auth.setFileAssistant(await revision(),true,alive,accept);
    const grant=await auth.captureFileGrant(a,alive);assert.ok(grant);
    const bytes=Buffer.from('probe');
    const invalid=newFileObject(grant.profile.prefix,'example.md',bytes);
    const reads=env.reads;
    await assert.rejects(createFileStorage(grant,invalid,signal,{transport:bucket.transport}),{code:'FILE_INVALID'});
    assert.equal(env.reads,reads);
    const storage=await createFileStorage(grant,newFileObject(grant.profile.prefix,'example.txt',bytes),signal,{transport:bucket.transport});
    t.after(()=>storage.dispose());
    await storage.putIfAbsent(bytes,signal);
    const controller=new AbortController();
    await assert.rejects(auth.probeFileTarget(await revision(),id,alive,controller.signal,['txt'],{
        transport:async(req,s)=>{const response=await bucket.transport(req,s);controller.abort();return response;}
    }),{code:'CLIENT_ABORTED'});
    const view=await auth.fileAssistantSnapshot();assert.ok(!view.enabled && !view.tested);
    await assert.rejects(storage.signRead(Date.now()+600000,signal),{code:'SCOPE_CHANGED'});
});

test('D02: empty and old catalogs, image probe and automatic selection do not authorize files',async t=>{
    const {env,auth,home,store,save,revision,a,file}=await fixture(t);
    assert.equal((await auth.fileAssistantSnapshot()).enabled,false);
    assert.equal(await auth.captureFileGrant(a,alive),undefined);
    await assert.rejects(fs.stat(home),{code:'ENOENT'});
    const id=await save();
    await store.setUrlFetch(await revision(),true,alive,id);
    assert.equal(JSON.parse(await fs.readFile(file,'utf8')).fileAssistant,undefined);
    const old=await auth.fileAssistantSnapshot();
    assert.equal(old.defaultId,id);assert.equal(old.storageId,undefined);assert.ok(!old.enabled && !old.tested);
    await assert.rejects(auth.setFileAssistant(old.revision,true,alive,accept),{code:'TEST_REQUIRED'});
    await save('B');
    assert.equal((await auth.fileAssistantSnapshot()).defaultId,undefined);
    await auth.selectFileTarget(await revision(),id,alive);
    const selected=await auth.fileAssistantSnapshot();
    assert.equal(selected.storageId,id);assert.equal(selected.enabled,false);
    await assert.rejects(auth.setFileAssistant(selected.revision,true,alive,accept),{code:'TEST_REQUIRED'});
    assert.equal(env.reads,0);
    assert.ok((await store.settingsSnapshot()).urlFetchEnabled);
});

test('D02: host-only proof binds purpose, TTL and extensions; profile rename and image settings are independent',async t=>{
    const {env,store,auth,enable,open,vault,replace,a,b,file,save,revision}=await fixture(t);
    const {id,scope}=await enable();
    assert.equal(scope.access,'signed');assert.equal(scope.ttlMinutes,60);assert.equal(scope.testedAt,env.now);
    assert.equal(scope.policyRevision,1);assert.deepEqual(scope.extensions,['txt','pdf']);
    assert.ok(Object.isFrozen(scope) && Object.isFrozen(scope.profile) && Object.isFrozen(scope.extensions));
    assert.equal(scope.profile.prefix,'sample/file-assistant/v1/');assert.equal(scope.storageId,id);
    assert.ok(!('cleanupEnabled' in scope) && !('model' in scope));
    assert.equal((await store.settingsSnapshot()).urlFetchEnabled,false);
    const other=open(), second=await other.auth.captureFileGrant(b,alive);
    assert.ok(second && second.storageId===id && second.key!==scope.key && second.root===b);
    const imageId=await save('B');
    await store.setUrlFetch(await revision(),true,alive,imageId);
    await store.setRetention(await revision(),imageId,true,9,alive);
    await store.save(await revision(),id,{...draft,name:'Renamed',onFailure:'stop'},{action:'keep'});
    await store.setUrlFetch(await revision(),false,alive);
    await scope.assertCurrent();await second.assertCurrent();
    const view=await other.auth.fileAssistantSnapshot();
    assert.equal(view.enabled,true);assert.equal(view.storageId,id);assert.equal(view.profiles[0].name,'Renamed');
    assert.equal((await store.settingsSnapshot()).target?.storageId,imageId);
    assert.equal(env.reads,0);assert.equal(env.writes,2);assert.equal(vault.size,2);
    const resolved=await scope.credentials();
    assert.ok(Object.entries(replace.credentials).every(([k,v])=>Reflect.get(resolved,k)===v));
    assert.equal(env.reads,1);
    const disk=await fs.readFile(file,'utf8');
    assert.ok(![replace.credentials.accessKeyId,replace.credentials.secretAccessKey].some(marker=>disk.includes(marker)));
    assert.ok(!/secretRef|credentialRevision|targetFingerprint|only-in-offline-tests|account|endpoint/.test(JSON.stringify(view)));
    assert.ok(!/secretRef|llsccai\.cloudStorage|secretAccessKey/.test(JSON.stringify(scope)));
    assert.deepEqual(await fs.readdir(a),[]);assert.deepEqual(await fs.readdir(b),[]);
});

test('D02: public read must be accepted at enable; testing alone and a dismissed prompt leave it off',async t=>{
    const {env,store,auth,save,revision,a}=await fixture(t);
    const id=await save();
    await auth.testFileTarget(await revision(),id,alive,anonymous);
    const view=await auth.fileAssistantSnapshot();
    assert.ok(!view.enabled && view.tested?.access==='public' && view.tested.ttlMinutes===null);
    assert.equal((await store.list()).profiles[0].publicRead,false);
    await assert.rejects(store.setFileAssistant(view.revision,true,alive,id),{code:'NOT_CONFIRMED'});
    await assert.rejects(auth.setFileAssistant(view.revision,true,alive,async()=>false),{code:'NOT_CONFIRMED'});
    assert.equal(await auth.captureFileGrant(a,alive),undefined);
    await auth.setFileAssistant(view.revision,true,alive,async shown=>shown.tested?.access==='public');
    assert.equal((await auth.captureFileGrant(a,alive))?.access,'public');
    assert.equal(env.reads,1);
});

test('D02: old writers and damaged or unbound evidence fail closed without breaking image or cleanup state',async t=>{
    const {env,store,auth,a,enable,file,revision}=await fixture(t);
    const {id}=await enable();
    await store.setUrlFetch(await revision(),true,alive,id);
    await store.setRetention(await revision(),id,true,14,alive);
    const original=JSON.parse(await fs.readFile(file,'utf8')), old=original.fileAssistant;
    for (const value of [undefined,null,[],{}, {...old,revision:original.revision+1}, {...old,enabled:1},
        {...old,storageId:randomUUID()}, {...old,targetFingerprint:'a'.repeat(64)}, {...old,credentialRevision:999},
        {...old,publicAccepted:true},{...old,tested:undefined},{...old,extra:'unknown'},
        ...[{ttlMinutes:90},{policyRevision:2},{testedAt:0},{access:'other'},{extensions:['pdf','pdf']},
            {extensions:[]},{extensions:['exe']},{access:'public',ttlMinutes:null}].map(patch=>({...old,tested:{...old.tested,...patch}}))]) {
        await fs.writeFile(file,JSON.stringify({...original,fileAssistant:value}));
        const settings=await store.settingsSnapshot();
        assert.equal(settings.fileAssistant.enabled,false);
        assert.ok(settings.urlFetchEnabled && settings.target?.cleanupEnabled && settings.target.storageId===id);
        assert.equal(await auth.captureFileGrant(a,alive),undefined);
    }
    await store.setRetention(await revision(),id,true,16,alive);
    assert.equal(JSON.parse(await fs.readFile(file,'utf8')).fileAssistant,undefined);
    assert.equal(env.reads,0);
});

test('D02: two windows conflict on the same revision; off/on and A/B/A never revive prior grants',async t=>{
    const {open,enable,auth,save,revision,a,env}=await fixture(t);
    const {scope,id}=await enable(), other=open().auth;
    const rev=await revision();
    const changes=await Promise.allSettled([auth.setFileAssistant(rev,false,alive),other.setFileAssistant(rev,false,alive)]);
    assert.equal(changes.filter(r=>r.status==='fulfilled').length,1);
    assert.ok(changes.some(r=>r.status==='rejected' && r.reason.code==='CONFIG_CONFLICT'));
    await assert.rejects(auth.setFileAssistant(rev,true,alive,accept),{code:'CONFIG_CONFLICT'});
    await other.setFileAssistant(await revision(),true,alive,accept);
    await assert.rejects(scope.assertCurrent(),{code:'SCOPE_CHANGED'});
    const newer=await auth.captureFileGrant(a,alive);
    assert.ok(newer && newer.grantRevision>scope.grantRevision);
    const sibling=await save('B');
    await other.selectFileTarget(await revision(),sibling,alive);
    await other.selectFileTarget(await revision(),id,alive);
    assert.equal((await auth.fileAssistantSnapshot()).tested,undefined);
    await assert.rejects(newer.credentials(),{code:'SCOPE_CHANGED'});
    assert.equal(env.reads,0);
});

test('D02: invalid, failed, interrupted and stale file probes cannot leave old evidence enabled',async t=>{
    const {enable,auth,open,revision,a,store}=await fixture(t);
    const {scope,id}=await enable(),other=open();
    await assert.rejects(auth.testFileTarget(await revision(),id,alive,async()=>{throw Error('not for UI');}),
        {code:'PROBE_FAILED',message:'PROBE_FAILED'});
    assert.equal(await auth.captureFileGrant(a,alive),undefined);
    await assert.rejects(scope.assertCurrent(),{code:'SCOPE_CHANGED'});
    assert.equal((await store.list()).profiles[0].tested,true);
    await assert.rejects(auth.testFileTarget(await revision(),id,alive,async()=>({access:'signed',extensions:[]})),{code:'PROBE_FAILED'});
    let active=true;
    await assert.rejects(auth.testFileTarget(await revision(),id,()=>active,async()=>{
        active=false;return {access:'signed',extensions:['txt']};
    }),{code:'SCOPE_CHANGED'});
    await assert.rejects(auth.testFileTarget(await revision(),id,alive,async()=>{
        await other.store.save(await revision(),id,{...draft,name:'concurrent edit'},{action:'keep'});
        return {access:'public',extensions:['pdf']};
    }),{code:'CONFIG_CONFLICT'});
    assert.equal((await auth.fileAssistantSnapshot()).tested,undefined);
    await auth.testFileTarget(await revision(),id,alive,signed);
    await assert.rejects(auth.setFileAssistant(await revision(),true,alive,async()=>{
        await other.auth.setFileAssistant(await revision(),false,alive); return true;
    }),{code:'CONFIG_CONFLICT'});
    assert.equal((await auth.fileAssistantSnapshot()).enabled,false);
});

for (const change of ['prefix','region','bucket','ttl','replace','clear','remove','probe-failed','read-changed'] as const) {
    test(`D02: ${change} revokes a file-only target in the profile transaction`,async t=>{
        const {env,enable,open,auth,revision,replace,a}=await fixture(t);
        const {id,scope}=await enable();
        const {store}=open(), rev=await revision();
        switch (change) {
            case 'remove': await store.remove(rev,id);break;
            case 'clear': await store.save(rev,id,draft,{action:'clear'});break;
            case 'replace': await store.save(rev,id,draft,replace);break;
            case 'probe-failed':
                await assert.rejects(store.testConnection(rev,id,alive,async()=>{throw Error('failed');}));break;
            case 'read-changed':
                await store.testConnection(rev,id,alive,async()=>({versioned:true,publicRead:true}));break;
            default:
                await store.save(rev,id,{...draft,...(change==='ttl'?{signedUrlTtlMinutes:120}:{[change]:'changed'})},{action:'keep'});
        }
        assert.equal(await revision(),rev+1);
        const view=await auth.fileAssistantSnapshot();
        assert.ok(!view.enabled && !view.tested && !view.storageId);
        assert.equal(await auth.captureFileGrant(a,alive),undefined);
        const reads=env.reads;
        await assert.rejects(scope.credentials(),{code:'SCOPE_CHANGED'});
        assert.equal(env.reads,reads);
    });
}

test('D02: untrusted, temporary, closed, ambiguous and stale owners never resolve credentials',async t=>{
    const {env,auth,a,b,enable,revision,home}=await fixture(t);
    const {id,scope}=await enable();
    for (const flag of ['trusted','persistent','active'] as const) {
        env[flag]=false;
        assert.equal(await auth.captureFileGrant(a,alive),undefined);
        await assert.rejects(auth.testFileTarget(await revision(),id,alive,signed),{code:'SCOPE_CHANGED'});
        await assert.rejects(auth.setFileAssistant(await revision(),true,alive,accept),{code:'SCOPE_CHANGED'});
        await assert.rejects(scope.credentials(),{code:'SCOPE_CHANGED'});
        env[flag]=true;
    }
    assert.equal(await auth.captureFileGrant(home,alive),undefined);
    assert.equal(await auth.captureFileGrant(a,()=>false),undefined);
    env.folders=[folder(a),folder(a,'foreign')];
    assert.equal(await auth.captureFileGrant(a,alive),undefined);
    env.folders=[folder(b)];
    await assert.rejects(scope.credentials(),{code:'SCOPE_CHANGED'});
    env.trusted=false;env.folders=[];
    await auth.setFileAssistant(await revision(),false,alive);
    assert.equal((await auth.fileAssistantSnapshot()).enabled,false);
    assert.equal(env.reads,0);
});

test('D02: revocation during SecretStorage.get discards the resolved credential',async t=>{
    const {enable,open,secrets,revision,env}=await fixture(t);
    const {scope}=await enable(), read=secrets.get;
    secrets.get=async key=>{
        const result=await read(key);
        await open().auth.setFileAssistant(await revision(),false,alive);
        return result;
    };
    await assert.rejects(scope.credentials(),{code:'SCOPE_CHANGED'});
    assert.equal(env.reads,1);
});

test('D02: capture started before enable cannot adopt the later decision',async t=>{
    const {enable,auth,open,revision,a}=await fixture(t);
    await enable();
    await auth.setFileAssistant(await revision(),false,alive);
    const other=open(), rev=await revision();
    const storage=require('../../imageTools/storage') as typeof import('../../imageTools/storage');
    const real=storage.safeDirectory;
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const mock=t.mock.method(storage,'safeDirectory',async(...args:Parameters<typeof real>)=>{
        await gate; return real(...args);
    },{times:1});
    const pending=auth.captureFileGrant(a,alive);
    try {await other.auth.setFileAssistant(rev,true,alive,accept);} finally {release();mock.mock.restore();}
    assert.equal(await pending,undefined);
    assert.ok(await auth.captureFileGrant(a,alive));
});

test('D02: a failed checkpoint cannot publish a grant or mutate retained image authorization',async t=>{
    const {store,save,revision,auth,a,file,vault,env}=await fixture(t);
    const id=await save();
    await store.setUrlFetch(await revision(),true,alive,id);
    await auth.testFileTarget(await revision(),id,alive,signed);
    const before=await fs.readFile(file,'utf8');
    const checkpoint=require('../../sharedFiles/checkpoint') as typeof import('../../sharedFiles/checkpoint');
    const fail=t.mock.method(checkpoint,'replaceCheckpoint',async()=>{throw Error('unexpected storage error');});
    try {await assert.rejects(auth.setFileAssistant(await revision(),true,alive,accept),{code:'CONFIG_UNAVAILABLE'});}
    finally {fail.mock.restore();}
    assert.ok(await fs.readFile(file,'utf8')===before);
    assert.equal(await auth.captureFileGrant(a,alive),undefined);
    assert.ok((await store.settingsSnapshot()).urlFetchEnabled);
    assert.equal(vault.size,1);assert.equal(env.writes,1);
});

test('D02: a temporary credential can expire mid-test or disappear before a lazy grant read',async t=>{
    const {store,revision,auth,env,replace,vault,a}=await fixture(t);
    const [sessionToken]=[randomUUID()];
    const {id}=await store.save(0,undefined,draft,{action:'replace',credentials:{...replace.credentials,
        mode:'temporary',sessionToken,expiresAtMs:900}},alive,{versioned:false,publicRead:false});
    await assert.rejects(auth.testFileTarget(await revision(),id,alive,async(...args)=>{
        env.now=900; return signed(...args);
    }),{code:'CREDENTIAL_EXPIRED'});
    assert.equal((await auth.fileAssistantSnapshot()).tested,undefined);
    env.now=100;
    await auth.testFileTarget(await revision(),id,alive,signed);
    await auth.setFileAssistant(await revision(),true,alive,accept);
    const scope=await auth.captureFileGrant(a,alive);
    assert.ok(scope);
    env.now=901;await assert.rejects(scope.credentials(),{code:'CREDENTIAL_EXPIRED'});
    vault.clear();await assert.rejects(scope.credentials(),{code:'SECRET_UNAVAILABLE'});
});

test('trusted desktop user-data storage can select, probe, enable and disable the file assistant',async t=>{
    const {home,secrets,a,env,save,revision}=await fixture(t);
    const id=await save();
    const {configureCloudStorage,fileAssistantAuthorization,shutdownCloudStorage}=require('../entry') as typeof import('../entry');
    const vs=require('vscode');
    const uri={fsPath:home,scheme:'vscode-userdata',authority:''};
    const context={globalStorageUri:uri,secrets,subscriptions:[]} as unknown as ExtensionContext;
    vscodeStub.workspaceFolderFsPath=a;vs.workspace.isTrusted=true;
    t.after(async()=>{
        await shutdownCloudStorage();vscodeStub.workspaceFolderFsPath=undefined;delete vscodeStub.uiKind;
        delete vs.workspace.isTrusted;delete vs.env.remoteName;delete vs.workspace.workspaceFile;
    });
    configureCloudStorage(context,{} as import('../../configManager').ConfigManager);
    const auth=fileAssistantAuthorization()!;
    assert.equal((await auth.fileAssistantSnapshot()).defaultId,id);
    await auth.selectFileTarget(await revision(),id,alive);
    assert.equal(env.reads,0);
    const bucket=new OfflineBucket('aws-s3');
    await auth.probeFileTarget(await revision(),id,alive,new AbortController().signal,['txt'],{transport:bucket.transport});
    assert.equal((await auth.fileAssistantSnapshot()).enabled,false);
    await auth.setFileAssistant(await revision(),true,alive,accept);
    const grant=await auth.captureFileGrant(a,alive);assert.ok(grant);
    const reads=env.reads;
    for(const block of [()=>{vs.workspace.isTrusted=false;},()=>{vscodeStub.uiKind=vs.UIKind.Web;},
        ()=>{uri.authority='other';},()=>{vs.env.remoteName='ssh-remote';},()=>{vs.workspace.workspaceFile={scheme:'untitled'};}]) {
        block();
        assert.equal(await auth.captureFileGrant(a,alive),undefined);
        await assert.rejects(auth.testFileTarget(await revision(),id,alive,signed),{code:'SCOPE_CHANGED'});
        await assert.rejects(grant.credentials(),{code:'SCOPE_CHANGED'});
        assert.equal(env.reads,reads);
        vs.workspace.isTrusted=true;delete vscodeStub.uiKind;uri.authority='';delete vs.env.remoteName;delete vs.workspace.workspaceFile;
    }
    await auth.setFileAssistant(await revision(),false,alive);
    assert.equal(await auth.captureFileGrant(a,alive),undefined);
});

test('D02: extension host lifecycle shares a single catalog and rejects stale, virtual or untitled hosts',async t=>{
    const {home,secrets,a,env,enable,revision}=await fixture(t);
    const {id}=await enable();
    const {configureCloudStorage,cloudStorage,fileAssistantAuthorization,shutdownCloudStorage}=require('../entry') as typeof import('../entry');
    const vs=require('vscode');
    const subscriptions:{dispose():void}[]=[];
    const context={globalStorageUri:{fsPath:home,scheme:'file'},secrets,subscriptions};
    const setup=()=>configureCloudStorage(context as unknown as ExtensionContext,{} as import('../../configManager').ConfigManager);
    vscodeStub.workspaceFolderFsPath=a;vs.workspace.isTrusted=true;
    t.after(async()=>{await shutdownCloudStorage();delete vs.workspace.isTrusted;delete vs.workspace.workspaceFile;vscodeStub.workspaceFolderFsPath=undefined;});
    setup();
    const original=fileAssistantAuthorization()!;
    assert.equal((await original.fileAssistantSnapshot()).storageId,id);
    assert.equal((await cloudStorage()!.store.settingsSnapshot()).fileAssistant.enabled,true);
    const first=await original.captureFileGrant(a,alive);
    assert.ok(first);
    vs.workspace.workspaceFile={scheme:'untitled'};
    await assert.rejects(first.credentials(),{code:'SCOPE_CHANGED'});
    await assert.rejects(original.testFileTarget(await revision(),id,alive,signed),{code:'SCOPE_CHANGED'});
    delete vs.workspace.workspaceFile;
    context.globalStorageUri.scheme='memfs';setup();
    assert.equal(await fileAssistantAuthorization()!.captureFileGrant(a,alive),undefined);
    context.globalStorageUri.scheme='file';setup();
    subscriptions[0].dispose();
    await assert.rejects(original.setFileAssistant(await revision(),false,alive),{code:'SCOPE_CHANGED'});
    await assert.rejects(first.credentials(),{code:'SCOPE_CHANGED'});
    assert.ok(await fileAssistantAuthorization()!.captureFileGrant(a,alive));
    await shutdownCloudStorage();
    assert.equal(fileAssistantAuthorization(),undefined);assert.equal(env.reads,0);
});
