/** @file V02 offline acceptance matrix. Run after compile: node scripts/verify-relay-matrix.cjs. */
'use strict';
const http = require('node:http');
const {randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');

require('../out/chat/__tests__/testUtils/vscodeStub').installVscodeStub({values:{}});
const {createRelayRouter}=require('../out/relay/router');
const {Logger}=require('../out/logger');
const deadlines=require('../out/relay/upstreamTimeouts');
const adapters={Messages:require('../out/relay/anthropicProxy').AnthropicProxyAdapter,Chat:require('../out/relay/openaiChatProxy').OpenAIChatProxyAdapter,Responses:require('../out/relay/openaiResponsesProxy').OpenAIResponsesProxyAdapter};
const scenarios=['first-byte','json-idle','error-reset','stream-idle','client-first','late-usage','echo-error'];
const frame=obj=>'data: '+JSON.stringify(obj)+'\n\n';

/** Native initial and final frames; the last usage is emitted only after the client reads the first bytes. */
function frames(protocol){
    if(protocol==='Messages')return [frame({type:'message_start',message:{id:'m',type:'message',role:'assistant',model:'m',content:[],usage:{input_tokens:4}}}),frame({type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:7}})+frame({type:'message_stop'})];
    if(protocol==='Chat')return [frame({choices:[{index:0,delta:{content:'fixture'},finish_reason:null}]}),frame({choices:[{index:0,delta:{},finish_reason:'stop'}]})+frame({choices:[],usage:{prompt_tokens:4,completion_tokens:7}})+'data: [DONE]\n\n'];
    return [frame({type:'response.created',response:{id:'r',model:'m'}}),frame({type:'response.completed',response:{id:'r',model:'m',status:'completed',output:[],usage:{input_tokens:4,output_tokens:7}}})];
}
/** Open only an ephemeral loopback endpoint; no external transport or real account is used. */
async function listen(server){await new Promise((ok,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',ok);});return `http://127.0.0.1:${server.address().port}`;}
/** Release sockets, including those left waiting deliberately by the fake provider. */
async function close(server){if(!server.listening)return;await new Promise(ok=>{server.close(ok);server.closeAllConnections();});}
/** Independent client parser: HTTP EOF is not an Anthropic success event. Do not expose a parse error or raw wire. */
function terminalCounts(body,mime){
    const records=[];
    if(mime.includes('text/event-stream')){
        for(const event of body.split(/\r?\n\r?\n/)){const data=event.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');if(data)records.push(JSON.parse(data));}
    }else if(body)records.push(JSON.parse(body));
    return {errors:records.filter(x=>x.type==='error').length,stops:records.filter(x=>x.type==='message_stop').length};
}

/** Run one interleaving. Only counts, outcomes and boolean marker detections leave the fixture. */
async function measure(protocol,scenario){
    const marker='V02_'+randomUUID(), promptMarker='V02_'+randomUUID();
    const redFlag=text=>text.includes(marker)||text.includes(promptMarker);
    let logLeak=false, logCalls=0;const saved=new Map();
    for(const name of ['debug','info','warn','error']){saved.set(name,Logger[name]);Logger[name]=(...args)=>{logCalls++;logLeak ||=redFlag(JSON.stringify(args,(_,v)=>v instanceof Error?v.message:v));};}
    const usage=[], outcomes=[], timeouts=[];let hits=0, starts=0, ends=0, serverFinish=0,lateAttempts=0,upClosed=false,handlerThrew=false;
    let finishRoute;const finished=new Promise(ok=>{finishRoute=ok;});
    let upstreamResponse,client,timer;
    const [initial,last]=frames(protocol);
    const upstream=http.createServer((req,res)=>{
        hits++;req.resume();upstreamResponse=res;res.once('close',()=>{upClosed=true;});res.on('error',()=>{});
        if(scenario==='first-byte')return;
        if(scenario==='echo-error'){
            // Simulate a provider inadvertently quoting a known synthetic custom-header value in its error prose.
            res.writeHead(429,{'content-type':'application/json'});res.end(JSON.stringify({type:'error',error:{type:'rate_limit_error',message:'fixture '+marker}}));return;
        }
        if(scenario==='error-reset'||scenario==='json-idle'){
            res.writeHead(scenario==='error-reset'?503:200,{'content-type':'application/json','content-length':'2048'});
            res.write('{"error":');if(scenario==='error-reset')timer=setTimeout(()=>res.destroy(),60);return;
        }
        res.writeHead(200,{'content-type':'text/event-stream'});res.write(initial);
    });
    let relay;
    try{
        const baseUrl=await listen(upstream);
        const adapter=new adapters[protocol](undefined,undefined,r=>usage.push({id:r.context?.requestId,status:r.summary?.status,output:r.outputTokens}));
        const provider={id:'fixture',models:[],enabled:true,apiType:adapter.apiType,authMode:'none',customHeaders:[{key:'X-Fixture',value:marker}],baseUrl};
        const handler=createRelayRouter({configManager:{getProviderWithSecret:async()=>provider},adapters:[adapter],onUpstreamRequestStart:()=>starts++,onUpstreamRequestEnd:()=>{ends++;finishRoute();},onUpstreamRequestOutcome:r=>outcomes.push(r),onUpstreamTimeout:k=>timeouts.push(k)});
        relay=http.createServer((req,res)=>{res.once('finish',()=>serverFinish++);Promise.resolve(handler(req,res)).catch(()=>{handlerThrew=true;res.destroy();});});
        const addr=await listen(relay);let body='',mime='',status=0,ended=false,aborted=false,closed=false,deadline=false,acted=false,wireHeaders='';
        const observed=new Promise(ok=>{
            client=http.request(addr+'/v1/messages',{method:'POST',agent:false},res=>{
                status=res.statusCode;mime=String(res.headers['content-type']||'');wireHeaders=JSON.stringify(res.headers);
                res.setEncoding('utf8');res.on('data',s=>{body+=s;
                    if(acted)return;acted=true;
                    if(scenario==='late-usage'){lateAttempts++;timer=setTimeout(()=>upstreamResponse.end(last),25);}
                    if(scenario==='client-first')client.destroy();
                });
                res.once('end',()=>{ended=true;});res.on('error',()=>{});res.once('aborted',()=>{aborted=true;});res.once('close',()=>{closed=true;ok();});
            });
            client.on('error',()=>{});client.once('close',()=>{if(!status){closed=true;ok();}});
            client.end(JSON.stringify({model:'fixture/m',stream:!['echo-error','json-idle','error-reset'].includes(scenario),metadata:{session_id:'fixture-owner'},messages:[{role:'user',content:promptMarker}],max_tokens:16}));
        });
        let watchdog;
        try{await Promise.race([Promise.all([observed,finished]),new Promise(ok=>{watchdog=setTimeout(()=>{deadline=true;client.destroy();ok();},4500);})]);}finally{clearTimeout(watchdog);}
        // Try to send final usage after the downstream has already gone away. This is an attempt, not a delivered frame.
        if(scenario==='client-first' && upstreamResponse){lateAttempts++;upstreamResponse.end(last);}
        await delay(50);
        let counts;try{counts=terminalCounts(body,mime);}catch{counts={errors:0,stops:0,malformed:true};}
        const state=aborted?'aborted':ended?'end':closed?'closed':'open';
        const clientResult=scenario==='client-first'&&acted?'cancelled':counts.errors?'error':counts.stops?'success':'incomplete';
        const row={protocol,scenario,http:status,client:clientResult,transport:state,...counts,serverFinish,starts,ends,hits,usage:usage.map(r=>r.status),output:usage.map(r=>r.output??null),outcome:outcomes.map(r=>r.status),timeouts,lateAttempts,upClosed,logLeak,wireLeak:redFlag(body+wireHeaders),failures:[]};
        const check=(ok,label)=>{if(!ok)row.failures.push(label);};
        check(!deadline && closed && upClosed,'close');check(!handlerThrew,'handler');check(!counts.malformed,'wire-format');
        check(starts===1 && ends===1 && hits===1,'single-request');check(usage.length===1 && outcomes.length===1 && !!usage[0].id && usage[0].id===outcomes[0].context?.requestId,'single-settlement');
        check(!row.wireLeak && !logLeak,'redaction');
        if(scenario==='late-usage'){
            check(logCalls===0,'silent-success');
            check(ended && counts.stops===1 && counts.errors===0 && usage[0]?.status==='completed' && usage[0]?.output===7 && outcomes[0]?.status==='completed' && lateAttempts===1,'success-with-usage');
        }else{
            check(logCalls>0,'failure-diagnostics');
            check(counts.stops===0 && counts.errors<=1 && outcomes[0]?.status!=='completed','no-false-success');
            if(scenario==='client-first')check(acted && closed && !ended && lateAttempts===1 && usage[0]?.status==='aborted' && usage[0]?.output!==7 && outcomes[0]?.status==='aborted','cancel');
            else {
                check(ended && (scenario==='stream-idle' && protocol==='Messages' ? clientResult==='incomplete' || clientResult==='error' : clientResult==='error'),'failure-visible');
                const expected=scenario==='error-reset'?'aborted':scenario==='echo-error'?'error':'timeout';check(usage[0]?.status===expected,'usage-status');
            }
        }
        return row;
    }finally{clearTimeout(timer);client?.destroy();try{if(relay)await close(relay);await close(upstream);}finally{for(const [k,v] of saved)Logger[k]=v;}}
}

/** Shorten only the isolated runner's timeouts; emit all observations even when one acceptance check fails. */
async function main(){
    const oldFirst=deadlines.UPSTREAM_FIRST_BYTE_TIMEOUT_MS,oldIdle=deadlines.UPSTREAM_STREAM_IDLE_TIMEOUT_MS;
    let failed=0,completed=0;
    try{
        deadlines.UPSTREAM_FIRST_BYTE_TIMEOUT_MS=500;
        deadlines.UPSTREAM_STREAM_IDLE_TIMEOUT_MS=350;
        for(const protocol of Object.keys(adapters))for(const scenario of scenarios){
            try{const row=await measure(protocol,scenario);process.stdout.write(JSON.stringify(row)+'\n');completed++;if(row.failures.length)failed++;}
            catch{failed++;process.stdout.write(JSON.stringify({protocol,scenario,failures:['fixture-error']})+'\n');}
        }
    }finally{deadlines.UPSTREAM_FIRST_BYTE_TIMEOUT_MS=oldFirst;deadlines.UPSTREAM_STREAM_IDLE_TIMEOUT_MS=oldIdle;}
    process.stdout.write(JSON.stringify({observed:completed,failed,total:scenarios.length*Object.keys(adapters).length})+'\n');
    if(failed)process.exitCode=1;
}
if(require.main===module)main().catch(()=>{console.error('V02 verification runner failed');process.exitCode=1;});
