/** @file Remote-office toolbar status and setup regressions without network or model calls. */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { installVscodeStub } from "../../chat/__tests__/testUtils/vscodeStub";
const stub = installVscodeStub({ values: {} });
const vscode = require("vscode") as any;
const { RemoteWorkspaceService } = require("../service") as typeof import("../service");
const { remoteOfficeLabels } = require("../status") as typeof import("../status");
import { bindingScope } from "../identity";
const registry = require("../registry") as typeof import("../registry");

/** Create a host-owned folder URI including the canonical URI methods used by binding. */
function folderURI(cwd: string): any {
  return { scheme: 'file', authority: '', fsPath: cwd, path: cwd, with: (change: { path: string }) => folderURI(change.path), toString: () => pathToFileURL(cwd).href };
}

/** Isolate the private service and keep every unexpected prompt or network side effect visible. */
async function officeFixture(t: any) {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "remote-office-status-")));
  stub.workspaceFolderFsPath = cwd;
  Object.assign(vscode.Uri, { file: folderURI, parse: (url: string) => ({ toString: () => url }) });
  Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, get: () => [{ uri: folderURI(cwd), name: "fixture", index: 0 }] });
  Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, value: true });
  const shown: string[] = [];
  Object.assign(vscode.window, {
    showInformationMessage: async (text: string) => { shown.push(text); return undefined; },
    showWarningMessage: async () => undefined,
    showErrorMessage: async (text: string) => { assert.fail(text); },
    showWorkspaceFolderPick: async () => { assert.fail("The invoking directory must not be replaced by a picker"); },
  });
  const context = { workspaceState: { get: (_key: string, fallback: unknown) => fallback, update: async () => assert.fail("status must not write bindings") }, secrets: { get: async () => undefined } } as any;
  const manager = { getResolvedUiLanguage: () => "zh-cn" } as any;
  const service = new RemoteWorkspaceService(context, manager);
  t.after(async () => { await service.close(); stub.workspaceFolderFsPath = undefined; await fs.rm(cwd, { recursive: true, force: true }); });
  return { service, state: service as any, cwd, shown };
}

/** Publishing carries each exact area's names only, redacts known secrets and sends an empty list after idle. */
test("remote publisher sends bounded name-only progress for the owning channel", async t => {
  const { state, cwd } = await officeFixture(t);
  let busy = true;
  state.account = { base: 'https://example.invalid/workspace/', token: 'PRIVATE_ACCOUNT_TOKEN', computer: { id: 'pc', credential: 'PRIVATE_MACHINE_SECRET' } };
  state.epoch = 'owner'; state.journal = { pending: () => [], get: () => undefined, flush: async () => {} };
  state.manager.listProviders = () => [];
  state.bindings = ['one', 'two'].map(conversationId => ({ cwd, workspacePath: 'file:///fixture', chatArea: 'parallel', conversationId, target: conversationId + ':initial', targetVersion: 1 }));
  const frames: any[] = [];
  state.socket = { readyState: 1, bufferedAmount: 0, send: (raw: string) => frames.push(JSON.parse(raw)), removeAllListeners() {}, on() {}, close() {} };
  t.mock.method(registry, 'remoteRuntime', (id: string) => ({ data: { cwd, conversationId: id, messages: [] }, remoteTarget: () => id + ':initial', remoteReady: () => true, remoteBusy: () => busy && id === 'one', remoteWaitingApproval: () => false, remoteToolNames: () => id === 'one' ? ['Read', 'PRIVATE_ACCOUNT_TOKEN', 'Bash /private'] : ['Edit'] }) as any);
  await state.publish();
  assert.deepEqual(frames.filter(frame => frame.type === 'workspace.status').map(frame => [frame.conversationId, frame.isRunning, frame.toolNames]), [['one', true, ['Read']], ['two', false, []]]);
  assert.doesNotMatch(JSON.stringify(frames), /PRIVATE_ACCOUNT_TOKEN|Bash \/private/);
  busy = false; frames.length = 0; await state.publish();
  assert.ok(frames.filter(frame => frame.type === 'workspace.status').every(frame => frame.toolNames.length === 0));
});

/** Actual result publication preserves exact-area call IDs while removing host-known credentials. */
test('remote result snapshots redact account, provider headers and custom image credentials', async t => {
  const { state, cwd } = await officeFixture(t);
  const imageEntry = await import('../../imageTools/entry');
  const secretValues = ['ACCOUNT_SECRET_X', 'MACHINE_SECRET_X', 'PROVIDER_SECRET_X', 'HEADER_SECRET_X', 'IMAGE_SECRET_X'];
  state.account = { token:secretValues[0], computer:{id:'pc',credential:secretValues[1]} };
  state.epoch='epoch';state.journal={pending:()=>[],flush:async()=>{}};
  state.manager.listProviders=()=>[{id:'fixture'}];
  state.manager.getProviderWithSecret=async()=>({apiKey:secretValues[2],customHeaders:[{key:'X-Custom-Auth',value:secretValues[3]}]});
  state.context.secrets.get=async()=>secretValues[4];
  t.mock.method(imageEntry,'getImageService',()=>({config:{read:async()=>({secretRef:'private-reference'})}}) as any);
  state.bindings=['one','two'].map(conversationId=>({cwd,workspacePath:'file:///fixture',chatArea:'parallel',conversationId,target:conversationId+':initial',targetVersion:1}));
  const frames:any[]=[];state.socket={readyState:1,bufferedAmount:0,send:(raw:string)=>frames.push(JSON.parse(raw)),removeAllListeners(){},on(){},close(){}};
  let completed=false;
  t.mock.method(registry,'remoteRuntime',(id:string)=>({data:{cwd,conversationId:id,messages:[{id:id+'-message',role:'assistant',pending:true,createdAt:1,segments:[{id:'same-call',kind:'tool',tool:{name:'Read',status:completed?'success':'running',...(completed?{resultText:secretValues.join(' ')+' visible-'+id}:{})}}]}]},remoteTarget:()=>id+':initial',remoteReady:()=>true,remoteBusy:()=>true,remoteWaitingApproval:()=>false}) as any);
  await state.publish();const initial=frames.filter(frame=>frame.type==='records.snapshot');
  completed=true;frames.length=0;await state.publish();
  const results=frames.filter(frame=>frame.type==='records.snapshot');assert.equal(results.length,2);
  for(const [index,frame] of results.entries()) {
    assert.equal(frame.records[0].id,initial[index].records[0].id);
    assert.equal(frame.records[0].toolStatus,'success');assert.match(frame.records[0].toolResult,new RegExp('visible-'+frame.conversationId));
  }
  for(const secret of secretValues)assert.equal(JSON.stringify(frames).includes(secret),false);
});

/** Final-reply mail evidence is redacted before journal persistence and again on replay without changing frontend status routing. */
test('run mail publishes bounded final prose without persisting known credentials', async t => {
  const {state,cwd}=await officeFixture(t);
  const token='PRIVATE_RUN_ACCOUNT_TOKEN';
  const longReply='完整结果段落。'.repeat(7000)+'\nEND_OF_COMPLETE_MAIL';
  state.account={base:'https://example.invalid/workspace/',token,computer:{id:'pc',credential:'PRIVATE_RUN_COMPUTER_SECRET'}};
  state.epoch='owner';state.manager.listProviders=()=>[];
  const entries=new Map<string,any>();
  state.journal={get:(id:string)=>entries.get(id),put:async(entry:any)=>{entries.set(entry.id,entry);},pending:()=>[...entries.values()],flush:async()=>{}};
  state.bindings=[{cwd,workspacePath:'file:///fixture',chatArea:'parallel',conversationId:'one',target:'one:initial',targetVersion:1}];
  const frames:any[]=[];state.socket={readyState:1,bufferedAmount:0,send:(raw:string)=>frames.push(JSON.parse(raw)),removeAllListeners(){},on(){},close(){}};
  let acknowledged=false;
  t.mock.method(registry,'remoteRuntime',()=>({data:{cwd,conversationId:'one',messages:[]},remoteTarget:()=> 'one:initial',remoteReady:()=>true,remoteBusy:()=>false,remoteWaitingApproval:()=>false,
    runCompletions:()=>acknowledged?[]:[{runId:'run-fixture-000001',target:'one:initial',status:'succeeded',occurredAt:Date.now(),result:token+' FINAL_REPLY\n'+longReply}],acknowledgeRun:()=>{acknowledged=true;}}) as any);
  await state.publish();
  assert.equal(entries.size,1);
  assert.match(entries.get('run-fixture-000001').result,/FINAL_REPLY/);
  assert.equal(JSON.stringify([...entries.values()]).includes(token),false);
  const sent=frames.find(frame=>frame.type==='run.ended');
  assert.match(sent.result,/FINAL_REPLY/);assert.equal(sent.prompt,undefined);
  assert.ok(sent.result.endsWith('END_OF_COMPLETE_MAIL'));
  assert.ok(entries.get(sent.runId).result.endsWith('END_OF_COMPLETE_MAIL'));
  assert.equal(sent.truncated,false);
  assert.ok(Buffer.byteLength(JSON.stringify(sent))<=256*1024);
  entries.get(sent.runId).result=token+' REPLAY_REPLY';frames.length=0;
  await state.publish();
  assert.equal(JSON.stringify(frames).includes(token),false);
  assert.match(frames.find(frame=>frame.type==='run.ended').result,/REPLAY_REPLY/);
});

