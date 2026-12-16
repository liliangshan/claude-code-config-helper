/** @file D08: real production routing and protocol adapters, loopback model and in-memory object storage. */
import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
import type {ConfigManager} from '../../configManager';
import type {ApiType,ProviderConfig} from '../../types';
import type {StorageKind} from '../types';
import type {Transport} from '../providers/contracts';
import {RequestRecoveryController} from '../../chatRuntime/requestRecovery';
import type {RelayRequestOutcome} from '../../relay/requestOutcome';
import type {UsageReport} from '../../relay/usageReporter';
import {expectedImages,makeRequest,makeReply,pixel,protocols,endpoint} from './imageFixture';
import {OfflineBucket,reply} from './offlineBucket';
import {imageSecrets,signedText} from '../redaction';
import {scanImages} from '../scan';

const stub=installVscodeStub({values:{},inspect:{}});
const {Logger}=require('../../logger') as typeof import('../../logger');
const {configureCloudStorage,shutdownCloudStorage,captureCloudAdmission,cloudStorage,cloudImages}=require('../entry') as typeof import('../entry');
const factory=require('../providers/factory') as typeof import('../providers/factory');
const {createRelayRouter}=require('../../relay/router') as typeof import('../../relay/router');
const {captureRequestArchive}=require('../../relay/requestArchive') as typeof import('../../relay/requestArchive');
const {AnthropicProxyAdapter}=require('../../relay/anthropicProxy') as typeof import('../../relay/anthropicProxy');
const {OpenAIChatProxyAdapter}=require('../../relay/openaiChatProxy') as typeof import('../../relay/openaiChatProxy');
const {OpenAIResponsesProxyAdapter}=require('../../relay/openaiResponsesProxy') as typeof import('../../relay/openaiResponsesProxy');
const {EditorRelay}=require('../../editorChat/relay') as typeof import('../../editorChat/relay');
const {EditorContinuation}=require('../../editorChat/continuation') as typeof import('../../editorChat/continuation');
const {LlsTaskService}=require('../../llsTask/service') as typeof import('../../llsTask/service');
const profiles={
    'aws-s3':{bucket:'cloud-fixture',region:'us-east-1'},
    's3-compatible':{bucket:'cloud-fixture',region:'auto',endpoint:'https://objects.invalid:9443',addressingStyle:'path-style'},
    'tencent-cos':{bucket:'cloud-1250000000',region:'ap-guangzhou'},
    'aliyun-oss':{bucket:'cloud-fixture',region:'oss-cn-hangzhou'}
};
const areas=['main','parallel','editor'] as const;
type Area=typeof areas[number];
const canary='OfflineD08Credential';
const [first,second]=scanImages(makeRequest());
const gate=()=>{let open!:()=>void;const wait=new Promise<void>(resolve=>{open=resolve;});return {open,wait};};
const clean=(value:unknown)=>assert.ok(!JSON.stringify(value).includes(canary),'credential outside model wire');
async function listen(t:TestContext,server:http.Server) {
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    t.after(()=>new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();}));
    return `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
}
interface Wire {path:string;method:string;raw:string;body:Record<string,any>;length:number}
function compact(stream=false) {
    const input=makeRequest(stream);
    return {...input,messages:[...input.messages,{role:'user',content:'/compact'}]};
}

/** Test the real host-owned config store and grants. Replace only the cloud transport,
 * model endpoint and VS Code OS services. Nothing reads from the user's account. */
async function fixture(t:TestContext,kind:StorageKind='aws-s3',protocol:ApiType='anthropic',onFailure:'inline'|'stop'='stop',publicRead=false) {
    const base=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'cloud-d08-')));
    const root=join(base,'project');await fs.mkdir(root);
    const workspace=require('vscode').workspace;
    stub.workspaceFolderFsPath=root;stub.inspect={};workspace.isTrusted=true;
    const session=randomUUID();
    const bucket=new OfflineBucket(kind),vault=new Map<string,string>();
    bucket.now=Date.now; // Private creation evidence uses the same clock as the uploader.
    const wires:Wire[]=[],outcomes:RelayRequestOutcome[]=[],usage:UsageReport[]=[],logs:unknown[]=[];
    const counts={reads:0,signs:0,starts:0,ends:0,timeouts:0};
    const state={active:true,local:false,transport:bucket.transport as Transport,
        answer:(wire:Wire,res:http.ServerResponse)=>{
            res.writeHead(200,{'content-type':wire.body.stream?'text/event-stream':'application/json'});
            res.end(makeReply(protocol,!!wire.body.stream));
        }};
    const subscriptions:{dispose():void}[]=[];
    t.after(async()=>{
        for (const sub of subscriptions) sub.dispose();
        await shutdownCloudStorage();
        delete workspace.isTrusted;stub.workspaceFolderFsPath=undefined;stub.inspect={};
        await fs.rm(base,{recursive:true,force:true});
    });
    for (const method of ['info','warn','error','debug'] as const) t.mock.method(Logger,method,(...args:unknown[])=>logs.push(args));
    const create=factory.createObjectStorage;
    t.mock.method(factory,'createObjectStorage',(...args:Parameters<typeof create>)=>{
        const [p,credentials,options]=args;
        const client=create(p,credentials,{...options,transport:(req,signal)=>state.transport(req,signal)});
        const sign=client.signRead.bind(client);
        client.signRead=(...params)=>{counts.signs++;return sign(...params);};
        return client;
    });
    const baseUrl=await listen(t,http.createServer(async(req,res)=>{
        const chunks:Buffer[]=[];for await (const chunk of req) chunks.push(chunk);
        const raw=Buffer.concat(chunks).toString('utf8');
        const wire={path:req.url!,method:req.method!,raw,body:JSON.parse(raw),length:Number(req.headers['content-length'])};
        wires.push(wire);state.answer(wire,res);
    }));
    const models=['vision','summary'].map(modelId=>({modelId,enabled:true,cacheMode:'passthrough'}));
    const provider={id:'fixture',name:'fixture',baseUrl,apiType:protocol,enabled:true,models,authMode:'none',apiKey:'',customHeaders:[],updatedAt:1} as unknown as ProviderConfig;
    const manager={getCurrentModel:()=>({providerId:provider.id,modelId:'vision'}),
        getProvider:(id:string)=>id===provider.id?{...provider}:undefined,
        getProviderWithSecret:async(id:string)=>id===provider.id?{...provider}:undefined,
        getProviderModel:(_id:string,modelId:string)=>models.find(m=>m.modelId===modelId),isModelEnabled:(m:unknown)=>!!m,
        getGlobalSystemPrompt:()=>'',getWorkspaceSystemPrompt:()=>'',getChatCacheTtl:()=>'default',getChatSubagentsEnabled:()=>false,
        getResolvedUiLanguage:()=>'en',getRelayDebugRecordEnabled:()=>true,getChatReasoningEffort:()=>'auto'} as unknown as ConfigManager;
    configureCloudStorage({globalStorageUri:{fsPath:join(base,'host')},subscriptions,secrets:{
        async get(key:string){counts.reads++;return vault.get(key);},async store(key:string,value:string){vault.set(key,value);},
        async delete(key:string){vault.delete(key);}
    }} as unknown as import('vscode').ExtensionContext,manager);
    const auth=cloudStorage()!,store=auth.store;
    const profile=await store.save(0,undefined,{...profiles[kind],name:'offline',kind,onFailure},
        {action:'replace',credentials:{mode:'temporary',accessKeyId:canary+'Id',secretAccessKey:canary+'Secret',sessionToken:canary+'Session',expiresAtMs:Date.now()+7200000}});
    await store.testConnection(1,profile.id,()=>true,async(_p,_s,check)=>{await check();return {versioned:false,publicRead};});
    const revision=async()=>(await store.list()).revision;
    const urlFetch=async(enabled:boolean)=>store.setUrlFetch(await revision(),enabled,()=>true);
    await urlFetch(true);counts.reads=0;
    const service=new LlsTaskService(manager),continuation=new EditorContinuation(service);
    t.mock.method(service,'consumePreContinueCompactionPending',()=>state.local);
    const deps={configManager:manager,llsTaskService:service,autoContinueScheduler:continuation};
    const report=(value:UsageReport)=>usage.push(value);
    const settled=gate();
    const outcome=(value:RelayRequestOutcome)=>{outcomes.push(value);settled.open();};
    const adapter=new ({anthropic:AnthropicProxyAdapter,'openai-compatible':OpenAIChatProxyAdapter,
        'v1-response':OpenAIResponsesProxyAdapter}[protocol])(undefined,deps,report);
    const capture=(current:()=>boolean)=>captureCloudAdmission(root,()=>state.active && current());
    const router=createRelayRouter({...deps,adapters:[adapter],captureCloud:()=>capture(()=>true),
        captureArchiveTarget:()=>captureRequestArchive(root,'main',session),onUpstreamRequestOutcome:outcome,
        onUpstreamRequestStart:()=>{counts.starts++;},onUpstreamRequestEnd:()=>{counts.ends++;},
        onUpstreamTimeout:()=>{counts.timeouts++;}});
    const main=await listen(t,http.createServer((req,res)=>{
        void Promise.resolve(router(req,res)).catch(()=>{if (!res.headersSent) res.statusCode=500;res.end();});
    }));
    const editors=new Map<Area,InstanceType<typeof EditorRelay>>();
    const settings={normalModel:'fixture/vision',taskFlowModel:'',compactionModel:'',reasoningEffort:'auto',
        permissionMode:'default',cacheTtl:'default',subagentsEnabled:false,autoCompactEnabled:false,codePreviewEnabled:false} as const;
    t.after(()=>{for (const relay of editors.values()) relay.dispose();continuation.disposeAll();service.dispose();});
    const address=async(area:Area,route='normal')=>{
        if (area==='main') return `${main}/${route}/v1/messages`;
        let relay=editors.get(area);
        if (!relay) {
            relay=new EditorRelay(manager,service,continuation,report,
                area==='parallel'?()=>captureRequestArchive(root,'parallel',session):undefined,capture);
            editors.set(area,relay);await relay.start();relay.configure(settings);
            relay.sessionId=randomUUID();relay.active=true;relay.onOutcome=outcome;
        }
        return relay.url+'/v1/messages';
    };
    const dedicated=async(area:Area,enabled:boolean)=>{
        const compactionModel=enabled?'fixture/summary':'';
        if (area==='main') stub.inspect={claudeCodeConfigHelper:{
            'chat.compactionMode.project.enabled':{workspaceValue:enabled},'chat.compactionMode.project.model':{workspaceValue:compactionModel}}};
        else {await address(area);editors.get(area)!.updateRequestSettings({...settings,compactionModel});}
    };
    const send=async(area:Area,body:object=makeRequest(),route='normal',signal?:AbortSignal)=>{
        const response=await fetch(await address(area,route),{method:'POST',headers:{'content-type':'application/json',connection:'close'},
            body:JSON.stringify({...body,metadata:{session_id:session}}),signal:signal??AbortSignal.timeout(15000)});
        const text=await response.text();
        // Reading the last HTTP byte is not completion: each caller must release
        // its private read leases before the router emits its terminal outcome.
        const until=Date.now()+5000;
        while(counts.starts!==counts.ends || [...editors.values()].some(e=>e.inFlight!==0)) {
            if(Date.now()>=until) assert.fail('Relay did not drain after HTTP response');
            await new Promise(resolve=>setTimeout(resolve,5));
        }
        clean(text);
        return {status:response.status,retry:response.headers.get('x-should-retry'),text};
    };
    const checkDisk=async()=>{
        const names=await fs.readdir(root,{recursive:true});
        for (const name of names) if (name.endsWith('.json')) {
            const raw=await fs.readFile(join(root,name),'utf8');clean(raw);
            // Generated HTTPS object paths are expected only in local request snapshots.
            // Check the original field for any grant before excluding the bare path.
            const checkpoint=/(?:^|[/\\])(?:latest|before|request|local-request)\.json$/.test(name);
            const filtered=checkpoint ? JSON.stringify(JSON.parse(raw),function(key,value){
                if (typeof value!=='string' || !/^https:\/\//.test(value) || !signedText(value)) return value;
                if (!((key==='image_url' && this.type==='input_image') || (key==='url' && (!this.type || this.type==='url')))) return value;
                const url=new URL(value);
                assert.ok(value===url.origin+url.pathname && bucket.objects.has(url.pathname),'unexpected image address in archive');
                return '';
            }) : raw;
            assert.ok(!signedText(filtered),'credential or misplaced object link in checkpoint');
        }
        return names;
    };
    const balanced=()=>{
        assert.equal(counts.starts,counts.ends);
        for(const editor of editors.values()) assert.equal(editor.inFlight,0);
        clean([outcomes,usage,logs]);
        const ids=usage.map(item=>item.context?.requestId);
        assert.equal(ids.length,new Set(ids).size);
        assert.deepEqual(ids.sort(),outcomes.map(item=>item.context?.requestId).sort());
    };
    return {root,session,auth,store,revision,urlFetch,provider,service,continuation,state,counts,usage,outcomes,wires,bucket,
        editors,send,address,dedicated,checkDisk,balanced,settled:settled.wait};
}

async function verifyLatest(root:string,names:string[],protocol:ApiType,wire:Wire) {
    const latest=names.filter(n=>n.endsWith('latest.json'));
    assert.equal(latest.length,2);
    const expected=imageValues(protocol,wire).map(link=>{const url=new URL(link);return url.origin+url.pathname;});
    for (const name of latest) {
        const body=JSON.parse(await fs.readFile(join(root,name),'utf8'));
        const actual=imageValues(protocol,{body});
        assert.ok(actual.length===expected.length && actual.every((v,i)=>v===expected[i]),'missing or altered archived image path');
    }
}

function imageValues(protocol:ApiType,wire:Pick<Wire,'body'>):string[] {
    const rows:Record<string,any>[]=wire.body.messages??wire.body.input;
    const users=rows.filter(row=>row.role==='user');
    if (protocol==='anthropic') {
        const results=users[1].content;
        assert.deepEqual(results.map((r:any)=>r.tool_use_id),['read-a','read-b']);
        assert.equal(results[1].content,'text-only');
        return [users[0].content[1],...results[0].content.slice(1)].map(b=>b.source.url??b.source.data);
    }
    const chat=protocol==='openai-compatible';
    const tool=rows.filter(row=>chat?row.role==='tool':row.type==='function_call_output');
    assert.deepEqual(tool.map(row=>chat?row.tool_call_id:row.call_id),['read-a','read-b']);
    assert.ok(rows.indexOf(tool[1])<rows.indexOf(users[1]));
    assert.ok(users[1].content[0].text.includes('read-a'));
    return [users[0].content[1],...users[1].content.slice(1)].map(b=>chat?b.image_url.url:b.image_url);
}
function inline(protocol:ApiType,wire:Wire) {
    const values=imageValues(protocol,wire);
    assert.ok(!signedText(wire.raw));
    assert.equal(values.length,3);
    assert.ok(values.every((v,i)=>v===(protocol==='anthropic'?'':'data:image/png;base64,')+expectedImages[i]));
}

for (const kind of Object.keys(profiles) as StorageKind[]) for (const protocol of protocols) {
    test(`Public read ${kind}/${protocol}: direct URLs, no GET signature or extra upload`,{timeout:30000},async t=>{
        const f=await fixture(t,kind,protocol,'stop',true);
        for (const area of areas) {
            const response=await f.send(area,makeRequest(area==='editor'));
            assert.equal(response.status,200);
            const wire=f.wires.at(-1)!;
            const links=imageValues(protocol,wire);
            assert.ok(links.length===3 && links[0]===links[2] && links[0]!==links[1]);
            assert.ok(links.every(link=>{
                const url=new URL(link);
                return url.protocol==='https:' && !url.search && !url.hash && f.bucket.objects.has(url.pathname);
            }));
            assert.ok(!wire.raw.includes(canary) && !wire.raw.includes('data:image/'));
        }
        assert.equal(f.counts.signs,0);assert.equal(f.wires.length,3);
        assert.equal(f.bucket.calls.length,4);assert.equal(f.bucket.calls.filter(c=>c.method==='PUT').length,2);
        await verifyLatest(f.root,await f.checkDisk(),protocol,f.wires[0]);f.balanced();
    });
    test(`D08 matrix ${kind}/${protocol}: same host, all three areas, JSON and SSE`,{timeout:45000},async t=>{
        const f=await fixture(t,kind,protocol);
        let previous:string[]|undefined;
        for (const area of areas) for (const stream of [false,true]) {
            const body=makeRequest(stream),original=JSON.stringify(body),before=f.wires.length;
            const response=await f.send(area,body);
            assert.equal(response.status,200);assert.ok(response.text.includes('fixture-ok'));
            assert.equal(JSON.stringify(body)===original,true);
            assert.equal(f.wires.length,before+1);
            const wire=f.wires[before];
            assert.equal(wire.method,'POST');assert.equal(wire.path,endpoint[protocol]);
            assert.equal(wire.length,Buffer.byteLength(wire.raw));
            assert.equal(wire.body.model,'vision');assert.equal(!!wire.body.stream,stream);
            assert.ok(!expectedImages.some(data=>wire.raw.includes(data)) && !wire.raw.includes('data:image/'));
            const links=imageValues(protocol,wire);
            assert.equal(links.length,3);
            assert.ok(links[0]===links[2] && links[0]!==links[1]);
            for (const [i,link] of links.entries()) {
                assert.ok(signedText(link) && link.includes(canary));
                const url=new URL(link);
                assert.equal(url.protocol,'https:');
                assert.ok(url.pathname.endsWith((i===1?second:first).sha256+'.png'));
                assert.ok(f.bucket.objects.get(url.pathname)?.bytes.equals(Buffer.from(expectedImages[i],'base64')));
            }
            if (previous) assert.ok(previous.every((v,i)=>v===links[i]));
            previous=links;
            assert.equal(f.bucket.calls.length,4);assert.equal(f.counts.signs,2);
        }
        assert.equal(f.bucket.calls.filter(c=>c.method==='PUT').length,2);
        assert.equal(f.counts.reads,2);
        const names=await f.checkDisk();
        await verifyLatest(f.root,names,protocol,f.wires[0]);
        assert.equal(names.filter(n=>n.endsWith('images.json')).length,1);
        assert.equal(f.usage.length,6);assert.ok(f.outcomes.every(r=>r.status==='completed'));
        f.balanced();
    });
}

test('Responses: 48 image positions reuse 43 previous uploads and only create four new objects', {timeout:60000},async t=>{
    const f=await fixture(t,'aws-s3','v1-response','inline',true);
    const images=Array.from({length:47},(_,i)=>({type:'image',source:{type:'base64',media_type:'image/png',data:pixel(i,70)}}));
    const history=images.slice(0,43);
    const request=(content:typeof images)=>({model:'fixture/vision',max_tokens:64,messages:[{role:'user',content}]});
    const puts=()=>f.bucket.calls.filter(c=>c.method==='PUT').length;
    const urls=(body:Record<string,any>):string[]=>body.input.flatMap((row:{content?:unknown})=>
        Array.isArray(row.content)?row.content.filter(part=>part.type==='input_image').map(part=>part.image_url):[]);
    const signal=AbortSignal.timeout(45000);
    assert.equal((await f.send('main',request(history),'normal',signal)).status,200);
    assert.equal(puts(),43);
    const prior=urls(f.wires[0].body);
    assert.equal(prior.length,43);
    assert.equal((await f.send('main',request([...images,images[0]]),'normal',signal)).status,200);
    assert.equal(puts(),47);assert.equal(f.wires.length,2);
    const links=urls(f.wires[1].body);
    assert.equal(links.length,48);assert.equal(new Set(links).size,47);
    assert.ok(links.every(link=>link.startsWith('https://') && !link.includes('?')));
    assert.ok(prior.every((link,i)=>link===links[i]) && links[0]===links[47]);
    const latest=(await f.checkDisk()).find(n=>n.endsWith('latest.json'));
    assert.ok(latest);
    const snapshot=await fs.readFile(join(f.root,latest),'utf8');
    assert.ok(!snapshot.includes('data:image/') && !f.wires[1].raw.includes('data:image/'));
    assert.deepEqual(urls(JSON.parse(snapshot)),links);
    f.balanced();
});

for (const protocol of protocols) for (const policy of ['inline','stop'] as const) {
    test(`T08 ${protocol}/${policy}: second image denied, no mixed body or repeated delivery`,{timeout:30000},async t=>{
        const f=await fixture(t,'aws-s3',protocol,policy);
        const ready=gate();let denied=0;
        f.state.transport=async(req,signal)=>{
            if (req.method==='PUT' && req.url.pathname.includes(second.sha256)) {
                await ready.wait;denied++;return reply(403,'AccessDenied');
            }
            const result=await f.bucket.transport(req,signal);
            if (req.method==='HEAD') ready.open();
            return result;
        };
        for (const area of areas) {
            const before=f.wires.length;
            const response=await f.send(area);
            if (policy==='inline') {
                assert.equal(response.status,200);assert.equal(f.wires.length,before+1);
                inline(protocol,f.wires[before]);
                assert.equal(f.usage.at(-1)?.summary?.status,'completed');
            } else {
                assert.equal(response.status,400);assert.equal(response.retry,'false');
                assert.equal(f.wires.length,0);assert.ok(response.text.includes('ACCESS_DENIED'));
                const result=f.outcomes.at(-1)!;
                assert.equal(result.stage,'request_validation');assert.equal(result.retryable,false);
                assert.equal(result.upstreamStatus,undefined);assert.equal(result.status,'error');
                assert.equal(f.usage.at(-1)?.summary?.status,'error');
                assert.equal(f.continuation.consume(),false);
            }
        }
        assert.equal(denied,3);assert.equal(f.usage.length,3);
        assert.ok(f.bucket.objects.size===1);f.balanced();
    });
}

test('T08: a local stop is permanent evidence, not a queue success or a recovery opportunity',async t=>{
    const f=await fixture(t);
    const {ChatQueue}=require('../../chatQueue/queue') as typeof import('../../chatQueue/queue');
    const dir=await fs.mkdtemp(join(tmpdir(),'cloud-queue-'));
    const queue=await ChatQueue.open(dir,{workspaceId:'workspace-1',conversationId:'main',generation:'context-1'},
        {isCurrent:()=>true,canWrite:()=>true});
    t.after(async()=>{await queue.close();await fs.rm(dir,{recursive:true,force:true});});
    const grant=(await queue.submit('first','fixture')).dispatch!;
    await queue.write(grant,d=>({runId:d.executionId}));await queue.submit('next','pending');
    let timers=0;
    const recovery=new RequestRecoveryController({now:Date.now,setTimer:()=>++timers,clearTimer:()=>{},
        recover:async()=>assert.fail('unexpected recovery')});
    t.after(()=>recovery.dispose());
    const turn=recovery.beginTurn({turnId:'one',sessionId:f.session,cliInstanceId:'cli',route:'normal',originalPrompt:'fixture',deliveryState:'unknown'});
    f.state.transport=async()=>reply(403,'AccessDenied');
    assert.ok(f.service.createWorkflow({title:'fixture',tasks:[{id:'a',title:'next',status:'pending'}]}).ok);
    f.continuation.scheduleAfterWorkflowTool();
    assert.equal((await f.send('main',makeRequest(),'taskFlow')).status,400);
    assert.equal(f.continuation.consume(),false);assert.equal(f.outcomes.length,1);
    const result=f.outcomes[0],id=result.context!.requestId;
    recovery.onRelayRequestStarted(turn,id);
    recovery.onRelayRequestFinished(turn,id,{stage:result.stage,status:result.mappedStatus,code:result.code,retryable:result.retryable});
    recovery.onCliTurnFinished(turn,false);
    assert.equal(recovery.getSnapshot()?.state,'non_retryable');assert.equal(timers,0);
    assert.ok(await queue.finish(grant,'failed',grant.executionId));
    assert.equal(await queue.finish(grant,'succeeded',grant.executionId),false);
    assert.equal(queue.snapshot().pausedReason,'failed');assert.equal(await queue.claim(),undefined);
    assert.equal(f.wires.length,0);f.balanced();
});

test('T11: unsafe index stops without resolving a credential; inline policy sends original bytes once',async t=>{
    const f=await fixture(t);
    const dir=join(f.root,'.LLSOAI','cloud-storage'),file=join(dir,'images.json');
    await fs.mkdir(dir,{recursive:true});await fs.writeFile(file,'{"version":999,"images":[]}');
    const stopped=await f.send('main');
    assert.equal(stopped.status,400);assert.equal(stopped.retry,'false');assert.equal(f.wires.length,0);
    assert.ok(stopped.text.includes('INDEX_UNSAFE'));
    const {profiles,revision}=await f.store.list();
    await f.store.save(revision,profiles[0].id,{...profiles[0],onFailure:'inline'},{action:'keep'});
    const fallback=await f.send('parallel');
    assert.equal(fallback.status,200);assert.equal(f.wires.length,1);inline('anthropic',f.wires[0]);
    assert.equal(await fs.readFile(file,'utf8'),'{"version":999,"images":[]}');
    assert.equal(f.counts.reads+f.counts.signs+f.bucket.calls.length,0);f.balanced();
});

for (const protocol of protocols) test(`URL switch ${protocol}: one setting covers all routes and models, including dedicated compaction`,{timeout:30000},async t=>{
    const f=await fixture(t,'aws-s3',protocol);
    await f.urlFetch(false);
    for (const area of areas) {
        assert.equal((await f.send(area)).status,200);
        inline(protocol,f.wires.at(-1)!);
        await f.dedicated(area,true);
        assert.equal((await f.send(area,compact())).status,200);
        assert.equal(f.wires.at(-1)!.body.model,'summary');inline(protocol,f.wires.at(-1)!);
    }
    assert.equal(f.bucket.calls.length+f.counts.reads+f.counts.signs,0);
    assert.ok(!(await f.checkDisk()).some(n=>n.endsWith('images.json')));
    await f.urlFetch(true);
    for (const area of areas) {
        assert.equal((await f.send(area)).status,200);
        assert.ok(signedText(f.wires.at(-1)!.raw));
        assert.equal((await f.send(area,compact())).status,200);
        assert.equal(f.wires.at(-1)!.body.model,'summary');assert.ok(signedText(f.wires.at(-1)!.raw));
    }
    const calls=f.bucket.calls.length;
    assert.equal(calls,4);assert.equal(f.counts.signs,2);
    await f.urlFetch(false);
    assert.equal((await f.send('main')).status,200);inline(protocol,f.wires.at(-1)!);
    assert.equal(f.bucket.calls.length,calls);
    await f.urlFetch(true);
    assert.equal((await f.send('main')).status,200);assert.ok(signedText(f.wires.at(-1)!.raw));
    assert.equal(f.counts.signs,4);assert.equal(f.bucket.calls.filter(c=>c.method==='PUT').length,2);
    assert.equal(f.wires.length,14);f.balanced();
});

test('T12: provider veto, invalid route, missing identity, local summary and side tracks bypass the service',async t=>{
    const f=await fixture(t);
    const prepare=t.mock.method(cloudImages()!,'prepare');
    f.provider.imageTransport='inline';
    for (const area of areas) assert.equal((await f.send(area)).status,200);
    f.provider.imageTransport='workspace';
    await f.send('main',{...makeRequest(),model:'fixture/unknown'});
    f.state.active=false;await f.send('main');f.state.active=true;
    for (const area of areas) for (const fields of [{system:'Generate a concise, sentence-case title for this conversation.'},
        {output_config:{format:{type:'json_schema'}}}]) {
        assert.equal((await f.send(area,{...makeRequest(),...fields})).status,200);
    }
    f.state.local=true;
    const response=await f.send('main',compact(true));
    assert.ok(response.text.includes('message_stop'));
    assert.equal(f.wires.length,11);
    for (const wire of f.wires) inline('anthropic',wire);
    assert.equal(prepare.mock.callCount(),0);
    assert.equal(f.counts.reads+f.counts.signs+f.bucket.calls.length,0);
    const names=await f.checkDisk();
    assert.ok(names.some(n=>n.endsWith('local-request.json')));
    assert.ok(!names.some(n=>n.endsWith('images.json')));f.balanced();
});

for (const protocol of protocols) test(`T12 ${protocol}: workflow, native and dedicated summaries share the URL switch`,{timeout:30000},async t=>{
    const f=await fixture(t,'aws-s3',protocol);
    assert.ok(f.service.createWorkflow({title:'fixture',tasks:[{id:'a',title:'next',status:'pending'}]}).ok);
    for (const area of areas) {
        await f.dedicated(area,false);
        const ordinary=await f.send(area,makeRequest(),area==='main'?'taskFlow':'normal');
        assert.equal(ordinary.status,200);assert.equal(f.continuation.consume(),true);
        const initial=f.usage.at(-1)!;
        assert.equal(initial.context?.compactCommandTriggered,false);
        assert.ok(f.wires.at(-1)!.raw.includes('update_llsccai_task_workflow'));
        assert.ok(signedText(f.wires.at(-1)!.raw));
        assert.equal((await f.send(area,compact())).status,200);
        assert.equal(f.wires.at(-1)?.body.model,'vision');assert.ok(signedText(f.wires.at(-1)!.raw));
        await f.dedicated(area,true);
        assert.equal((await f.send(area,compact())).status,200);
        assert.equal(f.wires.at(-1)?.body.model,'summary');assert.ok(signedText(f.wires.at(-1)!.raw));
        assert.equal((await f.send(area,compact(true))).status,200);
        assert.equal(f.wires.at(-1)?.body.model,'summary');assert.ok(signedText(f.wires.at(-1)!.raw));
        assert.ok(f.wires.slice(-3).every(w=>!w.raw.includes('update_llsccai_task_workflow')));
        assert.ok(f.usage.slice(-3).every(r=>r.context?.compactCommandTriggered && r.context.requestId!==initial.context?.requestId));
        assert.equal(f.continuation.consume(),false);
        if (area!=='main') assert.equal(f.editors.get(area)!.usageRegistry.getSummary(initial.context!.requestId)?.context.modelId,'vision');
    }
    assert.equal(f.wires.length,12);assert.equal(f.usage.length,12);
    assert.equal(f.bucket.calls.length,4);assert.equal(f.counts.signs,2);
    const names=await f.checkDisk();assert.equal(names.filter(n=>n.endsWith('before.json')).length,6);
    f.balanced();
});

for (const area of areas) test(`T12 ${area}: dedicated summary preparation failure latches without another storage or model request`,{timeout:20000},async t=>{
    const f=await fixture(t);
    await f.dedicated(area,true);
    let attempts=0;
    f.state.transport=async()=>{attempts++;return reply(403,'AccessDenied');};
    const prepare=t.mock.method(cloudImages()!,'prepare');
    const failed=await f.send(area,compact(true));
    assert.equal(failed.status,400);assert.equal(failed.retry,'false');
    assert.ok(failed.text.includes('dedicated_compaction_failed'));
    assert.equal(f.outcomes[0].stage,'request_validation');assert.equal(f.outcomes[0].retryable,false);
    assert.equal(f.usage[0].summary?.status,'error');assert.ok(f.usage[0].context?.compactCommandTriggered);
    assert.equal(prepare.mock.callCount(),1);
    const before=attempts;assert.ok(before>0);
    const repeated=await f.send(area,compact());
    assert.equal(prepare.mock.callCount(),1);
    assert.equal(repeated.status,400);assert.equal(repeated.retry,'false');
    assert.equal(f.wires.length,0);assert.equal(attempts,before);
    assert.equal(f.outcomes.length,2);assert.equal(f.usage.length,1);
    assert.equal(f.counts.starts,f.counts.ends);assert.ok(!f.editors.get(area)?.inFlight);
});

for (const area of areas) for (const dedicated of [false,true]) {
    test(`T09 ${area} dedicated=${dedicated}: client disconnect cancels storage before any model write`,{timeout:20000},async t=>{
        const f=await fixture(t,'aws-s3','anthropic','inline');
        if (dedicated) {await f.dedicated(area,true);}
        const entered=gate(),stopped=gate(),caller=new AbortController();
        f.state.transport=async(_req,signal)=>{
            entered.open();
            await new Promise<void>(resolve=>{
                if (signal.aborted) resolve();else signal.addEventListener('abort',()=>resolve(),{once:true});
            });
            stopped.open();throw Error('offline cancelled');
        };
        const pending=assert.rejects(f.send(area,dedicated?compact():makeRequest(),'normal',caller.signal),{name:'AbortError'});
        await entered.wait;caller.abort();
        await Promise.all([pending,stopped.wait,f.settled]);
        await cloudImages()!.dispose();
        assert.equal(f.wires.length,0);assert.equal(f.counts.signs,0);
        assert.equal(f.outcomes.length,1);assert.equal(f.outcomes[0].status,'aborted');
        assert.equal(f.usage[0].summary?.status,'aborted');
        assert.ok(!(await f.checkDisk()).some(n=>n.endsWith('.lock') || n.endsWith('images.json')));
        f.balanced();
    });
}

for (const phase of ['revoke','disconnect','profile','expire','urlOff'] as const) {
    test(`T09 ${phase}: archive already in progress, no model send or late inline retry`,{timeout:20000},async t=>{
        const f=await fixture(t,'aws-s3','openai-compatible','inline');
        const checkpoint=require('../../sharedFiles/checkpoint') as typeof import('../../sharedFiles/checkpoint');
        const save=checkpoint.replaceCheckpoint,writing=gate(),resume=gate();
        t.mock.method(checkpoint,'replaceCheckpoint',async(...args:Parameters<typeof save>)=>{
            if (args[0].endsWith('latest.json')) {writing.open();await resume.wait;}
            return save(...args);
        });
        const caller=new AbortController();
        const pending=f.send('parallel',makeRequest(),'normal',caller.signal);
        const cancelled=phase==='disconnect'?assert.rejects(pending,{name:'AbortError'}):undefined;
        await writing.wait;
        try {
            assert.equal(f.counts.signs,2);assert.equal(f.wires.length,0);
            if (phase==='revoke') await f.store.remove(await f.revision(),(await f.store.list()).profiles[0].id);
            else if (phase==='urlOff') await f.urlFetch(false);
            else if (phase==='disconnect') {caller.abort();await cancelled;f.editors.get('parallel')!.abort();}
            else if (phase==='profile') f.provider.imageTransport='inline';
            else {const now=Date.now();t.mock.method(Date,'now',()=>now+3301000);}
        } finally {resume.open();}
        if (!cancelled) {
            const result=await pending;
            assert.equal(result.status,400);assert.equal(result.retry,'false');
        }
        await f.settled;
        assert.equal(f.outcomes[0].status,cancelled?'aborted':'error');
        assert.equal(f.usage[0].summary?.status,cancelled?'aborted':'error');
        assert.equal(f.wires.length,0);assert.equal(f.counts.signs,2);
        assert.ok((await f.checkDisk()).some(n=>n.endsWith('latest.json')));
        f.balanced();
    });
}

test('T09: owner changes after signing on an editor with no archive, inline is forbidden',async t=>{
    const f=await fixture(t,'aws-s3','v1-response','inline');
    const service=cloudImages()!,prepare=service.prepare.bind(service);
    t.mock.method(service,'prepare',async(...args:Parameters<typeof prepare>)=>{
        const ready=await prepare(...args);f.state.active=false;return ready;
    });
    const response=await f.send('editor');
    assert.equal(response.status,400);assert.equal(response.retry,'false');assert.equal(f.wires.length,0);
    assert.equal(f.counts.signs,2);assert.equal(f.usage[0].summary?.status,'error');f.balanced();
});

for (const protocol of protocols) for (const failure of ['download','gateway','timeout','reset'] as const) {
    test(`T10 ${protocol}/${failure}: exactly one signed POST and one terminal report`,{timeout:20000},async t=>{
        const f=await fixture(t,'aws-s3',protocol,'inline');
        if (failure==='timeout') {
            const timeouts=require('../../relay/upstreamTimeouts');
            const original=timeouts.UPSTREAM_FIRST_BYTE_TIMEOUT_MS;
            timeouts.UPSTREAM_FIRST_BYTE_TIMEOUT_MS=300;
            t.after(()=>{timeouts.UPSTREAM_FIRST_BYTE_TIMEOUT_MS=original;});
        }
        f.state.answer=(wire,res)=>{
            if (failure==='timeout') return;
            if (failure==='reset') {
                res.writeHead(200,{'content-type':'text/event-stream'});
                res.write(': keep-alive\n\n',()=>setImmediate(()=>res.destroy()));return;
            }
            const url=imageValues(protocol,wire)[0];
            res.writeHead(failure==='download'?400:502,{'content-type':'application/json','retry-after':'45'});
            res.end(JSON.stringify({error:{code:failure==='download'?'image_download_failed':'bad_gateway',message:'Failed '+url}}));
        };
        const result=await f.send('main',makeRequest(failure==='reset'));
        await f.settled;
        assert.equal(f.wires.length,1);assert.ok(signedText(f.wires[0].raw));
        assert.equal(f.outcomes.length,1);assert.equal(f.usage.length,1);
        const terminal=f.outcomes[0];
        assert.notEqual(terminal.status,'completed');assert.notEqual(f.usage[0].summary?.status,'completed');
        if (failure==='timeout') {
            // Keep the adapters' pre-existing HTTP mapping; the shared timeout evidence
            // distinguishes this from a provider HTTP 502 without inventing a status.
            assert.equal(result.status,protocol==='anthropic'?504:502);
            assert.equal(terminal.upstreamStatus,undefined);assert.equal(terminal.code,'first_byte_timeout');
            assert.equal(f.usage[0].summary?.status,'timeout');
            assert.equal(f.counts.timeouts,1);assert.equal(terminal.stage,'upstream_first_byte');
        } else if (failure==='reset') assert.equal(terminal.stage,'upstream_stream');
        else {
            assert.equal(result.status,failure==='download'?400:502);
            assert.equal(terminal.upstreamStatus,result.status);assert.equal(terminal.retryAfter,'45');
            assert.equal(terminal.stage,'upstream_http');
        }
        assert.equal(f.counts.signs,2);assert.equal(f.bucket.calls.length,4);f.balanced();
        if (failure==='download' || failure==='gateway') {
            // Only a separate user request may inspect the original objects again.
            f.state.answer=(_wire,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(makeReply(protocol,false));};
            assert.equal((await f.send('main')).status,200);
            assert.equal(f.wires.length,2);
            assert.equal(f.bucket.calls.filter(c=>c.method==='PUT').length,2);
            assert.equal(f.bucket.calls.filter(c=>c.method==='HEAD').length,failure==='download'?4:2);
            assert.equal(f.counts.signs,failure==='download'?4:2);f.balanced();
        }
    });
}

for (const protocol of protocols) test(`T17 ${protocol}: 20 more turns share exact links with no extra cloud calls`,{timeout:45000},async t=>{
    const f=await fixture(t,'aws-s3',protocol);
    f.state.answer=(wire,res)=>{
        const link=imageValues(protocol,wire)[0];
        res.writeHead(200,{'content-type':'application/json'});
        res.end(makeReply(protocol,false).replace('fixture-ok','fixture-ok '+link));
    };
    for (let i=0;i<=20;i++) {
        const response=await f.send(areas[i%areas.length]);
        assert.equal(response.status,200);assert.ok(response.text.includes('fixture-ok'));
        assert.equal(f.wires.length,i+1);
        const values=imageValues(protocol,f.wires[i]);
        assert.ok(values.every((link,index)=>link===imageValues(protocol,f.wires[0])[index]));
        assert.ok(imageSecrets(f.wires[i].body).length>0);
        assert.ok(expectedImages.every(image=>!f.wires[i].raw.includes(image)));
        assert.equal(f.bucket.calls.length,4);assert.equal(f.counts.signs,2);assert.equal(f.counts.reads,2);
    }
    assert.equal(f.usage.length,21);f.balanced();await f.checkDisk();
});
