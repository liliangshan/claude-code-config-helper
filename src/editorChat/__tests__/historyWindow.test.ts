/** @file History windows and background restoration tests; no model calls or installed-extension changes. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChatMessage } from '../../chat/protocol';
import { ConversationWindow } from '../conversationWindow';
import { EditorConversationStore, type EditorConversation } from '../store';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({ values: {} });
const { EditorChatRuntime } = require('../runtime') as typeof import('../runtime');
const { LeftChatSession } = require('../leftSession') as typeof import('../leftSession');
const { ChatCliConfigService } = require('../../chat/cli/cliConfig') as typeof import('../../chat/cli/cliConfig');

/** Synthetic history has stable IDs independent of array positions or pending calls. */
function messages(count: number): ChatMessage[] {
    return Array.from({ length: count }, (_, index) => ({ id: 'm' + index, role: 'assistant', createdAt: index, segments: [{ kind: 'markdown', text: 'fixture ' + index }] }));
}

/** Create a valid record while leaving all real user paths and histories untouched. */
function data(cwd: string, count = 391): EditorConversation {
    return { version: 1, conversationId: randomUUID(), cliSessionId: randomUUID(), cwd, title: 'fixture', createdAt: 1, updatedAt: 1, revision: 1,
        lastRunState: 'idle', messages: messages(count), settings: { normalModel: 'p/m', taskFlowModel: '', compactionModel: '', reasoningEffort: 'auto', permissionMode: 'acceptEdits', subagentsEnabled: false, autoCompactEnabled: false, codePreviewEnabled: false, cacheTtl: 'default' } };
}

/** A page read can finish after a newer navigation. Only the requested page can update the Webview. */
test('disk-backed older pages, stale replies, and confirmed resend keep complete message identity', async t => {
    const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'editor-paged-view-'));
    const value=data(cwd,240),store=new EditorConversationStore(cwd,value.conversationId);
    value.messages[0]={id:'m0',role:'user',text:'old synthetic message',segments:[],createdAt:1};
    await store.acquire();await store.save(value);
    const posted:any[]=[],sends:string[]=[];
    const runtime=new EditorChatRuntime(value,store,{webview:{postMessage:async (v:any)=>{posted.push(v.message);return true;}}},
        {getResolvedUiLanguage:()=> 'en',listProviders:()=>[]} as any,async()=>{},async()=>{});
    t.after(async()=>{try{await runtime.close();}finally{await fs.rm(cwd,{recursive:true,force:true});}});
    t.mock.method(ChatCliConfigService.prototype,'getConfig',()=>({cliPath:'/synthetic'}) as any);
    t.mock.method(runtime,'send',async (text:string)=>{sends.push(text);});
    await runtime.ready();await runtime.receive({type:'editorHistory/older'});
    const last=()=>posted.filter(m=>m.type==='session/init').at(-1);
    assert.equal(last().messages[0].id,'m80');
    const real=store.page.bind(store);
    const fault=t.mock.method(store,'page',async()=>{throw Error('fixture page failure');});
    await assert.rejects(runtime.receive({type:'editorHistory/older'}),/fixture page failure/);fault.mock.restore();
    let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
    const delayed=t.mock.method(store,'page',async (rows:ChatMessage[])=>{await gate;return real(rows);});
    const slow=runtime.receive({type:'editorHistory/older'});await runtime.receive({type:'editorHistory/latest'});
    release();await slow;delayed.mock.restore();assert.equal(last().messages[0].id,'m160');
    await runtime.receive({type:'editorHistory/older'});await runtime.receive({type:'editorHistory/older'});
    assert.equal(last().messages[0].text,'old synthetic message');assert.deepEqual(sends,[]);
    const window = require('vscode').window, previous = window.showWarningMessage;
    try {
        window.showWarningMessage = async () => undefined;
        await runtime.receive({type:'user/resend',id:'m0'});assert.deepEqual(sends,[]);
        window.showWarningMessage = async () => 'Resend';
        await runtime.receive({type:'user/resend',id:'m0'});assert.deepEqual(sends,['old synthetic message']);
    } finally {
        if (previous === undefined) delete window.showWarningMessage;
        else window.showWarningMessage = previous;
    }
});

test('391-message history opens the latest eighty and pages backward without mutating full history', () => {
    const history = messages(391), view = new ConversationWindow();
    assert.equal(view.latest(history)[0].id, 'm311'); assert.equal(view.current(history).length, 80);
    assert.equal(view.older(history)[0].id, 'm231'); assert.equal(view.current(history).length, 80);
    history.push(...messages(1).map(item => ({ ...item, id: 'new' })));
    assert.deepEqual(view.append('new'), { show: false, drop: 0 });
    assert.equal(view.current(history)[0].id, 'm231'); assert.equal(view.state(history).latest, true);
    const seen = new Set(view.current(history).map(item => item.id));
    while (view.state(history).older) for (const item of view.older(history)) { assert.equal(seen.has(item.id), false); seen.add(item.id); }
    assert.equal(seen.size, 311); assert.equal(history.length, 392);
    assert.equal(view.latest(history).at(-1)?.id, 'new'); assert.equal(view.state(history).latest, false);
});

