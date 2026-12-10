/** @file R17 admission and scope regressions. Uses in-memory VS Code, probe and switch fakes only. */
import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
const stub = installVscodeStub({values:{}});
const vscode = require('vscode');
vscode.commands = {registerCommand:()=>({dispose(){}})};
const probe = require('../../chat/cli/nativeCompactionProbe');
const {CliInstaller} = require('../../cliInstaller/install');
const {SetupController} = require('../controller') as typeof import('../controller');
const {ChatCliConfigService} = require('../../chat/cli/cliConfig') as typeof import('../../chat/cli/cliConfig');
const {CliResolver} = require('../../chat/cli/cliResolver') as typeof import('../../chat/cli/cliResolver');
const {SETUP_KEY, SETUP_COMPLETE_KEY} = require('../state') as typeof import('../state');

/** Create an isolated onboarding controller and intercept every executable, settings or process operation. */
function fixture(t:TestContext, completed=false) {
    stub.workspaceFolderFsPath=undefined;
    Object.assign(vscode.workspace,{isTrusted:true});
    const commands=new Map<string,()=>Promise<void>>();
    vscode.commands={registerCommand:(id:string,fn:()=>Promise<void>)=>{commands.set(id,fn);return {dispose(){}};}};
    Object.assign(vscode.window,{showOpenDialog:async()=>[{fsPath:'/fixture/new'}],showErrorMessage:async()=>{}});
    let path='/fixture/old'; const writes:string[]=[], switches:string[]=[];
    const values=new Map<string,unknown>([[SETUP_COMPLETE_KEY,completed],[SETUP_KEY,{schemaVersion:1,environmentId:`local:${process.platform}:${process.arch}`,completed,lastStep:1,
        cli:{path,version:'1.0.0',source:'external',verifiedAt:1}}]]);
    const context={subscriptions:[],globalStorageUri:{fsPath:'/fixture'},globalState:{get:(key:string)=>values.get(key),update:async(key:string,v:unknown)=>{values.set(key,v);}}};
    const manager={onDidChange:()=>({dispose(){}}),getChatCliPath:()=>path,getResolvedUiLanguage:()=>'en',notifyChanged(){}};
    const controller=new SetupController(context as never,manager as never);
    t.mock.method(CliResolver.prototype,'validateExecutable',async()=>{});
    t.mock.method(probe,'probeCliVersion',async()=> '2.1.311');
    const switchMock=t.mock.method(controller as any,'switchCli',async (cli:{path:string})=>{switches.push(cli.path);path=cli.path;return true;});
    t.mock.method(ChatCliConfigService.prototype,'updateCliPath',async (p:string)=>{writes.push(p);path=p;});
    return {controller,commands,switchMock,receive:(type:string)=>(controller as any).receive({type}),writes,switches,setPath:(p:string)=>{path=p;}};
}

/** The command must own admission before displaying its picker; competing operations cannot even probe. */
test('R17 command picker excludes wizard verification and installation',async t=>{
    const f=fixture(t);let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
    vscode.window.showOpenDialog=async()=>{await gate;return [{fsPath:'/fixture/new'}];};
    const install=t.mock.method(CliInstaller.prototype,'latest',async()=>{throw Error('unexpected network path');});
    const command=f.commands.get('claudeRouter.setup.verify')!();
    try {assert.equal(f.controller.cliUpdateSnapshot().busy,true);await assert.rejects(f.receive('verifyCurrent'),/progress|running/);
        await assert.rejects(f.controller.install(false),/progress|running/);assert.equal(install.mock.callCount(),0);
    }finally {release();await command;}
    assert.deepEqual(f.writes,['/fixture/new']);assert.equal(f.controller.cliUpdateSnapshot().busy,false);
});

test('R17 wizard verification rejects stale effective path and releases its admission',async t=>{
    const f=fixture(t);const before=f.controller.snapshot();let release!:(v:string)=>void;
    t.mock.method(probe,'probeCliVersion',()=>new Promise<string>(r=>{release=r;}));
    const op=f.receive('next');f.setPath('/fixture/changed');release('2.1.311');
    await assert.rejects(op,/changed/i);assert.deepEqual(f.controller.snapshot(),before);assert.equal(f.controller.cliUpdateSnapshot().busy,false);
});

test('R17 a failed or cancelled selection never writes or switches; valid replacement uses the existing switch',async t=>{
    const f=fixture(t,true);const before=f.controller.snapshot();const invalid=t.mock.method(probe,'probeCliVersion',async()=>undefined);
    await assert.rejects(f.controller.verifyExisting(),/verification/);assert.deepEqual(f.controller.snapshot(),before);
    invalid.mock.restore();vscode.window.showOpenDialog=async()=>undefined;await f.controller.verifyExisting();
    assert.deepEqual(f.writes,[]);assert.deepEqual(f.switches,[]);
    vscode.window.showOpenDialog=async()=>[{fsPath:'/fixture/new'}];await f.controller.verifyExisting();
    assert.deepEqual(f.switches,['/fixture/new']);assert.deepEqual(f.writes,[]);
});

test('R17 empty window rejects project permission before any configuration write',async t=>{
    fixture(t);const writes:number[]=[];
    t.mock.method(vscode.workspace,'getConfiguration',()=>({update:async(_k:string,_v:unknown,target:number)=>{writes.push(target);}}));
    const config=new ChatCliConfigService();await assert.rejects(config.updatePermissionMode('bypassPermissions'),/workspace|工作区/i);
    assert.deepEqual(writes,[]);stub.workspaceFolderFsPath='/fixture/project';await config.updatePermissionMode('acceptEdits');
    assert.deepEqual(writes,[vscode.ConfigurationTarget.Workspace]);
});

