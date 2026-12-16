/** @file H02: main sidebar transport, synthetic JSONL only; no CLI, queue, UI tasks or network. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChatMessage, ExtensionToWebview, MainHistoryRequest, MainHistoryState } from '../../chat/protocol';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({ values: {} });
const runtime = require('../../runtime') as typeof import('../../runtime');
const sessions = require('../chatSession') as typeof import('../chatSession');
const lifecycle = require('../cliLifecycle') as typeof import('../cliLifecycle');
const { ChatViewHost } = require('../../chat/chatViewHost') as typeof import('../../chat/chatViewHost');
const { handleChatWebviewMessage } = require('../webviewMessages') as typeof import('../webviewMessages');
const { chatSessionState: live } = sessions;

function ids(start: number, end: number) { return Array.from({ length: end - start }, (_, i) => `m${i + start}`); }

async function fixture(t: TestContext, count = 1200, hot = 160) {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'main-window-'));
    const config = path.join(cwd, 'fixture');
    const sessionId = randomUUID();
    const dir = sessions.resolveClaudeProjectDir(cwd, config);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${sessionId}.jsonl`);
    const raw = ids(0, count).map((uuid, i) => JSON.stringify({ uuid, sessionId, type: i % 2 ? 'assistant' : 'user',
        timestamp: 123, message: { content: 'identical fixture' } })).join('\n');
    await fs.writeFile(file, raw);
    t.mock.method(lifecycle, 'getChatCliConfigService', () => ({ getConfig: () => ({ cwd, cliEnv: { CLAUDE_CONFIG_DIR: config } }) } as never));
    const parsed = await sessions.parseSessionJsonl(file);
    const rows = hot >= 160 ? parsed : parsed.slice(-hot);
    Object.assign(live, { messages: rows, cwd, sessionId, activeAssistantMessageId: undefined, remoteTargetEpoch: randomUUID() });
    sessions.configureChatSession({ getModelLabelForRoute: () => 'fixture' });
    const host = new ChatViewHost({} as import('vscode').ExtensionContext);
    const frames: ExtensionToWebview[] = [];
    function attach() {
        (host as any).target = { view: { show() {} }, webview: { postMessage: async ({ message }: {message: ExtensionToWebview}) => {
            frames.push(structuredClone(message)); return true;
        } } };
    }
    attach();
    runtime.setChatViewHost(host);
    t.after(async () => {
        runtime.setChatViewHost(undefined); host.dispose(); await sessions.flushPersistedChatSession();
        sessions.restorePersistedChatSession(); await fs.rm(cwd, { recursive: true, force: true });
    });
    const state = (): MainHistoryState => {
        for (const frame of frames.slice().reverse()) if ('mainHistory' in frame && frame.mainHistory) return frame.mainHistory;
        throw Error('Missing navigation state');
    };
    const request = (direction: 'older' | 'newer' | 'latest'): MainHistoryRequest => {
        const s = state();
        const common = { requestId: randomUUID(), generation: s.generation };
        if (direction === 'latest') return { type: 'mainHistory/latest', ...common };
        const pageId = s[direction]; assert.ok(pageId);
        return { type: `mainHistory/${direction}`, pageId, ...common };
    };
    const move = async (direction: 'older' | 'newer' | 'latest') => {
        const m = request(direction); await handleChatWebviewMessage(m);
        const frame = frames.at(-1);
        assert.ok(frame?.type === 'mainHistory/page' && frame.requestId === m.requestId);
        assert.equal(frame.direction, direction);
        assert.ok(frame.messages.length <= 100);
        return frame;
    };
    return { host, file, raw, rows, frames, attach, state, move, request, open: () => host.open(live.messages, '') };
}

// R04: the original local IDs are intentionally unrelated to the native UUIDs.
async function distinct(t:TestContext){
    const f=await fixture(t,320,80),binding=await import('../nativeHistoryBinding');
    const sid=live.sessionId!, rows=f.rows;
    const prefix=f.raw.split('\n').slice(0,240),records:any[]=[];
    let parent=JSON.parse(prefix.at(-1)!).uuid;
    const add=(type:string,message:unknown)=>{
        const r={type,uuid:randomUUID(),parentUuid:parent,sessionId:sid,timestamp:1,message};parent=r.uuid;records.push(r);return r;
    };
    const start=rows.map(m=>m.id);
    for(let i=0;i<80;i+=2){
        const user=rows[i],assistant=rows[i+1],turn=randomUUID(),id=randomUUID(),call=randomUUID(),second=randomUUID();
        // Use fresh objects: a native restore carries its own private range attestations.
        rows[i]={...user,id:'msg-'+randomUUID(),createdAt:1};
        rows[i+1]={...assistant,id:'msg-'+randomUUID(),createdAt:1,segments:[{kind:'markdown',responseMessageId:id,text:'sample'},
            {kind:'tool',responseMessageId:id,responseCallId:call,tool:{name:'Read',status:'success'}},
            {kind:'markdown',responseMessageId:second,text:'sample'}]};
        add('user',{content:'identical fixture'});binding.bindNativeSend(rows[i],rows[i+1],turn)();
        const parts=[add('assistant',{id,content:[{type:'text',text:'sample'}]}),
            add('assistant',{id,content:[{type:'tool_use',id:call,name:'Read',input:{}}]}),
            add('user',{content:[{type:'tool_result',tool_use_id:call,content:'synthetic'}]}),
            add('assistant',{id:second,content:[{type:'text',text:'sample'}]})];
        for(const r of parts)binding.observeNativeOutput(rows[i+1],turn,binding.nativeReceipt({...r,session_id:sid}));
        binding.observeNativeOutput(rows[i+1],turn,undefined,true);
    }
    assert.ok(rows.every(m=>!start.includes(m.id)));
    const write=async()=>fs.writeFile(f.file,[...prefix,...records.map(r=>JSON.stringify(r))].join('\n')+'\n');await write();
    const store=new Map<string,any>();
    runtime.setExtensionContext({workspaceState:{get:(k:string)=>store.get(k),update:async(k:string,v:unknown)=>{store.set(k,structuredClone(v));}}} as never);
    t.after(()=>runtime.setExtensionContext(undefined));
    await sessions.flushPersistedChatSession();sessions.restorePersistedChatSession();
    const cache=()=>store.get('claudeRouter.chat.session.v1');
    assert.equal(cache().nativeBindings.rows.length,40);
    assert.equal(live.messages.length,80);assert.ok(!JSON.stringify(cache().nativeBindings).includes('sample'));
    return {...f,records,write,cache};
}

test('R04: 80 cached local rows over 200 native records prepend exactly 20; tools and split replies stay local',async t=>{
    const f=await distinct(t),refs=live.messages.slice(),raw=await fs.readFile(f.file);
    await f.open();const [init,restore]=f.frames;
    assert.ok(init.type==='session/init' && init.messages.length===80);
    assert.ok(restore.type==='mainHistory/page' && restore.direction==='restore' && !restore.error);
    assert.deepEqual(restore.messages.map(m=>m.id),ids(220,240));assert.equal(f.frames.length,2);
    assert.deepEqual((await f.move('older')).messages.map(m=>m.id),ids(120,220));
    assert.deepEqual((await f.move('latest')).messages.map(m=>m.id),[...ids(220,240),...refs.map(r=>r.id)]);
    assert.ok(live.messages.every((r,i)=>r===refs[i]));assert.equal(live.messages[1].segments[1].tool?.status,'success');
    assert.ok(!JSON.stringify(f.frames).includes('nativeBindings'));
    await sessions.flushPersistedChatSession();assert.equal(f.cache().nativeBindings.rows.filter((e:any)=>e.span).length,80);
    sessions.restorePersistedChatSession();await f.open();assert.ok(!f.state().reload && f.state().older);
    assert.ok(raw.equals(await fs.readFile(f.file)));
});

for(const reason of ['removed','parent','branch','result','reuse','rewrite','replace','partial','foreign','hidden'] as const){
    test(`R04: ${reason} cannot certify the suffix`,async t=>{
        const f=await distinct(t),r=f.records;
        if(reason==='removed')r.shift();
        if(reason==='parent')r[6].parentUuid=randomUUID();
        if(reason==='branch')r[5].parentUuid=r[1].uuid;
        if(reason==='result')r[3].message.content[0].tool_use_id=randomUUID();
        if(reason==='reuse')r[6].message.id=r[1].message.id;
        if(reason==='foreign')r[5].sessionId=randomUUID();
        if(reason==='hidden')r.push({type:'user',uuid:randomUUID(),sessionId:live.sessionId,isMeta:true,message:{content:'sample'}});
        if(reason==='partial'){live.messages.at(-1)!.pending=true;live.activeAssistantMessageId=live.messages.at(-1)!.id;}
        if(reason==='rewrite'||reason==='replace'){
            await f.open();await sessions.flushPersistedChatSession();sessions.restorePersistedChatSession();
            if(reason==='rewrite')r[1].message.content[0].text='edited';else await fs.rename(f.file,f.file+'.old');
        }
        await f.write();const before=structuredClone(live);await f.open();const last=f.frames.at(-1);
        assert.ok(last?.type==='mainHistory/page' && !last.messages.length && f.state().native && !f.state().older);
        assert.deepEqual(live,before);
    });
}

test('R04: skip local notices without allocating fake records; image notification uses its own task identity',async t=>{
    const f=await distinct(t);
    const taskId='20261201T120000000Z_00000000-0000-4000-8000-000000000001';
    const text='[image-generation-result]\n'+JSON.stringify({taskId,scopeId:'a'.repeat(64),operation:'generate',status:'failed',model:'fixture',size:'1024x1024',images:[]});
    f.records.push({type:'user',sessionId:live.sessionId,uuid:randomUUID(),message:{content:text}});await f.write();
    live.messages.splice(0,2);
    live.messages.splice(10,0,{id:randomUUID(),role:'system',segments:[],createdAt:1});
    live.messages.push({id:'image-result-'+taskId,role:'user',segments:[],createdAt:1});
    await f.open();const page=f.frames.at(-1);assert.ok(page?.type==='mainHistory/page' && !page.error);
    assert.equal(page.messages.length,20);assert.ok(!f.state().resendIds.includes('image-result-'+taskId));
});

test('R04: late native tail can rejoin after a read-only visit, without appending a stale prefix',async t=>{
    const f=await distinct(t),end=f.records.pop();await f.write();await f.open();
    const s=f.state();assert.ok(s.native && !s.older);
    await handleChatWebviewMessage({type:'mainHistory/native',pageId:s.native,generation:s.generation,requestId:randomUUID()});
    assert.ok(f.state().readOnly);const active=live.messages.at(-1);
    await fs.appendFile(f.file,JSON.stringify(end)+'\n');
    const back=await f.move('latest');assert.equal(back.messages.length,100);
    assert.deepEqual(back.messages.slice(0,20).map(m=>m.id),ids(220,240));assert.equal(live.messages.at(-1),active);
    assert.ok(!back.mainHistory.readOnly && !back.mainHistory.native && back.mainHistory.older);
});

test('R04: missing final cached UUID is not a successful alignment with its predecessor',async t=>{
    const f=await fixture(t,501,80);
    await fs.writeFile(f.file,f.raw.split('\n').slice(0,-1).join('\n'));
    await f.open();const last=f.frames.at(-1);
    assert.ok(last?.type==='mainHistory/page' && last.messages.length===0 && last.mainHistory.native);
    assert.equal(live.messages.at(-1)?.id,'m500');
});

test('R04: damaged boundary refuses automatic joining but permits independent browsing',async t=>{
    const f=await distinct(t);await fs.appendFile(f.file,'{"type":"assistant"');await f.open();
    const s=f.state();assert.ok(s.native && !s.older);
    await handleChatWebviewMessage({type:'mainHistory/native',pageId:s.native,generation:s.generation,requestId:randomUUID()});
    assert.ok(f.state().readOnly);assert.equal(live.messages.length,80);
});

test('R04: detached native navigation is reversible, rejects stale cursors and never redirects a live patch',async t=>{
    const f=await fixture(t,501,80);f.rows.forEach(row=>row.id='msg-'+randomUUID());
    const original=live.messages,active=original.at(-1)!;active.pending=true;live.activeAssistantMessageId=active.id;
    const pointer=[live.cwd,live.sessionId,live.remoteTargetEpoch];await f.open();
    for(let cycle=0;cycle<2;cycle++){
        const s=f.state();assert.ok(s.native && s.reload);
        const request={type:'mainHistory/native' as const,pageId:s.native,generation:s.generation,requestId:randomUUID()};
        const before=f.frames.length;await handleChatWebviewMessage({...request,path:'ignored'} as MainHistoryRequest);
        assert.equal(f.frames.length,before);await handleChatWebviewMessage(request);
        const page=f.frames.at(-1);assert.ok(page?.type==='mainHistory/page' && page.mainHistory.readOnly);
        assert.deepEqual(page.messages.map(m=>m.id),ids(401,501));assert.deepEqual(f.state().resendIds,[]);
        assert.ok(!f.host.canResend(original[1].id,s.generation));
        const after=f.frames.length;await handleChatWebviewMessage(request);
        await handleChatWebviewMessage({type:'user/resend',generation:s.generation,id:original[1].id});
        await handleChatWebviewMessage({type:'queue/submit',viewGeneration:s.generation,submissionId:randomUUID(),queueId:randomUUID(),text:'sample',draftRevision:1});
        await sessions.appendAssistantSegments([{kind:'markdown',text:'delta'}],false);assert.equal(f.frames.length,after);
        assert.deepEqual((await f.move('older')).messages.map(m=>m.id),ids(301,401));
        assert.deepEqual((await f.move('newer')).messages.map(m=>m.id),ids(401,501));
        const returned=await f.move('latest');assert.ok(!returned.mainHistory.readOnly && returned.mainHistory.native);
        assert.deepEqual(returned.messages,original);assert.equal(live.messages,original);assert.equal(original.at(-1),active);
        assert.deepEqual([live.cwd,live.sessionId,live.remoteTargetEpoch],pointer);
    }
    assert.equal(active.segments.length,3);assert.equal(live.activeAssistantMessageId,active.id);
    sessions.truncateMainSession(0);await f.host.postMessage({type:'messages/truncate',fromId:original[0].id,fromIndex:0});
    assert.ok(!f.state().native && !f.state().older);assert.equal((await f.move('latest')).messages.length,0);
    assert.equal(await fs.readFile(f.file,'utf8'),f.raw);
});

/** R05: observe positional reads at the real handle, including the append verification bytes. */
function trackHistoryIO(t:TestContext,file:string){
    const io=require('node:fs/promises') as typeof fs;
    const open=io.open.bind(io),ranges:number[][]=[];
    let opened=0,closed=0,peak=0,bytes=0;
    t.mock.method(io,'open',async(...args:Parameters<typeof io.open>)=>{
        const h=await open(...args);if(args[0]!==file)return h;
        assert.equal(args[1],'r');opened++;peak=Math.max(peak,opened-closed);
        const read=h.read.bind(h),close=h.close.bind(h);
        h.readFile=async()=>{throw Error('whole transcript read');};
        h.close=async()=>{await close();closed++;};
        h.read=(async(buf:Buffer,off:number,len:number,at:number)=>{
            assert.ok(len<=65536 && at>=0);
            const result=await read(buf,off,len,at),end=at+result.bytesRead;
            bytes+=result.bytesRead;
            const last=ranges.at(-1);
            if(last?.[1]===at)last[1]=end;
            else if(last?.[0]===end)last[0]=at;
            else ranges.push([at,end]);
            return result;
        }) as typeof h.read;
        return h;
    });
    return {sample:()=>({opened,closed,peak,bytes}),ranges};
}

