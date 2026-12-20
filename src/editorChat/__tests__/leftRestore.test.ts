/** Reload overlap: real store ownership across processes, no installed extension or CLI. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { SessionOwnerRunningError } from '../../sharedFiles/lockHost';
import { EditorConversationStore } from '../store';

const stub = installVscodeStub({ values: { claudeCodeConfigHelper: {} } });
const vscode = require('vscode');
vscode.commands = { executeCommand: async () => {} };
vscode.workspace.isTrusted = true;
vscode.Uri.joinPath = (base: {fsPath: string}, ...parts: string[]) => ({fsPath: path.join(base.fsPath, ...parts)});
const { LeftChatView } = require('../leftView') as typeof import('../leftView');
const { ConfigWebviewViewProvider } = require('../../views/configView') as typeof import('../../views/configView');
const { EditorChatRuntime } = require('../runtime') as typeof import('../runtime');
const { ChatCliConfigService } = require('../../chat/cli/cliConfig') as typeof import('../../chat/cli/cliConfig');

/** Resolve the same remembered page the provider sees on reload. */
function fixture(t: TestContext, cwd?: string, id?: string) {
    stub.workspaceFolderFsPath = cwd;
    const values = new Map<string, unknown>([['claudeRouter.leftPage.sessions', true], ['claudeRouter.leftConversation.v1', {cwd, id}]]);
    const context = { extensionUri: {fsPath: path.resolve(__dirname, '../../..')}, workspaceState: {
        get: (key: string, fallback?: unknown) => values.get(key) ?? fallback,
        update: async (key: string, value: unknown) => { values.set(key, value); }
    }} as unknown as import('vscode').ExtensionContext;
    const manager = { getResolvedUiLanguage: () => 'zh-cn', listProviders: () => [], onDidChange: () => ({dispose() {}}) } as any;
    const left = new LeftChatView(context, manager), provider = new ConfigWebviewViewProvider(context, manager);
    const errors: string[] = [], posted: string[] = [];
    vscode.window.showErrorMessage = async (e: string) => { errors.push(e); };
    t.mock.method(require('../entry'), 'getLeftChatView', () => left);
    const start = t.mock.method(EditorChatRuntime.prototype, 'start', async () => {});
    t.mock.method(ChatCliConfigService.prototype, 'getConfig', () => ({cliPath: '/fixture'}) as never);
    let visibility = () => {}, receive = (_m: {type: string}) => {};
    const view = { visible: true, show() {}, title: '', webview: {
        html: '', cspSource: 'fixture:', asWebviewUri: (uri: any) => uri.fsPath,
        postMessage: async (m: any) => { posted.push(m.message?.type); return true; },
        onDidReceiveMessage: (listener: typeof receive) => { receive = listener; return {dispose() { receive = () => {}; }}; }
    }, onDidDispose: () => ({dispose() {}}), onDidChangeVisibility: (listener: () => void) => { visibility = listener; return {dispose() {}}; }};
    t.after(async () => { provider.dispose(); left.dispose(); await left.session.shutdown(); });
    const settled = () => (left as any).rendering as Promise<void>;
    return { left, provider, view, errors, posted, start, settled,
        mount: () => provider.resolveWebviewView(view as any),
        visible: (value: boolean) => { view.visible = value; visibility(); },
        retry: () => receive({type: 'leftSessions/refresh'}) };
}