/** Question forwarding validates the exact target and waits for the runtime's confirmed write, without duplicate sends. */
test('question answer frames acknowledge only after the owning runtime accepts them', async t => {
  const {state,cwd}=await officeFixture(t);let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});let calls=0;
  state.account={computer:{id:'pc'}};state.epoch='owner';state.generation=3;
  state.bindings=[{cwd,workspacePath:'file:///fixture',chatArea:'parallel',conversationId:'one',target:'one:initial',targetVersion:1}];
  const frames:any[]=[];state.socket={readyState:1,bufferedAmount:0,send:(raw:string)=>frames.push(JSON.parse(raw)),removeAllListeners(){},on(){},close(){}};
  t.mock.method(state,'publish',async()=>{});
  t.mock.method(registry,'remoteRuntime',()=>({data:{cwd},remoteTarget:()=> 'one:initial',remoteBusy:()=>false,answerRemoteQuestion:async()=>{calls++;await gate;}}) as any);
  const frame={type:'question.answer',requestId:'answer-fixture-0001',questionId:'question-fixture-0001',browserId:'browser',computerId:'pc',workspacePath:'file:///fixture',chatArea:'parallel',conversationId:'one',target:'one:initial',targetVersion:1,epoch:'owner',deadline:Date.now()+30000,selections:[{selected:[0]}]};
  const writing=state.answerQuestionFrame(frame,3);assert.equal(calls,1);assert.equal(frames.length,0);release();await writing;
  assert.equal(frames[0].code,'');await state.answerQuestionFrame(frame,3);assert.equal(calls,1);assert.equal(frames.length,2);
  await state.answerQuestionFrame({...frame,requestId:'answer-fixture-0002',target:'wrong'},3);assert.equal(frames.at(-1).code,'TARGET_UNAVAILABLE');assert.equal(calls,1);
});

/** Bound status is native, scoped and does not serialize account or machine credentials. */
test("remote office shows bound directory and connection without starting setup or network", async t => {
  const { service, state, cwd, shown } = await officeFixture(t);
  state.account = { base: "https://www.zhineng.dev/workspace/", userId: "user", token: "PRIVATE_ACCOUNT_TOKEN", expiresAt: Date.now() + 60000, computer: { id: "pc", name: "My computer", credential: "PRIVATE_MACHINE_SECRET", identityVersion: 1 } };
  state.bindings = [{ cwd, chatArea: "parallel", workspacePath: pathToFileURL(cwd).href, target: "bound:initial", conversationId: "bound", targetVersion: 1 }];
  state.socket = { readyState: 1, bufferedAmount: 0, send() {}, removeAllListeners() {}, on() {}, close() {} };
  state.epoch = "hello";
  t.mock.method(state, "setup", async () => assert.fail("bound status must not silently rebind"));
  await service.openOffice({ cwd, chatArea: "parallel", conversationId: "bound" });
  assert.equal(shown.length, 1);
  assert.ok(shown[0].includes("已绑定") && shown[0].includes("已连接") && shown[0].includes(cwd));
  assert.ok(shown[0].includes("请在本地恢复已绑定会话"));
  assert.doesNotMatch(shown[0], /PRIVATE_ACCOUNT_TOKEN|PRIVATE_MACHINE_SECRET/);
  state.conflicts.set(bindingScope(state.bindings[0]), {});
  await service.openOffice({ cwd, chatArea: "parallel", conversationId: "bound" });
  assert.ok(shown[1].includes("正在重新登记此目录"));
  assert.equal(state.account.base, "https://www.zhineng.dev/workspace/", "Simplified Chinese must not silently migrate an existing binding");
});

/** The global file picker is a sibling of binding management; opening it has no storage side effects. */
test('bound and unbound office status open file settings directly without changing bindings',async t=>{
  const {service,state,cwd}=await officeFixture(t);
  const entry=require('../../cloudStorage/entry') as typeof import('../../cloudStorage/entry');
  const files='文件助手（全局）',manage=remoteOfficeLabels('zh-cn').manage;
  const account=state.account={base:'https://www.zhineng.dev/workspace/',expiresAt:Date.now()+60000,computer:{id:'pc',name:'Office'}};
  let opened=0;
  t.mock.method(state,'manage',async()=>assert.fail('must not open nested binding menu'));
  t.mock.method(state,'setup',async()=>assert.fail('must not bind'));
  t.mock.method(entry,'fileAssistantAuthorization',()=>({fileAssistantSnapshot:async()=>({
    revision:1,enabled:false,profiles:[{id:'fixture',name:'Offline',kind:'aws-s3',region:'us-east-1',maskedBucket:'st…'}]
  })}) as any);
  t.mock.method(vscode.window,'showInformationMessage',async (_:string,_options:unknown,...actions:string[])=>{
    assert.ok(actions.includes(manage));assert.equal(actions[actions.indexOf(manage)+1],files);
    assert.equal(actions.filter(a=>a===files).length,1);return files;
  });
  const ui=state.nativePrompts();
  ui.showQuickPick=async (_items:unknown[],options:{title:string})=>{assert.equal(options.title,files+' · 已关闭');opened++;};
  for (const chatArea of ['main','parallel'] as const) {
    const conversationId=chatArea==='main'?'main':'parallel-fixture';
    state.bindings=[{workspacePath:pathToFileURL(cwd).href,cwd,chatArea,conversationId,target:conversationId+':initial',targetVersion:1,directoryBinding:true}];
    await service.openOffice({cwd,chatArea,conversationId},ui);
  }
  state.bindings=[];await service.openOffice({cwd,chatArea:'main'},ui);
  assert.equal(opened,3);assert.equal(state.account,account);
});

/** Account QR issuance does not depend on an open folder, a registered chat, a matching target, or a WebSocket. */
test('logged-in desktop offers account QR on stale targets, unbound folders and empty windows', async t => {
  const {service,state,cwd} = await officeFixture(t);
  const binding = {workspacePath:pathToFileURL(cwd).href,cwd,chatArea:'parallel',conversationId:'one',target:'one:original',targetVersion:2,directoryBinding:true};
  const account=state.account = {base:'https://www.zhineng.dev/workspace/',expiresAt:Date.now()+60000,computer:{id:'pc',name:'Office'}};
  state.bindings = [binding]; state.epoch = ''; state.socket=undefined;
  t.mock.method(state,'bindingRuntime',()=>undefined);
  t.mock.method(state,'setup',async()=>assert.fail('Account sign-in must never bind a directory'));
  let calls=0, valid: (()=>boolean)|undefined;
  const pairing=require('../pairLogin') as typeof import('../pairLogin');
  t.mock.method(pairing,'showPairLogin',async(...[a,hint,route,_lang,current]:Parameters<typeof pairing.showPairLogin>)=>{assert.equal(a,account);assert.equal(route,'global');assert.equal(current(),true);valid=current;assert.equal(hint?.workspacePath,calls===0?binding.workspacePath:undefined);calls++;});
  t.mock.method(vscode.window,'showInformationMessage',async (_:string,_options:unknown,...actions:string[])=>{assert.ok(actions.includes('手机扫码登录'));return '手机扫码登录';});
  await service.openOffice({cwd,chatArea:'parallel',conversationId:'one'});
  state.bindings=[];
  await service.openOffice({cwd,chatArea:'main'});
  Object.defineProperty(vscode.workspace,'workspaceFolders',{configurable:true,get:()=>[]});
  await service.openOffice({cwd:'',chatArea:'main'});
  assert.equal(calls,3); state.account=undefined; assert.equal(valid?.(),false);
});

/** Neither an unauthenticated nor an expired desktop may offer an immediately usable login QR. */
test('missing or expired desktop login goes through authentication before showing QR',async t=>{
  const {service,state,cwd}=await officeFixture(t);
  const auth=t.mock.method(state,'loginAccount',async()=>undefined);
  t.mock.method(state,'pairAccount',async()=>assert.fail('No valid desktop account'));
  await service.openOffice({cwd});state.account={expiresAt:0};await service.openOffice({cwd});
  assert.equal(auth.mock.callCount(),2);
});

/** Simultaneous left/right clicks cannot open competing login and binding dialogs. */
test("remote office coalesces clicks while binding UI is open", async t => {
  const { service, state, cwd } = await officeFixture(t);
  let finish!: () => void;
  let calls = 0;
  t.mock.method(state, "showOffice", async () => { calls++; await new Promise<void>(resolve => { finish = resolve; }); });
  const first = service.openOffice({ cwd });
  await assert.rejects(service.openOffice({ cwd, conversationId: "other" }), /REMOTE_OFFICE_BUSY/);
  assert.equal(calls, 1);
  finish(); await first;
  const third = service.openOffice({ cwd });
  assert.notEqual(third, first); finish(); await third;
});

/** The left toolbar never replaces the saved target merely because another conversation is focused. */
test("remote office setup binds the exact invoking conversation after confirmation", async t => {
  const { state, cwd } = await officeFixture(t);
  const active = { data: { cwd, conversationId: "invoking" }, remoteTarget: () => "invoking:initial" };
  t.mock.method(registry, "remoteRuntime", (id: string) => id === "invoking" ? active as any : undefined);
  state.account = { expiresAt: Date.now() + 60000 };
  Object.assign(vscode.window, { showWarningMessage: async (_text: string, _options: unknown, confirm: string) => confirm, showInformationMessage: async () => undefined });
  const saved: any[] = [];
  t.mock.method(state, "ensure", async (binding: any, confirmed: boolean) => { saved.push({ ...binding, confirmed }); });
  t.mock.method(state, "saveBindings", async () => {});
  t.mock.method(state, "start", async () => {});
  await state.setup({ cwd, conversationId: "invoking" });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].conversationId, "invoking");
  assert.equal(saved[0].cwd, await fs.realpath(cwd));
  assert.equal(saved[0].confirmed, true);
});