async function grow(f:Awaited<ReturnType<typeof fixture>>,count:number,start=1200,publish=true){
    const lines:string[]=[];
    for(let i=start;i<start+count;i++){
        const role=i%2?'assistant':'user',id=`m${i}`;
        lines.push(JSON.stringify({uuid:id,sessionId:live.sessionId,type:role,timestamp:123,message:{content:'identical fixture'}}));
        const message:ChatMessage={id,role,createdAt:123,segments:[{kind:'text',text:'fixture'}]};
        sessions.pushLiveChatMessage(message);await f.host.postMessage({type:'message/append',message});
    }
    const suffix=lines.length?'\n'+lines.join('\n'):'';
    if(suffix && publish)await fs.appendFile(f.file,suffix);
    return suffix;
}

async function fullWindow(t:TestContext){
    const f=await fixture(t); await f.open();
    for(let i=0;i<4;i++)await f.move('older');
    const {generation,revision}=f.state();assert.ok(revision);
    const history=(f.host as any).history;
    const report=(sequence:number,following:boolean,anchorId:string,rev=revision,rejectedRevision?:number)=>
        handleChatWebviewMessage({type:'mainHistory/viewport',sequence,following,anchorId,generation,revision:rev,rejectedRevision,
            contentRevision:following ? f.state().contentRevision : undefined});
    assert.deepEqual(history.screen.ids,ids(700,1200));
    return {...f,report,history,revision,generation};
}

test('R09: without feedback a full legacy window never evicts the first row',async t=>{
    const f=await fullWindow(t);
    await grow(f,166);
    assert.ok(!f.frames.some(m=>m.type==='message/append'));
    assert.deepEqual(f.history.screen.ids,ids(700,1200));
    assert.ok(f.state().unseen && f.state().newer);
    assert.equal(f.frames.filter(m=>m.type==='mainHistory/state').length,1);
    assert.deepEqual((await f.move('newer')).messages.map(m=>m.id),ids(1200,1300));
});

