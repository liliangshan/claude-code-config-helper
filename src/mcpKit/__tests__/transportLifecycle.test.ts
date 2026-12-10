/** @file R26 offline transport regressions: only synthetic streams and an inert tool; no live relay. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { McpStdioServer } from '../stdioServer';
import { createHttpForwardingHost, createToolRelayHandler, BRIDGE_TIMEOUT_MS, MAX_RESPONSE_BYTES, MAX_BODY_BYTES } from '../httpBridge';
import { getEventListeners } from 'node:events';
import type { McpBridgeDescriptor } from '../registry';

const bridge: McpBridgeDescriptor<'noop'> = {serverName:'fixture',serverInfoName:'fixture',displayName:'Test',httpPath:'/fixture',relayPortEnv:'FIXTURE_PORT',entryModule:'unused',entryStarter:'unused',schemas:[{name:'noop',description:'inert',inputSchema:{type:'object',properties:{},required:[]}}],unavailableMessage:'Unavailable',bodyTooLargeMessage:'Too large'};
const turn=()=>new Promise<void>(r=>setImmediate(r));
const call=(id:number)=>({jsonrpc:'2.0',id,method:'tools/call',params:{name:'noop'}});
/** A private pair of streams. Record only synthetic protocol outcomes. */
function fixture(execute: (...args:any[])=>Promise<unknown> = async()=>({})) {
    const stdin=new PassThrough(), lines:any[]=[];
    const stdout={write:(text:string)=>{lines.push(JSON.parse(text));return true;}};
    const server=new McpStdioServer({descriptor:bridge,host:{execute},stdin,stdout:stdout as never});server.start();
    return {stdin,lines,server,send:(v:unknown)=>stdin.write(JSON.stringify(v)+'\n')};
}

test('R26 notification silence, ping, invalid envelope and parse errors are distinct', async()=>{
    let calls=0;const f=fixture(async()=>{calls++;return {};});
    try {
        for(const method of ['notifications/initialized','notifications/cancelled','notifications/unknown','ping']) f.send({jsonrpc:'2.0',method});
        f.send({jsonrpc:'2.0',method:'ping',id:0}); f.send({method:'ping',id:1});f.stdin.write('{\n');await turn();
        assert.deepEqual(f.lines.filter(x=>!x.error),[{jsonrpc:'2.0',id:0,result:{}}]);
        assert.deepEqual(f.lines.filter(x=>x.error).map(x=>x.error.code).sort((a:number,b:number)=>a-b),[-32700,-32600]);assert.equal(calls,0);
    } finally {f.server.dispose();}
});

test('R26 only normal EOF may dispatch one complete trailing JSON value',async()=>{
    for(const mode of ['end','truncated','close','dispose']) {
        let calls=0;const f=fixture(async()=>{calls++;return {};});
        const input=JSON.stringify(call(2));f.stdin.write(mode==='truncated'?input.slice(0,-1):input);
        if(mode==='dispose')f.server.dispose();else if(mode==='close')f.stdin.emit('close');else f.stdin.end();await turn();
        assert.equal(calls,mode==='end'?1:0,mode);assert.equal(f.lines.length,mode==='end'||mode==='truncated'?1:0,mode);
        if(mode==='truncated')assert.equal(f.lines[0].error.code,-32700);
        f.server.dispose();f.server.dispose();assert.equal(f.stdin.listenerCount('data'),0);assert.equal(f.stdin.listenerCount('end'),0);
    }
});

test('R26 oversized split line discards the entire frame, recovers on the next delimiter',async()=>{
    let calls=0;const f=fixture(async()=>{calls++;return {};});
    try {
        const body=JSON.stringify(call(3));f.stdin.write(' '.repeat(MAX_BODY_BYTES));f.stdin.write(body+'\n'+body+'\n');await turn();
        assert.equal(calls,1);assert.equal(f.lines.filter(x=>x.error).length,1);assert.equal(f.lines.filter(x=>!x.error).length,1);
    } finally {f.server.dispose();}
});

test('R26 exact stdio byte boundary preserves a split UTF-8 character',async()=>{
    let seen:unknown;const f=fixture(async(_name,args)=>{seen=args.label;return {};});
    try {
        const frame=Buffer.from(JSON.stringify({...call(7),params:{name:'noop',arguments:{label:'图'}}}));
        const split=frame.indexOf(Buffer.from('图'))+1;
        f.stdin.write(Buffer.alloc(MAX_BODY_BYTES-frame.length,32));f.stdin.write(frame.subarray(0,split));
        f.stdin.write(frame.subarray(split));f.stdin.end('\n');await turn();
        assert.equal(seen,'图');assert.deepEqual(f.lines.map(x=>x.id),[7]);
    } finally {f.server.dispose();}
});

test('R26 start and dispose are idempotent; cancellation suppresses late results for that ID only',async()=>{
    const releases:(()=>void)[]=[],signals:(AbortSignal|undefined)[]=[];
    const f=fixture(async(_name,_args,signal)=>{signals.push(signal);await new Promise<void>(r=>releases.push(r));return {};});
    try {
        f.server.start();f.send(call(1));f.send(call(2));await turn();assert.equal(releases.length,2);
        f.send({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:1}});await turn();
        assert.equal(signals[0]?.aborted,true);assert.equal(signals[1]?.aborted,false);
        releases.forEach(done=>done());await turn();assert.deepEqual(f.lines.map(x=>x.id),[2]);
        f.send(call(3));await turn();f.server.dispose();f.server.dispose();assert.equal(signals[2]?.aborted,true);
        releases[2]();f.send(call(4));await turn();assert.equal(releases.length,3);assert.deepEqual(f.lines.map(x=>x.id),[2]);
    } finally {f.server.dispose();releases.forEach(r=>r());}
});