/** New and restored directory bindings receive stable private signing generations without a preview dialog. */
test('directory preview provisioning preserves existing indexes and isolates untrusted or legacy grants', async t => {
  const {state, cwd} = await officeFixture(t);
  state.account = {base:'https://example.invalid/workspace/', userId:'user', expiresAt:Date.now()+60000, computer:{id:'pc'}};
  const main = {cwd,workspacePath:pathToFileURL(cwd).href,chatArea:'main',conversationId:'main',target:'main:1',targetVersion:1,directoryBinding:true};
  const parallel = {...main,chatArea:'parallel',conversationId:'parallel',target:'parallel:1'};
  const legacy = {...main,directoryBinding:false};
  const old = {...main,workspacePath:'file:///old',artifactOptIn:'already-signed'};
  const keys = new Map([['artifact.key.already-signed','original-secret']]);
  state.context.secrets = {get:async(k:string)=>keys.get(k),store:async(k:string,v:string)=>{keys.set(k,v);}};
  const saves = t.mock.method(state,'saveBindings',async()=>{});
  state.bindings = [main,parallel,old,legacy];
  Object.defineProperty(vscode.workspace,'isTrusted',{configurable:true,value:false});
  await state.provisionArtifactGrants(); assert.equal(keys.size,1); assert.equal(saves.mock.callCount(),0);
  Object.defineProperty(vscode.workspace,'isTrusted',{configurable:true,value:true});
  await state.provisionArtifactGrants(); await state.provisionArtifactGrants();
  const [a,b,c,d] = state.bindings;
  assert.ok(keys.get('artifact.key.'+a.artifactOptIn)); assert.equal(a.artifactOptIn,b.artifactOptIn);
  assert.notEqual(state.artifactScope(a),state.artifactScope(b)); assert.equal(c.artifactOptIn,'already-signed');
  assert.equal(d.artifactOptIn,undefined); assert.equal(keys.size,2); assert.equal(saves.mock.callCount(),1);
});

/** Read-only status does not enable remote access in an untrusted workspace. */
test("remote office binding respects untrusted workspaces and cancellation", async t => {
  const { state, cwd } = await officeFixture(t);
  let warnings = 0;
  Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, value: false });
  Object.assign(vscode.window, { showWarningMessage: async () => { warnings++; return undefined; }, showInputBox: async () => assert.fail("Untrusted workspace must not ask for credentials") });
  await state.setup({ cwd });
  assert.equal(warnings, 1);
});

/** Every status label stays localized without echoing internal protocol identifiers as UI copy. */
test("remote office host dialog has complete labels in all seven languages", () => {
  const keys = Object.keys(remoteOfficeLabels("en"));
  for (const language of ["en", "zh-cn", "zh-tw", "ja", "ko", "fr", "de"]) {
    const labels = remoteOfficeLabels(language);
    assert.deepEqual(Object.keys(labels), keys);
    assert.ok(Object.values(labels).every(value => typeof value === "string" && value.length > 0));
  }
  assert.equal(remoteOfficeLabels("zh-cn").title, "远程办公");
  assert.equal(remoteOfficeLabels("zh-tw").title, "遠端辦公");
});

/** An unrelated folder cannot be selected by a stale chat directory context. */
test("remote office rejects an invoking directory outside the current workspace", async t => {
  const { service, state } = await officeFixture(t);
  const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "remote-office-outside-")));
  t.after(async () => { await fs.rm(outside, { recursive: true, force: true }); });
  let warnings = 0;
  Object.assign(vscode.window, { showWarningMessage: async () => { warnings++; return undefined; } });
  t.mock.method(state, "setup", async () => assert.fail("Outside directory must not start setup"));
  await service.openOffice({ cwd: outside });
  assert.equal(warnings, 1);
});

/** Cancelling an explicit target replacement leaves the existing directory receiver untouched. */
test("remote office rebinding requires a second explicit target confirmation", async t => {
  const { state, cwd } = await officeFixture(t);
  state.account = { expiresAt: Date.now() + 60000 };
  const previous = { cwd, chatArea: "parallel", workspacePath: pathToFileURL(cwd).href, target: "old:initial", conversationId: "new", targetVersion: 1 };
  state.bindings = [previous];
  t.mock.method(registry, "remoteRuntime", () => ({ data: { cwd, conversationId: "new" }, remoteTarget: () => "new:initial" }) as any);
  let prompts = 0;
  Object.assign(vscode.window, { showWarningMessage: async (_text: string, _options: unknown, confirm: string) => ++prompts === 1 ? confirm : undefined });
  t.mock.method(state, "ensure", async () => assert.fail("Cancelled replacement must not register a target"));
  await state.setup({ cwd, conversationId: "new" });
  assert.equal(prompts, 2);
  assert.equal(state.bindings[0], previous);
});

/** The complete chat binding flow runs without touching any VS Code-native input/message UI. */
test("chat binding performs login, computer creation and confirmation entirely through modal prompts", async t => {
  const { service, state, cwd } = await officeFixture(t);
  const { ChatOfficePrompts } = require("../officeDialog") as typeof import("../officeDialog");
  const client = require("../client") as typeof import("../client");
  const values = new Map<string, unknown>();
  state.context = {
    ...state.context,
    globalState: { get: (_key: string, fallback: unknown) => fallback, update: async () => {} },
    workspaceState: { get: (_key: string, fallback: unknown) => fallback, update: async (key: string, value: unknown) => { values.set(key,value); } },
    secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} }
  };
  for (const method of ["showInputBox","showQuickPick","showWarningMessage","showInformationMessage","showErrorMessage","showWorkspaceFolderPick"]) {
    vscode.window[method] = () => assert.fail("Native UI invoked: " + method);
  }
  const routes: string[] = [];
  const bases: string[] = [];
  t.mock.method(client,"remoteRequest",async (base: string, route: string) => {
    bases.push(base);
    routes.push(route);
    if (route === "auth/login") return { userId:"user",token:"PRIVATE_ACCOUNT",expiresAt:Date.now()+60000 };
    if (route === "computers") {
      if (routes.filter(value=>value === "computers").length === 1) return {items:[]};
      return {id:"computer",name:"My computer",credential:"PRIVATE_COMPUTER",identityVersion:1};
    }
    if (route === "workspaces/ensure") return {ok:true};
    assert.fail(route);
  });
  t.mock.method(registry,"remoteRuntime",()=>({data:{cwd,conversationId:"owned"},remoteTarget:()=>"owned:initial"}) as any);
  t.mock.method(state,"start",async()=>{});
  const outgoing: any[] = [];
  const ui = new ChatOfficePrompts("synthetic-session-123",{context:{cwd},current:()=>true,post:message=>{
    outgoing.push(message);
    if (message.type !== "remoteOffice/prompt") return;
    const step=message.prompt;
    queueMicrotask(()=>{
      if (step.kind === "input" && step.fields?.length === 3) {
        assert.equal(step.fields[0].key, "route");
        assert.equal(step.fields[0].value, "cn");
        ui.reply(message.promptId,{fields:{route:step.fields[0].value,email:"test@example.com",password:"SYNTHETIC_PASSWORD"}});
      }
      else if (step.actions?.some((a:any)=>a.label==='绑定当前目录')) ui.reply(message.promptId,{action:step.actions.find((a:any)=>a.label==='绑定当前目录')!.id});
      else if (step.kind === "input") ui.reply(message.promptId,{fields:{value:"My computer"}});
      else ui.reply(message.promptId,{action:step.options?.[0]?.id || step.actions?.[0]?.id || "dismiss"});
    });
  }});
  await service.openOffice({cwd,conversationId:"owned"},ui);
  ui.cancel();
  assert.deepEqual(routes,["auth/login","computers","computers","workspaces/ensure"]);
  assert.ok(bases.every(base => base === "https://work.hlwidc.com/workspace/"));
  assert.equal(state.bindings[0].conversationId,"owned");
  assert.ok(values.has("remoteWorkspace.bindings.v1"));
  assert.doesNotMatch(JSON.stringify(outgoing),/SYNTHETIC_PASSWORD|PRIVATE_ACCOUNT|PRIVATE_COMPUTER/);
});

