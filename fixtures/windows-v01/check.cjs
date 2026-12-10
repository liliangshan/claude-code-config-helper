/** V01 offline process verifier. Public entry points launch a disposable worker with a clean environment. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {spawn, execFile} = require('node:child_process');
const {EventEmitter} = require('node:events');
const {createInterface} = require('node:readline');
const {promisify} = require('node:util');
const root = path.resolve(__dirname, '../..');
const load = file => require(path.join(root, 'out', file));
const exec = promisify(execFile);

/** Build an allowlisted child environment. Never inherit CLI credentials, relay addresses or NODE_OPTIONS. */
function cleanEnv(dir) {
    const sys = process.env.SystemRoot;
    const env = {HOME:dir,USERPROFILE:dir,TMP:dir,TEMP:dir,TMPDIR:dir,APPDATA:dir,LOCALAPPDATA:dir,CLAUDE_CONFIG_DIR:path.join(dir,'.claude')};
    if (process.platform === 'win32') Object.assign(env,{SystemRoot:sys,windir:sys,ComSpec:path.join(sys,'System32','cmd.exe'),PATH:[path.join(sys,'System32'),path.join(sys,'System32','WindowsPowerShell','v1.0')].join(';')});
    else env.PATH='/usr/bin:/bin';
    return env;
}
/** Bound waits, clearing their timers on both success and failure. */
async function bounded(promise, ms=10000) {
    let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('fixture deadline')),ms);})]);}finally{clearTimeout(timer);}
}
/** A refusal is simulated on a handle with no PID. No signal can reach a real, unrelated process. */
async function refusedStop(CliProcess) {
    const signals=[];
    const proc=new CliProcess(), handle=Object.assign(new EventEmitter(),{exitCode:null,signalCode:null,kill(signal){signals.push(signal);return false;}});
    Object.assign(proc,{child:handle,status:'running',childExited:false});
    await assert.rejects(bounded(proc.stop(),7000),/did not exit/);
    assert.deepEqual(signals,['SIGTERM','SIGKILL']);
    assert.ok(proc.isRunning() && proc.child===handle);
    handle.exitCode=0;handle.emit('exit',0,null);await proc.close();assert.equal(proc.child,undefined);
}
/** Run the injected MCP command as written; exercise discovery only. No tools/call or relay connection. */
async function mcp(dir) {
    const {ChatCliConfigService}=load('chat/cli/cliConfig');
    const spec=new ChatCliConfigService().getConfig(dir).mcpServers.llsccaiVscode;
    assert.equal(spec.command,process.execPath);
    // Never execute an overridden server from machine policy or user configuration, even in a test profile.
    const entry=require.resolve(path.join(root,'out/vscodeTools/vscodeMcpServer'));
    assert.deepEqual(spec.args,['-e',`require(${JSON.stringify(entry)}).startVscodeMcpServer();`]);
    assert.deepEqual(spec.env,{ELECTRON_RUN_AS_NODE:'1'});
    const child=spawn(spec.command,spec.args,{env:{...cleanEnv(dir),...spec.env},cwd:dir,stdio:'pipe',windowsHide:true});
    const closed=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})));
    const ioError=new Promise((_,reject)=>{child.once('error',reject);child.stdin.on('error',reject);});
    child.stderr.resume();
    const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
    const output=lines[Symbol.asyncIterator]();
    const send=message=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');
    const read=async id=>{
        const line=await bounded(Promise.race([output.next(),ioError]));
        assert.ok(!line.done && line.value.length<65536);
        const reply=JSON.parse(line.value);assert.equal(reply.id,id);assert.equal(reply.jsonrpc,'2.0');return reply.result;
    };
    try {
        send({id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'fixture',version:'1'}}});
        const init=await read(1);assert.equal(init.serverInfo.name,'llsccai-vscode');assert.equal(init.protocolVersion,'2024-11-05');
        send({method:'notifications/initialized'});send({id:2,method:'ping'});assert.deepEqual(await read(2),{});
        send({id:3,method:'tools/list'});assert.ok((await read(3)).tools.some(x=>x.name==='get_errors'));
        child.stdin.end();assert.equal((await bounded(Promise.race([closed,ioError]))).code,0);assert.ok((await bounded(output.next())).done);
    } finally {lines.close();if(child.pid && child.exitCode===null && child.signalCode===null)child.kill();await bounded(closed);}
}

