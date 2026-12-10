/** Regression coverage for settings migration and Markdown file links without editing real user settings. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve, join, sep } from 'node:path';
import { mkdtemp, mkdir, writeFile, stat, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
    const writer = new SettingsWriter();
    const user = {name: 'GLOBAL_ONLY', value: 'global'}, project = [{name:'PROJECT_ONLY',value:'project'}];
    let global: unknown = [user]; const writes: unknown[] = [];
    t.mock.method(vscode.workspace, 'getConfiguration', () => ({get: (key: string) => key === 'environmentVariables' ? project : false,
        inspect: (key: string) => key === 'environmentVariables' ? {globalValue: global, workspaceValue: project} : {},
        update: async (key: string, value: unknown, target: number) => { if(key === 'environmentVariables') { assert.equal(target, vscode.ConfigurationTarget.Global); writes.push(value); global=value; } }}));
    await writer.cleanupLegacyRelaySettings(); assert.deepEqual(writes, []);
    global = undefined; await writer.deactivate(); assert.deepEqual(writes, []);
    global = [user,{name:MANAGED_MARKER,value:'legacy'},{name:'ANTHROPIC_BASE_URL',value:'legacy'}];
    await writer.cleanupLegacyRelaySettings(); await writer.deactivate(); assert.deepEqual(writes, [[user]]);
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
    const nested = String.raw`[items[0]](docs/a\)b.ts#L3)`;
    assert.ok(ui.inlineMarkdownToHtml(nested).includes('<a href="docs/a)b.ts#L3">items[0]</a>'));
    const refs = scanFileRefs(nested);
    assert.equal(refs.length, 1); assert.equal(refs[0].filePath, 'docs/a)b.ts');
    assert.equal(refs[0].startLine, 3); assert.equal(refs[0].sourceText, nested);
    const href='docs/a(b(c))%20v2.md#L10-L20';
    assert.ok(ui.inlineMarkdownToHtml(`[报告](${href})`).includes(`href="${href}"`));
    const click=(value:string)=>ui.openMarkdownFileLink({target:{closest:()=>({getAttribute:()=>value})},preventDefault(){}});
    click(href); click('https://example.com/a(b)');
    assert.equal(posted.length,1); assert.equal(posted[0].path,'docs/a(b(c))%20v2.md');
    assert.equal(posted[0].markdown,true); assert.deepEqual([posted[0].line,posted[0].endLine],[10,20]);
});

/** A rejected manual compaction may finish after another session has taken over the main view. */
test('L06 a stale manual compaction failure cannot clear another conversation’s running state', async t => {
    const lifecycle=require('../chatRuntime/cliLifecycle'), session=require('../chatRuntime/chatSession');
    const runtime=require('../runtime'), {handleChatWebviewMessage}=require('../chatRuntime/webviewMessages');
    let sid='A'; const messages:string[]=[];
    t.mock.method(lifecycle,'currentChatCliSessionIdSync',()=>sid);
    t.mock.method(runtime,'getChatViewHost',()=>({postMessage:async (m:{type:string})=>{messages.push(m.type);return true;}}));
    let change=true;
    t.mock.method(session,'getTokenBudgetServiceRef',()=>({compactNow:async()=>{if(change)sid='B';return false;}}));
    await handleChatWebviewMessage({type:'tokenBudget/compactNow'}); assert.deepEqual(messages,[]);
    change=false; await handleChatWebviewMessage({type:'tokenBudget/compactNow'});
    assert.deepEqual(messages,['compaction/failed','toast']);
});

/** A file label alone is not a usable host path; only the blob receipt may turn it into an attachment. */
test('pathless browser drops do not also create a permanent filename-only attachment', () => {
    const source = readFileSync(resolve(__dirname, '../../media/chat/main.js'), 'utf8');
    const start = source.indexOf('    function extractDroppedFilePath('); assert.ok(start >= 0);
    const extract = runInNewContext(`(${source.slice(start, source.indexOf('\n    }', start) + 6)})`);
    assert.equal(extract({}, {name:'only.txt'}), '');
    assert.equal(extract({}, {name:'only.txt', path:'/fixture/only.txt'}), '/fixture/only.txt');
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
    assert.equal((await resolveWorkspaceFileUri('100%_report.md', '/project', true)).fsPath, '/project/100%_report.md');
    await assert.rejects(resolveWorkspaceFileUri('%2e%2e/outside.md','/project',true));
});

/** Exercise cwd-first links, absolute-path repair, and real file ownership in temporary local folders. */
test('local file links resolve bare percent names and repaired absolute paths inside their root', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'workspace-percent-'));
    const root = join(dir, 'root'), cwd = join(root, 'sub'), folder = {scheme:'file',fsPath: root};
    Object.defineProperty(vscode.workspace, 'workspaceFolders', {configurable:true, get:()=>[{uri:folder}]});
    vscode.Uri.joinPath = (base: typeof folder, ...parts:string[]) => ({...base,fsPath:join(base.fsPath,...parts)});
    vscode.workspace.fs = {stat: async (uri: typeof folder) => ({type:(await stat(uri.fsPath)).isFile()?1:2})};
    try {
        await mkdir(cwd, {recursive:true});
        const name = '100%_report.md', target = join(cwd, name);
        await writeFile(join(root,name), ''); await writeFile(target,'');
        assert.equal((await resolveWorkspaceFileUri(name,cwd,true)).fsPath, target);
        if (sep === '/') assert.equal((await resolveWorkspaceFileUri(target.slice(1),cwd,true)).fsPath, target);
        if (process.platform !== 'win32') {
            await writeFile(join(dir,'external.md'), '');
            await symlink(join(dir,'external.md'), join(cwd,'link.md'));
            await assert.rejects(resolveWorkspaceFileUri('link.md',cwd,true));
        }
    } finally { await rm(dir,{recursive:true,force:true}); }
});
