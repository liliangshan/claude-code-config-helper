/** Cloud settings integration: temporary roots, synthetic form inputs and offline transport. */
import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import * as fs from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
import type {ConfigManager} from '../../configManager';
import type {SettingsReply,SettingsRequest} from '../settings';
import type {CloudHost} from '../authorization';
import {OfflineBucket} from './offlineBucket';
import {connection} from '../config';
import {testStorageConnection} from '../connectionTest';
installVscodeStub({values:{}});
const {CloudConfigStore}=require('../configStore') as typeof import('../configStore');
const {CloudAuthorization}=require('../authorization') as typeof import('../authorization');
const {CloudSettings}=require('../settings') as typeof import('../settings');
const {ConfigWebviewController}=require('../../views/configView') as typeof import('../../views/configView');
const vs=require('vscode');
const draft=connection({kind:'aws-s3',name:'Storage',bucket:'fixture',region:'us-east-1'});
const keys=()=>({accessKeyId:'synthetic-private-id',secretAccessKey:'synthetic-private-key'});
const gate=()=>{let release!:()=>void;const wait=new Promise<void>(r=>{release=r;});return {wait,release};};
async function setup(t:TestContext) {
    const root=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'cloud-panel-')));
    const folders=['one','two'].map(name=>({name,uri:{fsPath:join(root,name),scheme:'file',authority:''}}));
    for(const folder of folders) await fs.mkdir(folder.uri.fsPath);
    const manager={getResolvedUiLanguage:()=> 'zh-cn',
        listProviders:()=>assert.fail('URL settings must not enumerate models')} as unknown as ConfigManager;
    const vault=new Map<string,string>(),prompts:string[]=[];
    const env={allow:true,trusted:true,reads:0,fail:false,beforeCommit:async()=>{}};
    const host={domain:'test',trusted:()=>env.trusted,folders:()=>folders,modelCurrent:()=>true} as unknown as CloudHost;
    const store=new CloudConfigStore(join(root,'global'),{
        async get(k){env.reads++;return vault.get(k);},async delete(k){vault.delete(k);},
        async store(k,v){vault.set(k,v);await env.beforeCommit();if(env.fail)throw Error('synthetic-private');}});
    const auth=new CloudAuthorization(store,host),bucket=new OfflineBucket('aws-s3');
    const panels:InstanceType<typeof CloudSettings>[]=[];
    const original={input:vs.window.showInputBox,confirm:vs.window.showWarningMessage};
    vs.window.showInputBox=async()=>assert.fail('Saving inline credentials must not open another prompt');
    vs.window.showWarningMessage=async(_title:string,options:{detail:string;modal:boolean},confirm:string)=>{
        assert.equal(options.modal,true);prompts.push(options.detail);return env.allow?confirm:undefined;
    };
    t.after(async()=>{for(const panel of panels) panel.dispose();
        vs.window.showInputBox=original.input;vs.window.showWarningMessage=original.confirm;
        await fs.rm(root,{recursive:true,force:true});});
    function open() {
        const messages:SettingsReply[]=[];
        const panel=new CloudSettings(manager,m=>messages.push(m),auth,(s,r,id,options)=>testStorageConnection(s,r,id,{...options,transport:bucket.transport}));
        panels.push(panel);
        async function send(type:SettingsRequest['type'],payload:Partial<SettingsRequest>={}) {
            const requestId=payload.requestId??randomUUID();
            await panel.handle({type,requestId,...payload});
            const msg=messages.find(m=>m.requestId===requestId);
            assert.ok(msg);
            assert.ok(!JSON.stringify(msg).includes(root) && !/synthetic-private|secretRef|accessKey|sessionToken|private=hidden/.test(JSON.stringify(msg)));
            return msg;
        }
        return {panel,messages,send};
    }
    const primary=open();
    const create=async()=>{
        const result=await primary.send('cloudStorage/save',{revision:0,draft,keyAction:'long-term',credentialInput:keys()});
        assert.ok(result.ok && result.storageId);return result.storageId;};
    return {...primary,create,store,auth,open,root,folders,env,vault,prompts,bucket};
}

