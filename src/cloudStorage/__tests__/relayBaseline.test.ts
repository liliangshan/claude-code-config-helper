/** @file D01: real loopback Relay entrypoints with a synthetic upstream, never a model account. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ApiType } from '../../types';
import type { ConfigManager } from '../../configManager';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { endpoint, protocols, makeRequest, makeReply, expectedImages } from './imageFixture';
import { prepareImageRequest } from '../rewrite';

installVscodeStub({ values: {} });
const { createRelayRouter } = require('../../relay/router') as typeof import('../../relay/router');
const { AnthropicProxyAdapter } = require('../../relay/anthropicProxy') as typeof import('../../relay/anthropicProxy');
const { OpenAIChatProxyAdapter } = require('../../relay/openaiChatProxy') as typeof import('../../relay/openaiChatProxy');
const { OpenAIResponsesProxyAdapter } = require('../../relay/openaiResponsesProxy') as typeof import('../../relay/openaiResponsesProxy');
const { LlsTaskService } = require('../../llsTask/service') as typeof import('../../llsTask/service');
const { EditorContinuation } = require('../../editorChat/continuation') as typeof import('../../editorChat/continuation');
const { EditorRelay } = require('../../editorChat/relay') as typeof import('../../editorChat/relay');

async function listen(t:TestContext, server:http.Server) {
    await new Promise<void>((resolve,reject) => {
        server.once('error',reject);
        server.listen(0,'127.0.0.1',()=>{ server.off('error',reject); resolve(); });
    });
    t.after(()=>new Promise<void>(resolve=>{server.close(()=>resolve()); server.closeAllConnections();}));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Assert on the provider-side bytes, not the intermediate Messages request. */
function checkImages(protocol:ApiType, body:Record<string,any>):void {
    const rows:Record<string,any>[] = protocol === 'v1-response' ? body.input : body.messages;
    const users = rows.filter(row=>row.role==='user');
    assert.equal(users.length,2);
    assert.equal(users[0].content[0].text,'附件');
    const first = users[0].content[1];
    if (protocol === 'anthropic') {
        const results = users[1].content;
        assert.deepEqual(results.map((r:any)=>[r.type,r.tool_use_id]),[['tool_result','read-a'],['tool_result','read-b']]);
        assert.equal(results[1].content,'text-only');
        assert.equal(results[0].content[0].text,'多图');
        const calls = rows.find(r=>r.role==='assistant')!.content;
        assert.deepEqual(calls.filter((b:any)=>b.type==='tool_use').map((b:any)=>b.id),['read-a','read-b']);
        const images = [first,...results[0].content.slice(1)];
        assert.equal(images.length,expectedImages.length);
        images.forEach((block,i)=>{
            assert.equal(block.type,'image');
            assert.deepEqual(block.source,{type:'base64',media_type:'image/png',data:expectedImages[i]});
        });
    } else {
        const chat = protocol === 'openai-compatible';
        const outputs = rows.filter(r=>chat ? r.role==='tool' : r.type==='function_call_output');
        const calls = chat ? rows.flatMap(r=>r.tool_calls ?? []).map(c=>c.id)
            : rows.filter(r=>r.type==='function_call').map(r=>r.call_id);
        assert.deepEqual(calls,['read-a','read-b']);
        assert.deepEqual(outputs.map(r=>chat ? r.tool_call_id : r.call_id),calls);
        assert.ok(rows.indexOf(outputs[1]) < rows.indexOf(users[1]));
        const toolText = chat ? outputs[0].content : outputs[0].output;
        assert.match(toolText,/多图/);
        assert.doesNotMatch(toolText,/base64/);
        assert.equal(chat ? outputs[1].content : outputs[1].output,'text-only');
        assert.match(users[1].content[0].text,/"read-a"/);
        const images = [first,...users[1].content.slice(1)];
        assert.equal(images.length,expectedImages.length);
        images.forEach((block,i)=>{
            assert.equal(block.type,chat ? 'image_url' : 'input_image');
            assert.equal(chat ? block.image_url.url : block.image_url, `data:image/png;base64,${expectedImages[i]}`);
        });
    }
    const serialized = JSON.stringify(body);
    for (const data of new Set(expectedImages)) {
        assert.equal(serialized.split(data).length-1,expectedImages.filter(s=>s===data).length,'no missing or extra copy');
    }
}

