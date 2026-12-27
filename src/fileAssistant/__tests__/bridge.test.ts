/** D05: real stdio children, loopback only. No production model, storage, credentials or installed extension. */
import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {createServer} from 'node:http';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
import {FILE_BRIDGE,FILE_CAPABILITY_ENV,FILE_HEADER,FILE_PATH,FILE_SERVER,FILE_TOOL} from '../bridge';
import {serveFile} from '../relay';
import type {FileSubmission,FileTurn} from '../service';
import type {ChatCliConfig} from '../../chat/cli/types';
import type {RemoteRuntime} from '../../remoteWorkspace/registry';
import type {ToolPermissionRequestEvent} from '../../chat/cli/cliAdapter';

const stub=installVscodeStub({values:{claudeCodeConfigHelper:{'chat.mcpServers':{
    [FILE_SERVER]:{type:'stdio',command:'unowned'},llsccaiWorkspace:{command:'retired'},other:{command:'keep'}
}}},workspaceFolderFsPath:tmpdir()});
const vscode=require('vscode');vscode.workspace.isTrusted=true;
const entry=require('../../cloudStorage/entry') as typeof import('../../cloudStorage/entry');
const {filePermission,captureFileInput,ownedFileServer,spawnFileChannel,registerFileOwner}=require('../host') as typeof import('../host');
const {ChatCliConfigService}=require('../../chat/cli/cliConfig') as typeof import('../../chat/cli/cliConfig');
const {CliProcess}=require('../../chat/cli/cliProcess') as typeof import('../../chat/cli/cliProcess');
const {StreamJsonCliAdapter}=require('../../chat/cli/cliAdapter') as typeof import('../../chat/cli/cliAdapter');
const {EditorRelay}=require('../../editorChat/relay') as typeof import('../../editorChat/relay');
const args={file_path:'exports/report.txt'},text='第二份，发个链接给我吧';
const permission=(id:string):ToolPermissionRequestEvent=>({type:'tool/permissionRequest',requestId:randomUUID(),
    toolUseId:id,toolName:FILE_TOOL,input:args,rawRequest:{}});
function config():ChatCliConfig {
    return {enabled:true,cwd:tmpdir(),cliPath:process.execPath,cliArgs:[],cliEnv:{},transport:'streamJsonStdio',
        mcpServers:{[FILE_SERVER]:ownedFileServer({type:'stdio',command:process.execPath})}};
}
function fixture(t:TestContext,area:'main'|'parallel'='main') {
    const state={enabled:true,revision:1,invocations:0,cancelled:0,live:true,target:randomUUID(),wait:false,
        started:()=>{},aborted:()=>{},status:'ready' as 'ready'|'uploaded_no_link'};
    const inputs:FileSubmission[]=[];
    const runtime={data:{cwd:tmpdir(),conversationId:area},remoteTarget:()=>state.target} as RemoteRuntime;
    t.mock.method(entry,'fileAssistantAuthorization',()=>({fileAssistantSnapshot:async()=>({enabled:state.enabled}),
        captureFileGrant:async()=>state.enabled ? {key:'test',grantRevision:state.revision}:undefined}) as any);
    t.mock.method(entry,'fileAssistantService',()=>({admit:async(input:FileSubmission):Promise<FileTurn|undefined>=>{
        if (!state.enabled || input.text!==text || input.pinned?.revision!==state.revision) return;
        inputs.push(input);
        return {action:'upload',path:args.file_path,cancel(){state.cancelled++;},
            permits:async value=>state.enabled && !!input.current() && JSON.stringify(value)===JSON.stringify(args),
            async invoke(_value,signal){
                state.invocations++;
                if (state.wait) {state.started();await once(signal,'abort');state.aborted();}
                return {status:state.status,access:'signed',url:'[REDACTED]',pollingRequired:false,completionNotification:'automatic'};
            }};
    }}) as any);
    const env:NodeJS.ProcessEnv={};const channel=spawnFileChannel(config(),()=>state.live,env)!;
    t.after(()=>channel.close());
    const begin=(binding?:string)=>channel.begin(captureFileInput(runtime,area,text,binding),randomUUID(),()=>state.live);
    begin();
    return {state,runtime,channel,inputs,env,begin};
}