test('T16: new form probes are explicit, do not save, and carry verification into a single local save',async t=>{
    const f=await setup(t);
    const input={revision:0,draft:{...draft,prefix:'draft/probe/'},keyAction:'long-term',credentialInput:keys()} as const;
    f.env.allow=false; // No native confirmation should be reached, even for a new connection.
    assert.equal(f.bucket.calls.length+f.env.reads+f.vault.size,0);
    const tested=await f.send('cloudStorage/test',input);
    assert.ok(tested.ok && tested.testId && !tested.state && tested.publicRead===false);
    assert.equal(f.prompts.length,0);
    assert.deepEqual(f.bucket.calls.map(r=>r.method),['PUT','HEAD','PUT','HEAD','GET','GET']);
    assert.ok(f.bucket.calls.every(r=>r.url.pathname.startsWith('/draft/probe/_probe/')));
    assert.equal(f.vault.size+f.env.reads,0);assert.equal((await f.store.list()).revision,0);
    const saved=await f.send('cloudStorage/save',{...input,testId:tested.testId});
    assert.ok(saved.ok && saved.state?.profiles[0].tested && saved.state.profiles[0].versioned);
    assert.equal(saved.state.revision,1);assert.equal(f.vault.size,1);
    assert.equal(saved.state.urlFetchEnabled,false);assert.equal(f.bucket.calls.length,6);
});

test('T15: a draft test cannot verify a different configuration, credential, panel or revision',async t=>{
    const f=await setup(t),other=f.open();
    const input={revision:0,draft,keyAction:'long-term',credentialInput:keys()} as const;
    const {testId}=await f.send('cloudStorage/test',input);assert.ok(testId);
    const save={...input,testId};
    assert.equal((await other.send('cloudStorage/save',save)).error,'TEST_REQUIRED');
    for(const patch of [{testId:randomUUID()},{draft:{...draft,bucket:'another-bucket'}},
        {credentialInput:{...keys(),secretAccessKey:'synthetic-private-other'}}]) {
        assert.equal((await f.send('cloudStorage/save',{...save,...patch})).error,'TEST_REQUIRED');
    }
    assert.equal(f.vault.size,0);
    await other.send('cloudStorage/save',input);
    assert.equal((await f.send('cloudStorage/save',save)).error,'CONFIG_CONFLICT');
    assert.equal((await f.send('cloudStorage/save',{...save,revision:1})).error,'TEST_REQUIRED');
    assert.equal((await f.store.list()).profiles[0].tested,false);
});

test('T16: a single click rechecks the saved secret and commits the matching draft without an extra probe',async t=>{
    const f=await setup(t),storageId=await f.create();
    const input={storageId,revision:1,draft:{...draft,prefix:'new-path/'},keyAction:'keep'} as const;
    const original=[...f.vault.values()][0];
    const bad=await f.send('cloudStorage/test',{...input,draft:connection({kind:'s3-compatible',region:'auto',name:'Other',bucket:'fixture',endpoint:'https://other.invalid'})});
    assert.equal(bad.error,'INVALID_CREDENTIALS');
    assert.equal((await f.send('cloudStorage/test',{...input,keyAction:'clear'})).error,'INVALID_PROFILE');
    assert.equal(f.prompts.length,0);
    f.env.allow=false;
    assert.equal(f.env.reads+f.bucket.calls.length,0);
    const checked=await f.send('cloudStorage/test',input);
    assert.equal(f.prompts.length,0);
    assert.ok(checked.testId && checked.ok);assert.equal(f.env.reads,1);
    assert.equal((await f.store.list()).profiles[0].tested,false);
    assert.ok(f.bucket.calls.every(r=>r.url.pathname.startsWith('/new-path/_probe/')));
    const saved=await f.send('cloudStorage/save',{...input,testId:checked.testId});
    assert.ok(saved.state?.profiles[0].tested && saved.state.profiles[0].prefix==='new-path/');
    assert.ok(f.vault.size===1 && [...f.vault.values()][0]===original);
    assert.equal(f.bucket.calls.length,6);assert.equal(f.env.reads,1);
});