for (const protocol of protocols) for (const host of ['main','independent'] as const) {
    test(`D01 inline ${host}/${protocol}: attachment, Read images and sibling text`,{timeout:15000},async t=>{
        const requests: Array<{url?:string;bytes:Buffer;length:number;method?:string}> = [];
        let stream = false;
        const baseUrl = await listen(t, http.createServer((req,res)=>{
            const chunks: Buffer[] = [];
            req.on('data',chunk=>chunks.push(chunk));
            req.on('end',()=>{
                requests.push({url:req.url,bytes:Buffer.concat(chunks),length:Number(req.headers['content-length']),method:req.method});
                res.writeHead(200,{'content-type':stream?'text/event-stream':'application/json'});
                res.end(makeReply(protocol,stream));
            });
        }));
        const model = {modelId:'vision',cacheMode:'passthrough'};
        const manager = {
            getCurrentModel:()=>({providerId:'fixture',modelId:'vision'}),
            getProviderWithSecret:async()=>({id:'fixture',baseUrl,apiType:protocol,enabled:true,models:[model],authMode:'none',customHeaders:[]}),
            getProviderModel:()=>model,isModelEnabled:()=>true,getGlobalSystemPrompt:()=>'',getWorkspaceSystemPrompt:()=>'',
            getResolvedUiLanguage:()=>'en',getChatCacheTtl:()=>'default',getChatReasoningEffort:()=>'auto'
        } as unknown as ConfigManager;
        const service = new LlsTaskService(manager);
        const continuation = new EditorContinuation(service);
        t.after(()=>{continuation.disposeAll();service.dispose();});
        let url: string;
        if (host==='main') {
            const deps = {configManager:manager,llsTaskService:service,autoContinueScheduler:continuation};
            const router = createRelayRouter({...deps,adapters:[new AnthropicProxyAdapter(undefined,deps),
                new OpenAIChatProxyAdapter(undefined,deps),new OpenAIResponsesProxyAdapter(undefined,deps)]});
            const origin = await listen(t,http.createServer((req,res)=>{
                void Promise.resolve(router(req,res)).catch(()=>{res.statusCode=500;res.end();});
            }));
            url = origin+'/normal/v1/messages';
        } else {
            const relay = new EditorRelay(manager,service,continuation,()=>{});
            t.after(()=>relay.dispose());
            await relay.start();
            relay.configure({normalModel:'fixture/vision',taskFlowModel:'',compactionModel:'',reasoningEffort:'auto',
                permissionMode:'default',cacheTtl:'default',subagentsEnabled:false,autoCompactEnabled:false,codePreviewEnabled:false});
            relay.active=true;
            url=relay.url+'/v1/messages';
        }
        for (stream of [false,true]) {
            const response = await fetch(url,{method:'POST',headers:{'content-type':'application/json',connection:'close'},
                body:JSON.stringify(makeRequest(stream)),signal:AbortSignal.timeout(6000)});
            const wire = await response.text();
            assert.equal(response.status,200);
            assert.ok(wire.includes('fixture-ok'));
            assert.equal(requests.length,1,'exactly one upstream POST per request');
            const sent = requests.shift()!;
            assert.equal(sent.method,'POST');
            assert.equal(sent.url,endpoint[protocol]);
            assert.equal(sent.length,sent.bytes.length);
            const body=JSON.parse(sent.bytes.toString('utf8'));
            assert.equal(body.model,'vision');
            assert.equal(body.stream===true,stream);
            checkImages(protocol,body);
            t.diagnostic(`stream=${stream} bytes=${sent.bytes.length} images=3 distinct=2`);
        }
    });
}

/** Exercise the prepared body through each production adapter. Only storage and the
 * provider are test doubles; the production Relay remains opt-in until D08. */
