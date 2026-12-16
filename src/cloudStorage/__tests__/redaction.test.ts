/** @file T14: synthetic credential canaries only. Never log response bodies, URLs or captured headers. */
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as http from 'node:http';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
import {expectedImages, protocols, makeReply} from './imageFixture';
import {archivedAddress, imageSecrets, redactCloudText, signedText} from '../redaction';
import {CloudEchoStream,cleanResponseJson} from '../../relay/cloudEcho';
import {safeRelayDiagnostic} from '../../relay/failureDiagnostics';
import {createRequestUsageContext} from '../../relay/requestUsage';
import {RequestOutcomeReporter} from '../../relay/requestOutcome';
import {safeMailReply} from '../../remoteWorkspace/mailReply';
import {publicProse} from '../../remoteWorkspace/publicProse';
import {CommandJournal} from '../../remoteWorkspace/journal';
import {assistantTranscript} from '../../remoteWorkspace/toolTranscript';
import {randomUUID} from 'node:crypto';
import {StorageClient} from '../providers/storage';
import {connection} from '../config';
import type {UpstreamRequestContext} from '../../relay/router';
const stub=installVscodeStub({values:{}});
const {Logger}=require('../../logger') as typeof import('../../logger');
const {DebugRecorder}=require('../../relay/debugRecorder') as typeof import('../../relay/debugRecorder');
const {archiveRequest,captureRequestArchive}=require('../../relay/requestArchive') as typeof import('../../relay/requestArchive');
const {AnthropicProxyAdapter}=require('../../relay/anthropicProxy') as typeof import('../../relay/anthropicProxy');
const {OpenAIChatProxyAdapter}=require('../../relay/openaiChatProxy') as typeof import('../../relay/openaiChatProxy');
const {OpenAIResponsesProxyAdapter}=require('../../relay/openaiResponsesProxy') as typeof import('../../relay/openaiResponsesProxy');
const sentinel='SyntheticCanaryT14';
const object='https://bucket.invalid/fixture/photo.png';
const urls=[`${object}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${sentinel}Id%2F20261214&X-Amz-Security-Token=${sentinel}Session&X-Amz-Signature=${sentinel}Sig`,
    `${object}?q-sign-algorithm=sha1&q-ak=${sentinel}Id&q-signature=${sentinel}Sig&x-cos-security-token=${sentinel}Session`,
    `${object}?x-oss-credential=${sentinel}Id%2F20261214&x-oss-signature=${sentinel}Sig&x-oss-security-token=${sentinel}Session`];
const photo=(url:string)=>({type:'image',source:{type:'url',url}});
const body={model:'vision',max_tokens:64,messages:[{role:'user',content:urls.map(photo)}]};
const context={parsedBody:body} as UpstreamRequestContext;
const clean=(value:unknown)=>assert.ok(!JSON.stringify(value).includes(sentinel),'unexpected credential marker');
const variants=(value:string)=>[value,value.replace(/\//g,'\\/').replace(/&/g,'\\u0026'),encodeURIComponent(value),
    encodeURIComponent(encodeURIComponent(value)),value.replace(/-/g,'\\u002d').replace(/=/g,'\\u003d')];
const sse=(event:object)=>`data: ${JSON.stringify(event)}\r\n\r\n`;
const parse=(output:string)=>output.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>JSON.parse(line.slice(5)));

async function project(t:TestContext){
    const root=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'cloud-echo-')));
    stub.workspaceFolderFsPath=root;
    require('vscode').workspace.isTrusted=true;
    t.after(async()=>{stub.workspaceFolderFsPath=undefined;delete require('vscode').workspace.isTrusted;await fs.rm(root,{recursive:true,force:true});});
    return root;
}