/** Feed raw request events; late events must not re-settle the relay or admit an incomplete tool call. */
for (const mode of ['exact','over','aborted','close','error','timeout'] as const) test(`R26 incoming body: ${mode}`, async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const req=Object.assign(new EventEmitter(),{url:bridge.httpPath,method:'POST',destroy() {}});
    req.on('error',()=>{}); // Existing transport observer is not owned by the bridge.
    let executed=0,writes=0;
    const handle=createToolRelayHandler(bridge,()=>({execute:async()=>{executed++;return {};}}));
    const completion=handle(req as never,{setHeader(){},end(){writes++;}} as never);
    const body=Buffer.from('{"name":"noop"}');
    if(mode==='exact'||mode==='over') {
        req.emit('data',Buffer.alloc(MAX_BODY_BYTES-body.length+(mode==='over'?1:0),32));req.emit('data',body);req.emit('end');
    } else {
        req.emit('data',body.subarray(0,-1));
        if(mode==='timeout')t.mock.timers.tick(BRIDGE_TIMEOUT_MS);else req.emit(mode);
    }
    await completion;
    req.emit('data',body);req.emit('end');req.emit('close');t.mock.timers.tick(BRIDGE_TIMEOUT_MS);
    assert.equal(executed,mode==='exact'?1:0);assert.equal(writes,1);
    for(const event of ['data','end','close','aborted','error']) assert.equal(req.listenerCount(event),event==='error'?1:0);
});

/** Once a tool is admitted, a lost peer or host deadline must release the waiter without retrying the tool. */
for (const mode of ['close','timeout'] as const) test(`R26 in-flight relay: ${mode}`, async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const req=Object.assign(new PassThrough(),{url:bridge.httpPath,method:'POST'});
    let writes=0, calls=0, release!:()=>void, signal:AbortSignal|undefined;
    const res=Object.assign(new EventEmitter(),{destroyed:false,setHeader(){},end(){writes++;}});
    const handle=createToolRelayHandler(bridge,()=>({execute:async(_name,_args,s)=>{
        calls++; signal=s; await new Promise<void>(done=>{release=done;}); return {};
    }}));
    const pending=handle(req as never,res as never);req.end(JSON.stringify({name:'noop'}));await turn();
    assert.equal(calls,1);
    if(mode==='close'){res.destroyed=true;res.emit('close');}else t.mock.timers.tick(BRIDGE_TIMEOUT_MS);
    await pending;assert.equal(signal?.aborted,true);
    assert.equal(res.listenerCount('close')+res.listenerCount('error'),0);
    release();await turn();assert.equal(calls,1);assert.equal(writes,mode==='close'?0:1);
});

/** Exercise the client's response stream directly: no socket, external host, or real timer. */
for(const mode of ['exact','over','interrupted','cancel','timeout','invalid','pre-abort'] as const) test(`R26 forwarding response: ${mode}`,async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const external=new AbortController();let calls=0,received:AbortSignal|undefined, body:ReadableStream<Uint8Array>|undefined;
    let source!:ReadableStreamDefaultController<Uint8Array>;
    t.mock.method(globalThis,'fetch',async(_url:unknown,options:RequestInit)=>{
        calls++;received=options.signal!;
        body=new ReadableStream({start(c){source=c;}});
        // Implement fetch's documented abort behavior in the isolated substitute.
        received.addEventListener('abort',()=>{source.error(new Error('interrupted'));},{once:true});
        return new Response(body);
    });
    const host=createHttpForwardingHost(bridge,1);
    if(mode==='pre-abort') external.abort();
    const pending=host.execute('noop',{},external.signal);
    let settled=0;const result=pending.then(v=>{settled++;return {ok:true,value:v};},()=>{settled++;return {ok:false,value:undefined};});
    await turn();
    if(mode==='exact'||mode==='over') {
        const block=Buffer.alloc(1024*1024,32);source.enqueue(Buffer.from('{}'));
        for(let i=0;i<31;i++) source.enqueue(block);
        source.enqueue(block.subarray(mode==='exact'?2:1));source.close();
    } else if(mode==='invalid'){source.enqueue(Buffer.from('{'));source.close();}
    else if(mode==='interrupted')source.error(new Error('fixture closed'));
    else if(mode==='cancel') external.abort();
    else if(mode==='timeout')t.mock.timers.tick(BRIDGE_TIMEOUT_MS);
    const outcome=await result;assert.equal(outcome.ok,mode==='exact');
    if(mode==='exact') assert.deepEqual(outcome.value,{});
    assert.equal(calls,mode==='pre-abort'?0:1);assert.equal(MAX_RESPONSE_BYTES,32*1024*1024);
    assert.equal(body?.locked??false,false);assert.equal(getEventListeners(external.signal,'abort').length,0);
    t.mock.timers.tick(BRIDGE_TIMEOUT_MS);external.abort();await turn();assert.equal(settled,1);
    if(mode==='exact')assert.equal(received?.aborted,false);
});
