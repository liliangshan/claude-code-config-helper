/** @file V03: verify listener rotation and delayed receipts with an owned CLI and two loopback listeners. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import * as http from 'node:http';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
import type {EditorConversation} from '../store';

installVscodeStub({values:{}});
const {EditorChatRuntime} = require('../runtime') as typeof import('../runtime');
const {ChatCliConfigService} = require('../../chat/cli/cliConfig') as typeof import('../../chat/cli/cliConfig');
const {StreamJsonCliAdapter} = require('../../chat/cli/cliAdapter') as typeof import('../../chat/cli/cliAdapter');
const {Logger} = require('../../logger') as typeof import('../../logger');

/** A named barrier permits deterministic cancellation/receipt ordering without sleep-based assumptions. */
function barrier() {
    let release!:()=>void;
    const reached=new Promise<void>(r=>{release=r;});
    return {reached,release};
}

/** Wait for a boolean predicate only; diagnostics must never stringify a runtime, URL or history record. */
async function until(check:()=>boolean, label:string) {
    const deadline=Date.now()+4500;
    while(!check() && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,10));
    assert.ok(check(),label);
}

test('V03 model repair, stale receipts and same-port replacement use the currently owned listener', {timeout:25000,skip:process.platform==='win32'}, async t=>{
    for(const level of ['info','debug','warn','error'] as const)t.mock.method(Logger,level,()=>{});
    const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'editor-v03-'));
    const executable=path.join(cwd,'controlled-cli');
    const hits:http.ServerResponse[]=[];
    const upstream=http.createServer((req,res)=>{req.resume();req.on('end',()=>{hits.push(res);});});
    const saveEntered=barrier(),finishSave=barrier(),initEntered=barrier(),finishInit=barrier();
    let runtime:InstanceType<typeof EditorChatRuntime>|undefined, holdSave=false;
    try {
        await fs.copyFile(path.resolve(__dirname,'../../../fixtures/editor-v03-cli.cjs'),executable);await fs.chmod(executable,0o700);
        await new Promise<void>((ok,no)=>{upstream.once('error',no);upstream.listen(0,'127.0.0.1',ok);});
        const upstreamPort=(upstream.address() as import('node:net').AddressInfo).port;
        const model={modelId:'valid',enabled:true,contextLength:200000};
        const provider={id:'p',name:'Fixture',enabled:true,authMode:'none',apiType:'anthropic',baseUrl:`http://127.0.0.1:${upstreamPort}`,models:[model]};
        const manager={getProvider:()=>provider,getProviderWithSecret:async()=>provider,getProviderModel:(_p:string,id:string)=>id==='valid'?model:undefined,
            isModelEnabled:(m:unknown)=>m===model,getResolvedUiLanguage:()=> 'en',getGlobalSystemPrompt:()=>'',getWorkspaceSystemPrompt:()=>'',getSharedSystemPrompt:()=>'',listProviders:()=>[provider]};
        const data:EditorConversation={version:1,conversationId:randomUUID(),cwd,title:'Fixture',createdAt:1,updatedAt:1,revision:0,messages:[],lastRunState:'idle',
            settings:{normalModel:'p/missing',taskFlowModel:'',compactionModel:'',permissionMode:'acceptEdits',reasoningEffort:'auto',autoCompactEnabled:false,subagentsEnabled:false,codePreviewEnabled:false,cacheTtl:'default'}};
        t.mock.method(ChatCliConfigService.prototype,'getConfig',()=>({enabled:true,cliPath:executable,cliArgs:[],cwd,transport:'streamJsonStdio',cliEnv:{V03_LOCAL_FIXTURE:'1',CLAUDE_CONFIG_DIR:path.join(cwd,'config')}}));
        const runningFrames:boolean[]=[];
        runtime=new EditorChatRuntime(data,{save:async()=>{if(holdSave && data.lastRunState==='interrupted'){saveEntered.release();await finishSave.reached;}},release:async()=>{}} as never,
            {webview:{postMessage:async envelope=>{if(envelope.message.type==='chat/running')runningFrames.push(envelope.message.running);return true;}}},manager as never,async()=>{},async()=>{});
        const owner=runtime as any;
        const actualRestore=owner.service.restore.bind(owner.service);
        t.mock.method(owner.service,'restore',async()=>{initEntered.release();await finishInit.reached;return actualRestore();});
        // Keep every production listen/close. Only choose the OS-assigned first port again for this relay's next listen.
        const listen=http.Server.prototype.listen, sockets:http.Server[]=[], ports:number[]=[];
        t.mock.method(http.Server.prototype,'listen',function(this:http.Server,...args:unknown[]){
            if(this===owner.relay.server && args[0]===0 && args[1]==='127.0.0.1'){
                if(ports.length)args[0]=ports[0];
                this.once('listening',()=>{ports.push((this.address() as import('node:net').AddressInfo).port);sockets.push(this);});
            }
            return Reflect.apply(listen,this,args);
        });
        // Hold a genuine parsed result AND its HTTP outcome, then deliver both to their original callbacks late.
        const savedResults:Array<()=>void>=[],savedOutcomes:Array<()=>void>=[];
        let first=true;const subscribe=StreamJsonCliAdapter.prototype.onParsedEvent;
        t.mock.method(StreamJsonCliAdapter.prototype,'onParsedEvent',function(this:InstanceType<typeof StreamJsonCliAdapter>,fn:Parameters<typeof subscribe>[0]){
            return subscribe.call(this,event=>{
                if(first && (event.type==='segments'||event.type==='done') && event.turnFinished){savedResults.push(()=>fn(event));return;}
                fn(event);
            });
        });
        const outcome=owner.relay.onOutcome.bind(owner.relay);
        owner.relay.onOutcome=(o:unknown)=>{if(first)savedOutcomes.push(()=>outcome(o));else outcome(o);};
        const start=runtime.start();assert.ok(runtime.start()===start);await initEntered.reached;
        assert.ok(runtime.isBusy());finishInit.release();await assert.rejects(start,/Saved model is unavailable/);
        await until(()=>!runtime!.isBusy(),'failed initialization did not settle');
        assert.equal(sockets.length,1);assert.ok(!sockets[0].listening);assert.equal(hits.length,0);
        await runtime.receive({type:'model/select',providerId:'p',modelId:'valid'});
        assert.equal(sockets.length,2);assert.ok(sockets[0]!==sockets[1] && sockets[1].listening);
        assert.equal(owner.relay.listenerGeneration,2);
        const hashes=async()=>(await fs.readFile(path.join(cwd,'launches.txt'),'utf8')).trim().split('\n');
        const currentHash=()=>createHash('sha256').update(owner.relay.url).digest('hex');
        const respond=(res:http.ServerResponse)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:'m',type:'message',role:'assistant',model:'valid',content:[{type:'text',text:'fixture'}],stop_reason:'end_turn',usage:{input_tokens:1,output_tokens:1}}));};
        await runtime.receive({type:'user/send',text:'fixture A'});
        await until(()=>hits.length===1,'first child did not reach the fixture upstream');
        const h1=await hashes();assert.ok(h1.length===1 && h1[0]===currentHash(),'first child used a noncurrent listener');
        respond(hits[0]);await until(()=>savedResults.length===1 && savedOutcomes.length===1,'first receipts did not reach their barriers');
        assert.ok(runtime.isBusy());holdSave=true;
        const cancel=runtime.cancel();await saveEntered.reached;assert.ok(runtime.isBusy());
        await assert.rejects(runtime.send('not admitted'),/in progress/);assert.equal(hits.length,1);
        finishSave.release();await cancel;assert.ok(!runtime.isBusy());first=false;
        await runtime.receive({type:'user/send',text:'fixture B'});await until(()=>hits.length===2,'recovered request did not arrive');
        const h2=await hashes();assert.ok(h2.length===2 && h2[1]===currentHash() && h2[1]!==h1[0]);
        const currentRun=runtime.remoteRunID(),frameCount=runningFrames.length;
        savedResults[0]();savedOutcomes[0]();await owner.events;
        assert.ok(!!currentRun && runtime.remoteRunID()===currentRun && runtime.isBusy());
        assert.equal(owner.turnFinished,false,'retired result must not mark the new turn finished while HTTP is pending');
        assert.equal(owner.relay.inFlight,1);assert.equal(data.lastRunState,'running');assert.ok(!runningFrames.slice(frameCount).includes(false));
        respond(hits[1]);await until(()=>!runtime!.isBusy(),'current receipt did not settle the new turn');
        // No settings or CLI change: the previous CLI is alive but bound to a retired listener generation.
        const prior=owner.cli;assert.ok(prior.isRunning());await owner.relay.restart();
        assert.equal(sockets.length,3);assert.ok(sockets[2]!==sockets[1] && sockets[2].listening && !sockets[1].listening);
        assert.equal(ports.length,3);assert.equal(new Set(ports).size,1);assert.ok(ports[0]>0 && ports[0]!==upstreamPort);
        await runtime.receive({type:'user/send',text:'fixture C'});await until(()=>hits.length===3,'new listener was not reached');
        const h3=await hashes();assert.ok(h3.length===3 && h3[2]===currentHash() && new Set(h3).size===3);
        assert.equal(owner.relay.listenerGeneration,3);assert.equal(owner.appliedListenerGeneration,3);assert.ok(owner.cli!==prior && !prior.isRunning());
        respond(hits[2]);await until(()=>!runtime!.isBusy(),'last turn did not settle');assert.equal(hits.length,3);
    } finally {
        finishInit.release();finishSave.release();
        try{await runtime?.close();}finally{upstream.closeAllConnections();if(upstream.listening)await new Promise<void>(r=>upstream.close(()=>r()));await fs.rm(cwd,{recursive:true,force:true});}
    }
});