test('T14: only direct HTTPS image slots keep generated paths, not logs, prose or model echoes',()=>{
    const direct='https://bucket.invalid/images/27de7529-f0c3-4998-91f0-c59318cf07ca/'+'a'.repeat(64)+'.png';
    for (const variant of variants(direct)) {
        assert.ok(signedText(variant));
        assert.equal(archivedAddress(variant),variant===direct?direct:'[REDACTED]');
        assert.ok(!redactCloudText(variant).includes('a'.repeat(64)));
    }
    for (const url of urls) assert.ok(archivedAddress(url.replace(object,direct)+'#fragment')===direct);
    for (const unsafe of [direct.replace('https:','http:'),direct.replace('https://','https://user:pass@'),
        direct+'/extra',direct.replace('/images/','/images%3Fsignature%3Dhidden/')]) {
        assert.ok(archivedAddress(unsafe)==='[REDACTED]');
    }
    const msg=JSON.stringify({text:direct});
    assert.ok(!cleanResponseJson(msg,{parsedBody:{messages:[{content:[photo(direct)]}]}}).includes('a'.repeat(64)));
    assert.equal(archivedAddress('https://docs.invalid/picture.png'),'https://docs.invalid/picture.png');
});

test('T14: three signatures, escaped JSON, nested encoding, remote projections and detached fields',()=>{
    const secrets=imageSecrets(body);
    assert.ok(secrets.includes(sentinel+'Session') && secrets.includes(sentinel+'Id'));
    for (const url of urls) {
        assert.ok(archivedAddress(url+'#'+sentinel)===object);
        for (const encoded of variants(url)) {
            assert.ok(signedText(encoded));
            clean([safeRelayDiagnostic(encoded),redactCloudText(encoded),publicProse(encoded,[]),safeMailReply(encoded),
                cleanResponseJson(JSON.stringify({content:[{type:'text',text:encoded}],tool:{input:{value:encoded}}}),context)]);
        }
    }
    const ordinary='https://docs.invalid/image?size=320#preview';
    assert.equal(redactCloudText(ordinary),ordinary);
    assert.equal(archivedAddress(ordinary),ordinary);
    clean(cleanResponseJson(JSON.stringify({error:{message:sentinel+'Session'},'q-ak':sentinel}),context));
});

test('T14: local snapshots keep public and private image paths but not prose, credentials or fragments',async t=>{
    const root=await project(t);
    const owner=randomUUID();
    const ctx={archiveTarget:captureRequestArchive(root,'main',owner),provider:{apiKey:'test-only'} as never,
        req:{headers:{}} as never,usageContext:createRequestUsageContext({},'normal','p','vision')};
    const direct=`https://bucket.invalid:9443/images/${owner}/${'b'.repeat(64)}.webp`;
    const signed=urls.map(url=>url.replace(object,direct)+'#private-fragment');
    const raw=JSON.stringify({input:[{role:'user',content:[{type:'input_image',image_url:direct},
        {type:'input_image',image_url:signed[0]},photo(signed[1]),{type:'image_url',image_url:{url:signed[2]}},
        {type:'input_text',text:direct}]}],metadata:{image_url:direct,echo:signed[0],note:sentinel+'Sig'}});
    await archiveRequest(ctx,raw);
    await archiveRequest({...ctx,usageContext:{...ctx.usageContext,compactCommandTriggered:true}},raw);
    const files=(await fs.readdir(root,{recursive:true})).filter(f=>f.endsWith('.json'));
    assert.equal(files.length,3);
    for(const file of files){
        const saved=await fs.readFile(join(root,file),'utf8');clean(saved);
        assert.ok(!saved.includes('private-fragment'));
        const {input,metadata}=JSON.parse(saved),blocks=input[0].content;
        assert.ok([blocks[0].image_url,blocks[1].image_url,blocks[2].source.url,blocks[3].image_url.url].every(v=>v===direct));
        assert.ok(!JSON.stringify([metadata,blocks[4]]).includes(direct));
    }
});