test('T15: failed unrelated draft preserves live grants, failed live retest invalidates them and allows a retry',async t=>{
    const f=await setup(t),storageId=await f.create();
    const tested=await f.send('cloudStorage/test',{storageId,revision:1});
    assert.ok(tested.ok);
    await f.send('cloudStorage/urlFetch',{storageId,enabled:true,revision:2});
    f.bucket.wrongBytes=true;
    const input={storageId,revision:3,draft,keyAction:'keep'} as const;
    const other=await f.send('cloudStorage/test',{...input,draft:{...draft,bucket:'other-bucket'}});
    assert.equal(other.error,'PROBE_FAILED');assert.equal(other.revokedRevision,undefined);
    assert.equal((await f.send('cloudStorage/list')).state!.storageId,storageId);
    const revoked=await f.send('cloudStorage/test',input);
    assert.equal(revoked.error,'PROBE_FAILED');assert.equal(revoked.revokedRevision,4);
    assert.ok(!revoked.state?.profiles[0].tested && !revoked.state?.storageId && !revoked.state?.urlFetchEnabled);
    f.bucket.wrongBytes=false;
    const retry=await f.send('cloudStorage/test',{...input,revision:4});assert.ok(retry.testId);
    const saved=await f.send('cloudStorage/save',{...input,revision:4,testId:retry.testId});
    assert.ok(saved.state?.profiles[0].tested && !saved.state.storageId);
});

test('T16: public read is measured on the host, carried by the proof and disclosed on global enable',async t=>{
    const f=await setup(t);
    f.bucket.anonymousStatus=200;
    const input={revision:0,draft,keyAction:'long-term',credentialInput:keys()} as const;
    const test=await f.send('cloudStorage/test',input);
    assert.ok(test.ok && test.publicRead && test.testId);
    assert.equal(f.prompts.length,0);assert.equal(f.bucket.calls.length,5);assert.equal(f.vault.size,0);
    const saved=await f.send('cloudStorage/save',{...input,testId:test.testId});
    assert.ok(saved.ok && saved.state?.profiles[0].publicRead && saved.state.profiles[0].tested);
    const storageId=saved.storageId;
    assert.equal(f.bucket.calls.length,5);assert.equal(f.prompts.length,0);
    const granted=await f.send('cloudStorage/urlFetch',{storageId,enabled:true,revision:1});
    assert.equal(f.prompts.length,1);
    assert.ok(granted.ok && f.prompts[0].includes('公有读') && !f.prompts[0].includes('有效期（分钟）'));
    assert.ok((await f.auth.retentionScope(f.auth.settingsRoots()[0]))?.profile.publicRead);
    f.bucket.anonymousStatus=403;
    const retry=await f.send('cloudStorage/test',{storageId,revision:2,draft,keyAction:'keep'});
    assert.ok(retry.ok && retry.testId && retry.publicRead===false);
    const privateAgain=await f.send('cloudStorage/save',{storageId,revision:2,draft,keyAction:'keep',testId:retry.testId});
    assert.ok(privateAgain.state?.profiles[0].tested && !privateAgain.state.profiles[0].publicRead);
    assert.equal(f.prompts.length,1);
});