/** Simulate a slow installer check and issue the selection command from the real resolver while it owns admission. */
test('R17 install check excludes both the chat picker and wizard; errors release admission',async t=>{
    const f=fixture(t,true);const pick=t.mock.method(vscode.window,'showOpenDialog',async()=>undefined);
    const resolver=new CliResolver(new ChatCliConfigService(),()=>f.controller.verifyExisting(true));
    let fail!:(e:Error)=>void;const gate=new Promise<never>((_,reject)=>{fail=reject;});
    t.mock.method(CliInstaller.prototype,'latest',()=>gate);
    const op=f.controller.install(false);
    try {await assert.rejects(resolver.selectCliPath(),/progress|running/);await assert.rejects(f.receive('pick'),/progress|running/);assert.equal(pick.mock.callCount(),0);}
    finally {fail(Error('fixture check failed'));await assert.rejects(op,/fixture check failed/);}
    assert.equal(await resolver.selectCliPath(),undefined);assert.equal(pick.mock.callCount(),1);assert.deepEqual(f.switches,[]);
});

/** Exercise real configuration target selection; no user settings or real executable is consulted. */
test('R17 selecting a CLI in an empty window writes only the machine path',async t=>{
    const f=fixture(t);t.mock.restoreAll();const writes:{key:string;target:number}[]=[];
    t.mock.method(CliResolver.prototype,'validateExecutable',async()=>{});t.mock.method(probe,'probeCliVersion',async()=>'2.1.311');
    t.mock.method(vscode.workspace,'getConfiguration',()=>({inspect:()=>undefined,update:async(key:string,_value:unknown,target:number)=>{writes.push({key,target});}}));
    const resolver=new CliResolver(new ChatCliConfigService(),()=>f.controller.verifyExisting(true));
    assert.equal(await resolver.selectCliPath(),'/fixture/new');assert.deepEqual(writes,[{key:'chat.cliPath',target:vscode.ConfigurationTarget.Global}]);
    assert.equal(f.controller.snapshot().completed,false);
});

/** Exercise the actual switch transaction with every stop/resume operation replaced by a counter. */
test('R17 a verified replacement records the old selection and resumes only owned mock sessions',async t=>{
    const f=fixture(t,true);f.switchMock.mock.restore();const calls:string[]=[];
    const editors=require('../../editorChat/entry'),sidebar=require('../../chatRuntime/cliLifecycle');
    t.mock.method(require('../../chatRuntime/selfHealing'),'cancelPendingResend',()=>{});
    t.mock.method(require('../../chatRuntime/chatSession'),'flushPersistedChatSession',async()=>{calls.push('flush');});
    t.mock.method(editors,'prepareEditorCliUpdate',async()=>{calls.push('prepare editors');return {errors:[],resume:async(p:string)=>{calls.push('resume '+p);return [];}};});
    t.mock.method(sidebar,'prepareSidebarCliUpdate',async()=>{calls.push('prepare sidebar');return true;});
    t.mock.method(sidebar,'restartSidebarAfterCliUpdate',async()=>{calls.push('resume sidebar');});
    vscode.window.showInformationMessage=async()=>undefined;
    assert.equal(await f.controller.verifyExisting(),'/fixture/new');assert.deepEqual(f.writes,['/fixture/new']);
    assert.equal(f.controller.snapshot().previousCli?.path,'/fixture/old');assert.equal(f.controller.snapshot().cli?.path,'/fixture/new');
    assert.deepEqual(calls,['flush','prepare editors','prepare sidebar','resume /fixture/new','resume sidebar']);
});

/** Trust may change during a version probe. No path or setup record can be committed afterwards. */
test('R17 trust revoked during verification leaves the previous choice and completion intact',async t=>{
    const f=fixture(t,true);const before=f.controller.snapshot();
    t.mock.method(probe,'probeCliVersion',async()=>{vscode.workspace.isTrusted=false;return '2.1.311';});
    await assert.rejects(f.controller.verifyExisting(),/Trust this workspace/);
    assert.deepEqual(f.controller.snapshot(),before);assert.deepEqual(f.writes,[]);assert.deepEqual(f.switches,[]);
    assert.equal(f.controller.cliUpdateSnapshot().busy,false);
});

/** Unordered CLI versions must reach confirmation, not the current/error phase or an implicit install. */
for(const version of ['2.1.311-rc.1','9.0.0-beta.2','nightly',undefined]) test(`R18 check ${version ?? 'unknown'} leaves the stable choice to the user`,async t=>{
    const f=fixture(t,true);let prompts=0;
    t.mock.method(probe,'probeCliVersion',async()=>version);
    t.mock.method(CliInstaller.prototype,'latest',async()=>({version:'2.1.311',packageName:'fixture'}));
    t.mock.method(CliInstaller.prototype,'install',async()=>assert.fail('confirmation was declined'));
    vscode.window.showWarningMessage=async()=>{prompts++;return undefined;};
    await f.controller.install(true);
    assert.equal(prompts,1);assert.equal(f.controller.cliUpdateSnapshot().progress?.phase,'cancelled');
    assert.deepEqual(f.switches,[]);assert.deepEqual(f.writes,[]);
});
