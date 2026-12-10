/** @file Exercise the config export save dialog using only synthetic URIs, metadata and an in-memory writer. */
import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {posix} from 'node:path';
import {installVscodeStub} from '../chat/__tests__/testUtils/vscodeStub';

installVscodeStub({values:{}});
const vscode = require('vscode');
Object.assign(vscode, {FileType:{File:1, Directory:2}, FilePermission:{Readonly:1}});
const {ConfigWebviewController} = require('../views/configView') as typeof import('../views/configView');
const filename = 'claude-router-config.json';

/** Model absolute URI paths as VS Code does for file URIs, including a bare filename under '/'. */
function uri(path:string, scheme='file', authority='') {
    return {scheme, authority, path:posix.resolve('/',path), fsPath:posix.resolve('/',path)};
}
type Resource = ReturnType<typeof uri>;

/** Drive the real export handler with a fake dialog and filesystem. No real config manager is constructed. */
function fixture(t:TestContext, dirs:Resource[], selected?:Resource, home='/fixture/home') {
    const os = require('node:os');
    t.mock.method(os,'homedir',()=>home);
    Object.assign(vscode.Uri,{file:(p:string)=>uri(p),joinPath:(base:Resource,name:string)=>uri(posix.join(base.path,name),base.scheme,base.authority)});
    Object.defineProperty(vscode.workspace,'workspaceFolders',{configurable:true,get:()=>dirs.map(u=>({uri:u}))});
    const suggestions:Array<Resource|undefined>=[], writes:Resource[]=[];
    let exports=0;
    vscode.window.showSaveDialog=async(options:{defaultUri?:Resource;filters:unknown})=>{
        assert.deepEqual(options.filters,{JSON:['json']}); suggestions.push(options.defaultUri); return selected;
    };
    vscode.workspace.fs={
        stat:async(u:Resource)=>{if(u.path==='/missing')throw new Error('not found');return {type:u.path==='/regular-file'?1:2,permissions:u.path==='/read-only'?1:undefined};},
        isWritableFileSystem:(scheme:string)=>scheme!=='readonly',
        writeFile:async(target:Resource,bytes:Uint8Array)=>{writes.push(target);assert.deepEqual(JSON.parse(Buffer.from(bytes).toString()),{fixture:true});}
    };
    const controller=Object.assign(Object.create(ConfigWebviewController.prototype),{
        manager:{exportConfig:()=>{exports++;return {fixture:true};},getResolvedUiLanguage:()=>'en'},postToast(){}
    });
    return {run:()=>controller.exportConfig() as Promise<void>,suggestions,writes,exports:()=>exports};
}

test('L02 workspace directory is the suggestion, not the destination',async t=>{
    const selection=uri('/another/user-chosen.name','vscode-remote','other');
    const f=fixture(t,[uri('/project')],selection); await f.run();
    assert.deepEqual(f.suggestions,[uri('/project/'+filename)]);
    assert.equal(f.exports(),1);assert.equal(f.writes.length,1);assert.equal(f.writes[0],selection);
});

test('L02 without a workspace suggest home; cancelling never exports',async t=>{
    const f=fixture(t,[]);await f.run();assert.deepEqual(f.suggestions,[uri('/fixture/home/'+filename)]);
    assert.equal(f.exports(),0);assert.deepEqual(f.writes,[]);
});

test('L02 skip missing, read-only and filesystem roots; retain the next workspace URI authority',async t=>{
    const root=uri('/work/project','vscode-remote','fixture');
    const f=fixture(t,[uri('/'),uri('/C:/'),uri('/share','file','server'),uri('/missing'),uri('/regular-file'),uri('/read-only'),uri('/volume','readonly'),root]);await f.run();
    assert.deepEqual(f.suggestions,[uri(root.path+'/'+filename,root.scheme,root.authority)]);
});

test('L02 if even home is a filesystem root, let the dialog choose its location',async t=>{
    const f=fixture(t,[uri('/')],undefined,'/');await f.run();assert.deepEqual(f.suggestions,[undefined]);assert.equal(f.exports(),0);
});
