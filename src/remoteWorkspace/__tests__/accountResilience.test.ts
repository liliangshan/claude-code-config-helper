/** @file R24 offline QR, host identity and password-recovery scenarios; no live accounts or network. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({values:{}});
const vscode=require('vscode');
vscode.ViewColumn={Active:1}; vscode.ExtensionKind={UI:1,Workspace:2}; // Export before TypeScript's namespace wrapper snapshots the stub keys.
const client=require('../client') as typeof import('../client');
const {showPairLogin}=require('../pairLogin') as typeof import('../pairLogin');
const {recoverPassword}=require('../passwordReset') as typeof import('../passwordReset');
const {readRememberedLogin,rememberLogin,saveMachine,reusableMachine}=require('../localState') as typeof import('../localState');
const flush=()=>new Promise<void>(r=>setImmediate(r));

/** Fake panel with no renderer/network. Never record the QR payload or account credentials. */
function panelFixture(t:import('node:test').TestContext) {
  let closed=false, message=(_v:string)=>{}; const disposeCallbacks:Array<()=>void>=[], warnings:string[]=[];
  const panel={onDidDispose:(cb:()=>void)=>{disposeCallbacks.push(cb);},reveal(){},dispose(){if(!closed){closed=true;disposeCallbacks.forEach(cb=>cb());}},webview:{set html(_html:string){},onDidReceiveMessage:(cb:(v:string)=>void)=>{message=cb;}}};
  vscode.window.createWebviewPanel=()=>panel;vscode.window.showWarningMessage=async(s:string)=>{warnings.push(s);};
  t.mock.timers.enable({apis:['setTimeout','Date'],now:100000});t.after(()=>panel.dispose());
  return {panel,warnings,closed:()=>closed,refresh:()=>message('refresh'),tick:async(ms:number)=>{t.mock.timers.tick(ms);await flush();}};
}
const account={base:'https://example.invalid/workspace/',computer:{id:'fixture'},expiresAt:1000000} as import('../client').Account;
for(const end of ['consumed','expired','unauthorized'] as const)test(`R24 transient polls keep the same QR until ${end}`,async t=>{
  const p=panelFixture(t);let reads=0,issued=0,revoked=0;
  t.mock.method(client,'remoteRequest',async(_b:string,r:string)=>{
    if(r.endsWith('/create-account-qr')){issued++;return {ticket:'a'.repeat(48),image:'iVBORfixture',expiresAt:Date.now()+60000};}
    if(r.endsWith('/cancel')){revoked++;return {};}
    assert.ok(r.endsWith('/status'));reads++;
    if(reads===1)throw Error('REMOTE_TRANSPORT_ERROR'); if(reads===2)throw Object.assign(Error('temporary'),{statusCode:503});
    if(end==='consumed')return {opened:true};throw Object.assign(Error(end==='expired'?'PAIR_EXPIRED':'UNAUTHORIZED'),{statusCode:end==='expired'?410:401});
  });
  const op=showPairLogin(account,undefined,'global','en',()=>true);await flush();
  try {for(let i=0;i<3;i++){await p.tick(8000);if(i<2)assert.equal(p.closed(),false);} assert.equal(p.closed(),true);assert.equal(issued,1);assert.equal(reads,3);assert.equal(revoked,1);assert.equal(p.warnings.some(x=>x.includes('PAIR_EXPIRED')),end==='expired');}
  finally {p.panel.dispose();await op;}
});

for (const reason of ['deadline','offline'] as const) test(`R24 ${reason}: stop polling without issuing another ticket`, async t=>{
  const panel=panelFixture(t); let reads=0,creates=0,cancels=0;
  t.mock.method(client,'remoteRequest',async(_base:string,route:string)=>{
    if (route.endsWith('/create-account-qr')) {creates++;return {ticket:'a'.repeat(48),image:'iVBORfixture',expiresAt:Date.now()+(reason==='deadline'?800:60000)};}
    if (route.endsWith('/cancel')) {cancels++;return {};}
    reads++;throw Error('REMOTE_TRANSPORT_ERROR');
  });
  await showPairLogin(account,undefined,'global','en',()=>true);
  for (let i=0;i<5;i++) await panel.tick(12500);
  assert.equal(creates,1);assert.equal(reads,reason==='deadline'?0:4);assert.equal(cancels,1);
  assert.equal(panel.closed(),true);assert.equal(panel.warnings.length,1);
  assert.ok(panel.warnings[0].includes(reason==='deadline'?'PAIR_EXPIRED':'PAIR_STATUS_UNAVAILABLE'));
});

