/** @file R28 isolated provider mutations: exercise the view protocol, delayed writes and discovery without live settings. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {installVscodeStub} from '../chat/__tests__/testUtils/vscodeStub';
import {PROVIDERS_STATE_KEY,CURRENT_MODEL_STATE_KEY} from '../constants';
import type {ModelConfig,ProviderConfigWithoutSecrets} from '../types';
installVscodeStub({values:{}});
const {ConfigManager}=require('../configManager') as typeof import('../configManager');
const {ConfigWebviewController}=require('../views/configView') as typeof import('../views/configView');
const model=(id:string)=>({modelId:id,displayName:id,enabled:true} as ModelConfig);
const provider=(id:string)=>({id,name:id,enabled:true,apiType:'anthropic',baseUrl:'https://example.invalid',authMode:'api_key',autoFetchModels:false,createdAt:1,updatedAt:1,models:[model('shared')],customHeaders:[],hasApiKey:true} as ProviderConfigWithoutSecrets);
/** An asynchronous Memento makes overlapping read/modify/write cycles deterministic. */
function fixture() {
    const store=new Map<string,unknown>([[PROVIDERS_STATE_KEY,[provider('a'),provider('b')]], [CURRENT_MODEL_STATE_KEY,{providerId:'a',modelId:'shared'}]]);
    const vault=new Map([['claudeRouter.providerApiKey.a','fixture'],['claudeRouter.providerApiKey.b','fixture']]);
    const ctx={subscriptions:[],globalState:{get:(k:string,d:unknown)=>store.get(k)??d,update:async(k:string,v:unknown)=>{await new Promise(r=>setImmediate(r));store.set(k,v);}},
        secrets:{get:async(k:string)=>vault.get(k),delete:async(k:string)=>{vault.delete(k);}}};
    const manager=new ConfigManager(ctx as never), receipts:Array<{submissionId:string;ok:boolean}>=[];
    const view=Object.assign(Object.create(ConfigWebviewController.prototype),{manager,discoveries:new Map(),postToast(){},postMessage(m:any){if(m.type==='config/saveReceipt')receipts.push({submissionId:m.submissionId,ok:m.ok});}});
    return {manager,store,vault,receipts,send:(type:string,payload:unknown,submissionId?:string)=>view.handleMessage({type,payload,submissionId}) as Promise<void>};
}

test('R28 two switch intents and a concurrent discovery commit do not overwrite unrelated catalog entries',async t=>{
    const f=fixture();t.after(()=>f.manager.dispose());
    await Promise.all([f.send('setProviderEnabled',{providerId:'b',enabled:false}),f.send('setModelEnabled',{providerId:'a',modelId:'shared',enabled:false}),
        f.manager.replaceProviderModels('a',[model('shared'),model('new')])]);
    assert.equal(f.manager.getProvider('b')?.enabled,false);assert.equal(f.manager.getProviderModel('a','shared')?.enabled,false);
    assert.ok(f.manager.getProviderModel('a','new'));assert.equal(f.vault.size,2);
});

test('R28 scoped model save keeps receipts and deletion clears only the selected provider/model pair',async t=>{
    const f=fixture();t.after(()=>f.manager.dispose());
    await f.send('saveModel',{providerId:'a',model:model('extra'),create:true},'form1');
    assert.deepEqual(f.receipts,[{submissionId:'form1',ok:true}]);assert.ok(f.manager.getProviderModel('a','extra'));
    await f.send('deleteModel',{providerId:'b',modelId:'shared'});assert.deepEqual(f.manager.getCurrentModel(),{providerId:'a',modelId:'shared'});
    await f.send('deleteModel',{providerId:'a',modelId:'shared'});assert.equal(f.manager.getCurrentModel(),null);
    assert.ok(f.manager.getProviderModel('a','extra'));assert.equal(f.vault.size,2);
});

test('R28 delayed view discovery merges switches but cannot resurrect a manually deleted model',async t=>{
    const f=fixture();t.after(()=>f.manager.dispose());
    let release!:(r:Response)=>void,entered!:()=>void;
    t.mock.method(globalThis,'fetch',async()=>{entered();return new Promise<Response>(r=>{release=r;});});
    for (const remove of [false,true]) {
        const started=new Promise<void>(r=>{entered=r;});const discovery=f.send('fetchProviderModels',{providerId:'a'});await started;
        if (remove) await f.send('deleteModel',{providerId:'a',modelId:'new'});
        else await Promise.all([f.send('setModelEnabled',{providerId:'a',modelId:'shared',enabled:false}),f.send('setProviderEnabled',{providerId:'b',enabled:false})]);
        release(Response.json({data:[{id:'shared'},{id:'new'}]}));await discovery;
        assert.equal(!!f.manager.getProviderModel('a','new'),!remove);assert.equal(f.manager.getProviderModel('a','shared')?.enabled,false);assert.equal(f.manager.getProvider('b')?.enabled,false);
    }
});

test('R28 deleting a workspace model preserves another global default',async t=>{
    const f=fixture();t.after(()=>f.manager.dispose());const vscode=require('vscode');
    const workspace={providerId:'a',modelId:'shared'}, global={providerId:'b',modelId:'shared'};
    const scopes:any={workspaceValue:workspace,globalValue:global};
    t.mock.method(vscode.workspace,'getConfiguration',()=>({inspect:()=>scopes,update:async(_k:string,v:unknown,target:number)=>{scopes[target===vscode.ConfigurationTarget.Workspace?'workspaceValue':'globalValue']=v;}}));
    await f.send('deleteModel',workspace);assert.equal(scopes.workspaceValue,undefined);assert.deepEqual(f.manager.getCurrentModel(),global);assert.equal(f.store.get(CURRENT_MODEL_STATE_KEY),null);
});

test('R28 confirmed deletion removes only the reviewed revision; late catalog changes require a new confirmation',async t=>{
    const f=fixture();t.after(()=>f.manager.dispose());const before=f.manager.getProvider('a')!;
    await f.manager.replaceProviderModels('a',[model('shared'),model('new')]);
    await f.send('deleteProvider',{providerId:'a',expectedRevision:before.updatedAt},'old');
    assert.deepEqual(f.receipts,[{submissionId:'old',ok:false}]);assert.ok(f.manager.getProviderModel('a','new'));assert.equal(f.vault.size,2);
    await f.send('deleteProvider',{providerId:'a',expectedRevision:f.manager.getProvider('a')!.updatedAt},'current');
    assert.deepEqual(f.receipts[1],{submissionId:'current',ok:true});assert.equal(f.manager.getProvider('a'),undefined);
    assert.ok(f.manager.getProviderModel('b','shared'));assert.equal(f.manager.getCurrentModel(),null);assert.equal(f.vault.size,1);
});