test('R09: ignore foreign, stale, forged and reversed viewport reports; actual reading freezes a short window too',async t=>{
    const f=await fullWindow(t);
    await f.report(3,false,'m700');
    await f.report(2,true,'m1197');await f.report(3,true,'m1197');
    await f.report(4,true,'m699');await f.report(5,true,'m1197',f.revision+1);
    const valid={type:'mainHistory/viewport' as const,sequence:6,following:true,anchorId:'m1197',generation:f.generation,revision:f.revision};
    for(const extra of [{generation:randomUUID()},{sequence:0.1},{sequence:NaN},{following:1},{offset:12},{anchorId:undefined}]){
        await handleChatWebviewMessage({...valid,...extra} as typeof valid);
    }
    assert.equal(f.history.sequence,3);assert.equal(f.history.following,false);
    await grow(f,1);assert.equal(f.frames.at(-1)?.type,'mainHistory/state');
    const latest=await f.move('latest');await f.report(7,false,'m1101',latest.mainHistory.revision);
    await grow(f,1,1201);assert.equal(f.history.screen.ids.length,100);
    assert.ok(f.state().newer && f.state().unseen);
});

test('R09: one in-flight offer; nack leaves the whole source intact, late ack cannot accept a second change',async t=>{
    const f=await fullWindow(t);
    await f.report(1,true,'m1197');await grow(f,166);
    const frames=f.frames.filter(m=>m.type==='message/append');assert.equal(frames.length,1);
    const [offer]=frames;assert.ok(offer.type==='message/append' && offer.nextRevision);
    assert.deepEqual(offer.dropIds,['m700']);assert.equal(offer.baseRevision,f.revision);
    assert.deepEqual(f.history.screen.ids,ids(700,1200));
    await f.report(2,false,'m700',f.revision,offer.nextRevision);
    assert.equal(f.history.proposal,undefined);assert.ok(f.state().unseen);
    const page=await f.move('newer');assert.ok(page.nextRevision && page.nextRevision>offer.nextRevision);
    assert.deepEqual(page.dropIds,ids(700,800));
    await f.report(3,true,'m1199',offer.nextRevision);
    assert.deepEqual(f.history.screen.ids,ids(700,1200));
    await f.report(4,false,'m1100',page.nextRevision);
    assert.deepEqual(f.history.screen.ids,ids(800,1300));
    const last=await f.move('newer');assert.ok(last.nextRevision);
    await f.report(5,false,'m1250',last.nextRevision);
    assert.deepEqual(f.history.screen.ids,ids(866,1366));
    assert.ok(f.state().unseen && !f.state().newer);
    await f.report(6,true,'m1360',last.nextRevision);assert.ok(!f.state().unseen);
});

test('R09: wrong-edge rejection preserves the old page handle without manufacturing unread',async t=>{
    const f=await fullWindow(t);await f.report(1,false,'m1195');
    const older=f.state().older,offer=await f.move('older');assert.ok(offer.nextRevision);
    await f.report(2,false,'m1195',f.revision,offer.nextRevision);
    assert.equal(f.state().older,older);assert.ok(!f.state().unseen && !f.state().newer);
    const retry=await f.move('older');assert.ok(retry.nextRevision);
    await f.report(3,false,'m700',retry.nextRevision);
    assert.deepEqual(f.history.screen.ids,ids(600,1100));assert.ok(f.state().newer && !f.state().unseen);
    const latest=await f.move('latest');assert.equal(latest.messages.length,100);
    await f.report(4,true,'m1099',retry.nextRevision);
    assert.equal(f.history.screen.revision,latest.mainHistory.revision);
});

function todo(status:'in_progress'|'completed'|'clear', id='native'):ChatMessage['segments'][number] {
    return {id,kind:'tool',tool:{name:'TodoWrite',status:'success',input:{todos:status==='clear'?[]:
        [{status,content:'fixture',activeForm:'working',other:'private-field'}],extra:'private-field'}}};
}

async function hiddenReply(t:TestContext, empty=false) {
    const f=await fixture(t);
    const active=f.rows.at(-1)!;
    active.segments=empty ? [] : [todo('in_progress')];
    active.pending=true;live.activeAssistantMessageId=active.id;
    await f.open();
    const initial=f.state();
    for(let i=0;i<5;i++)await f.move('older');
    assert.ok(!f.state().unseen && f.state().newer && !f.state().nativeTodo);
    const marker=f.frames.length;
    let sequence=0;
    const ack=(s:MainHistoryState,following:boolean,contentRevision=s.contentRevision)=>handleChatWebviewMessage({
        type:'mainHistory/viewport',generation:s.generation,revision:s.revision!,sequence:++sequence,
        anchorId:active.id,following,contentRevision});
    return {...f,active,initial,ack,updates:()=>f.frames.slice(marker)};
}

test('R10: hidden deltas coalesce to one body-free notice, then a confirmed tail clears it',async t=>{
    const f=await hiddenReply(t);
    assert.equal(f.initial.nativeTodo?.items[0].status,'in_progress');
    for(let i=0;i<40;i++)await sessions.appendAssistantSegments([{kind:'markdown',id:'live',text:`fixture-${i}`}],false);
    await sessions.appendAssistantSegments([todo('completed')],false);
    await sessions.finishActiveAssistantMessage();
    const frames=f.updates();assert.equal(frames.length,1);
    const first=frames[0];assert.ok(first.type==='mainHistory/state' && first.mainHistory.unseen);
    assert.ok(!first.mainHistory.nativeTodo && first.mainHistory.contentRevision===undefined);
    assert.ok(!/fixture|private-field|segments|messages/.test(JSON.stringify(first)));
    const latest=await f.move('latest'), state=latest.mainHistory;
    assert.equal(state.contentRevision,42);assert.ok(state.unseen);
    assert.equal(state.nativeTodo?.items[0].status,'completed');
    assert.deepEqual(Object.keys(state.nativeTodo!.items[0]).sort(),['activeForm','content','status']);
    assert.equal(latest.messages.at(-1)!.segments.filter(s=>s.id==='live').length,1);
    await f.ack(state,false);await f.ack(state,true,43);await f.ack(state,true,1);
    assert.ok(f.state().unseen);
    await f.ack(state,true);assert.ok(!f.state().unseen);assert.equal(f.state().readRevision,42);
});

test('R10: pure accounting, diagnostic, blank, duplicate, detached and stale input are silent',async t=>{
    const f=await hiddenReply(t);
    await sessions.appendAssistantSegments([{kind:'usage',usage:{outputTokens:1}}, {kind:'error',text:'diagnostic'},
        {kind:'text',text:' '},todo('in_progress')],false);
    await f.host.postMessage({type:'message/patch',id:f.active.id,segments:[todo('completed')]});
    await f.host.postMessage({type:'message/patch',id:f.active.id,generation:'retired',segments:f.active.segments});
    await f.host.postMessage({type:'message/patch',id:f.active.id,segments:[],pending:true});
    assert.equal(f.updates().length,0);
    const replacement=structuredClone(f.active);f.rows[f.rows.length-1]=replacement;
    replacement.segments=[todo('completed')];
    await f.host.postMessage({type:'message/patch',id:replacement.id,segments:replacement.segments});
    assert.equal(f.updates().length,0);
    const latest=await f.move('latest');assert.equal(latest.mainHistory.contentRevision,0);
    assert.equal(latest.mainHistory.nativeTodo?.items[0].status,'in_progress');
});

test('R10: usage-only completion is silent; a visible ending is meaningful exactly once',async t=>{
    const f=await hiddenReply(t,true);
    await sessions.appendAssistantSegments([{kind:'usage',usage:{inputTokens:100}}],true);
    await sessions.finishActiveAssistantMessage();assert.equal(f.updates().length,0);
    live.activeAssistantMessageId=f.active.id;f.active.pending=true;
    await sessions.appendAssistantSegments([{kind:'image',imageUrl:'data:image/png;base64,AA=='}],false);
    const tail=await f.move('latest');assert.equal(tail.mainHistory.contentRevision,1);
    await f.ack(tail.mainHistory,true);
    await sessions.finishActiveAssistantMessage();
    await f.host.postMessage({type:'message/patch',id:f.active.id,pending:false,segments:[]});
    await f.host.postMessage({type:'chat/running',running:false});
    const merged=f.updates().filter(m=>m.type==='message/patch');assert.equal(merged.length,1);
    assert.equal(merged[0].contentRevision,2);assert.equal(merged[0].pending,false);
});

test('R10: held latest, superseding live patch and forged or early reads cannot clear newer work',async t=>{
    const f=await hiddenReply(t);
    await sessions.appendAssistantSegments([{kind:'markdown',id:'live',text:'first'}],false);
    const first=(await f.move('latest')).mainHistory;
    await f.ack(first,true,0);
    await sessions.appendAssistantSegments([{kind:'markdown',id:'live',text:'second'}],false);
    await f.ack(first,true);
    assert.ok((f.host as any).history.unseen,'queued update cannot be acknowledged before flush');
    await sessions.appendAssistantSegments([todo('completed')],false);
    await sessions.appendAssistantSegments([{kind:'usage',usage:{inputTokens:30}}],false);
    (f.host as any).flushPatchQueue();
    const patches=f.updates().filter(m=>m.type==='message/patch');assert.equal(patches.length,1);
    assert.equal(patches[0].contentRevision,3);assert.equal(patches[0].nativeTodo?.items[0].status,'completed');
    await f.ack(first,false,3);await f.ack(first,true,42);
    assert.ok((f.host as any).history.unseen);
    await f.ack(first,true,3);assert.equal(f.state().readRevision,3);assert.ok(!f.state().unseen);
});

