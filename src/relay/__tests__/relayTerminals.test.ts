/** Isolated lifecycle and upstream terminal regressions; listeners and transports belong to these tests only. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as http from 'node:http';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({values:{}});
const { RelayServer } = require('../server') as typeof import('../server');
const { OpenAIChatToAnthropicStreamConverter: Chat } = require('../converters/openAIChatToAnthropic') as typeof import('../converters/openAIChatToAnthropic');
const { OpenAIResponsesToAnthropicStreamConverter: Responses } = require('../converters/openAIResponsesToAnthropic') as typeof import('../converters/openAIResponsesToAnthropic');

/** Build and parse only synthetic SSE records; no provider requests or user data. */
const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
const events = (wire: string): any[] => wire.split('\n\n').filter(Boolean).map(f => JSON.parse(f.split('\n').find(l => l.startsWith('data: '))!.slice(6)));
const listen = (s: http.Server, port = 0) => new Promise<number>((ok, no) => { s.once('error',no); s.listen(port,'127.0.0.1',()=>{s.off('error',no);ok((s.address() as import('node:net').AddressInfo).port);}); });
const close = (s: http.Server) => new Promise<void>(ok=>{s.close(()=>ok());s.closeAllConnections();});

test('concurrent starts bind one listener; stop and restart are ordered, including occupied-port retry', async t => {
    const relay = new RelayServer({desiredPort:0});
    const bind = t.mock.method(relay as any, 'listenServer');
    const blocker = http.createServer(); const occupied = await listen(blocker);
    try {
        const ports = await Promise.all(Array.from({length:8},()=>relay.start()));
        assert.equal(new Set(ports).size,1); assert.equal(bind.mock.callCount(),1);
        const stopped = relay.stop(), restarted = relay.restart(occupied), startedAgain = relay.start();
        await stopped; const port = await restarted; assert.ok(port > occupied); assert.equal(await startedAgain, port);
        await relay.stop(); assert.equal(relay.getActualPort(),undefined);
        const check=http.createServer(); try { assert.equal(await listen(check,port),port); } finally { await close(check); }
    } finally { await relay.dispose(); await close(blocker); }
});

test('dispose during a pending listen closes its socket without a late leader event', async t => {
    const relay = new RelayServer({desiredPort:0}), owner = relay as any;
    let release!:()=>void, bound!:()=>void, port = 0;
    const gate=new Promise<void>(r=>release=r), ready=new Promise<void>(r=>bound=r);
    const bind=owner.listenServer.bind(owner); const statuses=t.mock.method(owner.statusEmitter,'fire');
    t.mock.method(owner,'listenServer',async (server:http.Server,p:number)=>{await bind(server,p);port=(server.address() as import('node:net').AddressInfo).port;bound();await gate;});
    const starting = relay.start(); await ready;
    const disposing = relay.dispose(); release();
    await assert.rejects(starting,/释放/); await disposing;
    assert.deepEqual(statuses.mock.calls.map((c:any)=>c.arguments[0].kind),['starting']);
    assert.equal(relay.getStatus().kind,'stopped'); await assert.rejects(relay.start(),/释放/);
    const check=http.createServer(); try {assert.equal(await listen(check,port),port);} finally {await close(check);}
});

test('relay handler exceptions preserve an already-started stream and send JSON only before headers', async () => {
    const relay=new RelayServer({desiredPort:0,handler:(req,res)=>{
        if(req.url==='/stream'){res.writeHead(200,{'content-type':'text/event-stream'});res.write(': fixture\n\n');}
        throw new Error('private-fixture');
    }});
    try {
        const origin=`http://127.0.0.1:${await relay.start()}`;
        const stream=await fetch(origin+'/stream'); assert.equal(await stream.text(),': fixture\n\n');
        const json=await fetch(origin+'/json'); assert.equal(json.status,500); assert.doesNotMatch(await json.text(),/private-fixture/);
    } finally {await relay.dispose();}
});