/** Exercise startup, first output, exactly-once delivery and confirmed exit on this instance's handle. */
async function exercise(CliProcess, dir, file, batch) {
    const proc=new CliProcess(), records=[], phases=[];
    let buffer='', wake=()=>{};
    const cfg={enabled:true,cwd:dir,cliPath:file,cliArgs:[],cliEnv:{},transport:'streamJsonStdio',...(batch?{}:{model:'fixture model'})};
    const next=async index=>{if(records.length<=index) await bounded(new Promise(resolve=>{wake=resolve;}));assert.ok(records.length>index);return records[index];};
    try {
        if(!batch){
            const seen=[];const sub=proc.onStatus(s=>seen.push(s));
            try {
                await assert.rejects(proc.start({...cfg,cliPath:path.join(dir,'missing fixture.exe')}),{code:'ENOENT'});
                assert.deepEqual(seen,['starting','error']);assert.equal(proc.isRunning(),false);
            } finally {sub.dispose();}
        }
        await proc.start(cfg,undefined,()=>proc.onChunk(chunk=>{
            if(chunk.source!=='stdout')return;
            buffer+=chunk.text;let lf;
            while((lf=buffer.indexOf('\n'))>=0){records.push(buffer.slice(0,lf).trimEnd());buffer=buffer.slice(lf+1);wake();}
        }));
        assert.equal(await next(0),batch?'ready:batch-ok':'ready:argv-ok');assert.ok(proc.isRunning());
        const owned=proc.child; // Capture the actual spawned ChildProcess, never look up or kill by PID.
        if(batch){
            let beforeSpawn=0;
            await assert.rejects(proc.start({...cfg,cliArgs:['--mcp-config','{"fixture":"two words"}']},undefined,()=>{beforeSpawn++;}),/原生 CLI/);
            assert.equal(beforeSpawn,0);assert.ok(proc.child===owned && proc.isRunning());
            const exited=new Promise(resolve=>owned.once('exit',(code,signal)=>resolve({code,signal})));
            await proc.send('fixture');assert.equal(await next(1),'ack:batch');assert.equal((await bounded(exited)).code,0);
        } else {
            // A real write larger than the pipe/high-water mark. Observe the return value without changing it.
            let writes=0,backpressure=false;const write=owned.stdin.write;
            owned.stdin.write=function(...args){writes++;const ok=write.apply(this,args);if(!ok)backpressure=true;return ok;};
            try {const data='x'.repeat(1024*1024);await bounded(proc.send(data,p=>phases.push(p)));assert.equal(await next(1),'ack:1:'+data.length);}
            finally {owned.stdin.write=write;}
            assert.deepEqual(phases,['attempted','confirmed']);assert.equal(writes,1);assert.ok(backpressure,'pipe did not exercise backpressure');
            await proc.send('end');assert.equal(await next(2),'ack:2:3');
        }
        await proc.stop();assert.ok(owned.exitCode!==null || owned.signalCode!==null);assert.ok(!proc.isRunning());
    } finally {await proc.close();}
}

/** Stage all executables under a private path with spaces. Never build into the checkout or select an installed CLI. */
async function windowsCases(dir,CliProcess){
    const {probeCliVersion}=load('chat/cli/nativeCompactionProbe');
    const csc=path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
    const exe=path.join(dir,'Fixture CLI.exe');
    await exec(csc,['/nologo','/target:exe','/out:'+exe,path.join(__dirname,'FixtureCli.cs')],{cwd:dir,windowsHide:true,timeout:30000});
    for(const ext of ['exe','ps1','cmd','bat']){
        const file=path.join(dir,'Fixture CLI.'+ext);
        if(ext==='ps1')await fs.copyFile(path.join(__dirname,'fixture.ps1'),file);
        if(ext==='cmd'||ext==='bat')await fs.writeFile(file,(await fs.readFile(path.join(__dirname,'fixture.cmd'),'utf8')).replace(/\r?\n/g,'\r\n'));
        try {
            assert.equal(await probeCliVersion(file,{cwd:dir,env:cleanEnv(dir)}),'0.0.1');
        } catch {throw Error(ext+' version');}
        try {await exercise(CliProcess,dir,file,ext==='cmd'||ext==='bat');}
        catch {throw Error(ext+' stdio/lifecycle');}
        console.log(JSON.stringify({case:ext,result:'pass'}));
    }
}