test('T14: all image slots and both compact formats; re-filter legacy before.json and preserve Base64',async t=>{
    const root=await project(t);
    const owner='27de7529-f0c3-4998-91f0-c59318cf07ca';
    const archiveTarget=captureRequestArchive(root,'main',owner);
    const ctx={archiveTarget,provider:{apiKey:'test-only'} as never,req:{headers:{}} as never,
        usageContext:createRequestUsageContext({},'normal','p','vision')};
    const uri=`data:image/png;base64,${expectedImages[0]}`;
    const raw=JSON.stringify({messages:[{role:'user',content:[photo(urls[0]),{type:'image_url',image_url:{url:urls[1]}},
        {type:'input_image',image_url:urls[2]},{type:'image',source:{type:'base64',data:expectedImages[0]}},
        {type:'image_url',image_url:{url:uri}},{type:'input_image',image_url:uri},
        {type:'text',text:variants(urls[1]).join(' ')}, {type:'tool_result',content:[photo(urls[2])]}]}]});
    const verify=(text:string)=>{
        clean(text);
        const content=JSON.parse(text).messages[0].content;
        assert.ok([content[0].source.url,content[1].image_url.url,content[2].image_url,content[7].content[0].source.url].every(v=>v===object));
        assert.ok(content[3].source.data===expectedImages[0] && content[4].image_url.url===uri && content[5].image_url===uri);
    };
    await archiveRequest(ctx,raw);
    const files=await fs.readdir(root,{recursive:true});
    const latest=join(root,files.find(path=>path.endsWith('latest.json'))!);
    verify(await fs.readFile(latest,'utf8'));
    // A pre-fix snapshot is not trusted or modified, even when copied for local compaction.
    await fs.writeFile(latest,raw);
    const compact={...ctx,usageContext:{...ctx.usageContext,compactCommandTriggered:true}};
    for (const local of [true,false]) await archiveRequest(compact,raw,local);
    const backups=(await fs.readdir(root,{recursive:true})).filter(file=>file.endsWith('.json') && file.includes('compact-'));
    assert.equal(backups.length,4);
    for (const file of backups) verify(await fs.readFile(join(root,file),'utf8'));
    assert.ok(raw.includes(sentinel) && (await fs.readFile(latest,'utf8'))===raw);
});

test('T14: each character in a separate SSE frame, interleaved blocks, tool JSON and real-time ordinary text',()=>{
    for (const url of urls) for (const encoded of [...variants(url),sentinel+'Session']) {
        const echo=new CloudEchoStream(context);
        const delta=(index:number,name:string,text:string)=>sse({type:'content_block_delta',index,
            delta:{type:name==='text'?'text_delta':'input_json_delta',[name]:text}});
        const early=echo.feed(delta(0,'text','即时输出🙂'));
        assert.ok(early.includes('即时输出🙂'));
        const args=JSON.stringify({url:encoded,n:7});
        let output='';
        for (let i=0;i<args.length;i++) {
            const piece=delta(1,'partial_json',args[i])+(i<encoded.length?delta(0,'text',encoded[i]):'');
            for (let j=0;j<piece.length;j+=7) output+=echo.feed(piece.slice(j,j+7));
        }
        output+=echo.feed(sse({type:'content_block_stop',index:0})+sse({type:'content_block_stop',index:1}))+echo.end();
        assert.equal(echo.failed,false);
        const events=parse(output);
        const joined=(field:string)=>events.map(e=>e.delta?.[field]??'').join('');
        const tool=JSON.parse(joined('partial_json'));
        clean([output,joined('text'),tool]);
        assert.equal(tool.n,7);
    }
});

test('T14: escaped quotes, split JSON escapes and long ordinary tool code survive filtering',()=>{
    const delta=(partial_json:string)=>sse({type:'content_block_delta',index:2,delta:{type:'input_json_delta',partial_json}});
    const stop=sse({type:'content_block_stop',index:2});
    const long='const example="'+('x'.repeat(75000))+'";\n';
    const source={code:`const img="${urls[0]}";`,other:long,normal:'https://docs.invalid/page?size=99',list:[3,4]};
    const args=JSON.stringify(source);
    const stream=new CloudEchoStream(context);
    let out='';
    for(let i=0;i<args.length;i+=137) out+=stream.feed(delta(args.slice(i,i+137)));
    out+=stream.feed(stop)+stream.end();
    assert.ok(!stream.failed);
    const joined=parse(out).map(event=>event.delta?.partial_json??'').join('');
    clean([out,joined]);
    const parsed=JSON.parse(joined);
    assert.equal(parsed.code,'const img="[REDACTED]";');
    assert.ok(parsed.other===long && parsed.normal===source.normal);
    assert.deepEqual(parsed.list,[3,4]);
    const bad=new CloudEchoStream(context);
    const blocked=bad.feed(delta('{"arg":"'+urls[1])+stop)+bad.end();
    assert.ok(bad.failed && !blocked.includes('content_block_stop'));
    clean(blocked);
});