test('Chat null tail preserves length and late usage; empty identity fragments do not drop or duplicate a tool', () => {
    const converter = new Chat();
    const choice=(delta:unknown,finish_reason:string|null=null)=>frame({choices:[{delta,finish_reason}]});
    const out=events(converter.feed(choice({tool_calls:[{index:0,id:'fixture-id',function:{name:'',arguments:'{'}}]})
        +choice({tool_calls:[{index:0,id:'',function:{name:'fixture-tool',arguments:'}'}}]})
        +choice({tool_calls:[{index:0,id:'',function:{name:'',arguments:''}}]},'length')
        +frame({choices:[{delta:{},finish_reason:null}],usage:{completion_tokens:7}})+'data: [DONE]\n\n')+converter.end());
    assert.deepEqual(out.filter(e=>e.content_block?.type==='tool_use').map(e=>[e.content_block.id,e.content_block.name]),[['fixture-id','fixture-tool']]);
    assert.equal(out.filter(e=>e.delta?.type==='input_json_delta').map(e=>e.delta.partial_json).join(''),'{}');
    assert.equal(out.at(-2).delta.stop_reason,'max_tokens'); assert.equal(out.at(-2).usage.output_tokens,7);
    assert.equal(out.filter(e=>e.type==='message_stop').length,1);
    const partial = new Chat();
    const cutoff = events(partial.feed(choice({content:'fixture'})) + partial.end());
    assert.equal(cutoff.at(-1).type,'error'); assert.ok(!cutoff.some(e=>e.type==='message_stop'));
    for(const input of ['', 'data: [DONE]\n\n']){
        const empty=new Chat();assert.deepEqual(events(empty.feed(input)+empty.end()+empty.end()).map(e=>e.type),['message_start','message_delta','message_stop']);
    }
});

test('Chat proxy delivers one error for HTTP 200 error envelopes, including SSE without a following EOF', {timeout:5000}, async () => {
    const { OpenAIChatProxyAdapter } = require('../openaiChatProxy') as typeof import('../openaiChatProxy');
    const reports: any[]=[];const adapter=new OpenAIChatProxyAdapter(undefined,undefined,r=>reports.push(r));
    let stream=false;
    const upstream=http.createServer((req,res)=>{req.resume();const error={error:{message:'synthetic-private-detail'}};
        if(!stream){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(error));return;}
        res.writeHead(200,{'content-type':'text/event-stream'});
        res.write(frame({choices:[{delta:{content:'fixture'}}]})+frame(error)+frame({choices:[{delta:{content:'late'}}]})+'data: [DONE]\n\n');
    });
    const port=await listen(upstream);
    const relay=http.createServer((req,res)=>{req.resume();const parsedBody={model:'m',stream,messages:[]};
        const { createRequestUsageContext } = require('../requestUsage') as typeof import('../requestUsage');
        const usageContext = createRequestUsageContext(parsedBody,'normal','p','m');
        void adapter.handle({req,res,parsedBody,usageContext,rawBody:JSON.stringify(parsedBody),modelId:'m',provider:{id:'p',models:[],authMode:'none',baseUrl:`http://127.0.0.1:${port}`} as never}).catch(()=>res.destroy());
    });
    try {
        const origin=`http://127.0.0.1:${await listen(relay)}`;
        const json=await fetch(origin);assert.equal(json.status,502);assert.equal((await json.json() as any).type,'error');
        stream=true;const wire=await (await fetch(origin,{signal:AbortSignal.timeout(2500)})).text();
        const payloads=events(wire);assert.equal(payloads.at(-1).type,'error');assert.equal(payloads.filter(e=>e.type==='error').length,1);
        assert.doesNotMatch(wire,/late|message_stop|synthetic-private-detail/);
        assert.deepEqual(reports.map(r=>r.summary?.status),['error','error']);
    } finally {await close(relay);await close(upstream);}
});