test('live presentation caps at 160 while a late result can still update its original durable message', () => {
    const history = messages(80), view = new ConversationWindow(); view.latest(history);
    let dropped = 0;
    for (let index = 80; index < 300; index++) {
        history.push({ id: 'm' + index, role: 'assistant', createdAt: index, segments: [] });
        dropped += view.append('m' + index).drop;
    }
    assert.equal(dropped, 140); assert.equal(view.current(history).length, 160); assert.equal(history.length, 300);
    history[0].segments.push({ id: 'late', kind: 'tool', tool: { name: 'Read', status: 'success', resultText: 'late output' } });
    assert.equal(view.includes('m0'), false);
    view.older(history); view.older(history);
    assert.equal(view.current(history)[0].segments.at(-1)?.tool?.resultText, 'late output');
});

test('restoration prepares once in the background, never saves an unchanged history, and ready sends only eighty', async t => {
    const value = data('/fixture'); let saves = 0, cli = 0, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const posted: any[] = [];
    const runtime = new EditorChatRuntime(value, { save: async () => { saves++; }, release: async () => {} } as any,
        { webview: { postMessage: async (value: any) => { posted.push(value.message); return true; } } },
        { getResolvedUiLanguage: () => 'en', listProviders: () => [] } as any, async () => {}, async () => {});
    const owned = runtime as any;
    t.mock.method(ChatCliConfigService.prototype, 'getConfig', () => ({ cliPath: '/synthetic' }) as any);
    t.mock.method(owned.service, 'restore', async () => gate);
    t.mock.method(owned.relay, 'start', async () => {});
    t.mock.method(owned, 'ensureCli', async () => { cli++; });
    try {
        const first = runtime.start(), duplicate = runtime.start(); assert.equal(first, duplicate);
        await runtime.ready();
        const init = posted.find(item => item.type === 'session/init'); assert.equal(init.messages.length, 80); assert.equal(cli, 0);
        assert.equal(value.messages.length, 391); assert.equal(saves, 0);
        await runtime.receive({ type: 'editorHistory/older' });
        const older = posted.filter(item => item.type === 'session/init').at(-1); assert.equal(older.messages[0].id, 'm231'); assert.equal(older.historyOnly, true);
        owned.post({ type: 'message/patch', id: 'm231', segments: [], pending: false });
        assert.equal(posted.at(-1).historyOnly, true);
        const previousPosts = posted.length;
        owned.post({ type: 'message/patch', id: 'm390', segments: [], pending: false });
        assert.equal(posted.length, previousPosts);
        release(); await first;
        assert.equal(cli, 1); assert.equal(saves, 0); assert.equal(posted.filter(item => item.type === 'session/init').length, 2);
        const { cwd, conversationId, cliSessionId } = value;
        await owned.onEvent({ type: 'session/init', sessionId: cliSessionId, launchCwd: cwd, cwd: cwd + '/web-console' });
        assert.deepEqual([value.cwd, value.conversationId, value.cliSessionId, saves], [cwd, conversationId, cliSessionId, 0]);
    } finally {
        release(); await runtime.start();
        owned.closed = true; clearInterval(owned.checkpoint); owned.releaseRemoteRuntime?.(); owned.imageSubscription.dispose();
        owned.httpTools.dispose(); owned.recovery.dispose(); owned.continuation.disposeAll(); owned.wakeups.dispose(); owned.relay.dispose(); owned.service.dispose();
    }
});

test('cancel or close during background preparation never starts a stale CLI', async t => {
    for (const close of [false, true]) {
        // Final shutdown checkpoints wakeups even with an in-memory conversation store.
        const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-preparation-'));
        t.after(() => fs.rm(cwd, {recursive:true, force:true}));
        const value = data(cwd, 1); let release!: () => void, cli = 0;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const runtime = new EditorChatRuntime(value, { save: async () => {}, release: async () => {} } as any,
            { webview: { postMessage: async () => true } }, { getResolvedUiLanguage: () => 'en', listProviders: () => [] } as any, async () => {}, async () => {});
        const owned = runtime as any;
        t.mock.method(owned.service, 'restore', async () => gate);
        t.mock.method(owned.relay, 'start', async () => {});
        t.mock.method(owned, 'ensureCli', async () => { cli++; });
        try {
            const start = runtime.start();
            const stop = close ? runtime.close() : runtime.cancel(true);
            release(); await Promise.all([start, stop]); assert.equal(cli, 0);
        } finally { release(); await runtime.close(); }
    }
});

