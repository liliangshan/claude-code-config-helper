/** @file F00: isolated, opt-in failure probes. Run after compile. No model, real user profile or workspace data. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {randomUUID} = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');
const {EventEmitter,once} = require('node:events');
const {installProbe,openPage,openHost} = require('./check-main-history.cjs');
const {withFixtureQueue} = require('./check-main-task-queue.cjs');
const {browser} = require('./check-setup-draft.cjs');
const {html} = require('./check-chat-long-content.cjs');
const noop=()=>{};
const native=(sessionId,i)=>({uuid:randomUUID(),sessionId,type:i%2?'assistant':'user',timestamp:1000+i,message:{content:'sample'}});
const encodeRows=rows=>rows.map(row=>JSON.stringify(row)).join('\n')+'\n';
const edges=rows=>[rows[0]?.id,rows.at(-1)?.id];
const unchanged=(before,after)=>({sameFirst:before[0]===after[0],sameLast:before[1]===after[1]});

// Equal names, content and timestamps are intentional. Only the physical roots and identities differ.
async function workspaces(tmp,sessions) {
    const roots=[];
    for(const name of ['one','two']) {
        const cwd=path.join(tmp,name,'project'),storage=path.join(tmp,name,'private');
        const config=path.join(process.env.CLAUDE_CONFIG_DIR,name);
        const dir=sessions.resolveClaudeProjectDir(cwd,config);
        for(const d of [cwd,storage,dir])await fs.mkdir(d,{recursive:true,mode:0o700});
        const sid=randomUUID(), other=randomUUID(),file=id=>path.join(dir,id+'.jsonl');
        for(const id of [sid,other])await fs.writeFile(file(id),encodeRows(Array.from({length:1200},(_,i)=>native(id,i))),{flag:'wx'});
        roots.push({cwd,storage,config,sid,other,file});
    }
    assert.equal(new Set(roots.flatMap(r=>[r.sid,r.other])).size,4);
    return roots;
}

// Frozen pre-fix shapes, deliberately not built with the current queue serializer.
async function legacy({roots,sessions}) {
    const {queueKey,decodeSnapshot}=require('../out/chatQueue/model');
    const {historyRootKey,readHistoryItem,readHistory}=require('../out/chatQueue/history');
    const ids=new Set();let restored=0,cacheRows=0,legacyDetails=0;
    for(const {cwd,storage,sid,other,file} of roots){
        for(const id of [sid,other])assert.equal((await sessions.parseSessionJsonl(file(id),{strict:true})).length,160);
        const dir=path.join(storage,'chat-queues');await fs.mkdir(dir);
        const epoch=randomUUID();
        const cache={version:1,cwd,sessionId:sid,remoteTargetEpoch:epoch,updatedAt:1000,messages:[
            {id:'msg-1-local',role:'user',text:'sample',createdAt:1,segments:[{kind:'markdown',text:'sample'}]}]};
        await fs.writeFile(path.join(storage,'workspace-state.json'),JSON.stringify(cache),{flag:'wx'});
        cacheRows+=sessions.sanitizePersistedChatMessages(cache.messages).length;
        for(const schema of [1,2,3]){
            const queueId=queueKey({workspaceId:storage,conversationId:'main',generation:'main:'+(schema===1?epoch:randomUUID())});
            ids.add(queueId);
            const waiting={itemId:'next',submissionId:'second',sequence:2,revision:1,origin:'queued',state:'waiting',text:'sample'};
            if(schema===2)waiting.remote={account:'a'.repeat(64),binding:'b'.repeat(64),fingerprint:'c'.repeat(64)};
            if(schema===3)Object.assign(waiting,{revision:2,desktopEdited:true,desktopBinding:'d'.repeat(64)});
            const sample={schema,queueId,queueVersion:7,pausedReason:'manual',activeItemId:null,items:[
                {itemId:'old',submissionId:'first',sequence:1,revision:1,origin:'direct',state:'succeeded',execution:{id:'done',stage:'written',runId:'done'}},waiting]};
            if(schema===3){
                const executionId=randomUUID(),completedAt=1800000000001;
                const detailRef={executionId,completedAt,rootKey:historyRootKey(cwd)};
                sample.items[0].execution={id:executionId,stage:'written',runId:executionId};
                sample.displayBatch={format:1,atVersion:7,id:'old',nextNumber:3,rows:[
                    {number:1,itemId:'old',title:'sample',attachmentCount:0,resultPreview:'answer',previewTruncated:false,detailRef},
                    {number:2,itemId:'next',title:'sample',attachmentCount:0}]};
                const historyDir=path.join(cwd,'.LLSOAI','task-history');await fs.mkdir(historyDir,{recursive:true,mode:0o700});
                const history={area:'main',status:'succeeded',completedAt,task:'sample',result:'answer',attachments:[],truncated:false};
                const historyFile=path.join(historyDir,`${completedAt}-${executionId}.json`);
                await fs.writeFile(historyFile,JSON.stringify(history),{flag:'wx'});
                const detail=await readHistoryItem(cwd,detailRef,'succeeded');
                assert.equal(detail,null);assert.equal((await readHistory(cwd)).items[0]?.result,history.result);
                assert.equal(await fs.readFile(historyFile,'utf8'),JSON.stringify(history));
                legacyDetails++;
            }
            const dest=path.join(dir,queueId+'.json');await fs.writeFile(dest,JSON.stringify(sample),{flag:'wx'});
            const decoded=decodeSnapshot(await fs.readFile(dest,'utf8'),queueId);
            assert.deepEqual(decoded.items,sample.items);assert.equal(decoded.queueVersion,7);assert.equal(decoded.pausedReason,'manual');
            assert.equal(decoded.displayBatch?.rows.length,schema===3?2:1);restored++;
        }
    }
    assert.equal(ids.size,6);assert.equal(cacheRows,2);
    return {workspaces:roots.length,sessions:4,checkpoints:ids.size,restored,cacheRows,legacyDetails};
}

// Isolate singleton host state in one child per scenario. Only VS Code, CLI process startup,
// and the Webview transport are replaced. No user settings, model or extension instance.
async function fixture(tmp,stub) {
    const rt=require('../out/runtime'), sessions=require('../out/chatRuntime/chatSession');
    const life=require('../out/chatRuntime/cliLifecycle'), route=require('../out/chatRuntime/routeState');
    const messaging=require('../out/chatRuntime/chatMessaging'), web=require('../out/chatRuntime/webviewMessages');
    const events=require('../out/chatRuntime/cliEventHandlers'), healing=require('../out/chatRuntime/selfHealing');
    const queue=require('../out/chatQueue/mainHost'), admission=require('../out/chatQueue/mainAdmission');
    const {ChatViewHost}=require('../out/chat/chatViewHost');
    const {controlledCli}=require('../out/chatQueue/__tests__/controlledCli');
    const {StreamJsonCliAdapter}=require('../out/chat/cli/cliAdapter');
    const cli=controlledCli(StreamJsonCliAdapter),host=new ChatViewHost({}),frames=[],signal=new EventEmitter();
    const roots=await workspaces(tmp,sessions),{cwd,storage,config,sid}=roots[0];
    const live=sessions.chatSessionState,store=new Map(),handle=web.handleChatWebviewMessage;
    Object.assign(live,{messages:[],sessionId:sid,cwd,reportedCwd:cwd,remoteTargetEpoch:randomUUID()});
    route.routes.normal.sessionId=sid;route.routes.taskFlow.sessionId=sid;
    stub.workspaceFolderFsPath=cwd;require('vscode').workspace.isTrusted=true;
    rt.setExtensionContext({workspaceState:{get:key=>store.get(key),update:async(key,v)=>store.set(key,structuredClone(v))},
        storageUri:{fsPath:storage,toString:()=>storage}});
    host.target={view:{title:'',show:noop},webview:{postMessage:async({message})=>{
        frames.push(structuredClone(message));signal.emit('frame');return true;
    }}};
    rt.setChatViewHost(host);
    life.getChatCliConfigService=()=>({getConfig:()=>({cwd,cliEnv:{CLAUDE_CONFIG_DIR:config},cliPath:'fixture'})});
    life.getChatCliSessionStore=()=>({writeSessionId:async()=>{},readSessionId:async()=>live.sessionId});
    life.configureCliLifecycle({getActiveAssistantId:()=>live.activeAssistantMessageId,finishActiveAssistantMessage:sessions.finishActiveAssistantMessage});
    life.ensureChatCliStarted=async()=>{route.routes.normal.adapter=cli.adapter;};
    life.restartChatCliPair=life.stopSidebarForHistorySwitch=async()=>{};route.routes.normal.adapter=cli.adapter;
    messaging.configureChatMessaging({openBuiltInChat:async()=>host.open(live.messages,''),switchChatRoute:noop,
        armHttpExpectation:noop,clearHttpExpectation:noop,cancelPendingResend:noop,showChatToast:noop});
    web.configureWebviewMessages({clearHttpExpectation:noop,cancelPendingResend:noop,cancelAutoContinue:noop});
    sessions.configureChatSession({getModelLabelForRoute:()=>''});
    events.configureCliEventHandlers({recoveryController:healing.requestRecoveryController,showChatToast:async()=>{}});
    const snapshot=()=>frames.findLast(m=>m.type==='queue/snapshot')?.snapshot;
    const state=()=>frames.findLast(m=>m.mainHistory)?.mainHistory;
    const start=async()=>{await host.open(live.messages,'');await handle({type:'queue/read'});assert.ok(snapshot());};
    const submit=(text,attachments=[])=>handle({type:'queue/submit',viewGeneration:host.mainHistoryGeneration,queueId:snapshot().queueId,submissionId:randomUUID(),text,draftRevision:1,attachments});
    const finish=async (failed=false)=>{
        const owner=healing.getRecoveryAdapterIdentity(cli.adapter);assert.ok(owner);
        const raw=[{type:'assistant',message:{id:randomUUID(),content:[{type:'text',text:'progress'}]}},
            {type:'result',result:failed?'failure':'progress',is_error:failed}];
        const parsed=cli.adapter.parseOutput({source:'stdout',receivedAt:1,text:encodeRows(raw)});
        assert.ok(parsed.some(e=>e.turnFinished && e.turnResult?.isError===failed));
        for(const event of parsed)await events.handleParsedCliEvent(event,'normal',owner);
        const deadline=AbortSignal.timeout(5000);
        while(admission.mainLease() || snapshot()?.batch?.rows.at(-1)?.state!==(failed?'failed':'succeeded')){
            await once(signal,'frame',{signal:deadline});
        }
        return parsed;
    };
    const page=async direction=>{
        const s=state(),requestId=randomUUID();assert.ok(s && (s[direction] || direction==='latest'));
        await handle({type:'mainHistory/'+direction,requestId,generation:s.generation,...(direction==='latest'?{}:{pageId:s[direction]})});
        const response=frames.findLast(m=>m.type==='mainHistory/page' && m.requestId===requestId);assert.ok(response);return response;
    };
    const close=async()=>{
        await queue.closeMainQueue();healing.cancelPendingResend('fixture');await sessions.flushPersistedChatSession();
        host.dispose();cli.adapter.dispose();rt.setChatViewHost(undefined);rt.setExtensionContext(undefined);
        assert.ok(!admission.mainLease());
        const files=await fs.readdir(path.join(storage,'chat-queues')).catch(e=>{if(e.code!=='ENOENT')throw e;return [];});
        assert.equal(files.filter(name=>name.endsWith('.lock')).length,0);
    };
    return {tmp,stub,roots,...roots[0],host,live,frames,cli,sessions,queue,route,admission,handle,snapshot,state,start,submit,finish,page,close,store,messaging,events,healing};
}

// A pre-fix run is successful only if each specified invariant fails in the expected way.
// Unrelated setup/transport/cleanup failures never count as defect evidence.
function red(invariant,observed){
    assert.throws(()=>assert.equal(invariant,true),assert.AssertionError);
    return {assertion:'failed',...observed};
}
function checkpoint(f){
    const q=f.snapshot();
    return {version:q?.version??null,paused:q?.paused??null,lease:!!f.admission.mainLease(),stdin:f.cli.inputs.length};
}
async function switchBack(f){
    await f.start();const initial=f.snapshot();
    await f.handle({type:'queue/pause',viewGeneration:f.host.mainHistoryGeneration,queueId:initial.queueId,version:initial.version});
    await f.submit('sample');const old=f.snapshot(),before=checkpoint(f);
    assert.equal(old.items[0]?.state,'waiting');assert.equal(old.paused,'manual');
    const oldPath=path.join(f.storage,'chat-queues',old.queueId+'.json');
    const original=await fs.readFile(oldPath);
    await f.handle({type:'session/resume',sessionId:f.other});
    assert.equal(f.live.sessionId,f.other);assert.notEqual(f.snapshot().queueId,old.queueId);
    await f.handle({type:'session/resume',sessionId:f.sid});
    const now=f.snapshot(),restored=now.queueId===old.queueId;
    assert.equal(f.live.sessionId,f.sid);assert.equal(now.items.length,0);assert.equal(f.cli.inputs.length,0);
    const disk=JSON.parse(await fs.readFile(oldPath,'utf8'));
    assert.equal(disk.items[0].itemId,old.items[0].itemId);
    return red(restored,{before,after:checkpoint(f),sessionRestored:true,queueRestored:restored,visible:now.items.length,
        oldWaiting:disk.items.filter(i=>i.state==='waiting').length,oldFileUnchanged:original.equals(await fs.readFile(oldPath))});
}
async function missing(f){
    await f.start();await f.submit('first');await f.finish();
    const initial=f.snapshot(),before=checkpoint(f),ids=edges(f.live.messages);
    assert.equal(initial.batch.completed,1);assert.equal(initial.paused,null);assert.equal(initial.items.length,0);
    const absent=randomUUID();await assert.rejects(fs.stat(f.file(absent)),{code:'ENOENT'});
    await assert.rejects(f.handle({type:'session/resume',sessionId:absent}),{code:'ENOENT'});
    const after=checkpoint(f);assert.equal(f.live.sessionId,f.sid);assert.equal(f.snapshot().batch.id,initial.batch.id);
    assert.equal(after.paused,'manual');assert.ok(after.version>before.version);
    await f.submit('next');const delta=f.cli.inputs.length-before.stdin;
    assert.equal(f.snapshot().items[0]?.state,'waiting');assert.equal(delta,0);
    return red(after.paused===before.paused && delta===1,{before,after,submitted:checkpoint(f),...unchanged(ids,edges(f.live.messages)),
        sameBatch:true,waiting:1,stdinDelta:delta});
}
async function localCache(f){
    const s=f.sessions;
    for(let i=0;i<40;i++){
        await s.appendLocalChatMessage('user','sample');await s.createActiveAssistantMessage();
        await s.appendAssistantSegments([{kind:'markdown',text:'sample'}],false);await s.finishActiveAssistantMessage();
    }
    const ids=edges(f.live.messages),nativeIds=new Set((await s.parseSessionJsonl(f.file(f.sid))).map(r=>r.id));
    assert.ok(f.live.messages.every(row=>row.id.startsWith('msg-') && !nativeIds.has(row.id)));
    await s.flushPersistedChatSession();s.restorePersistedChatSession();await s.ensureSidebarHistoryRestored();
    const start=f.frames.length;await f.host.open(f.live.messages,'');const frames=f.frames.slice(start);
    const init=frames.find(m=>m.type==='session/init'),restore=frames.find(m=>m.direction==='restore');
    const prefix=restore?.messages.length??0,state=f.state();
    assert.equal(f.live.messages.length,80);assert.equal(init.messages.length,80);assert.equal(prefix,0);
    assert.ok(state.reload && !state.older);
    return red(prefix===20 && !!state.older,{...unchanged(ids,edges(init.messages)),localIds:80,matchingIds:0,init:init.messages.length,
        prefix,reload:!!state.reload,older:!!state.older});
}
// R04: start with the actual composer send/adapter/result path. The CLI's complete wrapper
// UUID, not its text, binds each native assistant to its preceding native user.
async function bindingCase(f,p){
    const {live,sessions,cli,host,frames,healing,events,store}=f;
    const file=f.file(f.sid),cache=()=>store.get('claudeRouter.chat.session.v1');
    const original=await fs.readFile(file,'utf8'),rows=[];
    let parentUuid=JSON.parse(original.trim().split('\n').at(-1)).uuid;
    const add=(type,message)=>{
        const r={sessionId:f.sid,uuid:randomUUID(),type,message,parentUuid,timestamp:1};
        parentUuid=r.uuid;rows.push(r);return r;
    };
    // Exercise one genuine adapter pipe, including streamed and complete SDK events.
    await f.messaging.appendUserMessageAndSend('fixture');
    const identity=healing.getRecoveryAdapterIdentity(cli.adapter);assert.ok(identity);
    const response=randomUUID();add('user',{content:'fixture'});
    const complete=add('assistant',{id:response,role:'assistant',content:[{type:'text',text:'fixture'}]});
    const parsed=cli.adapter.parseOutput({source:'stdout',receivedAt:1,text:encodeRows([
        {type:'message_start',message:{id:response,role:'assistant',content:[]}},
        {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
        {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'fixture'}},
        {type:'content_block_stop',index:0},{type:'message_stop'},
        {...complete,session_id:f.sid},{type:'result',result:'fixture',is_error:false}])});
    for(const e of parsed)await events.handleParsedCliEvent(e,'normal',identity);
    await sessions.flushPersistedChatSession();assert.equal(cache()?.nativeBindings?.rows?.length,1);
    const binding=require('../out/chatRuntime/nativeHistoryBinding');
    for(let i=1;i<40;i++){
        const user=await sessions.appendLocalChatMessage('user','fixture');const assistant=await sessions.createActiveAssistantMessage();
        const turn=randomUUID(),id=randomUUID();binding.bindNativeSend(user,assistant,turn)();
        user.createdAt=assistant.createdAt=1;
        add('user',{content:'fixture'});
        for(let j=0;j<2;j++){
            const r=add('assistant',{id,content:[{type:'text',text:'fixture'}]});
            binding.observeNativeOutput(assistant,turn,binding.nativeReceipt({...r,session_id:f.sid}));
            await sessions.appendAssistantSegments([{kind:'markdown',text:'fixture',responseMessageId:id}],false);
        }
        binding.observeNativeOutput(assistant,turn,undefined,true);await sessions.finishActiveAssistantMessage();
    }
    await fs.appendFile(file,encodeRows(rows));const data=await fs.readFile(file);
    await sessions.flushPersistedChatSession();const good=structuredClone(cache());
    assert.equal(good.nativeBindings.rows.length,40);
    const writes=cli.inputs.length,viewIds=live.messages.map(m=>m.id);assert.equal(writes,1);
    assert.ok(viewIds.every(id=>!rows.some(r=>r.uuid===id)));
    const {ev,send,shot,point,key}=p,nav=n=>`[data-action="mainHistory/${n}"]`;
    const check=async()=>{const s=await ev('h.stats()');assert.ok(!s.errors && s.same && s.fits);return s.ids;};
    const open=async()=>{
        sessions.restorePersistedChatSession();await sessions.ensureSidebarHistoryRestored();
        const start=frames.length;await host.open(live.messages,'');
        const changes=frames.slice(start),init=changes.find(m=>m.type==='session/init'),restore=changes.find(m=>m.direction==='restore');
        assert.equal(changes.filter(m=>m.type==='session/init').length,1);assert.equal(init.messages.length,80);
        await send(init);assert.deepEqual(await check(),viewIds);
        return restore;
    };
    const move=async (direction,mode)=>{
        if(mode)await key(nav(direction),mode);else await point(nav(direction));
        const request=await ev('h.pages().at(-1)');assert.equal(request.type,'mainHistory/'+direction);
        await f.handle(request);const page=frames.findLast(m=>m.type==='mainHistory/page' && m.requestId===request.requestId);
        assert.ok(page && !page.error);await send(page);await check();return page;
    };
    await send({type:'i18n/update',language:'zh-cn'});const restored=await open();
    await input(p,composer,'draft');await ev(`window.kept=h.list.lastElementChild;h.list.dispatchEvent(new WheelEvent('wheel',{deltaY:-350}));h.list.scrollTop=h.list.scrollHeight-h.list.clientHeight-350;h.paint()`);
    await shot('R04-cache');const before=await ev('h.anchor()');assert.ok(!await ev('h.bottom()'));assert.equal(restored.messages.length,20);
    await send(restored);assert.equal((await check()).length,100);
    const after=await ev('h.anchor()');assert.ok(before.id===after.id && Math.abs(before.offset-after.offset)<1);
    assert.ok(await ev(`window.kept===h.list.lastElementChild && h.$('${composer}').value==='draft'`));await shot('R04-joined');
    assert.equal((await move('older','Enter')).messages.length,100);
    // The old cache has the same text, timestamps and count but no receipt metadata.
    delete good.nativeBindings;store.set('claudeRouter.chat.session.v1',good);
    const fallback=await open();assert.ok(fallback.error && fallback.mainHistory.native);await send(fallback);
    const pointer=structuredClone(cache()),active=live.messages.at(-1);active.pending=true;live.activeAssistantMessageId=active.id;
    await point(nav('native'),false);await shot('R04-fallback');
    for(let i=0;i<2;i++){
        const archive=await move('native',i?'Space':undefined);assert.ok(archive.mainHistory.readOnly && !archive.mainHistory.resendIds.length);
        assert.equal(archive.messages.length,100);assert.ok(await ev(`!h.$('.userMessageActions_07S1Yg') && h.$('[data-role=send]').disabled`));
        await key(composer);assert.equal(await ev(`h.sent.filter(m=>m.type==='queue/submit'||m.type==='user/send').length`),0);
        await sessions.appendAssistantSegments([{kind:'markdown',text:'fragment'}],false);
        if(!i){await shot('R04-native');await move('older');await shot('R04-older');await move('newer','Enter');}
        for(const language of ['zh-tw','en','ja','ko','fr','de','zh-cn']){
            await send({type:'i18n/update',language});await check();
            if(language==='de' && !i)await shot('R04-native-de');
        }
        const back=await move('latest','Enter');assert.ok(!back.mainHistory.readOnly);
        assert.deepEqual(await check(),viewIds);assert.equal(live.messages.at(-1),active);
        assert.ok(await ev(`h.$('${composer}').value==='draft' && !h.$('.ask-modal:not([hidden])') && h.list.lastElementChild.textContent.includes('fragment')`));
    }
    await shot('R04-back');
    assert.deepEqual([cache().sessionId,cache().remoteTargetEpoch,cache().cwd],[pointer.sessionId,pointer.remoteTargetEpoch,pointer.cwd]);
    assert.equal(cli.inputs.length,writes);assert.ok(data.equals(await fs.readFile(file)));
    return {init:80,matchingIds:0,prefix:20,older:100,cycles:2,anchorDrift:Math.abs(before.offset-after.offset),
        nativeRecords:rows.length,draftKept:true,streamKept:true,fileUnchanged:true,pointerUnchanged:true,stdinDelta:cli.inputs.length-writes};
}
async function longLive(f,p,verify=false){
    const file=f.file(f.sid);f.live.messages=await f.sessions.parseSessionJsonl(file);
    await f.host.open(f.live.messages,'');assert.equal((await f.page('older')).messages.length,100);
    const extra=Array.from({length:166},(_,i)=>native(f.sid,1200+i));
    for(const r of extra){
        const row={id:r.uuid,role:r.type,createdAt:r.timestamp,segments:[{kind:'text',text:r.message.content}]};
        f.sessions.pushLiveChatMessage(row);await f.host.postMessage({type:'message/append',message:row});
    }
    // This write represents the synthetic CLI, never the history reader.
    await fs.appendFile(file,encodeRows(extra));const expected=await fs.readFile(file);
    const latest=await f.page('latest'),older=await f.page('older');
    const count=older.messages.length,state=f.state();
    if(verify){
        const records=expected.toString('utf8').trim().split('\n').map(s=>JSON.parse(s));
        const check=(messages,start,n)=>{
            assert.equal(messages.length,n);
            assert.ok(messages.every((m,i)=>m.id===records[start+i].uuid && m.role===records[start+i].type));
        };
        check(latest.messages,1266,100);check(older.messages,1166,100);
        check(older.messages.slice(0,34),1166,34);check(older.messages.slice(34,40),1200,6);check(older.messages.slice(40),1206,60);
        assert.ok(!state.reload && state.older);check((await f.page('older')).messages,1066,100);
        assert.equal(f.cli.inputs.length,0);assert.ok(expected.equals(await fs.readFile(file)));
        return {initial:1200,appended:166,live:f.live.messages.length,latest:100,older:count,split:[34,6,60],more:true,nativeUnchanged:true,stdin:0};
    }
    assert.equal(f.live.messages.length,160);assert.equal(latest.messages.length,100);assert.equal(count,60);
    assert.ok(state.reload && !state.older);assert.ok(expected.equals(await fs.readFile(file)));
    assert.deepEqual([...older.messages,...latest.messages].map(r=>r.id),extra.slice(-160).map(r=>r.uuid));
    return red(count===100 && !!state.older,{initial:1200,appended:extra.length,live:f.live.messages.length,latest:latest.messages.length,
        older:count,missingNative:34,missingAppended:6,reload:!!state.reload,more:!!state.older,nativeUnchanged:true});
}
async function progress(f){
    await f.start();await f.submit('sample');const before=checkpoint(f),ids=edges(f.live.messages);
    const parsed=await f.finish(true),row=f.snapshot().batch.rows[0];assert.equal(row.state,'failed');
    const promoted=row.resultPreview==='progress';assert.ok(promoted);
    return red(!promoted,{before,after:checkpoint(f),...unchanged(ids,edges(f.live.messages)),errorEvent:true,
        segments:parsed.reduce((n,e)=>n+(e.segments?.length??0),0),promoted});
}
async function attachment(f){
    const source=path.join(f.cwd,'sample.txt');await fs.writeFile(source,'sample',{flag:'wx'});
    await f.start();await f.submit('sample',[{path:source}]);await f.finish();
    assert.equal(f.cli.inputs[0].files.length,1);
    const original=f.live.messages[0],ids=edges(f.live.messages),before=checkpoint(f);
    assert.equal(original.privateAttachmentPrompt,true);assert.equal(original.text,f.cli.inputs[0].prompt);
    await f.sessions.flushPersistedChatSession();f.sessions.restorePersistedChatSession();await f.sessions.ensureSidebarHistoryRestored();
    const row=f.live.messages[0],flag=!!row.privateAttachmentPrompt,retained=row.text===original.text;
    assert.ok(!flag && retained && row.text!==row.segments[0].text);
    return red(flag || !retained,{before,after:checkpoint(f),...unchanged(ids,edges(f.live.messages)),files:1,liveFlag:true,restoredFlag:flag,dispatchTextRetained:retained});
}

// R11-A: real queue writes, terminal snapshots, trusted workspace checks and exact single-file reads.
async function detail(f){
    const {readQueueResult}=require('../out/chatQueue/historyHost');
    return withFixtureQueue('sidebar-chat',async({q,project,view})=>{
        f.stub.workspaceFolderFsPath=project;
        const prefix='文'.repeat(160),answers=[prefix+'A',prefix+'B'],tasks=['sample-A','sample-B'];
        const start=async grant=>{
            let receipt;assert.ok(grant && await q.write(grant,item=>{receipt=f.cli.adapter.sendUserMessage(item.text);return {runId:item.executionId};}));
            await receipt;return grant;
        };
        const finish=async(g,i)=>{
            q.trackAssistant(g.executionId,{id:randomUUID(),role:'assistant',createdAt:1,segments:[{kind:'markdown',text:answers[i]}]});
            assert.ok(await q.finish(g,'succeeded',g.executionId));
        };
        const a=await start((await q.submit('a',tasks[0])).dispatch);await q.submit('b',tasks[1]);
        await finish(a,0);const b=await start(await q.claim());await finish(b,1);
        const saved=q.snapshot(),batch=view().batch,writes=f.cli.inputs.length;
        assert.equal(writes,2);assert.equal(batch.completed,2);assert.ok(batch.rows.every(r=>r.resultPreview===prefix));
        const lookup=g=>readQueueResult(q,{queueId:q.id,batchId:batch.id,itemId:g.itemId},()=>project,()=>true);
        for(const [i,g] of [a,b].entries())assert.deepEqual(await lookup(g),{task:tasks[i],result:answers[i],truncated:false});
        const {ref}=q.resultReference(batch.id,a.itemId);
        const file=path.join(project,'.LLSOAI','task-history',`${ref.completedAt}-${ref.executionId}.json`);
        const bytes=await fs.readFile(file),original=JSON.parse(bytes),accepted={};
        const changes={task:{task:tasks[1]},tail:{result:answers[1]},area:{area:'editor'},truncated:{truncated:true},append:{result:answers[0]+'C'},
            prefixControl:{result:'different'},statusControl:{status:'failed'},timeControl:{completedAt:ref.completedAt+1}};
        for(const [key,patch] of Object.entries(changes)){
            const changed={...original,...patch};assert.equal(Object.keys(original).filter(k=>changed[k]!==original[k]).length,1);
            try{
                await fs.writeFile(file,JSON.stringify(changed));const result=await lookup(a);accepted[key]=!!result;
                if(result)assert.deepEqual(result,{task:changed.task,result:changed.result,truncated:changed.truncated});
            }finally{await fs.writeFile(file,bytes);}
            assert.equal((await lookup(a))?.result,answers[0]);
        }
        assert.ok(!accepted.prefixControl && !accepted.statusControl && !accepted.timeControl);
        assert.deepEqual(q.snapshot(),saved);assert.equal(f.cli.inputs.length,writes);
        return {normal:2,prefixUnits:prefix.length,accepted,hits:Object.values(accepted).filter(Boolean).length,
            beforeVersion:saved.queueVersion,afterVersion:q.version,paused:saved.pausedReason,readStdin:f.cli.inputs.length-writes};
    });
}

// Only control the page's timeout queue; paint, browser input, host I/O and the CLI receipt
// observer stay real. Closing this target also discards all outstanding simulated timers.
function installClock(){
    let time=0,next=-1;const jobs=new Map(),clear=window.clearTimeout.bind(window);
    window.setTimeout=(fn,ms,...args)=>{
        const id=next--;jobs.set(id,{at:time+Math.max(0,Number(ms)||0),run:()=>fn(...args)});return id;
    };
    window.clearTimeout=id=>{if(!jobs.delete(id))clear(id);};
    window.tick=async ms=>{
        const until=time+ms;
        for(let n=0;n<10000;n++){
            const job=[...jobs].sort((a,b)=>a[1].at-b[1].at)[0];
            if(!job || job[1].at>until){time=until;return time;}
            jobs.delete(job[0]);time=job[1].at;await job[1].run();
        }
        throw Error('timer loop');
    };
}
const input=(p,selector,value)=>p.ev(`(()=>{const c=h.$(${JSON.stringify(selector)});c.value=${JSON.stringify(value)};
    c.dispatchEvent(new Event('input',{bubbles:true}));})()`);
const composer='[data-role=composer]';
async function composerCase(f,p,resend){
    const {ev,key,point,send}=p;
    let running=true,cursor=0,held;
    f.route.routes.normal.process={isRunning:()=>running,stop:async()=>{running=false;},getCwd:()=>f.cwd};
    const drain=async()=>{
        while(cursor<f.frames.length){
            const m=f.frames[cursor++];
            if(!resend && m.type==='queue/receipt'){assert.ok(!held && m.accepted && m.kind==='saved');held=m;}
            else await send(m);
        }
    };
    await f.start();await drain();
    if(!resend)await ev(`(${installClock.toString()})()`);
    await input(p,composer,'first');await point('[data-role=send]');
    const req=await ev(`h.last('queue/submit')`);assert.equal(req.queueId,f.snapshot().queueId);
    await f.handle(req);await drain();assert.equal(f.cli.inputs.length,1);
    const before=checkpoint(f),ids=edges(f.live.messages);assert.ok(before.lease);
    if(resend){
        const old=await ev('h.stats().ids');assert.equal(old.length,2);assert.deepEqual(old,ids);
        const edit='.userMessageResendTextarea_07S1Yg';await point('.userMessageActionBtn_07S1Yg');
        await input(p,edit,'edited');await key(edit);
        const request=await ev(`h.last('user/resend')`);assert.ok(request && f.host.canResend(request.id,request.generation));
        let busy=false;
        try{await f.handle(request);}catch(e){if(!e.message.includes('已有任务'))throw e;busy=true;}
        await drain();const stats=await ev('h.stats()');
        const draft=await ev(`h.$('${edit}')?.value==='edited'`);
        const cut=f.frames.some(x=>x.type==='messages/truncate');
        assert.ok(busy && cut && !running && f.admission.mainLease());
        assert.equal(f.cli.inputs.length,1);assert.equal(f.live.messages.length,0);assert.equal(stats.ids.length,0);
        return red(!cut && draft,{before,after:checkpoint(f),...unchanged(ids,edges(f.live.messages)),busy,cut,stopped:!running,
            original:old.length,remaining:f.live.messages.length,dom:stats.ids.length,draftRetained:draft,stdinDelta:f.cli.inputs.length-before.stdin});
    }
    assert.equal(held.submissionId,req.submissionId);await f.finish();await drain();
    assert.equal(f.snapshot().batch.completed,1);assert.equal(f.snapshot().items.length,0);
    await input(p,composer,'second');let elapsed=0;
    const seen=await ev('h.sent.length');
    for(const ms of [5000,10000,20000])elapsed=await ev(`tick(${ms})`);
    assert.equal(elapsed,35000);
    await key(composer);
    const result=await ev(`({disabled:h.$('[data-role=send]').disabled,draftRetained:h.$('[data-role=composer]').value==='second',
        submits:h.sent.filter(m=>m.type==='queue/submit').length,queries:h.sent.slice(${seen}).filter(m=>m.type.startsWith('queue/')).length})`);
    assert.ok(result.disabled && result.draftRetained && result.submits===1 && result.queries===0);
    assert.equal(f.cli.inputs.length,1);await p.shot('P06-held');
    // Control: only the authentic original receipt unblocks the button; it must not erase the newer draft.
    await send(held);const late=await ev(`!h.$('[data-role=send]').disabled && h.$('[data-role=composer]').value==='second'`);
    assert.ok(late);
    return red(!result.disabled && result.submits===2,{before,after:checkpoint(f),...unchanged(ids,edges(f.live.messages)),
        ...result,held:1,completed:1,elapsed,lateReceiptRecovered:late,stdinDelta:f.cli.inputs.length-before.stdin});
}

async function historyCase(tmp,p,patch){
    const f=await openHost(tmp,1200),{ev,send,key,point}=p;
    try{
        const todo=status=>({kind:'tool',id:'todo',tool:{name:'TodoWrite',status:'success',input:{todos:[{content:'sample',status}]}}});
        const active=f.live.messages.at(-1);
        if(patch){
            f.live.activeAssistantMessageId=active.id;active.pending=true;active.segments.push(todo('in_progress'));
            f.init.messages.at(-1).segments.push(todo('in_progress'));f.init.messages.at(-1).pending=true;
        }
        await send(f.init);
        for(let i=0;i<(patch?5:4);i++){
            // P09 protects a reader at the opposite edge of a full window.
            if(i===4)await ev('h.list.scrollTop=140;h.paint()');
            await key('[data-action="mainHistory/older"]');
            const request=await ev('h.pages().at(-1)'),held=await f.request(request);
            assert.equal(held.messages.length,100);assert.ok(!held.error);
            assert.equal((await ev('h.stats().ids.length')),Math.min(500,100*(i+1)));
            await send(held);
        }
        const before=await ev('h.stats()');assert.equal(before.ids.length,500);
        if(patch){
            const pending=`h.$('.claudeTodoTitle_07S1Yg')?.textContent.includes('0/1')`;
            assert.ok(!before.ids.includes(active.id) && await ev(pending));
            await f.sessions.appendAssistantSegments([todo('completed')],false);await f.sessions.finishActiveAssistantMessage();
            await f.host.postMessage({type:'chat/running',running:false});
            const notices=f.frames.filter(x=>x.type==='mainHistory/state').length;
            assert.ok(!f.frames.some(x=>x.type==='message/append'));await f.drain(p);
            const unseen=await ev(`h.$('[data-action="mainHistory/latest"]').dataset.unseen==='true'`);
            const after=await ev('h.stats()');assert.deepEqual(before.ids,after.ids);
            await point('[data-action="mainHistory/latest"]');const latest=await f.request(await ev('h.pages().at(-1)'));
            await send(latest);const hostDone=latest.messages.at(-1).segments.at(-1).tool?.input?.todos?.[0]?.status==='completed';
            const stale=await ev(pending);assert.ok(hostDone && stale && !unseen && !notices);
            await p.shot('P10-latest');
            return red(unseen && !stale,{...unchanged(edges(before.ids.map(id=>({id}))),edges(after.ids.map(id=>({id})))),
                hidden:true,notices,unseen,hostDone,stale});
        }
        await ev('h.list.scrollTop=30;h.paint()');const anchor=await ev('h.anchor()');assert.equal(anchor.id,before.ids[0]);
        await p.shot('P09-before');
        await f.sessions.appendLocalChatMessage('system','sample');await f.drain(p);
        const next=await ev('h.anchor()'),after=await ev('h.stats()');assert.equal(after.ids.length,500);
        const retained=after.ids.includes(anchor.id);assert.ok(!retained && next.id!==anchor.id);await p.shot('P09-after');
        return red(retained && next.id===anchor.id,{sameFirst:before.ids[0]===after.ids[0],sameLast:before.ids.at(-1)===after.ids.at(-1),
            before:before.ids.length,after:after.ids.length,retained,sameAnchor:next.id===anchor.id});
    } finally {await f.sessions.flushPersistedChatSession();await f.close();}
}

// R01: drive the real renderer and handler together; the pipe and process lifecycle are offline.
async function resendCase(f,p,mode){
    const {writeBarrier}=require('../out/chatQueue/__tests__/controlledCli');
    const {ev,send,key,point,shot}=p;
    let cursor=0,stops=0,running=true;
    f.route.routes.normal.process={isRunning:()=>running,stop:async()=>{running=false;stops++;},getCwd:()=>f.cwd};
    let feedback=0;
    const drain=async()=>{
        // An accepted queue receipt now requests the latest page. Deliver it and
        // the revision acknowledgements before operating on the displayed rows.
        for(let turn=0;turn<16;turn++){
            while(cursor<f.frames.length)await send(f.frames[cursor++]);
            const next=await ev(`({end:h.sent.length,requests:h.sent.slice(${feedback}).filter(m=>m.type.startsWith('mainHistory/'))})`);
            feedback=next.end;
            if(!next.requests.length)return;
            for(const m of next.requests)await f.handle(m);
        }
        assert.fail('R01 history did not settle');
    };
    const area='.userMessageResendTextarea_07S1Yg',button='.userMessageResendIcon_07S1Yg--send';
    const draft='核对第 2 项。'+'长文件名_example_'.repeat(12);
    await f.start();await drain();await input(p,composer,'检查设置');await point('[data-role=send]');
    await f.handle(await ev(`h.last('queue/submit')`));await drain();
    const before=checkpoint(f),ids=await ev('h.stats().ids');assert.ok(before.lease && before.stdin===1 && ids.length===2);
    await point('.userMessageActionBtn_07S1Yg',false);await point('.userMessageActionBtn_07S1Yg');
    await input(p,area,draft);await ev(`h.$('${area}').setSelectionRange(2,8);h.paint()`);
    const retained=()=>ev(`(()=>{const a=h.$('${area}');return !!a && a.value===${JSON.stringify(draft)} && a.selectionStart===2 && a.selectionEnd===8;})()`);
    assert.ok(await retained());await shot(`R01-${mode}-edit`);
    await key(area);const request=await ev(`h.last('user/resend')`);
    assert.ok(request && request.id===ids[0] && request.text===draft);
    if(mode==='reference'){
        assert.ok(!await ev(`!!h.$('${area}')`));await shot('R01-reference-submitted');
        return {before,editorRetained:false,handled:false};
    }
    assert.ok(request.requestId && await retained());await key(area);
    assert.equal(await ev(`h.sent.filter(m=>m.type==='user/resend').length`),1);
    const pending=()=>ev(`h.$('${area}')?.readOnly && h.$('${button}')?.disabled`);
    assert.ok(await pending());
    const fake={...request,type:'user/resendResult',status:'rejected',text:undefined};
    await send({...fake,requestId:randomUUID()});await send({...fake,generation:randomUUID()});assert.ok(await pending());
    const beforeWrite=writeBarrier();f.cli.plan({before:beforeWrite,outcome:mode});
    const work=f.handle(request);
    try{
        await Promise.race([beforeWrite.entered,work.then(()=>assert.fail('handoff did not reach pipe'))]);
        await drain();assert.ok(await retained() && await pending());assert.deepEqual(await ev('h.stats().ids'),ids);
        assert.equal(f.cli.inputs.length,1);assert.equal(stops,1);assert.equal(f.admission.mainLease(),undefined);
        await shot(`R01-${mode}-pending`);
    }finally{beforeWrite.release();await work;}
    await drain();const after=checkpoint(f),status=f.frames.findLast(m=>m.type==='user/resendResult')?.status;
    assert.equal(status,mode==='confirm'?'confirmed':mode==='reject'?'rejected':'unknown');
    const stats=await ev('h.stats()');assert.ok(stats.fits && stats.same && !stats.errors);
    const cut=f.frames.filter(m=>m.type==='messages/truncate').length;
    assert.equal(cut,Number(mode==='confirm'));assert.equal(after.stdin,mode==='reject'?1:2);
    if(mode==='confirm'){
        assert.ok(!await ev(`!!h.$('${area}')`) && stats.ids.every(id=>!ids.includes(id)));
        assert.ok(f.live.messages[0].text===draft && f.live.messages.length===2);
        const owner=require('../out/chatRuntime/selfHealing').getRecoveryAdapterIdentity(f.cli.adapter);
        await require('../out/chatRuntime/cliEventHandlers').handleParsedCliEvent({type:'done',turnFinished:true,turnResult:{isError:false}},'normal',owner);
        await drain();
    }else{
        assert.deepEqual(stats.ids,ids);assert.ok(await retained());
        assert.ok(await ev(`!h.$('${area}').readOnly`));
        assert.equal(await ev(`h.$('${button}').disabled`),mode==='callbackError');
        if(mode==='callbackError'){
            await key(area);assert.equal(await ev(`h.sent.filter(m=>m.type==='user/resend').length`),1);
        }
    }
    await shot(`R01-${mode}-result`);
    return {before,after,stops,cut,status,requests:1,retained:await retained(),fits:stats.fits};
}
const resendCases=Object.fromEntries([320,760].flatMap(width=>['reference','confirm','reject','callbackError'].map(mode=>
    [`R01-${width}-${mode}`,(f,p)=>resendCase(f,p,mode)])));
// Use the actual picker, main host and private queue. Replay a held snapshot from A's
// first view after returning, when the durable key alone would incorrectly accept it.
async function roundTrip(f,p){
    const {ev,send,point,key,shot}=p;
    // The real picker omits untitled histories. Both fixtures deliberately have the same title.
    for(const id of [f.sid,f.other])await fs.appendFile(f.file(id),encodeRows([{type:'custom-title',customTitle:'队列验收'}]));
    let cursor=0;
    const drain=async()=>{while(cursor<f.frames.length)await send(f.frames[cursor++]);};
    const pick=async id=>{
        await key('[data-role="open-sessions"]');await f.handle(await ev(`h.last('sessions/list')`));await drain();
        const selector=`.session-list__item[data-session-id="${id}"]`;
        await key(selector);const request=await ev(`h.last('session/resume')`);
        assert.equal(request.sessionId,id);await f.handle(request);await drain();assert.equal(f.live.sessionId,id);
    };
    const progress=()=>ev(`h.$('.task-queue__count').textContent`);
    const submit=async()=>{
        await input(p,composer,'核对当前设置');await point('[data-role=send]');
        const request=await ev(`h.last('queue/submit')`);
        assert.equal(request.viewGeneration,f.host.mainHistoryGeneration);
        await f.handle(request);await drain();assert.equal(f.snapshot().items[0]?.state,'running');
        await f.finish();await drain();return request;
    };
    await f.start();await drain();const oldRequest=await submit();
    const a=f.snapshot(),epoch=f.live.remoteTargetEpoch;
    assert.equal(await progress(),'1/1');await shot('R02-A');
    const prior=f.frames.findLast(m=>m.type==='queue/snapshot' && m.snapshot?.queueId===a.queueId);
    assert.equal(prior.viewGeneration,oldRequest.viewGeneration);
    await pick(f.other);assert.notEqual(f.snapshot().queueId,a.queueId);
    await submit();const b=f.snapshot();assert.equal(await progress(),'1/1');await shot('R02-B');
    await pick(f.sid);assert.equal(f.snapshot().queueId,a.queueId);assert.deepEqual(f.snapshot().batch,a.batch);
    assert.notEqual(f.live.remoteTargetEpoch,epoch);assert.notEqual(f.host.mainHistoryGeneration,oldRequest.viewGeneration);
    const writes=f.cli.inputs.length;assert.equal(writes,2);
    await f.handle({...oldRequest,submissionId:randomUUID()});await drain();
    await send({...prior,snapshot:{...prior.snapshot,version:prior.snapshot.version+100,batch:b.batch}});
    const visible=await ev(`Array.from(document.querySelectorAll('[data-role="task-queue"] li[data-item-id]'),el=>el.dataset.itemId)`);
    assert.deepEqual(visible,a.batch.rows.map(m=>m.itemId));assert.equal(await progress(),'1/1');
    assert.equal(f.cli.inputs.length,writes);assert.deepEqual(f.snapshot().batch,a.batch);
    assert.ok(await ev(`h.$('[data-role="chat-toast"]').getAttribute('aria-hidden')==='true'`),'prior ownership notice must not follow a restored queue');
    await shot('R02-return');
    return {switches:2,restored:true,epochRotated:true,viewRotated:true,oldRequestIgnored:true,oldSnapshotIgnored:true,
        completed:a.batch.completed,extraStdin:f.cli.inputs.length-writes};
}
/** Reject an early retry without disabling the only button. A later, explicit retry is admitted exactly once. */
async function compactRetry(f,p){
    const {cli,healing,events,frames,handle,messaging}=f;
    const {mainCompactionFailures:guard}=require('../out/relay/compactionFailure');
    const {createRequestUsageContext}=require('../out/relay/requestUsage');
    const controller=healing.requestRecoveryController;
    healing.configureRecoveryRuntime({submit:messaging.submitRecoveryMessage,recoverCli:async()=>assert.fail('unexpected restart')});
    let cursor=0;
    const drain=async()=>{
        while(cursor<frames.length){const batch=frames.slice(cursor);cursor+=batch.length;await p.ev(`(${JSON.stringify(batch)}).forEach(h.send);h.paint()`);}
    };
    await f.start();await drain();
    await f.submit('合成压缩检查');await drain();assert.equal(cli.inputs.length,1);
    const owner=healing.bindFirstRecoverySession(cli.adapter,healing.getRecoveryAdapterIdentity(cli.adapter),f.sid);
    assert.ok(owner);await input(p,composer,'未发送草稿');
    const usage=createRequestUsageContext({metadata:{session_id:f.sid}},'normal','p','summary',true,'anthropic');
    healing.captureRecoveryStart()({route:'normal',providerId:'p',modelId:'summary',usageContext:usage});
    guard.fail(f.sid);healing.observeRecoveryRequestOutcome({context:usage,status:'error',retryable:false,upstreamStatus:503});
    await drain();const button='#requestRecoveryStatus button';
    await p.point(button,false);await p.shot('C07-retry');await p.point(button);
    const retry=await p.ev(`h.last('request/retry')`);assert.equal(retry.identity.generation,owner.generation);
    await handle(retry);await drain();assert.equal(cli.inputs.length,1);assert.ok(guard.hasFailed(f.sid));
    assert.equal(controller.getSnapshot().generation,owner.generation);
    await p.verify(`!!h.$('${button}') && !h.$('${button}').disabled && h.$('[data-role=chat-toast]').classList.contains('chat-toast--visible')`,'busy retry feedback');
    await p.shot('C07-busy');
    await f.finish(true);await drain();assert.equal(f.snapshot().paused,'failed');
    await p.point(button);const second=await p.ev(`h.last('request/retry')`);await handle(second);await handle(second);
    const until=Date.now()+3000;
    while(cli.inputs.length<2 && Date.now()<until)await new Promise(resolve=>setTimeout(resolve,10));
    await drain();assert.equal(cli.inputs.length,2);assert.ok(!guard.hasFailed(f.sid));
    assert.notEqual(cli.inputs[0].prompt,cli.inputs[1].prompt);assert.equal(f.snapshot().paused,'failed');
    await p.verify(`h.$('${composer}').value==='未发送草稿' && !h.$('${button}') && h.stats().fits`,'no duplicate, unchanged draft');
    await events.handleParsedCliEvent({type:'done',turnFinished:true,turnResult:{isError:false}},'normal',healing.getRecoveryAdapterIdentity(cli.adapter));
    assert.equal(controller.getSnapshot().state,'succeeded');return {rejectedEarly:true,retryWrites:1,duplicateWrites:0};
}