/** R01: classify EOF from evidence in the stream rather than treating a discarded frame as a valid empty reply. */
test('R01 Chat converter rejects malformed-only EOF once but preserves legal empty/usage streams and later completion', () => {
    const malformed = 'data: INVALID_R01_FIXTURE';
    for (const suffix of ['', '\n\n', '\r\n\r\n: heartbeat\r\n\r\n']) {
        const c = new Chat();
        assert.equal(c.feed(malformed.slice(0, 8)), '');
        assert.equal(c.feed(malformed.slice(8) + suffix), '');
        const tail = c.end();
        assert.deepEqual(events(tail).map(e => e.type), ['error']);
        assert.equal(c.getFailure(), 'invalid_sse_json');
        assert.doesNotMatch(tail + JSON.stringify(c.getWarnings()), /INVALID_R01_FIXTURE/);
        assert.equal(c.end(), '');
    }
    const finish = frame({choices:[{delta:{content:'fixture'}, finish_reason:'length'}]});
    const usage = frame({choices:[], usage:{completion_tokens:5}});
    for (const [input, reason, tokens] of [
        ['', 'end_turn', 0], [': heartbeat\n\n', 'end_turn', 0], [usage, 'end_turn', 5],
        [finish + usage, 'max_tokens', 5], [malformed + '\n\n' + finish + usage + 'data: [DONE]\n\n', 'max_tokens', 5]
    ] as const) {
        const c = new Chat(); const out = events(c.feed(input) + c.end());
        assert.equal(c.getFailure(), undefined);
        assert.equal(out.filter(e => e.type === 'error').length, 0);
        assert.equal(out.filter(e => e.type === 'message_stop').length, 1);
        assert.equal(out.at(-2).delta.stop_reason, reason); assert.equal(out.at(-2).usage.output_tokens, tokens);
    }
});

/** R01: exercise the adapter with an active synthetic workflow, measuring both failure settlement and scheduling. */
test('R01 Chat proxy records malformed-only EOF as a stream error without a success continuation', {timeout:5000}, async () => {
    const { OpenAIChatProxyAdapter } = require('../openaiChatProxy') as typeof import('../openaiChatProxy');
    const { RequestOutcomeReporter } = require('../requestOutcome') as typeof import('../requestOutcome');
    const { createRequestUsageContext } = require('../requestUsage') as typeof import('../requestUsage');
    const reports: string[] = [], outcomes: Array<{stage?:string;code?:string}> = [];
    let continuations = 0, missing = 0, body = 'data: INVALID_R01_FIXTURE\n\n';
    const adapter = new OpenAIChatProxyAdapter(undefined, {
        configManager: {getChatCacheTtl:()=> 'default',getResolvedUiLanguage:()=> 'en',getSharedSystemPrompt:()=>''},
        llsTaskService: {hasActiveWorkflow:()=>true,hasPendingWorkflowCreation:()=>false,markWorkflowUpdateMissing:()=>{missing++;}},
        autoContinueScheduler: {cancel() {},schedule:()=>{continuations++;}}
    } as never, report => reports.push(report.summary!.status));
    const upstream = http.createServer((req,res) => {req.resume();res.writeHead(200,{'content-type':'text/event-stream'});res.end(body);});
    const port = await listen(upstream);
    const relay = http.createServer((req,res) => {
        req.resume(); const parsedBody={model:'m', stream:true, messages:[]};
        const usageContext = createRequestUsageContext(parsedBody,'normal','p','m');
        const outcome = new RequestOutcomeReporter(usageContext, r=>outcomes.push(r));
        void adapter.handle({req,res,parsedBody,rawBody:JSON.stringify(parsedBody),usageContext,outcome,modelId:'m',
            provider:{id:'p',models:[],authMode:'none',baseUrl:`http://127.0.0.1:${port}`} as never})
            .then(()=>outcome.end(res.statusCode),()=>res.destroy());
    });
    try {
        const url = `http://127.0.0.1:${await listen(relay)}`;
        const invoke = async () => events(await (await fetch(url,{method:'POST',signal:AbortSignal.timeout(2000)})).text());
        assert.deepEqual((await invoke()).map(e=>e.type), ['error']);
        assert.deepEqual([missing,continuations], [0,0]); assert.deepEqual(reports, ['error']);
        assert.deepEqual(outcomes.map(o=>[o.stage,o.code]), [['upstream_stream','invalid_sse_json']]);
        body += frame({choices:[{delta:{content:'fixture'},finish_reason:'stop'}]}) + 'data: [DONE]\n\n';
        const ok = await invoke(); assert.equal(ok.at(-1).type,'message_stop'); assert.ok(!ok.some(e=>e.type==='error'));
        assert.deepEqual([missing,continuations], [1,1]); assert.deepEqual(reports,['error','completed']);
    } finally { await close(relay); await close(upstream); }
});

