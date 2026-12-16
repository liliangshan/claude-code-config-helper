/** Offline D02 fixtures: only disposable host storage and synthetic credentials. */
import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import * as fs from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {WorkspaceFolder} from 'vscode';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
import {CloudAuthorization,workspaceIdentity,type CloudHost} from '../authorization';
import {connection,credentials} from '../config';
import type {ModelTarget,CredentialEdit} from '../types';
installVscodeStub({values:{}});
const {CloudConfigStore}=require('../configStore') as typeof import('../configStore');
const target:ModelTarget={providerId:'fixture',modelId:'vision',apiType:'anthropic',baseUrl:'https://model.example.com',updatedAt:1};
const draft={name:'A',kind:'aws-s3',bucket:'fixture-images',region:'us-east-1'};
const replace={action:'replace',credentials:{mode:'long-term',accessKeyId:'synthetic-id',secretAccessKey:'synthetic-value'}} as const satisfies CredentialEdit;
const alive=()=>true;
const folder=(fsPath:string,authority='')=>({uri:{fsPath,authority,scheme:authority?'vscode-remote':'file'}} as WorkspaceFolder);

async function fixture(t:TestContext) {
    const root=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'cloud-store-')));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const a=join(root,'project'), b=join(root,'project-copy'), home=join(root,'host');
    await Promise.all([fs.mkdir(a),fs.mkdir(b)]);
    const data=new Map<string,string>();
    const env={trusted:true,folders:[folder(a),folder(b)],reads:0,writes:0,failWrite:false,model:target,now:100};
    const secrets={
        async get(k:string){env.reads++;return data.get(k);},
        async store(k:string,v:string){env.writes++;data.set(k,v);if(env.failWrite)throw Error('private-transport-detail');},
        async delete(k:string){data.delete(k);}
    };
    const host:CloudHost={trusted:()=>env.trusted,folders:()=>env.folders,domain:'test-host',
        modelCurrent:m=>m.updatedAt===env.model.updatedAt && m.baseUrl===env.model.baseUrl && m.providerId===env.model.providerId
            && m.apiType===env.model.apiType};
    function open(){return new CloudAuthorization(new CloudConfigStore(home,secrets,()=>env.now),host);}
    const auth=open(),store=auth.store;
    const revision=async()=>(await store.list()).revision;
    async function setup() {
        const profile=await store.save(0,undefined,draft,replace);
        await store.testConnection(1,profile.id,alive,async(_p,_s,check)=>{await check();return {versioned:false,publicRead:false};});
        await store.select(2,profile.id,alive);
        await store.setUrlFetch(3,true,alive);
        env.reads=0;
        return profile.id;
    }
    return {root,a,b,home,host,auth,open,store,env,secrets,data,revision,setup,file:join(home,'cloud-storage','catalog.json')};
}

test('T01: empty host and untrusted or ambiguous roots never read credentials or create project state',async t=>{
    const {a,b,home,auth,env,host,store}=await fixture(t);
    assert.equal(await auth.capture(a,alive)?.bind(target,true),undefined);
    await assert.rejects(fs.stat(home),{code:'ENOENT'});
    assert.equal(auth.capture(a,()=>false),undefined);
    env.trusted=false;
    assert.equal(auth.capture(a,alive),undefined);
    await assert.rejects(store.setUrlFetch(0,true,alive,'unknown'),{code:'TEST_REQUIRED'});
    env.trusted=true;env.folders=[folder(a),folder(a,'other-host')];
    assert.equal(auth.capture(a,alive),undefined);
    env.folders=[folder(a)];assert.equal(auth.capture(b,alive),undefined);
    const nested=join(a,'nested');await fs.mkdir(nested);env.folders.push(folder(nested));
    assert.equal(workspaceIdentity(host,nested)?.root,nested);
    assert.equal(env.reads+env.writes,0);
    assert.deepEqual(await fs.readdir(a),['nested']);
});

