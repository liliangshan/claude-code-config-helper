/** @file R16: client admission, protocol conversion and request lifetime, against loopback only. */
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { test, type TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { requestUsageRegistry } from '../../chatRuntime/requestUsage';
import type { RelayRequestOutcome } from '../requestOutcome';
import { convertAnthropicToOpenAIChat } from '../converters/anthropicToOpenAIChat';
import { convertAnthropicToOpenAIResponses } from '../converters/anthropicToOpenAIResponses';
installVscodeStub({values:{}});
const {createRelayRouter} = require('../router') as typeof import('../router');
const adapters = [require('../anthropicProxy').AnthropicProxyAdapter, require('../openaiChatProxy').OpenAIChatProxyAdapter, require('../openaiResponsesProxy').OpenAIResponsesProxyAdapter];
const common = {model:'p/m',metadata:{session_id:'fixture'}};
const text = (role:string,content:string) => ({role,content});
const thinking = {role:'assistant',content:[{type:'thinking',thinking:'fixture'}]};
/** Start a loopback-only server and close its sockets after each case. */
async function endpoint(t:TestContext, server:http.Server) {
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>{server.closeAllConnections();server.close();});
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
/** Observe production request lifecycle and registry cardinality without inspecting user data. */
async function fixture(t:TestContext,index:number) {
    requestUsageRegistry.clearRequestUsageBindings();t.after(()=>requestUsageRegistry.clearRequestUsageBindings());
    const sent:Record<string,any>[]=[];const results:RelayRequestOutcome[]=[];let starts=0,ends=0;
    const baseUrl=await endpoint(t,http.createServer(async(req,res)=>{const chunks:Buffer[]=[];for await(const c of req)chunks.push(c);
        sent.push(JSON.parse(Buffer.concat(chunks).toString()));res.setHeader('content-type','application/json');
        res.end(JSON.stringify(index===0?{id:'m',type:'message',role:'assistant',content:[{type:'text',text:'ok'}],stop_reason:'end_turn'}:
            index===1?{choices:[{message:{content:'ok'},finish_reason:'stop'}]}:{status:'completed',output:[]}));}));
    const adapter=new adapters[index]();const provider={id:'p',models:[],enabled:true,authMode:'none',baseUrl,apiType:adapter.apiType,customHeaders:[]};
    const router=createRelayRouter({configManager:{getCurrentModel:()=>({providerId:'p',modelId:'m'}),getProviderWithSecret:async()=>provider} as never,adapters:[adapter],
        onUpstreamRequestStart:()=>{starts++;},onUpstreamRequestEnd:()=>{ends++;},onUpstreamRequestOutcome:r=>results.push(r)});
    const url=await endpoint(t,http.createServer((req,res)=>{void Promise.resolve(router(req,res)).catch(()=>{res.statusCode=500;res.end();});}));
    const send=(body:unknown)=>fetch(url+'/v1/messages',{method:'POST',body:typeof body==='string'?body:JSON.stringify(body)});
    const count=()=> (requestUsageRegistry as unknown as {entries: Map<string,unknown>}).entries.size;
    return {sent,results,send,count,lifecycle:()=>[starts,ends]};
}

for(const [index,protocol] of ['anthropic','chat','responses'].entries()) {
    test(`R16 ${protocol}: invalid envelopes never start upstream or register usage`,async t=>{
        const f=await fixture(t,index);
        for(const body of ['', 'null','[]','true','42','"value"','{','{}',{...common,messages:[]},{...common,messages:{}},{...common,messages:[null]},
            {...common,messages:[{role:'user',content:{}}]}, {...common,messages:[{role:'user',content:[]}]}]) {
            const r=await f.send(body);assert.equal(r.status,400);assert.equal((await r.json() as any).error.type,'invalid_request_error');
        }
        assert.deepEqual(f.lifecycle(),[0,0]);assert.equal(f.sent.length,0);assert.equal(f.count(),0);
    });
    test(`R16 ${protocol}: conversion-empty final turn is local 400 and prunable, never replays prior input`,async t=>{
        const f=await fixture(t,index);
        for(let i=0;i<4;i++) {
            const r=await f.send({...common,messages:[text('user','earlier'),thinking]});assert.equal(r.status,400);
            assert.equal((await r.json() as any).error.type,'invalid_request_error');
        }
        assert.equal(f.sent.length,0);assert.deepEqual(f.lifecycle(),[4,4]);assert.equal(f.results.length,4);
        assert.ok(f.results.every(v=>v.stage==='request_validation' && v.status==='error' && v.upstreamStatus===undefined && v.retryable===false));
        assert.equal(f.count(),4);requestUsageRegistry.prune(new Set());assert.equal(f.count(),0);
    });
    test(`R16 ${protocol}: retain ordered system reminders, live text and valid metadata`,async t=>{
        const f=await fixture(t,index);const r=await f.send({...common,system:[{type:'text',text:'# currentDate\n当前时间：fixture'}],
            metadata:{user_id:'fixture',trace:'trace',nested:{x:'ignored'}},messages:[text('user','first'),thinking,text('system','reminder'),text('user','last')]});
        await r.arrayBuffer();assert.equal(r.status,200);assert.equal(f.sent.length,1);const wire=f.sent[0];const turns=wire.messages??wire.input;
        const roles=turns.filter((m:any)=>m.role!=='system'||JSON.stringify(m.content).includes('reminder')).map((m:any)=>m.role);
        assert.deepEqual(roles,index===2 ? ['developer','user','developer','user'] : ['user','system','user']);
        assert.ok(JSON.stringify(turns).includes('reminder'));assert.ok(!JSON.stringify(wire.system??[]).includes('"text":""'));
        if(index===2) assert.deepEqual(wire.metadata,{user_id:'fixture',trace:'trace'});
        if(index===1) {assert.equal(wire.user,'fixture');assert.equal(wire.metadata,undefined);}
    });
}

test('Responses: send a trailing developer once, then append only actual conversation turns',async t=>{
    const f=await fixture(t,2);
    const messages=[text('user','first'),text('system','[SYSTEM NOTIFICATION] fixture')];
    for (let i=0;i<3;i++) {
        const r=await f.send({...common,system:'fixture rules',messages});
        await r.arrayBuffer();assert.equal(r.status,200);
        assert.equal(f.sent.length,i+1);
        assert.deepEqual(f.lifecycle(),[i+1,i+1]);
        const input=f.sent[i].input;
        if (i===0) {
            assert.deepEqual(input.map((m:{role:string})=>m.role),['developer','user','developer']);
            assert.deepEqual(input[2].content,[{type:'input_text',text:messages[1].content}]);
        } else {
            assert.deepEqual(input.slice(0,-2),f.sent[i-1].input);
            assert.deepEqual(input.slice(-2),[
                {role:'assistant',content:[{type:'output_text',text:'ok'}]},
                {role:'user',content:[{type:'input_text',text:`next ${i}`}]}
            ]);
        }
        messages.push(text('assistant','ok'),text('user',`next ${i+1}`));
    }
});

test('Responses: mixed system tool updates preserve the top-level prefix on the wire',async t=>{
    const f=await fixture(t,2);
    const messages: unknown[]=[text('user','first')];
    for (let i=0;i<2;i++) {
        const r=await f.send({...common,system:'fixture rules',messages,
            tools:[{name:'Read',input_schema:{type:'object'}}]});
        await r.arrayBuffer();assert.equal(r.status,200);
        assert.equal(f.sent.length,i+1);
        messages.push({role:'system',content:[{type:'text',text:'catalog update'},
            {type:'tool_addition',tool:{name:'Read'}}]},text('user','next'));
    }
    const [first,later]=f.sent;
    assert.equal(first.instructions,'Follow the developer instructions.');
    assert.equal(later.instructions,first.instructions);
    assert.deepEqual(later.tools,first.tools);
    assert.deepEqual(later.input,[...first.input,
        {role:'developer',content:[{type:'input_text',text:'catalog update'}]},
        {role:'user',content:[{type:'input_text',text:'next'}]}]);
});

test('R16 OpenAI converters explain unsupported metadata without echoing values',()=>{
    for(const convert of [convertAnthropicToOpenAIChat,convertAnthropicToOpenAIResponses]) {
        const result=convert({messages:[text('user','ok')],metadata:{user_id:'u',nested:{s:'PRIVATE_FIXTURE'}}});
        assert.ok(result.warnings.some(w=>w.code==='ignored_metadata_fields'));assert.ok(!JSON.stringify(result).includes('PRIVATE_FIXTURE'));
    }
});