test('failed initialization exposes a usable view and retries once without duplicating CLI preparation', async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-init-retry-'));
    t.after(() => fs.rm(cwd, {recursive:true, force:true}));
    const value = data(cwd, 1); let attempts = 0;
    const posted: any[] = [];
    const runtime = new EditorChatRuntime(value, { save: async () => {}, release: async () => {} } as any,
        { webview: { postMessage: async (message: any) => { posted.push(message.message); return true; } } },
        { getResolvedUiLanguage: () => 'en', listProviders: () => [] } as any, async () => {}, async () => {});
    const owned = runtime as any;
    t.mock.method(ChatCliConfigService.prototype, 'getConfig', () => ({ cliPath: '/fixture' }) as any);
    t.mock.method(owned.service, 'restore', async () => {}); t.mock.method(owned.relay, 'start', async () => {});
    t.mock.method(owned, 'ensureCli', async () => { if (++attempts === 1) throw new Error('synthetic startup failure'); });
    try {
        await assert.rejects(runtime.start(), /synthetic startup failure/);
        await new Promise<void>(resolve => setImmediate(resolve));
        await runtime.ready(); assert.equal(posted.find(item => item.type === 'session/init').messages.length, 1);
        await Promise.all([runtime.start(), runtime.start()]); assert.equal(attempts, 2);
    } finally { await runtime.close(); }
});

test('saved left selection avoids history-list reads and open returns before background CLI preparation finishes', async t => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'left-fast-select-')));
    const stub = require('vscode');
    Object.defineProperty(stub.workspace, 'workspaceFolders', { configurable: true, get: () => [{ uri: { fsPath: cwd } }] });
    stub.workspace.isTrusted = true;
    const value = data(cwd, 10), store = new EditorConversationStore(cwd, value.conversationId);
    await store.acquire(); await store.save(value); await store.release();
    const context = { workspaceState: { get: () => ({ cwd, id: value.conversationId }), update: async () => {} } } as any;
    const left = new LeftChatSession(context, { getResolvedUiLanguage: () => 'en', listProviders: () => [] } as any, async () => {});
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    t.mock.method(EditorConversationStore, 'list', async () => { assert.fail('Saved selection must not enumerate full histories'); });
    t.mock.method(ChatCliConfigService.prototype, 'getConfig', () => ({ cliPath: '/synthetic' }) as any);
    t.mock.method(EditorChatRuntime.prototype, 'start', () => gate);
    try {
        await left.openFirst(); assert.equal(left.activeId, value.conversationId);
        const posted: any[] = [];
        await left.attach({ webview: { postMessage: async (message: any) => { posted.push(message.message); return true; } } });
        assert.equal(posted.find(item => item.type === 'session/init').messages.length, 10);
    } finally { release(); await left.shutdown(); await fs.rm(cwd, { recursive: true, force: true }); }
});

/** A settings repair after failed init must start a live listener before any new CLI preparation. */
test('failed initialization then model/select prepares on the replacement listener, not the disposed one', async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-listener-repair-'));
    t.after(() => fs.rm(cwd, {recursive:true, force:true}));
    const value=data(cwd,0), provider={id:'p',enabled:true,models:[{modelId:'valid',enabled:true}]};
    const manager={getResolvedUiLanguage:()=> 'en',getProvider:()=>provider,listProviders:()=>[provider],getProviderModel:()=>provider.models[0],isModelEnabled:()=>true};
    const runtime=new EditorChatRuntime(value,{save:async()=>{},release:async()=>{}} as never,{webview:{postMessage:async()=>true}},manager as never,async()=>{},async()=>{});
    const owned=runtime as any; let live=0, starts=0; const seen:number[]=[];
    t.mock.method(ChatCliConfigService.prototype,'getConfig',()=>({cliPath:'/fixture',cliEnv:{},cliArgs:[]}) as never);
    t.mock.method(require('../../chat/cli/nativeCompactionProbe'),'probeCliVersion',async()=> '2.1.303');
    t.mock.method(owned.service,'restore',async()=>{});
    t.mock.method(owned.relay,'start',async()=>{live=++starts;});
    t.mock.method(owned.relay,'dispose',()=>{live=0;});
    t.mock.method(owned,'ensureCli',async()=>{seen.push(live);if(value.settings.normalModel!=='p/valid')throw Error('invalid model');});
    try {
        await assert.rejects(runtime.start(),/invalid model/); await new Promise<void>(r=>setImmediate(r));
        await runtime.receive({type:'model/select',providerId:'p',modelId:'valid'}); await runtime.start();
        assert.deepEqual(seen,[1,2]);assert.equal(live,2);
    } finally {await runtime.close();}
});