/** First send: the receipt's latest page contains an empty assistant before the CLI names the session. */
async function firstBoundReply(f,p){
    const {live,route,host,frames,cli,healing,events}=f;
    live.sessionId=undefined;
    route.routes.normal.sessionId=route.routes.taskFlow.sessionId='';
    // The CLI has only published its user row. The live assistant has no completed native match yet.
    await fs.writeFile(f.file(f.sid),encodeRows([native(f.sid,0)]));
    let sent=0;
    const drain=async()=>{
        for(let pass=0;pass<12;pass++){
            const out=frames.slice(sent);sent+=out.length;
            if(out.length)await p.ev(`(${JSON.stringify(out)}).forEach(h.send);h.paint()`);
            const feedback=await p.ev(`h.sent.splice(0).filter(m=>m.type==='mainHistory/viewport'||m.type==='mainHistory/latest')`);
            for(const m of feedback)await f.handle(m);
            if(sent===frames.length && !feedback.length)return;
        }
        assert.fail('feedback did not settle');
    };
    await f.start();await drain();
    const initial=host.mainHistoryGeneration;
    await input(p,composer,'合成首轮检查');await p.point('[data-role=send]');
    const request=await p.ev(`h.last('queue/submit')`);assert.equal(request.viewGeneration,initial);
    await f.handle(request);await drain();
    assert.equal(cli.inputs.length,1);
    const pending=live.messages.at(-1);assert.ok(pending?.pending && pending.role==='assistant');
    const latest=frames.findLast(m=>m.type==='mainHistory/page' && m.direction==='latest');
    assert.ok(latest?.messages.at(-1)?.id===pending.id && latest.mainHistory.contentRevision>=2);
    await input(p,composer,'独立草稿');
    const owner=healing.bindFirstRecoverySession(cli.adapter,healing.getRecoveryAdapterIdentity(cli.adapter),f.sid);
    assert.ok(owner);
    await events.handleParsedCliEvent({type:'session/init',sessionId:f.sid,cwd:f.cwd,launchCwd:f.cwd},'normal',owner);
    assert.notEqual(host.mainHistoryGeneration,initial);
    await drain();await f.finish();host.flushPatchQueue();await drain();
    const summary=f.snapshot()?.batch?.rows[0];
    const patch=frames.find(m=>m.type==='message/patch' && m.id===pending.id && m.generation===host.mainHistoryGeneration && m.segments.length);
    const read=()=>p.ev(`(()=>{
        const a=h.list.querySelectorAll('[data-role=assistant]');
        return {assistants:a.length,answerCount:(a[0]?.innerText.match(/progress/g)||[]).length,
            settled:a[0]?.dataset.pending==='false',queueVisible:h.$('.task-queue__summary')?.innerText==='progress',
            draft:h.$('${composer}').value==='独立草稿',fits:h.stats().fits};
    })()`);
    const result=await read();
    await p.shot('C06-bound');
    assert.ok(summary?.state==='succeeded' && summary.resultPreview==='progress' && pending.segments.length && patch);
    assert.ok(patch.contentRevision>0 && patch.contentRevision<=latest.mainHistory.contentRevision);
    // A stale patch from either window must not append another segment or restart the spinner.
    const duplicate={...patch,segments:[{kind:'text',text:'progress'}],pending:true};
    await p.send({...duplicate,generation:initial,contentRevision:99});
    await p.send(duplicate);
    assert.deepEqual(await read(),result);
    // Returning from the read-only archive requests a full live page, not another CLI call.
    await p.point('[data-action="mainHistory/native"]');
    await f.handle(await p.ev(`h.last('mainHistory/native')`));await drain();
    assert.ok(host.mainHistoryReadOnly);assert.equal((await read()).assistants,0);
    await p.shot('C06-archive');
    await p.point('[data-action="mainHistory/latest"]');await drain();
    assert.ok(!host.mainHistoryReadOnly);
    const returned=await read();await p.shot('C06-return');
    assert.equal(cli.inputs.length,1);
    assert.deepEqual(returned,{assistants:1,answerCount:1,settled:true,queueVisible:true,draft:true,fits:true});
    assert.deepEqual(result,returned,'First live reply must match the full page without manually reopening history');
    return {...result,returned:true,oldRevision:latest.mainHistory.contentRevision,newRevision:patch.contentRevision};
}