const routeURL=(require('../routes') as typeof import('../routes')).remoteRouteURL;
const digestOf=(...parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/** Simulate a pre-upgrade workspace with only the original route-specific key and grant. */
async function routeFixture(t:import('node:test').TestContext,original:'global'|'cn'='global') {
  const f=await officeFixture(t),{state,cwd}=f;
  const storage:Record<string,any[]>={},vault=new Map<string,string>();
  state.context={...state.context,storageUri:{fsPath:cwd},globalStorageUri:{fsPath:path.join(cwd,'host')},
    workspaceState:{get:()=>structuredClone(storage),update:async(_key:string,all:typeof storage)=>Object.assign(storage,structuredClone(all))},
    globalState:{get:()=>undefined,update:async()=>{}},
    secrets:{get:async(k:string)=>vault.get(k),store:async(k:string,v:string)=>{vault.set(k,v);}}};
  const account={base:routeURL(original),userId:'user',expiresAt:Date.now()+60000,token:'test-only',
    computer:{id:'pc',identityVersion:2,name:'Desktop',credential:'synthetic'}};
  const from=digestOf(account.base,account.userId,account.computer.id);
  const main={cwd,workspacePath:pathToFileURL(cwd).href,directoryBinding:true,chatArea:'main' as const,conversationId:'main',
    target:'main:original',sessionId:'sid',targetVersion:4,queueGrant:'existing-main',artifactOptIn:'fixture'};
  const parallel={...main,chatArea:'parallel' as const,conversationId:'left',target:'left:original',targetVersion:1,queueGrant:'existing-left'};
  storage[from]=[parallel,main];
  const grant=digestOf(account.base,account.userId,account.computer.id,account.computer.identityVersion,main.queueGrant,bindingScope(main),main.target,4);
  const runtime={data:{cwd,conversationId:'main',cliSessionId:'sid',messages:[]},remoteTarget:()=>main.target,
    remoteQueueReady:()=>true,remotePreparing:()=>false,remoteWaitingApproval:()=>false,remoteBusy:()=>false,remoteReady:()=>true};
  t.mock.method(state,'bindingRuntime',(b:any)=>b.chatArea==='main'?runtime:undefined);
  const client=require('../client') as typeof import('../client');
  const ensure:Array<{area:string;version:number;confirmed:boolean}>=[], sockets:string[]=[];
  const remote=t.mock.method(client,'remoteRequest',async(base:string,api:string,body:any,a:any):Promise<unknown>=>{
    if (api==='computers') {assert.ok(!a.computer);return {items:[{id:'pc',identityVersion:2}]};}
    assert.equal(api,'workspaces/ensure');assert.equal(base,state.account.base);
    ensure.push({area:body.chatArea,version:body.targetVersion,confirmed:body.confirmed});
    if (body.chatArea==='main' && body.targetVersion!==4) throw Error('STALE_TARGET');
    return {ok:true};
  });
  t.mock.method(state,'connect',()=>sockets.push(state.account.base));
  t.mock.method(state,'provisionArtifactGrants',async()=>{});
  const ui={assertActive(){},showQuickPick:async(items:any[])=>items[1],showWarningMessage:async()=>assert.fail('unexpected warning')};
  const login=async(base:string)=>{vault.set(state.accountKey(),JSON.stringify({...account,base}));await state.initialize();};
  return {...f,storage,account,grant,main,parallel,from,login,runtime,ensure,sockets,ui,remote,vault};
}

/** A chat toolbar confirmation must reuse the exact area's original identity even when a sibling came first. */
for (const source of ['global','cn'] as const) test(`v1 ${source}: opposite route login, rebind, switch back and reload keep original grants`,async t=>{
  const {state,cwd,login,main,parallel,grant,from,account,sockets,ensure,ui,storage,runtime}=await routeFixture(t,source);
  const dest=routeURL(source==='global'?'cn':'global');
  await login(dest);
  assert.deepEqual(sockets,[dest]);assert.equal(state.activeQueueBinding(runtime),grant);
  assert.equal(state.accountScope(state.bindings[1]),from);
  const {chatSessionState}=await import('../../chatRuntime/chatSession');
  const {cwd:oldCwd,reportedCwd,sessionId,remoteTargetEpoch}=chatSessionState;
  Object.assign(chatSessionState,{cwd,reportedCwd:cwd,sessionId:main.sessionId,remoteTargetEpoch:'original'});
  t.after(()=>{Object.assign(chatSessionState,{cwd:oldCwd,reportedCwd,sessionId,remoteTargetEpoch});});
  await state.setup({cwd,chatArea:'main'},{assertActive(){},showWarningMessage:async(_:string,_o:unknown,yes:string)=>yes,showInformationMessage:async()=>{}});
  assert.deepEqual(ensure.filter(r=>r.confirmed),[{area:'main',version:4,confirmed:true}]);
  assert.equal(state.activeQueueBinding(runtime),grant);assert.equal(state.bindings.length,2);
  assert.equal(state.bindings.find((b:any)=>b.chatArea==='parallel').queueGrant,parallel.queueGrant);
  const shared=state.accountScope();assert.ok(storage[shared]);assert.notEqual(shared,from);
  await state.switchRoute(state.account,ui,'zh-cn');assert.equal(state.account.base,account.base);
  assert.equal(state.accountScope(),shared);assert.equal(state.activeQueueBinding(runtime),grant);
  state.disconnect();await state.initialize();assert.equal(state.account.base,account.base);
  assert.equal(state.activeQueueBinding(runtime),grant);assert.ok(ensure.every(e=>e.version===(e.area==='main'?4:1)));
  state.bindings=[];await state.saveBindings();await state.restoreBindings();assert.deepEqual(state.bindings,[]);
});

test('queued v1 work stays paused on switch, uses only the new socket ACK and never replays a written task',async t=>{
  const {state,account,grant,login,runtime,main,cwd,ui}=await routeFixture(t);
  const {ChatQueue}=await import('../../chatQueue/queue');
  const id={workspaceId:'workspace',conversationId:'main',generation:'one'};
  const root=path.join(cwd,'queue'),current=()=>true;
  const remote={owner:{binding:grant,account:digestOf(account.base,account.userId),fingerprint:digestOf('sample')},current};
  const q=await ChatQueue.open(root,id,{isCurrent:current,canWrite:current,canDispatchRemote:current});
  const cmd=(await q.submit('first','fixture A',false,[],remote)).dispatch!;
  await q.write(cmd,()=>({runId:cmd.executionId}));await q.submit('waiting','fixture B',false,[],remote);
  await q.submit('local','fixture C');await q.close();
  await login(account.base);
  const auth=state.queueAuthority;
  const restored=await ChatQueue.open(root,id,{isCurrent:current,canWrite:current,
    canDispatchRemote:o=>auth.allowed(runtime,o.binding),confirmRemote:b=>auth.confirm(runtime,b)});
  t.after(()=>restored.close());
  const before=restored.snapshot();assert.equal(before.pausedReason,'unknown');assert.equal(restored.nextResult(grant)?.status,'unknown');
  const route={workspacePath:main.workspacePath,computerId:'pc',chatArea:'main',conversationId:'main',target:main.target,targetVersion:4,epoch:'old'};
  const online=(epoch:string)=>{state.epoch=epoch;state.unifiedQueue=true;state.socket={readyState:1,removeAllListeners(){},on(){},close(){},send(){}};};
  online('old');const requestId=auth.probe({runtime,binding:grant,route});auth.registered({...route,requestId});assert.ok(auth.allowed(runtime,grant));
  await state.switchRoute(state.account,ui,'zh-cn');assert.equal(state.account.base,routeURL('cn'));
  assert.deepEqual(restored.snapshot(),before);assert.equal(await restored.claim(),undefined);
  online('new');auth.registered({...route,requestId});assert.ok(!auth.allowed(runtime,grant));
  const next={...route,epoch:'new'};
  const binding=state.activeQueueBinding(runtime);assert.equal(binding,grant);
  auth.registered({...next,requestId:auth.probe({runtime,binding,route:next})});assert.ok(auth.allowed(runtime,grant));
  assert.equal(await restored.claim(),undefined);
  await restored.resume(restored.version,cmd.executionId);assert.equal((await restored.claim())?.text,'fixture B');
  assert.equal(restored.nextResult(grant)?.status,'unknown');state.disconnect();
});

test('new grants survive either official route but not an account, computer, version, target or custom host change',async t=>{
  const {state,account,main,storage,from}=await routeFixture(t);
  state.account=account;const grant=state.queueBinding(account,main);
  assert.equal(grant,state.queueBinding({...account,base:routeURL('cn')},main));
  for(const row of [{...account,base:'https://other.invalid/workspace/'},{...account,userId:'other'},
    {...account,computer:{...account.computer,id:'another'}},{...account,computer:{...account.computer,identityVersion:3}}]) {
    assert.notEqual(state.queueBinding(row,main),grant);
    if(row.computer.identityVersion===2)assert.deepEqual(state.savedBindings(row,storage),[]);
  }
  for (const patch of [{targetVersion:5},{target:'main:replacement'},{queueGrant:'new'},{conversationId:'another'}]) {
    assert.notEqual(state.queueBinding(account,{...main,...patch}),grant);
  }
  storage[digestOf(routeURL('cn'),account.userId,account.computer.id)]=[{...main,targetVersion:1,queueGrant:'obsolete'}];
  await state.restoreBindings();assert.equal(state.bindings.length,2);assert.equal(state.accountScope(state.bindings.find((b:any)=>b.chatArea==='main')),from);
});

for(const failure of ['cancel','busy','offline','wrong-device','changed','forged'] as const) test(`route switch loses no live connection on ${failure}`,async t=>{
  const {state,login,account,runtime,ui,remote,vault,sockets}=await routeFixture(t);
  await login(account.base);const original=state.account, saved=vault.get(state.accountKey());
  const close=t.mock.fn();state.socket={readyState:1,removeAllListeners(){},on(){},close,send(){}};state.epoch='initial';
  const picker={...ui,showWarningMessage:async()=>{},showQuickPick:async(items:any[])=>failure==='cancel'?undefined:failure==='forged'?{route:'other'}:items[1]};
  if(failure==='busy')runtime.remoteBusy=()=>true;
  remote.mock.mockImplementation(async()=>{
    if(failure==='offline')throw Error('REMOTE_TRANSPORT_ERROR');
    if(failure==='changed')state.generation++;
    return {items:[{id:'pc',identityVersion:failure==='wrong-device'?3:2}]};
  });
  const action=state.switchRoute(original,picker,'zh-cn');
  if(failure==='busy'||failure==='cancel')assert.equal(await action,false);
  else await assert.rejects(action,/REMOTE_TRANSPORT_ERROR|COMPUTER_AUTH_REQUIRED|REMOTE_OFFICE_CANCELLED|INVALID_REMOTE_ROUTE/);
  assert.equal(state.account,original);assert.equal(vault.get(state.accountKey()),saved);assert.equal(close.mock.callCount(),0);
  assert.deepEqual(sockets,[account.base]);state.disconnect();
});

test('route rollback keeps the original stored login after a rejected registration',async t=>{
  const {state,account,login,ui,remote,vault,sockets,grant,runtime}=await routeFixture(t);
  await login(account.base);
  const stored=vault.get(state.accountKey());
  remote.mock.mockImplementation(async(base:string,route:string)=>{
    if (route==='computers') return {items:[{id:'pc',identityVersion:2}]};
    if (base!==account.base) throw Error('UNAUTHORIZED');
    return {ok:true};
  });
  await assert.rejects(state.switchRoute(state.account,ui,'zh-cn'),/UNAUTHORIZED/);
  assert.equal(state.account.base,account.base);assert.equal(vault.get(state.accountKey()),stored);
  assert.equal(state.activeQueueBinding(runtime),grant);assert.deepEqual(sockets,[account.base,account.base]);
});

test('a stale parallel grant cannot block the valid main queue or re-register through a sibling',async t=>{
  const {state,login,remote,runtime,account,grant,sockets,main}=await routeFixture(t);
  remote.mock.mockImplementation(async(_base:string,route:string,body:any)=>{
    assert.equal(route,'workspaces/ensure');if(body.chatArea==='parallel')throw Error('STALE_TARGET');return {ok:true};
  });
  await login(account.base);
  assert.equal(state.activeQueueBinding(runtime),grant);assert.deepEqual(sockets,[account.base]);
  assert.deepEqual(state.bindings.map((b:any)=>b.chatArea),['main']);assert.equal(state.inactiveBindings.length,1);
  await assert.rejects(state.registerArea(main,'parallel',runtime,()=>true,true),/STALE_TARGET/);
  await state.saveBindings();assert.equal(state.context.workspaceState.get()[state.accountScope()].length,2);
});

test('conflicting same-version targets use the controller match, never the first route',async t=>{
  const {state,storage,main,account,remote,login,grant,runtime}=await routeFixture(t);
  storage[digestOf(routeURL('cn'),account.userId,account.computer.id)]=[{...main,target:'main:not-live',queueGrant:'wrong'}];
  const registered:string[]=[];
  remote.mock.mockImplementation(async(_base:string,route:string,body:any)=>{
    if(route==='workspaces')return {items:[{...main,computerId:'different'}],nextAfter:'page-2'};
    if(route==='workspaces?after=page-2')return {items:[{...main,computerId:'pc'}]};
    assert.equal(route,'workspaces/ensure');registered.push(body.target);return {ok:true};
  });
  await login(routeURL('cn'));
  assert.deepEqual(registered.sort(),['left:original','main:original']);assert.equal(state.activeQueueBinding(runtime),grant);
});

test('explicit repair of a missing binding uses the exact server version, never another machine or area',async t=>{
  const {state,cwd,account,remote,main,parallel,from,storage}=await routeFixture(t);
  const {chatSessionState}=await import('../../chatRuntime/chatSession');
  const {cwd:oldCwd,reportedCwd,sessionId,remoteTargetEpoch}=chatSessionState;
  t.after(()=>{Object.assign(chatSessionState,{cwd:oldCwd,reportedCwd,sessionId,remoteTargetEpoch});});
  Object.assign(chatSessionState,{cwd,reportedCwd:cwd,sessionId:main.sessionId,remoteTargetEpoch:'original'});
  state.account=account;delete storage[from];const versions:number[]=[];
  remote.mock.mockImplementation(async(_base:string,route:string,body:any)=>{
    if(route==='workspaces')return {items:[{...main,computerId:'other',targetVersion:8},{...parallel,computerId:'pc'}, {...main,computerId:'pc'}]};
    assert.equal(route,'workspaces/ensure');versions.push(body.targetVersion);
    if(body.targetVersion<4)throw Error('STALE_TARGET');return {ok:true};
  });
  await state.setup({cwd,chatArea:'main'},{assertActive(){},showWarningMessage:async(_:string,_o:unknown,yes:string)=>yes,showInformationMessage:async()=>{}});
  assert.deepEqual(versions,[1,4,4]);assert.equal(state.bindings[0].targetVersion,4);
  assert.notEqual(state.bindings[0].queueGrant,main.queueGrant);
});

/** A live main chat inside a real child retains its existing grant across status, selection and dispatch. */
test('remote main stays bound to the VS Code root after cd without redirecting independent conversations', async t => {
  const { state, cwd } = await officeFixture(t);
  const { mainRemoteRuntime } = await import('../mainRuntime');
  const { chatSessionState } = await import('../../chatRuntime/chatSession');
  const { routes } = await import('../../chatRuntime/routeState');
  const lifecycle = await import('../../chatRuntime/cliLifecycle');
  const child = path.join(cwd, 'extension'); await fs.mkdir(child);
  const saved = { ...chatSessionState }, oldRoute = { ...routes.normal, process:routes.normal.process, adapter:routes.normal.adapter };
  t.after(() => { Object.assign(chatSessionState, saved); Object.assign(routes.normal, oldRoute); });
  Object.assign(chatSessionState, { cwd:child, sessionId:'main-session', remoteTargetEpoch:'grant', messages:[] });
  Object.assign(routes.normal, { process:{isRunning:()=>true,getCwd:()=>cwd}, adapter:{}, busy:false });
  t.mock.method(lifecycle,'ensureChatCliStarted',async()=>assert.fail('Selecting a live chat must not restart it'));
  const workspacePath=pathToFileURL(cwd).href;
  const binding={cwd,workspacePath,chatArea:'main',conversationId:'main',sessionId:'main-session',directoryBinding:true,target:'main:grant',targetVersion:3};
  state.account={base:'https://example.invalid/workspace/',computer:{id:'pc',credential:'fixture-only'},token:'fixture-account'};
  state.epoch='owner';state.generation=1;state.manager.listProviders=()=>[];state.bindings=[binding];
  const frames:any[]=[]; const journal=new Map<string,any>();
  state.journal={pending:()=>[],get:(id:string)=>journal.get(id),put:async(v:any)=>{journal.set(v.id,v);},claim:async()=>true,flush:async()=>{}};
  t.mock.method(state,'send',(v:unknown)=>{frames.push(v);});
  t.mock.method(state,'ensure',async(v:any)=>{assert.deepEqual(v,binding);});
  t.mock.method(state,'saveBindings',async()=>{});
  await state.publish();assert.ok(frames.some(v=>v.type==='workspace.status' && v.ready && v.workspacePath===workspacePath));
  assert.ok(frames.some(v=>v.type==='records.snapshot' && v.workspacePath===workspacePath));
  const request={requestId:'scope-select-fixture-001',browserId:'viewer',computerId:'pc',workspacePath,chatArea:'main',epoch:'owner',deadline:Date.now()+30000};
  await state.selectChat(request,1);assert.equal(frames.at(-1).type,'chat.selected');assert.equal(frames.at(-1).code,undefined);assert.equal(frames.at(-1).targetVersion,3);
  assert.equal(state.bindings[0],binding,'Selecting the exact same target must not invalidate an open pairing dialog');
  let deliveries=0; let recheck:(()=>boolean)|undefined;
  t.mock.method(mainRemoteRuntime,'sendRemote',async(_text:string,_id:string,guard?:()=>boolean)=>{assert.ok(guard?.());recheck=guard;deliveries++;});
  const task={...request,commandId:'scope-command-fixture-001',target:binding.target,targetVersion:3,conversationId:'main',prompt:'fixture'};
  await state.dispatch(task,1);assert.equal(deliveries,1);
  chatSessionState.cwd=path.dirname(cwd);assert.equal(recheck?.(),false);
  frames.length=0;await state.publish();assert.ok(frames.some(v=>v.type==='workspace.status' && !v.ready));assert.ok(!frames.some(v=>v.type==='records.snapshot'));
  await state.selectChat({...request,requestId:'scope-select-fixture-002'},1);assert.equal(frames.at(-1).code,'TARGET_UNAVAILABLE');
  await state.dispatch({...task,commandId:'scope-command-fixture-002'},1);assert.equal(deliveries,1);
});

/** Reject a stale turn at the moment of cancellation, while leaving the other area untouched. */
test('remote stop only acts on the latest exact turn in its bound runtime', async t => {
  const { state, cwd } = await officeFixture(t);
  const workspacePath = pathToFileURL(cwd).href;
  const base = { cwd, workspacePath, targetVersion: 1, directoryBinding: true };
  state.bindings = [{ ...base, chatArea: 'parallel', conversationId: 'left', target: 'left:initial' }];
  state.epoch = 'owner'; state.generation = 1; state.account = { computer: { id: 'pc' } };
  const frames: any[] = [];
  t.mock.method(state, 'send', (frame: unknown) => frames.push(frame));
  t.mock.method(state, 'publish', async () => {});
  let runId = 'parallel-stop-turn-01', calls = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const owned = {
    data: { cwd }, remoteTarget: () => 'left:initial', remoteRunID: () => runId,
    async stopRemote(current: () => boolean) {
      await gate;
      if (!current()) throw new Error('STALE_TARGET');
      calls++; runId = '';
    },
  };
  t.mock.method(registry, 'remoteRuntime', (id: string) => id === 'left' ? owned as any : undefined);
  const request = { computerId: 'pc', workspacePath, chatArea: 'parallel', conversationId: 'left',
    target: 'left:initial', targetVersion: 1, runId, epoch: 'owner', deadline: Date.now() + 30000,
    requestId: 'stop-fixture-001', browserId: 'viewer' };
  const pending = state.stopFrame(request, 1);
  runId = 'parallel-stop-turn-02'; release(); await pending;
  assert.equal(calls, 0); assert.equal(frames.at(-1).code, 'STALE_TARGET');
  await state.stopFrame({ ...request, chatArea: 'main', conversationId: 'main', runId }, 1);
  assert.equal(calls, 0); assert.equal(frames.at(-1).code, 'STALE_TARGET');
  await state.stopFrame({ ...request, requestId: 'stop-fixture-002', runId }, 1);
  assert.equal(calls, 1); assert.equal(frames.at(-1).type, 'task.stopAck'); assert.equal(frames.at(-1).code, '');
});

/** A prior result and an equivalent binding refresh must not reject the next authorized main message. */
test('main dispatch preserves prior provenance across binding refresh', async t => {
  const { state, cwd } = await officeFixture(t);
  const workspacePath = pathToFileURL(cwd).href;
  const binding = { cwd, workspacePath, chatArea:'main', conversationId:'main', target:'main:current', targetVersion:2 };
  state.bindings = [binding]; state.epoch = 'owner'; state.generation = 1;
  state.account = { computer:{ id:'pc' } };
  const previous = { id:'previous-command-fixture', path:workspacePath, chatArea:'main', conversationId:'main', target:'main:old', targetVersion:1, status:'succeeded', seq:3 };
  const entries = new Map([[previous.id,previous]]);
  let sent = 0;
  const owned = {
    data: { cwd }, remoteTarget: () => binding.target, remoteReady: () => true, remoteRunID: () => '',
    previousRemoteCommand: () => previous.id, acknowledgeRemote(id: string) { assert.equal(id, previous.id); },
    async sendRemote(_text: string, _id: string, guard: () => boolean) { assert.ok(guard()); sent++; },
  };
  t.mock.method(state,'bindingRuntime',() => owned);
  t.mock.method(state,'send',() => {});
  t.mock.method(state,'publish',async () => { state.bindings = [{ ...binding }]; });
  state.journal = { get:(id: string) => entries.get(id), claim:async () => true, put:async (entry: typeof previous) => { entries.set(entry.id, entry); }, flush:async () => {} };
  const commandId = 'new-main-command-fixture';
  await state.dispatch({ ...binding, commandId, computerId:'pc', prompt:'fixture', epoch:'owner', deadline:Date.now()+30000 },1);
  assert.equal(sent,1);
  assert.equal(entries.get(commandId)?.status,'running');
  assert.deepEqual(entries.get(previous.id),previous);
});

/** One directory authorization opens either local area through tab requests, without another binding prompt. */
test("one directory binding opens both area tabs with exact server identities", async t => {
  const { service, state, cwd } = await officeFixture(t);
  const { mainRemoteRuntime } = require("../mainRuntime") as typeof import("../mainRuntime");
  const session = require("../../chatRuntime/chatSession") as typeof import("../../chatRuntime/chatSession");
  const lifecycle = require("../../chatRuntime/cliLifecycle") as typeof import("../../chatRuntime/cliLifecycle");
  const entry = require("../../editorChat/entry") as typeof import("../../editorChat/entry");
  const client = require("../client") as typeof import("../client");
  const previous = { ...session.chatSessionState };
  Object.assign(session.chatSessionState, { cwd, sessionId: "main-cli-session", remoteTargetEpoch: "main-context", messages: [] });
  t.after(() => { Object.assign(session.chatSessionState, previous); });
  state.account = { expiresAt: Date.now()+60000, computer: { id: "computer" }, base: "https://www.zhineng.dev/workspace/" };
  const parallel = { data: { cwd, conversationId: "parallel-one", cliSessionId: "parallel-cli-session" }, remoteTarget: () => "parallel-one:initial" };
  t.mock.method(registry, "remoteRuntime", (id: string) => id === "parallel-one" ? parallel as any : undefined);
  Object.assign(vscode.window, { showWarningMessage: async (_text: string, _options: unknown, confirm: string) => confirm, showInformationMessage: async () => undefined });
  const bodies: any[] = [], frames: any[] = [];
  t.mock.method(client, "remoteRequest", async (_base: string, route: string, body: any) => { assert.equal(route, "workspaces/ensure"); bodies.push(body); return {ok:true}; });
  t.mock.method(state, "saveBindings", async () => {}); t.mock.method(state, "start", async () => {}); t.mock.method(state,"publish",async()=>{});
  t.mock.method(state,"send",(frame:any)=>{frames.push(frame);});
  t.mock.method(lifecycle,"ensureChatCliStarted",async()=>{});
  let opens = 0;
  t.mock.method(entry,"getLeftChatView",()=>({session:{activeId:"parallel-one",openRemoteDirectory:async(root:string)=>{assert.equal(root,cwd);opens++;}},showConversation:async()=>{}}) as any);
  await state.setup({cwd, chatArea: "main", conversationId: "main"});
  assert.equal(state.bindings.length,1);
  Object.assign(vscode.window,{showWarningMessage:()=>assert.fail("Tab changes must not bind again")});
  await service.openOffice({cwd,chatArea:"parallel",conversationId:"parallel-one"});
  state.epoch = "epoch"; state.generation = 1;
  const request = {requestId:"selection-request-123456",browserId:"browser",computerId:"computer",workspacePath:pathToFileURL(cwd).href,chatArea:"parallel",epoch:"epoch",deadline:Date.now()+30000};
  await state.selectChat(request,1);
  await state.selectChat(request,1);
  assert.equal(opens,1,"Duplicate selection must not recreate its local conversation");
  assert.equal(state.bindings.length,2);
  assert.ok(state.bindings.every((binding:any)=>binding.directoryBinding));
  assert.deepEqual(bodies.map(body => [body.chatArea, body.conversationId, body.sessionId]), [["main","main","main-cli-session"],["parallel","parallel-one","parallel-cli-session"]]);
  assert.equal(state.bindings[0].target,mainRemoteRuntime.remoteTarget());
  assert.equal(frames[0].conversationId,"parallel-one");
  assert.equal(frames[0].code,undefined);
  const count = frames.length;
  await state.selectChat({...request,requestId:"unbound-request-1234567",workspacePath:"file:///unbound"},1);
  assert.equal(frames.length,count,"A tab cannot authorize an unbound local directory");
});

/** A bound sibling must never make the invoking unbound conversation appear already authorized. */
test("parallel binding does not mark main chat or another parallel conversation bound", async t => {
  const { service, state, cwd } = await officeFixture(t);
  state.account = { expiresAt: Date.now()+60000 };
  state.bindings = [{cwd, workspacePath:pathToFileURL(cwd).href, chatArea:"parallel", conversationId:"one",target:"one:initial",targetVersion:1}];
  const calls: any[] = [];
  t.mock.method(state,"showUnboundAccount",async (_:unknown,context:any)=>{calls.push(context);});
  t.mock.method(state,"setup",async()=>assert.fail('Viewing unbound account must not grant access'));
  await service.openOffice({cwd,chatArea:"main",conversationId:"main"});
  await service.openOffice({cwd,chatArea:"parallel",conversationId:"two"});
  assert.equal(calls.length,2);
});

/** An old editable base must not override language-derived defaults on a new login. */
test("new binding login defaults by current UI language instead of lastBase", async t => {
  const { state, cwd } = await officeFixture(t);
  state.context.globalState = { get: () => "https://www.zhineng.dev/workspace/" };
  for (const language of ["zh-cn", "zh-tw", "en", "ja", "ko", "fr", "de"]) {
    state.manager.getResolvedUiLanguage = () => language;
    const ui = {
      assertActive() {},
      login: async (route: string, _labels: string[], labels: any) => {
        assert.equal(route, language === "zh-cn" ? "cn" : "global");
        assert.ok(labels.cn && labels.global);
        return undefined;
      },
    };
    await state.setup({ cwd }, ui);
    assert.equal(state.account, undefined);
  }
});

/** Registration submits the code on its original route and immediately uses the verified account's normal extension login. */
test('email code registration logs in once after confirmation without granting directory access',async t=>{
  const {state,cwd}=await officeFixture(t); const client=require('../client') as typeof import('../client');
  const calls:string[]=[];const email='new@example.com', password='synthetic-registration-password', challenge='a'.repeat(48);
  state.context.secrets={get:async()=>undefined,store:async()=>{}};state.context.globalState={get:()=>undefined,update:async()=>{}};
  t.mock.method(client,'remoteRequest',async(base:string,route:string,body:any)=>{
    assert.equal(base,'https://work.hlwidc.com/workspace/');calls.push(route);
    if(route==='auth/register/code/request'){assert.deepEqual(body,{email,password,language:'zh-cn'});return {ok:true,challenge,expiresAt:Date.now()+600000};}
    if(route==='auth/register/code/confirm'){assert.deepEqual(body,{email,challenge,code:'012345'});return {ok:true};}
    if(route==='auth/login'){assert.deepEqual(body,{email,password,kind:'extension'});return {userId:'user',token:'TEST',expiresAt:Date.now()+60000};}
    if(route==='computers')return {items:[]};assert.fail('Unexpected route');
  });
  const ui={assertActive(){}, login:async()=>({register:true,route:'cn',email,password}),showInputBox:async(options:any)=> {assert.match(options.prompt,/垃圾邮件/);return '012345';},showQuickPick:async()=>undefined};
  await state.setup({cwd},ui);
  assert.deepEqual(calls,['auth/register/code/request','auth/register/code/confirm','auth/login','computers']);
});

/** Recovery uses only the selected route, removes the stale saved password and returns to manual sign-in. */
test('extension password reset returns to login without registering or binding a computer', async t => {
  const {state,cwd}=await officeFixture(t);
  const client=require('../client') as typeof import('../client');
  const local=require('../localState') as typeof import('../localState');
  const email='owner@example.test', password='replacement-test-password', challenge='c'.repeat(48);
  const secrets=new Map<string,string>();
  state.context.secrets={get:async(k:string)=>secrets.get(k),store:async(k:string,v:string)=>secrets.set(k,v),delete:async(k:string)=>secrets.delete(k)};
  state.context.globalState={get:()=>undefined,update:async()=>{}};
  await local.rememberLogin(state.context,{email,password:'old-test-password'});
  const calls:string[]=[]; let entries=0; const inputs=[email,'012345',password,password];
  t.mock.method(client,'remoteRequest',async(base:string,route:string,body:any)=>{
    assert.equal(base,'https://www.zhineng.dev/workspace/');calls.push(route);
    if(route==='auth/reset/code/request'){assert.deepEqual(body,{email,language:'zh-cn'});return {ok:true,challenge,expiresAt:Date.now()+600000};}
    if(route==='auth/reset/code/confirm'){assert.deepEqual(body,{email,challenge,code:'012345',password});return {ok:true};}
    assert.fail('Reset must not log in, register or bind');
  });
  await state.setup({cwd},{assertActive(){},login:async(route:string)=>{
    if(++entries===1)return {recover:true,route:'global',email,password:''};
    assert.equal(route,'global');return undefined;
  },showInputBox:async()=>inputs.shift(),showInformationMessage:async()=>undefined});
  assert.equal(entries,2);assert.deepEqual(calls,['auth/reset/code/request','auth/reset/code/confirm']);
  assert.equal(await local.readRememberedLogin(state.context),undefined);assert.equal(state.account,undefined);
});

/** Choosing the other route changes the actual credential destination, not merely a display label. */
test("manual route selection controls login destination and invalid keys never reach transport", async t => {
  const { state, cwd } = await officeFixture(t);
  const client = require("../client") as typeof import("../client");
  const destinations: string[] = [];
  t.mock.method(client, "remoteRequest", async (base: string, route: string) => {
    assert.equal(route, "auth/login"); destinations.push(base); throw new Error("TEST_STOP_AFTER_LOGIN");
  });
  const ui = { assertActive() {}, login: async () => ({ route: "global", email: "test@example.com", password: "SYNTHETIC" }) };
  await assert.rejects(state.setup({ cwd }, ui), /TEST_STOP_AFTER_LOGIN/);
  assert.deepEqual(destinations, ["https://www.zhineng.dev/workspace/"]);
  ui.login = async () => ({ route: "https://untrusted.example/workspace/", email: "test@example.com", password: "SYNTHETIC" });
  await assert.rejects(state.setup({ cwd }, ui), /INVALID_REMOTE_ROUTE/);
  assert.equal(destinations.length, 1);
});

/** Command-palette binding also offers only two routes and never asks users to enter a service URL. */
test("native binding route picker precedes email and password without a URL input", async t => {
  const { state, cwd } = await officeFixture(t);
  const client = require("../client") as typeof import("../client");
  const inputs: any[] = [];
  Object.assign(vscode.window, {
    showQuickPick: async (items: any[]) => {
      if (items[0].label === '登录') { assert.equal(items[1].label, '注册账号'); return items[0]; }
      assert.deepEqual(items.map(item => item.label), ["中国大陆", "非中国大陆"]);
      return items[0];
    },
    showInputBox: async (options: any) => { inputs.push(options); return options.password ? "SYNTHETIC" : "test@example.com"; },
  });
  t.mock.method(client, "remoteRequest", async (base: string) => {
    assert.equal(base, "https://work.hlwidc.com/workspace/"); throw new Error("TEST_STOP_AFTER_LOGIN");
  });
  await assert.rejects(state.setup({ cwd }), /TEST_STOP_AFTER_LOGIN/);
  assert.equal(inputs.length, 2);
  assert.ok(inputs.every(input => input.value === undefined));
  assert.equal(inputs[1].password, true);
});

/** Unconfirmed command receipts must still guide re-login toward the original allowlisted account scope. */
test("pending receipts retain their original route as the re-login default", async t => {
  const { state, cwd } = await officeFixture(t);
  state.unresolvedAccountScope = "original-scope";
  state.context.globalState = { get: () => "https://www.zhineng.dev/workspace/" };
  await state.setup({ cwd }, { assertActive() {}, login: async (route: string) => { assert.equal(route, "global"); return undefined; } });
});

/** New directories reuse online legacy computers across fixed routes without recovering or rotating their credentials. */
test("binding a new mainland folder reuses the local online overseas computer", async t => {
  const { state, cwd } = await officeFixture(t);
  const client = require("../client") as typeof import("../client");
  const machine = { id: "pc", name: "Old", credential: "PRIVATE_EXISTING_MACHINE", identityVersion: 4 };
  const legacy = "remoteWorkspace.machine." + createHash("sha256").update("https://www.zhineng.dev/workspace/" + "user").digest("hex");
  const secrets = new Map([[legacy, JSON.stringify(machine)]]);
  const global = new Map<string, unknown>();
  state.context.secrets = { get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => { secrets.set(key, value); } };
  state.context.globalState = { update: async (key: string, value: unknown) => { global.set(key, value); } };
  const calls: string[] = [];
  t.mock.method(client, "remoteRequest", async (base: string, route: string, _body: any, account: any) => {
    assert.equal(base, "https://work.hlwidc.com/workspace/"); calls.push(route);
    if (route === "auth/login") return { userId: "user", token: "PRIVATE_SESSION", expiresAt: Date.now() + 60000 };
    if (route === "computers") return { items: [{ id: "pc", name: "Current", identityVersion: 4, lastSeen: Date.now(), online: true }] };
    if (route === "workspaces/ensure") { assert.equal(account.computer.credential, machine.credential); return { ok: true }; }
    assert.fail("Must not rotate identity: " + route);
  });
  t.mock.method(registry, "remoteRuntime", () => ({ data: { cwd, conversationId: "new-folder" }, remoteTarget: () => "new-folder:initial" }) as any);
  t.mock.method(state, "saveBindings", async () => {}); t.mock.method(state, "start", async () => {});
  const ui = { assertActive() {}, login: async () => ({ route: "cn", email: "saved@example.com", password: "PRIVATE_LOGIN" }),
    showQuickPick: async () => assert.fail("A locally known computer must not require recovery"),
    showWarningMessage: async (_text: string, _options: unknown, confirm: string) => confirm, showInformationMessage: async () => undefined };
  await state.setup({ cwd, conversationId: "new-folder" }, ui);
  assert.deepEqual(calls, ["auth/login", "computers", "workspaces/ensure"]);
  assert.equal(state.account.computer.id, "pc"); assert.equal(state.account.computer.identityVersion, 4);
  assert.equal(state.bindings[0].conversationId, "new-folder");
  assert.doesNotMatch(JSON.stringify([...global]), /PRIVATE_/);
  assert.ok([...secrets.keys()].some(key => key.startsWith("remoteWorkspace.machine.v2.")));
});

/** A refused binding becomes a question: is it another computer, or does another app on this one give the directory up?
 * Leaving it open binds nothing and moves nothing. An ordinary binding asks nothing and creates no owner record. */
for (const [refusal, decided] of [["", true], ["DEVICE_REVIEW_REQUIRED", true], ["DEVICE_REVIEW_REQUIRED", false], ["DIRECTORY_OWNED", true], ["DIRECTORY_OWNED", false]] as const) {
  test(`binding settles who manages the directory: ${refusal || "nobody"}, ${decided ? "settled" : "left open"}`, async t => {
    const { state, cwd } = await officeFixture(t);
    const client = require("../client") as typeof import("../client");
    const secrets = new Map<string, string>();
    state.context.secrets = { get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => { secrets.set(key, value); }, delete: async (key: string) => { secrets.delete(key); } };
    state.context.globalState = { get: () => undefined, update: async () => {} };
    const machine = { id: "pc", name: "Editor", credential: "PRIVATE_EXISTING_MACHINE", identityVersion: 1 };
    const { saveMachine } = require("../localState") as typeof import("../localState");
    await saveMachine(state.context, "https://work.hlwidc.com/workspace/", "user", machine);
    const asked: string[] = [], sent = new Map<string, any>();
    const desk = { computerId: "desk", computer: "Desk", canPair: true, product: "zonecode" };
    t.mock.method(client, "remoteRequest", async (_base: string, route: string, body: any, account: any) => {
      const step = route.replace("computers/pc/host/", ""); asked.push(step); sent.set(step, body);
      if (step === "auth/login") return { userId: "user", token: "PRIVATE_SESSION", expiresAt: Date.now() + 60000 };
      if (step === "computers") return { items: [{ ...machine, credential: undefined, lastSeen: 1 }], hostEnrollmentV1: true };
      if (step === "challenge") return { challenge: "c".repeat(48) };
      if (step === "enroll") { assert.equal(body.password, undefined, "a first enrollment needs no password"); return { id: "h".repeat(24), credential: "PRIVATE_PRODUCT", version: 1, identityVersion: 1 }; }
      assert.ok(account.host);
      if (step === "directory") {
        const relation = refusal === "DIRECTORY_OWNED" ? "same" : sent.has("devices/correct") ? "different" : "undecided";
        return { code: "", actions: relation === "same" ? ["transfer"] : relation === "different" ? ["authorize"] : ["pair"], holders: [{ ...desk, relation }], confirmation: "proof", group: { id: "pc", revision: 1 } };
      }
      if (step === "devices/preview") return { code: "", group: { revision: 0 }, other: { revision: 0 }, affected: [] };
      if (["devices/correct", "authorize", "transfer"].includes(step)) return { state: "committed" };
      assert.equal(step, "workspaces/ensure");
      if (refusal) throw Object.assign(new Error(refusal), { statusCode: 409 });
      return { ok: true };
    });
    t.mock.method(registry, "remoteRuntime", () => ({ data: { cwd, conversationId: "new-folder" }, remoteTarget: () => "new-folder:initial" }) as any);
    t.mock.method(state, "saveBindings", async () => {}); const started = t.mock.method(state, "start", async () => {});
    const ui = { assertActive() {}, login: async () => ({ route: "cn", email: "saved@example.com", password: "PRIVATE_LOGIN" }), showInputBox: async () => "PRIVATE_LOGIN",
      showQuickPick: async (items: string[], options: { title: string }) => { assert.ok(options.title.includes("Desk")); return decided ? items[1] : items[2]; },
      // Only the question about the other app may be declined here; the binding itself was confirmed before.
      showWarningMessage: async (text: string, _options: unknown, confirm: string) => decided || !text.includes("Desk") ? confirm : undefined, showInformationMessage: async () => undefined };
    const setup = state.setup({ cwd, conversationId: "new-folder" }, ui);
    if (decided) await setup; else await assert.rejects(setup, /REMOTE_OFFICE_CANCELLED/);
    const grant = refusal === "DIRECTORY_OWNED" ? "transfer" : "authorize", binding = sent.get("workspaces/ensure");
    assert.deepEqual(asked.filter(step => ["authorize", "transfer", "transfer/force"].includes(step)), decided && refusal ? [grant] : []);
    assert.equal(asked.filter(step => step === "workspaces/ensure").length, 1, "a settled directory needs no second registration");
    assert.equal(binding.root.workspacePath, binding.workspacePath); assert.equal(binding.confirmed, true);
    if (sent.has(grant)) {
      assert.deepEqual(sent.get(grant).targets, [{ chatArea: "parallel", conversationId: "new-folder", target: "new-folder:initial", targetVersion: 1 }]);
      assert.deepEqual(sent.get(grant).root, binding.root);
    }
    assert.equal(state.bindings.length, decided ? 1 : 0); assert.equal(started.mock.callCount(), decided ? 1 : 0);
    assert.ok(asked.every(step => !step.endsWith("/recover") && !step.endsWith("/link")));
  });
}

/** An app that could not register its own identity cannot answer for a directory. The refusal is shown as it is. */
test("binding without an app identity asks nothing and keeps the reason", async t => {
  const { state, cwd } = await officeFixture(t);
  const client = require("../client") as typeof import("../client");
  state.context.globalState = { get: () => undefined, update: async () => {} };
  const { saveMachine } = require("../localState") as typeof import("../localState");
  const machine = { id: "pc", name: "Editor", credential: "PRIVATE_EXISTING_MACHINE", identityVersion: 1 };
  const secrets = new Map<string, string>();
  state.context.secrets = { get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => { secrets.set(key, value); }, delete: async () => {} };
  await saveMachine(state.context, "https://work.hlwidc.com/workspace/", "user", machine);
  const asked: string[] = [];
  t.mock.method(client, "remoteRequest", async (_base: string, route: string, _body: any, account: any) => {
    asked.push(route);
    if (route === "auth/login") return { userId: "user", token: "PRIVATE_SESSION", expiresAt: Date.now() + 60000 };
    if (route === "computers") return { items: [{ ...machine, credential: undefined, lastSeen: 1 }] };
    assert.equal(route, "workspaces/ensure"); assert.equal(account.host, undefined);
    throw Object.assign(new Error("DIRECTORY_OWNED"), { statusCode: 409 });
  });
  t.mock.method(registry, "remoteRuntime", () => ({ data: { cwd, conversationId: "new-folder" }, remoteTarget: () => "new-folder:initial" }) as any);
  const ui = { assertActive() {}, login: async () => ({ route: "cn", email: "saved@example.com", password: "PRIVATE_LOGIN" }), showQuickPick: async () => assert.fail("no question"),
    showInputBox: async () => assert.fail("no password"), showWarningMessage: async (_text: string, _options: unknown, confirm: string) => confirm, showInformationMessage: async () => undefined };
  await assert.rejects(state.setup({ cwd, conversationId: "new-folder" }, ui), /DIRECTORY_OWNED/);
  assert.deepEqual(asked, ["auth/login", "computers", "workspaces/ensure"]); assert.equal(state.bindings.length, 0);
});

/** Failed authentication must not overwrite the last successful credentials; successful login is remembered even if binding is cancelled. */
test("login recall replaces only successful accounts and does not depend on binding completion", async t => {
  const { state, cwd } = await officeFixture(t);
  const local = require("../localState") as typeof import("../localState");
  const client = require("../client") as typeof import("../client");
  const secrets = new Map<string, string>();
  state.context.secrets = { get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => { secrets.set(key, value); } };
  state.context.globalState = { update: async () => {} };
  await local.rememberLogin(state.context, { email: "old@example.com", password: "OLD_PASSWORD" });
  let valid = false;
  t.mock.method(client, "remoteRequest", async (_base: string, route: string) => {
    if (route === "auth/login") { if (!valid) throw new Error("INVALID_CREDENTIALS"); return { userId: "new-user", token: "SESSION", expiresAt: Date.now() + 60000 }; }
    if (route === "computers") return { items: [] };
    assert.fail(route);
  });
  const ui = { assertActive() {}, login: async (_route: string, _labels: unknown, _routes: unknown, saved: any) => {
    assert.equal(saved.email, "old@example.com"); return { route: "cn", email: "new@example.com", password: "NEW_PASSWORD" };
  }, showQuickPick: async () => undefined };
  await assert.rejects(state.setup({ cwd }, ui), /INVALID_CREDENTIALS/);
  assert.equal((await local.readRememberedLogin(state.context))?.email, "old@example.com");
  valid = true; await state.setup({ cwd }, ui);
  assert.deepEqual(await local.readRememberedLogin(state.context), { email: "new@example.com", password: "NEW_PASSWORD" });
  assert.equal(state.account, undefined);
});

/** An online computer without this host's secret cannot be commandeered by merely choosing its account-visible name. */
test("missing local proof never rotates an online computer identity", async t => {
  const { state, cwd } = await officeFixture(t);
  const client = require("../client") as typeof import("../client");
  state.context.secrets = { get: async () => undefined, store: async () => {} };
  state.context.globalState = { update: async () => {} };
  t.mock.method(client, "remoteRequest", async (_base: string, route: string) => {
    if (route === "auth/login") return { userId: "user", token: "SESSION", expiresAt: Date.now() + 60000 };
    if (route === "computers") return { items: [{ id: "foreign", name: "Other", identityVersion: 1, lastSeen: 1, online: true }] };
    assert.fail("Unexpected identity mutation: " + route);
  });
  const ui = { assertActive() {}, login: async () => ({ route: "cn", email: "test@example.com", password: "PASSWORD" }),
    showQuickPick: async () => ({ id: "foreign" }), showWarningMessage: async () => assert.fail("Cannot offer online recovery") };
  await assert.rejects(state.setup({ cwd }, ui), /LOCAL_COMPUTER_CREDENTIAL_REQUIRED/);
});

/** Exercise the real recovery menu; stub only transport, secure storage and the next login prompt. */
for (const scenario of ['revoked','machine-rejected','success','offline','forbidden','unacked','admitted-during-drain','new-account'] as const) {
  test(`recover computer: ${scenario}`, async t => {
    const { state,cwd }=await officeFixture(t), client=require('../client');
    const account={base:'https://www.zhineng.dev/workspace/',userId:'fixture-user',token:'fixture-session',expiresAt:Date.now()+60000,computer:{id:'pc',name:'Fixture'}};
    state.account=account;
    const deleted:string[]=[], calls:string[]=[], errors:string[]=[], logins:string[]=[];
    state.context.secrets={get:async()=>undefined,delete:async(k:string)=>{deleted.push(k);}};
    let pending=scenario==='unacked'; state.journal={pending:()=>pending?[{id:'receipt',status:'unknown'}]:[],flush:async()=>{}};
    let resumed=0;t.mock.method(state,'resumeConnection',async()=>{resumed++;});
    let release!:()=>void;
    if(scenario==='admitted-during-drain') state.dispatching=new Promise<void>(ok=>{release=()=>{pending=true;ok();};});
    t.mock.method(client,'remoteRequest',async (_base:string,route:string)=>{
      calls.push(route);
      if(scenario==='revoked')throw Object.assign(Error('UNAUTHORIZED'),{statusCode:401});
      if(scenario==='machine-rejected')throw Object.assign(Error('COMPUTER_AUTH_REQUIRED'),{statusCode:403});
      if(scenario==='forbidden')throw Object.assign(Error('FORBIDDEN'),{statusCode:403});
      if(scenario==='offline')throw Error('REMOTE_TRANSPORT_ERROR');
      if(scenario==='new-account')state.account={...account,userId:'replacement'};
      return {ok:true};
    });
    const ui={assertActive(){},showQuickPick:async()=> '恢复已有电脑',showErrorMessage:async(e:string)=>{errors.push(e);},login:async(route:string)=>{logins.push(route);return undefined;}};
    const run=state.manage({cwd},ui);
    if(release){await new Promise<void>(ok=>setImmediate(ok));release();}
    await run;
    const recovered=['success','revoked','machine-rejected'].includes(scenario);
    assert.deepEqual(calls,['unacked','admitted-during-drain'].includes(scenario)?[]:['auth/logout']);
    assert.deepEqual(logins,recovered?['global']:[]);assert.equal(deleted.length>0,recovered);
    assert.equal(resumed,['offline','forbidden','admitted-during-drain'].includes(scenario)?1:0);
    if(recovered) {assert.equal(state.account,undefined);assert.equal(errors.length,0);}
    else if(scenario==='new-account'){assert.equal(state.account.userId,'replacement');}
    else {assert.equal(state.account,account);assert.equal(errors.length,1);}
  });
}