test('four profiles, credential modes, TTL boundaries and custom endpoints use allowlisted fields',()=>{
    assert.equal(connection(draft).signedUrlTtlMinutes,60);
    assert.equal(connection({...draft,kind:'tencent-cos',bucket:'private-1250000000'}).prefix,'llsoai/images/');
    assert.equal(connection({...draft,kind:'aliyun-oss',region:'oss-cn-hangzhou'}).onFailure,'inline');
    const custom={...draft,kind:'s3-compatible',endpoint:'https://storage.example.com:9443/'};
    assert.equal(connection(custom).endpoint,'https://storage.example.com:9443');
    for (const ttl of [10,1440]) assert.equal(connection({...draft,signedUrlTtlMinutes:ttl}).signedUrlTtlMinutes,ttl);
    for (const ttl of [0,9,1441,'',15.5]) assert.throws(()=>connection({...draft,signedUrlTtlMinutes:ttl}));
    for (const endpoint of ['http://example.com','https://localhost','https://127.0.0.1','https://[::1]',
        'https://169.254.169.254','https://10.0.0.5','https://example.com/path','https://example.com?key=a','https://u@example.com']) {
        assert.throws(()=>connection({...custom,endpoint}),{code:'INVALID_PROFILE'});
    }
    for (const prefix of ['../bad','/root','x//y','x/./y','x\\y','x/%2e']) assert.throws(()=>connection({...draft,prefix}));
    assert.throws(()=>connection({...draft,endpoint:custom.endpoint}));
    const temp={...replace.credentials,mode:'temporary',sessionToken:'session',expiresAtMs:501};
    assert.equal(credentials(temp,500).mode,'temporary');
    assert.throws(()=>credentials(temp,501),{code:'CREDENTIAL_EXPIRED'});
    assert.throws(()=>credentials({...temp,sessionToken:''},0),{code:'INVALID_CREDENTIALS'});
});

test('Old per-folder approvals stay off; an explicit global opt-in preserves only the local namespace',async t=>{
    const {a,b,auth,setup,store,file,host,env}=await fixture(t);
    const id=await setup();
    const catalog=JSON.parse(await fs.readFile(file,'utf8'));
    const workspaceId='00000000-0000-0000-0000-000000000001';
    const legacy={...catalog.globalTarget,workspaceId,workspaceKey:workspaceIdentity(host,a)!.key,enabled:true,cleanupEnabled:true};
    catalog.grants=[legacy];delete catalog.globalTarget;
    await fs.writeFile(file,JSON.stringify(catalog));
    assert.equal((await store.settingsSnapshot()).urlFetchEnabled,false);
    assert.equal(await auth.capture(a,alive)?.bind(target,true),undefined);
    assert.equal(await auth.capture(b,alive)?.bind(target,true),undefined);
    assert.equal(await auth.retentionScope(workspaceIdentity(host,a)!),undefined);
    await store.setUrlFetch(4,true,alive,id);
    const current=await auth.capture(a,alive)?.bind(target,true);
    assert.equal(current?.workspaceId,workspaceId);assert.equal(current?.cleanupEnabled,false);
    assert.notEqual((await auth.capture(b,alive)?.bind(target,true))?.workspaceId,workspaceId);
    const persisted=JSON.parse(await fs.readFile(file,'utf8'));
    assert.ok(!persisted.grants[0].enabled && !persisted.grants[0].cleanupEnabled);
    assert.equal(env.reads,0);
});

test('A legacy one-model approval cannot silently enable URL fetching for every model',async t=>{
    const {a,auth,setup,store,file,env}=await fixture(t);
    const id=await setup();
    const catalog=JSON.parse(await fs.readFile(file,'utf8'));
    delete catalog.urlFetchRevision;
    catalog.models=[{key:'a'.repeat(64),revision:4}];
    await fs.writeFile(file,JSON.stringify(catalog));
    assert.equal((await store.settingsSnapshot()).urlFetchEnabled,false);
    const before=auth.capture(a,alive);
    assert.equal(await before?.bind(target,true),undefined);
    assert.equal(env.reads,0);
    await store.setUrlFetch(4,true,alive);
    assert.equal(await before?.bind(target,true),undefined);
    assert.equal((await auth.capture(a,alive)?.bind(target,true))?.storageId,id);
    assert.deepEqual(JSON.parse(await fs.readFile(file,'utf8')).models,[]);
    await store.setUrlFetch(5,false,alive);
    assert.equal(await auth.capture(a,alive)?.bind(target,true),undefined);
    assert.equal((await store.list()).profiles[0].tested,true);
    assert.equal(env.reads,0);
});

