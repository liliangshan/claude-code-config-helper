/** R03: history validation fences admission, not the current writer or its terminal evidence. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import {mkdir,mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
import {controlledCli,writeBarrier} from './controlledCli';
import type {QueueView} from '../protocol';

const stub=installVscodeStub({values:{}});
const runtime=require('../../runtime') as typeof import('../../runtime');
const chat=require('../../chatRuntime/chatSession') as typeof import('../../chatRuntime/chatSession');
const {ChatViewHost}=require('../../chat/chatViewHost') as typeof import('../../chat/chatViewHost');
const lifecycle=require('../../chatRuntime/cliLifecycle') as typeof import('../../chatRuntime/cliLifecycle');
const web=require('../../chatRuntime/webviewMessages') as typeof import('../../chatRuntime/webviewMessages');
const editor=require('../../editorChat/entry') as typeof import('../../editorChat/entry');
const route=require('../../chatRuntime/routeState') as typeof import('../../chatRuntime/routeState');
const healing=require('../../chatRuntime/selfHealing') as typeof import('../../chatRuntime/selfHealing');
const events=require('../../chatRuntime/cliEventHandlers') as typeof import('../../chatRuntime/cliEventHandlers');
const queue=require('../mainHost') as typeof import('../mainHost');
const {mainLease}=require('../mainAdmission') as typeof import('../mainAdmission');
const {StreamJsonCliAdapter}=require('../../chat/cli/cliAdapter') as typeof import('../../chat/cli/cliAdapter');
const handle=web.handleChatWebviewMessage;

// One physical sidebar writer per process. Each case uses a fresh session and queue identity.
test('R03 main history switch admission and settlement',{timeout:40000},async t=>{
    const temp=await mkdtemp(join(tmpdir(),'switch-main-'));
    const cwd=join(temp,'work'),config=join(temp,'native'),storage=join(temp,'private');
    const dir=chat.resolveClaudeProjectDir(cwd,config);
    for(const d of [cwd,dir,storage])await mkdir(d,{recursive:true});
    const file=(id:string)=>join(dir,id+'.jsonl');
    const history=async(id:string,sid=id)=>writeFile(file(id),JSON.stringify({sessionId:sid,uuid:randomUUID(),type:'user',message:{content:'sample'}})+'\n');
    const cli=controlledCli(StreamJsonCliAdapter),host=new ChatViewHost({} as never);
    const signal=new EventEmitter(),live=chat.chatSessionState;
    let snapshot!:QueueView,cancelled=0,stops=0,refused=0,details=0;
    let selected:string|undefined,failCache=false;
    const state=new Map<string,unknown>();
    const workspaceState={get:(key:string)=>state.get(key),update:async(key:string,value:unknown)=>{
        if(failCache){failCache=false;throw Error('fixture cache');}
        state.set(key,structuredClone(value));
    }};
    const stop=async()=>{stops++;route.resetAllRouteBusy();await chat.finishActiveAssistantMessage();};
    host['target']={view:{show(){}},webview:{postMessage:async({message:m}:any)=>{
        if(m.type==='queue/snapshot' && m.snapshot)snapshot=m.snapshot;
        if(m.type==='queue/receipt' && !m.accepted)refused++;
        if(m.type==='queue/resultDetail')details++;
        signal.emit('frame');return true;
    }}} as never;
    runtime.setChatViewHost(host);stub.workspaceFolderFsPath=cwd;
    runtime.setExtensionContext({storageUri:{fsPath:storage,toString:()=>storage},workspaceState} as never);
    const workspace=require('vscode').workspace;workspace.isTrusted=true;
    t.after(()=>{delete workspace.isTrusted;});
    chat.configureChatSession({getModelLabelForRoute:()=>''});
    web.configureWebviewMessages({clearHttpExpectation(){},cancelPendingResend(){cancelled++;},cancelAutoContinue(){}} as never);
    events.configureCliEventHandlers({recoveryController:healing.requestRecoveryController,showChatToast:async()=>{}});
    t.mock.method(lifecycle,'ensureChatCliStarted',async()=>{route.routes.normal.adapter=cli.adapter;});
    t.mock.method(lifecycle,'getChatCliConfigService',()=>({getConfig:()=>({cwd,cliPath:'fixture',cliEnv:{CLAUDE_CONFIG_DIR:config}})} as never));
    t.mock.method(lifecycle,'getChatCliSessionStore',()=>({
        readSessionId:async()=>selected,
        writeSessionId:async(_cwd:string,id:string)=>{selected=id;},
        clearSessionId:async()=>{selected=undefined;}
    } as never));
    const realHistoryStop=lifecycle.stopSidebarForHistorySwitch;
    t.mock.method(lifecycle,'stopSidebarForHistorySwitch',stop);
    t.mock.method(lifecycle,'restartChatCliPair',async()=>{});
    t.after(async()=>{
        await queue.closeMainQueue();healing.cancelPendingResend('fixture');route.resetAllRouteBusy();
        await chat.flushPersistedChatSession();cli.adapter.dispose();runtime.setExtensionContext(undefined);
        runtime.setChatViewHost(undefined);host.dispose();stub.workspaceFolderFsPath=undefined;
        await rm(temp,{recursive:true,force:true});
    });
    const wait=async(ready:()=>boolean)=>{
        const deadline=AbortSignal.timeout(4500);
        while(!ready())await once(signal,'frame',{signal:deadline});
    };
    const resume=(sessionId:string)=>handle({type:'session/resume',sessionId});
    const submit=()=>handle({type:'queue/submit',viewGeneration:host.mainHistoryGeneration,queueId:snapshot.queueId,submissionId:randomUUID(),text:'sample',draftRevision:1});
    const finish=async(owner=healing.getRecoveryAdapterIdentity(cli.adapter))=>{
        assert.ok(owner);await events.handleParsedCliEvent({type:'done',turnFinished:true,turnResult:{isError:false}},'normal',owner);
    };
    const idle=()=>wait(()=>!mainLease() && !snapshot.items.length);
    const fresh=async()=>{
        const sid=randomUUID();await history(sid);selected=sid;
        route.resetAllRouteBusy();route.routes.normal.sessionId=sid;route.routes.taskFlow.sessionId=sid;
        Object.assign(live,{messages:[],sessionId:sid,cwd,reportedCwd:cwd,remoteTargetEpoch:randomUUID(),activeAssistantMessageId:undefined});
        await host.open(live.messages,'');await handle({type:'queue/read'});
        assert.equal(snapshot.version,0);assert.equal(snapshot.paused,null);return sid;
    };
    const report=(name:string,before:QueueView,after:QueueView,n:number)=>t.diagnostic(`R03 main ${name} `+
        JSON.stringify({from:before.version,to:after.version,paused:after.paused,stdin:cli.inputs.length-n}));
    await t.test('a cold read held by nested validation is delivered on final release',{timeout:5000},async()=>{
        const a=queue.beginQueueSwitch(),b=queue.beginQueueSwitch();
        await handle({type:'queue/read'});await a();assert.equal(queue.mainQueueVersion(),undefined);
        await b();assert.equal(queue.mainQueueVersion(),0);assert.equal(snapshot.version,0);assert.equal(cli.inputs.length,0);
    });
    for(const mode of ['missing','unreadable','empty','occupied','mismatch','reload'] as const){
        await t.test(mode,{timeout:7000},async sub=>{
            const sid=await fresh();await submit();await finish();await idle();
            const n=cli.inputs.length,before=snapshot,oldStops=stops,oldCancelled=cancelled,rows=live.messages;
            const dest=mode==='reload'?sid:randomUUID();
            if(mode==='empty')await writeFile(file(dest),'{}\n');
            if(mode==='unreadable'){
                await history(dest);
                const fs=require('node:fs/promises') as typeof import('node:fs/promises');
                const open=fs.open;
                sub.mock.method(fs,'open',async(...args:Parameters<typeof open>)=>{
                    if(args[0]===file(dest))throw Object.assign(Error('fixture access denied'),{code:'EACCES'});
                    return open(...args);
                });
            }
            if(mode==='mismatch')await history(dest,randomUUID());
            if(mode==='occupied')sub.mock.method(editor,'isEditorCliSessionOwned',async()=>true);
            if(mode==='occupied' || mode==='reload')await resume(dest);
            else if(mode==='missing' || mode==='unreadable')await assert.rejects(resume(dest),{code:mode==='missing'?'ENOENT':'EACCES'});
            else await assert.rejects(resume(dest),mode==='mismatch'?/identity mismatch/:/no readable conversation/);
            const after=snapshot;report(mode,before,after,n);
            assert.deepEqual(after,before);assert.equal(live.sessionId,sid);assert.equal(stops-oldStops,Number(mode==='reload'));
            if(mode!=='reload'){assert.equal(cancelled,oldCancelled);assert.equal(live.messages,rows);}
            assert.equal(cli.inputs.length,n);await submit();assert.equal(cli.inputs.length,n+1);
            await finish();await idle();assert.equal(snapshot.paused,null);assert.equal(cli.inputs.length,n+1);
        });
    }
    await t.test('overlapping validation, late completion and exactly one successor',{timeout:8000},async sub=>{
        await fresh();const n=cli.inputs.length;await submit();await submit();
        const a=healing.getRecoveryAdapterIdentity(cli.adapter)!;
        const first=writeBarrier(),second=writeBarrier();let checks=0;
        sub.mock.method(editor,'isEditorCliSessionOwned',async()=>{await (++checks===1?first:second).hold();return true;});
        const before=snapshot,rejections=refused,oldCancelled=cancelled;
        const one=resume(randomUUID());await first.entered;const two=resume(randomUUID());
        try{
            await submit();assert.equal(refused,rejections+1);assert.equal(checks,1);
            await finish(a);first.release();await one;await second.entered;
            assert.equal(cli.inputs.length,n+1);assert.equal(cancelled,oldCancelled);assert.equal(queue.mainQueueHasPending(),true);
        } finally {first.release();second.release();await Promise.all([one,two]);}
        await wait(()=>snapshot.batch?.rows[1]?.state==='running' && cli.inputs.length===n+2);
        const b=mainLease();assert.ok(b);await finish(a);assert.equal(mainLease(),b);assert.equal(b.terminal,undefined);
        await finish();await idle();assert.equal(snapshot.batch?.completed,2);assert.equal(cli.inputs.length,n+2);
        report('overlap',before,snapshot,n);
    });
    await t.test('existing manual, editing and unknown holds survive failed validation',{timeout:6000},async()=>{
        for(const mode of ['manual','editing','unknown'] as const){
            await fresh();const q=await queue.boundMainQueue();
            if(mode==='unknown'){
                const grant=(await q.submit('test','sample')).dispatch!;
                assert.ok(await q.write(grant,()=>({runId:grant.executionId})));await q.finish(grant,'unknown',grant.executionId);
            }else{
                await q.pause();const b=await q.submit('test','sample');
                if(mode==='editing'){await q.edit('begin',b.receipt.itemId,1,'main-view');await q.resume(q.version);}
            }
            await handle({type:'queue/read'});const before=snapshot,n=cli.inputs.length;
            await assert.rejects(resume(randomUUID()),{code:'ENOENT'});report(mode,before,snapshot,n);
            assert.deepEqual(snapshot,before);assert.equal(cli.inputs.length,n);
        }
    });
    await t.test('failed stop retains original history and fences the successor',{timeout:5000},async sub=>{
        const sid=await fresh(),next=randomUUID();await history(next);await submit();await submit();
        const n=cli.inputs.length,rows=live.messages,before=snapshot;
        lifecycle.configureCliLifecycle({clearHttpExpectation(){},cancelPendingResend(){},finishActiveAssistantMessage:chat.finishActiveAssistantMessage} as never);
        const oldProcess=route.routes.normal.process,oldSubscription=route.routes.normal.adapterSubscription;
        let disposed=false;
        route.routes.normal.process={isRunning:()=>true,stop:async()=>{throw Error('fixture stop');}} as never;
        route.routes.normal.adapterSubscription={dispose(){disposed=true;}} as never;
        sub.mock.method(lifecycle,'stopSidebarForHistorySwitch',realHistoryStop);
        try {
            await assert.rejects(resume(next),/fixture stop/);report('stopFailure',before,snapshot,n);
            assert.equal(disposed,false);assert.equal(route.routes.normal.adapter,cli.adapter);
        } finally {route.routes.normal.process=oldProcess;route.routes.normal.adapterSubscription=oldSubscription;}
        assert.equal(live.sessionId,sid);assert.equal(live.messages,rows);assert.ok(snapshot.paused);
        assert.equal(snapshot.items[1]?.state,'waiting');assert.equal(cli.inputs.length,n);
        await finish();await wait(()=>!mainLease());assert.equal(cli.inputs.length,n);assert.equal(snapshot.items[0]?.state,'waiting');
    });
    await t.test('no terminal evidence on a confirmed history stop requires review',{timeout:5000},async()=>{
        await fresh();const dest=randomUUID();await history(dest);await submit();await submit();
        const old=snapshot,n=cli.inputs.length;await resume(dest);
        const disk=JSON.parse(await readFile(join(storage,'chat-queues',old.queueId+'.json'),'utf8'));
        assert.equal(disk.pausedReason,'unknown');assert.deepEqual(disk.items.map((i:any)=>i.state),['unknown','waiting']);
        assert.equal(live.sessionId,dest);assert.ok(!mainLease());assert.equal(cli.inputs.length,n);
    });
    await t.test('a failed read during the stdin callback does not interrupt or retry the owner',{timeout:7000},async sub=>{
        await fresh();const n=cli.inputs.length,callback=writeBarrier(),checking=writeBarrier();
        sub.mock.method(editor,'isEditorCliSessionOwned',async()=>{await checking.hold();return false;});
        cli.plan({callback});const writing=submit();await callback.entered;
        const owner=mainLease();assert.ok(owner);const failure=assert.rejects(resume(randomUUID()),{code:'ENOENT'});
        try {
            await checking.entered;assert.equal(cli.inputs.length,n+1);callback.release();await writing;
            assert.equal(mainLease(),owner);assert.equal(snapshot.paused,null);assert.equal(snapshot.items[0]?.state,'running');
            await finish();assert.equal(owner.terminal,'succeeded');
        } finally {callback.release();checking.release();await Promise.all([writing,failure]);}
        await idle();assert.equal(cli.inputs.length,n+1);assert.equal(snapshot.batch?.completed,1);assert.equal(snapshot.paused,null);
    });
    await t.test('a hold committed during an async check wins over the preflight snapshot',{timeout:5000},async sub=>{
        await fresh();const q=await queue.boundMainQueue(),checking=writeBarrier(),n=cli.inputs.length;
        sub.mock.method(editor,'isEditorCliSessionOwned',async()=>{await checking.hold();return true;});
        const attempt=resume(randomUUID());await checking.entered;
        try {await q.pause();} finally {checking.release();await attempt;}
        assert.equal(snapshot.paused,'manual');assert.equal(snapshot.version,1);await submit();
        assert.equal(snapshot.items[0]?.state,'waiting');assert.equal(cli.inputs.length,n);
    });
    await t.test('an ambiguous callback during validation is never unpaused or replayed',{timeout:6000},async sub=>{
        await fresh();const n=cli.inputs.length,callback=writeBarrier(),checking=writeBarrier();
        sub.mock.method(editor,'isEditorCliSessionOwned',async()=>{await checking.hold();return true;});
        cli.plan({callback,outcome:'callbackError'});const writing=submit();await callback.entered;
        const attempt=resume(randomUUID());
        try {
            await checking.entered;callback.release();await writing;
            assert.equal(snapshot.paused,'unknown');assert.equal(mainLease(),undefined);
        } finally {callback.release();checking.release();await Promise.all([writing,attempt]);}
        assert.equal(snapshot.paused,'unknown');assert.equal(snapshot.items[0].state,'unknown');
        assert.equal(cli.inputs.length,n+1);assert.equal(cli.counts().callbackErrors,1);
    });
    await t.test('a validation exception and a throwing history cleanup both release admission',{timeout:7000},async sub=>{
        await fresh();const n=cli.inputs.length,before=snapshot;
        const check=sub.mock.method(editor,'isEditorCliSessionOwned',async()=>{throw Error('fixture check');});
        await assert.rejects(resume(randomUUID()),/fixture check/);check.mock.restore();
        sub.mock.method(host,'beginHistorySwitch',()=>()=>{throw Error('fixture release');});
        await assert.rejects(resume(randomUUID()),/fixture release/);assert.deepEqual(snapshot,before);
        await submit();assert.equal(cli.inputs.length,n+1);await finish();await idle();
    });
    await t.test('R02: A to B to A restores the completed batch without restoring authority',{timeout:12000},async()=>{
        const a=await fresh(),b=randomUUID();await history(b);const n=cli.inputs.length;
        await submit();await submit();await submit();
        for(let i=0;i<3;i++){
            await wait(()=>snapshot.batch?.rows[i]?.state==='running' && cli.inputs.length===n+i+1);
            await chat.appendAssistantSegments([{kind:'markdown',text:'sample'}],false);await finish();
        }
        await idle();const original=snapshot,epoch=live.remoteTargetEpoch,view=host.mainHistoryGeneration;
        assert.equal(original.batch?.completed,3);
        await resume(b);assert.notEqual(snapshot.queueId,original.queueId);await submit();await finish();await idle();
        const other=snapshot;assert.equal(other.batch?.completed,1);
        await resume(a);assert.equal(live.sessionId,a);assert.notEqual(live.remoteTargetEpoch,epoch);
        assert.notEqual(host.mainHistoryGeneration,view);assert.equal(cli.inputs.length,n+4);
        assert.equal(snapshot.queueId,original.queueId);assert.deepEqual(snapshot.batch,original.batch);
        assert.notEqual(snapshot.batch?.id,other.batch?.id);
        await submit();assert.notEqual(snapshot.batch?.id,original.batch?.id);assert.equal(snapshot.batch?.rows[0].number,1);
        await finish();await idle();assert.equal(cli.inputs.length,n+5);
    });
    await t.test('R02: returning to a manual hold keeps the original waiting item',{timeout:7000},async()=>{
        const a=await fresh(),b=randomUUID();await history(b);
        const q=await queue.boundMainQueue();await q.pause();await submit();const initial=snapshot,n=cli.inputs.length;
        await resume(b);await resume(a);
        assert.equal(snapshot.queueId,initial.queueId);assert.equal(snapshot.paused,'manual');assert.deepEqual(snapshot.batch,initial.batch);
        assert.equal(snapshot.items[0].itemId,initial.items[0].itemId);assert.equal(cli.inputs.length,n);
    });
    await t.test('R02: switch fails before stop if destination writer is occupied, then retries without replay',{timeout:8000},async()=>{
        const {QueueStore}=require('../store') as typeof import('../store');
        const a=await fresh(),b=randomUUID();await history(b);
        const dest=snapshot.queueId;await resume(b);const before=snapshot,n=cli.inputs.length,oldStops=stops;
        const lock=new QueueStore(storage,dest);await lock.acquire();
        try {
            await assert.rejects(resume(a),{code:'EEXIST'});
            assert.equal(selected,b);assert.equal(live.sessionId,b);assert.equal(stops,oldStops);
            assert.deepEqual(snapshot,before);
        }finally{await lock.release();}
        await resume(a);assert.equal(snapshot.queueId,dest);assert.equal(cli.inputs.length,n);
    });
    await t.test('R02: failure updating the active pointer restores the old selection and releases the candidate',{timeout:8000},async()=>{
        const a=await fresh(),b=randomUUID();await history(b);
        const before=snapshot,n=cli.inputs.length,oldRows=live.messages,epoch=live.remoteTargetEpoch;
        failCache=true;await assert.rejects(resume(b),/fixture cache/);
        assert.equal(selected,a);assert.equal(live.sessionId,a);assert.equal(live.remoteTargetEpoch,epoch);
        assert.equal(live.messages,oldRows);assert.deepEqual(snapshot,before);
        await resume(b);await resume(a);assert.equal(snapshot.queueId,before.queueId);assert.equal(cli.inputs.length,n);
    });
    await t.test('R02: unknown receipt and successor are never re-claimed on return',{timeout:8000},async()=>{
        const a=await fresh(),b=randomUUID();await history(b);await submit();await submit();
        const previous=snapshot, n=cli.inputs.length;await resume(b);await resume(a);
        assert.equal(snapshot.queueId,previous.queueId);assert.equal(snapshot.paused,'unknown');
        assert.equal(snapshot.batch?.id,previous.batch?.id);assert.deepEqual(snapshot.items.map(x=>x.state),['unknown','waiting']);
        assert.equal(await (await queue.boundMainQueue()).claim(),undefined);assert.equal(cli.inputs.length,n);
    });
    await t.test('Continue after returning to a reviewed session writes only one follow-up before the next task',{timeout:9000},async()=>{
        const a=await fresh(),b=randomUUID();await history(b);await submit();await submit();
        const first=snapshot.items[0],next=snapshot.items[1],previous=host.mainHistoryGeneration,n=cli.inputs.length;
        await resume(b);await resume(a);
        assert.equal(snapshot.canContinue,true);assert.equal(snapshot.paused,'unknown');
        const target={type:'queue/continueItem' as const,queueId:snapshot.queueId,version:snapshot.version,
            itemId:first.itemId,revision:first.revision,executionId:snapshot.unknownId!,viewGeneration:host.mainHistoryGeneration};
        await handle({...target,viewGeneration:previous});assert.equal(cli.inputs.length,n);
        await handle(target);await handle(target);
        assert.deepEqual(cli.inputs.slice(n),[{prompt:'继续',files:[]}]);
        assert.equal(snapshot.paused,null);assert.equal(snapshot.items[0].itemId,first.itemId);
        assert.deepEqual(snapshot.items.map(i=>i.state),['running','waiting']);
        await chat.appendAssistantSegments([{kind:'markdown',text:'continued result'}],false);
        await finish();await wait(()=>snapshot.items[0]?.itemId===next.itemId && snapshot.items[0]?.state==='running');
        assert.equal(snapshot.batch?.rows[0].state,'succeeded');assert.equal(snapshot.batch?.rows[0].resultPreview,'continued result');
        assert.deepEqual(cli.writes.slice(n),['继续','sample']);await finish();await idle();
    });
    await t.test('A remote continuation waits for its receipt and returns to the same main task',{timeout:9000},async sub=>{
        const registry=require('../../remoteWorkspace/registry') as typeof import('../../remoteWorkspace/registry');
        const binding='b'.repeat(64);
        sub.after(registry.registerQueueDirectoryOwner(()=>binding));
        let start!:()=>void;
        const c:import('../remote').RemoteQueueContext={binding,account:'a'.repeat(64),editor:'phone',unified:true,
            current:()=>true,liveGrant:()=>true,continueAllowed:()=>true,desktopSecrets:async()=>[],trackEdit(){},endEdit(){},runAfterReply:fn=>{start=fn;}};
        const a=await fresh(),b=randomUUID();await history(b);await submit();await submit();
        const n=cli.inputs.length;await resume(b);await resume(a);
        const s=(await queue.receiveMainRemoteQueue({op:'read'},c)).snapshot!, first=s.items[0];
        assert.ok(first.continueId);assert.equal(first.desktop,true);
        const decision={op:'continueItem' as const,queueId:s.queueId,queueVersion:s.version,itemId:first.itemId,itemRevision:first.revision,continueId:first.continueId};
        assert.deepEqual(await queue.receiveMainRemoteQueue(decision,c),{});assert.equal(cli.inputs.length,n);
        start();await wait(()=>snapshot.items[0].state==='running');
        assert.deepEqual(cli.inputs.slice(n),[{prompt:'继续',files:[]}]);assert.equal(snapshot.items[0].itemId,first.itemId);
        await finish();await wait(()=>snapshot.items[0]?.itemId===s.items[1].itemId && snapshot.items[0]?.state==='running');
        assert.deepEqual(cli.writes.slice(n),['继续','sample']);await finish();await idle();
    });
    await t.test('Phone can continue a folded unknown with a pending workflow timer and no review ID',{timeout:9000},async sub=>{
        const registry=require('../../remoteWorkspace/registry') as typeof import('../../remoteWorkspace/registry');
        const flow=require('../../taskFlow/taskFlowCommands') as typeof import('../../taskFlow/taskFlowCommands');
        const {AutoContinueScheduler}=require('../../llsTask/autoContinue') as typeof import('../../llsTask/autoContinue');
        const scheduler=new AutoContinueScheduler({hasActiveWorkflow:()=>true,isWorkflowCompleted:()=>false} as never);
        const binding='b'.repeat(64);
        sub.after(registry.registerQueueDirectoryOwner(()=>binding));
        const old=flow.getAutoContinueScheduler();flow.setAutoContinueScheduler(scheduler);
        sub.after(()=>{scheduler.disposeAll();flow.setAutoContinueScheduler(old);});
        const c:import('../remote').RemoteQueueContext={binding,account:'a'.repeat(64),editor:'phone',unified:true,
            current:()=>true,liveGrant:()=>true,continueAllowed:()=>true,desktopSecrets:async()=>[],trackEdit(){},endEdit(){},runAfterReply:fn=>fn()};
        await fresh();await submit();await submit();const n=cli.inputs.length,stopCount=stops;
        const read=async()=> (await queue.receiveMainRemoteQueue({op:'read'},c)).snapshot!;
        scheduler.armIdleWatchdog();
        await events.handleParsedCliEvent({type:'done',turnFinished:true,turnResult:{}},'normal',healing.getRecoveryAdapterIdentity(cli.adapter));
        await wait(()=>snapshot.items[0]?.state==='unknown' && !mainLease());
        const view=await read(),row=view.items[0];assert.equal(view.paused,'unknown');assert.equal(row.reviewId,undefined);assert.ok(row.continueId);
        const intent={op:'continueItem' as const,queueId:view.queueId,queueVersion:view.version,itemId:row.itemId,itemRevision:row.revision,continueId:row.continueId};
        scheduler.armIdleWatchdog();await assert.rejects(queue.receiveMainRemoteQueue(intent,c),/STALE_TARGET/);
        assert.equal(cli.inputs.length,n);assert.ok(AutoContinueScheduler.hasPendingWork());
        const freshTarget=(await read()).items[0].continueId;assert.ok(freshTarget && freshTarget!==row.continueId);
        await queue.receiveMainRemoteQueue({...intent,continueId:freshTarget},c);
        await wait(()=>snapshot.items[0]?.state==='running' && cli.inputs.length===n+1);
        assert.equal(AutoContinueScheduler.hasPendingWork(),false);assert.equal(stops,stopCount);
        assert.deepEqual(cli.inputs.slice(n),[{prompt:'继续',files:[]}]);assert.equal(snapshot.items[1].state,'waiting');
        await finish();await wait(()=>snapshot.items[0]?.itemId===view.items[1].itemId && snapshot.items[0]?.state==='running');
        await finish();await idle();
    });
    await t.test('Main: an auto-backgrounded command cannot retain the writer after the CLI result',async()=>{
        const sid=await fresh(),n=cli.inputs.length;
        const main=require('../../remoteWorkspace/mainRuntime') as typeof import('../../remoteWorkspace/mainRuntime');
        const feed=async(record:object)=>{
            for(const event of cli.adapter.parseOutput({source:'stdout',text:JSON.stringify({...record,session_id:sid})+'\n',receivedAt:Date.now()}))
                await events.handleParsedCliEvent(event,'normal',healing.getRecoveryAdapterIdentity(cli.adapter));
        };
        await submit();await submit();
        await feed({type:'system',subtype:'background_tasks_changed',tasks:[{task_id:'shell',task_type:'local_bash',description:'fixture'}]});
        await feed({type:'tool_use',name:'Bash',id:'launch',input:{timeout:1200,run_in_background:false}});
        await feed({type:'user',tool_use_result:{backgroundTaskId:'shell'},message:{content:[{type:'tool_result',tool_use_id:'launch',content:'timeout'}]}});
        assert.equal(cli.inputs.length,n+1);await finish();
        await wait(()=>cli.inputs.length===n+2 && snapshot.items[0]?.state==='running');
        assert.equal(snapshot.batch?.rows[0].state,'succeeded');assert.equal(snapshot.paused,null);
        await finish();await idle();assert.equal(main.mainHasBackgroundTasks(),true);
        await submit();assert.equal(cli.inputs.length,n+3);await finish();await idle();
        await feed({type:'system',subtype:'task_notification',task_id:'shell',status:'completed'});
        assert.equal(main.mainHasBackgroundTasks(),false);
    });
    await t.test('A relay arrival after claim leaves the untouched main request queued, not failed',async sub=>{
        await fresh();const q=await queue.boundMainQueue(),n=cli.inputs.length;
        await submit();await submit();
        const claim=q.claim.bind(q);
        let claimed=false;
        const capture=sub.mock.method(q,'claim',async()=>{
            const next=await claim();
            if (next) { claimed=true;route.setRelayRouteBusy('normal',true,'late-relay'); }
            return next;
        });
        await finish();await wait(()=>claimed && !mainLease() && snapshot.items.length===1 && snapshot.items[0].state==='waiting');
        assert.equal(snapshot.paused,null);assert.equal(cli.inputs.length,n+1);
        capture.mock.restore();route.setRelayRouteBusy('normal',false,'late-relay');
        await wait(()=>cli.inputs.length===n+2 && snapshot.items[0]?.state==='running');await finish();await idle();
        assert.equal(cli.inputs.length,n+2);
    });
    await t.test('Desktop continues only the original idle main attempt, never its successor',async()=>{
        await fresh();await submit();await submit();const n=cli.inputs.length;
        const prior=healing.getRecoveryAdapterIdentity(cli.adapter)!;
        route.resetAllRouteBusy();await wait(()=>!!snapshot.recovery?.continueId);
        const {queueId,version,recovery}=snapshot;
        const intent={type:'queue/forceContinue' as const,queueId,version,viewGeneration:host.mainHistoryGeneration,
            itemId:recovery!.itemId,revision:recovery!.revision,attemptId:recovery!.continueId!};
        await handle({...intent,attemptId:'bad'});assert.equal(cli.inputs.length,n);
        await handle(intent);await handle(intent);await finish(prior);
        assert.deepEqual(cli.inputs.slice(n),[{prompt:'继续',files:[]}]);
        await finish();await wait(()=>cli.inputs.length===n+2 && snapshot.items[0]?.state==='running');
        assert.deepEqual(cli.writes.slice(n),['继续','sample']);await finish();await idle();
    });
    await t.test('Phone takes over an idle main workflow without stop, review or successor dispatch',{timeout:9000},async sub=>{
        const registry=require('../../remoteWorkspace/registry') as typeof import('../../remoteWorkspace/registry');
        const binding='b'.repeat(64);
        sub.after(registry.registerQueueDirectoryOwner(()=>binding));
        const c:import('../remote').RemoteQueueContext={binding,account:'a'.repeat(64),editor:'phone',unified:true,
            current:()=>true,liveGrant:()=>true,continueAllowed:()=>true,desktopSecrets:async()=>[],trackEdit(){},endEdit(){},runAfterReply:fn=>fn()};
        await fresh();await submit();await submit();const n=cli.inputs.length,stopCount=stops;
        const read=async()=> (await queue.receiveMainRemoteQueue({op:'read'},c)).snapshot!;
        assert.equal((await read()).items[0].continueId,undefined);
        const prior=healing.getRecoveryAdapterIdentity(cli.adapter)!;
        route.resetAllRouteBusy();
        const s=await read(),first=s.items[0];assert.equal(first.state,'running');assert.ok(first.continueId);assert.ok(!first.reviewId);
        const intent={op:'continueItem' as const,queueId:s.queueId,queueVersion:s.version,itemId:first.itemId,itemRevision:first.revision,continueId:first.continueId};
        await queue.receiveMainRemoteQueue(intent,c);await wait(()=>snapshot.items[0].state==='running' && cli.inputs.length===n+1);
        await assert.rejects(queue.receiveMainRemoteQueue(intent,c));await finish(prior);
        assert.deepEqual(cli.inputs.slice(n),[{prompt:'继续',files:[]}]);assert.equal(stops,stopCount);assert.equal(snapshot.items[0].itemId,first.itemId);
        await finish();await wait(()=>snapshot.items[0]?.itemId===s.items[1].itemId && snapshot.items[0]?.state==='running');
        assert.deepEqual(cli.writes.slice(n),['继续','sample']);await finish();await idle();
    });
    await t.test('R02: an old detail, edit and submit cannot follow the same queue across A to B to A',{timeout:9000},async sub=>{
        const historyStore=require('../history') as typeof import('../history');
        const a=await fresh(),b=randomUUID();await history(b);
        await submit();await chat.appendAssistantSegments([{kind:'markdown',text:'sample'}],false);await finish();await idle();
        const before=snapshot,n=cli.inputs.length,viewGeneration=host.mainHistoryGeneration,previousDetails=details;
        const first=before.batch!.rows[0];assert.ok(first.canReadDetail);
        const request={type:'queue/result' as const,viewGeneration,requestId:randomUUID(),queueId:before.queueId,batchId:before.batch!.id,itemId:first.itemId};
        const barrier=writeBarrier(),read=historyStore.readHistoryItem;
        const hold=sub.mock.method(historyStore,'readHistoryItem',async(...args:Parameters<typeof read>)=>{
            const result=await read(...args);assert.ok(result);await barrier.hold();return result;
        });
        const work=handle(request);
        try {
            await Promise.race([barrier.entered,work.then(()=>assert.fail('detail was not read'))]);
            await resume(b);await resume(a);
        }finally{barrier.release();await work;hold.mock.restore();}
        assert.equal(snapshot.queueId,before.queueId);assert.equal(details,previousDetails);
        await handle({...request,requestId:randomUUID()});assert.equal(details,previousDetails);
        await handle({...request,viewGeneration:host.mainHistoryGeneration,requestId:randomUUID()});assert.equal(details,previousDetails+1);
        await handle({type:'queue/submit',queueId:before.queueId,viewGeneration,submissionId:randomUUID(),draftRevision:1,text:'sample'});
        await handle({type:'queue/pause',queueId:before.queueId,version:snapshot.version,viewGeneration});
        assert.deepEqual(snapshot,before);assert.equal(cli.inputs.length,n);
        const q=await queue.boundMainQueue();await q.pause();await submit();const pending=snapshot;
        await handle({type:'queue/edit',queueId:before.queueId,viewGeneration,action:'remove',itemId:pending.items[0].itemId,revision:pending.items[0].revision});
        assert.deepEqual(snapshot,pending);assert.equal(cli.inputs.length,n);
    });
    await t.test('R02: first SID keeps a provisional writer, shell cd is not a new launch, clear is distinct',{timeout:8500},async()=>{
        const old=await fresh(),sid=randomUUID();await history(sid);
        const oldKey=snapshot.queueId;
        await handle({type:'session/clear'});
        const q=await queue.boundMainQueue();assert.notEqual(q.id,oldKey);assert.ok(live.queueGeneration);
        const provisional=live.queueGeneration,n=cli.inputs.length;await q.pause();await submit();const waiting=snapshot;
        const init={type:'session/init' as const,sessionId:sid,launchCwd:cwd,cwd:join(cwd,'shell')};
        await events.handleParsedCliEvent(init,'normal');await chat.flushPersistedChatSession();
        assert.equal(live.sessionId,sid);assert.equal(live.queueGeneration,provisional);assert.equal(live.cwd,cwd);
        assert.equal((await queue.boundMainQueue()),q);assert.equal(selected,sid);
        await events.handleParsedCliEvent({...init,cwd:join(cwd,'other')},'normal');assert.equal((await queue.boundMainQueue()).id,q.id);
        await resume(old);assert.equal(snapshot.queueId,oldKey);await resume(sid);
        assert.equal(snapshot.queueId,q.id);assert.equal(snapshot.items[0].itemId,waiting.items[0].itemId);
        await handle({type:'session/clear'});assert.notEqual(snapshot.queueId,q.id);assert.equal(snapshot.items.length,0);
        assert.equal(cli.inputs.length,n);
    });
    await t.test('R02: pending remote authorization cannot follow a restored queue',{timeout:8000},async()=>{
        const a=await fresh(),b=randomUUID();await history(b);
        const before=snapshot, n=cli.inputs.length,barrier=writeBarrier();let deferred=0;
        const pending=queue.receiveMainRemoteQueue({op:'models',queueId:before.queueId},{
            current:()=>true,liveGrant:()=>true,account:'a'.repeat(64),binding:'b'.repeat(64),editor:'fixture',
            runAfterReply:()=>{deferred++;},trackEdit:()=>{},endEdit:()=>{},
            models:{list:async()=>{await barrier.hold();return [];}} as never
        });
        try {
            await Promise.race([barrier.entered,pending.then(()=>assert.fail('missing model barrier'))]);
            await resume(b);await resume(a);
        }finally{barrier.release();await assert.rejects(pending,/STALE_TARGET/);}
        assert.equal(deferred,0);assert.deepEqual(snapshot,before);assert.equal(cli.inputs.length,n);
    });
    await t.test('R02: conflicting first SID preserves both original owners and rejects further submissions',{timeout:8000},async()=>{
        const a=await fresh(),old=snapshot.queueId;
        await handle({type:'session/clear'});const q=await queue.boundMainQueue();await q.pause();await submit();
        const n=cli.inputs.length, prior=q.snapshot(),generation=live.queueGeneration;
        await events.handleParsedCliEvent({type:'session/init',launchCwd:cwd,cwd,sessionId:a},'normal');
        assert.equal(live.sessionId,undefined);assert.equal(live.queueGeneration,generation);
        await assert.rejects(queue.boundMainQueue());await submit();assert.deepEqual(q.snapshot(),prior);
        assert.equal(cli.inputs.length,n);await resume(a);assert.equal(snapshot.queueId,old);assert.equal(snapshot.items.length,0);
    });
    await t.test('release is idempotent and nesting cannot accidentally enable sends',{timeout:6000},async()=>{
        await fresh();const a=queue.beginQueueSwitch(),b=queue.beginQueueSwitch();
        const n=cli.inputs.length;await Promise.all([a(),a()]);await submit();assert.equal(cli.inputs.length,n);
        await b();await b();await submit();assert.equal(cli.inputs.length,n+1);await finish();await idle();
    });
});