test('T14: fail closed on oversized SSE, malformed signed JSON and split credentials at EOF',()=>{
    const stream=new CloudEchoStream(context);
    const out=stream.feed('data: '+urls[0]+'x'.repeat(4*1024*1024));
    assert.ok(stream.failed && out.includes('api_error'));clean(out);
    assert.equal(stream.feed('late'), '');
    clean(cleanResponseJson('{"message":"'+urls[0],context));
    const echo=new CloudEchoStream(context);
    const first=sse({type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:urls[1].slice(0,17)}});
    const last=sse({type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:urls[1].slice(17)}}).trimEnd();
    clean(echo.feed(first)+echo.feed(last)+echo.end());
});

test('T14: debug files, logger channel, replayed task journal and usage outcomes have no bearer values',async t=>{
    const root=await project(t);
    const journal=new CommandJournal(join(root,'receipts.json'));
    await journal.put({id:'fixture-task',hash:'offline',path:root,target:'test',targetVersion:1,status:'done',seq:2,
        result:urls[0],finalReply:encodeURIComponent(urls[1])});
    await journal.load();clean(journal.pending());
    const logs:string[]=[];
    const logger=Logger as unknown as {channel?:unknown};
    const previous=logger.channel;
    logger.channel={appendLine:(line:string)=>logs.push(line)};
    t.after(()=>{logger.channel=previous;});
    Logger.warn(urls[0],{echo:encodeURIComponent(urls[1])});
    Logger.error('fixture',new Error(variants(urls[2])[1]));
    const reporter=new RequestOutcomeReporter(undefined,clean);
    reporter.headers(400,urls[0]);reporter.json({error:{code:urls[1],message:urls[2]}});reporter.end(400);
    clean(logs);clean(reporter.snapshot());clean(reporter.diagnostics());
    const recorder=new DebugRecorder(()=>true);
    await recorder.recordCompactRequest('normal','anthropic',urls[0]);
    await recorder.recordUpstreamError(400,urls[1],urls[2]);
    await recorder.recordChatSnapshot({requestId:urls[0],providerId:'test',modelId:'test',upstreamUrl:urls[1],method:'POST',
        requestHeaders:{},responseHeaders:{},responseStatus:200,requestBody:JSON.stringify(body),responseBody:urls[2],startedAt:1,endedAt:2});
    const files=(await fs.readdir(root,{recursive:true})).filter(file=>file.endsWith('.json'));
    assert.equal(files.length,4);
    for (const file of files) clean(await fs.readFile(join(root,file),'utf8'));
});

test('T14: storage and signing exceptions expose only classifications, not provider exceptions',async()=>{
    const profile=connection({name:'offline',bucket:'offline',kind:'aws-s3',region:'us-east-1'});
    const fail=async():Promise<never>=>{throw Object.assign(new Error(urls[1]),{headers:{detail:sentinel},body:urls[2]});};
    const client=new StorageClient(profile,{mode:'long-term',accessKeyId:'fixture',secretAccessKey:'fixture'},
        {address:()=>new URL(object),request:fail,sign:fail,dispose(){}},{transport:fail});
    const key=profile.prefix+'test.png',signal=new AbortController().signal;
    const expect=(code:string)=>(e:Error)=>{clean([e.message,e.stack,e]);return e.message===code;};
    try {
        await assert.rejects(client.inspect(key,signal),expect('STORAGE_UNAVAILABLE'));
        await assert.rejects(client.signRead(key,600,signal),expect('SIGN_FAILED'));
    } finally {client.dispose();}
});

test('T14: local history, legacy history projection and replay to the remote interface',async t=>{
    const {readHistory,writeHistory}=require('../../chatQueue/history') as typeof import('../../chatQueue/history');
    const root=await project(t);
    const row={task:urls[0],result:encodeURIComponent(urls[1]),attachments:[urls[2]],replies:[variants(urls[0])[1]],
        status:'succeeded' as const,completedAt:Date.now()};
    for (const area of ['main','parallel','editor'] as const) await writeHistory(root,area,randomUUID(),row);
    const page=await readHistory(root);
    assert.equal(page.items.length,3);clean(page);
    const dir=join(root,'.LLSOAI','task-history');
    for(const name of await fs.readdir(dir)) clean(await fs.readFile(join(dir,name),'utf8'));
    const legacy=join(dir,`${row.completedAt}-${randomUUID()}.json`);
    await fs.writeFile(legacy,JSON.stringify({...row,area:'editor',truncated:false}));
    const restored=await readHistory(root);assert.equal(restored.items.length,4);clean(restored);
    assert.ok((await fs.readFile(legacy,'utf8')).includes(sentinel));
    const records=assistantTranscript({id:'test',role:'assistant',createdAt:1,segments:[
        {kind:'markdown',text:urls[0]},{kind:'tool',tool:{name:'Read',status:'success',resultText:urls[1]}},
        {kind:'markdown',text:encodeURIComponent(urls[2])}]} as never);
    assert.equal(records.length,3);clean(records);
});