test('R10: eviction between admission and flush preserves notification, even with an unconfirmed page',async t=>{
    const f=await fullWindow(t);
    const active=f.rows.at(-1)!;active.pending=true;live.activeAssistantMessageId=active.id;
    await f.report(1,false,'m701');
    await sessions.appendAssistantSegments([{kind:'markdown',id:'live',text:'first'}],false);
    const start=f.frames.length;
    const offer=await f.move('older');assert.ok(offer.nextRevision && offer.dropIds.includes(active.id));
    await f.report(2,false,'m701',offer.nextRevision);
    assert.ok(f.state().unseen);
    assert.ok(f.frames.slice(start).some(m=>m.type==='mainHistory/state' && m.mainHistory.unseen));
    const newer=await f.move('newer');assert.ok(newer.mainHistory.contentRevision);
    assert.equal(newer.messages.at(-1)?.segments.filter(s=>s.id==='live').length,1);
});

test('R10: failed newer read preserves unseen, only the final newer page supplies current todos',async t=>{
    const f=await hiddenReply(t);await f.move('older');
    await sessions.appendAssistantSegments([todo('completed')],false);
    const fail=t.mock.method(sessions.NativeHistoryPager.prototype,'refresh',async()=>{throw Error('fixture');});
    const error=await f.move('newer');assert.equal(error.error,'retry');assert.ok(error.mainHistory.unseen);
    assert.equal(error.mainHistory.contentRevision,undefined);fail.mock.restore();
    const mid=await f.move('newer');assert.ok(mid.mainHistory.newer && !mid.mainHistory.nativeTodo);
    const tail=await f.move('newer');assert.ok(!tail.mainHistory.newer && tail.mainHistory.unseen);
    assert.equal(tail.mainHistory.nativeTodo?.items[0].status,'completed');
    await f.ack(tail.mainHistory,false);assert.ok(f.state().unseen);
    await f.ack(tail.mainHistory,true);assert.ok(!f.state().unseen);
});

test('R10: late older tool result does not supersede a newer TodoWrite; invalid input is not a clear',async t=>{
    const f=await hiddenReply(t);
    await sessions.appendAssistantSegments([todo('completed','new')],false);
    await sessions.appendAssistantSegments([todo('clear','native')],false);
    const bad=todo('clear','incomplete');bad.tool!.input={todos:[null]};
    await sessions.appendAssistantSegments([bad],false);
    const latest=await f.move('latest');assert.equal(latest.mainHistory.nativeTodo?.items[0].status,'completed');
    await sessions.appendAssistantSegments([todo('clear','new')],false);
    const cleared=await f.move('latest');assert.deepEqual(cleared.mainHistory.nativeTodo?.items,[]);
    assert.ok(cleared.mainHistory.nativeTodo!.revision>latest.mainHistory.nativeTodo!.revision);
});

test('R10: active-form-only input stays within the total text budget; detail JSON can explicitly clear',async t=>{
    const f=await hiddenReply(t);
    const call=todo('in_progress');
    call.tool!.input={todos:Array.from({length:120},()=>({status:'in_progress',activeForm:'x'.repeat(800)}))};
    await sessions.appendAssistantSegments([call],false);
    const items=(await f.move('latest')).mainHistory.nativeTodo!.items;
    const size=items.reduce((n,item)=>n+item.content.length+(item.activeForm?.length ?? 0),0);
    assert.ok(size>0 && size<=16384);
    const clear=todo('clear');delete clear.tool!.input;clear.tool!.detail=JSON.stringify({todos:[]});
    await sessions.appendAssistantSegments([clear],false);
    assert.deepEqual((await f.move('latest')).mainHistory.nativeTodo?.items,[]);
});

test('R10: native snapshot is bounded, outlives 100/160 limits and remount, but not another session',async t=>{
    const f=await fixture(t);const call=todo('completed');
    call.tool!.input={todos:Array.from({length:240},()=>({content:'a'.repeat(1000),status:'completed',extra:'private-field'}))};
    f.rows.at(1)!.segments=[call];await f.open();
    const snapshot=f.state().nativeTodo;assert.ok(snapshot && snapshot.items.length>0 && snapshot.items.length<=100);
    assert.ok(snapshot.items.every(s=>s.content.length<=512));
    assert.ok(snapshot.items.reduce((sum,s)=>sum+s.content.length,0)<=16384 && !JSON.stringify(snapshot).includes('private-field'));
    await grow(f,166);const latest=await f.move('latest');
    assert.ok(!latest.messages.some(m=>m.segments.some(s=>s.tool?.name==='TodoWrite')));
    assert.deepEqual(latest.mainHistory.nativeTodo,snapshot);
    f.attach();await f.open();assert.deepEqual(f.state().nativeTodo?.items,snapshot.items);
    const previous=f.state();live.sessionId=randomUUID();live.remoteTargetEpoch=randomUUID();
    await f.host.postMessage({type:'session/init',messages:live.messages,cliPath:'',replace:true});
    assert.ok(!f.state().nativeTodo && !f.state().unseen);
    const before=f.frames.length;
    await f.host.postMessage({type:'message/patch',generation:previous.generation,id:live.messages.at(-1)!.id,segments:[todo('completed')]});
    (f.host as any).flushPatchQueue();assert.equal(f.frames.length,before);
});

test('R10: resend recomputes the prefix, including native evidence that already left live memory',async t=>{
    const f=await fixture(t);
    f.rows[1].segments=[todo('in_progress')];f.rows.at(-1)!.segments=[todo('completed','later')];
    await f.open();assert.equal(f.state().nativeTodo?.items[0].status,'completed');
    await grow(f,4);
    const index=f.rows.findIndex(r=>r.id==='m1198');sessions.truncateMainSession(index);
    await f.host.postMessage({type:'messages/truncate',fromIndex:index,fromId:'m1198'});
    assert.equal(f.state().nativeTodo?.items[0].status,'in_progress');assert.ok(!f.state().unseen);
});

for(const warm of [false,true])for(const count of [0,1,159,160,161,166,501,1200]){
    test(`R05: ${warm?'paged':'fresh'} +${count}, two exact round trips`,{timeout:20000},async t=>{
        const f=await fixture(t),io=trackHistoryIO(t,f.file),total=1200+count;
        await f.open();if(warm)await f.move('older');
        const suffix=await grow(f,count),end=Buffer.byteLength(f.raw),expected=Buffer.from(f.raw+suffix);
        const hot=live.messages.slice();assert.equal(hot.length,160);
        let checks=0;
        const check=(rows:ChatMessage[],lo:number,hi:number)=>{
            assert.equal(rows.length,hi-lo);
            assert.ok(rows.every((m,i)=>m.id===`m${lo+i}` && m.role===((lo+i)%2?'assistant':'user')));
            checks+=rows.length;
        };
        const cycles=[];
        for(let cycle=0;cycle<2;cycle++){
            const mark=io.sample().bytes;
            const latest=await f.move('latest');assert.ok(!latest.error);check(latest.messages,total-100,total);
            let low=total-100, high=total, shown=latest.messages.slice(),older=0,newer=0;
            for(const dir of ['older','newer'] as const){
                while(f.state()[dir]){
                    assert.ok(older+newer<60);
                    const page=await f.move(dir);assert.ok(!page.error && !page.mainHistory.reload && page.messages.length);
                    if(dir==='older'){
                        const first=Math.max(0,low-100);check(page.messages,first,low);
                        if(!older && count===166){
                            check(page.messages.slice(0,34),1166,1200);check(page.messages.slice(34,40),1200,1206);
                            check(page.messages.slice(40),1206,1266);
                        }
                        low=first;high=Math.min(high,low+500);older++;
                    }else{
                        const last=Math.min(total,high+100);check(page.messages,high,last);
                        high=last;low=Math.max(low,high-500);newer++;
                    }
                    shown=shown.filter(m=>!page.dropIds.includes(m.id));
                    shown=dir==='older'?[...page.messages,...shown]:[...shown,...page.messages];
                    check(shown,low,high);assert.ok(shown.length<=500);
                }
                if(dir==='older')assert.equal(low,0);else assert.equal(high,total);
            }
            cycles.push({older,newer,bytes:io.sample().bytes-mark});
        }
        assert.ok(hot.every((m,i)=>live.messages[i]===m));assert.ok(expected.equals(await fs.readFile(f.file)));
        const stats=io.sample();assert.equal(stats.opened,stats.closed);
        assert.equal(io.ranges.reduce((sum,[a,b])=>sum+b-a,0),stats.bytes);
        t.diagnostic('R05 '+JSON.stringify({warm,count,total,checks,oldBytes:end,appendedBytes:expected.length-end,
            ...stats,cycles,ranges:io.ranges,unchanged:true,ordered:true,...(count===166?{split:[34,6,60]}:{})}));
    });
}

