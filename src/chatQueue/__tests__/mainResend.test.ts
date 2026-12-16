/** R01: real main host, real queue and adapter, isolated synthetic CLI and workspace. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,rm,writeFile,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
import {controlledCli,writeBarrier} from './controlledCli';
import type {QueueView} from '../protocol';
const stub=installVscodeStub({values:{}});
const rt=require('../../runtime') as typeof import('../../runtime');
const sessions=require('../../chatRuntime/chatSession') as typeof import('../../chatRuntime/chatSession');
const life=require('../../chatRuntime/cliLifecycle') as typeof import('../../chatRuntime/cliLifecycle');
const web=require('../../chatRuntime/webviewMessages') as typeof import('../../chatRuntime/webviewMessages');
const msg=require('../../chatRuntime/chatMessaging') as typeof import('../../chatRuntime/chatMessaging');
const events=require('../../chatRuntime/cliEventHandlers') as typeof import('../../chatRuntime/cliEventHandlers');
const healing=require('../../chatRuntime/selfHealing') as typeof import('../../chatRuntime/selfHealing');
const {routes,resetAllRouteBusy}=require('../../chatRuntime/routeState') as typeof import('../../chatRuntime/routeState');
const queue=require('../mainHost') as typeof import('../mainHost');
const admission=require('../mainAdmission') as typeof import('../mainAdmission');
const {QueueStore}=require('../store') as typeof import('../store');
const {ChatViewHost}=require('../../chat/chatViewHost') as typeof import('../../chat/chatViewHost');
const {StreamJsonCliAdapter}=require('../../chat/cli/cliAdapter') as typeof import('../../chat/cli/cliAdapter');
const handle=web.handleChatWebviewMessage,live=sessions.chatSessionState;
const noop=()=>{};

test('R01 real main resend handoff',{timeout:65000},async t=>{
    const temp=await mkdtemp(join(tmpdir(),'queue-resend-')),cwd=join(temp,'work'),storage=join(temp,'private');
    await mkdir(cwd);await mkdir(storage);stub.workspaceFolderFsPath=cwd;
    const state=new Map<string,unknown>();
    rt.setExtensionContext({storageUri:{fsPath:storage,toString:()=>storage},workspaceState:{get:(k:string)=>state.get(k),
        update:async(k:string,v:unknown)=>{state.set(k,structuredClone(v));}}} as never);
    const host=new ChatViewHost({} as never),frames:any[]=[];rt.setChatViewHost(host);
    let dropCut=false;
    function attach(){host['target']={view:{show:noop},webview:{postMessage:async({message}:any)=>{
        if(dropCut && message.type==='messages/truncate')return false;
        frames.push(structuredClone(message));return true;
    }}} as never;}
    attach();
    const original=controlledCli(StreamJsonCliAdapter),replacement=controlledCli(StreamJsonCliAdapter);
    let running=true,stops=0,startFailure=false,stopFailure=false;
    let onStop:()=>Promise<void>=async()=>{};
    routes.normal.process={isRunning:()=>running,getCwd:()=>cwd,stop:async()=>{
        stops++;await onStop();if(stopFailure)throw Error('synthetic stop');running=false;
    }} as never;
    life.configureCliLifecycle({getActiveAssistantId:()=>live.activeAssistantMessageId,finishActiveAssistantMessage:sessions.finishActiveAssistantMessage,
        cancelPendingResend:healing.cancelPendingResend,clearHttpExpectation:noop} as never);
    t.mock.method(life,'getChatCliConfigService',()=>({getConfig:()=>({cwd,cliPath:'offline',cliEnv:{CLAUDE_CONFIG_DIR:join(temp,'native')}})} as never));
    t.mock.method(life,'ensureChatCliStarted',async()=>{
        if(startFailure)throw Error('synthetic start');
        if(!running || !routes.normal.adapter){running=true;routes.normal.adapter=replacement.adapter;}
    });
    t.mock.method(life,'restartChatCliPair',async()=>{});
    t.mock.method(life,'getChatCliSessionStore',()=>({writeSessionId:async()=>{},clearSessionId:async()=>{}} as never));
    sessions.configureChatSession({getModelLabelForRoute:()=>''});
    web.configureWebviewMessages({clearHttpExpectation:noop,cancelPendingResend:healing.cancelPendingResend,cancelAutoContinue:noop} as never);
    msg.configureChatMessaging({openBuiltInChat:async()=>host.open(live.messages,''),switchChatRoute:async()=>{},armHttpExpectation:noop,
        clearHttpExpectation:noop,cancelPendingResend:healing.cancelPendingResend,showChatToast:async()=>{}});
    events.configureCliEventHandlers({recoveryController:healing.requestRecoveryController,showChatToast:async()=>{}});
    t.after(async()=>{
        await queue.closeMainQueue();healing.cancelPendingResend('cleanup');resetAllRouteBusy();await sessions.flushPersistedChatSession();
        rt.setChatViewHost(undefined);rt.setExtensionContext(undefined);host.dispose();original.adapter.dispose();replacement.adapter.dispose();
        stub.workspaceFolderFsPath=undefined;await rm(temp,{recursive:true,force:true});
    });
    const snapshot=():QueueView=>frames.slice().reverse().find(m=>m.type==='queue/snapshot' && m.snapshot)?.snapshot;
    const writes=()=>original.inputs.length+replacement.inputs.length;
    const submit=(attachments?:Array<{path:string}>)=>handle({type:'queue/submit',viewGeneration:host.mainHistoryGeneration,submissionId:randomUUID(),text:'original',draftRevision:1,queueId:snapshot().queueId,attachments});
    const finish=async(owner=healing.getRecoveryAdapterIdentity(routes.normal.adapter!))=>{
        assert.ok(owner);await events.handleParsedCliEvent({type:'done',turnFinished:true,turnResult:{isError:false}},'normal',owner);
    };
    const start=async(idle=false,attachments?:Array<{path:string}>)=>{
        resetAllRouteBusy();healing.cancelPendingResend('reset');running=true;stops=0;startFailure=stopFailure=dropCut=false;onStop=async()=>{};
        const sid=randomUUID();routes.normal.sessionId=routes.taskFlow.sessionId=sid;routes.normal.adapter=original.adapter;
        Object.assign(live,{cwd,reportedCwd:cwd,sessionId:sid,remoteTargetEpoch:randomUUID(),messages:[],activeAssistantMessageId:undefined});
        frames.length=0;await host.open(live.messages,'');await handle({type:'queue/read'});
        if(idle){await sessions.appendLocalChatMessage('user','original');await sessions.appendLocalChatMessage('assistant','tail');}
        else await submit(attachments);
        const id=live.messages[0].id,generation=frames.slice().reverse().find(m=>m.mainHistory).mainHistory.generation;
        const request={type:'user/resend' as const,id,generation,text:'edited',requestId:randomUUID()};
        assert.ok(host.canResend(id,generation));await sessions.flushPersistedChatSession();
        return {request,before:live.messages,ids:live.messages.map(m=>m.id),n:writes(),batch:snapshot().batch?.id,owner:healing.getRecoveryAdapterIdentity(original.adapter)};
    };
    const result=(id:string)=>frames.slice().reverse().find(m=>m.type==='user/resendResult' && m.requestId===id)?.status;
    const reopen=async()=>{await sessions.flushPersistedChatSession();sessions.restorePersistedChatSession();await sessions.ensureSidebarHistoryRestored();await host.open(live.messages,'');};
    const checkOld=async(f:Awaited<ReturnType<typeof start>>)=>{
        assert.ok(live.messages===f.before);assert.ok(!frames.some(m=>m.type==='messages/truncate'));
        await reopen();assert.ok(live.messages.every((m,i)=>m.id===f.ids[i]));assert.equal(live.messages.length,f.ids.length);
    };
    await t.test('running handoff stops only the old lease and writes one edit',{timeout:6000},async()=>{
        const f=await start();await handle(f.request);
        assert.equal(stops,1);assert.equal(writes()-f.n,1);assert.equal(result(f.request.requestId),'confirmed');
        assert.equal(admission.mainLease(),undefined);assert.equal(snapshot().batch?.id,f.batch);
        assert.equal(snapshot().batch?.rows[0].state,'cancelled');assert.equal(snapshot().paused,null);
        assert.equal(frames.filter(m=>m.type==='messages/truncate').length,1);assert.equal(live.messages.length,2);
        assert.ok(live.messages[0].text===f.request.text);const active=live.activeAssistantMessageId;assert.ok(active);
        await finish(f.owner);assert.equal(live.activeAssistantMessageId,active);await finish();await reopen();
        assert.ok(!live.messages.some(m=>f.ids.includes(m.id)));assert.equal(live.messages.length,2);
        t.diagnostic('R01 running stops=1 stdin=2 cuts=1 reopened=2');
    });
    for(const mode of ['idle','natural','duringStop','lostCut'] as const)await t.test(mode,{timeout:6000},async()=>{
        const f=await start(mode==='idle');dropCut=mode==='lostCut';
        if(mode==='duringStop')onStop=()=>finish(f.owner);
        const resending=handle(f.request);
        if(mode==='natural')await finish(f.owner);
        await resending;
        assert.equal(writes()-f.n,1);assert.equal(result(f.request.requestId),'confirmed');
        assert.equal(stops,Number(mode==='lostCut'||mode==='duringStop'));
        if(mode==='natural'||mode==='duringStop')assert.equal(snapshot().batch?.rows[0].state,'succeeded');
        if(dropCut)assert.ok(frames.some(m=>m.type==='session/init' && m.replace));
        assert.ok(live.messages[0].text===f.request.text);await finish();await reopen();
        assert.equal(live.messages.length,2);assert.ok(!live.messages.some(row=>f.ids.includes(row.id)));
    });
    for(const mode of ['waiting','editing','permission','missingAttachment','stop','startup','reject','callbackError','exit','checkpoint'] as const){
        await t.test(mode,{timeout:6500},async sub=>{
            const source=join(cwd,'sample.txt');
            if(mode==='missingAttachment')await writeFile(source,'sample');
            const f=await start(false,mode==='missingAttachment'?[{path:source}]:undefined);
            const release=mode==='permission'?admission.holdQueuePermission():noop;
            if(mode==='missingAttachment'){
                const q=await queue.boundMainQueue(),id=q.snapshot().items[0].attachments![0].id;
                await unlink(join(storage,'chat-queues',q.id+'.attachments',id));
            }
            if(mode==='waiting'||mode==='editing'){
                await submit();await submit();
                if(mode==='editing'){
                    const q=snapshot(),b=q.items[1];
                    await handle({type:'queue/edit',viewGeneration:host.mainHistoryGeneration,queueId:q.queueId,action:'begin',revision:b.revision,itemId:b.itemId});
                }
            }
            const before=snapshot();stopFailure=mode==='stop';startFailure=mode==='startup';
            if(mode==='checkpoint')sub.mock.method(QueueStore.prototype,'save',async()=>{throw Error('fixture checkpoint');});
            if(mode==='reject'||mode==='callbackError'||mode==='exit')replacement.plan({outcome:mode});
            try {await handle(f.request);}finally{release();}
            const attempted=mode==='callbackError'||mode==='exit';
            assert.equal(result(f.request.requestId),attempted?'unknown':'rejected');
            assert.equal(writes()-f.n,Number(attempted));assert.equal(snapshot().batch?.id,f.batch);
            if(['waiting','editing','permission','missingAttachment'].includes(mode)){
                assert.equal(stops,0);assert.deepEqual(snapshot(),before);
            }else assert.equal(stops,1);
            if(mode==='stop')assert.equal(snapshot().paused,'stopped');
            if(mode==='checkpoint')assert.ok(admission.mainLease());
            await checkOld(f);
            if(attempted){
                assert.ok(!healing.requestRecoveryController.hasPendingRecovery());
                const retry={...f.request,generation:host.mainHistoryGeneration,requestId:randomUUID()};
                await handle(retry);assert.equal(result(retry.requestId),'unknown');assert.equal(writes()-f.n,1);
                assert.ok(!JSON.stringify(state.get('main.resend.v1')).includes(f.request.text));
            }
            t.diagnostic(`R01 ${mode} ${JSON.stringify({stops,stdinDelta:writes()-f.n,old:live.messages.length,review:attempted})}`);
        });
    }
    await t.test('duplicate clicks, racing submission, early segments and usage remain behind the pipe receipt',{timeout:8000},async()=>{
        const f=await start(),callback=writeBarrier();replacement.plan({callback});
        const pending=handle(f.request);
        try {
            await callback.entered;assert.equal(stops,1);assert.ok(admission.resendPending());assert.ok(!admission.mainLease());
            await handle(f.request);await handle({...f.request,requestId:randomUUID()});await submit();
            assert.ok(frames.some(m=>m.type==='queue/receipt' && !m.accepted));
            await assert.rejects(msg.sendUserMessageToCli('other'),/RESEND_BUSY/);
            const owner=healing.getRecoveryAdapterIdentity(replacement.adapter)!;assert.ok(owner);
            const {createRequestUsageContext,normalizeRequestUsage}=require('../../relay/requestUsage') as typeof import('../../relay/requestUsage');
            const {requestUsageRegistry}=require('../../chatRuntime/requestUsage') as typeof import('../../chatRuntime/requestUsage');
            const context=createRequestUsageContext({metadata:{session_id:live.sessionId}},'normal','fixture','model');
            requestUsageRegistry.registerRequest(context);
            await sessions.recordChatRequestUsage(normalizeRequestUsage(context,{inputTokens:2},'completed'));
            assert.ok(!frames.some(m=>m.type==='request/usage'));
            await events.handleParsedCliEvent({type:'segments',segments:[{kind:'markdown',text:'sample',requestId:context.requestId},{kind:'usage',text:'sample'}]},'normal',owner);
            await finish(owner);await sessions.flushPersistedChatSession();
            assert.equal(live.messages,f.before);assert.equal(live.messages[1].segments.length,0);
            assert.equal(frames.filter(m=>m.type==='messages/truncate').length,0);
            const cached=state.get('claudeRouter.chat.session.v1') as {messages:{id:string}[]};
            assert.deepEqual(cached.messages.map(m=>m.id),f.ids);assert.equal(writes()-f.n,1);
        } finally {callback.release();await pending;}
        assert.equal(result(f.request.requestId),'confirmed');assert.equal(writes()-f.n,1);
        assert.equal(live.activeAssistantMessageId,undefined);assert.deepEqual(live.messages[1].segments.map(s=>s.kind),['markdown','usage']);
        assert.equal(frames.filter(m=>m.type==='request/usage').length,1);
        assert.ok(live.messages[1].segments[0].requestUsage);
        assert.ok(!admission.resendPending());await reopen();assert.equal(live.messages[1].segments.length,2);
    });
    await t.test('changing presentation during the old stop invalidates the edit',{timeout:5000},async()=>{
        const f=await start();onStop=async()=>{attach();};await handle(f.request);
        assert.equal(stops,1);assert.equal(writes()-f.n,0);assert.equal(result(f.request.requestId),undefined);
        assert.ok(!admission.resendPending());assert.equal(snapshot().batch?.rows[0].state,'cancelled');await checkOld(f);
    });
    await t.test('switch intent cancels pre-attempt write and cannot retarget the new session',{timeout:7000},async()=>{
        const f=await start(),before=writeBarrier();replacement.plan({before});
        const pending=handle(f.request);await before.entered;
        const switchWork=assert.rejects(handle({type:'session/resume',sessionId:randomUUID()}),{code:'ENOENT'});
        before.release();await Promise.all([pending,switchWork]);assert.equal(writes()-f.n,0);
        assert.equal(result(f.request.requestId),'rejected');await checkOld(f);
    });
    await t.test('a same-tick earlier submission keeps its position',{timeout:6000},async()=>{
        const f=await start();const first=submit();const second=handle(f.request);
        await Promise.all([first,second]);assert.equal(stops,0);assert.equal(writes(),f.n);
        assert.equal(result(f.request.requestId),'rejected');assert.equal(snapshot().items[1]?.state,'waiting');
    });
    await t.test('overflow cannot drop the terminal event or end the previous reply',{timeout:6000},async()=>{
        const f=await start(),callback=writeBarrier();replacement.plan({callback});
        const pending=handle(f.request);await callback.entered;
        try {
            const owner=healing.getRecoveryAdapterIdentity(replacement.adapter)!;
            for(let i=0;i<163;i++)await events.handleParsedCliEvent({type:'segments',segments:[{kind:'markdown',text:'sample'}]},'normal',owner);
            await finish(owner);assert.equal(live.messages,f.before);
        }finally{callback.release();await pending;}
        assert.equal(result(f.request.requestId),'confirmed');assert.equal(live.activeAssistantMessageId,undefined);
        assert.equal(routes.normal.pendingTurns,0);assert.ok(live.messages[1].segments.length<=160);assert.equal(writes(),f.n+1);
    });
    await t.test('available private copy is verified before stop and delivered once',{timeout:7000},async()=>{
        const source=join(cwd,'retained.txt');await writeFile(source,'sample');
        const f=await start(false,[{path:source}]);const expected=original.inputs.at(-1)!.files;
        await unlink(source);await handle(f.request);
        assert.equal(result(f.request.requestId),'confirmed');assert.equal(writes()-f.n,1);assert.equal(stops,1);
        assert.equal(expected.length,1);assert.deepEqual(replacement.inputs.at(-1)?.files,expected);
        assert.ok(live.messages[0].text===f.request.text);await finish();
    });
    await t.test('a conflicting saved session fails before stop',{timeout:5000},async sub=>{
        const f=await start();sub.mock.method(life,'mainResumeId',async()=>randomUUID());
        await handle(f.request);assert.equal(stops,0);assert.equal(writes(),f.n);
        assert.equal(result(f.request.requestId),'rejected');await checkOld(f);
    });
    await t.test('remount after attempted write redraws confirmed rows without retargeting the receipt',{timeout:6000},async()=>{
        const f=await start(),callback=writeBarrier();replacement.plan({callback});
        const sending=handle(f.request);await callback.entered;
        try {attach();await host.open(live.messages,'');assert.equal(live.messages,f.before);}
        finally {callback.release();await sending;}
        assert.equal(result(f.request.requestId),undefined);assert.equal(writes(),f.n+1);
        assert.ok(!frames.some(m=>m.type==='messages/truncate'));
        assert.ok(frames.some(m=>m.type==='session/init' && m.replace && m.messages[0]?.text===f.request.text));
        await finish();await reopen();assert.ok(live.messages[0].text===f.request.text);
    });
    await t.test('a visible older user row cannot steal an unrelated running grant',{timeout:6000},async()=>{
        const old=await start(true);await submit();const before=snapshot();
        assert.ok(host.canResend(old.request.id,old.request.generation));
        await handle(old.request);assert.equal(stops,0);assert.equal(result(old.request.requestId),'rejected');
        assert.deepEqual(snapshot(),before);assert.equal(writes()-old.n,1);assert.equal(live.messages,old.before);
    });
    await t.test('a pending journal from a previous owner blocks replay after reopen',{timeout:6000},async()=>{
        const {recordResend,resendTarget}=require('../../chatRuntime/resendStage') as typeof import('../../chatRuntime/resendStage');
        const f=await start(true);
        await recordResend(resendTarget(f.request.id,live.cwd,live.sessionId,live.remoteTargetEpoch),f.request.requestId,'pending');
        await reopen();const retry={...f.request,requestId:randomUUID(),generation:host.mainHistoryGeneration};
        await handle(retry);assert.equal(result(retry.requestId),'unknown');assert.equal(writes(),f.n);
        assert.equal(live.messages.length,2);assert.equal(stops,0);
    });
    await t.test('a switch during the callback does not apply the cut to a replacement history',{timeout:8000},async()=>{
        const f=await start(),callback=writeBarrier();replacement.plan({callback});
        const sid=randomUUID(),root=sessions.resolveClaudeProjectDir(cwd,join(temp,'native'));
        await mkdir(root,{recursive:true});const id=randomUUID();
        await writeFile(join(root,sid+'.jsonl'),JSON.stringify({uuid:id,sessionId:sid,type:'user',message:{content:'sample'}})+'\n');
        const sending=handle(f.request);await callback.entered;
        const switching=handle({type:'session/resume',sessionId:sid});
        try {assert.equal(live.messages,f.before);assert.equal(writes(),f.n+1);}
        finally {callback.release();await Promise.all([sending,switching]);}
        assert.equal(live.sessionId,sid);assert.deepEqual(live.messages.map(r=>r.id),[id]);
        assert.equal(writes(),f.n+1);assert.equal(result(f.request.requestId),'confirmed');
        assert.ok(!admission.resendPending());
    });
    await t.test('stale target and duplicate user identity cannot stop a live task',{timeout:5000},async()=>{
        const f=await start();await handle({...f.request,generation:'retired'});
        live.messages.push({...live.messages[0]});await handle(f.request);
        assert.equal(stops,0);assert.equal(writes()-f.n,0);assert.ok(!admission.resendPending());
    });
});