for (const protocol of protocols) {
    test(`T02 ${protocol}: one synthetic object, one signed URL and one model POST for three positions`,
        {timeout:10000},async t=>{
        const sent:Buffer[]=[];
        const baseUrl=await listen(t,http.createServer((req,res)=>{
            const chunks:Buffer[]=[];
            req.on('data',chunk=>chunks.push(chunk));
            req.on('end',()=>{
                sent.push(Buffer.concat(chunks));
                res.writeHead(200,{'content-type':'application/json'});
                res.end(makeReply(protocol,false));
            });
        }));
        const manager={getProviderWithSecret:async()=>({id:'fixture',baseUrl,apiType:protocol,enabled:true,
            models:[],authMode:'none',customHeaders:[]})} as unknown as ConfigManager;
        const adapter=new ({anthropic:AnthropicProxyAdapter,'openai-compatible':OpenAIChatProxyAdapter,
            'v1-response':OpenAIResponsesProxyAdapter}[protocol])();
        const stored=new Map<string,Buffer>();
        let creates=0,signs=0;
        const link='https://objects.invalid/synthetic/one.png?example=%2F%2B';
        const router=createRelayRouter({configManager:manager,adapters:[{apiType:protocol,async handle(ctx){
            const prepared=await prepareImageRequest({parsedBody:ctx.parsedBody,rawBody:ctx.rawBody},{
                onFailure:'stop',resolveUrls:async groups=>{
                    const links=new Map<string,string>();
                    for (const {sha256,bytes} of groups) {
                        creates++;
                        stored.set(sha256,bytes);
                        signs++;
                        links.set(sha256,link);
                    }
                    return links;
                }
            });
            await adapter.handle({...ctx,...prepared.body});
        }}]});
        const origin=await listen(t,http.createServer((req,res)=>{
            void Promise.resolve(router(req,res)).catch(()=>{res.statusCode=500;res.end();});
        }));
        const original=makeRequest();
        const photo={type:'image',source:{type:'base64',media_type:'image/png',data:expectedImages[0]}};
        const results=['read-a','read-b'].map(id=>({type:'tool_result',tool_use_id:id,
            content:[{type:'text',text:`preserve-${id}`},photo]}));
        const input={...original,messages:[...original.messages.slice(0,2),{role:'user',content:results}]};
        const response=await fetch(origin+'/normal/v1/messages',{method:'POST',body:JSON.stringify(input),
            headers:{'content-type':'application/json',connection:'close'},signal:AbortSignal.timeout(5000)});
        await response.arrayBuffer();
        assert.equal(response.status,200);
        assert.deepEqual([creates,stored.size,signs,sent.length],[1,1,1,1]);
        assert.equal([...stored.values()][0].toString('base64'),expectedImages[0]);
        const raw=sent[0].toString('utf8');
        assert.ok(!raw.includes(expectedImages[0]));
        assert.equal(raw.split(link).length-1,3);
        const body=JSON.parse(raw);
        const rows:Record<string,any>[]=body.messages??body.input;
        const users=rows.filter(m=>m.role==='user');
        if (protocol==='anthropic') {
            const replacement={type:'image',source:{type:'url',url:link}};
            assert.deepEqual(users[0].content[1],replacement);
            assert.deepEqual(users[1].content,results.map(r=>({...r,content:[r.content[0],replacement]})));
        } else {
            const chat=protocol==='openai-compatible';
            const outputs=rows.filter(m=>chat ? m.role==='tool' : m.type==='function_call_output');
            assert.deepEqual(outputs.map(m=>chat ? m.tool_call_id : m.call_id),['read-a','read-b']);
            assert.equal(users.length,3);
            assert.ok(rows.indexOf(outputs[1])<rows.indexOf(users[1]));
            for (const [i,r] of results.entries()) {
                assert.ok((outputs[i].content??outputs[i].output).includes(`preserve-${r.tool_use_id}`));
                assert.ok(users[i+1].content[0].text.includes(JSON.stringify(r.tool_use_id)));
            }
            for (const row of users) {
                const part=row.content[1];
                assert.equal(part.type,chat?'image_url':'input_image');
                assert.equal(chat?part.image_url.url:part.image_url,link);
            }
        }
    });
}