test('D05: reserved name stripped while off, replaced when enabled; policy, unrelated servers and launch config preserved',async t=>{
    const {state}=fixture(t),service=new ChatCliConfigService();
    assert.ok(stub.values.claudeCodeConfigHelper);
    const routed=async()=>(await service.getRoutedConfigsWithRelayEnv(21500)).normal;
    state.enabled=false;const off=await routed();
    assert.equal(off.mcpServers?.[FILE_SERVER],undefined);assert.equal(off.mcpServers?.llsccaiWorkspace,undefined);
    assert.equal(off.mcpServers?.other.command,'keep');
    state.enabled=true;const on=await routed();const owned=on.mcpServers?.[FILE_SERVER];
    const proc=new CliProcess({mainRelay:true}) as any;
    assert.ok(proc.buildStreamJsonArgs([],undefined,off).includes(FILE_TOOL));
    assert.ok(!proc.buildStreamJsonArgs([],undefined,on).includes(FILE_TOOL));
    assert.ok(proc.buildStreamJsonArgs(['--mcp-config=external'],undefined,on).includes(FILE_TOOL));
    assert.ok(owned && owned.command===process.execPath && owned.args?.[1].includes('startFileAssistant'));
    assert.equal(owned.env?.[FILE_BRIDGE.relayPortEnv],'21500');assert.equal(on.permissionMode,off.permissionMode);
    const env:NodeJS.ProcessEnv={};const channel=spawnFileChannel(on,()=>true,env);assert.ok(channel);
    assert.ok(!JSON.stringify(on).includes(env[FILE_CAPABILITY_ENV]!));channel.close();
    assert.equal(spawnFileChannel(structuredClone(on),()=>true,env),undefined);assert.equal(env[FILE_CAPABILITY_ENV],undefined);
    for (const cliArgs of [['--mcp-config=x'],['--disallowedTools',FILE_TOOL],['--disallowed-tools=mcp__llsccaiFileAssistant__*'],['--permission-mode','plan'],['--agent','child']]) {
        assert.equal(spawnFileChannel({...on,cliArgs},()=>true,env),undefined);
    }
    for (const permissionMode of ['plan','dontAsk'] as const) assert.equal(spawnFileChannel({...on,permissionMode},()=>true,env),undefined);
    vscode.workspace.isTrusted=false;
    try {assert.equal((await routed()).mcpServers?.[FILE_SERVER],undefined);} finally {vscode.workspace.isTrusted=true;}
});