const recoveryCases=Object.fromEntries(['main','left','editor'].flatMap(area=>[320,760].map(width=>[
    `R06-${area}-${width}`,f=>require('./check-submission-recovery.cjs').run(f,area,width,installClock)])));
const replyCases=Object.fromEntries(['main','left','editor'].flatMap(area=>[320,760].map(width=>[
    `R07-${area}-${width}`,f=>require('./check-task-replies.cjs').run(f,area,width)])));
const attachmentCases=Object.fromEntries(['main','left','editor'].flatMap(area=>[320,760].map(width=>[
    `R08-${area}-${width}`,f=>require('./check-attachment-projection.cjs').run(f,area,width)])));
const integrityCases=Object.fromEntries(['main','left','editor'].flatMap(area=>[320,760].map(width=>[
    `R11-${area}-${width}`,f=>require('./check-result-integrity.cjs').run(f,area,width)])));
const crossCases=Object.fromEntries(['C01-queue','C01-resend','C02','C04','C05'].flatMap(mode=>[320,760].map(width=>[
    `${mode}-${width}`,(f,p)=>require('./check-queue-cross.cjs').run(f,p,mode,width)])));
for(const width of [320,760]){
    crossCases[`C06-${width}`]=firstBoundReply;
    crossCases[`C07-${width}`]=compactRetry;
}
const cases={...crossCases,...integrityCases,...attachmentCases,...replyCases,...recoveryCases,...resendCases,R05:f=>longLive(f,undefined,true),'R04-320':bindingCase,'R04-760':bindingCase,'R02-320':roundTrip,'R02-760':roundTrip,legacy,P01:(f,p)=>composerCase(f,p,true),P02:switchBack,P03:missing,P04:localCache,P05:longLive,
    P06:(f,p)=>composerCase(f,p,false),P07:progress,P08:attachment,P09:(f,p)=>historyCase(f.tmp,p,false),
    P10:(f,p)=>historyCase(f.tmp,p,true),P11:detail};