async function listen(t:TestContext,server:http.Server) {
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();}));
    return `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
}

for (const protocol of protocols) test(`T14 ${protocol}: wire-only links, HTTP, JSON, SSE echo and diagnostics`,{timeout:15000},async t=>{
    const root=await project(t);
    const logs:unknown[]=[];
    for (const method of ['info','warn','error'] as const) t.mock.method(Logger,method,(...args:unknown[])=>logs.push(args));
    let scenario='',posts=0,links=0;
    const baseUrl=await listen(t,http.createServer((req,res)=>{
        const chunks:Buffer[]=[];
        req.on('data',b=>chunks.push(b));req.on('end',()=>{
            const wire=Buffer.concat(chunks).toString();posts++;
            if (urls.every(url=>wire.includes(url))) links++;
            const stream=scenario.startsWith('stream');
            res.writeHead(scenario==='http'?400:200,{'content-type':stream?'text/event-stream':'application/json',
                'x-echo':urls[0],'x-amz-security-token':sentinel+'Session'});
            const error={type:'error',error:{type:'invalid_request_error',code:urls[0],message:'failed '+encodeURIComponent(urls[1])}};
            if (scenario==='http' || scenario==='inline') return res.end(JSON.stringify(error));
            if (scenario==='stream-error') return res.end(sse(error));
            if (scenario==='tool' || scenario==='stream-tool') {
                const args={file_path:'synthetic.md',content:urls[0],note:encodeURIComponent(urls[1])};
                const argument=JSON.stringify(args);
                const tool={id:'call',type:'tool_use',name:'Write',input:args};
                const call={id:'fc',call_id:'call',type:'function_call',name:'Write',arguments:argument};
                if (!stream) return res.end(JSON.stringify(protocol==='anthropic'
                    ? {type:'message',role:'assistant',content:[tool],stop_reason:'tool_use'}
                    : protocol==='openai-compatible'
                    ? {choices:[{index:0,message:{role:'assistant',tool_calls:[{type:'function',id:'call',function:{name:'Write',arguments:argument}}]},finish_reason:'tool_calls'}]}
                    : {status:'completed',output:[call]}));
                const parts=[argument.slice(0,47),argument.slice(47,101),argument.slice(101)];
                if (protocol==='anthropic') return res.end(sse({type:'message_start',message:{role:'assistant',content:[]}})
                    +sse({type:'content_block_start',index:0,content_block:{...tool,input:{}}})
                    +parts.map(partial_json=>sse({type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json}})).join('')
                    +sse({type:'content_block_stop',index:0})+sse({type:'message_delta',delta:{stop_reason:'tool_use'}})+sse({type:'message_stop'}));
                if (protocol==='openai-compatible') return res.end(parts.map((part,i)=>sse({choices:[{index:0,delta:{tool_calls:[{index:0,
                    ...(i?{}:{id:'call',type:'function'}),function:{...(i?{}:{name:'Write'}),arguments:part}}]}}]})).join('')
                    +sse({choices:[{index:0,delta:{},finish_reason:'tool_calls'}]})+'data: [DONE]\n\n');
                return res.end(sse({type:'response.created',response:{id:'fixture'}})
                    +sse({type:'response.output_item.added',output_index:0,item:{...call,arguments:''}})
                    +parts.map(delta=>sse({type:'response.function_call_arguments.delta',output_index:0,delta})).join('')
                    +sse({type:'response.function_call_arguments.done',output_index:0,arguments:argument})
                    +sse({type:'response.output_item.done',output_index:0,item:call})
                    +sse({type:'response.completed',response:{status:'completed',output:[call]}}));
            }
            if (!stream) return res.end(makeReply(protocol,false).replace('fixture-ok','visible '+urls[2]+' END'));
            const delta=(value:string)=>protocol==='anthropic'?{type:'content_block_delta',index:0,delta:{type:'text_delta',text:value}}:
                protocol==='openai-compatible'?{choices:[{index:0,delta:{content:value}}]}:
                {type:'response.output_text.delta',output_index:0,content_index:0,delta:value};
            const content='开始 '+urls[0]+' '+encodeURIComponent(urls[1])+' '+urls[2]+' END';
            const payload=Array.from(content).map(v=>sse(delta(v))).join('');
            const end=protocol==='anthropic'?sse({type:'content_block_stop',index:0})+sse({type:'message_stop'}):
                protocol==='openai-compatible'?sse({choices:[{index:0,delta:{},finish_reason:'stop'}]})+'data: [DONE]\n\n':
                sse({type:'response.completed',response:{status:'completed'}});
            const bytes=Buffer.from(payload+end);
            for (let i=0;i<bytes.length;i+=53) res.write(bytes.subarray(i,i+53));
            return res.end();
        });
    }));
    const recorder=new DebugRecorder(()=>true);
    const observations:unknown[]=[];
    const deps={configManager:{getGlobalSystemPrompt:()=>'',getWorkspaceSystemPrompt:()=>'',getChatCacheTtl:()=>'default',
        getChatSubagentsEnabled:()=>false,getResolvedUiLanguage:()=>'en'},
        llsTaskService:{hasActiveWorkflow:()=>false,hasPendingWorkflowCreation:()=>false},
        autoContinueScheduler:{resetMissingToolCounter(){},cancel(){},armIdleWatchdog(){}}};
    const snapshots=t.mock.method(recorder,'recordChatSnapshot');
    const errors=t.mock.method(recorder,'recordUpstreamError');
    const adapter=new ({anthropic:AnthropicProxyAdapter,'openai-compatible':OpenAIChatProxyAdapter,'v1-response':OpenAIResponsesProxyAdapter}[protocol])(
        recorder,deps as never,r=>logs.push(r),undefined,(_name,input)=>observations.push(input));
    const completed:Promise<void>[]=[];
    const origin=await listen(t,http.createServer((req,res)=>{
        req.resume();
        const usageContext=createRequestUsageContext({},'normal','p','vision',false,protocol);
        const outcome=new RequestOutcomeReporter(usageContext,entry=>logs.push(entry));
        const parsedBody={...body,stream:scenario.startsWith('stream')};
        completed.push(adapter.handle({req,res,modelId:'vision',parsedBody,rawBody:JSON.stringify(parsedBody),usageContext,outcome,
            provider:{id:'p',apiType:protocol,baseUrl,authMode:'none',apiKey:'',models:[]} as never,
            archiveTarget:captureRequestArchive(root,'main','fixture')}).finally(()=>outcome.end(res.statusCode)));
    }));
    for (scenario of ['json','http','inline','stream','stream-error','tool','stream-tool']) {
        const result=await fetch(origin+'/messages',{method:'POST',body:'{}',signal:AbortSignal.timeout(8000)});
        const wire=await result.text();
        await Promise.all(completed);
        const received:string[]=[];
        result.headers.forEach((v,k)=>received.push(k,v));
        clean([wire,received,logs]);
        if (scenario==='json') assert.ok(wire.includes('visible') && wire.includes('END'));
        if (scenario==='stream') {
            const joined=parse(wire).map(e=>e.delta?.text??'').join('');
            clean(joined);assert.ok(joined.includes('开始') && joined.includes('END'));
        }
        if (scenario==='http') assert.equal(result.status,400);
    }
    assert.deepEqual([posts,links],[7,7]);
    assert.equal(observations.length,2);
    clean([observations,snapshots.mock.calls.map(call=>call.arguments),errors.mock.calls.map(call=>call.arguments)]);
    for (const input of observations) assert.equal((input as {file_path?:string}).file_path,'synthetic.md');
    for (const file of await fs.readdir(root,{recursive:true})) if (file.endsWith('.json')) clean(await fs.readFile(join(root,file),'utf8'));
});