test('T16: test and save do not enable; global confirmation is not scoped to one folder',async t=>{
    const f=await setup(t);
    const initial=await f.send('cloudStorage/list');
    assert.ok(initial.state && !('folders' in initial.state) && !('models' in initial.state));
    assert.equal(initial.state.revision,0);assert.equal(initial.state.urlFetchEnabled,false);
    const storageId=await f.create();
    assert.equal(f.bucket.calls.length+f.env.reads,0);
    assert.equal((await f.send('cloudStorage/select',{storageId,revision:1})).error,'TEST_REQUIRED');
    assert.equal((await f.send('cloudStorage/urlFetch',{storageId,revision:1,enabled:true})).error,'TEST_REQUIRED');
    f.env.allow=false;
    const tested=await f.send('cloudStorage/test',{storageId,revision:1});
    assert.equal(f.prompts.length,0);assert.equal(f.bucket.calls.length,6);
    assert.ok(tested.state?.profiles[0].tested && !tested.state.storageId && !tested.state.urlFetchEnabled);
    const enable={storageId,revision:2,enabled:true};
    assert.equal((await f.send('cloudStorage/urlFetch',{...enable,folderId:f.root} as any)).error,'INVALID_PROFILE');
    assert.equal((await f.send('cloudStorage/urlFetch',enable)).error,'NOT_CONFIRMED');
    assert.equal(f.prompts.length,1);f.env.allow=true;
    const enabled=await f.send('cloudStorage/urlFetch',enable);
    assert.equal(enabled.state?.storageId,storageId);assert.ok(enabled.state?.urlFetchEnabled);
    assert.ok(f.prompts.every(p=>p.includes('所有受信任的工作区') && !p.includes(f.root) && p.includes('剪贴板') && p.includes('60')));
    const off=await f.send('cloudStorage/urlFetch',{revision:3,enabled:false});
    assert.ok(!off.state?.urlFetchEnabled && off.state?.storageId===storageId);
    assert.equal(f.prompts.length,2);
    assert.ok((await f.send('cloudStorage/urlFetch',{revision:4,enabled:true})).ok);
    const removed=await f.send('cloudStorage/remove',{storageId,revision:5});
    assert.equal(removed.state?.profiles.length,0);assert.equal(f.vault.size,0);
    assert.ok(!removed.state?.storageId && !removed.state?.urlFetchEnabled);
    assert.ok(f.prompts.at(-1)?.includes('全局 URL'));assert.equal(f.bucket.objects.size,1);
    assert.ok(!f.prompts.join('').includes('synthetic-private'));
});

test('T15/T16: only explicit valid replacement fields reach SecretStorage; failed edits preserve the old group',async t=>{
    const f=await setup(t);
    const storageId=await f.create();
    const original=[...f.vault.values()][0];
    const temporary={...keys(),sessionToken:'synthetic-private-session',expiresAtMs:Date.now()+3600000};
    const replace=(keyAction:SettingsRequest['keyAction'],credentialInput?:SettingsRequest['credentialInput'])=>
        f.send('cloudStorage/save',{storageId,revision:1,draft,keyAction,credentialInput});
    for (const action of ['keep','clear','long-term'] as const) {
        assert.equal((await replace(action,temporary)).error,'INVALID_CREDENTIALS');
    }
    for (const credentialInput of [undefined,keys(),{...temporary,expiresAtMs:NaN},{...temporary,sessionToken:''},
        {...temporary,secretAccessKey:' '},{...temporary,accessKeyId:'bad id'},{...temporary,secretRef:'forged'}]) {
        assert.equal((await replace('temporary',credentialInput)).error,'INVALID_CREDENTIALS');
    }
    assert.equal((await replace('long-term')).error,'INVALID_CREDENTIALS');
    assert.equal((await replace('temporary',{...temporary,expiresAtMs:Date.now()-60000})).error,'CREDENTIAL_EXPIRED');
    assert.equal((await f.send('cloudStorage/list',{credentialInput:keys()})).error,'INVALID_PROFILE');
    assert.ok(f.vault.size===1 && [...f.vault.values()][0]===original);
    assert.equal((await f.store.list()).revision,1);
    const saved=await replace('temporary',temporary);
    assert.ok(saved.ok && saved.state?.profiles[0].hasCredentials && !saved.state.profiles[0].tested);
    assert.equal(f.vault.size,1);
    const stored=JSON.parse([...f.vault.values()][0]);
    assert.ok(stored.mode==='temporary' && stored.sessionToken===temporary.sessionToken && stored.expiresAtMs===temporary.expiresAtMs);
    assert.equal(f.bucket.calls.length+f.env.reads,0);
    const disk=await fs.readFile(join(f.root,'global','cloud-storage','catalog.json'),'utf8');
    assert.ok(!disk.includes('synthetic-private'));
    const cleared=await f.send('cloudStorage/save',{storageId,revision:2,draft,keyAction:'clear'});
    assert.equal(cleared.state?.profiles[0].hasCredentials,false);assert.equal(f.vault.size,0);
});