/** Run in a dedicated worker or isolated Extension Development Host, never in the user's active window. */
async function runCases(dir, mode, vscode) {
    const record={mode,platform:process.platform,arch:process.arch,osRelease:os.release(),node:process.versions.node,electron:process.versions.electron||null,vscode:vscode?.version||null};
    console.log(JSON.stringify(record));
    if(mode!=='portable')assert.equal(process.platform,'win32');
    if(!vscode) load('chat/__tests__/testUtils/vscodeStub').installVscodeStub({values:{claudeCodeConfigHelper:{'chat.includeVscodeMcpJson':false}},workspaceFolderFsPath:dir});
    const {CliProcess}=load('chat/cli/cliProcess');
    const {Logger}=load('logger');
    // This fixture reports only named checks and versions, not arbitrary output or settings.
    for(const level of ['info','debug','warn','error']) Logger[level]=()=>{};
    const run=async(name,action)=>{try{await action();}catch(e){const stage=/^(?:exe|ps1|cmd|bat) (?:version|stdio\/lifecycle)$/.test(e?.message)?e.message:undefined;const code=String(e?.code||'CHECK_FAILED');throw Error(`${name}: ${stage || (/^[A-Z0-9_]{2,40}$/.test(code)?code:'CHECK_FAILED')}`);}};
    if(mode!=='portable')await run('Windows launch matrix',()=>windowsCases(dir,CliProcess));
    await run('refused stop (injected)',()=>refusedStop(CliProcess));console.log(JSON.stringify({case:'refused-stop-injected',result:'pass'}));
    await run('MCP initialize/ping/list/EOF',()=>mcp(dir));console.log(JSON.stringify({case:'builtin-MCP',result:'pass'}));
}

/** Launch from a clean environment; --host takes the installed desktop executable, not the code.cmd shell wrapper. */
async function main(){
    const [mode,file]=process.argv.slice(2);
    if(mode==='--worker'){
        const dir=process.env.V01_FIXTURE_ROOT;
        if(!dir || process.env.HOME!==dir || !path.basename(dir).startsWith('V01 fixture ') || path.relative(await fs.realpath(dir),await fs.realpath(process.cwd()))!=='')throw Error('Expected a private V01 worker directory');
        await runCases(dir,process.platform==='win32' && file==='windows'?'windows-node':'portable');return;
    }
    const portable=mode==='--portable';
    if(!portable && process.platform!=='win32'){console.log(JSON.stringify({status:'Windows 未验',reason:'not win32'}));return;}
    if(!portable && mode!=='--windows' && mode!=='--host')throw Error('Use --portable, --windows or --host <absolute Code.exe>');
    if(mode==='--host' && (!file || !path.isAbsolute(file) || path.basename(file).toLowerCase()!=='code.exe'))throw Error('Expected an absolute local Code.exe path');
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'V01 fixture '));
    let removeDir=true;
    try {
        const env={...cleanEnv(dir),V01_FIXTURE_ROOT:dir};await fs.mkdir(env.CLAUDE_CONFIG_DIR);
        let bin=process.execPath,args=[__filename,'--worker',portable?'portable':'windows'];
        if(mode==='--host'){
            bin=file;const workspace=path.join(dir,'empty workspace');await fs.mkdir(workspace);
            args=['--new-window','--disable-extensions','--disable-updates','--disable-telemetry','--skip-welcome','--skip-release-notes',
                '--user-data-dir='+path.join(dir,'profile'),'--extensions-dir='+path.join(dir,'extensions'),
                '--extensionDevelopmentPath='+__dirname,'--extensionTestsPath='+path.join(__dirname,'host-test.cjs'),workspace];
        }
        // Treat a missing report, launch error, timeout or nonzero exit as a failure, never as a pass.
        let output;
        try {
            output=await exec(bin,args,{cwd:dir,env,windowsHide:true,timeout:mode==='--host'?180000:120000,maxBuffer:2*1024*1024});
        } catch(error) {
            // Killing the launcher or getting an error does not prove that every owned child has stopped.
            removeDir=false;
            let stage='launcher/worker';
            if(mode==='--host') {
                const report=await fs.readFile(path.join(dir,'host-result.json'),'utf8').then(JSON.parse).catch(()=>null);
                if(report?.status==='fail' && report.stage)stage=report.stage;
            } else {
                const line=String(error.stderr||'').trim();
                if(/^(?:Windows launch matrix|refused stop \(injected\)|MCP initialize\/ping\/list\/EOF): (?:[A-Z0-9_]+|(?:exe|ps1|cmd|bat) (?:version|stdio\/lifecycle))$/.test(line))stage=line;
            }
            throw Error(`V01 failed at ${stage}; evidence kept in ${dir}`);
        }
        if(mode==='--host'){
            removeDir=false;
            const report=JSON.parse(await fs.readFile(path.join(dir,'host-result.json'),'utf8').catch(()=>{throw Error('Host report missing; evidence kept in '+dir);}));
            if(report.status!=='pass' || report.platform!=='win32' || !report.vscode)throw Error('Host did not confirm success; evidence kept in '+dir);
            console.log(JSON.stringify(report));removeDir=true;
        } else process.stdout.write(output.stdout);
    }finally{if(removeDir)await fs.rm(dir,{recursive:true,force:true,maxRetries:6,retryDelay:200});}
}
module.exports={runCases};
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