test('T01: only a live route, a trusted root and the enabled URL switch may obtain credentials',async t=>{
    const {a,b,auth,store,env,file}=await fixture(t);
    const profile=await store.save(0,undefined,{...draft,secretRef:'forged',tested:true,apiKey:'unwanted'},replace);
    assert.equal(profile.tested,false);
    await assert.rejects(store.setUrlFetch(1,true,alive,profile.id),{code:'TEST_REQUIRED'});
    assert.equal(await auth.capture(a,alive)?.bind(target,true),undefined);
    assert.equal(env.reads,0);
    await store.testConnection(1,profile.id,alive,async(_p,_s,check)=>{await check();return {versioned:false,publicRead:false};});
    await store.select(2,profile.id,alive);
    env.reads=0;
    assert.equal(await auth.capture(a,alive)?.bind(target,true),undefined);
    await store.setUrlFetch(3,true,alive);
    assert.equal(await auth.capture(a,alive)?.bind(target,false),undefined);
    const sibling=await auth.capture(b,alive)?.bind(target,true);
    assert.equal(sibling?.storageId,profile.id);
    assert.notEqual(sibling?.workspaceId,(await auth.capture(a,alive)?.bind(target,true))?.workspaceId);
    assert.ok(await auth.capture(a,alive)?.bind({...target,modelId:'new'},true));
    for (const changed of [{modelId:''},{apiType:'v1-response' as const},{baseUrl:'https://other.example.com'},{providerId:'another'}]) {
        assert.equal(await auth.capture(a,alive)?.bind({...target,...changed},true),undefined);
    }
    const scope=await auth.capture(a,alive)?.bind(target,true);
    assert.ok(scope);assert.equal(scope.cleanupEnabled,false);assert.equal(scope.retentionDays,7);
    assert.equal(env.reads,0);
    assert.ok((await scope.credentials()).accessKeyId===replace.credentials.accessKeyId);
    assert.equal(env.reads,1);
    const disk=await fs.readFile(file,'utf8');
    assert.ok(!/synthetic-|forged|unwanted|model\.example|secretAccessKey|accessKeyId/.test(disk));
    assert.ok(!/synthetic-|secretRef|account|llsccai\.cloudStorage/.test(JSON.stringify([scope,profile,await store.list()])));
    assert.deepEqual(await fs.readdir(a),[]);assert.deepEqual(await fs.readdir(b),[]);
    if (process.platform!=='win32') assert.equal((await fs.stat(file)).mode&0o777,0o600);
    env.trusted=false;
    await assert.rejects(scope.credentials(),{code:'SCOPE_CHANGED'});
    assert.equal(env.reads,1);
});

test('T09: switching off invalidates the active profile only after a committed change',async t=>{
    const {home,secrets,setup,env}=await fixture(t);
    const id=await setup();
    const profiles:string[]=[];
    const store=new CloudConfigStore(home,secrets,()=>env.now,p=>profiles.push(p));
    await assert.rejects(store.setUrlFetch(2,false,alive),{code:'CONFIG_CONFLICT'});
    await assert.rejects(store.save(2,id,draft,{action:'keep'}),{code:'CONFIG_CONFLICT'});
    assert.deepEqual(profiles,[]);
    await store.setUrlFetch(4,false,alive);
    await store.setUrlFetch(5,true,alive);
    assert.deepEqual(profiles,[id]);
    await store.save(6,id,{...draft,signedUrlTtlMinutes:15},{action:'keep'});
    await store.save(7,id,draft,replace);
    await store.remove(8,id);
    assert.deepEqual(profiles,[id,id,id,id]);
});

test('T09: one lazy host service drains on either disposal order; stale subscriptions cannot close a new host',async t=>{
    const {home,secrets,env}=await fixture(t);
    const {configureCloudStorage,cloudImages,cloudStorage,shutdownCloudStorage}=require('../entry') as typeof import('../entry');
    const subscriptions:{dispose():void}[]=[];
    const context={globalStorageUri:{fsPath:home},secrets,subscriptions} as unknown as import('vscode').ExtensionContext;
    const manager={} as import('../../configManager').ConfigManager;
    t.after(shutdownCloudStorage);
    configureCloudStorage(context,manager);
    const first=cloudImages();
    assert.ok(first && first===cloudImages() && cloudStorage());
    configureCloudStorage(context,manager);
    const next=cloudImages();
    subscriptions[0].dispose();
    assert.ok(next && next!==first && next===cloudImages());
    subscriptions[1].dispose();
    await shutdownCloudStorage();
    assert.equal(cloudImages(),undefined);assert.equal(cloudStorage(),undefined);
    assert.equal(env.reads+env.writes,0);await assert.rejects(fs.stat(home),{code:'ENOENT'});
});