test('R05: remount pins its own EOF before another 166 live rows displace all original IDs',async t=>{
    const f=await fixture(t);await f.open();const a=await grow(f,166);
    f.attach();await f.open();const generation=f.state().generation;
    const b=await grow(f,166,1366);await f.move('latest');
    for(let end=1432;end>0;end-=100){
        const page=await f.move('older');assert.ok(!page.error && !page.mainHistory.reload);
        assert.deepEqual(page.messages.map(r=>r.id),ids(Math.max(0,end-100),end));
    }
    assert.equal(f.state().generation,generation);assert.equal(await fs.readFile(f.file,'utf8'),f.raw+a+b);
});

test('R05: an unrelated replacement must not inherit the previous append map after returning from native history',async t=>{
    const f=await fixture(t);await f.open();await grow(f,166);await f.move('latest');await f.move('older');
    const replacement=f.raw.split('\n').map((line,i)=>JSON.stringify({...JSON.parse(line),uuid:'replacement-'+i})).join('\n');
    await fs.writeFile(f.file+'.next',replacement);await fs.rename(f.file+'.next',f.file);
    const changed=await f.move('older');assert.equal(changed.error,'reload');assert.equal(changed.messages.length,0);
    const state=f.state();assert.ok(state.native);
    await handleChatWebviewMessage({type:'mainHistory/native',pageId:state.native,generation:state.generation,requestId:randomUUID()});
    assert.ok(f.state().readOnly);
    const latest=await f.move('latest');assert.deepEqual(latest.messages.map(m=>m.id),ids(1266,1366));
    const prior=await f.move('older');assert.ok(prior.messages.every(m=>!m.id.startsWith('replacement-')));
    assert.ok(f.state().native);assert.equal(await fs.readFile(f.file,'utf8'),replacement);
});

test('R05: a late tool result patches a visible old page even outside the live array',async t=>{
    const f=await fixture(t);const lines=f.raw.split('\n');
    lines[950]=JSON.stringify({type:'assistant',uuid:'m950',sessionId:live.sessionId,message:{id:'r',content:[{type:'tool_use',id:'cross',name:'Read'}]}});
    await fs.writeFile(f.file,lines.join('\n'));live.messages=await sessions.parseSessionJsonl(f.file);await f.open();
    await f.move('older');const page=await f.move('older');
    assert.equal(page.messages[50].segments[0].tool?.status,'interrupted');
    assert.ok(live.messages.every(row=>row.id!=='m950'));
    await fs.appendFile(f.file,'\n'+JSON.stringify({type:'user',sessionId:live.sessionId,uuid:randomUUID(),message:{content:[{type:'tool_result',tool_use_id:'cross',is_error:true}]}}));
    await f.move('older');await f.move('older');
    const updates=f.frames.filter(m=>m.type==='message/patch' && m.id==='m950');
    assert.equal(updates.length,1);const patch=updates[0];
    assert.ok(patch.type==='message/patch' && patch.historyOnly && patch.segments[0].tool?.status==='failed');
});

test('R05: delayed publication keeps a retryable edge; the next read starts exactly at the hole',async t=>{
    const f=await fixture(t);await f.open();await f.move('older');
    const suffix=await grow(f,166,1200,false);await f.move('latest');
    const hot=await f.move('older');assert.deepEqual(hot.messages.map(m=>m.id),ids(1206,1266));
    const edge=f.state().older;assert.ok(edge && !f.state().reload);
    const half=suffix.indexOf('m1205')+2;await fs.appendFile(f.file,suffix.slice(0,half));
    const notYet=await f.move('older');assert.equal(notYet.error,'retry');assert.equal(notYet.messages.length,0);
    assert.equal(f.state().older,edge);assert.ok(!f.state().reload);
    await fs.appendFile(f.file,suffix.slice(half));const healed=await f.move('older');
    assert.deepEqual(healed.messages.map(m=>m.id),ids(1106,1206));assert.ok(!healed.error && f.state().older);
    assert.deepEqual((await f.move('older')).messages.map(m=>m.id),ids(1006,1106));
    assert.equal(await fs.readFile(f.file,'utf8'),f.raw+suffix);
});

test('R05: native turns retain local IDs over trim; extra blocks and result-only rows are not display slots',async t=>{
    const f=await distinct(t),binding=await import('../nativeHistoryBinding');await f.open();
    const sid=live.sessionId!,before=live.messages.map(m=>m.id),logical:string[]=[],lines:string[]=[];
    let parent=f.records.at(-1).uuid;
    const append=(type:string,message:unknown)=>{
        const r={uuid:randomUUID(),sessionId:sid,parentUuid:parent,type,message};
        lines.push(JSON.stringify(r));parent=r.uuid;return r;
    };
    for(let i=0;i<83;i++){
        const turn=randomUUID(),response=randomUUID(),call=randomUUID();
        const user=await sessions.appendLocalChatMessage('user','same');
        const reply=await sessions.createActiveAssistantMessage();logical.push(user.id,reply.id);
        binding.bindNativeSend(user,reply,turn)();append('user',{content:'same'});
        for(const record of [append('assistant',{id:response,content:[{type:'text',text:'sample'}]}),
            append('assistant',{id:response,content:[{type:'tool_use',id:call,name:'Read'}]}),
            append('user',{content:[{type:'tool_result',tool_use_id:call}]}),
            append('assistant',{id:randomUUID(),content:[{type:'text',text:'sample'}]})]){
            binding.observeNativeOutput(reply,turn,binding.nativeReceipt({...record,session_id:sid}));
        }
        reply.segments=[{kind:'markdown',text:'display',responseMessageId:response}];
        binding.observeNativeOutput(reply,turn,undefined,true);await sessions.finishActiveAssistantMessage();
    }
    await fs.appendFile(f.file,lines.join('\n')+'\n');const file=await fs.readFile(f.file),refs=live.messages.slice();
    const latest=await f.move('latest');assert.deepEqual(latest.messages.map(m=>m.id),logical.slice(-100));
    const older=await f.move('older');assert.deepEqual(older.messages.map(m=>m.id),[...before.slice(-34),...logical.slice(0,66)]);
    assert.equal(older.messages[1].segments[1].tool?.status,'success','a frozen result survives reconstruction after trim');
    assert.equal(older.messages[35].segments.length,3);assert.equal(older.messages[35].segments[1].tool?.status,'success');
    const again=await f.move('older');assert.deepEqual(again.messages.map(m=>m.id),[...ids(186,240),...before.slice(0,46)]);
    assert.ok(refs.every((m,i)=>live.messages[i]===m));assert.ok(file.equals(await fs.readFile(f.file)));
});

test('R05: a visible interrupted tool is updated by a matching native result without changing live objects',async t=>{
    const f=await fixture(t);const last={type:'assistant',uuid:'m1199',sessionId:live.sessionId,
        message:{id:'response',content:[{type:'tool_use',id:'call',name:'Read'},{type:'tool_use',id:'missing',name:'Read'}]}};
    const original=f.raw.split('\n').slice(0,-1).concat(JSON.stringify(last)).join('\n');
    await fs.writeFile(f.file,original);live.messages=await sessions.parseSessionJsonl(f.file);await f.open();
    const hot=live.messages.at(-1)!;const update='\n'+JSON.stringify({type:'user',sessionId:live.sessionId,uuid:randomUUID(),message:{content:[{type:'tool_result',tool_use_id:'call'}]}});
    await fs.appendFile(f.file,update);await f.move('older');
    const patches=f.frames.filter(m=>m.type==='message/patch');assert.equal(patches.length,1);
    assert.ok(patches[0].type==='message/patch' && patches[0].id===hot.id && patches[0].historyOnly && patches[0].segments.length===1);
    const latest=await f.move('latest');assert.deepEqual(latest.messages.at(-1)?.segments.map(s=>s.tool?.status),['success','interrupted']);
    assert.equal(live.messages.at(-1),hot);assert.equal(hot.segments[0].tool?.status,'interrupted');
    assert.equal(await fs.readFile(f.file,'utf8'),original+update);
});

test('R05: a cancelled newer read cannot displace latest or change the append frontier',async t=>{
    const f=await fixture(t);await f.open();await grow(f,501);await f.move('latest');
    for(let i=0;i<7;i++)await f.move('older');
    const req=f.request('newer'),{NativeHistoryTail}=await import('../nativeHistoryTail');
    const project=NativeHistoryTail.prototype.project;
    let start!:()=>void,release!:()=>void;
    const started=new Promise<void>(r=>start=r),gate=new Promise<void>(r=>release=r);
    t.mock.method(NativeHistoryTail.prototype,'project',async function(this:InstanceType<typeof NativeHistoryTail>,...args:Parameters<typeof project>){
        start();await gate;return project.apply(this,args);
    });
    const job=handleChatWebviewMessage(req);
    try{
        await Promise.race([started,job.then(()=>assert.fail('missing newer projection'))]);
        const latest=await f.move('latest');assert.deepEqual(latest.messages.map(r=>r.id),ids(1601,1701));
    }finally{release();await job;}
    assert.ok(!f.frames.some(m=>m.type==='mainHistory/page' && m.requestId===req.requestId));
    assert.deepEqual((await f.move('older')).messages.map(m=>m.id),ids(1501,1601));
});