async function loopback(t:TestContext,area:'main'|'parallel') {
    const f=fixture(t,area),{channel,env}=f;
    const listen=createServer((req,res)=>void serveFile(req,res,channel));
    const relay=new EditorRelay({} as any,{} as any,{} as any,()=>{});
    let generic=0;relay.toolHandler=async()=>{generic++;return {};};relay.fileChannel=()=>channel;
    let base:string;
    if (area==='parallel') {
        await relay.start();base=relay.configure({} as any);relay.active=true;
        t.after(()=>relay.dispose());
    } else {
        listen.listen(0,'127.0.0.1');await once(listen,'listening');
        base=`http://127.0.0.1:${(listen.address() as import('node:net').AddressInfo).port}`;
        t.after(()=>{listen.closeAllConnections();listen.close();});
    }
    const send=async(body:unknown,path=FILE_PATH,header=env[FILE_CAPABILITY_ENV]!)=>{
        const response=await fetch(base+path,{method:'POST',headers:{[FILE_HEADER]:header,'content-type':'application/json'},body:JSON.stringify(body)});
        const value=await response.json() as any;
        return {value,status:response.status};
    };
    return {...f,base,send,relay,generic:()=>generic};
}
function stdio(t:TestContext,area:'main'|'parallel',base:string,env:NodeJS.ProcessEnv) {
    const start=area==='main' ? `require(${JSON.stringify(require.resolve('../stdio'))}).startFileAssistant()`
        : `require(${JSON.stringify(require.resolve('../../editorChat/mcp'))}).startEditorBridge()`;
    const child=spawn(process.execPath,['-e',start],{env:{...env,[FILE_BRIDGE.relayPortEnv]:new URL(base).port,
        LLS_EDITOR_BRIDGE:FILE_SERVER,LLS_EDITOR_TOOL_URL:base+'/tools'}});
    const lines=createInterface({input:child.stdout});
    t.after(()=>{lines.close();child.kill();});
    const post=(message:object)=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');
    const rpc=async(id:number,method:string,params?:unknown)=>{
        const reply=once(lines,'line');post({id,method,params});
        const body=JSON.parse((await reply)[0]);assert.equal(body.id,id);return body.result;
    };
    return {rpc,post};
}
for (const area of ['main','parallel'] as const) {
    test(`D05 ${area}: actual stdio list, dedicated POST, authenticated one-shot call, no confidential link`,{timeout:10000},async t=>{
        const f=await loopback(t,area),{channel,state,send}=f;
        const body={bridge:FILE_SERVER,name:'upload_file',arguments:args,requestId:randomUUID()};
        const {rpc}=stdio(t,area,f.base,f.env);
        const {tools}=await rpc(1,'tools/list');assert.deepEqual(tools,FILE_BRIDGE.schemas);
        assert.equal(tools.length,1);assert.equal(tools[0].inputSchema.additionalProperties,false);
        assert.deepEqual(tools[0].annotations,{readOnlyHint:false,openWorldHint:true,idempotentHint:false});
        assert.ok((await rpc(2,'tools/call',{name:'upload_file',arguments:{...args,approved:true}})).isError);
        assert.ok((await rpc(3,'tools/call',{name:'upload_file',arguments:args})).isError);
        const id=randomUUID();channel.observe(id,FILE_TOOL,args);
        for (const bad of [{...body,requestId:'bad'},{...body,bridge:'llsccaiHttp'},{...body,name:'other'},
            {...body,arguments:{...args,bucket:'x'}},{...body,extra:true},{...body,arguments:{file_path:'x'.repeat(8193)}}]) {
            assert.notEqual((await send(bad)).status,200);
        }
        assert.notEqual((await send(body,FILE_PATH,randomUUID())).status,200);
        for (const path of ['/tools','/tools/image','/tools/http',FILE_PATH+'?x']) assert.notEqual((await send(body,path)).status,200);
        assert.equal(f.generic(),0);assert.equal(state.invocations,0);
        assert.equal((await filePermission(channel,permission(id))).behavior,'allow');
        const reply=await rpc(4,'tools/call',{name:'upload_file',arguments:args});
        assert.equal(reply.isError,false);const outcome=JSON.parse(reply.content[0].text);
        assert.equal(outcome.status,'ready');assert.equal(outcome.url,undefined);assert.equal(outcome.pollingRequired,false);
        assert.equal(outcome.completionNotification,'automatic');assert.equal(f.inputs[0].task.area,area);
        assert.ok((await send(body)).value.isError);assert.equal(state.invocations,1);
        state.status='uploaded_no_link';channel.observe(randomUUID(),FILE_TOOL,args);
        assert.ok((await rpc(5,'tools/call',{name:'upload_file',arguments:args})).isError);
        channel.observe(randomUUID(),FILE_TOOL,args);
        if (area==='parallel') f.relay.configure({} as any);else channel.close();
        assert.notEqual((await send(body)).status,200);assert.equal(state.invocations,2);
    });
    test(`D05 ${area}: MCP notifications/cancelled aborts the original operation without retry`,{timeout:10000},async t=>{
        const f=await loopback(t,area),{state,channel}=f;
        const {post,rpc}=stdio(t,area,f.base,f.env);await rpc(1,'tools/list');
        const started=new Promise<void>(resolve=>{state.started=resolve;}),aborted=new Promise<void>(resolve=>{state.aborted=resolve;});
        state.wait=true;channel.observe(randomUUID(),FILE_TOOL,args);
        post({id:77,method:'tools/call',params:{name:'upload_file',arguments:args}});
        await started;post({method:'notifications/cancelled',params:{requestId:77}});await aborted;
        assert.equal((await rpc(78,'tools/list')).tools.length,1);assert.equal(state.invocations,1);
    });
}