test('T15: closing during inline credential storage rolls back the new secret and discards the receipt',{timeout:10000},async t=>{
    const f=await setup(t),storageId=await f.create();
    const original=[...f.vault.values()][0],reached=gate(),finish=gate();
    f.env.beforeCommit=async()=>{reached.release();await finish.wait;};
    const before=f.messages.length;
    const pending=f.panel.handle({type:'cloudStorage/save',requestId:randomUUID(),storageId,revision:1,draft,keyAction:'long-term',
        credentialInput:{...keys(),secretAccessKey:'synthetic-private-changed'}});
    await reached.wait;f.panel.dispose();finish.release();await pending;
    assert.equal(f.messages.length,before);assert.equal((await f.store.list()).revision,1);
    assert.ok(f.vault.size===1 && [...f.vault.values()][0]===original);
});

test('T16: editing a saved COS connection preserves keys until explicit replacement, then requires a new test and grant',async t=>{
    const f=await setup(t);
    const cos=connection({...draft,kind:'tencent-cos',bucket:'fixture-1250000000',region:'ap-shanghai'});
    const first=await f.send('cloudStorage/save',{revision:0,draft:cos,keyAction:'long-term',credentialInput:keys()});
    assert.ok(first.ok && first.storageId && first.state);
    const storageId=first.storageId;
    await f.store.testConnection(1,storageId,()=>true,async()=>({versioned:true,publicRead:false}));
    assert.ok((await f.send('cloudStorage/urlFetch',{storageId,enabled:true,revision:2})).ok);
    const original=[...f.vault.values()][0];
    const keep=await f.send('cloudStorage/save',{storageId,revision:3,draft:{...cos,name:'changed'},keyAction:'keep'});
    assert.ok(keep.state?.profiles[0].tested && keep.state.storageId===storageId);
    assert.ok(f.vault.size===1 && [...f.vault.values()][0]===original);
    const replace=await f.send('cloudStorage/save',{storageId,revision:4,draft:cos,keyAction:'long-term',
        credentialInput:{...keys(),secretAccessKey:'synthetic-private-rotated'}});
    assert.ok(replace.ok && replace.state?.profiles[0].hasCredentials && !replace.state.profiles[0].tested);
    assert.equal(replace.state.storageId,undefined);
    assert.ok(f.vault.size===1 && [...f.vault.values()][0]!==original);
    assert.equal(f.bucket.calls.length,0);
});

test('One saved global destination across panels, even without an open root; no implicit fallback or model enumeration',async t=>{
    const f=await setup(t),other=f.open();
    assert.equal((await f.send('cloudStorage/urlFetch',{revision:0,enabled:true})).error,'TEST_REQUIRED');
    f.folders.length=0;
    const verified={versioned:true,publicRead:false};
    const first=await f.store.save(0,undefined,draft,{action:'replace',credentials:{...keys(),mode:'long-term'}},()=>true,verified);
    const second=await f.store.save(1,undefined,{...draft,bucket:'second'},{action:'replace',credentials:{...keys(),mode:'long-term'}},()=>true,{...verified,publicRead:true});
    assert.equal((await f.send('cloudStorage/urlFetch',{revision:2,enabled:true})).error,'TEST_REQUIRED');
    const selected=await f.send('cloudStorage/select',{revision:2,storageId:first.id});
    assert.ok(selected.state?.storageId===first.id && !selected.state.urlFetchEnabled);assert.equal(f.prompts.length,0);
    const on=await f.send('cloudStorage/urlFetch',{revision:3,enabled:true});
    assert.equal(on.state?.urlFetchEnabled,true);
    assert.equal((await other.send('cloudStorage/list')).state?.urlFetchEnabled,true);
    assert.equal((await other.send('cloudStorage/urlFetch',{revision:3,enabled:false})).error,'CONFIG_CONFLICT');
    f.env.allow=false;
    const change={revision:4,storageId:second.id};
    assert.equal((await other.send('cloudStorage/select',change)).error,'NOT_CONFIRMED');
    assert.equal((await f.send('cloudStorage/list')).state?.storageId,first.id);
    f.env.allow=true;
    const changed=await other.send('cloudStorage/select',change);
    assert.ok(changed.state?.urlFetchEnabled && changed.state.storageId===second.id);
    assert.ok(f.prompts.at(-1)?.includes('公有读'));
    assert.equal((await f.send('cloudStorage/urlFetch',{revision:5,enabled:false})).state?.urlFetchEnabled,false);
    assert.equal((await other.send('cloudStorage/list')).state?.urlFetchEnabled,false);
    assert.equal(f.env.reads+f.bucket.calls.length,0);
});