async function probe(name,tmp){
    const ui=Object.hasOwn(crossCases,name)||Object.hasOwn(resendCases,name)||name.startsWith('R02-')||name.startsWith('R04-')||['P01','P06','P09','P10'].includes(name),stub={values:{}};
    let driver,p,f;
    try{
        if(ui){
            const template=await html(installProbe,stub);driver=browser(tmp);
            p=await openPage(driver,tmp,template,name.includes('-760')?760:320,name.endsWith('-reference')?'before':'main');
        }else require('../out/chat/__tests__/testUtils/vscodeStub').installVscodeStub(stub);
        f=['P09','P10'].includes(name)?{tmp}:await fixture(tmp,stub);
        const result=await cases[name](f,p);
        if(p){
            const {errors,same,domPeak,cachePeak}=await p.ev('h.stats()');
            assert.ok(!errors && same && domPeak<=500 && cachePeak<=500);
            Object.assign(result,{domPeak,cachePeak,errors});
        }
        if(f.cli)result.writes=f.cli.counts();
        return result;
    }finally{
        try{await f?.close?.();}finally{try{await p?.close();}finally{await driver?.close();}}
    }
}

// Only aggregate counters cross the process boundary. Do not echo arbitrary logs, failed
// assertions, native IDs, file names, serialized messages or browser exceptions.
const report=data=>require('node:fs').writeSync(3,JSON.stringify(data));
async function run(){
    if(process.argv[2]==='--case'){
        const name=process.argv[3],tmp=await fs.realpath(os.tmpdir());
        assert.ok(Object.hasOwn(cases,name) && path.basename(tmp)==='tmp' && path.basename(path.dirname(tmp)).startsWith('f00-'));
        const end=setTimeout(()=>{report({error:'timeout'});process.exit(1);},30000);
        try{report(await probe(name,tmp));}finally{clearTimeout(end);}
        return;
    }
    const mode=process.argv[2];
    assert.ok(['--r01','--r02','--r04','--r05','--r06','--r07','--r08','--r11','--cross','--before'].includes(mode));const results={};
    const names=process.argv.length>3?process.argv.slice(3):Object.keys(cases).filter(n=>{
        if(mode==='--cross')return Object.hasOwn(crossCases,n);
        if(mode==='--r11')return Object.hasOwn(integrityCases,n) || n==='legacy' || n==='P11';
        if(mode==='--r08')return Object.hasOwn(attachmentCases,n);
        if(mode==='--r07')return Object.hasOwn(replyCases,n);
        if(mode==='--r05')return n==='R05';
        if(mode==='--r04')return n.startsWith('R04-');
        if(mode==='--r06')return Object.hasOwn(recoveryCases,n);
        if(mode==='--r02')return n.startsWith('R02-');
        if(mode==='--r01')return Object.hasOwn(resendCases,n) && (!n.endsWith('-reference') || process.env.HISTORY_REFERENCE);
        return n==='legacy' || n.startsWith('P');
    });
    for(const name of names){
        assert.ok(Object.hasOwn(cases,name));
        const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'f00-')));
        try{
            const home=path.join(root,'home'),tmp=path.join(root,'tmp'),config=path.join(root,'cli');
            for(const dir of [home,tmp,config])await fs.mkdir(dir,{mode:0o700});
            const env={HOME:home,USERPROFILE:home,TMPDIR:tmp,CLAUDE_CONFIG_DIR:config,PATH:path.dirname(process.execPath)+path.delimiter+'/usr/bin:/bin'};
            for(const key of ['CHROME_BIN','HISTORY_SHOTS','HISTORY_REFERENCE','PLAYWRIGHT_PATH'])if(process.env[key])env[key]=process.env[key];
            if((Object.hasOwn(recoveryCases,name) || Object.hasOwn(replyCases,name) || Object.hasOwn(attachmentCases,name) || Object.hasOwn(integrityCases,name)) && env.PLAYWRIGHT_PATH && path.isAbsolute(env.PLAYWRIGHT_PATH))env.NODE_PATH=path.dirname(env.PLAYWRIGHT_PATH);
            const child=spawnSync(process.execPath,[__filename,'--case',name],{env,cwd:root,encoding:'utf8',timeout:35000,
                stdio:['ignore','ignore','ignore','pipe']});
            const data=child.output?.[3];results[name]=data?JSON.parse(data):{error:'child',status:child.status};
            if(mode==='--r11' && name==='P11' && !results[name].error){
                const {normal,hits,readStdin,beforeVersion,afterVersion}=results[name];
                assert.ok(normal===2 && hits===0 && readStdin===0 && beforeVersion===afterVersion);
            }
            if(child.status!==0 || results[name].error)process.exitCode=1;
        } finally {await fs.rm(root,{recursive:true,force:true,maxRetries:3});}
    }
    process.stdout.write(JSON.stringify(results,null,2)+'\n');
}
if(require.main===module)run().catch(e=>{
    const lines=[...String(e.stack).matchAll(/check-(?:queue-cross|queue-history-fixes|submission-recovery|main-task-queue|task-replies|attachment-projection|result-integrity)\.cjs:(\d+)/g)].map(m=>Number(m[1]));
    const error={error:e instanceof assert.AssertionError?'assertion':'setup',lines,
        ...(typeof e.code==='string' && /^[A-Z_]+$/.test(e.code)?{code:e.code}:{}),
        sources:[...String(e.stack).matchAll(/\/(\w+\.(?:c?js)):(\d+):\d+\)?$/gm)].slice(0,5).map(m=>[m[1],+m[2]])};
    if(process.argv[2]==='--case')report(error);else process.stderr.write(JSON.stringify(error)+'\n');
    process.exitCode=1;
});
