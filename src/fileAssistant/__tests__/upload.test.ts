/** D04: synthetic user submissions, temporary physical roots, and isolated in-memory object storage. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Socket } from 'node:net';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { connection,digest } from '../../cloudStorage/config';
import type {ChatMessage} from '../../chat/protocol';
import type {RemoteRuntime} from '../../remoteWorkspace/registry';
import {FILE_TOOL} from '../bridge';
import {FilePresentation,FileResults,placements,type FileFrame,type FileDisplay} from '../results';
import { fileExtensions, filePolicyRevision, filePrefix } from '../../cloudStorage/types';
import { OfflineBucket } from '../../cloudStorage/__tests__/offlineBucket';
import { CloudError } from '../../cloudStorage/errors';
import type { Transport } from '../../cloudStorage/providers/contracts';
import type { FileRequestScope } from '../authorization';
import { fileIntent } from '../intent';
import { readSource, sharePath } from '../source';
import { receiptLifetime } from '../receipts';
import { FileAssistantService, type FileTask, type FileCompletion, type FileSubmission } from '../service';

installVscodeStub({values:{}});
const signal=new AbortController().signal;
let sockets=0;
test.before(()=>{test.mock.method(Socket.prototype,'connect',()=>{sockets++;throw Error('network disabled');});});
test.after(()=>{test.mock.restoreAll();assert.equal(sockets,0);});
const hash=(data:string)=>createHash('sha256').update(data).digest('hex');
const command={file_path:'export/report.txt'};
const text='上传 `export/report.txt`';
const answer='Test report · 合成数据';

async function fixture(t:TestContext,access:'public'|'signed'='signed') {
    const base=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'file-turn-')));
    const home=join(base,'host'),root=join(base,'project'),dir=join(root,'export'),file=join(root,command.file_path);
    await fs.mkdir(dir,{recursive:true});await fs.writeFile(file,answer);
    const bucket=new OfflineBucket('tencent-cos');
    const profile={...connection({kind:'tencent-cos',name:'synthetic',region:'ap-guangzhou',bucket:'scope-1250000000',
        prefix:'samples/'+filePrefix}),id:randomUUID(),targetFingerprint:hash('test-target'),revision:1,credentialRevision:1};
    const [accessKeyId,secretAccessKey,sessionToken]=[randomUUID(),randomUUID(),randomUUID()+'+/='];
    const state={enabled:true,reads:0,now:Date.now(),allowed:true,transport:bucket.transport as Transport,
        beforeSecret:async()=>{},revision:2};
    const events:FileCompletion[]=[];
    const services:FileAssistantService[]=[];
    const captureFileGrant=async(cwd:string,current:()=>boolean):Promise<FileRequestScope|undefined>=>{
        if (!state.enabled || !current() || cwd!==root) return;
        const revision=state.revision;
        return {root,key:hash(root),profile,grantRevision:revision,access,policyRevision:filePolicyRevision,storageId:profile.id,
            testedAt:state.now,ttlMinutes:access==='public'?null:60,extensions:fileExtensions,
            ownsDirectory:()=>state.allowed,
            async assertCurrent(){if (!current() || !state.enabled || revision!==state.revision) throw new CloudError('SCOPE_CHANGED');},
            async credentials(){state.reads++;await state.beforeSecret();return {mode:'temporary',accessKeyId,secretAccessKey,sessionToken,expiresAtMs:Date.now()+7200000};}};
    };
    const open=()=>{
        const service=new FileAssistantService(home,{captureFileGrant},{now:()=>state.now,completed:event=>events.push(event),
            storage:{transport:(req,s)=>state.transport(req,s)}});
        services.push(service);return service;
    };
    const service=open();
    t.after(async()=>{services.forEach(s=>s.dispose());await fs.rm(base,{recursive:true,force:true});});
    function submission(message=text,patch:Partial<FileTask>={}):FileSubmission {
        const task:FileTask={cwd:root,area:'main',conversationId:'chat',generation:'session-1',cliGeneration:'cli-1',
            taskId:randomUUID(),revision:1,executionId:randomUUID(),...patch};
        return {source:'user',task,text:message,current:()=>task};
    }
    async function admit(input=submission(),host=service) {
        const turn=await host.admit(input);assert.ok(turn);return turn;
    }
    const invoke=async(input=submission(),host=service)=>(await admit(input,host)).invoke(command,signal);
    const methods=()=>bucket.calls.map(c=>c.method);
    return {bucket,state,events,base,root,dir,home,file,open,service,submission,admit,invoke,methods,captureFileGrant};
}

function toolMessage(id:string,call:string):ChatMessage {
    return {id,role:'assistant',pending:true,createdAt:123,segments:[{kind:'tool',id:'tool:'+call,responseCallId:call,
        requestId:'request',tool:{name:FILE_TOOL,status:'running',input:{file_path:'report.txt'},summary:'upload_file'}}]};
}
async function settled(check:()=>boolean|Promise<boolean>) {
    const deadline=Date.now()+3000;
    while (!await check()) {
        if (Date.now()>deadline) assert.fail('timed out waiting for a host-only result');
        await new Promise(resolve=>setTimeout(resolve,10));
    }
}

for (const access of ['public','signed'] as const) test(`D06 ${access}: anchored event without final reply, duplicate, expiry, remount and no extra upload`,async t=>{
    const f=await fixture(t,access),sid=randomUUID(),call=randomUUID();
    const owner=toolMessage('assistant',call),history=[owner],frames:FileFrame[]=[];
    let target='session-1',visible=true;
    const runtime={data:{cwd:f.root,conversationId:'chat',cliSessionId:sid,messages:history},remoteTarget:()=>target} as RemoteRuntime;
    const {captureFileGrant}=f;
    const service=new FileAssistantService(f.home,{captureFileGrant},{storage:{transport:f.bucket.transport},
        completed:event=>{f.events.push(event);ledger.completed(event);},now:()=>f.state.now});
    const ledger=new FileResults(service.receipts,{captureFileGrant},{now:()=>f.state.now});
    const mount=()=>new FilePresentation(ledger,runtime,'main',id=>visible && id===owner.id,async frame=>{frames.push(frame);return true;});
    let viewer=mount();t.after(()=>{viewer.dispose();ledger.dispose();service.dispose();});
    const latest=()=>frames.filter((m):m is Extract<FileFrame,{type:'fileAssistant/results'}>=>m.type==='fileAssistant/results').at(-1);
    const view=viewer.observe({type:'session/init',messages:history})!;
    const turn=await f.admit(f.submission(),service);
    const result=await turn.invoke(command,signal,{callHash:digest([call]),sessionHash:digest([sid])});
    assert.equal(result.status,'ready');assert.equal(f.events.length,1);
    const event=f.events[0];await settled(()=>!!latest()?.rows.length);
    const first=latest()!.rows[0],id='file-result-'+result.operationId;
    assert.equal(first.id,id);assert.equal(first.segmentId,'tool:'+call);assert.equal(first.createdAt,event.receipt.completedAt);
    assert.ok(first.fileResult.url===event.url && !!event.url);assert.ok(owner.pending && owner.segments.length===1 && history.length===1);
    await settled(async()=>(await service.receipts.read(event.scope))[0].delivery==='recorded');
    const copy={type:'fileAssistant/copy' as const,id,view,requestId:randomUUID()};
    let clipboard='';await viewer.copy(copy,async value=>{clipboard=value;});assert.ok(clipboard===event.url);
    await viewer.copy({...copy,view:randomUUID()},async()=>assert.fail());
    await viewer.copy({...copy,url:'https://invalid.example/'} as typeof copy,async()=>assert.fail());
    await viewer.copy({...copy,id:'file-result-'+randomUUID()},async()=>assert.fail());
    assert.equal((frames.at(-1) as {ok:boolean}).ok,false);
    const count=frames.length;ledger.completed(event);ledger.completed(event);
    await settled(()=>frames.length>count);assert.equal(latest()!.rows.length,1);assert.equal(latest()!.rows[0].id,id);
    const extra={kind:'markdown' as const,text:'after'};owner.segments.push(extra);
    viewer.observe({type:'message/patch',id:owner.id,segments:[extra]});
    const noUrls=JSON.stringify(history);assert.ok(!noUrls.includes('https:') && !noUrls.includes('file-result-'));
    viewer.dispose();viewer=mount();const remount=viewer.observe({type:'session/init',messages:history});
    await settled(()=>latest()?.view===remount);assert.equal(latest()!.rows[0].createdAt,first.createdAt);
    assert.ok(latest()!.rows[0].fileResult.url===event.url);
    visible=false;clipboard='';await viewer.copy({...copy,view:remount!},async value=>{clipboard=value;});assert.equal(clipboard,'');
    visible=true;target='different';await viewer.copy({...copy,view:remount!},async()=>assert.fail());target='session-1';
    const afterRestart=new FileResults(f.open().receipts,{captureFileGrant},{now:()=>f.state.now});t.after(()=>afterRestart.dispose());
    const read=async (messages:ChatMessage[]=history)=> (await afterRestart.list(runtime,'main',placements(messages),()=>true)).rows;
    const recovered=await read();assert.equal(recovered.length,1);assert.equal(recovered[0].id,id);
    if (access==='signed') {assert.equal(recovered[0].fileResult.status,'unavailable');assert.ok(!recovered[0].fileResult.url);}
    else assert.ok(recovered[0].fileResult.url===event.url);
    assert.equal((await read([owner,toolMessage('forged',call)])).length,0);
    assert.equal((await read([{...owner,segments:[{kind:'markdown',text:'fileResult'}]}])).length,0);
    assert.equal((await afterRestart.list(runtime,'parallel',placements(history),()=>true)).rows.length,0);
    runtime.data.cliSessionId=randomUUID();assert.equal((await read()).length,0);runtime.data.cliSessionId=sid;
    f.state.now+=receiptLifetime;assert.equal((await read())[0].fileResult.status,'expired');
    ledger.refresh();await settled(()=>latest()?.rows[0]?.fileResult.status==='expired');
    assert.ok(!latest()!.rows[0].fileResult.url);f.state.enabled=false;ledger.refresh();await settled(()=>latest()?.rows.length===0);
    assert.deepEqual(f.methods(),['PUT','HEAD','HEAD']);assert.equal(f.state.reads,1);
});

test('D06: main and parallel host windows share neither URLs nor current assistant rows, even on matching call IDs',async t=>{
    const f=await fixture(t,'public'),call=randomUUID(),sid=randomUUID(),generation=randomUUID();
    const {ChatViewHost}=await import('../../chat/chatViewHost');
    const {EditorChatRuntime}=await import('../../editorChat/runtime');
    const {ConversationWindow}=await import('../../editorChat/conversationWindow');
    const entry=await import('../../cloudStorage/entry'),runtime=await import('../../runtime');
    const {chatSessionState:live,parseSessionJsonl,sanitizePersistedChatMessages}=await import('../../chatRuntime/chatSession');
    const {mainRemoteRuntime}=await import('../../remoteWorkspace/mainRuntime');
    const old={...live};
    const ledger=new FileResults(f.service.receipts,{captureFileGrant:f.captureFileGrant});
    t.mock.method(entry,'fileResults',()=>ledger);
    t.mock.method(mainRemoteRuntime as Required<RemoteRuntime>,'localFileRoot',()=>f.root);
    const mainTool=toolMessage('main',call),parallelTool=toolMessage('parallel',call);
    Object.assign(live,{messages:[mainTool],sessionId:sid,queueGeneration:generation,cwd:f.root,remoteTargetEpoch:randomUUID(),activeAssistantMessageId:mainTool.id});
    const main=new ChatViewHost({} as any);runtime.setChatViewHost(main);
    const frames:any[][]=[[],[],[]];
    const webview=(index:number)=>({postMessage:async({message}:any)=>{frames[index].push(structuredClone(message));return true;}});
    (main as any).target={view:{},webview:webview(0)};
    const editor=Object.assign(Object.create(EditorChatRuntime.prototype),{fileViews:new Map(),viewReady:true,closed:false,
        data:{cwd:f.root,conversationId:'parallel-id',messages:[parallelTool],queueGeneration:generation,cliSessionId:sid,draft:{text:'draft'}},
        presentations:new Map([['left:1',{webview:webview(1)}],['editor:2',{webview:webview(2)}]]),historyWindow:new ConversationWindow(),
        send:async()=>assert.fail('unexpected model continuation'),submitOwned:async()=>assert.fail('unexpected model submission')});
    const messaging=await import('../../chatRuntime/chatMessaging');
    t.mock.method(messaging,'sendUserMessageToCli',async()=>assert.fail('unexpected CLI call'));
    t.after(()=>{runtime.setChatViewHost(undefined);main.dispose();Object.assign(live,old);
        for (const view of editor.fileViews.values()) view.dispose();ledger.dispose();});
    const initial={type:'session/init' as const,messages:live.messages,cliPath:''};
    await main.postMessage(initial);editor.historyWindow.latest(editor.data.messages);
    editor.post({...initial,messages:editor.data.messages});
    const emit=async(area:FileTask['area'])=>{
        const input=f.submission(text,{area,conversationId:area==='main'?'main':'parallel-id',generation});
        const result=await (await f.admit(input)).invoke(command,signal,{callHash:digest([call]),sessionHash:digest([sid])});
        ledger.completed(f.events.at(-1)!);return 'file-result-'+result.deliveryId;
    };
    const list=(i:number):FileDisplay[]=>frames[i].filter(m=>m.type==='fileAssistant/results').at(-1)?.rows ?? [];
    const mainId=await emit('main');await settled(()=>list(0).length===1);
    assert.equal(list(0)[0].id,mainId);assert.equal(list(1).length+list(2).length,0);
    const otherId=await emit('parallel');await settled(()=>list(1).length===1 && list(2).length===1);
    for (const index of [1,2]) {assert.equal(list(index)[0].id,otherId);assert.ok(list(index)[0].fileResult.url===f.events[1].url);}
    assert.notEqual(mainId,otherId);assert.ok(list(0)[0].fileResult.url===f.events[0].url);
    const clipboard:string[]=[];const vs=require('vscode');const oldClipboard=vs.env.clipboard;
    vs.env.clipboard={writeText:async(str:string)=>{clipboard.push(str);}};t.after(()=>{vs.env.clipboard=oldClipboard;});
    const copy={type:'fileAssistant/copy',id:otherId,view:frames[1][0].fileView,requestId:randomUUID()};
    await editor.receive(copy,'editor:2');assert.equal(clipboard.length,0);
    await editor.receive(copy,'left:1');assert.ok(clipboard[0]===f.events[1].url);
    const patch={kind:'markdown' as const,text:'continued'};
    mainTool.segments.push(patch);await main.postMessage({type:'message/patch',id:mainTool.id,segments:[patch],pending:true});
    (main as any).flushPatchQueue();
    assert.equal(live.activeAssistantMessageId,mainTool.id);assert.ok(mainTool.pending);assert.equal(live.messages.length,1);
    assert.equal(editor.data.messages.length,1);assert.equal(editor.data.draft.text,'draft');
    assert.ok(!JSON.stringify(sanitizePersistedChatMessages(live.messages)).includes('https://'));
    const file=join(f.base,'history.jsonl');
    await fs.writeFile(file,JSON.stringify({uuid:randomUUID(),type:'assistant',sessionId:sid,timestamp:Date.now(),
        message:{role:'assistant',id:'native',content:[{type:'tool_use',name:FILE_TOOL,id:call,input:command}]}})+'\n');
    const history=await parseSessionJsonl(file);assert.ok(!JSON.stringify(history).includes('export/'));
    live.messages=history;live.remoteTargetEpoch=randomUUID();
    await main.postMessage({...initial,messages:history,replace:true});
    await settled(()=>list(0)[0]?.segmentId===call);
    assert.equal(list(0)[0].id,mainId);assert.equal(list(0)[0].createdAt,f.events[0].receipt.completedAt);
    assert.ok(frames.flat().every(m=>!m.type.startsWith('queue/') && m.type!=='message/append' && m.type!=='chat/running'));
    assert.equal(f.methods().filter(m=>m==='PUT').length,2);
});

test('D06: user instruction through the owned file channel posts to the originating chat without an assistant final',async t=>{
    const f=await fixture(t),call=randomUUID(),session=randomUUID(),message=toolMessage('in-progress',call);
    const {captureFileInput,ownedFileServer,spawnFileChannel}=await import('../host');
    const {FILE_CAPABILITY_ENV}=await import('../bridge');
    const entry=await import('../../cloudStorage/entry');
    const {onRemoteChange}=await import('../../remoteWorkspace/registry');
    const auth={captureFileGrant:f.captureFileGrant}, frames:FileFrame[]=[];
    let persisted=false,notifications=0;
    const runtime={data:{cwd:f.root,messages:[message],conversationId:'chat',cliSessionId:session},remoteTarget:()=> 'session-1',
        persistFileAnchor:async(id:string,current:()=>boolean)=>persisted=id===call && current()} as RemoteRuntime;
    const service=new FileAssistantService(f.home,auth,{storage:{transport:async(req,s)=>{
        assert.ok(persisted);return f.bucket.transport(req,s);
    }},completed:(event,epoch)=>{f.events.push(event);ledger.completed(event,epoch);}});
    const ledger=new FileResults(service.receipts,auth);
    const display=new FilePresentation(ledger,runtime,'parallel',()=>true,async frame=>{frames.push(frame);return true;});
    const release=onRemoteChange(change=>{if (change?.owner===runtime && change.reason==='final') notifications++;});
    t.mock.method(entry,'fileAssistantAuthorization',()=>auth as any);t.mock.method(entry,'fileAssistantService',()=>service);
    const env:NodeJS.ProcessEnv={};
    const channel=spawnFileChannel({enabled:true,cliPath:process.execPath,cwd:f.root,cliArgs:[],cliEnv:{},transport:'streamJsonStdio',
        mcpServers:{llsccaiFileAssistant:ownedFileServer({type:'stdio',command:process.execPath})}},()=>true,env)!;
    t.after(()=>{release();channel.close();display.dispose();ledger.dispose();service.dispose();});
    display.observe({type:'session/init',messages:[]});
    display.observe({type:'message/patch',id:message.id,segments:message.segments});
    channel.begin(captureFileInput(runtime,'parallel',text),randomUUID(),()=>true);
    channel.observe(call,FILE_TOOL,command);
    const tool=await channel.request(env[FILE_CAPABILITY_ENV])!(command,signal);
    assert.equal(tool.isError,false);assert.ok(!JSON.stringify(tool).includes('https:'));
    await settled(()=>frames.length>0);
    const frame=frames[0];assert.ok(frame.type==='fileAssistant/results' && frame.rows.length===1);
    assert.ok(frame.rows[0].fileResult.url===f.events[0].url && !!f.events[0].url);assert.equal(notifications,1);
    assert.equal(f.events[0].type,'fileAssistant/completed');assert.equal(runtime.data.messages.length,1);
    assert.ok(message.pending && message.segments.length===1);assert.equal(f.methods().filter(m=>m==='PUT').length,1);
    await settled(async()=>(await service.receipts.read(f.events[0].scope))[0].delivery==='recorded');
    const saved=await fs.readFile(join(f.home,(await fs.readdir(f.home,{recursive:true})).find(path=>path.endsWith('.json'))!),'utf8');
    for(const marker of ['https://',call,session,text,command.file_path,f.events[0].url!])assert.ok(!saved.includes(marker));
});

test('D06: late connection events cannot expose a private address to a replacement binding or new epoch',async t=>{
    const f=await fixture(t),call=randomUUID();
    const remote={account:'A',computerId:'B',binding:'C',target:'original',targetVersion:1,epoch:'first'};
    let current:FileTask['remote']={...remote};
    const history=[toolMessage('a',call)];
    const runtime={data:{messages:history,cwd:f.root,conversationId:'chat'},remoteTarget:()=>remote.target} as RemoteRuntime;
    const ledger=new FileResults(f.service.receipts,{captureFileGrant:f.captureFileGrant},{remote:()=>current});
    t.after(()=>ledger.dispose());
    const input=f.submission(text,{remote,generation:remote.target});
    const result=await (await f.admit(input)).invoke(command,signal,{callHash:digest([call])});
    const event=f.events[0];ledger.completed(event,remote.epoch);
    const read=async()=>ledger.list(runtime,'main',placements(history),()=>true);
    const first=await read();assert.ok(first.rows[0].fileResult.url===event.url && !!event.url);
    const before=f.methods().length;
    current=undefined;ledger.disconnect();assert.ok(!first.current());assert.equal((await read()).rows.length,0);
    current={...remote,epoch:'second'};
    const second=await read();assert.equal(second.rows[0].fileResult.status,'unavailable');
    assert.equal(second.rows[0].id,'file-result-'+result.deliveryId);assert.equal(second.rows[0].fileResult.url,undefined);
    ledger.completed(event,remote.epoch);assert.equal((await read()).rows[0].fileResult.url,undefined);
    for(const changed of [{account:'other'},{binding:'replacement'},{computerId:'other'},{targetVersion:2}]) {
        current={...remote,...changed};assert.equal((await read()).rows.length,0);
    }
    assert.equal(f.methods().length,before);
});

for (const origin of ['local','remote'] as const) test(`D07 ${origin}: current audience, ACK proof, replay and reconnect never re-sign`,async t=>{
    const f=await fixture(t),sid=randomUUID(),call=randomUUID(),history=[toolMessage('anchor',call)];
    const {fileAudience}=await import('../host');
    const {fileDelivery,indexFiles}=await import('../../remoteWorkspace/fileRecords');
    const original={account:randomUUID(),computerId:randomUUID(),binding:randomUUID(),epoch:randomUUID(),target:'session-1',targetVersion:2};
    let audience:FileTask['remote']=original;
    const runtime={data:{messages:history,cwd:f.root,conversationId:'chat',cliSessionId:sid},remoteTarget:()=>original.target} as RemoteRuntime;
    const ledger=new FileResults(f.service.receipts,{captureFileGrant:f.captureFileGrant},{remote:()=>audience,now:()=>f.state.now});
    t.after(()=>ledger.dispose());
    const live=()=>true,area='main', anchors=placements(history);
    const grant=await ledger.channel(runtime,area,live);assert.ok(grant);
    const remote=origin==='remote'? original : undefined;
    const result=await (await f.admit(f.submission(text,{remote}))).invoke(command,signal,{callHash:digest([call]),sessionHash:digest([sid]),
        audience:fileAudience(original),audienceEpoch:original.epoch});
    const event=f.events[0];ledger.completed(event,remote?.epoch);
    const before=f.methods().length;
    const delivery=async()=> (await f.service.receipts.read(event.scope))[0].delivery;
    const read=async(stamp=grant)=>ledger.list(runtime,area,anchors,live,stamp);
    const first=await read();assert.ok(first.current());assert.equal(first.rows.length,1);
    const id='file-result-'+result.deliveryId;
    const snapshot={records:[...indexFiles(first.rows).values()]};
    assert.ok(snapshot.records[0].fileResult?.linkRef===hash(event.url!) && !JSON.stringify(snapshot).includes('https:'));
    const pair=fileDelivery(first.rows,snapshot);assert.deepEqual(pair.ids,[id]);assert.ok(pair.links[0].url===event.url);
    assert.equal(await delivery(),'pending');
    for (const delta of [{account:'changed'},{computerId:'other'},{targetVersion:3},{binding:'rebound'}]) {
        audience={...original,...delta};const changed=await ledger.channel(runtime,area,live);assert.ok(changed && changed!==grant);
        assert.equal((await read()).rows.length,0);assert.equal((await read(changed)).rows.length,0);
        await ledger.synced(runtime,area,grant,[id],live);assert.equal(await delivery(),'pending');
    }
    audience=original;
    assert.equal((await ledger.list(runtime,'parallel',anchors,live,grant)).rows.length,0);
    assert.equal((await ledger.list(runtime,area,[...anchors,...anchors],live,grant)).rows.length,0);
    runtime.data.cliSessionId='other';assert.equal((await read()).rows.length,0);
    runtime.data.cliSessionId=sid;
    await ledger.synced(runtime,area,grant,['other'],live);assert.equal(await delivery(),'pending');
    await first.record();assert.equal(await delivery(),'recorded');
    await ledger.synced(runtime,area,grant,[id],live);assert.equal(await delivery(),'synced');
    await first.record();assert.equal(await delivery(),'synced');
    audience=undefined;ledger.disconnect();assert.equal((await read()).rows.length,0);
    audience={...original,epoch:'new'};assert.equal(await ledger.channel(runtime,area,live),grant);
    ledger.completed(event,remote?.epoch);
    const recovered=(await read()).rows[0];assert.equal(recovered.id,id);assert.equal(recovered.fileResult.status,'unavailable');
    assert.ok(!recovered.fileResult.url);assert.equal(recovered.createdAt,first.rows[0].createdAt);
    f.state.now=event.receipt.expiresAt!;assert.equal((await read()).rows[0].fileResult.status,'expired');
    f.state.revision++;assert.notEqual(await ledger.channel(runtime,area,live),grant);assert.equal((await read()).rows.length,0);
    assert.equal(f.methods().length,before);
});

test('D06: unmounted completion, interrupted display, lost recording checkpoint and native anchor recovery',async t=>{
    const f=await fixture(t,'public'),call=randomUUID(),msg=toolMessage('before',call);
    const runtime={data:{messages:[msg],cwd:f.root,conversationId:'chat'},remoteTarget:()=> 'session-1'} as RemoteRuntime;
    const ledger=new FileResults(f.service.receipts,{captureFileGrant:f.captureFileGrant});
    const result=await (await f.admit()).invoke(command,signal,{callHash:digest([call])});
    const event=f.events[0];ledger.completed(event);t.after(()=>ledger.dispose());
    const persisted=async()=> (await f.service.receipts.read(event.scope))[0];
    assert.equal((await persisted()).delivery,'pending');
    let posts=0;
    const failed=new FilePresentation(ledger,runtime,'main',()=>true,async()=>{posts++;return false;});
    failed.observe({type:'session/init',messages:[msg]});await settled(()=>posts>0);failed.dispose();
    assert.equal((await persisted()).delivery,'pending');
    const save=t.mock.method(f.service.receipts,'save',async()=>{throw Error('checkpoint unavailable');});
    const list=await ledger.list(runtime,'main',placements([msg]),()=>true);await list.record();save.mock.restore();
    assert.equal((await persisted()).delivery,'pending');
    const next=await ledger.list(runtime,'main',placements([msg]),()=>true);await next.record();
    assert.equal((await persisted()).delivery,'recorded');assert.equal(next.rows[0].id,'file-result-'+result.operationId);
    assert.equal(next.rows[0].createdAt,list.rows[0].createdAt);
    assert.deepEqual(f.methods(),['PUT','HEAD','HEAD']);
});

for (const fault of ['failed','unknown','uploaded_no_link'] as const) test(`D06: ${fault} rehydrates without a copyable URL`,async t=>{
    const f=await fixture(t),call=randomUUID(),msg=toolMessage('a',call);
    const runtime={data:{messages:[msg],cwd:f.root,conversationId:'chat'},remoteTarget:()=> 'session-1'} as RemoteRuntime;
    const ledger=new FileResults(f.service.receipts,{captureFileGrant:f.captureFileGrant});t.after(()=>ledger.dispose());
    let heads=0;
    if(fault==='failed') f.state.beforeSecret=async()=>{throw new CloudError('SECRET_UNAVAILABLE');};
    f.state.transport=async(req,s)=>{
        if (req.method==='HEAD' && ++heads===(fault==='unknown'?1:2)) throw new CloudError('STORAGE_TIMEOUT');
        return f.bucket.transport(req,s);
    };
    const result=await (await f.admit()).invoke(command,signal,{callHash:digest([call])});assert.equal(result.status,fault);
    const list=await ledger.list(runtime,'main',placements([msg]),()=>true);
    assert.equal(list.rows.length,1);assert.equal(list.rows[0].fileResult.status,fault);assert.equal(list.rows[0].fileResult.url,undefined);
    assert.ok(f.methods().filter(m=>m==='PUT').length<=1);
});

for (const [language,message] of [
    ['zh-CN','工作区里有份 PDF，帮我发个链接？'],
    ['zh-TW','第二份就好'],
    ['en','The one in exports, please.\nCan you share a link?'],
    ['ja','そのレポートのリンクをください'],
    ['ko','두 번째 파일로 해 주세요'],
    ['fr','Le deuxième, merci !'],
    ['de','Den zweiten Bericht bitte.']
]) test(`D04 ${language}: the observed tool path does not need to appear in the prompt`,async t=>{
    const {admit,submission,state,methods}=await fixture(t);
    const turn=await admit(submission(message));
    assert.equal(turn.action,'upload');assert.ok(await turn.permits(command));
    assert.equal(state.reads,0);assert.deepEqual(methods(),[]);
    assert.equal((await turn.invoke(command,signal)).status,'ready');
    assert.deepEqual(methods(),['PUT','HEAD','HEAD']);
});

test('D04: link and status requests still use receipts, not a new file upload',async t=>{
    assert.deepEqual(fileIntent('再发一次上次的公网路径'),{action:'resign'});
    assert.deepEqual(fileIntent('核对上次上传状态'),{action:'verify'});
    const {admit,submission,state,methods}=await fixture(t);
    for (const [message,action] of [['重发 `export/report.txt` 的链接','resign'],['check upload status of export/report.txt','verify']]) {
        const turn=await admit(submission(message));
        assert.equal(turn.action,action);assert.equal(turn.path,command.file_path);
        assert.equal(await turn.permits({file_path:'wrong.txt'}),false);
        assert.equal((await turn.invoke({file_path:'wrong.txt'},signal)).code,'FILE_TARGET_MISMATCH');
        assert.equal((await turn.invoke(command,signal)).code,'RECEIPT_MISSING');
    }
    assert.equal(state.reads,0);assert.deepEqual(methods(),[]);
});

test('D04: no upload from a non-user source, disabled grant, stale execution or binding',async t=>{
    const f=await fixture(t),{service,submission,admit,state,methods}=f;
    assert.equal(await service.admit({...submission(),source:'tool'} as unknown as FileSubmission),undefined);
    assert.equal(await service.admit(submission('   ')),undefined);
    state.enabled=false;assert.equal(await service.admit(submission('2')),undefined);state.enabled=true;
    const turn=await admit(submission('2'));
    assert.equal((await turn.invoke({file_path:'../report.txt'},signal)).code,'FILE_BLOCKED');
    assert.equal((await turn.invoke({...command,approved:true},signal)).code,'FILE_INVALID');
    const remote={account:'A',computerId:'B',binding:'C',target:'D',targetVersion:1,epoch:'e'};
    const input=submission(text,{remote,queueId:'Q'});
    for (const patch of [{conversationId:'chat2'},{area:'parallel' as const},{taskId:'new'},{revision:2},
        {cliGeneration:'new'},{generation:'new'},{queueId:'another'},{executionId:'changed'},
        ...Object.keys(remote).map(key=>({remote:{...remote,[key]:key==='targetVersion'?2:'new'}}))]) {
        let current=input.task;
        const old=await admit({...input,current:()=>current});
        current={...input.task,...patch};
        assert.equal((await old.invoke(command,signal)).code,'SCOPE_CHANGED');
        current=input.task;
        assert.equal((await old.invoke(command,signal)).code,'SCOPE_CHANGED');
    }
    assert.equal(state.reads,0);assert.deepEqual(methods(),[]);
});

for (const [area,choice] of [['main','季度报告 (终稿).pdf'],['parallel','2']] as const) {
    test(`D05 ${area}: select a PDF from context, then upload exactly the observed path with no second approval`,async t=>{
        const f=await fixture(t);
        const entry=await import('../../cloudStorage/entry');
        const {FILE_CAPABILITY_ENV}=await import('../bridge');
        const {captureFileInput,filePermission,ownedFileServer,spawnFileChannel,registerFileOwner}=await import('../host');
        t.mock.method(entry,'fileAssistantService',()=>f.service);
        t.mock.method(entry,'fileAssistantAuthorization',()=>({captureFileGrant:f.captureFileGrant}) as any);
        const name='季度报告 (终稿).pdf',args={file_path:'export/'+name},pdf=Buffer.from('%PDF-1.4\nstartxref\n8\n%%EOF\n');
        await fs.writeFile(join(f.dir,name),pdf);
        const runtime={data:{cwd:f.root,conversationId:'chat',cliSessionId:randomUUID()},remoteTarget:()=> 'session-1'} as RemoteRuntime;
        const binding=area==='parallel'?'binding':undefined;
        if (binding) t.after(registerFileOwner(()=>({account:'account',computerId:'pc',target:'session-1',targetVersion:1,binding,epoch:'epoch'})));
        const env:NodeJS.ProcessEnv={};
        const channel=spawnFileChannel({enabled:true,cliPath:process.execPath,cwd:f.root,cliArgs:[],cliEnv:{},transport:'streamJsonStdio',
            mcpServers:{llsccaiFileAssistant:ownedFileServer({type:'stdio',command:process.execPath})}},()=>true,env)!;
        t.after(()=>channel.close());
        const begin=(message:string)=>channel.begin(captureFileInput(runtime,area,message,binding),randomUUID(),()=>true);
        begin('文件助手开好了，工作区里的 PDF 帮我传一下试试？');
        channel.finishTurn(true);f.state.now+=301000;
        assert.deepEqual(f.methods(),[]);assert.equal(f.state.reads,0);
        begin(choice);
        const id=randomUUID();channel.observe(id,FILE_TOOL,args);
        const decision=await filePermission(channel,{type:'tool/permissionRequest',requestId:randomUUID(),toolUseId:id,toolName:FILE_TOOL,input:args,rawRequest:{}});
        assert.equal(decision.behavior,'allow');assert.equal(f.state.reads,0);
        const call=channel.request(env[FILE_CAPABILITY_ENV])!;
        assert.ok((await call({file_path:name},signal)).isError);assert.deepEqual(f.methods(),[]);
        assert.equal((await call(args,signal)).isError,false);
        assert.equal(f.events.length,1);assert.equal(f.events[0].receipt.object.name,name);
        assert.ok(f.bucket.calls[0].body?.equals(pdf));assert.deepEqual(f.methods(),['PUT','HEAD','HEAD']);
    });
}

test('D05: actual scoped file channel with no approval UI, exact dispatch, duplicate calls, disabled grant and one PUT',async t=>{
    const {root,state,methods,events,captureFileGrant,service}=await fixture(t);
    const entry=await import('../../cloudStorage/entry');
    const {FILE_TOOL,FILE_CAPABILITY_ENV}=await import('../bridge');
    const {captureFileInput,filePermission,ownedFileServer,spawnFileChannel}=await import('../host');
    t.mock.method(entry,'fileAssistantService',()=>service);
    t.mock.method(entry,'fileAssistantAuthorization',()=>({captureFileGrant}) as any);
    const runtime={data:{cwd:root,conversationId:'main'},remoteTarget:()=> 'main:fixture'} as import('../../remoteWorkspace/registry').RemoteRuntime;
    const env:NodeJS.ProcessEnv={};
    const channel=spawnFileChannel({enabled:true,cliPath:process.execPath,cwd:root,cliArgs:[],cliEnv:{},transport:'streamJsonStdio',
        mcpServers:{llsccaiFileAssistant:ownedFileServer({type:'stdio',command:process.execPath})}},()=>true,env)!;
    t.after(()=>channel.close());
    function ask(id:string){return filePermission(channel,{type:'tool/permissionRequest',toolName:FILE_TOOL,toolUseId:id,input:command,requestId:randomUUID(),rawRequest:{}});}
    const invoke=()=>channel.request(env[FILE_CAPABILITY_ENV])!(command,signal);
    const begin=(message:string)=>channel.begin(captureFileInput(runtime,'main',message),randomUUID(),()=>true);
    begin('上传文件');channel.observe('selected',FILE_TOOL,command);assert.equal((await ask('selected')).behavior,'allow');
    channel.finishTurn(true);assert.deepEqual(methods(),[]);
    begin(command.file_path);channel.observe('one',FILE_TOOL,command);
    assert.equal((await ask('one')).behavior,'allow');assert.equal(state.reads,0);
    assert.equal((await invoke()).isError,false);
    channel.observe('two',FILE_TOOL,command);assert.equal((await invoke()).isError,false);
    assert.equal(events.length,1);assert.deepEqual(methods(),['PUT','HEAD','HEAD']);
    channel.finishTurn(true);
    begin('Generate a report');
    channel.observe('w','Write',{file_path:join(root,command.file_path),content:answer});channel.finishCall('w',true);
    channel.finishTurn(true);begin('上传这个文件');channel.observe('generated',FILE_TOOL,command);
    assert.equal((await ask('generated')).behavior,'allow');
    channel.finishTurn(true);begin('Generate two files');
    for (const id of ['w1','w2']) {
        channel.observe(id,'Write',{file_path:join(root,id+'.txt'),content:answer});channel.finishCall(id,true);
    }
    channel.finishTurn(true);begin('第二个');channel.observe('many',FILE_TOOL,command);
    assert.equal((await ask('many')).behavior,'allow');
    begin(text);channel.observe('three',FILE_TOOL,command);assert.equal((await ask('three')).behavior,'allow');
    state.revision++;assert.ok((await invoke()).isError);assert.equal(methods().length,3);
});

for (const access of ['signed','public'] as const) test(`D04 ${access}: durable single operation; renew only the original object`,async t=>{
    const {submission,admit,invoke,open,methods,bucket,events,home,file,root}=await fixture(t,access);
    const input=submission(),turn=await admit(input);
    const [result,copy]=await Promise.all([turn.invoke(command,signal),turn.invoke(command,signal)]);
    assert.equal(result.status,'ready');assert.deepEqual(result,copy);assert.equal(events.length,1);
    assert.ok(events[0].url?.startsWith('https://'));
    if (access==='signed') {
        assert.ok(result.expiresAt && !result.url && events[0].url!.includes('?'));
    } else assert.ok(result.url===events[0].url && !result.url!.includes('?'));
    assert.equal(events[0].receipt.delivery,'pending');
    assert.deepEqual(methods(),['PUT','HEAD','HEAD']);
    assert.ok(bucket.calls[0].body!.equals(Buffer.from(answer)));
    await fs.unlink(file);
    const replay=await invoke(input,open());
    assert.equal(replay.operationId,result.operationId);assert.equal(replay.status,'ready');
    assert.equal(methods().length,3);assert.equal(events.length,1);
    const renewed=await invoke(submission('再发一次上次的公网路径'),open());
    assert.equal(renewed.operationId,result.operationId);assert.notEqual(renewed.deliveryId,result.deliveryId);
    assert.equal(renewed.status,'ready');assert.equal(events.length,2);
    assert.deepEqual(methods(),['PUT','HEAD','HEAD','HEAD']);
    assert.ok(bucket.calls.every(call=>call.url.pathname===bucket.calls[0].url.pathname));
    const disk=await fs.readFile(join(home,(await fs.readdir(home,{recursive:true})).find(s=>s.endsWith('.json'))!),'utf8');
    for (const marker of ['https://',root,answer,text,command.file_path,'?','sessionToken','secretAccessKey']) assert.ok(!disk.includes(marker));
});

test('D04: reject absolute paths, hidden data, credential names, traversal, reserved devices and unsafe components',()=>{
    for (const bad of ['/file.txt','C:/file.txt','\\\\server\\folder\\x.txt','~/x.txt','../x.txt','sub/../x.txt','././x.txt',
        '.LLSOAI/x.txt','.git/x.md','chat-queues/input.md','mobile-inputs/a.txt','my.attachments/a.txt',
        'credentials.json','secret.txt','x.pem.txt','auth/api-key.txt','NUL.txt','sub./x.md','x.txt:stream',
        'file*.txt','file\0.txt','test.exe','x.sh','x.zip','x.svg','x.html','file://abc.txt']) {
        assert.throws(()=>sharePath(bad),CloudError);
    }
    assert.equal(sharePath('./exports/周报.MD'),'exports/周报.MD');
});

test('D04: links, cross-root ownership, invalid content, secrets and stale generated files fail before credential access',async t=>{
    const f=await fixture(t);
    const {root,file,dir,state,methods,admit,submission,invoke}=f;
    const alias=join(root,'alias');await fs.symlink(dir,alias,'dir');
    const link=join(dir,'leaf.txt');await fs.symlink(file,link,'file');
    for (const path of ['alias/report.txt','export/leaf.txt','export/missing.txt']) {
        const turn=await admit(submission(`upload ${path}`));
        assert.equal((await turn.invoke({file_path:path},signal)).status,'failed');
    }
    const hard=join(root,'hard.txt');await fs.link(file,hard);
    assert.equal((await invoke()).code,'FILE_BLOCKED');await fs.unlink(hard);
    state.allowed=false;assert.equal((await invoke()).code,'FILE_BLOCKED');state.allowed=true;
    const declared={path:command.file_path,sha256:hash('other')};
    assert.equal((await invoke({...submission('上传这个文件'),output:declared})).code,'FILE_CHANGED');
    const badContent=[Buffer.alloc(0),Buffer.from([0xff]),Buffer.from('bad\0content'),Buffer.alloc(2*1024*1024+1),
        Buffer.from('<html>not a document</html>'),Buffer.from('#!/bin/sh'),Buffer.from('-----BEGIN PRIVATE KEY-----'),
        Buffer.from(JSON.stringify({password:randomUUID()})),Buffer.from('Authorization: Bearer '+randomUUID())];
    for (const data of badContent) {
        await fs.writeFile(file,data);
        assert.equal((await invoke()).status,'failed');
    }
    for (const ext of ['png','pdf','json','gif','webp','jpg']) {
        const path=`export/report.${ext}`;await fs.writeFile(join(root,path),'not this format');
        const turn=await admit(submission(`upload ${path}`));
        assert.equal((await turn.invoke({file_path:path},signal)).code,'FILE_INVALID');
    }
    assert.deepEqual(methods(),[]);assert.equal(state.reads,0);
});

test('D04: path and permission are rechecked after snapshot and just before a conditional write',async t=>{
    const {file,dir,invoke,state,methods,root,captureFileGrant}=await fixture(t);
    const grant=await captureFileGrant(root,()=>true);assert.ok(grant);
    const snapshot=await readSource(grant,command.file_path,signal,()=>{});
    const replacement=join(dir,'replacement.txt');await fs.writeFile(replacement,answer);await fs.rename(replacement,file);
    await assert.rejects(snapshot.assertFile(),{code:'FILE_CHANGED'});
    assert.ok(snapshot.bytes.equals(Buffer.from(answer)));
    state.beforeSecret=async()=>{await fs.writeFile(file,'different');};
    assert.equal((await invoke()).code,'FILE_CHANGED');
    state.beforeSecret=async()=>{state.enabled=false;};
    assert.equal((await invoke()).code,'SCOPE_CHANGED');
    assert.deepEqual(methods(),[]);
});

for (const fault of ['lost','never-stored','head-timeout','foreign-object','no-link'] as const) {
    test(`D04: ${fault} never triggers a second PUT or a recursive recovery HEAD`,async t=>{
        const f=await fixture(t);
        const {state,submission,bucket,invoke,methods,open,events}=f;
        let heads=0;
        state.transport=async(req,s)=>{
            if (req.method==='PUT' && fault==='never-stored') throw Error('definitely not a receipt');
            const response=await bucket.transport(req,s);
            if (req.method==='PUT' && fault==='lost') throw Error('simulated loss');
            if (req.method==='HEAD') {
                heads++;
                if (fault==='head-timeout') throw new CloudError('STORAGE_TIMEOUT');
                if (fault==='foreign-object') response.headers[bucket.prefix+'meta-llsoai-upload-id']=randomUUID();
                if (fault==='no-link' && heads===2) throw new CloudError('STORAGE_UNAVAILABLE');
            }
            return response;
        };
        const input=submission();
        const result=await invoke(input);
        assert.equal(result.status,fault==='lost'?'ready':fault==='no-link'?'uploaded_no_link':'unknown');
        assert.equal(heads,fault==='no-link'?2:1);
        assert.equal(events.length,1);
        if (result.status!=='ready') assert.equal(events[0].url,undefined);
        const calls=methods().length;
        assert.equal((await invoke(input,open())).status,result.status);
        assert.equal(calls,methods().length);
        state.transport=bucket.transport;
        if (fault==='no-link') assert.equal((await invoke(submission('renew link for export/report.txt'))).status,'ready');
        if (fault==='head-timeout') assert.equal((await invoke(submission('核对上次上传状态'))).status,'verified');
        assert.ok(methods().filter(m=>m==='PUT').length<=1);
        assert.ok(new Set(bucket.calls.map(c=>c.url.pathname)).size<=1);
    });
}

test('D04: a filename, shorthand or long prompt can select an exact nested path without a clarification token',async t=>{
    const {admit,submission,methods,open}=await fixture(t);
    const other={file_path:'other.txt'};
    for (const message of ['report.txt','上传 report.txt','2','说明'.repeat(2200)+'\n发个链接？']) {
        const input=submission(message);
        const turn=await admit({...input,output:{path:other.file_path,sha256:hash('other')}});
        assert.ok(await turn.permits(command));
        assert.equal((await turn.invoke(command,signal)).status,'ready');
        assert.equal(await turn.permits(other),false);
        assert.equal((await turn.invoke(other,signal)).code,'FILE_TARGET_MISMATCH');
        const replay=await admit(input,open());
        assert.equal((await replay.invoke(other,signal)).code,'FILE_TARGET_MISMATCH');
    }
    assert.equal(methods().filter(method=>method==='PUT').length,4);
});

function gate() {
    let release!:()=>void;
    const wait=new Promise<void>(resolve=>{release=resolve;});
    return {wait,release};
}

test('D04: one operation per conversation across windows, two per host; cancelling before PUT releases slots',async t=>{
    const {submission,invoke,open,admit,state,methods}=await fixture(t);
    const entered=[gate(),gate()], release=gate();let readers=0;
    state.beforeSecret=async()=>{entered[readers++].release();await release.wait;};
    const first=await admit();
    const one=first.invoke(command,signal);await entered[0].wait;
    try {
        assert.equal((await invoke()).code,'FILE_BUSY');
        assert.equal((await invoke(submission(),open())).code,'FILE_BUSY');
        const remote={account:'user',computerId:'host',binding:'directory',target:'target',targetVersion:1,epoch:'epoch'};
        assert.equal((await invoke(submission(text,{remote}))).code,'FILE_BUSY');
        assert.equal((await invoke(submission(text,{remote}),open())).code,'FILE_BUSY');
        const two=invoke(submission(text,{conversationId:'other',area:'parallel'}));
        await entered[1].wait;
        assert.equal((await invoke(submission(text,{conversationId:'third'}))).code,'FILE_BUSY');
        first.cancel();release.release();
        assert.notEqual((await one).status,'ready');assert.equal((await two).status,'ready');
    } finally {release.release();}
    state.beforeSecret=async()=>{};
    assert.equal((await invoke()).status,'ready');
    assert.equal(methods().filter(m=>m==='PUT').length,2);
});

test('D04: combined snapshot and wire copies have a 40 MiB admission ceiling before the next allocation',async t=>{
    const {submission,admit,dir,state}=await fixture(t);
    const large=Buffer.alloc(11*1024*1024,32);
    large.write('%PDF-1.4\n');const end='\nstartxref\n8\n%%EOF\n';large.write(end,large.length-end.length);
    await fs.writeFile(join(dir,'large.pdf'),large);
    const cmd={file_path:'export/large.pdf'};
    const entered=gate(),release=gate();
    state.beforeSecret=async()=>{entered.release();await release.wait;};
    const first=await admit(submission('upload export/large.pdf'));
    const pending=first.invoke(cmd,signal);await entered.wait;
    try {
        const other=await admit(submission('upload export/large.pdf',{conversationId:'other'}));
        assert.equal((await other.invoke(cmd,signal)).code,'FILE_BUSY');
        assert.equal(state.reads,1);
    } finally {first.cancel();release.release();await pending;}
});

test('D04: cancelling after dispatch cannot release a URL or replay the file after restart',async t=>{
    const {submission,state,bucket,events,admit,open,invoke,methods}=await fixture(t);
    const input=submission(), controller=new AbortController();
    state.transport=async(req,s)=>{const result=await bucket.transport(req,s);controller.abort();return result;};
    const result=await (await admit(input)).invoke(command,controller.signal);
    assert.equal(result.status,'unknown');assert.equal(events.length,0);
    assert.equal((await invoke(input,open())).status,'unknown');
    assert.deepEqual(methods(),['PUT']);
});

test('D04: receipt corruption, aliasing, expiry and cross-binding reads do not sign or PUT',async t=>{
    const {submission,invoke,methods,state,open,home}=await fixture(t);
    const input=submission();const result=await invoke(input);assert.equal(result.status,'ready');
    const prior=methods().length;
    const changed={...input.task,executionId:randomUUID(),cliGeneration:'replacement'};
    assert.equal((await invoke({...input,task:changed,current:()=>changed},open())).operationId,result.operationId);
    const renew='再发一次上次的公网路径';
    assert.equal((await invoke(submission(renew,{generation:'other'}))).code,'RECEIPT_MISSING');
    state.now+=receiptLifetime;
    assert.equal((await invoke(submission(renew))).code,'RECEIPT_EXPIRED');
    state.now-=receiptLifetime;
    const path=join(home,(await fs.readdir(home,{recursive:true})).find(p=>p.endsWith('.json'))!);
    const raw=JSON.parse(await fs.readFile(path,'utf8'));
    raw.rows[0].object.uploadId=randomUUID();await fs.writeFile(path,JSON.stringify(raw));
    assert.equal((await invoke(input,open())).code,'RECEIPT_INVALID');
    await fs.link(path,path+'.copy');assert.equal((await invoke(submission(renew))).code,'RECEIPT_INVALID');
    assert.equal(methods().length,prior);
});

test('D04: failure to persist write intent blocks PUT; failure after PUT never initiates another transfer',async t=>{
    const {invoke,submission,open,methods,events}=await fixture(t);
    const checkpoint=require('../../sharedFiles/checkpoint') as typeof import('../../sharedFiles/checkpoint');
    const original=checkpoint.replaceCheckpoint;
    let phase='put_started';
    t.mock.method(checkpoint,'replaceCheckpoint',async(...args:Parameters<typeof original>)=>{
        if (JSON.parse(args[1]).rows.at(-1).phase===phase) throw Error('synthetic storage failure');
        return original(...args);
    });
    const blocked=await invoke();assert.equal(blocked.status,'failed');assert.deepEqual(methods(),[]);
    phase='stored';const input=submission();
    const unknown=await invoke(input);assert.equal(unknown.status,'unknown');
    assert.equal((await invoke(input,open())).status,'unknown');
    assert.deepEqual(methods(),['PUT','HEAD']);assert.ok(events.every(e=>!e.url));
});