test('T15: failed credential save, editor conflicts and invalid switch updates',async t=>{
    const f=await setup(t),other=f.open();const storageId=await f.create();
    const old=await other.send('cloudStorage/list');
    const saved=[...f.vault.values()][0];f.env.fail=true;
    const credentialInput={...keys(),secretAccessKey:'synthetic-private-replacement'};
    assert.equal((await f.send('cloudStorage/save',{storageId,revision:1,draft,keyAction:'long-term',credentialInput})).error,'SECRET_UNAVAILABLE');
    assert.ok(f.vault.size===1 && [...f.vault.values()][0]===saved);
    f.env.fail=false;
    for (const patch of [{signedUrlTtlMinutes:9},{signedUrlTtlMinutes:1441},{signedUrlTtlMinutes:12.5},{secretRef:'bad'},{tested:true},{publicRead:true}]) {
        const r=await f.send('cloudStorage/save',{storageId,revision:1,draft:{...draft,...patch},keyAction:'keep'});
        assert.equal(r.error,'INVALID_PROFILE');
    }
    const edited=await f.send('cloudStorage/save',{storageId,revision:1,draft:{...draft,signedUrlTtlMinutes:17},keyAction:'keep'});
    assert.equal(edited.state?.profiles[0].signedUrlTtlMinutes,17);
    assert.equal((await other.send('cloudStorage/save',{storageId,revision:old.state!.revision,draft,keyAction:'keep'})).error,'CONFIG_CONFLICT');
    assert.equal((await f.send('cloudStorage/urlFetch',{revision:old.state!.revision,enabled:true})).error,'CONFIG_CONFLICT');
    assert.equal((await f.send('cloudStorage/urlFetch',{revision:2})).error,'INVALID_PROFILE');
    assert.equal((await f.send('cloudStorage/urlFetch',{revision:2,enabled:true,storageId:'invalid'})).error,'INVALID_PROFILE');
    assert.equal((await f.send('cloudStorage/list')).state?.urlFetchEnabled,false);
    f.env.trusted=false;assert.ok(!('folders' in (await f.send('cloudStorage/list')).state!));
    assert.equal(f.bucket.calls.length+f.env.reads,0);
});

for(const reason of ['cancel','close','edit'] as const) test(`T15: late test is discarded on ${reason}`,{timeout:15000},async t=>{
    const f=await setup(t);const storageId=await f.create();
    const reached=gate(),finish=gate();const send=f.bucket.transport;
    f.bucket.transport=async(req,signal)=>{reached.release();await finish.wait;return send(req,signal);};
    const requestId=randomUUID();
    const pending=f.panel.handle({type:'cloudStorage/test',storageId,requestId,revision:1,draft,keyAction:'keep'});
    await reached.wait;
    try {
        if(reason==='cancel') await f.panel.handle({type:'cloudStorage/cancelTest',requestId});
        if(reason==='close') f.panel.dispose();
        if(reason==='edit') await f.store.save(1,storageId,{...draft,bucket:'different'},{action:'keep'});
    } finally {finish.release();}
    await pending;
    const receipt=f.messages.find(m=>m.requestId===requestId);
    if(reason==='close')assert.equal(receipt,undefined);else assert.equal(receipt?.ok,false);
    assert.equal((await f.store.list()).profiles[0].tested,false);
});

test('T16: provider-only and wizard hosts reject cloud messages, including nested envelopes',async t=>{
    const {panel}=await setup(t);
    const calls=t.mock.method(panel,'handle');
    for (const pageOptions of [{embedded:true,providersOnly:true},{providersOnly:true}]) {
        const view=Object.assign(Object.create(ConfigWebviewController.prototype),{pageOptions,cloud:panel});
        const message={type:'cloudStorage/list',requestId:randomUUID()};
        view.receiveMessage(message);view.receiveMessage({type:'setup/providers',message});
    }
    assert.equal(calls.mock.callCount(),0);
});
