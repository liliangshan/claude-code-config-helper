/** D09 offline check. Args: unpacked extension directory, isolated compiled fixture directory.
 * Never load a user workspace, config, clipboard or credential. No cloud/network fallback. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const {randomUUID} = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {setTimeout:delay} = require('node:timers/promises');
const targets=[
  {kind:'aws-s3',region:'us-east-1'},
  {kind:'tencent-cos',region:'ap-guangzhou',bucket:'sample-1250000000'},
  {kind:'aliyun-oss',region:'oss-cn-hangzhou'},
  ...['virtual-hosted','path-style'].map(addressingStyle=>({kind:'s3-compatible',region:'auto',endpoint:'https://objects.invalid:9443',addressingStyle}))
];
const mime={txt:'text/plain',pdf:'application/pdf',png:'image/png'};
let stage='input',caseNo=0,sockets=0,outside=0;
const block=()=>{sockets++;throw Error('offline');};
require('node:net').Socket.prototype.connect=block;
require('node:dns').lookup=block;
require('node:dns').promises.lookup=block;
globalThis.fetch=block;

// An independently injected reader accepts only this exact SDK output before its deadline.
// This checks the client contract and does not claim to implement a provider's signature verifier.
async function readBack(load,bucket,copy,event,bytes,ext) {
  const {HttpToolHost}=load('httpTools/httpHost');
  const exact=event.url, parsed=new URL(exact), direct=parsed.origin+parsed.pathname;
  const privateRead=event.scope.grant.access==='signed';
  let now=Date.now();
  const reader=new HttpToolHost({isTrusted:()=>true,fetch:async(url,init)=>{
    assert.ok(init.method==='GET' && init.credentials==='omit' && init.redirect==='manual');
    assert.equal([...new Headers(init.headers)].length,0);
    if (url.href!==exact || (privateRead && now>=event.receipt.expiresAt)) return new Response(null,{status:403});
    const obj=bucket.objects.get(url.pathname);
    return new Response(obj.bytes,{status:200,headers:obj.headers});
  }});
  const get=async url=>{
    const result=await reader.execute('http_fetch',{url});
    assert.ok(!result.isError);
    return JSON.parse(result.content[0].text);
  };
  try {
    assert.ok(copy===exact && Boolean(parsed.search)===privateRead);
    if (privateRead) {
      assert.equal((await get(direct)).status,403);
      assert.equal((await get(copy+'&changed=1')).status,403);
    } else assert.equal(event.receipt.expiresAt,undefined);
    const response=await get(copy);
    assert.ok(response.status===200 && !response.truncated && !response.redirectFollowed);
    assert.equal(response.headers['content-type'],mime[ext]);
    assert.equal(response.headers['content-length'],String(bytes.length));
    const disposition=response.headers['content-disposition'];
    assert.ok(disposition.startsWith(ext==='pdf'?'attachment;':'inline;') && disposition.endsWith(encodeURIComponent('周报.'+ext)));
    const body=Buffer.from(response.body,response.encoding==='base64'?'base64':'utf8');
    assert.ok(body.equals(bytes));
    if(ext==='pdf') {
      const info=spawnSync('pdfinfo',['-'],{input:body,timeout:5000});
      assert.ok(info.status===0 && /^Pages:\s+1\s*$/m.test(info.stdout.toString()));
    } else if (ext==='png') {
      const image=load('../node_modules/pngjs').PNG.sync.read(body);
      assert.ok(image.width===1 && image.height===1);
    } else assert.ok(new TextDecoder('utf-8',{fatal:true}).decode(body).trim().length);
    if (privateRead) {now=event.receipt.expiresAt;assert.equal((await get(copy)).status,403);}
  } finally {reader.dispose();}
}

function privacy(load,url,markers,logs,model,history,files,area) {
  const {Logger}=load('logger');
  Logger.error('fixture',new Error(url));Logger.debug('fixture',{source:url});
  const {TaskReplies}=load('chatQueue/taskReplies');
  const replies=new TaskReplies();replies.track(history[0]);
  const args=JSON.stringify({content:[{type:'tool_use',input:{url}}]});
  const values=[logs,model,history,files,replies.finish('succeeded'),
    load('chatQueue/history').normalizeHistory(area,{status:'succeeded',completedAt:Date.now(),task:'fixture',result:url,replies:[url],attachments:[url]}),
    load('remoteWorkspace/toolResult').safeToolResult(url),load('remoteWorkspace/mailReply').safeMailReply(url),
    load('remoteWorkspace/publicProse').publicProse(url,[]),load('remoteWorkspace/splitProse').splitProse(url,[]),
    load('cloudStorage/redaction').archivedAddress(url),load('relay/cloudEcho').cleanResponseJson(args,{parsedBody:{messages:[]}})];
  const output=JSON.stringify(values);
  for (const value of [url,...markers]) assert.ok(!output.includes(value) && !output.includes(encodeURIComponent(value)));
  assert.ok(!/q-signature|x-(amz|oss)-signature/i.test(output));
}

async function exercise(load,OfflineBucket,base,logs,target,access,ext) {
  stage='prepare';caseNo++;
  const {connection,digest}=load('cloudStorage/config');
  const {fileExtensions,filePrefix,filePolicyRevision}=load('cloudStorage/types');
  const {FileAssistantService}=load('fileAssistant/service');
  const {FileResults,FilePresentation,placements}=load('fileAssistant/results');
  const {filePermission,spawnFileChannel,ownedFileServer,captureFileInput,registerFileOwner}=load('fileAssistant/host');
  const {FILE_SERVER,FILE_TOOL,FILE_CAPABILITY_ENV}=load('fileAssistant/bridge');
  const entry=load('cloudStorage/entry');
  const queued=ext==='png',area=caseNo%2?'parallel':'main';
  const dir=fs.mkdtempSync(path.join(base,'sample-')),root=path.join(dir,'workspace'),home=path.join(dir,'host');
  fs.mkdirSync(root);const name='周报.'+ext;
  const profile={...connection({name:'synthetic',bucket:'sample-files',prefix:'fixture/'+filePrefix,...target}),
    id:randomUUID(),credentialRevision:1,revision:1,targetFingerprint:digest([target])};
  const bytes=load('fileAssistant/probeSamples').probePair(profile.prefix,ext).first;
  fs.writeFileSync(path.join(root,name),bytes,{flag:'wx'});
  const secret={mode:'temporary',expiresAtMs:Date.now()+7200000};
  for (const field of ['accessKeyId','secretAccessKey','sessionToken']) secret[field]=randomUUID();
  const auth={captureFileGrant:async (cwd,live)=>cwd===root && live() ? {root,key:digest([cwd]),profile,storageId:profile.id,
    grantRevision:1,policyRevision:filePolicyRevision,testedAt:Date.now(),extensions:fileExtensions,access,ttlMinutes:access==='signed'?60:null,
    ownsDirectory:dir=>dir===root,credentials:async()=>secret,assertCurrent:async()=>{assert.ok(live());}} : undefined};
  const bucket=new OfflineBucket(target.kind);bucket.anonymousStatus=access==='signed'?403:200;
  const frames=[],events=[];
  const host=new FileAssistantService(home,auth,{storage:{transport:bucket.transport},
    completed:(event,epoch)=>{events.push(event);ledger.completed(event,epoch);}});
  const ledger=new FileResults(host.receipts,auth);
  entry.fileAssistantAuthorization=()=>auth;entry.fileAssistantService=()=>host;
  const call=randomUUID(),sid=randomUUID(),conversationId=area==='main'?'main':randomUUID();
  const message={id:randomUUID(),role:'assistant',createdAt:Date.now(),pending:true,segments:[{kind:'tool',id:'tool:'+call,
    requestId:randomUUID(),responseCallId:call,tool:{name:FILE_TOOL,status:'running',input:{file_path:name}}}]};
  const owner={target:conversationId+':initial',targetVersion:1,epoch:randomUUID(),binding:digest([randomUUID()]),account:digest([randomUUID()]),computerId:'fixture'};
  const runtime={data:{cwd:root,conversationId,cliSessionId:sid,messages:[message]},remoteTarget:()=>owner.target,
    persistFileAnchor:async(id,live)=>id===call && live()};
  const release=registerFileOwner(r=>r===runtime?owner:undefined);
  const viewer=new FilePresentation(ledger,runtime,area,id=>id===message.id,async frame=>{frames.push(frame);return true;});
  const view=viewer.observe({type:'session/init',messages:[message]});
  const env={},channel=spawnFileChannel({cliArgs:[],mcpServers:{[FILE_SERVER]:ownedFileServer({type:'stdio',command:process.execPath})}},()=>true,env);
  const prompt='上传 `'+name+'`',args={file_path:name};
  const capture=(text,binding)=>captureFileInput(runtime,area,text,binding);
  let queue,dispatch,input;
  try {
    stage='admission';
    if (queued) {
      queue=await load('chatQueue/queue').ChatQueue.open(path.join(dir,'queue'),{workspaceId:'fixture',conversationId,generation:'one'},
        {isCurrent:()=>true,canWrite:()=>true,canDispatchRemote:o=>o.binding===owner.binding,captureFile:capture});
      await queue.pause();
      const sent=await queue.submit(randomUUID(),prompt,false,[],{owner:{account:owner.account,binding:owner.binding,fingerprint:digest([prompt])},current:()=>true});
      assert.ok(!sent.dispatch);await queue.resume(queue.snapshot().queueVersion);dispatch=await queue.claim();
      assert.ok(dispatch);input=queue.takeFileInput(dispatch);assert.ok(!queue.takeFileInput(dispatch));
      await queue.write(dispatch,()=>({}));
    } else input=capture(prompt,ext==='pdf'?owner.binding:undefined);
    assert.ok(input && !input.error);channel.begin(input,randomUUID(),()=>true,dispatch);channel.observe(call,FILE_TOOL,args);
    const permission=await filePermission(channel,{type:'tool/permissionRequest',requestId:randomUUID(),toolUseId:call,toolName:FILE_TOOL,input:args,rawRequest:{}});
    assert.equal(permission.behavior,'allow');assert.equal(bucket.calls.length,0);
    stage='upload';const run=channel.request(env[FILE_CAPABILITY_ENV]);assert.ok(run);
    const signal=new AbortController().signal,model=await run(args,signal);
    assert.ok(!model.isError && events.length===1 && (await run(args,signal)).isError);
    const event=events[0];assert.equal(event.receipt.phase,'ready');
    stage='outbox';
    for(let n=0;n<200 && (await host.receipts.read(event.scope))[0].delivery!=='recorded';n++)await delay(10);
    assert.equal((await host.receipts.read(event.scope))[0].delivery,'recorded');
    const shown=frames.filter(f=>f.type==='fileAssistant/results');
    assert.ok(shown.length===1 && shown[0].rows.length===1 && shown[0].rows[0].fileResult.url===event.url);
    assert.ok(message.pending && message.segments.length===1 && runtime.data.messages.length===1);
    const id=shown[0].rows[0].id;
    assert.ok(id==='file-result-'+event.receipt.deliveryId);
    let copy='';await viewer.copy({type:'fileAssistant/copy',id,requestId:randomUUID(),view},async v=>{copy=v;});
    stage='independent-read';await readBack(load,bucket,copy,event,bytes,ext);
    stage='projection';
    const grant=await ledger.channel(runtime,area,()=>true);assert.ok(grant);
    const rows=await ledger.list(runtime,area,placements([message]),()=>true,grant);
    const {indexFiles,fileDelivery}=load('remoteWorkspace/fileRecords');
    const records=load('remoteWorkspace/toolTranscript').assistantTranscript(message,[],20,new Set(),indexFiles(rows.rows));
    assert.equal(records.length,2);assert.equal(records[1].id,id);
    const delivery=fileDelivery(rows.rows,{records});
    assert.equal(delivery.links.length,access==='signed'?1:0);
    if(access==='signed') {
      assert.ok(delivery.links[0].url===copy && !records[1].fileResult.url);
      stage='privacy';privacy(load,copy,[secret.accessKeyId,secret.secretAccessKey,secret.sessionToken],logs,model,[message],records,area);
    } else assert.ok(records[1].fileResult.url===copy && !copy.includes('?'));
    stage='recovery';
    await ledger.synced(runtime,area,grant,delivery.ids,()=>true);
    assert.equal((await host.receipts.read(event.scope))[0].delivery,'synced');
    const restored=new FileResults(host.receipts,auth);
    try {
      const recovered=(await restored.list(runtime,area,placements([message]),()=>true,grant)).rows;
      assert.ok(recovered.length===1 && recovered[0].id===id);
      assert.ok(access==='signed' ? !recovered[0].fileResult.url && recovered[0].fileResult.status==='unavailable' : recovered[0].fileResult.url===copy);
    } finally {restored.dispose();}
    if (queue) await queue.finish(dispatch,'succeeded');
    for (const file of fs.readdirSync(dir,{recursive:true})) {
      const full=path.join(dir,file);
      if (!fs.statSync(full).isFile() || full.startsWith(root+path.sep))continue;
      const persisted=fs.readFileSync(full,'utf8');
      for(const marker of [copy,secret.accessKeyId,secret.secretAccessKey,secret.sessionToken])assert.ok(!persisted.includes(marker));
    }
    assert.deepEqual(bucket.calls.map(c=>c.method),['PUT','HEAD','HEAD']);
    assert.equal(bucket.objects.size,1);
  } finally {
    channel.close();viewer.dispose();ledger.dispose();release();host.dispose();await queue?.close();
  }
}

async function main() {
  const root=fs.realpathSync(process.argv[2]),fixture=fs.realpathSync(process.argv[3]);
  assert.ok(root!==fixture && !fs.existsSync(path.join(root,'src')));
  // The test transport is not part of the extension. Only this one fixture loads before the package fence.
  const {OfflineBucket}=require(path.join(fixture,'out/cloudStorage/__tests__/offlineBucket.js'));
  const logs=[],vscode={window:{createOutputChannel:()=>({appendLine:line=>logs.push(line)})}};
  const original=Module._load,resolve=Module._resolveFilename;
  Module._load=function(name,...args){return name==='vscode'?vscode:original.call(this,name,...args);};
  Module._resolveFilename=function(...args) {
    const file=resolve.apply(this,args);
    if (!Module.isBuiltin(file) && !fs.realpathSync(file).startsWith(root+path.sep)) {outside++;throw Error('outside VSIX');}
    return file;
  };
  const load=name=>require(path.join(root,'out',name));
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'d09-vsix-')));
  try {
    stage='stdio';
    const input=['initialize','tools/list'].map((method,i)=>JSON.stringify({jsonrpc:'2.0',id:i+1,method,params:{}})).join('\n')+'\n';
    const child=spawnSync(process.execPath,['--no-global-search-paths',path.join(root,'out/fileAssistant/stdio.js')],{
      env:{HOME:tmp,TMPDIR:tmp},cwd:tmp,encoding:'utf8',input,timeout:8000});
    assert.equal(child.status,0);
    const rpc=child.stdout.trim().split('\n').map(s=>JSON.parse(s));
    const tools=rpc.find(r=>r.id===2).result.tools;
    assert.ok(rpc.find(r=>r.id===1).result.serverInfo.version===require(path.join(root,'package.json')).version);
    assert.ok(tools.length===1 && tools[0].name==='upload_file' && tools[0].inputSchema.additionalProperties===false);
    stage='modules';
    load('logger').Logger.init({subscriptions:[]});
    for (const target of targets) {
      for (const access of ['signed','public']) for(const ext of Object.keys(mime)) {
        await exercise(load,OfflineBucket,tmp,logs,target,access,ext);
      }
      console.log('PASS',target.kind,target.addressingStyle||'native','6/6');
    }
    assert.equal(caseNo,30);assert.equal(sockets+outside,0);
    console.log(JSON.stringify({cases:caseNo,signed:15,public:15,queue:10,pdfParsed:10,put:30,display:30,restored:30,sockets,outside}));
  } finally {
    fs.rmSync(tmp,{recursive:true,force:true});
  }
}
main().catch(error=>{
  const line=error.stack?.match(/check-file-assistant-package\.cjs:(\d+)/)?.[1];
  console.error('FAIL',stage,caseNo,error.name,line||'unknown',{sockets,outside});process.exitCode=1;
});