/** Exercise account-level QR through the service guard while a second chat opens an independent office action. */
test('R24 QR window does not retain the host mutation lock',async t=>{
  const {RemoteWorkspaceService}=await import('../service');const p=panelFixture(t);let created=0;
  t.mock.method(client,'remoteRequest',async(_b:string,r:string)=>{if(r.endsWith('/cancel'))return {};created++;return {ticket:'a'.repeat(48),image:'iVBORfixture',expiresAt:Date.now()+60000};});
  const svc=new RemoteWorkspaceService({workspaceState:{get:()=>({})}} as never,{getResolvedUiLanguage:()=>'en'} as never);const internal=svc as any;
  internal.account={...account,base:'https://www.zhineng.dev/workspace/'};
  const ui={assertActive(){},showInformationMessage:async()=> 'Mobile QR sign-in'} as any;
  const first=svc.openOffice({cwd:'',chatArea:'main'},ui);await flush();let calls=0;
  try {await svc.openOffice({conversationId:'second'},{...ui,showInformationMessage:async()=>{calls++;return undefined;}});assert.equal(calls,1);assert.equal(created,1);assert.equal(p.closed(),false);}
  finally {p.panel.dispose();await first;await svc.close();}
});

/** The same private storage is deliberately shared by two synthetic authorities to test separation. */
for(const name of ['ssh-remote','wsl'])test(`R24 ${name} empty and rooted windows resolve the same machine, not another authority`,async t=>{
  const old=Object.getOwnPropertyDescriptor(vscode.workspace,'workspaceFolders')!;const previous=vscode.env.remoteName;
  let folders:any[]=[];Object.defineProperty(vscode.workspace,'workspaceFolders',{configurable:true,get:()=>folders});vscode.env.remoteName=name;
  t.after(()=>{Object.defineProperty(vscode.workspace,'workspaceFolders',old);vscode.env.remoteName=previous;});
  const secrets=new Map<string,string>(), a={scheme:'vscode-remote',authority:name+'+a'}, b={...a,authority:name+'+b'};
  const ctx:any={extensionUri:a,globalStorageUri:a,secrets:{get:async(k:string)=>secrets.get(k),store:async(k:string,v:string)=>{secrets.set(k,v);}},globalState:{update:async()=>{}}};
  const machine={id:'owner',name:'fixture',identityVersion:1,credential:'offline-only'};
  const list=[{id:'owner',name:'fixture',identityVersion:1,lastSeen:0}];
  await rememberLogin(ctx,{email:'fixture@example.invalid',password:'offline'});await saveMachine(ctx,account.base,'user',machine);
  folders=[{uri:a}];assert.ok(await readRememberedLogin(ctx));assert.equal((await reusableMachine(ctx,account.base,'user',list))?.id,'owner');
  folders=[];ctx.extensionUri=b;ctx.globalStorageUri=b;assert.equal(!!await readRememberedLogin(ctx),false);assert.equal(!!await reusableMachine(ctx,account.base,'user',list),false);
});

test('R24 file-backed remote host storage is stable under concurrent initialization and fails closed for UI hosts', async t=>{
  const fs=await import('node:fs/promises'), os=await import('node:os'), path=await import('node:path');
  const {remoteHostScope}=await import('../localState');
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'r24-host-')); const previous=vscode.env.remoteName;
  vscode.env.remoteName='wsl'; t.after(async()=>{vscode.env.remoteName=previous;await fs.rm(tmp,{recursive:true,force:true});});
  const ctx=(owner:string,kind:number)=>({globalStorageUri:{scheme:'file',fsPath:path.join(tmp,owner)},extension:{extensionKind:kind}} as any);
  const [a,b]=await Promise.all([remoteHostScope(ctx('one',2)),remoteHostScope(ctx('one',2))]);
  assert.ok(a===b);assert.ok(a!==await remoteHostScope(ctx('two',2)));
  await assert.rejects(remoteHostScope(ctx('one',1)),/REMOTE_HOST_IDENTITY_UNAVAILABLE/);
  await fs.writeFile(path.join(tmp,'two','office-host-id.v1'),'invalid');await assert.rejects(remoteHostScope(ctx('two',2)),/REMOTE_HOST_IDENTITY_UNAVAILABLE/);
});

for(const kind of ['expired','limit','mismatch'] as const)test(`R24 reset ${kind}: specific guidance, no automatic reissue`,async t=>{
  let issued=0,confirmed=0;const warnings:string[]=[], mailbox='fixture@example.invalid', pass='synthetic-fixture-only';
  const answers=[mailbox,...(kind==='mismatch'?['123456',pass,'different',pass,pass]:Array.from({length:5},()=>['123456',pass,pass]).flat())];
  t.mock.method(client,'remoteRequest',async(_b:string,route:string)=>{
    if(route.endsWith('/request')){issued++;return {ok:true,challenge:'a'.repeat(48),expiresAt:Date.now()+(kind==='expired'?-1:100000)};}
    assert.ok(route.endsWith('/confirm'));confirmed++;if(kind==='limit')throw Error('INVALID_RESET_CODE');return {ok:true};
  });
  const result=await recoverPassword(account.base,'',{assertActive(){},showInputBox:async()=>answers.shift(),showWarningMessage:async(s:string)=>{warnings.push(s);}} as any,'en','Email');
  assert.equal(issued,1);assert.equal(confirmed,kind==='expired'?0:kind==='limit'?5:1);assert.equal(result,kind==='mismatch'?mailbox:undefined);
  assert.ok(kind==='expired'?warnings.some(s=>/expired.*request/i.test(s)):kind==='limit'?warnings.some(s=>/attempts.*request/i.test(s)):warnings.some(s=>/do not match/.test(s)));
});
