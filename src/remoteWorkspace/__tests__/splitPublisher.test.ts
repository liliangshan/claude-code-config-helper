/** @file Synthetic service-level wire tests. No sockets, credentials or model calls outside this fixture. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { FILE_TOOL } from '../../fileAssistant/bridge';
import { digest } from '../../cloudStorage/config';
import type { FileDisplay } from '../../fileAssistant/results';
import type { ChatMessage } from '../../chat/protocol';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { FrameBudget } from '../frameBudget';
import { notifyTranscriptChange } from '../registry';
installVscodeStub({values:{}});
const {RemoteWorkspaceService} = require('../service') as typeof import('../service');
const client = require('../client') as typeof import('../client');
const turn = () => new Promise<void>(resolve=>setImmediate(resolve));
const reply = (id:string, text:string):ChatMessage=>({id,role:'assistant',pending:true,createdAt:1,segments:[{kind:'markdown',text}]});

async function fixture(t: TestContext, count = 1) {
    t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:100000});
    const workspace = require('vscode').workspace;
    workspace.isTrusted = true;
    const host = new RemoteWorkspaceService({workspaceState:{get:(_:string,f:unknown)=>f,update:async()=>{}},
        secrets:{get:async()=>undefined}} as never,{listProviders:()=>[]} as never);
    const service = host as any;
    // A random hex first character can match the end of a live numeric delta.
    // Keep the real prefix-redaction guard active without making scheduler checks probabilistic.
    const synthetic=()=> 'Z'+randomUUID();
    service.account = {base:'http://127.0.0.1/workspace/',token:synthetic(),expiresAt:Date.now()+3600000,computer:{id:'pc',credential:synthetic(),identityVersion:1}};
    const bindings = Array.from({length:count},(_,i)=>({cwd:'/fixture',workspacePath:'file:///fixture',chatArea:i?'parallel':'main',
        conversationId:i?'p'+i:'main',target:'target'+i,targetVersion:1}));
    const runtimes = bindings.map((b,i)=>({data:{cwd:b.cwd,conversationId:b.conversationId,cliSessionId:'s'+i,messages:[reply('a'+i,'start')]},
        remoteTarget:()=>b.target,remoteReady:()=>true,remoteWaitingApproval:()=>false,remoteBusy:()=>true,
        remoteToolNames:()=>[],sendRemote:()=>assert.fail('must not dispatch')}));
    service.bindings = bindings; service.ensure = async()=>{};
    service.bindingRuntime = (b:typeof bindings[number])=>runtimes[bindings.indexOf(b)];
    service.journal = {pending:()=>[],flush:async()=>{}};
    const frames: any[] = [];
    let socket: any, auto = false, fail = false;
    const emit = (frame:object) => socket.emit('message',Buffer.from(JSON.stringify(frame)));
    const ack = (f:any,extra:object={}) => emit({type:'records.saved',epoch:service.epoch,seq:f.seq,recordsVersion:1,
        computerId:f.computerId,workspacePath:f.workspacePath,chatArea:f.chatArea,conversationId:f.conversationId,
        target:f.target,targetVersion:f.targetVersion,...extra});
    t.mock.method(client,'remoteSocket',()=>{
        socket = Object.assign(new EventEmitter(),{readyState:1,bufferedAmount:0,send(raw:string){
            if (fail) {fail=false;throw Error('synthetic');}
            const frame=JSON.parse(raw);
            frames.push({...frame,at:Date.now(),size:Buffer.byteLength(raw)});
            if (auto && frame.recordsVersion===1) queueMicrotask(()=>ack(frame));
        },close(this:EventEmitter & {readyState:number}){this.readyState=3;this.emit('close');}});
        return socket;
    });
    await service.resumeConnection(service.account,service.generation,bindings);
    const tick = async(ms:number)=>{t.mock.timers.tick(ms); await turn(); await service.publishing; await turn();};
    const hello = async(splitRecordsV1:unknown=true,epoch='epoch')=>{
        emit({type:'hello',epoch,splitRecordsV1}); await service.publishing;await turn();
    };
    const snapshots = ()=>frames.filter(f=>f.type==='records.snapshot');
    const statuses = ()=>frames.filter(f=>f.type==='workspace.status');
    const change = (i:number,text:string,final=false)=>{
        const runtime = runtimes[i], message = runtime.data.messages[0];
        message.segments[0].text=text;message.pending=!final;
        notifyTranscriptChange(runtime as never, final?'final':'content');
    };
    t.after(async()=>{service.disconnect();await host.close();});
    return {service,runtimes,bindings,frames,emit,ack,tick,hello,snapshots,statuses,change,socket:()=>socket,
        auto:()=>{auto=true;},fail:()=>{fail=true;}};
}

test('manual queue read forces only its bound status before reply, even at an unchanged version',async t=>{
    const f=await fixture(t,2),binding=f.bindings[1];
    Object.assign(binding,{directoryBinding:true,queueGrant:randomUUID()});
    let wake=0,reads=0;
    Object.assign(f.runtimes[1],{
        remoteQueueReady:()=>true,remoteQueueVersion:()=>7,remoteRunID:()=> 'current-run-00001',
        receiveRemoteQueue:async (_:unknown,context:import('../../chatQueue/remote').RemoteQueueContext)=>{
            reads++;context.runAfterReply(()=>wake++);
            return {snapshot:{version:7,items:[]}};
        }
    });
    f.emit({type:'hello',epoch:'fixture',splitRecordsV1:true,remoteQueueV1:true,identityVersion:1,connectionId:'c'.repeat(48)});
    await f.service.publishing;await turn();
    const previous=f.statuses().find(s=>s.chatArea==='parallel');assert.ok(previous);
    const request=async(extra:object)=>{
        f.frames.length=0;
        f.emit({type:'queue.request',computerId:'pc',workspacePath:binding.workspacePath,chatArea:'parallel',conversationId:'p1',
            target:binding.target,targetVersion:1,epoch:'fixture',identityVersion:1,browserId:randomUUID(),requestId:randomUUID(),
            relayId:randomUUID(),deadline:Date.now()+10000,queue:{op:'read'},refreshStatus:true,...extra});
        await f.service.queueRequests;
    };
    await request({});
    assert.deepEqual(f.frames.map(x=>x.type),['workspace.status','queue.reply']);
    const [status,answer]=f.frames;
    assert.equal(status.chatArea,'parallel');assert.equal(status.conversationId,'p1');assert.ok(status.seq>previous.seq);
    assert.equal(status.isGenerating,true);assert.equal(status.runId,'current-run-00001');
    assert.equal(status.refreshStatus,true);assert.equal(previous.refreshStatus,undefined);
    assert.equal(status.queueVersion,answer.queue.snapshot.version);assert.equal(answer.code,'');assert.equal(wake,0);
    await request({targetVersion:2});assert.deepEqual(f.frames.map(x=>x.code),['STALE_TARGET']);
    await request({queue:{op:'pause',queueId:'a'.repeat(64),queueVersion:7}});
    assert.deepEqual(f.frames.map(x=>x.code),['INVALID_REQUEST']);assert.equal(reads,1);
    await request({refreshStatus:undefined});assert.deepEqual(f.frames.map(x=>x.type),['queue.reply']);
    assert.equal(reads,2);
});

test('strict boolean negotiation, old controller projection and clean reconnect to an old controller',async t=>{
    const f = await fixture(t);
    f.runtimes[0].data.messages.unshift({role:'user',id:'U',text:'sent',segments:[],createdAt:1});
    for (const marker of [false,1,'true',null]) {
        f.frames.length=0; await f.hello(marker);
        assert.deepEqual(f.frames.map(r=>r.type),['workspace.status','records.snapshot']);
        assert.deepEqual(f.snapshots()[0].records.map((r:any)=>r.id),['U']);
        assert.ok(f.frames.every(r=>!('splitRecordsV1' in r || 'recordsVersion' in r || 'legacyHead' in r)));
    }
    await f.hello(true,'new');const sent=f.snapshots().at(-1);
    assert.equal(f.statuses().at(-1).splitRecordsV1,true);assert.equal(sent.recordsVersion,1);
    assert.equal(sent.records[1].live,true);assert.equal(sent.sessionId,'s0');
    f.socket().close(); await f.tick(7100);f.frames.length=0;await f.hello(false,'old');
    assert.ok(!f.snapshots()[0].recordsVersion && !f.statuses()[0].splitRecordsV1);
    assert.equal(f.snapshots()[0].records.length,1);
    await f.tick(12000);assert.equal(f.snapshots().length,1);
});

for(const split of [true,false]) test(`D07 split=${split}: negotiation, two frames, exact ACK, changed URL, expiry and withdrawal`,async t=>{
    const f=await fixture(t,2);
    const entry=require('../../cloudStorage/entry') as typeof import('../../cloudStorage/entry');
    const {fileRemoteOwner}=require('../../fileAssistant/host') as typeof import('../../fileAssistant/host');
    const runtime=f.runtimes[0];
    Object.assign(f.bindings[0],{directoryBinding:true,queueGrant:randomUUID()});
    const sid='s0',call=randomUUID(),grant=digest([randomUUID()]);
    const message=runtime.data.messages[0];
    message.segments=[{kind:'tool',id:call,responseCallId:call,requestId:'req',tool:{name:FILE_TOOL,status:'success'}}];
    const display:FileDisplay={messageId:message.id,segmentId:call,requestId:'req',id:'file-result-'+randomUUID(),createdAt:Date.now(),
        fileResult:{version:1,name:'sample.txt',size:12,mime:'text/plain',access:'signed',expiresAt:Date.now()+600000,status:'ready',
            url:'https://storage.example.org/sample.txt?fixture='+randomUUID()+'%2F+&value=1'}};
    let enabled=true,change=()=>{},readCount=0;
    const confirmed:string[][]=[];
    const ledger={refresh:()=>{},disconnect:()=>{},watch:(listener:()=>void)=>{change=listener;return ()=>{change=()=>{};};},
        channel:async()=>enabled ? grant : undefined,
        list:async(r:unknown,area:string,places:unknown[],live:()=>boolean,stamp:string)=>{
            assert.ok(r===runtime && area==='main' && places.length===1 && stamp===grant && live());readCount++;
            return {current:live,rows:[display]};
        },synced:async(r:unknown,area:string,stamp:string,ids:string[],live:()=>boolean)=>{
            assert.ok(r===runtime && area==='main' && stamp===grant && live());confirmed.push(ids);
        }};
    t.mock.method(entry,'fileResults',()=>ledger as any);
    const links=()=>f.frames.filter(v=>v.type==='records.fileLinks');
    const main=()=>f.snapshots().filter(v=>v.chatArea==='main');
    const connect=async(marker:unknown)=>{
        f.emit({type:'hello',splitRecordsV1:split,fileResultV1:marker,epoch:randomUUID()});
        await f.service.publishing;await f.tick(500);
    };
    await connect('true');assert.equal(readCount,0);assert.equal(fileRemoteOwner(runtime as never),undefined);
    assert.ok(!JSON.stringify(f.frames).includes('fileResult'));f.frames.length=0;
    await connect(true);assert.ok(fileRemoteOwner(runtime as never));
    const status=f.statuses()[0],first=main()[0];
    assert.ok(status.fileResultV1 && status.fileGrant===grant && status.epoch===first.epoch && status.seq<first.seq);
    assert.equal(first.recordsVersion,split?1:undefined);assert.equal(first.fileGrant,grant);
    assert.deepEqual(first.records.map((r:any)=>r.role),['tool','assistant']);
    assert.equal(first.records[1].id,display.id);assert.ok(first.records[1].fileResult.linkRef && !first.records[1].fileResult.url);
    assert.equal(links().length,1);assert.ok(links()[0].fileLinks[0].url===display.fileResult.url);
    assert.equal(links()[0].seq,first.seq);assert.ok(!links()[0].records);
    assert.ok(!JSON.stringify(f.frames.filter(v=>v.type!=='records.fileLinks')).includes('storage.example.org'));
    assert.ok(f.frames.filter(r=>r.chatArea==='parallel').every(v=>!v.fileGrant && !v.fileResultV1));
    const ack=(frame:any,delta:object={})=>f.ack(frame,{fileGrant:grant,fileResultV1:true,sessionId:sid,recordsVersion:split?1:0,...delta});
    for (const bad of [{fileResultV1:false},{fileGrant:'wrong'},{sessionId:'new'},{seq:0},{epoch:'old'},{recordsVersion:split?0:1}]) ack(first,bad);
    f.ack(first);await f.tick(1001);assert.equal(confirmed.length,0);
    ack(first);ack(first);await turn();assert.deepEqual(confirmed,[[display.id]]);
    const original=display.fileResult.url!;change();await f.service.publishing;await f.tick(1200);
    assert.equal(main().length,1);
    display.fileResult.url=original+'&next=1';change();await f.service.publishing;await f.tick(1001);
    const renewed=main().at(-1);assert.ok(renewed.seq>first.seq);
    assert.notEqual(renewed.records[1].fileResult.linkRef,first.records[1].fileResult.linkRef);
    assert.ok(links().at(-1).fileLinks[0].url===display.fileResult.url);
    ack(renewed);delete display.fileResult.url;display.fileResult.status='expired';change();await f.service.publishing;await f.tick(1100);
    const expired=main().at(-1);assert.equal(expired.records[1].fileResult.status,'expired');assert.equal(links().length,2);
    const count=confirmed.length;
    enabled=false;change();await f.service.publishing;await f.tick(1100);ack(expired);await turn();assert.equal(confirmed.length,count);
    assert.ok(!main().at(-1).fileGrant && main().at(-1).records.every((v:any)=>!v.fileResult));
    assert.ok(f.frames.every(v=>v.size<=256*1024));
});

test('slow ACK, 100 invalidations and a final update: one flight, latest only, no extra status',async t=>{
    const f=await fixture(t); await f.hello();
    const first=f.snapshots()[0];
    for(let n=0;n<100;n++) f.change(0,'step'+n);
    for(const wrong of [{epoch:'old'},{seq:99},{targetVersion:2},{target:'stale'},{conversationId:'other'},
        {workspacePath:'other'},{computerId:'b'},{recordsVersion:2}]) f.ack(first,wrong);
    await f.tick(1100);assert.equal(f.snapshots().length,1);
    f.ack(first);await f.tick(1);
    const last=f.snapshots()[1];assert.equal(last.records[0].text,'step99');
    assert.equal(last.records[0].id,first.records[0].id);assert.equal(f.statuses().length,1);
    f.ack(first,{type:'error',code:'INVALID_RECORD'}); f.change(0,'last',true);await f.tick(1);
    assert.equal(f.snapshots().length,2); f.ack(last);await f.tick(1);
    const final=f.snapshots()[2]; assert.equal(final.records[0].text,'last'); assert.equal(final.records[0].live,undefined);
    f.ack(final); await f.tick(1500);assert.equal(f.snapshots().length,3);assert.equal(f.statuses().length,1);
    await f.tick(60000);assert.equal(f.statuses().length,2);assert.equal(f.snapshots().length,3);
});

test('a negative commit and a lost ACK retry an otherwise quiet terminal snapshot without replay',async t=>{
    const f=await fixture(t);await f.hello();f.ack(f.snapshots()[0]);
    f.change(0,'final',true);await f.tick(5);
    const final=f.snapshots()[1];f.ack(final,{type:'error',code:'INTERNAL_ERROR'});
    await f.tick(999);assert.equal(f.snapshots().length,2);
    await f.tick(1);const retry=f.snapshots()[2];
    assert.deepEqual(retry.records,final.records);assert.ok(retry.seq>final.seq);
    f.ack(final);await f.tick(8000);await f.tick(1999);assert.equal(f.snapshots().length,3);
    await f.tick(1);const retried=f.snapshots()[3];assert.deepEqual(retried.records,final.records);
    f.ack(retried);await f.tick(30000);assert.equal(f.snapshots().length,4);
    assert.ok(f.frames.every(frame=>['records.snapshot','workspace.status'].includes(frame.type)));
});

test('only the rejected binding withdraws, replacing it first with legacy; conflicts do not retry on content',async t=>{
    const f=await fixture(t,2);await f.hello(); await f.tick(410);
    const [a,b]=f.snapshots();f.ack(b);f.ack(a,{type:'error',code:'INVALID_RECORD'});
    await f.service.publishing;await f.tick(5);
    const main=f.frames.filter(r=>r.chatArea==='main');
    assert.deepEqual(main.map(r=>r.type),['workspace.status','records.snapshot','workspace.status','records.snapshot']);
    assert.equal(main[2].splitRecordsV1,undefined);assert.equal(main[3].recordsVersion,undefined);
    assert.deepEqual(main[3].records,[]);
    f.change(1,'other'); await f.tick(1100);
    const p=f.snapshots().at(-1);assert.equal(p.chatArea,'parallel');assert.equal(p.recordsVersion,1);
    f.ack(p,{type:'error',code:'RECEIVER_CONFLICT'});const n=f.snapshots().length;
    f.change(1,'late'); await f.tick(3500);assert.equal(f.snapshots().length,n);
    assert.ok(f.statuses().filter(s=>s.chatArea==='parallel').every(s=>s.splitRecordsV1));
});

test('a credential read racing a session switch, revocation or reconnect cannot publish stale rows',async t=>{
    const f=await fixture(t);await f.hello();f.ack(f.snapshots()[0]);
    let release!:(s:string[])=>void;
    const delay=async()=>new Promise<string[]>(resolve=>{release=resolve;});
    const original=f.service.projectionSecrets;f.service.projectionSecrets=delay;
    f.change(0,'obsolete');await f.tick(1100);
    f.runtimes[0].data.cliSessionId='next';f.runtimes[0].data.messages=[reply('new','replacement')];
    release([]);await turn();assert.equal(f.snapshots().length,1);
    f.service.projectionSecrets=original;await f.service.publish();
    assert.equal(f.snapshots()[1].sessionId,'next');assert.equal(f.snapshots()[1].records[0].text,'replacement');
    const before=f.snapshots()[1];f.socket().close();await f.tick(7100);
    await f.hello(true,'new');assert.equal(f.snapshots().length,3);
    const resumed=f.snapshots()[2];assert.deepEqual(resumed.records,before.records);
    f.ack(before,{epoch:'epoch'});f.change(0,'during');await f.tick(1100);assert.equal(f.snapshots().length,3);
    f.service.projectionSecrets=delay;f.ack(resumed);await f.tick(1);
    f.emit({...f.bindings[0],type:'workspace.revoked'});release([]);await turn();await f.tick(11000);
    assert.equal(f.snapshots().length,3);assert.equal(f.service.bindings.length,0);
});

for(const mode of ['pressure','throw'] as const) test(`${mode} does not advance a digest or lose the final update`,async t=>{
    const f=await fixture(t);await f.hello();f.ack(f.snapshots()[0]);
    if(mode==='pressure') f.socket().bufferedAmount=512*1024+1;else f.fail();
    f.change(0,'settled',true);await f.tick(5);assert.equal(f.snapshots().length,1);
    assert.ok(!f.service.epoch);await f.tick(7100);await f.hello(true,'fresh');
    const recovered=f.snapshots().at(-1);
    assert.equal(recovered.records[0].text,'settled');assert.ok(!recovered.records[0].live);
    f.ack(recovered);await f.tick(12000);assert.equal(f.snapshots().length,2);
});

test('an old socket never caches a refused or oversized frame, and a rejected fallback is not retried forever',async t=>{
    const f=await fixture(t);f.runtimes[0].data.messages[0].pending=false;
    await f.hello(false);assert.equal(f.service.sentSnapshots.size,1);
    const error={type:'error',...f.bindings[0],code:'INTERNAL_ERROR'};
    f.emit(error);assert.equal(f.service.sentSnapshots.size,0);
    await f.tick(1001);assert.equal(f.snapshots().length,2);
    f.emit({...error,code:'INVALID_RECORD'});await f.service.publish();await f.tick(61000);
    assert.equal(f.snapshots().length,2);assert.equal(f.service.sentSnapshots.size,0);
    const row=f.runtimes[0].data.messages[0];row.remoteCommandId='x'.repeat(256*1024);
    await f.service.publish();assert.equal(f.service.sentSnapshots.size,0);assert.equal(f.service.lastError,'TRANSCRIPT_TOO_LARGE');
    delete row.remoteCommandId;row.segments[0].text='replacement';await f.service.publish();
    assert.equal(f.snapshots().length,3);assert.equal(f.service.sentSnapshots.size,1);
});

test('local minimum-size failure withdraws just one route and never clears a previous good snapshot',async t=>{
    const f=await fixture(t,2);f.auto();await f.hello();await f.tick(500);
    f.runtimes[0].data.messages[0].remoteCommandId='v'.repeat(256*1024);
    f.change(0,'next',true);await f.tick(5);
    assert.equal(f.statuses().at(-1).chatArea,'main');assert.equal(f.statuses().at(-1).splitRecordsV1,undefined);
    assert.equal(f.statuses().filter(r=>r.chatArea==='parallel').length,1);
    assert.equal(f.snapshots().length,2);assert.equal(f.service.sentSnapshots.size,0);
    assert.equal(f.service.lastError,'TRANSCRIPT_TOO_LARGE');
    f.change(1,'ok',true);await f.tick(5);
    assert.equal(f.snapshots().at(-1).chatArea,'parallel');assert.equal(f.snapshots().at(-1).recordsVersion,1);
});

test('closing a socket withdraws without a split flag or a pending update racing the final status',async t=>{
    const f=await fixture(t);await f.hello();f.change(0,'later');
    const previous=f.snapshots().length;
    const close=f.service.close();await f.tick(55);await close;
    assert.equal(f.statuses().at(-1).ready,false);assert.equal(f.statuses().at(-1).splitRecordsV1,undefined);
    assert.equal(f.statuses().at(-1).sessionId,'s0');
    await f.tick(120000);assert.equal(f.snapshots().length,previous);
    assert.equal(f.service.split,undefined);
});

test('shared rolling login budget preserves capacity for terminal, status and control traffic',()=>{
    const login={token:randomUUID(),base:'http://127.0.0.1/workspace/'} as import('../client').Account;
    const a=FrameBudget.forSession(login);a.attach();
    const b=FrameBudget.forSession({...login});
    const now=Date.now();assert.equal(a,b);a.detach();
    const fill=(kind:Parameters<FrameBudget['take']>[0],n:number)=>{
        for(let i=0;i<n;i++) assert.ok((i%2?a:b).take(kind,now));
        assert.ok(!a.take(kind,now));
    };
    fill('legacy',180);fill('final',20);fill('status',18);fill('control',18);
    assert.equal(a.wait('snapshot',now+60000),500);assert.ok(b.take('snapshot',now+60500));
});

for (const count of [1,2,5]) test(`rolling traffic and fairness: ${count} active binding(s) over 130 virtual seconds`,async t=>{
    const f=await fixture(t,count);f.auto();await f.hello();
    let controls=0;
    for(let step=1;step<=2600;step++) {
        for(let i=0;i<count;i++) {
            f.change(i,`revision ${step}`);
            if(step%37===0) notifyTranscriptChange(f.runtimes[i] as never,'tool');
        }
        if (step%100===0) {
            assert.equal(f.service.send({type:'task.stopAck'}),'sent');controls++;
        }
        await f.tick(50);
    }
    const finished=Date.now();
    for(let i=0;i<count;i++) f.change(i,`final ${i}`,true);
    await f.tick(20);await f.tick(4000);
    const frames=f.frames, records=f.snapshots();
    let peak=0, maxGap=0;
    for(let i=0,left=0;i<frames.length;i++) {
        while(frames[left].at<=frames[i].at-60000) left++;
        peak=Math.max(peak,i-left+1);
    }
    for(const [i,b] of f.bindings.entries()) {
        const sent=records.filter(r=>r.conversationId===b.conversationId);
        assert.ok(sent.length>50);
        const final=sent.at(-1);assert.equal(final.records[0].text,`final ${i}`);assert.ok(!final.records[0].live);
        assert.ok(final.at-finished<1000);
        for (let j=1;j<sent.length-1;j++) {
            const gap=sent[j].at-sent[j-1].at;
            assert.ok(gap>=1000); maxGap=Math.max(maxGap,gap);
        }
    }
    assert.ok(peak<=236);assert.ok(maxGap<=2500);
    assert.equal(f.statuses().length,3*count);
    assert.equal(frames.filter(r=>r.type==='task.stopAck').length,controls);
    assert.ok(frames.every(f=>f.size<=256*1024));
    t.diagnostic(`bindings=${count} frames=${frames.length} records=${records.length} statuses=${f.statuses().length} max60s=${peak} gapMs=${maxGap}`);
});

test('status churn and receipt bursts still leave time for ordinary records and all terminal frames',async t=>{
    const f=await fixture(t,5);f.auto();await f.hello();
    let name='Read';
    for (const runtime of f.runtimes) runtime.remoteToolNames=()=>[name] as never;
    for(let n=1;n<=1300;n++) {
        for(let i=0;i<5;i++) f.change(i,`rev${n}`);
        if(n%31===1) {
            name=name==='Read'?'Edit':'Read';
            for(const runtime of f.runtimes) notifyTranscriptChange(runtime as never,'tool');
            assert.equal(f.service.send({type:'question.answered'}),'sent');
        }
        await f.tick(100);
    }
    const start=Date.now();
    for(let i=0;i<5;i++) f.change(i,`done${i}`,true);
    await f.tick(5);
    let gap=0,peak=0;
    for(const b of f.bindings) {
        const records=f.snapshots().filter(r=>r.conversationId===b.conversationId);
        assert.ok(records.length>20 && records.at(-1).at>=start && !records.at(-1).records[0].live);
        for(let j=1;j<records.length;j++) gap=Math.max(gap,records[j].at-records[j-1].at);
    }
    for(const frame of f.frames) peak=Math.max(peak,f.frames.filter(f=>f.at<=frame.at && f.at>frame.at-60000).length);
    t.diagnostic(`status burst: frames=${f.frames.length} max60s=${peak} gapMs=${gap}`);
    assert.ok(peak<=236 && gap<=10000);
});

test('selected generated images: cached text first, same-ID image later; discarded source cannot reappear',async t=>{
    const f=await fixture(t);f.auto();
    const uploads=require('../imageUpload') as typeof import('../imageUpload');
    const images=require('../imageRecords') as typeof import('../imageRecords');
    const waiting:Array<(s:{src:string;mimeType:string})=>void>=[];
    t.mock.method(uploads,'uploadRemoteImage',()=>new Promise<{src:string;mimeType:string}>(resolve=>waiting.push(resolve)));
    t.mock.method(images,'imageCompletion',(m:ChatMessage)=>m.id.startsWith('pic')?{
        text:'image',images:[{src:'data:image/png;base64,fixture',mimeType:'image/png'}]}:undefined);
    const runtime=f.runtimes[0];
    const pic = (id:string): ChatMessage=>({role:'user',id,createdAt:1,text:'fixture',segments:[]});
    runtime.data.messages=[pic('pic1'),...Array.from({length:26},(_,i):ChatMessage=>({id:'a'+i,role:'assistant',createdAt:1,
        segments:[{kind:'tool',id:'call',tool:{name:'Read',status:'success'}}]}))];
    await f.hello();assert.equal(waiting.length,1);
    const start=f.snapshots()[0].records[0];assert.equal(start.id,'pic1');assert.equal(start.images.length,0);
    const uploaded={src:'/workspace/api/v1/computers/pc/images/'+'a'.repeat(64)+'?chatArea=main',mimeType:'image/png'};
    waiting.shift()!(uploaded);await turn();await f.tick(1010);
    const done=f.snapshots()[1].records[0];assert.equal(done.id,start.id);assert.deepEqual(done.images,[uploaded]);
    runtime.data.messages.push(pic('pic2'));notifyTranscriptChange(runtime as never,'content');await f.tick(1100);
    assert.equal(waiting.length,1);
    runtime.data.messages.push(...Array.from({length:21},(_,i)=>pic('ordinary'+i)));
    notifyTranscriptChange(runtime as never,'content');waiting.shift()!(uploaded);await turn();await f.tick(1100);
    assert.equal(f.service.uploadedImages.size,1);assert.ok(!JSON.stringify(f.snapshots().at(-1)).includes('pic2'));
    assert.ok(!JSON.stringify(f.frames).includes('data:image/'));
});

function transcriptEvents(t: TestContext) {
    const {Logger}=require('../../logger') as typeof import('../../logger');
    const events: Record<string,unknown>[]=[];
    t.mock.method(Logger,'info',(name:string, value:Record<string,unknown>)=>{
        if(name==='remote-workspace.transcript') events.push(value);
    });
    return events;
}

test('image diagnostics correlate only matching ACKs, throttle by category and never log source data',async t=>{
    const f=await fixture(t), events=transcriptEvents(t);
    const {imageResultMessage}=require('../../imageTools/results') as typeof import('../../imageTools/results');
    const uploads=require('../imageUpload') as typeof import('../imageUpload');
    const uuid=randomUUID(), connectionId='a'.repeat(48);
    const picture=imageResultMessage({taskId:`20261219T110000000Z_${uuid}`,scopeId:'b'.repeat(64),
        version:1, operation:'generate',prompt:'PRIVATE_INPUT',status:'succeeded',size:'1x1',configRevision:1,model:'PRIVATE_MODEL',createdAt:1,
        images:[{id:uuid,relativePath:`images/${uuid}.png`,mimeType:'image/png',bytes:8,dataUrl:'data:image/png;base64,iVBORw0KGgo='}]},'en');
    const runtime=f.runtimes[0];runtime.data.messages=[picture];
    let attempt=0;
    t.mock.method(uploads,'uploadRemoteImage',async()=>{
        if(++attempt===1) throw Object.assign(Error('IMAGE_OUTPUT_UNAVAILABLE'),{statusCode:503,raw:'PRIVATE_RESPONSE'});
        return {src:'/workspace/api/v1/computers/pc/images/'+'a'.repeat(64)+'?chatArea=main',mimeType:'image/png'};
    });
    f.emit({type:'hello',splitRecordsV1:true,epoch:'PRIVATE_EPOCH',connectionId});
    await f.service.publishing;await f.tick(1);
    f.ack(f.snapshots()[0]);
    assert.ok(events.some(e=>e.event==='image.source' && e.inline===1));
    assert.ok(events.some(e=>e.event==='image.upload' && e.attempt===1 && e.outcome==='retry' && e.httpStatus===503));
    await f.tick(5100);await f.service.publish();await f.tick(1100);
    const image=f.snapshots().at(-1);
    assert.ok(events.some(e=>e.event==='image.upload' && e.attempt===2 && e.outcome==='uploaded'));
    assert.ok(events.some(e=>e.event==='snapshot.sent' && e.images===1 && e.frameBytes===image.size && e.seq===image.seq));
    assert.ok(events.some(e=>e.event==='snapshot.saved' && e.state==='image_summary'));
    f.ack(image,{epoch:'wrong'});assert.ok(!events.some(e=>e.event==='snapshot.saved' && e.seq===image.seq));
    f.ack(image);assert.equal(events.filter(e=>e.event==='snapshot.saved' && e.seq===image.seq).length,1);
    for(let i=0;i<4;i++) {
        runtime.data.messages.push({role:'user',createdAt:2+i,id:'PRIVATE_ID_'+i,segments:[],text:'PRIVATE_FOLLOWUP'});
        await f.service.publish();await f.tick(1100);f.ack(f.snapshots().at(-1));
    }
    assert.equal(events.filter(e=>e.event==='snapshot.sent' && e.images===1).length,1);
    assert.ok(events.every(e=>e.connectionId===connectionId && e.chatArea==='main'));
    assert.doesNotMatch(JSON.stringify(events),/PRIVATE|fixture|workspacePath|sessionId|image-result-|base64|iVBOR|\/images\//);
});

test('projection, ACK timeout and untrusted error codes have distinct bounded diagnostics',async t=>{
    const f=await fixture(t), events=transcriptEvents(t);
    await f.hello();const sent=f.snapshots()[0];
    f.ack(sent,{type:'error',code:'PRIVATE_SERVER_TEXT'});
    await f.tick(1000);await f.tick(8000);
    assert.ok(events.some(e=>e.event==='snapshot.rejected' && e.code==='OTHER'));
    assert.ok(events.some(e=>e.reason==='ack_timeout' && e.retryMs===2000));
    f.runtimes[0].data.messages[0].remoteCommandId='x'.repeat(256*1024);
    f.change(0,'PRIVATE_BODY',true);await f.tick(2000);await f.tick(1);
    assert.ok(events.some(e=>e.event==='snapshot.fallback' && e.reason==='over_budget' && e.code==='TRANSCRIPT_TOO_LARGE'));
    assert.ok(events.some(e=>e.event==='snapshot.unsent' && e.outcome==='oversize' && Number(e.frameBytes)>256*1024));
    assert.doesNotMatch(JSON.stringify(events),/PRIVATE|fixture|file:|xxxxx/);
});