test('T15: secret failure after a partial write and subsequent checkpoint failure both preserve the old pair',async t=>{
    const {a,setup,store,auth,env,file,data}=await fixture(t);
    const id=await setup();
    const old=await fs.readFile(file,'utf8');
    const next={action:'replace',credentials:{...replace.credentials,secretAccessKey:'new-synthetic'}} as const;
    env.failWrite=true;
    await assert.rejects(store.save(4,id,draft,next),{code:'SECRET_UNAVAILABLE',message:'SECRET_UNAVAILABLE'});
    env.failWrite=false;
    assert.equal(data.size,1);assert.equal(await fs.readFile(file,'utf8'),old);
    const checkpoint=require('../../sharedFiles/checkpoint') as typeof import('../../sharedFiles/checkpoint');
    const failure=t.mock.method(checkpoint,'replaceCheckpoint',async()=>{ throw Error('private-transport-detail'); });
    try { await assert.rejects(store.save(4,id,draft,next),{code:'CONFIG_UNAVAILABLE'}); }
    finally { failure.mock.restore(); }
    assert.equal(data.size,1);assert.equal(await fs.readFile(file,'utf8'),old);
    const scope=await auth.capture(a,alive)?.bind(target,true);
    assert.ok((await scope?.credentials())?.secretAccessKey===replace.credentials.secretAccessKey);
    await store.save(4,id,draft,next);
    assert.equal(data.size,1);assert.equal(await auth.capture(a,alive)?.bind(target,true),undefined);
    await assert.rejects(scope!.credentials(),{code:'SCOPE_CHANGED'});
    await store.save(5,id,draft,{action:'clear'});
    assert.equal(data.size,0);assert.equal((await store.list()).profiles[0].hasCredentials,false);
});

test('T15: a second window cannot silently replace the same revision or accept an obsolete probe',async t=>{
    const {store,open,env,revision,data}=await fixture(t);
    const other=open().store;
    const result=await Promise.allSettled([store.save(0,undefined,draft,replace),other.save(0,undefined,{...draft,name:'B'},replace)]);
    assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
    assert.ok(result.some(r=>r.status==='rejected' && r.reason.code==='CONFIG_CONFLICT'));
    assert.equal(env.writes,1);assert.equal(data.size,1);
    const id=(await store.list()).profiles[0].id;
    await assert.rejects(store.testConnection(1,id,alive,async()=>{
        await other.save(1,id,{...draft,bucket:'other-bucket'},{action:'keep'});
        return {versioned:false,publicRead:false};
    }),{code:'CONFIG_CONFLICT'});
    let current=true;
    await assert.rejects(store.testConnection(2,id,()=>current,async()=>{current=false;return {versioned:false,publicRead:false};}),{code:'CONFIG_CONFLICT'});
    assert.equal(await revision(),2);assert.equal((await other.list()).profiles[0].tested,false);
    await assert.rejects(store.remove(1,id),{code:'CONFIG_CONFLICT'});
    await other.remove(2,id);assert.equal(data.size,0);
});

test('in-flight handles fail closed on process, model, root, target and URL switch changes, including ABA',async t=>{
    const {a,open,setup,auth,store,env,revision}=await fixture(t);
    const id=await setup(), second=open();
    let running=true;
    const scope=await auth.capture(a,()=>running)?.bind(target,true);
    assert.ok(scope);
    running=false;await assert.rejects(scope.assertCurrent(),{code:'SCOPE_CHANGED'});running=true;
    env.model={...target,updatedAt:2};await assert.rejects(scope.assertCurrent(),{code:'SCOPE_CHANGED'});env.model=target;
    env.folders=[folder(a,'remote')];await assert.rejects(scope.credentials(),{code:'SCOPE_CHANGED'});env.folders=[folder(a)];
    await second.store.setUrlFetch(4,false,alive);
    await second.store.setUrlFetch(5,true,alive,id);
    await assert.rejects(scope.credentials(),{code:'SCOPE_CHANGED'});
    const fresh=await auth.capture(a,alive)?.bind(target,true);
    assert.equal(fresh?.workspaceId,scope.workspaceId);
    await store.save(6,id,{...draft,signedUrlTtlMinutes:90},{action:'keep'});
    await assert.rejects(fresh!.assertCurrent(),{code:'SCOPE_CHANGED'});
    const newer=await auth.capture(a,alive)?.bind(target,true);
    assert.equal(newer?.profile.targetFingerprint,scope.profile.targetFingerprint);
    assert.equal(newer?.profile.signedUrlTtlMinutes,90);
    await second.store.save(await revision(),id,{...draft,prefix:'moved'},{action:'keep'});
    assert.equal(await auth.capture(a,alive)?.bind(target,true),undefined);
    await assert.rejects(newer!.assertCurrent(),{code:'SCOPE_CHANGED'});
    assert.equal(env.reads,0);
});

