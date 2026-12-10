/** @file Provider editor defaults and save-triggered model discovery, using isolated stores and a synthetic upstream. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { installVscodeStub } from '../chat/__tests__/testUtils/vscodeStub';
import type { ProviderConfigWithoutSecrets } from '../types';

installVscodeStub({ values: {} });
// Make the command API visible before the TypeScript namespace import captures stub keys.
require('vscode').commands = { executeCommand: async () => undefined };
const { ConfigManager } = require('../configManager') as typeof import('../configManager');
const { ConfigWebviewController } = require('../views/configView') as typeof import('../views/configView');

/** Exercise the actual editor defaults and the protocol change listener without any VS Code secrets. */
test('provider editor suggests Bearer for Chat and Responses, x-api-key for Messages, and preserves an existing override on open', () => {
    const js = readFileSync(resolve(__dirname, '../../media/configView.js'), 'utf8');
    const part = (start: string, end: string) => js.slice(js.indexOf(start), js.indexOf(end, js.indexOf(start)));
    const auth = { value: 'none' }, api = { value: 'anthropic', addEventListener: (_: string, fn: () => void) => { change = fn; } };
    let change!: () => void;
    const scope = { document: { getElementById: () => auth }, byId: (_: string, bind: (el: unknown) => void) => bind(api) };
    const draft = runInNewContext(part('    function defaultAuthMode(', '    /** 创建默认模型配置') + part("        byId('provider-api-type'", "        byId('btn-save-provider'") + "\ncreateDefaultProvider('fixture')", scope);
    assert.equal(draft.authMode, 'auth_token'); assert.equal(draft.autoFetchModels, true); assert.equal(auth.value, 'none');
    for (const [protocol, expected] of [['anthropic','api_key'],['v1-response','auth_token'],['openai-compatible','auth_token']]) {
        api.value = protocol; change(); assert.equal(auth.value, expected);
    }
});

/** Use a real ConfigManager with in-memory storage and a stub Webview; no provider network or keychain access. */
function fixture() {
    const values = new Map<string, unknown>(), secrets = new Map<string, string>();
    const manager = new ConfigManager({ subscriptions: [], globalState: { get: (k: string, v: unknown) => values.get(k) ?? v, update: async (k: string, v: unknown) => { values.set(k, v); } }, secrets: { get: async (k: string) => secrets.get(k), store: async (k: string,v: string) => { secrets.set(k,v); }, delete: async (k: string) => { secrets.delete(k); } } } as unknown as import('vscode').ExtensionContext);
    const notices: Array<{level:string;message:string}> = [];
    const statuses: Array<{id:string; phase:string; saved:boolean; detail?:string}> = [];
    const view = Object.assign(Object.create(ConfigWebviewController.prototype), { manager, discoveries:new Map(), postMessage: (m:{payload:typeof statuses[number]})=>statuses.push(m.payload), postToast: (level:string,message:string) => notices.push({level,message}) });
    const provider: ProviderConfigWithoutSecrets = { id:'fixture', name:'Fixture', baseUrl:'https://first.invalid/v1', apiType:'openai-compatible', authMode:'auth_token', autoFetchModels:true, enabled:true, hasApiKey:false, customHeaders:[], models:[], createdAt:1, updatedAt:1 };
    const save = (changes: Partial<ProviderConfigWithoutSecrets>, apiKey?:string) => view.handleMessage({type:'saveProvider',payload:{provider:{...provider,...manager.getProvider(provider.id),...changes},apiKey}}) as Promise<void>;
    return {manager,provider,save,notices,statuses};
}

/** Saving uses the committed key and protocol; failure leaves both saved settings and the prior catalog intact. */
test('provider save discovers only with auto fetch enabled, rotates credentials, and keeps models on failure', async t => {
    const f=fixture(); t.after(()=>f.manager.dispose());
    const calls: Array<{url:string; headers:Headers}> = []; let fail=false;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        calls.push({url,headers:new Headers(init.headers)});
        return fail ? new Response('fixture-secret-echo',{status:401}) : Response.json({data:[{id:'model-'+calls.length}]});
    });
    await f.save({}, 'first-key');
    assert.equal(calls.length,1);assert.equal(calls[0].url,'https://first.invalid/v1/models');assert.equal(calls[0].headers.get('authorization'),'Bearer first-key');
    await f.save({apiType:'anthropic',authMode:'api_key',baseUrl:'https://second.invalid/v1'}, 'second-key');
    assert.equal(calls.length,2);assert.equal(calls[1].url,'https://second.invalid/v1/models');assert.equal(calls[1].headers.get('x-api-key'),'second-key');assert.equal(calls[1].headers.get('authorization'),null);
    assert.deepEqual(f.manager.getProvider('fixture')?.models.map(m=>m.modelId),['model-2']);
    fail=true;await f.save({name:'Edited'});assert.equal(calls.length,3);assert.equal(f.manager.getProvider('fixture')?.name,'Edited');assert.equal(f.manager.getProvider('fixture')?.models[0].modelId,'model-2');
    assert.deepEqual(f.statuses.map(s=>s.phase),['loading','updated','loading','updated','loading','failed']);assert.equal(f.notices.length,0);assert.equal(f.statuses[5].detail,'HTTP 401');assert.ok(f.statuses[5].saved);assert.ok(f.statuses.every(s=>s.id==='fixture'));assert.doesNotMatch(JSON.stringify(f.statuses),/fixture-secret/);
    await f.save({autoFetchModels:false});await f.save({autoFetchModels:true,enabled:false});assert.equal(calls.length,3);
});