for(const action of ['latest','switch','remount','workspace','truncate'] as const){
    test(`R05: cancelled append projection cannot publish after ${action}`,{timeout:6000},async t=>{
        const f=await fixture(t);await f.open();await grow(f,166);await f.move('latest');
        const {NativeHistoryTail}=await import('../nativeHistoryTail');
        const project=NativeHistoryTail.prototype.project;
        let start!:()=>void,release!:()=>void;
        const entered=new Promise<void>(r=>start=r),gate=new Promise<void>(r=>release=r);
        t.mock.method(NativeHistoryTail.prototype,'project',async function(this:InstanceType<typeof NativeHistoryTail>,...args:Parameters<typeof project>){
            start();await gate;return project.apply(this,args);
        });
        const req=f.request('older'),read=handleChatWebviewMessage(req);
        try{
            await Promise.race([entered,read.then(()=>assert.fail('missing append projection'))]);
            if(action==='latest')await f.move('latest');
            if(action==='switch')f.host.beginHistorySwitch()();
            if(action==='remount'){f.attach();await f.open();}
            if(action==='workspace')live.cwd=path.dirname(live.cwd!);
            if(action==='truncate'){
                const fromId=live.messages[10].id;sessions.truncateMainSession(10);
                await f.host.postMessage({type:'messages/truncate',fromIndex:10,fromId});
            }
        }finally{release();await read;}
        assert.ok(!f.frames.some(m=>m.type==='mainHistory/page' && m.requestId===req.requestId));
        if(action==='latest' || action==='switch')assert.deepEqual((await f.move('older')).messages.map(m=>m.id),ids(1166,1266));
        if(action==='truncate')assert.ok(!f.state().native && !f.state().older);
    });
}

// Exercise the real transport at incomplete page boundaries. In particular, 501 rows must
// evict just one ID in each direction, not the length of the page that originally held it.
for (const count of [0, 80, 100, 101, 500, 501, 1200]) {
    test(`H-T01/H-T03: ${count} rows, exact edges and two round trips without changing the hot transcript`, async t => {
        const f = await fixture(t, count);
        const original = structuredClone(live.messages);
        await f.open();
        const first = f.frames[0];
        assert.ok(first.type === 'session/init' && first.mainHistory);
        let visible = first.messages.map(row => row.id);
        assert.deepEqual(visible, ids(Math.max(0, count - 100), count));
        assert.equal(!!f.state().older, count > 100);
        assert.equal(f.state().newer, undefined);
        const page = async (direction: 'older' | 'newer') => {
            const older = direction === 'older';
            const firstId = Number(visible[0].slice(1)), end = firstId + visible.length;
            const expected = older ? ids(Math.max(0, firstId - 100), firstId) : ids(end, Math.min(count, end + 100));
            const result = await f.move(direction);
            assert.ok(!result.error && expected.length);
            assert.deepEqual(result.messages.map(row => row.id), expected);
            const overflow = Math.max(0, expected.length + visible.length - 500);
            assert.deepEqual(result.dropIds, older ? visible.slice(visible.length - overflow) : visible.slice(0, overflow));
            visible = older ? [...expected, ...visible.slice(0, visible.length - overflow)] : [...visible.slice(overflow), ...expected];
            assert.equal(new Set(visible).size, visible.length);
            assert.equal(!!f.state().older, visible[0] !== 'm0');
            assert.equal(!!f.state().newer, visible.at(-1) !== `m${count - 1}`);
        };
        for (let cycle = 0; cycle < 2; cycle++) {
            for (let i = 0; i < 12 && f.state().older; i++) await page('older');
            assert.deepEqual(visible, ids(0, Math.min(count, 500)));
            for (let i = 0; i < 12 && f.state().newer; i++) await page('newer');
            assert.deepEqual(visible, ids(Math.max(0, count - 500), count));
            visible = (await f.move('latest')).messages.map(row => row.id);
            assert.deepEqual(visible, first.messages.map(row => row.id));
        }
        assert.equal(live.messages, f.rows);
        assert.deepEqual(live.messages, original);
        assert.ok((await fs.readFile(f.file)).equals(Buffer.from(f.raw)));
    });
}

test('H02 1200 messages: init/open, bidirectional 500-row window and latest are one read-only path', async t => {
    const f = await fixture(t);
    const before = structuredClone(live);
    await f.open();
    const init = f.frames[0]; assert.ok(init.type === 'session/init' && init.mainHistory);
    let visible = init.messages.map(row => row.id);
    assert.deepEqual(visible, ids(1100, 1200));
    const stale = f.request('older');
    const beforeSize = Buffer.byteLength(JSON.stringify({ type: 'session/init', messages: live.messages, cliPath: '' }));
    t.diagnostic(`H02 rows=${init.messages.length} priorInit=${beforeSize} pagedInit=${Buffer.byteLength(JSON.stringify(init))}`);
    for (let i = 1; i <= 11; i++) {
        const frame = await f.move('older');
        assert.equal(frame.error, undefined);
        assert.deepEqual(frame.messages.map(row => row.id), ids(1100 - 100 * i, 1200 - 100 * i));
        visible = [...frame.messages.map(m => m.id), ...visible.filter(id => !frame.dropIds.includes(id))];
        assert.deepEqual(visible, ids(1100 - i * 100, Math.min(1200, 1600 - i * 100)));
        assert.equal(f.state().generation, init.mainHistory.generation);
    }
    assert.ok(!f.state().older && f.state().newer && !f.state().resendIds.length);
    const posted = f.frames.length;
    await f.open(); await f.host.postMessage({ type: 'session/init', messages: live.messages, cliPath: '' });
    await handleChatWebviewMessage(stale);
    assert.equal(f.frames.length, posted);
    for (let i = 1; i <= 7; i++) {
        const frame = await f.move('newer');
        visible = [...visible.filter(id => !frame.dropIds.includes(id)), ...frame.messages.map(m => m.id)];
        assert.deepEqual(visible, ids(i * 100, i * 100 + 500));
    }
    assert.equal(f.state().newer, undefined);
    const latest = await f.move('latest');
    assert.deepEqual(latest.messages.map(m => m.id), ids(1100, 1200));
    assert.equal(f.frames.filter(m => m.type === 'session/init').length, 1);
    assert.ok(f.frames.slice(1).every(m => m.type === 'mainHistory/page'));
    assert.equal(live.messages, f.rows); assert.deepEqual(live, before);
    assert.ok((await fs.readFile(f.file)).equals(Buffer.from(f.raw)));
});

test('H02 80-row cache renders first, prepends only the verified 20, never replaces a live reply', async t => {
    const f = await fixture(t, 501, 80);
    const active = live.messages.at(-1)!;
    active.pending = true; live.activeAssistantMessageId = active.id;
    const snapshot = structuredClone(live);
    await f.open();
    const [init, restore] = f.frames;
    assert.ok(init.type === 'session/init' && !init.mainHistory?.older);
    assert.deepEqual(init.messages.map(m => m.id), ids(421, 501));
    assert.ok(restore.type === 'mainHistory/page' && restore.direction === 'restore');
    assert.deepEqual(restore.messages.map(m => m.id), ids(401, 421));
    assert.deepEqual((await f.move('older')).messages.map(m => m.id), ids(301, 401));
    assert.deepEqual((await f.move('latest')).messages.map(m => m.id), ids(401, 501));
    assert.deepEqual(live, snapshot); assert.equal(live.messages.at(-1), active);
});

test('H02 identical text cannot repair an unknown join, including a mismatched older overlap', async t => {
    const f = await fixture(t, 500, 80);
    f.rows[0].id = 'other';
    await f.open();
    const frame = f.frames.at(-1);
    assert.ok(frame?.type === 'mainHistory/page' && frame.error === 'reload');
    assert.ok(!frame.messages.length && f.state().reload && !f.state().older);
    assert.equal(live.messages, f.rows);
});