test('D05: both real permission handlers allow only a matching top-level call, unrelated tools still prompt',async t=>{
    const {channel,state,begin}=fixture(t);
    const {routes}=require('../../chatRuntime/routeState');
    const {handleToolPermissionRequest}=require('../../chatRuntime/cliEventHandlers');
    const {EditorChatRuntime}=require('../../editorChat/runtime');
    const replies:string[]=[];let prompts=0;
    const cli={fileChannel:channel,onChunk:()=>({dispose(){}}),onExit:()=>({dispose(){}})};
    const adapter=new StreamJsonCliAdapter(cli as any);
    t.after(()=>adapter.dispose());
    t.mock.method(adapter,'respondToToolPermission',(_id:string,value:{behavior:string})=>{replies.push(value.behavior);});
    const old=routes.normal;routes.normal={...old,process:cli,adapter};t.after(()=>{routes.normal=old;});
    const original=vscode.window.showWarningMessage;
    vscode.window.showWarningMessage=async()=>{prompts++;return 'Allow once';};t.after(()=>{vscode.window.showWarningMessage=original;});
    const editor=Object.assign(Object.create(EditorChatRuntime.prototype),{relay:{fileChannel:()=>channel},adapter,permissionWaiters:new Set(),
        data:{title:'fixture',messages:[]},applied:'{"permissionMode":"default"}',generation:1,taskQueue:{wake(){}},finishTurn:async()=>{}});
    const parse=(value:unknown)=>(adapter as any).parseLine('stdout',JSON.stringify(value));
    const id=randomUUID();const wrapper={type:'assistant',message:{role:'assistant',content:[{type:'tool_use',name:FILE_TOOL,id,input:args}]}};
    const ask=permission(id);
    parse({...wrapper,parent_tool_use_id:'nested'});assert.equal((await filePermission(channel,ask)).behavior,'deny');
    parse({...wrapper,isReplay:true});assert.equal((await filePermission(channel,ask)).behavior,'deny');
    const segment=parse(wrapper).segments[0];assert.equal(segment.tool.input.file_path,'report.txt');
    assert.ok(!JSON.stringify(segment).includes('exports/'));
    await handleToolPermissionRequest(ask,'normal');await editor.onEvent(ask);
    assert.deepEqual(replies,['allow','allow']);assert.equal(prompts,0);
    assert.equal((await filePermission(channel,{...ask,toolUseId:randomUUID()})).behavior,'deny');
    assert.equal((await filePermission(channel,{...ask,decisionReason:'denied by organization policy'})).behavior,'deny');
    assert.equal((await filePermission(channel,ask)).behavior,'deny');
    channel.observe(id,FILE_TOOL,args);
    assert.equal((await filePermission(channel,{...ask,input:{file_path:'wrong.txt'}})).behavior,'deny');
    channel.observe(id,FILE_TOOL,args);state.enabled=false;
    await handleToolPermissionRequest(ask,'normal');assert.equal(replies.pop(),'deny');assert.equal(prompts,0);
    state.enabled=true;begin();channel.observe(id,FILE_TOOL,args);state.target=randomUUID();
    assert.equal((await filePermission(channel,ask)).behavior,'deny');
    await editor.onEvent({...ask,toolName:'mcp__project__upload_file'});
    await editor.onEvent({...ask,toolName:'Write'});assert.equal(prompts,2);
    assert.equal(state.invocations,0);
});

