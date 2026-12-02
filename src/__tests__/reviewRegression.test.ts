/** Regression coverage for settings migration and Markdown file links without editing real user settings. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { installVscodeStub } from '../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({ values: {} });
const vscode = require('vscode');
// TypeScript's namespace import captures which VS Code API properties exist at module load.
vscode.FileType = {File:1};
const { SettingsWriter } = require('../settingsWriter') as typeof import('../settingsWriter');
const { MANAGED_MARKER } = require('../constants') as typeof import('../constants');
const { resolveWorkspaceFileUri } = require('../chatRuntime/chatMessaging') as typeof import('../chatRuntime/chatMessaging');
const { scanFileRefs } = require('../chat/parser/fileRefScanner') as typeof import('../chat/parser/fileRefScanner');

/** Exercise both cleanup entry points with conflicting project/global values. */
test('legacy env cleanup never copies effective values to the global layer', async t => {
    const writer = new SettingsWriter(); t.mock.method(writer, 'applyClaudeCliModel', async () => {});
    const user = {name: 'GLOBAL_ONLY', value: 'global'}, project = [{name:'PROJECT_ONLY',value:'project'}];
    let global: unknown = [user]; const writes: unknown[] = [];
    t.mock.method(vscode.workspace, 'getConfiguration', () => ({get: (key: string) => key === 'environmentVariables' ? project : false,
        inspect: (key: string) => key === 'environmentVariables' ? {globalValue: global, workspaceValue: project} : {},
        update: async (key: string, value: unknown, target: number) => { if(key === 'environmentVariables') { assert.equal(target, vscode.ConfigurationTarget.Global); writes.push(value); global=value; } }}));
    await writer.cleanupLegacyRelaySettings(null); assert.deepEqual(writes, []);
    global = undefined; await writer.deactivate(); assert.deepEqual(writes, []);
    global = [user,{name:MANAGED_MARKER,value:'legacy'},{name:'ANTHROPIC_BASE_URL',value:'legacy'}];
    await writer.cleanupLegacyRelaySettings(null); await writer.deactivate(); assert.deepEqual(writes, [[user]]);
});

/** Execute the actual Webview renderer and click handler without launching VS Code. */
test('rendered Markdown links retain balanced destinations and HTTPS is not intercepted', () => {
    const root = resolve(__dirname, '../../media/chat');
    const source = readFileSync(resolve(root, 'main.js'), 'utf8');
    const functions = ['inlineMarkdownToHtml', 'openMarkdownFileLink'].map(name => {
        const start = source.indexOf('    function ' + name + '(');
        assert.ok(start >= 0); return source.slice(start, source.indexOf('\n    }',start)+6);
    });
    const posted: any[] = [];
    const ui = runInNewContext([readFileSync(resolve(root,'markdownLinks.js'),'utf8'), ...functions,
        '({inlineMarkdownToHtml, openMarkdownFileLink})'].join('\n'), {post:(m:unknown)=>posted.push(m)});
    const href='docs/a(b(c))%20v2.md#L10-L20';
    assert.ok(ui.inlineMarkdownToHtml(`[报告](${href})`).includes(`href="${href}"`));
    const click=(value:string)=>ui.openMarkdownFileLink({target:{closest:()=>({getAttribute:()=>value})},preventDefault(){}});
    click(href); click('https://example.com/a(b)');
    assert.equal(posted.length,1); assert.equal(posted[0].path,'docs/a(b(c))%20v2.md');
    assert.equal(posted[0].markdown,true); assert.deepEqual([posted[0].line,posted[0].endLine],[10,20]);
});

/** Check scanner → host path resolution, including authority, line ranges and decoding exactly once. */
test('Markdown paths and raw paths resolve against the same remote workspace without double decoding', async () => {
    const folder = {scheme:'vscode-remote',authority:'fixture',fsPath:'/project'};
    Object.defineProperty(vscode.workspace, 'workspaceFolders', {configurable:true, get:()=>[{uri:folder}]});
    vscode.Uri.joinPath = (base: typeof folder, ...parts:string[]) => ({...base,fsPath:[base.fsPath,...parts].join('/')});
    vscode.FileType = {File:1};
    vscode.workspace.fs = {stat:async (uri: typeof folder) => { assert.equal(uri.authority,'fixture'); return {type:1}; }};
    const ref = scanFileRefs('[说明](docs/报告(终)%20v2.md#L10-L20)')[0];
    assert.deepEqual([ref.startLine, ref.endLine], [10,20]);
    assert.equal((await resolveWorkspaceFileUri(ref.filePath!, '/project', true)).fsPath,'/project/docs/报告(终) v2.md');
    assert.equal((await resolveWorkspaceFileUri('literal%20.md')).fsPath,'/project/literal%20.md');
    assert.equal((await resolveWorkspaceFileUri('file:///project/literal%2520.md', undefined, true)).fsPath,'/project/literal%20.md');
    assert.equal((await resolveWorkspaceFileUri('docs/literal%2520.md', undefined, true)).fsPath,'/project/docs/literal%20.md');
    await assert.rejects(resolveWorkspaceFileUri('%2e%2e/outside.md','/project',true));
});
