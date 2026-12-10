/** @file User-owned permission values and target-safe task-flow handoff regressions. No real settings, clipboard or OS input. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installVscodeStub } from '../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({ values: {} });
const vscode = require('vscode');
const {TaskFlowPermissionWriter} = require('../taskFlowPermissions') as typeof import('../taskFlowPermissions');

test('global permission ownership survives restart, preserves edits and serializes opposite toggles', async t => {
    const mode = 'initialPermissionMode', skip = 'allowDangerouslySkipPermissions';
    const values = new Map<string,unknown>([[mode,'bypassPermissions'],[skip,true]]), ownership = new Map<string,unknown>();
    const state = { get:(key:string)=>ownership.get(key), update:async(key:string,value:unknown)=>{ownership.set(key,value);} };
    let writes = 0;
    t.mock.method(vscode.workspace,'getConfiguration',()=>({inspect:(key:string)=>({globalValue:values.get(key)}),
        update:async(key:string,value:unknown,target:number)=>{assert.equal(target,vscode.ConfigurationTarget.Global); writes++;values.set(key,value);}}));
    const writer = new TaskFlowPermissionWriter(state as never);
    await writer.apply(false); await writer.apply(true); await writer.apply(false);
    assert.equal(writes,0); // Existing user values, even when identical, are not ours.
    values.set(mode,'plan');values.delete(skip);
    await Promise.all([writer.apply(true),writer.apply(false)]);
    assert.equal(values.get(mode),'plan');assert.equal(values.get(skip),undefined);
    await writer.apply(true);values.set(mode,'acceptEdits');
    await new TaskFlowPermissionWriter(state as never).apply(false);
    assert.equal(values.get(mode),'acceptEdits');assert.equal(values.get(skip),undefined);
});

test('external handoff never types into an unverified window', async () => {
    const commands:string[] = [], copied:string[] = [], notices:string[] = [];
    let failure = true, loseFocus = false;
    vscode.window.state = {focused:true};
    vscode.commands = {executeCommand:async(cmd:string)=>{commands.push(cmd); if(failure)throw Error('focus failed'); if(loseFocus)vscode.window.state.focused=false;}};
    vscode.env.clipboard = {writeText:async(text:string)=>{copied.push(text);}};
    vscode.window.showInformationMessage = (msg:string)=>{notices.push(msg);};
    const {prepareExternalPrompt} = require('../llsTask/paster') as typeof import('../llsTask/paster');
    await assert.rejects(prepareExternalPrompt('fixture'),/focus failed/);
    failure=false;loseFocus=true;
    await assert.rejects(prepareExternalPrompt('fixture'),/目标窗口已改变/);
    await assert.rejects(prepareExternalPrompt('fixture'),/未聚焦/);
    assert.deepEqual(copied,[]);
    vscode.window.state.focused=true;loseFocus=false;await prepareExternalPrompt('fixture');
    assert.deepEqual(copied,['fixture']);assert.equal(notices.length,1);assert.match(notices[0],/尚未发送/);
    assert.deepEqual(commands,Array(3).fill('claude-vscode.focus'));
});