test('Responses done-only text/refusal survives, partial prefixes are not duplicated, and a closed part stays closed', () => {
    for(const [kind,key] of [['output_text','text'],['refusal','refusal']]) for (const prefix of [undefined, '', 'fi', 'fixture']) {
        const c=new Responses(), id={output_index:0,content_index:0};
        const done=frame({type:`response.${kind}.done`,...id,[key]:'fixture'});
        const added = prefix === undefined ? '' : frame({type:'response.content_part.added',...id,part:{type:kind}});
        const out=events(c.feed(added
          +(prefix?frame({type:`response.${kind}.delta`,...id,delta:prefix}):'')+done+done
          +frame({type:'response.completed',response:{status:'completed'}}))+c.end());
        assert.equal(out.filter(e=>e.delta?.type==='text_delta').map(e=>e.delta.text).join(''),'fixture');
        assert.equal(out.filter(e=>e.type==='content_block_stop').length,1);
    }
});

/** A complete argument snapshot is still not confirmation that a local workflow tool may run. */
const r02Item = {type:'function_call', call_id:'call-fixture', name:'update_llsccai_task_workflow', arguments:'{"updates":[]}'};
const r02Pending = frame({type:'response.output_item.added',output_index:0,item:r02Item})
    + frame({type:'response.output_item.done',output_index:0,item:r02Item});
const r02Done = 'data: [DONE]\n\n';
const r02Completed = frame({type:'response.completed',response:{status:'completed'}});
const r02Truncated = frame({type:'response.incomplete',response:{status:'incomplete',incomplete_details:{reason:'max_output_tokens'}}});

/** R02: a bare terminator cannot grant execution or silently drop a deferred call. */
test('R02 Responses distinguishes unconfirmed tools from ordinary DONE compatibility', () => {
    for (const tail of [r02Done, r02Done.trimEnd()]) {
        const converter = new Responses(undefined, 'off', false, name => name === r02Item.name);
        const early = converter.feed(r02Pending);
        assert.ok(!events(early).some(e => e.content_block?.type === 'tool_use'));
        const output = events(converter.feed(tail) + converter.end());
        assert.deepEqual(output.map(e=>e.type), ['error']);
        assert.match(output[0].error.message, /not confirmed/i);
        assert.equal(converter.hasCompletedResponse(), false);
        assert.equal(converter.feed(r02Completed + r02Done) + converter.end(), '');
    }
    const ordinary = new Responses(undefined, 'off', false, () => false);
    const compat = events(ordinary.feed(r02Pending + r02Done) + ordinary.end());
    assert.equal(compat.at(-2).delta.stop_reason,'tool_use');
    assert.equal(compat.filter(e=>e.content_block?.type==='tool_use').length,1);
});