test('revoke during a credential lookup discards its result; stale confirmation cannot commit',async t=>{
    const {a,setup,open,auth,env,secrets}=await fixture(t);
    const id=await setup();
    const scope=await auth.capture(a,alive)?.bind(target,true);
    assert.ok(scope);
    const get=secrets.get;
    secrets.get=async key=>{const result=await get(key);await open().store.setUrlFetch(4,false,alive);return result;};
    await assert.rejects(scope.credentials(),{code:'SCOPE_CHANGED'});
    await assert.rejects(auth.store.setUrlFetch(5,true,()=>env.trusted=false,id),{code:'SCOPE_CHANGED'});
    env.trusted=true;assert.equal(await auth.capture(a,alive)?.bind(target,true),undefined);
});

test('T15: one switch covers later roots and all windows, with isolated namespaces and invalidation',async t=>{
    const {a,b,auth,open,setup,env,store}=await fixture(t);
    const id=await setup();
    const other=open();
    env.folders=[folder(a)];
    const first=await auth.capture(a,alive)?.bind(target,true);
    assert.ok(first);
    env.folders.push(folder(b));
    const second=await other.capture(b,alive)?.bind(target,true);
    assert.ok(second);assert.notEqual(second.workspaceId,first.workspaceId);
    await first.assertCurrent();
    assert.equal(second.storageId,id);
    assert.equal((await store.list()).revision,4);
    await other.store.setUrlFetch(4,false,alive);
    await assert.rejects(second.assertCurrent(),{code:'SCOPE_CHANGED'});
    await assert.rejects(first.assertCurrent(),{code:'SCOPE_CHANGED'});
    assert.equal(await auth.capture(a,alive)?.bind(target,true),undefined);
    await store.setUrlFetch(5,true,alive);
    await assert.rejects(first.credentials(),{code:'SCOPE_CHANGED'});
    assert.equal(env.reads,0);
});

test('T15: a pending request cannot adopt a new authorization while reading the catalog',async t=>{
    const {a,auth,open,store,setup,env}=await fixture(t);
    const id=await setup();
    const other=open();
    await other.store.setUrlFetch(4,false,alive);
    // Force the first async catalog read to finish only AFTER a new enable is durable.
    const storage=require('../../imageTools/storage') as typeof import('../../imageTools/storage');
    const readDirectory=storage.safeDirectory;
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{ release=resolve; });
    const slow=t.mock.method(storage,'safeDirectory',async (...args:Parameters<typeof readDirectory>)=>{
        await gate;
        return readDirectory(...args);
    },{times:1});
    const capture=auth.capture(a,alive);
    try { await other.store.setUrlFetch(5,true,alive,id); }
    finally { release(); slow.mock.restore(); }
    assert.equal(await capture?.bind(target,true),undefined);
    assert.ok(await auth.capture(a,alive)?.bind(target,true));
    assert.equal(env.reads,0);
    assert.equal((await store.list()).revision,6);
});

test('unknown catalog versions, redirected files and incomplete records never select credentials',async t=>{
    const {a,setup,store,auth,env,file,root}=await fixture(t);
    await setup();
    const old=JSON.parse(await fs.readFile(file,'utf8'));
    for (const bad of [{...old,version:2},{...old,profiles:[{...old.profiles[0],secretRef:'foreign'}]},
        {...old,globalTarget:{...old.globalTarget,storageId:'bad'}},{...old,grants:[{}]}]) {
        await fs.writeFile(file,JSON.stringify(bad));
        await assert.rejects(store.list(),{code:'CONFIG_UNAVAILABLE'});
        assert.equal(await auth.capture(a,alive)?.bind(target,true),undefined);
    }
    const previous=join(root,'other');await fs.writeFile(previous,JSON.stringify(old));
    await fs.unlink(file);await fs.link(previous,file);
    await assert.rejects(store.list(),{code:'CONFIG_UNAVAILABLE'});
    assert.equal(env.reads,0);
});
