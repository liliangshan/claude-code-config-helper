/** @file Left active-editor attachment previews are scoped to their owner, not the right-chat host or model queue. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';

installVscodeStub({ values: {} });
const vscode = require('vscode') as any;
const { LeftChatSession } = require('../leftSession') as typeof import('../leftSession');
const { LeftChatView } = require('../leftView') as typeof import('../leftView');
const runtimeAccess = require('../../runtime') as typeof import('../../runtime');

/** Build an editor with genuine selection coordinates but no full-document read requirement. */
function editor(file: string, start = 0, end = start, selectedText = ''): import('vscode').TextEditor {
    return { document: { uri: { scheme: 'file', fsPath: file }, getText: () => selectedText },
        selection: { start: { line: start, character: 1 }, end: { line: end, character: 4 }, isEmpty: !selectedText } } as any;
}

/** Create scoped files, a detached fake runtime and an owned presentation without spawning or sending any work. */
async function fixture(t: import('node:test').TestContext) {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'left-editor-context-'));
    const cwd = path.join(base, 'project'), other = path.join(base, 'other');
    await fs.mkdir(cwd); await fs.mkdir(other);
    const file = path.join(cwd, 'plan.md'), second = path.join(cwd, 'second.ts'), outside = path.join(other, 'private.md');
    await fs.writeFile(file, 'fixture'); await fs.writeFile(second, 'fixture'); await fs.writeFile(outside, 'not this conversation');
    vscode.workspace.isTrusted = true;
    vscode.window.activeTextEditor = undefined;
    vscode.window.visibleTextEditors = [];
    const session = new LeftChatSession({ workspaceState: { get: () => undefined } } as any, {} as any, async () => {});
    const data = { cwd, conversationId: 'left-fixture', draft: { text: 'unsent draft', attachments: [{ path: second, name: 'manual.ts' }] }, messages: [] };
    let readies = 0, receives = 0;
    const owner = { data, ready: async () => { readies++; }, receive: async () => { receives++; }, close: async () => {} };
    (session as any).runtime = owner;
    const posted: any[] = [], right: any[] = [];
    runtimeAccess.setChatViewHost({ postMessage: async (message: unknown) => { right.push(message); } } as any);
    const host = { webview: { postMessage: async (envelope: any) => { posted.push(envelope.message); return true; } } };
    t.after(async () => {
        await session.shutdown(); runtimeAccess.setChatViewHost(undefined);
        vscode.window.activeTextEditor = undefined; vscode.window.visibleTextEditors = [];
        await fs.rm(base, { recursive: true, force: true });
    });
    return { base, cwd, file, second, outside, session, owner, data, host, posted, right,
        readyCount: () => readies, receiveCount: () => receives };
}

/** File click and selection refresh use the same preview protocol as the right chat without modifying manual drafts. */
test('left preview shows the current file and selection, preserves focus transitions and manual attachments', async t => {
    const f = await fixture(t);
    const active = editor(f.file, 2, 5, 'selected fixture text');
    vscode.window.activeTextEditor = active; vscode.window.visibleTextEditors = [active];
    const before = JSON.stringify(f.data);
    await f.session.attach(f.host);
    let preview = f.posted.at(-1);
    assert.equal(preview.type, 'composer/defaultAttachment');
    assert.deepEqual(preview.attachment, { path: f.file, name: 'plan.md', startLine: 3, endLine: 6, startColumn: 1, endColumn: 4, selectedText: 'selected fixture text' });
    assert.equal(JSON.stringify(f.data), before, 'The preview must not overwrite manual attachments or the unsent draft');
    vscode.window.activeTextEditor = undefined;
    await f.session.refreshEditorAttachment();
    assert.equal(f.posted.at(-1).attachment.path, f.file, 'Webview focus must not clear a visible file');
    const next = editor(f.second, 8);
    vscode.window.activeTextEditor = next; vscode.window.visibleTextEditors = [active, next];
    await f.session.refreshEditorAttachment();
    preview = f.posted.at(-1);
    assert.equal(preview.attachment.path, f.second); assert.equal(preview.attachment.startLine, 9);
    assert.equal(preview.attachment.selectedText, undefined);
    await f.session.receive({ type: 'webview/ready' });
    assert.equal(f.posted.at(-1).attachment.path, f.second, 'A page reload restores the preview after draft initialization');
    assert.equal(f.receiveCount(), 1);
    assert.equal(f.right.length, 0, 'Left previews never use the right global message host');
    assert.deepEqual(f.data.messages, []);
});

/** Different roots, symlink escapes, closed files and untrusted workspaces cannot become automatic context. */
test('left preview excludes unrelated files and clears when no matching editor remains', async t => {
    const f = await fixture(t);
    const first = editor(f.file);
    vscode.window.activeTextEditor = first; vscode.window.visibleTextEditors = [first];
    await f.session.attach(f.host);
    vscode.window.activeTextEditor = editor(f.outside);
    await f.session.refreshEditorAttachment();
    assert.equal(f.posted.at(-1).attachment, undefined);
    const link = path.join(f.cwd, 'escape.md');
    await fs.symlink(f.outside, link);
    vscode.window.activeTextEditor = editor(link);
    await f.session.refreshEditorAttachment();
    assert.equal(f.posted.at(-1).attachment, undefined);
    vscode.window.activeTextEditor = first;
    await f.session.refreshEditorAttachment();
    vscode.window.activeTextEditor = undefined; vscode.window.visibleTextEditors = [];
    await f.session.refreshEditorAttachment();
    assert.equal(f.posted.at(-1).attachment, undefined);
    vscode.window.activeTextEditor = first; vscode.window.visibleTextEditors = [first];
    vscode.workspace.isTrusted = false;
    await f.session.refreshEditorAttachment();
    assert.equal(f.posted.at(-1).attachment, undefined);
    assert.equal(f.right.length, 0);
});