/** R02: count actual interceptions, continuation calls, upstream requests and request settlements in the adapter. */
test('R02 Responses proxy waits for explicit completion and never replays an unconfirmed tool', {timeout:10000}, async () => {
    const {OpenAIResponsesProxyAdapter} = require('../openaiResponsesProxy') as typeof import('../openaiResponsesProxy');
    const {createRequestUsageContext} = require('../requestUsage') as typeof import('../requestUsage');
    const {RequestOutcomeReporter} = require('../requestOutcome') as typeof import('../requestOutcome');
    const outcomes: import('../requestOutcome').RelayRequestOutcome[] = [], usage: string[] = [];
    let executions=0, scheduled=0, requests=0, holdOpen=false, body='';
    const adapter = new OpenAIResponsesProxyAdapter(undefined, {
        configManager:{getChatCacheTtl:()=> 'default',getResolvedUiLanguage:()=> 'en',getSharedSystemPrompt:()=>''},
        llsTaskService:{hasActiveWorkflow:()=>true,hasPendingWorkflowCreation:()=>false,isWorkflowCompleted:()=>false,
            updateTaskStatuses:()=>{ executions++; return {ok:true,updated:1,message:'fixture'}; }, clearWorkflowUpdateMissing(){},markWorkflowUpdateMissing(){}},
        autoContinueScheduler:{cancel(){},schedule:()=>{scheduled++;},scheduleAfterWorkflowTool:()=>{scheduled++;}}
    } as never, r=>usage.push(r.summary!.status));
    const upstream=http.createServer((req,res)=>{requests++;req.resume();res.writeHead(200,{'content-type':'text/event-stream'});if(holdOpen)res.write(body);else res.end(body);});
    const port=await listen(upstream);
    let settled: Promise<void>;
    const relay=http.createServer((req,res)=>{
        req.resume();const parsedBody={model:'m',stream:true,messages:[]};
        const usageContext=createRequestUsageContext(parsedBody,'normal','p','m');
        const outcome=new RequestOutcomeReporter(usageContext,r=>outcomes.push(r));
        settled=adapter.handle({req,res,parsedBody,rawBody:JSON.stringify(parsedBody),usageContext,outcome,modelId:'m',
            provider:{id:'p',models:[],authMode:'none',baseUrl:`http://127.0.0.1:${port}`} as never})
            .then(()=>outcome.end(res.statusCode),()=>{res.destroy();});
    });
    try {
        const url=`http://127.0.0.1:${await listen(relay)}`;
        const run=async (wire:string, hold=false)=>{body=wire;holdOpen=hold;const result=events(await(await fetch(url,{method:'POST',signal:AbortSignal.timeout(3000)})).text());await settled;return result;};
        for (const [tail,hold] of [[r02Done.trimEnd(),false],[r02Done,true]] as const) {
            const bad=await run(r02Pending+tail,hold);
            assert.equal(bad.filter(e=>e.type==='error').length,1);
            assert.ok(!bad.some(e=>e.type==='message_stop' || e.delta?.stop_reason || e.content_block?.type==='tool_use'));
            assert.deepEqual([executions,scheduled],[0,0]);
            assert.equal(outcomes.at(-1)?.code,'unconfirmed_tool_completion');assert.equal(outcomes.at(-1)?.retryable,false);
        }
        const cutoff=await run(r02Pending+r02Truncated+r02Done);
        assert.equal(cutoff.at(-2).delta.stop_reason,'max_tokens');assert.deepEqual([executions,scheduled],[0,0]);
        const ok=await run(r02Pending+r02Completed+r02Completed+r02Done);
        assert.equal(ok.filter(e=>e.type==='message_stop').length,1);assert.deepEqual([executions,scheduled],[1,1]);
        const compatible=await run(frame({type:'response.output_text.delta',output_index:0,content_index:0,delta:'fixture'})+r02Done);
        assert.equal(compatible.at(-2).delta.stop_reason,'end_turn');assert.ok(!compatible.some(e=>e.type==='error'));
        assert.deepEqual([requests,outcomes.length,executions,scheduled],[5,5,1,1]);
        assert.deepEqual(usage,['error','error','completed','completed','completed']);
    } finally {await close(relay);await close(upstream);}
});

test('Responses cutoff beats a started tool; only explicit completion releases an intercepted tool', () => {
    for(const deferred of [false,true]) for(const status of ['incomplete','completed']) {
        const c=new Responses(undefined,'off',false,deferred?()=>true:undefined);
        const early=c.feed(frame({type:'response.output_item.added',output_index:0,item:{type:'function_call',call_id:'id',name:'fixture'}})
           +frame({type:'response.function_call_arguments.delta',output_index:0,delta:status==='completed'?'{}':'{'}));
        const out=events(early+c.feed(frame({type:`response.${status}`,response:{status,incomplete_details:{reason:'max_output_tokens'}}}))+c.end());
        assert.equal(out.at(-2).delta.stop_reason,status==='incomplete'?'max_tokens':'tool_use');
        assert.equal(out.filter(e=>e.content_block?.type==='tool_use').length,deferred&&status==='incomplete'?0:1);
        if(deferred) assert.doesNotMatch(early,/tool_use/);
    }
});
