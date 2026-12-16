/** Test request ownership with local transports, no cloud SDK or live credentials. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { makeRequest, makeReply } from './imageFixture';
import type { ChatCliConfig } from '../../chat/cli/types';
import type { ConfigManager } from '../../configManager';
import type { CloudAdmission, ModelTarget } from '../types';

installVscodeStub({values:{}});
const {hasInlineImage}=require('../relayAdmission') as typeof import('../relayAdmission');
const {buildAnthropicForwardHeaders}=require('../../relay/anthropicHeaders') as typeof import('../../relay/anthropicHeaders');
const {buildOpenAIForwardHeaders}=require('../../relay/openAIHeaders') as typeof import('../../relay/openAIHeaders');
const {CliProcess}=require('../../chat/cli/cliProcess') as typeof import('../../chat/cli/cliProcess');
const {createRelayRouter}=require('../../relay/router') as typeof import('../../relay/router');
const {EditorRelay}=require('../../editorChat/relay') as typeof import('../../editorChat/relay');
const {EditorContinuation}=require('../../editorChat/continuation') as typeof import('../../editorChat/continuation');
const {LlsTaskService}=require('../../llsTask/service') as typeof import('../../llsTask/service');
const provider={id:'fixture',baseUrl:'https://model.invalid',apiType:'anthropic' as const,updatedAt:1,
    models:[],authMode:'none' as const,apiKey:'',customHeaders:[],enabled:true};
const manager={getCurrentModel:()=>({providerId:'fixture',modelId:'vision'}),getProviderWithSecret:async()=>provider,
    getProviderModel:()=>({}),isModelEnabled:()=>true,getResolvedUiLanguage:()=>'en'} as unknown as ConfigManager;

async function post(url:string, body:unknown, headers:Record<string,string>={}) {
    const response=await fetch(url,{method:'POST',headers:{...headers,'content-type':'application/json',connection:'close'},
        body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
    await response.arrayBuffer();
    return response.status;
}

test('T01: no cloud identity for text, existing URLs, assistant messages or tool arguments',()=>{
    const base64={type:'image',source:{type:'base64',data:'AQID'}};
    const user=(block:unknown)=>({messages:[{role:'user',content:[block]}]});
    assert.equal(hasInlineImage(user({type:'text',text:'data:image/png;base64,AQID'})),false);
    assert.equal(hasInlineImage(user({type:'image',source:{type:'url',url:'https://fixture.invalid/image'}})),false);
    assert.equal(hasInlineImage({messages:[{role:'assistant',content:[base64]}]}),false);
    assert.equal(hasInlineImage(user({type:'tool_use',input:base64})),false);
    assert.equal(hasInlineImage(user({type:'tool_result',content:[base64]})),true);
    assert.equal(hasInlineImage(user(base64)),true);
});

/** Only the executable and argv are substituted. CliProcess still owns the actual child and lifecycle. */
test('T01: per-spawn main capability, legacy bypass, restart invalidation and upstream isolation', {timeout:15000},async t=>{
    const cp=require('node:child_process') as typeof import('node:child_process');
    const spawn=cp.spawn;
    let childAuth='';
    t.mock.method(cp,'spawn',(_file:string,_args:string[],options:import('node:child_process').SpawnOptionsWithoutStdio)=>{
        childAuth=options.env?.ANTHROPIC_AUTH_TOKEN??'';
        return spawn(process.execPath,['-e','process.stdin.resume()'],options);
    });
    const cli=new CliProcess({mainRelay:true});
    const admissions: ModelTarget[]=[];
    let calls=0;
    const router=createRelayRouter({configManager:manager,captureCloud:req=>{
        const current=cli.captureMainRelay(req.headers);
        if (!current) return;
        return {bind:async model=>{assert.ok(current());admissions.push(model);return undefined;}};
    },adapters:[{apiType:'anthropic',handle:async ctx=>{
        calls++;
        for(const outbound of [buildAnthropicForwardHeaders(ctx.provider,ctx.req.headers),buildOpenAIForwardHeaders(ctx.provider,ctx.req.headers)]) {
            assert.ok(!JSON.stringify(outbound).includes(childAuth));
        }
        ctx.res.end('{}');
    }}]});
    const server=http.createServer((req,res)=>{void Promise.resolve(router(req,res)).catch(()=>{res.statusCode=500;res.end();});});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(async()=>{await cli.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
    const base=`http://127.0.0.1:${(server.address() as AddressInfo).port}/normal`;
    const config:ChatCliConfig={enabled:true,cliPath:process.execPath,cwd:process.cwd(),transport:'streamJsonStdio',cliArgs:[],
        cliEnv:{ANTHROPIC_BASE_URL:base,ANTHROPIC_AUTH_TOKEN:'legacy-placeholder',ANTHROPIC_API_KEY:'legacy-placeholder'}};
    await cli.start(config);
    assert.ok(cli.isRunningWithConfig(config));
    const first=childAuth;
    assert.ok(first.length===64 && !JSON.stringify(config).includes(first));
    const owned=cli.captureMainRelay({authorization:`Bearer ${first}`});assert.ok(owned?.());
    const url=base+'/v1/messages';
    assert.equal(await post(url,makeRequest()),200);
    assert.equal(await post(url,makeRequest(),{authorization:'Bearer legacy-placeholder'}),200);
    assert.equal(await post(url,{messages:[{role:'user',content:'text only'}]},{'x-api-key':first}),200);
    assert.equal(admissions.length,0);
    assert.equal(await post(url,makeRequest(),{authorization:`Bearer ${first}`}),200);
    assert.deepEqual(admissions.map(a=>a.modelId),['vision']);
    assert.ok(!JSON.stringify(admissions).includes(first));
    await cli.restart();
    assert.ok(childAuth!==first && !owned?.());
    assert.equal(await post(url,makeRequest(),{'x-api-key':first}),200);
    assert.equal(admissions.length,1);
    assert.equal(await post(url,makeRequest(),{'x-api-key':childAuth}),200);
    assert.equal(admissions.length,2);assert.equal(calls,6);
    const stopping=cli.stop();assert.equal(cli.captureMainRelay({'x-api-key':childAuth}),undefined);await stopping;
});

/** No archive callback: an independent editor without a left presentation still has a live owner. */
test('T01: independent relay pins the real model and rejects a capability rotated during provider lookup', {timeout:12000},async t=>{
    const requests:string[]=[];
    const upstream=http.createServer((req,res)=>{
        const parts:Buffer[]=[];
        req.on('data',chunk=>parts.push(chunk));
        req.on('end',()=>{
            requests.push(JSON.parse(Buffer.concat(parts).toString('utf8')).model);
            res.writeHead(200,{'content-type':'application/json'});res.end(makeReply('anthropic',false));
        });
    });
    await new Promise<void>(resolve=>upstream.listen(0,'127.0.0.1',resolve));
    const baseUrl=`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    let reached!:()=>void,release!:()=>void,hold=false;
    const waiting=new Promise<void>(resolve=>{reached=resolve;});
    const resume=new Promise<void>(resolve=>{release=resolve;});
    const local={...manager,getGlobalSystemPrompt:()=>'',getWorkspaceSystemPrompt:()=>'',
        getProviderWithSecret:async()=>{
            if (hold) {reached();await resume;}
            return {...provider,baseUrl};
        }} as unknown as ConfigManager;
    const service=new LlsTaskService(local), continuation=new EditorContinuation(service);
    const targets:ModelTarget[]=[];
    const relay=new EditorRelay(local,service,continuation,()=>{},undefined,(current):CloudAdmission=>({
        bind:async target=>{
            if (!current()) throw Error('stale owner');
            targets.push(target);
            return undefined;
        }
    }));
    t.after(async()=>{
        release();relay.dispose();continuation.disposeAll();service.dispose();
        upstream.closeAllConnections();await new Promise<void>(resolve=>upstream.close(()=>resolve()));
    });
    const settings={normalModel:'fixture/selected',taskFlowModel:'',compactionModel:'',reasoningEffort:'auto',
        permissionMode:'default',cacheTtl:'default',subagentsEnabled:false,autoCompactEnabled:false,codePreviewEnabled:false} as const;
    await relay.start();relay.configure(settings);relay.active=true;
    const url=relay.url+'/v1/messages';
    assert.equal(await post(url,makeRequest()),200);
    assert.deepEqual(targets.map(x=>[x.providerId,x.modelId,x.baseUrl]),[['fixture','selected',baseUrl]]);
    hold=true;
    const late=post(url,makeRequest());
    await waiting;relay.configure(settings);release();
    assert.equal(await late,400);
    assert.equal(await post(url,makeRequest()),403);
    assert.equal(targets.length,1);assert.deepEqual(requests,['selected']);
    assert.equal(relay.inFlight,0);
});