test('reload: real old host holds the saved session; automatic retry reattaches once without switching to settings', {timeout: 15000}, async t => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'left-reload-')));
    const id = randomUUID(), store = new EditorConversationStore(cwd, id);
    const f = fixture(t, cwd, id);
    t.after(() => fs.rm(cwd, {recursive:true, force:true}));
    await store.acquire();
    try {
        await store.save({version:1, conversationId:id, cwd, title:'Fixture', createdAt:1, updatedAt:1, revision:0,
            settings:{normalModel:'p/m', taskFlowModel:'', compactionModel:'', autoCompactEnabled:false, subagentsEnabled:false,
                codePreviewEnabled:false, permissionMode:'acceptEdits', reasoningEffort:'auto', cacheTtl:'default'},
            messages:[{id:'history', role:'user', text:'fixture', createdAt:1, segments:[]}],
            draft:{text:'draft', attachments:[]}, lastRunState:'idle'});
    } finally { await store.release(); }
    const child = spawn(process.execPath, ['-e', `
        const owner = new (require(process.argv[1]).EditorConversationStore)(process.argv[2], process.argv[3]);
        owner.acquire().then(() => {
            process.once('message', async () => { await owner.release(); process.disconnect(); });
            process.send('held');
        }).catch(() => process.exit(1));`, require.resolve('../store'), cwd, id], {stdio:['ignore','ignore','ignore','ipc']});
    const exited = once(child, 'exit');
    try {
        assert.equal(await Promise.race([once(child, 'message').then(([m]) => m), exited.then(() => 'aborted')]), 'held');
        const lock = path.join(await store.resolveDirectory(), 'runtime.lock');
        const before = await fs.readFile(lock);
        t.mock.timers.enable({apis:['setTimeout']});
        f.mount();
        assert.ok(f.view.webview.html.includes('正在打开'));
        await f.settled();
        f.visible(false); f.visible(true);
        t.mock.timers.tick(500); await f.settled();
        assert.ok((await fs.readFile(lock)).equals(before));
        assert.equal(f.start.mock.callCount(), 0); assert.equal(f.left.session.activeId, undefined);
        child.send('release'); assert.equal((await exited)[0], 0);
        t.mock.timers.tick(500); await f.settled();
        assert.equal(f.left.session.activeId, id);
        assert.ok(f.view.webview.html.includes('<body class="left-chat">'));
        assert.ok(f.posted.includes('session/init'));
        const restored = await store.load();
        assert.deepEqual(restored.messages.map(row => row.id), ['history']);
        assert.equal(restored.draft, undefined, 'private drafts are never checkpointed');
        assert.equal((await EditorConversationStore.list(cwd)).length, 1);
        t.mock.timers.tick(20000); await f.settled();
        assert.equal(f.start.mock.callCount(), 1); assert.deepEqual(f.errors, []);
    } finally {
        if (child.exitCode === null && !child.signalCode) child.kill();
        await exited; t.mock.timers.reset();
    }
});

test('a live owner times out visibly, manual retry coalesces clicks and does not auto-retry other failures', async t => {
    const f = fixture(t);
    t.mock.timers.enable({apis:['Date','setTimeout'], now:1000});
    const open = t.mock.method(f.left.session, 'openFirst', async () => { throw new SessionOwnerRunningError(); });
    f.mount(); await f.settled();
    for (let n=0; n<20; n++) { t.mock.timers.tick(500); await f.settled(); }
    assert.equal(open.mock.callCount(), 21); assert.deepEqual(f.errors, []);
    assert.ok(f.view.webview.html.includes('会话仍在使用中'));
    assert.ok(f.view.webview.html.includes('data-action="refresh">重试'));
    t.mock.timers.tick(20000); await f.settled(); assert.equal(open.mock.callCount(), 21);
    open.mock.mockImplementation(async () => { throw new Error('Cannot verify session owner'); });
    f.retry(); f.retry(); await f.settled();
    assert.ok(f.view.webview.html.includes('不可用'));
    assert.deepEqual(f.errors, ['Cannot verify session owner']);
    t.mock.timers.tick(20000); await f.settled(); assert.equal(open.mock.callCount(), 22);
    open.mock.mockImplementation(async () => { (f.left.session as any).runtime = {
        data:{conversationId:'fixture',title:'Saved'}, ready:async()=>{}, close:async()=>{}
    }; });
    f.retry(); await f.settled();
    assert.ok(f.view.webview.html.includes('<body class="left-chat">'));
    assert.equal(open.mock.callCount(), 23);
});

test('disposing a waiting pane cancels its timer and a late lock rejection cannot replace a new mount', async t => {
    const f = fixture(t);
    t.mock.timers.enable({apis:['setTimeout']});
    const open = t.mock.method(f.left.session, 'openFirst', async () => { throw new SessionOwnerRunningError(); });
    f.mount(); await f.settled(); f.provider.dispose(); f.view.webview.html = '<settings>';
    t.mock.timers.tick(15000); await f.settled();
    assert.equal(open.mock.callCount(), 1); assert.equal(f.view.webview.html, '<settings>');
    let reject!: (e: Error) => void;
    open.mock.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
    f.mount(); await Promise.resolve(); f.provider.dispose();
    open.mock.mockImplementation(async () => { throw new Error('unavailable'); });
    f.mount(); reject(new SessionOwnerRunningError()); await f.settled();
    t.mock.timers.tick(15000); await f.settled();
    assert.equal(open.mock.callCount(), 3);
    assert.deepEqual(f.errors, ['unavailable']); assert.ok(f.view.webview.html.includes('不可用'));
});