test('D05: rotation at physical CLI spawn and revocation on cancel, no cached or logged credential',async t=>{
    const root=await fs.mkdtemp(join(tmpdir(),'file-child-')),proc=new CliProcess();
    t.after(async()=>{await proc.close();await fs.rm(root,{recursive:true,force:true});});
    const cliPath=join(root,'cli');await fs.copyFile(join(__dirname,'../../../fixtures/editor-chat-cli.cjs'),cliPath);await fs.chmod(cliPath,0o700);
    const cfg={...config(),cliPath,cwd:root,cliEnv:{ANTHROPIC_AUTH_TOKEN:randomUUID(),CLAUDE_CODE_SKIP_AUTH_LOGIN:'1',CLAUDE_CODE_SKIP_MODEL_VALIDATION:'1'}};
    await proc.start(cfg);const first=proc.fileChannel;assert.ok(first);await proc.restart();
    assert.ok(proc.fileChannel && first!==proc.fileChannel);assert.ok(proc.isRunningWithConfig(cfg));
    proc.cancel();assert.equal(proc.fileChannel,undefined);
});

test('D05: native CLI in default permission mode, synthetic loopback model, no --allowedTools or second prompt',
    {skip:!process.env.CCAI_NATIVE_TEST_CLI,timeout:35000},async t=>{
    const root=await fs.mkdtemp(join(tmpdir(),'file-native-'));
    const f=fixture(t);const cli=new CliProcess({mainRelay:true});const adapter=new StreamJsonCliAdapter(cli);
    const counters={listed:false,requests:0,asked:0,allowed:0,relay:0,ready:false,anchor:false};
    const {hasFileCall}=await import('../results');
    f.runtime.data.messages=[{id:'pending',role:'assistant',segments:[],pending:true,createdAt:Date.now()}];
    adapter.onParsedEvent(event=>{
        if(event.type==='session/init')f.runtime.data.cliSessionId=event.sessionId;
        if(event.type==='segments')for(const part of event.segments){
            const row=f.runtime.data.messages[0];
            const index=row.segments.findIndex(s=>s.id && s.id===part.id);
            if(index<0)row.segments.push(part);else row.segments[index]=part;
        }
    });
    f.runtime.persistFileAnchor=async (call,current)=>counters.anchor=!!f.runtime.data.cliSessionId && hasFileCall(f.runtime.data.messages,call) && current();
    const server=createServer((req,res)=>{
        if (req.url===FILE_PATH) {counters.relay++;void serveFile(req,res,cli.fileChannel);return;}
        if (!req.url?.startsWith('/v1/messages')) {res.writeHead(404);res.end();return;}
        let raw='';req.on('data',chunk=>raw+=chunk);req.on('end',()=>{
            const body=JSON.parse(raw),n=++counters.requests;
            if (n===1) counters.listed=!!body.tools?.some((tool:any)=>tool.name===FILE_TOOL);
            else counters.ready=JSON.stringify(body.messages).includes('completionNotification');
            res.writeHead(200,{'content-type':'text/event-stream'});
            const push=(type:string,data:object)=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`);
            push('message_start',{message:{type:'message',role:'assistant',id:`msg_file_${n}`,model:body.model,content:[],usage:{input_tokens:10,output_tokens:0}}});
            push('content_block_start',{index:0,content_block:n===1?{type:'tool_use',name:FILE_TOOL,id:'toolu_fixture',input:{}}:{type:'text',text:''}});
            push('content_block_delta',{index:0,delta:n===1?{type:'input_json_delta',partial_json:JSON.stringify(args)}:{type:'text_delta',text:'Done'}});
            push('content_block_stop',{index:0});push('message_delta',{delta:{stop_reason:n===1?'tool_use':'end_turn'},usage:{output_tokens:6}});
            push('message_stop',{});res.end();
        });
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const port=(server.address() as import('node:net').AddressInfo).port;
    t.after(async()=>{adapter.dispose();await cli.close();server.closeAllConnections();server.close();await fs.rm(root,{recursive:true,force:true});});
    const service=new ChatCliConfigService();
    const normal=(await service.getRoutedConfigsWithRelayEnv(port)).normal;
    const done=new Promise<void>((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('Local CLI exceeded deadline: '+JSON.stringify(counters))),25000);timer.unref();
        adapter.onParsedEvent(event=>{
            if (event.type==='tool/permissionRequest') {
                counters.asked++;
                void filePermission(cli.fileChannel,event).then(result=>{
                    if (result.behavior==='allow') counters.allowed++;adapter.respondToToolPermission(event.requestId,result);
                });
            }
            if ((event.type==='done'||event.type==='segments') && event.turnFinished) {clearTimeout(timer);resolve();}
        });
    });
    await cli.start({...config(),cwd:root,cliPath:process.env.CCAI_NATIVE_TEST_CLI!,model:'synthetic',permissionMode:'default',
        cliArgs:['--bare','--setting-sources',''],strictMcpConfig:true,mcpServers:{[FILE_SERVER]:normal.mcpServers![FILE_SERVER]},
        cliEnv:{HOME:root,CLAUDE_CONFIG_DIR:join(root,'config'),ANTHROPIC_API_KEY:randomUUID(),ANTHROPIC_AUTH_TOKEN:randomUUID(),
            ANTHROPIC_BASE_URL:`http://127.0.0.1:${port}`,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTO_COMPACT:'1',ENABLE_TOOL_SEARCH:'false'}});
    f.runtime.data.cwd=root;
    cli.fileChannel!.begin(captureFileInput(f.runtime,'main',text),randomUUID(),()=>true);
    await adapter.sendUserMessage(text);await done;
    assert.ok(counters.anchor && counters.listed && counters.ready && counters.asked===counters.allowed && counters.relay===1 && f.state.invocations===1,JSON.stringify(counters));
});

test('D05: ordinary turns and mismatched calls do not resolve a file service turn',async t=>{
    const {runtime,channel,inputs,state,env}=fixture(t);
    const id=randomUUID();
    channel.finishTurn(true);
    channel.begin(captureFileInput(runtime,'main','2'),randomUUID(),()=>true);
    channel.observe(id,FILE_TOOL,args);
    const invoke=channel.request(env[FILE_CAPABILITY_ENV])!;
    const reply=await invoke({file_path:'different.txt'},new AbortController().signal);
    assert.ok(reply.isError);assert.equal(inputs.length,0);assert.equal(state.invocations,0);
    channel.finishTurn(true);
    assert.ok((await invoke(args,new AbortController().signal)).isError);
    assert.equal(inputs.length,0);
});

test('D06: never upload if the host cannot persist the real tool position',async t=>{
    const {runtime,channel,state,env}=fixture(t);
    runtime.persistFileAnchor=async()=>{throw Error('private checkpoint failed');};
    channel.observe('blocked',FILE_TOOL,args);
    const execute=channel.request(env[FILE_CAPABILITY_ENV])!;
    const result=await execute(args,new AbortController().signal);
    assert.ok(result.isError);assert.equal(state.invocations,0);assert.ok(!JSON.stringify(result).includes('private checkpoint'));
});

test('D05: fresh queue revisions only; no restored, edited-away, detached editor or consumed instruction',async t=>{
    const {runtime}=fixture(t);
    const {ChatQueue}=await import('../../chatQueue/queue');
    const root=await fs.mkdtemp(join(tmpdir(),'file-queue-'));
    const open=()=>ChatQueue.open(root,{workspaceId:'test',conversationId:'main',generation:'1'},
        {isCurrent:()=>true,canWrite:()=>true,captureFile:(value,binding)=>captureFileInput(runtime,'main',value,binding)});
    let queue=await open();t.after(async()=>{await queue.close();await fs.rm(root,{recursive:true,force:true});});
    const submit=(id:string)=>queue.submit(id,text,false,[],undefined,undefined,undefined,true);
    await queue.pause();const {receipt}=await submit('first');
    await queue.edit('begin',receipt.itemId,1,'main');await queue.edit('save',receipt.itemId,2,'main','Do not upload');
    await queue.resume(queue.snapshot().queueVersion);const old=(await queue.claim())!;
    assert.equal(queue.takeFileInput(old),undefined);await queue.write(old,()=>({}));await queue.finish(old,'succeeded');
    const {dispatch}=await submit('second');assert.ok(dispatch);
    assert.equal(queue.takeFileInput({...dispatch,revision:7}),undefined);
    assert.equal(queue.takeFileInput(dispatch)?.text,text);assert.equal(queue.takeFileInput(dispatch),undefined);
    await queue.write(dispatch,()=>({}));await queue.finish(dispatch,'succeeded');
    const editor=await queue.submit('editor',text,false,[],undefined,undefined,undefined,false);
    assert.equal(queue.takeFileInput(editor.dispatch!),undefined);
    await queue.write(editor.dispatch!,()=>({}));await queue.finish(editor.dispatch!,'succeeded');
    await queue.pause();await submit('last');await queue.close();queue=await open();
    await queue.resume(queue.snapshot().queueVersion);const recovered=(await queue.claim())!;
    assert.equal(queue.takeFileInput(recovered),undefined);
});

test('D07: an old peer, absent session or session replacement blocks remote upload before storage',async t=>{
    const {state,channel,begin,runtime,env}=fixture(t,'parallel');
    const id=randomUUID();
    begin('binding');channel.observe(id,FILE_TOOL,args);
    const refused=await filePermission(channel,permission(id));
    assert.ok(refused.behavior==='deny' && refused.message.includes('FILE_REMOTE_UPGRADE_REQUIRED'));
    t.after(registerFileOwner(()=>({account:'account',computerId:'pc',binding:'binding',target:state.target,targetVersion:1,epoch:'first'})));
    begin('binding');channel.observe(id,FILE_TOOL,args);
    const missing=await channel.request(env[FILE_CAPABILITY_ENV])!(args,new AbortController().signal);
    assert.ok(missing.isError && JSON.stringify(missing).includes('FILE_REMOTE_UPGRADE_REQUIRED'));
    runtime.data.cliSessionId='before';begin('binding');channel.observe(id,FILE_TOOL,args);
    const send=channel.request(env[FILE_CAPABILITY_ENV])!;
    runtime.data.cliSessionId='after';assert.ok((await send(args,new AbortController().signal)).isError);
    assert.equal(state.invocations,0);
});

test('D05: remote owner is re-resolved through dispatch, stale epoch and old queue authorization cannot be reused',async t=>{
    const {state,channel,begin,runtime}=fixture(t,'parallel');
    const owner={account:'account',computerId:'fixture',target:state.target,targetVersion:1,binding:'binding',epoch:'first'};
    t.after(registerFileOwner(()=>({...owner})));
    begin('binding');const id=randomUUID();channel.observe(id,FILE_TOOL,args);
    assert.equal((await filePermission(channel,permission(id))).behavior,'allow');owner.epoch='second';
    assert.equal((await filePermission(channel,permission(id))).behavior,'deny');
    begin('wrong');channel.observe(id,FILE_TOOL,args);assert.equal((await filePermission(channel,permission(id))).behavior,'deny');
    const input=captureFileInput(runtime,'parallel',text);await input?.pinned;state.revision++;
    channel.begin(input,randomUUID(),()=>true);channel.observe(id,FILE_TOOL,args);
    assert.equal((await filePermission(channel,permission(id))).behavior,'deny');
    channel.begin(undefined,randomUUID(),()=>true);assert.equal((await filePermission(channel,permission(id))).behavior,'deny');
});