/** A first mount can recover a visible editor from this root even when another split editor belongs to a different project. */
test('left preview initializes from a visible editor in its own root when chat already has focus', async t => {
    const f = await fixture(t);
    vscode.window.activeTextEditor = undefined;
    vscode.window.visibleTextEditors = [editor(f.outside), editor(f.file, 4)];
    await f.session.attach(f.host);
    assert.equal(f.posted.at(-1).attachment.path, f.file);
    assert.equal(f.posted.at(-1).attachment.startLine, 5);
    f.session.detach();
    f.posted.length = 0;
    await f.session.attach(f.host);
    assert.equal(f.posted.at(-1).attachment.path, f.file, 'Returning from settings restores the same visible file');
    assert.equal(f.readyCount(), 2);
    assert.equal(f.right.length, 0);
});

/** Settings detachment, a changed runtime and a newer selection must fence in-flight filesystem checks. */
test('left editor preview cannot publish stale reads into another page or conversation', async t => {
    const f = await fixture(t);
    vscode.window.activeTextEditor = editor(f.file); vscode.window.visibleTextEditors = [vscode.window.activeTextEditor];
    await f.session.attach(f.host);
    const realpath = require('node:fs/promises') as typeof import('node:fs/promises');
    const original = realpath.realpath;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let waiting = false;
    t.mock.method(realpath, 'realpath', async (value: any) => { if (value === f.file && waiting) await gate; return original(value); });
    waiting = true;
    f.posted.length = 0;
    const stale = f.session.refreshEditorAttachment();
    vscode.window.activeTextEditor = editor(f.second);
    await f.session.refreshEditorAttachment();
    release(); await stale;
    assert.equal(f.posted.length, 1); assert.equal(f.posted[0].attachment.path, f.second);
    const originalPath = realpath.realpath;
    let detachRelease!: () => void;
    const detachGate = new Promise<void>(resolve => { detachRelease = resolve; });
    t.mock.method(realpath, 'realpath', async (value: any) => { if (value === f.second) await detachGate; return originalPath(value); });
    const detachedRead = f.session.refreshEditorAttachment();
    f.session.detach(); f.posted.length = 0;
    detachRelease(); await detachedRead;
    await f.session.refreshEditorAttachment();
    assert.equal(f.posted.length, 0, 'Settings and detached pages receive no chat-context messages');
    const oldCount = f.posted.length;
    (f.session as any).runtime = { ...f.owner, data: { ...f.data, cwd: path.dirname(f.outside), conversationId: 'other-owner' } };
    vscode.window.activeTextEditor = undefined;
    await f.session.attach(f.host);
    assert.equal(f.posted.at(-1).attachment, undefined, 'A new owner cannot inherit the previous cached preview');
    assert.ok(f.posted.length > oldCount);
});

/** The left view subscribes to real editor events and detaches listeners independently of session lifetime. */
test('left view routes active editor, selection and closed-editor changes only to its mounted chat', async t => {
    const f = await fixture(t);
    const events = new Map<string, (event?: any) => void>();
    let disposed = 0;
    for (const [method, key] of [['onDidChangeActiveTextEditor', 'active'], ['onDidChangeTextEditorSelection', 'selection'], ['onDidChangeVisibleTextEditors', 'visible']]) {
        vscode.window[method] = (listener: (event?: any) => void) => { events.set(key, listener); return { dispose: () => { disposed++; events.delete(key); } }; };
    }
    const view = new LeftChatView({ workspaceState: { get: () => undefined } } as any, { onDidChange: () => ({ dispose() {} }) } as any);
    let updates = 0;
    t.mock.method(view.session, 'refreshEditorAttachment', async () => { updates++; });
    (view as any).visible = true; (view as any).mode = 'chat';
    try {
        const active = editor(f.file); vscode.window.activeTextEditor = active;
        events.get('active')?.(); events.get('selection')?.({ textEditor: active }); events.get('visible')?.();
        assert.equal(updates, 3);
        events.get('selection')?.({ textEditor: editor(f.second) });
        assert.equal(updates, 3);
        (view as any).mode = 'list'; events.get('active')?.();
        (view as any).mode = 'chat'; (view as any).visible = false; events.get('visible')?.();
        assert.equal(updates, 3);
    } finally {
        view.dispose(); await view.session.shutdown();
        for (const method of ['onDidChangeActiveTextEditor', 'onDidChangeTextEditorSelection', 'onDidChangeVisibleTextEditors']) delete vscode.window[method];
    }
    assert.equal(disposed, 3);
});
