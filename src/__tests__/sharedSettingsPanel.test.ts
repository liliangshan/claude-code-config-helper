/** @file Shared settings panel tests with a private configuration store and an inert external-input command. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {installVscodeStub} from '../chat/__tests__/testUtils/vscodeStub';
import {COMMANDS} from '../constants';

const stub = installVscodeStub({values:{},workspaceFolderFsPath:'/fixture/one'});
const vscode = require('vscode');
vscode.ViewColumn = {One:1};
vscode.commands = {executeCommand:async()=>{throw Error('Unexpected command');}};
const {SharedOpenApiCopilotSettingsPanel:Panel} = require('../views/sharedSettingsView') as typeof import('../views/sharedSettingsView');
const {ConfigManager} = require('../configManager') as typeof import('../configManager');

/** Open a genuine controller on a fake panel, retaining only event metadata and counters. */
function fixture(t:import('node:test').TestContext, cwd:string|undefined='/fixture/one') {
    stub.workspaceFolderFsPath=cwd;
    let renders=0, global=0, workspace=0, fail=false, dispose=()=>{};
    const frames:any[]=[],errors:string[]=[];
    const sub=()=>({dispose(){}});
    vscode.window.createWebviewPanel=()=>({reveal(){},onDidDispose:(cb:()=>void)=>{dispose=cb;return sub();},webview:{set html(_:string){renders++;},postMessage:async(m:any)=>{frames.push(m);return true;},onDidReceiveMessage:sub}});
    vscode.window.showInformationMessage=async()=>{};vscode.window.showErrorMessage=async(m:string)=>{errors.push(m);};
    const manager={getResolvedUiLanguage:()=>'zh-cn',getSharedOpenApiCopilotSettings:()=>({globalSystemPrompt:'',workspaceSystemPrompt:''}),
        updateGlobalSystemPrompt:async()=>{global++;if(fail)throw Error('private-raw-failure');},updateWorkspaceSystemPrompt:async()=>{workspace++;}};
    Panel.show({} as never,manager as never,'global');
    const owner=(Panel as any).currentPanel;
    t.after(()=>{dispose();stub.workspaceFolderFsPath=undefined;});
    return {owner,frames,errors,setFail:(v:boolean)=>{fail=v;},counts:()=>({renders,global,workspace}),
        save:(scope:'Global'|'Workspace',requestId:number)=>owner.handleMessage({type:'save'+scope,requestId,payload:{systemPrompt:'fixture'}})};
}

test('R33 navigation, command reveal and saves do not replace the draft DOM; failure is retryable',async t=>{
    const f=fixture(t);await f.owner.handleMessage({type:'switchWorkspace'});f.owner.reveal('global');
    f.setFail(true);await f.save('Global',1);f.setFail(false);await f.save('Global',2);await f.save('Workspace',3);
    assert.deepEqual(f.counts(),{renders:1,global:2,workspace:1});
    assert.deepEqual(f.frames.filter(m=>m.type==='saveResult').map(m=>[m.scope,m.requestId,m.ok]),[['global',1,false],['global',2,true],['workspace',3,true]]);
    assert.equal(JSON.stringify([f.errors,f.frames]).includes('private-raw-failure'),false);
});

test('R33 an empty window or replaced workspace cannot write a project draft',async t=>{
    const f=fixture(t);stub.workspaceFolderFsPath=undefined;await f.save('Workspace',1);
    stub.workspaceFolderFsPath='/fixture/two';await f.save('Workspace',2);
    assert.deepEqual(f.counts(),{renders:1,global:0,workspace:0});
    assert.deepEqual(f.frames.filter(m=>m.type==='saveResult').map(m=>m.ok),[false,false]);
    stub.workspaceFolderFsPath=undefined;
    await assert.rejects(ConfigManager.prototype.updateWorkspaceSystemPrompt.call({changeEmitter:{fire(){}}} as never,'fixture'),/工作区/);
    await f.save('Global',3);assert.equal(f.counts().global,1);
});

test('R33 duplicate test actions share one admission, with retry after completion',async t=>{
    const f=fixture(t);let calls=0, release!:()=>void;
    t.mock.method(vscode.commands,'executeCommand',async(id:string)=>{assert.equal(id,COMMANDS.testSimulateEnter);calls++;await new Promise<void>(r=>{release=r;});});
    const start=(id:number)=>f.owner.handleMessage({type:'testSimulateEnter',requestId:id});
    const first=start(1);void start(2);assert.equal(calls,1);release();await first;
    const next=start(3);assert.equal(calls,2);release();await next;
});