test('H02 paged-out assistant patches are kept live only, with no append to a disjoint page', async t => {
    const f = await fixture(t);
    const active = live.messages.at(-1)!;
    active.pending = true; live.activeAssistantMessageId = active.id;
    await f.open();
    await sessions.appendAssistantSegments([{ id: 'one', kind: 'markdown', text: 'a' }], false);
    await f.host.postMessage({ type: 'chat/running', running: false });
    const patch = f.frames.find(m => m.type === 'message/patch');
    assert.ok(patch?.type === 'message/patch' && patch.generation === f.state().generation && patch.id === active.id);
    for (let i = 0; i < 6; i++) await f.move('older');
    const before = f.frames.length;
    await sessions.appendAssistantSegments([{ id: 'two', kind: 'markdown', text: 'b' }], true);
    await sessions.finishActiveAssistantMessage();
    await sessions.appendLocalChatMessage('user', 'c');
    const newest = await sessions.createActiveAssistantMessage();
    await sessions.appendAssistantSegments([{ id: 'three', kind: 'markdown', text: 'd' }], false);
    assert.equal(live.messages.length, 160); assert.equal(live.activeAssistantMessageId, newest.id);
    assert.ok(f.state().unseen && !f.state().resendIds.length);
    assert.ok(f.frames.slice(before).every(m => m.type === 'mainHistory/state' || m.type === 'messages/dropHead'));
    const retired = f.frames.slice(before).flatMap(m => m.type === 'messages/dropHead' ? m.ids ?? [] : []);
    assert.deepEqual(retired, ['m1040', 'm1041']);
    const latest = await f.move('latest');
    assert.ok(f.state().unseen && !f.state().newer);
    await handleChatWebviewMessage({type:'mainHistory/viewport',generation:f.state().generation,revision:f.state().revision!,
        sequence:1,anchorId:newest.id,following:true,contentRevision:latest.mainHistory.contentRevision});
    assert.ok(!f.state().unseen);
    assert.equal(latest.messages.length, 100);
    assert.deepEqual(latest.messages.at(-3), active); assert.deepEqual(latest.messages.at(-1), newest);
    assert.equal(latest.messages.filter(m => m.id === newest.id).length, 1);
    assert.equal(live.activeAssistantMessageId, newest.id);
});

test('H02 assistant-only overflow revokes live rights while the display keeps its older rows', async t => {
    const f = await fixture(t, 160);
    await f.open(); await f.move('older');
    const generation = f.state().generation;
    assert.ok(f.host.canResend('m0', generation));
    await f.host.postMessage({ type: 'message/patch', id: 'm159', segments: [], pending: false });
    const active = await sessions.createActiveAssistantMessage();
    const retained = f.frames.at(-3);
    assert.ok(retained?.type === 'message/patch' && retained.id === 'm159');
    const drop = f.frames.at(-2), append = f.frames.at(-1);
    assert.ok(drop?.type === 'messages/dropHead' && drop.mainHistory);
    assert.deepEqual(drop.ids, ['m0']);
    assert.ok(append?.type === 'message/append' && !append.dropIds?.length);
    assert.ok(!f.host.canResend('m0', generation) && f.host.canResend('m2', generation));
    assert.equal(live.messages.length, 160); assert.equal(live.activeAssistantMessageId, active.id);
    assert.equal(live.messages[0].id, 'm1');
});

test('H02 live-only resend gate and truncation never use the display index or resurrect a deleted tail', async t => {
    const f = await fixture(t, 500);
    await f.open(); await f.move('older');
    const { generation } = f.state();
    const stale = f.request('older');
    assert.ok(!f.host.canResend('m300', generation) && !f.host.canResend('m403', generation));
    assert.ok(!f.host.canResend('m402') && !f.host.canResend('m402', 'retired') && f.host.canResend('m402', generation));
    const frames = f.frames.length;
    await handleChatWebviewMessage({ type: 'user/resend', id: 'm300', generation });
    await handleChatWebviewMessage({ type: 'user/resend', id: 'm402', generation: 'retired' });
    assert.equal(f.frames.length, frames);
    sessions.truncateMainSession(62);
    await f.host.postMessage({ type: 'messages/truncate', fromId: 'm402', fromIndex: 62 });
    const cut = f.frames.at(-1);
    assert.ok(cut?.type === 'messages/truncate' && cut.mainHistory && cut.generation === generation);
    assert.notEqual(cut.mainHistory.generation, generation);
    assert.deepEqual(cut.replacement?.map(m => m.id), ids(340, 402));
    assert.equal(cut.mainHistory.older, undefined);
    await handleChatWebviewMessage(stale);
    await f.open(); assert.equal(f.frames.at(-1), cut);
    assert.deepEqual((await f.move('latest')).messages.map(m => m.id), ids(340, 402));
    assert.ok((await fs.readFile(f.file)).equals(Buffer.from(f.raw)));
});

/** H-T04: use the actual resend handler and stream-json adapter, but only an offline stdin recorder.
 * The edited row is in the overlap between the live array and the older display page. */
test('H-T04 an admitted edit writes once; a stale resend and a late history page cannot follow the cut', async t => {
    const f = await fixture(t, 500);
    const messaging = require('../chatMessaging') as typeof import('../chatMessaging');
    const dispatch = require('../webviewMessages') as typeof import('../webviewMessages');
    const queue = require('../../chatQueue/mainHost') as typeof import('../../chatQueue/mainHost');
    const { controlledCli } = require('../../chatQueue/__tests__/controlledCli') as typeof import('../../chatQueue/__tests__/controlledCli');
    const { StreamJsonCliAdapter } = require('../../chat/cli/cliAdapter') as typeof import('../../chat/cli/cliAdapter');
    const { routes, resetAllRouteBusy } = require('../routeState') as typeof import('../routeState');
    const healing = require('../selfHealing') as typeof import('../selfHealing');
    const { adapter, writes } = controlledCli(StreamJsonCliAdapter);
    const previous = { adapter: routes.normal.adapter, sessionId: routes.normal.sessionId };
    routes.normal.adapter = adapter; routes.normal.sessionId = live.sessionId!;
    t.mock.method(lifecycle, 'ensureChatCliStarted', async () => {});
    const switchQueue = t.mock.method(queue, 'beginQueueSwitch', () => async () => {});
    dispatch.configureWebviewMessages({ cancelPendingResend() {} } as never);
    messaging.configureChatMessaging({ openBuiltInChat: f.open, switchChatRoute: async () => {},
        clearHttpExpectation() {}, armHttpExpectation() {}, cancelPendingResend() {}, showChatToast: async () => {} });
    try {
        await f.open(); await f.move('older');
        const generation = f.state().generation;
        const edit = { type: 'user/resend' as const, id: 'm382', text: 'edited fixture', generation };
        await handleChatWebviewMessage({ ...edit, id: 'm302' });
        assert.equal(switchQueue.mock.callCount(), 0); assert.equal(writes.length, 0);
        const gate = holdRead(t);
        const request = f.request('older');
        const slow = handleChatWebviewMessage(request);
        await gate.started;
        try { await handleChatWebviewMessage(edit); }
        finally { gate.release(); await slow; }
        assert.notEqual(f.state().generation, generation);
        const cut = f.frames.find(m => m.type === 'messages/truncate');
        assert.ok(cut?.type === 'messages/truncate' && cut.fromId === edit.id && cut.fromIndex === 42);
        assert.deepEqual(cut.replacement?.slice(0,-2).map(row => row.id), ids(340, 382));
        assert.deepEqual(cut.replacement?.slice(-2).map(row=>row.id),live.messages.slice(-2).map(row=>row.id));
        assert.ok(!f.frames.some(m => m.type === 'mainHistory/page' && m.requestId === request.requestId));
        await handleChatWebviewMessage(edit);
        // A retained ID is a valid resend candidate in the new window, never in the retired one.
        assert.ok(f.host.canResend('m380', f.state().generation));
        await handleChatWebviewMessage({ ...edit, id: 'm380' });
        assert.equal(switchQueue.mock.callCount(), 0, 'resend uses its own handoff, not a history switch');
        assert.deepEqual(writes, [edit.text]);
        assert.equal(live.messages.at(-2)?.text, edit.text);
        assert.equal(live.messages.at(-1)?.id, live.activeAssistantMessageId);
        assert.ok((await fs.readFile(f.file)).equals(Buffer.from(f.raw)));
        t.diagnostic(`H04 resendStdin=${writes.length} rejectedStdin=0 stalePage=0`);
    } finally {
        healing.requestRecoveryController.cancelRecovery('fixture cleanup'); healing.clearHttpExpectation('fixture cleanup');
        resetAllRouteBusy(); Object.assign(routes.normal, previous); adapter.dispose();
    }
});

/** Slow down the read before reaching the real synthetic file so races are deterministic. */
function holdRead(t: TestContext) {
    let start!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = sessions.NativeHistoryPager.prototype.read;
    t.mock.method(sessions.NativeHistoryPager.prototype, 'read', async function (this: InstanceType<typeof sessions.NativeHistoryPager>, index?: number) {
        start(); await gate; return original.call(this, index);
    });
    return { started, release };
}

for (const action of ['latest', 'switch', 'replace', 'remount', 'session', 'epoch', 'workspace'] as const) {
    test(`H02 slow page cannot follow ${action} or publish twice`, async t => {
        const f = await fixture(t);
        await f.open();
        const { started, release } = holdRead(t);
        const request = f.request('older');
        const pending = handleChatWebviewMessage(request);
        await started;
        await handleChatWebviewMessage(request);
        if (action === 'latest') await f.move('latest');
        if (action === 'switch') f.host.beginHistorySwitch()();
        if (action === 'replace') await f.host.postMessage({ type: 'session/init', messages: live.messages, replace: true, cliPath: '' });
        if (action === 'remount') { f.attach(); await f.open(); }
        if (action === 'session') live.sessionId = randomUUID();
        if (action === 'epoch') live.remoteTargetEpoch = randomUUID();
        if (action === 'workspace') live.cwd = path.dirname(live.cwd!);
        release(); await pending;
        assert.ok(!f.frames.some(m => m.type === 'mainHistory/page' && m.requestId === request.requestId));
    });
}