/** A response started against the previous provider configuration cannot overwrite the new model list. */
test('older automatic refresh finishing last is ignored',async t=>{
    const f=fixture();t.after(()=>f.manager.dispose());let release!: (response:Response)=>void;let entered!:()=>void;
    const firstRequest=new Promise<void>(ok=>{entered=ok;});
    t.mock.method(globalThis,'fetch',async (url:string)=>{
        if(url.startsWith('https://first.invalid')){entered();return new Promise<Response>(ok=>{release=ok;});}
        return Response.json({data:[{id:'current'}]});
    });
    const first=f.save({});await firstRequest;await f.save({baseUrl:'https://second.invalid/v1'});
    release(Response.json({data:[{id:'obsolete'}]}));await first;
    assert.deepEqual(f.manager.getProvider('fixture')?.models.map(m=>m.modelId),['current']);
});

/** A failed provider must not complete, disable or erase another provider's in-flight card. */
test('simultaneous discoveries keep progress and failure on their own cards', async t=>{
    const f=fixture();t.after(()=>f.manager.dispose());let release!:(value:Response)=>void;
    let start!:()=>void;
    const entered=new Promise<void>(resolve=>{start=resolve;});
    t.mock.method(globalThis,'fetch',async(url:string)=>{
        if(url.startsWith('https://first.invalid')){start();return new Promise<Response>(resolve=>{release=resolve;});}
        return new Response('private-upstream-body',{status:401});
    });
    const slow=f.save({});await entered;
    await f.save({id:'other',baseUrl:'https://other.invalid/v1'});
    assert.deepEqual(f.statuses.map(v=>[v.id,v.phase]),[['fixture','loading'],['other','loading'],['other','failed']]);
    release(Response.json({data:[{id:'model'}]}));await slow;
    assert.equal(f.statuses.at(-1)?.id,'fixture');assert.equal(f.statuses.at(-1)?.phase,'updated');assert.equal(f.statuses[2].detail,'HTTP 401');
});

/** Missing authentication is inferred, never migrated over a saved value (including none). */
test('normalization preserves explicit auth choices and supplies missing protocol defaults',async()=>{
    const f=fixture();try {
        for(const [apiType,expected] of [['anthropic','api_key'],['openai-compatible','auth_token'],['v1-response','auth_token']] as const){
            const legacy={...f.provider,apiType} as Partial<ProviderConfigWithoutSecrets>;delete legacy.authMode;
            await f.manager.importConfig({version:1,exportedAt:1,providers:[legacy as ProviderConfigWithoutSecrets],currentModel:null});assert.equal(f.manager.getProvider('fixture')?.authMode,expected);
            for(const authMode of ['none','api_key','auth_token'] as const){await f.manager.saveProvider({...f.provider,apiType,authMode});assert.equal(f.manager.getProvider('fixture')?.authMode,authMode);}
        }
    } finally {f.manager.dispose();}
});

/** Exercise the real setting action, with reload replaced by a counter. */
test('changed models reload only on opt-in after setup',async t=>{
    const vscode=require('vscode'), setup=require('../setup/entry'); let enabled=false,completed=false,reloads=0;
    const manager={getCurrentModel:()=>({providerId:'p',modelId:'old'}),setCurrentModel:async()=>{}};
    const view=Object.assign(Object.create(ConfigWebviewController.prototype),{manager,postToast(){}});
    t.mock.method(setup,'setupSnapshot',()=>({completed}));t.mock.method(vscode.workspace,'getConfiguration',()=>({get:()=>enabled}));
    vscode.commands={executeCommand:async()=>{reloads++;}};
    const change=(id:string)=>view.handleMessage({type:'setCurrentModel',payload:{providerId:'p',modelId:id}});
    await change('new'); completed=true;await change('new');enabled=true;await change('old');assert.equal(reloads,0);
    await change('new');assert.equal(reloads,1);
});

/** Portable configs cannot transport arbitrary header values or redirect an existing local credential. */
test('portable export omits headers, restores locally held values only for their endpoint', async () => {
    const a=fixture(),b=fixture();
    try {
        await a.manager.saveProvider({...a.provider,customHeaders:[{key:'X-Internal',value:'fixture-private-marker'}],baseUrl:'https://first.invalid/v1?q=fixture-private-marker'},'fixture-local-key');
        const exported=a.manager.exportConfig();assert.doesNotMatch(JSON.stringify(exported),/fixture-private-marker|fixture-local-key/);
        await b.manager.importConfig(exported);assert.equal(b.manager.getProvider('fixture')?.hasApiKey,false);
        await a.manager.importConfig(exported);assert.equal(a.manager.getProvider('fixture')?.customHeaders[0].value,'fixture-private-marker');
        assert.equal(a.manager.getProvider('fixture')?.hasApiKey,true);
        exported.providers[0].baseUrl='https://other.invalid';await assert.rejects(a.manager.importConfig(exported),/导入未应用/);
        assert.equal(a.manager.getProvider('fixture')?.baseUrl,'https://first.invalid/v1?q=fixture-private-marker');
    } finally {a.manager.dispose();b.manager.dispose();}
});