test('H02 malformed requests and wrong neighbor handles are ignored before any disk read or switch', async t => {
    const f = await fixture(t); await f.open();
    const read = t.mock.method(sessions.NativeHistoryPager.prototype, 'read');
    const older = f.request('older');
    for (const extra of [{ generation: '' }, { type: 'mainHistory/newer' }, { requestId: '' }, { requestId: 'x'.repeat(500) },
        { pageId: 1 }, { pageId: 'guessed' }, { path: 'ignored' }, { type: 'mainHistory/latest' }, { type: 'mainHistory/unknown' }]) {
        await handleChatWebviewMessage({ ...older, ...extra } as MainHistoryRequest);
    }
    assert.equal(read.mock.callCount(), 0); assert.equal(f.frames.length, 1);
    const frame = await f.move('older');
    assert.ok(!('file' in frame) && !('offset' in frame) && !('sessionId' in frame.mainHistory));
    assert.ok(!JSON.stringify(frame).includes(f.file));
});

test('H02 first scroll uses the original restore EOF after disk and live appends with different IDs', async t => {
    const f = await fixture(t, 501);
    await f.open();
    await fs.appendFile(f.file, '\n' + JSON.stringify({ type: 'user', uuid: randomUUID(), message: { content: 'fixture' } }));
    await sessions.appendLocalChatMessage('user', 'fixture');
    const page = await f.move('older');
    assert.deepEqual(page.messages.map(row => row.id), ids(301, 401));
    assert.ok(!page.error && !page.mainHistory.reload);
    assert.equal(live.messages.length, 160);
    assert.equal(live.messages.at(-1)?.id, (await f.move('latest')).messages.at(-1)?.id);
});

test('H02 hot rows, failed reads and self-contained histories expose only valid neighbors', async t => {
    const f = await fixture(t, 100);
    await f.open();
    assert.ok(!f.state().older && !f.state().newer);
    await sessions.appendLocalChatMessage('user', 'fixture');
    await f.move('latest');
    assert.deepEqual((await f.move('older')).messages.map(m => m.id), ['m0']);
    assert.ok(!f.state().older);
});

test('H02 page retry preserves the last delivered boundary and retired views cannot resubmit', async t => {
    const f = await fixture(t);
    await f.open(); await f.move('older');
    const old = f.state();
    const broken = t.mock.method(sessions.NativeHistoryPager.prototype, 'read', async () => { throw new Error('fixture'); });
    const failure = await f.move('older');
    assert.equal(failure.error, 'retry'); assert.deepEqual(failure.messages, []);
    assert.equal(f.state().older, old.older);
    broken.mock.restore();
    assert.deepEqual((await f.move('older')).messages.map(m => m.id), ids(900, 1000));
    f.attach(); await f.open();
    assert.notEqual(f.state().generation, old.generation);
    assert.ok(!f.host.canResend('m1100', old.generation));
});

test('H02 hot-only resend cuts exactly by displayed identity, with no old native fallback', async t => {
    const f = await fixture(t); await f.open();
    const old = f.state();
    for (const id of ['m1111', 'm1181']) {
        await f.host.postMessage({ type: 'message/patch', id, segments: [{kind:'markdown', text:'fixture'}], append: true });
    }
    sessions.truncateMainSession(100);
    await f.host.postMessage({ type: 'messages/truncate', fromIndex: 100, fromId: 'm1140' });
    assert.deepEqual(f.frames.flatMap(m => m.type === 'message/patch' ? [m.id] : []), ['m1111']);
    const frame = f.frames.at(-1);
    assert.ok(frame?.type === 'messages/truncate' && !frame.replacement);
    assert.deepEqual(frame.dropIds, ids(1140, 1200));
    assert.equal(frame.generation, old.generation);
    assert.notEqual(f.state().generation, old.generation);
    assert.deepEqual((await f.move('older')).messages.map(m => m.id), ids(1040, 1100));
    assert.equal(f.state().older, undefined);
});

test('H02 actual ready dispatcher reuses the opened window; navigation runs none of the ready actions', async t => {
    const f = await fixture(t);
    const queue = require('../../chatQueue/mainHost') as typeof import('../../chatQueue/mainHost');
    const dispatch = require('../webviewMessages') as typeof import('../webviewMessages');
    const questions = require('../cliEventHandlers') as typeof import('../cliEventHandlers');
    const messaging = require('../chatMessaging') as typeof import('../chatMessaging');
    const restore = t.mock.method(sessions, 'ensureSidebarHistoryRestored', async () => {});
    const replay = t.mock.method(questions, 'replayMainQuestions', async () => {});
    const readQueue = t.mock.method(queue, 'receiveMainQueue', async () => {});
    t.mock.method(messaging, 'postActiveEditorAttachmentToChat', async () => {});
    let prompts = 0;
    dispatch.configureWebviewMessages({ maybePostTaskFlowRestorePrompt: async () => { prompts++; },
        postBrowserAutoApproveState: async () => {} } as any);
    await f.open();
    await f.move('older');
    const state = f.state();
    await handleChatWebviewMessage({ type: 'webview/ready' });
    await handleChatWebviewMessage({ type: 'webview/ready' });
    assert.equal(f.frames.filter(m => m.type === 'session/init').length, 1);
    assert.deepEqual(f.state(), state);
    await f.move('older'); await f.move('latest');
    assert.deepEqual([restore.mock.callCount(), replay.mock.callCount(), readQueue.mock.callCount(), prompts], [2, 2, 2, 2]);
});

test('H02 when a live reply starts during a page read, old rows never replace or duplicate the reply', async t => {
    const f = await fixture(t);
    await f.open();
    const { started, release } = holdRead(t);
    const pending = handleChatWebviewMessage(f.request('older'));
    await started;
    const reply = await sessions.createActiveAssistantMessage();
    await sessions.appendAssistantSegments([{ id: 'stream', kind: 'markdown', text: 'synthetic' }], false);
    release(); await pending;
    const page = f.frames.at(-1);
    assert.ok(page?.type === 'mainHistory/page' && !page.error);
    assert.deepEqual(page.messages.map(row => row.id), ids(1000, 1100));
    assert.equal(live.activeAssistantMessageId, reply.id);
    assert.equal(f.frames.filter(m => m.type === 'message/append' && m.message.id === reply.id).length, 1);
    assert.equal(f.frames.filter(m => m.type === 'message/patch' && m.id === reply.id).length, 1);
    assert.deepEqual((await f.move('latest')).messages.at(-1), reply);
});

test('H02 explicit resume publishes 100 rows, persists 80 and keeps 160 live while the old cursor expires', async t => {
    const f = await fixture(t, 501);
    const queue = require('../../chatQueue/mainHost') as typeof import('../../chatQueue/mainHost');
    const dispatch = require('../webviewMessages') as typeof import('../webviewMessages');
    const { routes } = require('../routeState') as typeof import('../routeState');
    const prior = [routes.normal.sessionId, routes.taskFlow.sessionId];
    let saved = 0;
    t.mock.method(queue, 'beginQueueSwitch', () => async () => {});
    t.mock.method(lifecycle, 'stopSidebarForHistorySwitch', async () => {});
    t.mock.method(lifecycle, 'restartChatCliPair', async () => {});
    t.mock.method(lifecycle, 'getChatCliSessionStore', () => ({ writeSessionId: async () => {} } as never));
    dispatch.configureWebviewMessages({ clearHttpExpectation() {}, cancelPendingResend() {} } as any);
    await f.open();
    const old = f.request('older');
    runtime.setExtensionContext({ workspaceState: { get: () => undefined, update: async (_key: string, data: any) => {
        if (data?.messages) saved = data.messages.length;
    } } } as any);
    try {
        await handleChatWebviewMessage({ type: 'session/resume', sessionId: live.sessionId! });
        const init = f.frames.filter(m => m.type === 'session/init').at(-1);
        assert.ok(init?.type === 'session/init' && init.replace && init.mainHistory);
        assert.notEqual(old.generation, init.mainHistory.generation);
        assert.deepEqual(init.messages.map(m => m.id), ids(401, 501));
        assert.equal(live.messages.length, 160); assert.equal(saved, 80);
        const before = f.frames.length;
        await handleChatWebviewMessage(old);
        assert.equal(f.frames.length, before);
        assert.deepEqual((await f.move('older')).messages.map(m => m.id), ids(301, 401));
    } finally {
        runtime.setExtensionContext(undefined);
        [routes.normal.sessionId, routes.taskFlow.sessionId] = prior;
    }
});
