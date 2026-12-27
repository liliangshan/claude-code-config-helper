/** @file Real child-process tests for concurrent editor lifetimes; no paid model or extension installation. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import { randomUUID } from 'node:crypto';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { EditorConversationStore, type EditorConversation } from '../store';
import { ImageResultReceipts } from '../../imageTools/delivery';
const stub = installVscodeStub({ values: { claudeCodeConfigHelper: {} } });
const { EditorChatRuntime } = require('../runtime') as typeof import('../runtime');
const { ChatCliConfigService } = require('../../chat/cli/cliConfig') as typeof import('../../chat/cli/cliConfig');

test('left user messages render before slow CLI startup and are not delayed by process initialization', async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-left-immediate-send-'));
    const executable = path.join(cwd, 'cli');
    await fs.copyFile(path.resolve(__dirname, '../../../fixtures/editor-chat-cli.cjs'), executable); await fs.chmod(executable, 0o700);
    stub.workspaceFolderFsPath = cwd;
    t.mock.method(ChatCliConfigService.prototype, 'getConfig', () => ({ enabled: true, cliPath: executable, cwd, cliArgs: [], cliEnv: { CLAUDE_CONFIG_DIR: path.join(cwd, 'config') }, transport: 'streamJsonStdio' as const }));
    const manager = { getProvider: () => ({ enabled: true }), getProviderModel: (_p: string, id: string) => ({ modelId: id, contextLength: 200000 }), isModelEnabled: () => true,
        getGlobalSystemPrompt: () => '', getWorkspaceSystemPrompt: () => '', getResolvedUiLanguage: () => 'en', listProviders: () => [] } as unknown as import('../../configManager').ConfigManager;
    const value: EditorConversation = { version: 1, conversationId: randomUUID(), cwd, title: 'Left', revision: 0, createdAt: Date.now(), updatedAt: Date.now(), messages: [], lastRunState: 'idle',
        settings: { normalModel: 'p/m', taskFlowModel: '', compactionModel: '', reasoningEffort: 'auto', permissionMode: 'acceptEdits', subagentsEnabled: false, autoCompactEnabled: false, codePreviewEnabled: false, cacheTtl: 'default' } };
    const store = new EditorConversationStore(cwd, value.conversationId); await store.acquire(); await store.save(value);
    const received: any[] = []; const panel = { webview: { postMessage: async (message: any) => { received.push(message.message ?? message); return true; } } } as any;
    const runtime = new EditorChatRuntime(value, store, panel, manager, async () => {}, async () => {});
    const ensure = t.mock.method(runtime as any, 'ensureCli', async () => { await new Promise(resolve => setTimeout(resolve, 150)); await (runtime as any).startCli(); });
    try {
        const sending = runtime.send('left immediate message');
        await new Promise(resolve => setTimeout(resolve, 20));
        const appended = received.findIndex(message => message.type === 'message/append' && message.message?.role === 'user');
        assert.ok(appended >= 0, 'left user message is appended before slow CLI startup finishes');
        assert.equal((received[appended].message.text || received[appended].message.segments?.[0]?.text), 'left immediate message');
        await sending;
    } finally { ensure.mock.restore(); await runtime.close(); await fs.rm(cwd, { recursive: true, force: true }); }
});

/** A disabled saved model must not write stdin, erase the conversation, or replay work when repaired. */
test('left queue keeps failed text and history when its saved model is disabled', { timeout: 12000 }, async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-left-disabled-model-'));
    const executable = path.join(cwd, 'cli');
    const extension = require('../../runtime') as typeof import('../../runtime');
    const oldContext = extension.getExtensionContext();
    extension.setExtensionContext({ storageUri: {fsPath: cwd, toString: () => cwd}, workspaceState: {get: () => undefined, update: async () => {}} } as never);
    let runtime: InstanceType<typeof EditorChatRuntime> | undefined;
    try {
        await fs.copyFile(path.resolve(__dirname, '../../../fixtures/editor-chat-cli.cjs'), executable);
        await fs.chmod(executable, 0o700);
        t.mock.method(ChatCliConfigService.prototype, 'getConfig', () => ({enabled:true, cliPath:executable, cwd, cliArgs:[], cliEnv:{CLAUDE_CONFIG_DIR:path.join(cwd,'config')}, transport:'streamJsonStdio' as const}));
        const disabled = {modelId:'disabled', enabled:false}, valid = {modelId:'valid', enabled:true};
        const provider = {id:'p', name:'Offline fixture', enabled:true, models:[disabled,valid]};
        const manager = {getProvider:()=>provider, getProviderModel:(_p:string,id:string)=>provider.models.find(m=>m.modelId===id),
            isModelEnabled:(m?:typeof valid)=>!!m && m.enabled, listProviders:()=>[provider], getGlobalSystemPrompt:()=>'',
            getWorkspaceSystemPrompt:()=>'', getResolvedUiLanguage:()=> 'zh-cn'} as unknown as import('../../configManager').ConfigManager;
        const messages: EditorConversation['messages'] = [{id:'original', role:'assistant', createdAt:1, segments:[{kind:'markdown',text:'Original reply'}]}];
        const original = structuredClone(messages[0]);
        const value: EditorConversation = { version:1, conversationId:randomUUID(), cwd, title:'Fixture', revision:0, createdAt:1, updatedAt:1, messages, lastRunState:'idle',
            settings:{normalModel:'p/disabled',taskFlowModel:'',compactionModel:'',reasoningEffort:'auto',permissionMode:'acceptEdits',subagentsEnabled:false,autoCompactEnabled:false,codePreviewEnabled:false,cacheTtl:'default'} };
        const store = new EditorConversationStore(cwd, value.conversationId);
        await store.acquire(); await store.save(value);
        const frames:any[] = [], left = {webview:{postMessage:async (e:any)=>{frames.push(e.message);return true;}}};
        const r = runtime = new EditorChatRuntime(value, store, left, manager, async()=>{}, async()=>{});
        r.attachPresentation('left:fixture',left);
        await r.ready(false,'left:fixture');
        const state = () => frames.filter(m=>m.type==='queue/snapshot').at(-1)?.snapshot;
        const queueId = state().queueId;
        const submit = (id:string,text:string) => r.receive({type:'queue/submit',queueId,submissionId:id,draftRevision:1,text},'left:fixture');
        frames.length=0;
        await submit('failed','Keep this unsent task');
        assert.equal(state().paused,'failed');
        assert.equal(state().items[0].state,'failed'); assert.equal(state().items[0].text,'Keep this unsent task');
        assert.equal(state().queueId,queueId);
        assert.equal(frames.filter(m=>m.type==='toast').length,1);
        assert.match(frames.find(m=>m.type==='toast').text,/已禁用.*普通/);
        assert.ok(!frames.some(m=>['session/init','message/append','message/patch'].includes(m.type)));
        assert.deepEqual(value.messages,[original]); assert.deepEqual((await store.load()).messages,[original]);
        assert.equal((r as any).cli,undefined);
        await r.receive({type:'model/select',providerId:'p',modelId:'valid'},'left:fixture');
        assert.equal(value.settings.normalModel,'p/valid');
        assert.deepEqual(value.messages,[original]); assert.equal(state().paused,'failed');
        await r.receive({type:'queue/resume',queueId,version:state().version},'left:fixture');
        await submit('new','Explicit new task');
        const end=Date.now()+4000;
        while (Date.now()<end && !value.messages.some(m=>m.segments.some(s=>s.text==='Reply Explicit new task'))) await new Promise(resolve=>setTimeout(resolve,10));
        assert.deepEqual(value.messages.filter(m=>m.role==='user').map(m=>m.text),['Explicit new task']);
        assert.ok(value.messages.some(m=>m.segments.some(s=>s.text==='Reply Explicit new task')));
        assert.deepEqual(value.messages[0],original);
        assert.ok(state().items.some((i:any)=>i.state==='failed'&&i.text==='Keep this unsent task'));
    } finally {
        try { await runtime?.close(); } finally { extension.setExtensionContext(oldContext); await fs.rm(cwd,{recursive:true,force:true}); }
    }
});

/** An already-open independent conversation must reflect model toggles without saving settings or starting its CLI. */
test('open independent model pickers follow the provider catalog and reject stale selections', async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-model-catalog-'));
    const model = { modelId: 'vendor/m', displayName: 'Alias', enabled: true, isUserSelectable: true };
    const provider = { id: 'p', name: 'Provider', enabled: true, models: [model] };
    let changed: (() => void) | undefined;
    const manager = { getResolvedUiLanguage: () => 'en', listProviders: () => [provider], getProvider: () => provider,
        onDidChangeProviders(fn: () => void) { changed = fn; return { dispose() { changed = undefined; } }; } } as unknown as import('../../configManager').ConfigManager;
    const data: EditorConversation = { version: 1, conversationId: randomUUID(), cwd, title: 'Picker', revision: 0, createdAt: 1, updatedAt: 1, messages: [], lastRunState: 'idle',
        settings: { normalModel: 'p/vendor/m', taskFlowModel: '', compactionModel: '', reasoningEffort: 'auto', permissionMode: 'acceptEdits', subagentsEnabled: false, autoCompactEnabled: false, codePreviewEnabled: false, cacheTtl: 'default' } };
    const store = new EditorConversationStore(cwd, data.conversationId); await store.acquire();
    const messages: any[] = [];
    const runtime = new EditorChatRuntime(data, store, { webview: { postMessage: async envelope => { messages.push(envelope.message); return true; } } }, manager, async () => {}, async () => {});
    t.mock.method(ChatCliConfigService.prototype, 'getConfig', () => ({ cliPath: '/fixture' }) as any);
    const saved = JSON.stringify(data.settings);
    try {
        await runtime.ready(); messages.length = 0;
        for (const [providerEnabled, modelEnabled, visible] of [[true, false, true], [false, true, true], [true, true, false], [true, true, true]]) {
            provider.enabled = providerEnabled; model.enabled = modelEnabled; model.isUserSelectable = visible;
            changed!();
            assert.equal(messages.length, 1); const snapshot = messages.pop(); assert.equal(snapshot.type, 'models/snapshot');
            const eligible = providerEnabled && modelEnabled && visible;
            for (const field of ['normalModels', 'taskFlowModels', 'compactionModels']) {
                assert.deepEqual(snapshot[field].map((m: any) => m.modelId), eligible ? ['vendor/m'] : []);
            }
            if (!eligible) await assert.rejects(runtime.receive({ type: 'models/applyPair', normal: null, taskFlow: null, compaction: { providerId: 'p', modelId: 'vendor/m' } }), /Invalid model selection/);
            assert.equal(JSON.stringify(data.settings), saved);
        }
    } finally { await runtime.close(); await fs.rm(cwd, { recursive: true, force: true }); }
    assert.equal(changed, undefined);
});

/** Preserve the original real-child-process coverage for concurrent editor lifetimes. */
test('parallel editor messages, settings, closing and resume do not affect another CLI', { timeout: 15000 }, async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-cli-'));
    const executable = path.join(cwd, 'cli');
    await fs.copyFile(path.resolve(__dirname, '../../../fixtures/editor-chat-cli.cjs'), executable); await fs.chmod(executable, 0o700);
    stub.workspaceFolderFsPath = cwd;
    t.mock.method(ChatCliConfigService.prototype, 'getConfig', () => ({ enabled: true, cliPath: executable, cwd, cliArgs: [], cliEnv: { CLAUDE_CONFIG_DIR: path.join(cwd, 'config') }, transport: 'streamJsonStdio' as const }));
    const manager = { getProvider: () => ({ enabled: true }), getProviderModel: (_p: string, id: string) => ({ modelId: id, contextLength: 200000 }), isModelEnabled: () => true,
        getGlobalSystemPrompt: () => '', getWorkspaceSystemPrompt: () => '', getResolvedUiLanguage: () => 'en', listProviders: () => [] } as unknown as import('../../configManager').ConfigManager;
    const runtimes: InstanceType<typeof EditorChatRuntime>[] = [];
    const data: EditorConversation[] = [];
    /** Create a detached panel and owned conversation for the test. */
    async function create(existing?: EditorConversation) {
        const value: EditorConversation = existing ?? { version: 1, conversationId: randomUUID(), cwd, title: 'Chat', revision: 0, createdAt: Date.now(), updatedAt: Date.now(), messages: [], lastRunState: 'idle',
            settings: { normalModel: 'p/m', taskFlowModel: '', compactionModel: '', reasoningEffort: 'auto', permissionMode: 'acceptEdits', subagentsEnabled: false, autoCompactEnabled: false, codePreviewEnabled: false, cacheTtl: 'default' } };
        const store = new EditorConversationStore(cwd, value.conversationId); await store.acquire(); if (!existing) await store.save(value);
        const received: any[] = [];
        const panel = { title: 'Chat', webview: { postMessage: async (m: unknown) => { received.push(m); return true; } } } as unknown as import('vscode').WebviewPanel;
        const runtime = new EditorChatRuntime(value, store, panel, manager, async () => {}, async () => {});
        runtimes.push(runtime); data.push(value); await runtime.start(); return { runtime, received, store, value };
    }
    /** Wait on an explicit persisted terminal state, not an arbitrary startup delay. */
    async function idle(value: EditorConversation) {
        const end = Date.now() + 4000;
        while (value.lastRunState === 'running' && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(value.lastRunState, 'idle');
    }
    try {
        const a = await create(), b = await create();
        await Promise.all([a.runtime.send('A'), b.runtime.send('B')]); await Promise.all([idle(a.value), idle(b.value)]);
        assert.equal((a.runtime as any).relay.active, true, 'A live idle CLI keeps its capability after the final result');
        assert.equal((b.runtime as any).relay.active, true);
        assert.notEqual(a.value.cliSessionId, b.value.cliSessionId);
        assert.ok(a.value.messages.some(m => m.segments.some(s => s.text === 'Reply A')));
        assert.ok(!a.value.messages.some(m => m.segments.some(s => s.text === 'Reply B')));
        const imageScope = { cwd, id: 'a'.repeat(64), title: 'Chat' };
        const generatedImageId = randomUUID();
        const imageTask = { version: 1, taskId: `20261002T081530123Z_${randomUUID()}`, scopeId: imageScope.id, operation: 'generate', prompt: 'image', model: 'test-image', size: '1x1', configRevision: 1, status: 'succeeded', createdAt: 1, finishedAt: 2,
            images: [{ id: generatedImageId, relativePath: `images/${generatedImageId}.png`, mimeType: 'image/png', bytes: 8 }] };
        const receipts = new Map<string, boolean>();
        (a.runtime as any).imageReceipts = new ImageResultReceipts({ get: (key: string, fallback: boolean) => receipts.get(key) ?? fallback, update: async (key: string, value: boolean) => { receipts.set(key, value); } } as any);
        const scopeStub = t.mock.method(a.runtime as any, 'imageTaskScope', async () => imageScope);
        try {
            const cliBefore = (a.runtime as any).cli, otherBefore = JSON.stringify(b.value.messages);
            a.value.draft = { text: 'unsent draft', attachments: [] };
            (a.runtime as any).busy = true; assert.equal(await (a.runtime as any).appendImageResult(imageScope, imageTask), false); (a.runtime as any).busy = false;
            assert.equal(await (a.runtime as any).appendImageResult(imageScope, imageTask), true); await idle(a.value);
            assert.equal(await (a.runtime as any).appendImageResult(imageScope, imageTask), true);
            assert.equal(a.value.messages.filter(message => message.id === `image-result-${imageTask.taskId}`).length, 1);
            assert.equal(a.value.messages.find(message => message.id === `image-result-${imageTask.taskId}`)?.role, 'user');
            assert.ok(a.value.messages.some(message => message.role === 'assistant' && message.segments.some(segment => segment.text?.includes('Reply [image-generation-result]'))));
            const completed = a.value.messages.find(message => message.id === `image-result-${imageTask.taskId}`)!;
            const event = JSON.parse(completed.text!.slice('[image-generation-result]\n'.length));
            assert.equal(event.workspacePath, cwd); assert.equal(event.images[0].absolutePath, path.join(cwd, '.LLSOAI/openapi-image-generation/images', `${generatedImageId}.png`));
            assert.equal(event.images[0].fileUri, require('node:url').pathToFileURL(event.images[0].absolutePath).toString());
            assert.equal((a.runtime as any).cli, cliBefore); assert.equal(a.value.draft?.text, 'unsent draft');
            assert.equal(JSON.stringify(b.value.messages), otherBefore);
            // finishTurn sets the in-memory idle flag before the terminal checkpoint
            // commits. Don't race the independent reader against that atomic rename.
            await a.store['queue'];
            assert.ok((await new EditorConversationStore(cwd, a.value.conversationId).load()).messages.some(message => message.id === `image-result-${imageTask.taskId}`));
            assert.equal(await (a.runtime as any).appendImageResult({ ...imageScope, id: 'b'.repeat(64) }, imageTask), false);
        } finally { scopeStub.mock.restore(); }
        const owner = a.runtime as any, originalCli = owner.cli, originalChild = originalCli.child;
        const oldRequestSettings = owner.relay.settings;
        await a.runtime.receive({ type: 'codePreview/select', enabled: true });
        await a.runtime.receive({ type: 'reasoningEffort/select', effort: 'high' });
        await a.runtime.receive({ type: 'cacheTtl/select', ttl: '1h' });
        await a.runtime.receive({ type: 'subagents/select', enabled: true });
        // A later ordinary send also takes this fast path, not just the settings handler.
        await owner.ensureCli();
        assert.ok(originalCli.isRunning()); assert.ok(owner.cli === originalCli && owner.cli.child === originalChild);
        assert.deepEqual([owner.relay.settings.reasoningEffort, owner.relay.settings.cacheTtl, owner.relay.settings.subagentsEnabled], ['high', '1h', true]);
        assert.equal(oldRequestSettings.reasoningEffort, 'auto'); assert.equal(b.value.settings.reasoningEffort, 'auto');
        const savedRevision = a.value.revision;
        const badArgs = t.mock.method(ChatCliConfigService.prototype, 'getConfig', () => ({cliPath:executable, cliEnv:{CLAUDE_CONFIG_DIR:path.join(cwd,'config')}, cliArgs:['--continue']}) as any);
        try { await assert.rejects(a.runtime.receive({type:'permissionMode/select', mode:'bypassPermissions'}), /conflicting arguments/); }
        finally { badArgs.mock.restore(); }
        assert.equal(a.value.settings.permissionMode, 'acceptEdits'); assert.equal(a.value.revision, savedRevision);
        const conflict = t.mock.method(require('../../chat/cli/nativeCompactionProbe'), 'probeNativeCompactionConflicts', async () => ['autoCompactEnabled']);
        try { await assert.rejects(a.runtime.receive({type:'autoCompact/select', enabled:true}), /Auto compact unavailable: .*autoCompactEnabled/); }
        finally { conflict.mock.restore(); }
        assert.equal(a.value.settings.autoCompactEnabled, false); assert.equal(a.value.revision, savedRevision);
        assert.ok(owner.cli === originalCli && originalCli.isRunning());
        await Promise.all([a.runtime.send('slow A'), b.runtime.send('slow B')]); await a.runtime.close(); await idle(b.value);
        assert.ok(b.value.messages.some(m => m.segments.some(s => s.text === 'Reply slow B')));
        const loaded = await new EditorConversationStore(cwd, a.value.conversationId).load();
        assert.equal(loaded.settings.reasoningEffort, 'high'); assert.equal(loaded.lastRunState, 'interrupted');
        const restored = await create(loaded); assert.equal(restored.value.cliSessionId, loaded.cliSessionId);
        await restored.runtime.send('Restored'); await idle(restored.value);
        const conversationId = restored.value.conversationId, previousCli = restored.value.cliSessionId;
        const otherHistory = JSON.stringify(b.value.messages);
        const bProcess = (b.runtime as any).cli;
        const beforeRestart = JSON.stringify(restored.value.messages);
        const oldServer = (restored.runtime as any).relay.server;
        const visibleBefore = restored.received.length;
        await restored.runtime.receive({ type: 'cli/restart' });
        assert.notEqual((restored.runtime as any).relay.server, oldServer, 'Restart uses the owned relay-and-CLI flow');
        assert.equal(restored.value.cliSessionId, previousCli);
        assert.equal(JSON.stringify(restored.value.messages.slice(0, -6)), beforeRestart, 'Previous conversation messages are preserved');
        const notices = restored.value.messages.slice(-6).map(message => message.segments[0].text || '');
        assert.match(notices[0], /Stopping Claude CLI/);
        assert.match(notices[1], /Stopping local relay/);
        assert.match(notices[2], /Starting local relay/);
        assert.match(notices[3], /Local relay HTTP server started/);
        assert.match(notices[4], /Starting Claude CLI/);
        assert.match(notices[5], /restart completed/);
        assert.equal(notices.some(text => text.includes((restored.runtime as any).relay.url.split('/').at(-1))), false, 'Progress never exposes the relay capability');
        assert.equal(restored.received.slice(visibleBefore).filter(item => item.message.type === 'message/append').length, 6);
        assert.equal((b.runtime as any).cli, bProcess, 'Restarting A never replaces B CLI');
        assert.equal(JSON.stringify(b.value.messages), otherHistory);
        const relayAfterRestart = (restored.runtime as any).relay.server;
        const stopFailure = t.mock.method(restored.runtime as any, 'cancel', async () => { throw new Error('synthetic stop failure'); });
        const beforeFailure = restored.value.messages.length;
        try {
            await assert.rejects(restored.runtime.receive({ type: 'cli/restart' }), /synthetic stop failure/);
            const failures = restored.value.messages.slice(beforeFailure).map(message => message.segments[0].text || '');
            assert.equal(failures.some(text => text.includes('restart completed')), false);
            assert.ok(failures.some(text => text.includes('restart failed')));
            assert.equal((restored.runtime as any).relay.server, relayAfterRestart, 'Stop failure cannot start a replacement relay');
        } finally { stopFailure.mock.restore(); }
        // 仅写盘故障不应阻止真正的重启，不能清空旧历史、改换 SID 或误放行新的发送。
        await restored.store['queue'];
        const checkpoint=(await restored.store.load()).revision;
        const beforeDiskFailure=(restored.runtime as any).cli;
        const diskFailure=t.mock.method(restored.store,'save',async()=>{throw Error('synthetic checkpoint failure');});
        try {
            await restored.runtime.receive({type:'cli/restart'});
            assert.equal(beforeDiskFailure.isRunning(),false);
            assert.notEqual((restored.runtime as any).cli,beforeDiskFailure);
            assert.equal((restored.runtime as any).cli.isRunning(),true);
            assert.equal(restored.value.cliSessionId,previousCli);
            assert.equal((await restored.store.load()).revision,checkpoint);
            assert.match(restored.value.messages.at(-1)!.segments[0].text!,/restart completed/);
            assert.ok(restored.received.some(item=>item.message.type==='toast' && item.message.text.includes('synthetic checkpoint failure')));
            await assert.rejects(restored.runtime.send('must not be delivered'),/synthetic checkpoint failure/);
            assert.equal((b.runtime as any).cli,bProcess);
        } finally {diskFailure.mock.restore();}
        await b.runtime.send('B after A restart'); await idle(b.value);
        const bHistoryAfterRestart = JSON.stringify(b.value.messages);
        await restored.runtime.receive({ type: 'session/clear' });
        assert.equal(restored.value.conversationId, conversationId, 'New chat stays in the same tab');
        assert.equal(restored.value.settings.reasoningEffort, 'high');
        assert.equal(restored.value.messages.length, 0);
        await restored.runtime.send('Fresh'); await idle(restored.value);
        assert.notEqual(restored.value.cliSessionId, previousCli);
        const sid = randomUUID();
        const dir = path.join(cwd, 'config', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, `${sid}.jsonl`), [JSON.stringify({ type: 'custom-title', customTitle: 'Saved history' }), JSON.stringify({ type: 'user', uuid: randomUUID(), timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'old question' }] } })].join('\n'));
        await restored.runtime.receive({ type: 'sessions/list' });
        assert.ok(restored.received.some(item => item.message.type === 'sessions/list/result' && item.message.sessions.some((entry: any) => entry.sessionId === sid)));
        await restored.runtime.receive({ type: 'session/resume', sessionId: sid });
        assert.equal(restored.value.cliSessionId, sid);
        assert.ok(restored.value.messages.some(message => message.text === 'old question'));
        assert.equal(restored.received.filter(item => item.message.type === 'session/init').at(-1)?.message.replace, true);
        await fs.appendFile(path.join(dir, `${sid}.jsonl`), '\n' + JSON.stringify({ type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', content: 'History appended outside the Webview' } }));
        await restored.runtime.receive({ type: 'session/resume', sessionId: sid });
        assert.ok(restored.value.messages.some(message => message.segments.some(segment => segment.text === 'History appended outside the Webview')), 'Reselecting the current session rereads its native transcript');
        await fs.appendFile(path.join(dir, `${sid}.jsonl`), '\n' + JSON.stringify({ type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', content: 'History visible even if CLI restart fails' } }));
        const beforeFailedRestart = restored.received.length;
        const failedHistoryRestart = t.mock.method(restored.runtime as any, 'ensureCli', async () => { throw new Error('synthetic history restart failure'); });
        try {
            await assert.rejects(restored.runtime.receive({ type: 'session/resume', sessionId: sid }), /synthetic history restart failure/);
            const init = restored.received.slice(beforeFailedRestart).find(item => item.message.type === 'session/init')?.message;
            assert.equal(init?.replace, true);
            assert.ok(init.messages.some((message: any) => message.segments.some((segment: any) => segment.text === 'History visible even if CLI restart fails')), 'Loaded history is published before process startup');
        } finally { failedHistoryRestart.mock.restore(); }
        const historyBeforeMissing = JSON.stringify(restored.value.messages);
        await assert.rejects(restored.runtime.receive({ type: 'session/resume', sessionId: randomUUID() }), { code: 'ENOENT' });
        assert.equal(JSON.stringify(restored.value.messages), historyBeforeMissing, 'Unreadable history cannot clear the current conversation');
        assert.equal(restored.value.conversationId, conversationId);
        assert.equal(JSON.stringify(b.value.messages), bHistoryAfterRestart);
        const { setCliUpdateInProgress } = await import('../../setup/gate');
        const beforeUpdate = restored.value.cliSessionId;
        const settingsBeforeUpdate = JSON.stringify(restored.value.settings);
        await restored.runtime.send('slow update');
        setCliUpdateInProgress(true);
        try {
            assert.equal(await restored.runtime.prepareCliUpdate(), true);
            assert.equal(restored.value.lastRunState, 'interrupted');
            await assert.rejects(restored.runtime.send('blocked during update'), /update in progress/);
            const countBeforeRestart = restored.value.messages.length;
            await restored.runtime.applyCliUpdate(executable);
            assert.equal(restored.value.cliSessionId, beforeUpdate);
            assert.equal(JSON.stringify(restored.value.settings), settingsBeforeUpdate);
            assert.equal(restored.value.messages.length, countBeforeRestart, 'Restart never replays the interrupted prompt');
        } finally { setCliUpdateInProgress(false); }
        await restored.runtime.send('After update'); await idle(restored.value);
        assert.equal(restored.value.cliSessionId, beforeUpdate);
        const imageEntry = await import('../../imageTools/entry');
        let imageRevision = '1';
        t.mock.method(imageEntry, 'imageToolEnvironment', async () => ({ LLS_IMAGE_SUPPORTS_GIF: '1', LLS_IMAGE_CONFIG_REVISION: imageRevision }));
        const beforeImageRefresh = (restored.runtime as any).cli, historyBeforeImageRefresh = JSON.stringify(restored.value.messages);
        assert.equal(await (restored.runtime as any).refreshImageToolsCli(), true);
        assert.notEqual((restored.runtime as any).cli, beforeImageRefresh);
        assert.equal(restored.value.cliSessionId, beforeUpdate); assert.equal(JSON.stringify(restored.value.messages), historyBeforeImageRefresh);
        const afterImageRefresh = (restored.runtime as any).cli;
        assert.equal(await (restored.runtime as any).refreshImageToolsCli(), true); assert.equal((restored.runtime as any).cli, afterImageRefresh);
        await restored.runtime.send('slow GIF refresh'); imageRevision = '2';
        assert.equal(await (restored.runtime as any).refreshImageToolsCli(), false); assert.equal((restored.runtime as any).cli, afterImageRefresh);
        await idle(restored.value);
        assert.equal(await (restored.runtime as any).refreshImageToolsCli(), true); assert.notEqual((restored.runtime as any).cli, afterImageRefresh);
        assert.equal(restored.value.cliSessionId, beforeUpdate);
        await idle(restored.value);
        assert.equal((restored.runtime as any).relay.active, true);
        // 空闲进程退出后，遗留工具不再占用可变区，已确认的结果不变。
        const ownerRow=restored.value.messages.at(-1)!;
        ownerRow.segments.push({kind:'tool',id:'background',tool:{name:'Bash',status:'running'}},
            {kind:'tool',id:'done',tool:{name:'Read',status:'success',resultText:'saved'}});
        const idleCli = (restored.runtime as any).cli;
        const idleExit = new Promise<void>(resolve => idleCli.onExit(() => resolve()));
        idleCli.child.kill('SIGTERM'); await idleExit;
        await (restored.runtime as any).events;
        assert.equal(ownerRow.segments.at(-2)?.tool?.status,'interrupted');
        assert.equal(ownerRow.segments.at(-1)?.tool?.status,'success');
        assert.equal((await restored.store.load()).messages.at(-1)?.segments.at(-2)?.tool?.status,'interrupted');
        assert.equal((restored.runtime as any).relay.active, false, 'An idle CLI exit must revoke its capability too');
        assert.equal((b.runtime as any).relay.active, true, 'Another live conversation stays authorized');
        await restored.runtime.cancel();
        assert.equal(await (restored.runtime as any).refreshImageToolsCli(), true); assert.equal((restored.runtime as any).cli, undefined, 'Stopped chats are not automatically started');
    } finally { await Promise.all(runtimes.map(runtime => runtime.close())); await fs.rm(cwd, { recursive: true, force: true }); }
});

test('actual CLI authenticates through editor runtime without OAuth login', { skip: !process.env.CCAI_EDITOR_TEST_CLI, timeout: 30000 }, async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-auth-'));
    let requests = 0;
    const upstream = http.createServer((req, res) => {
        let body = ''; req.on('data', data => body += data); req.on('end', () => {
            requests++; const input = JSON.parse(body);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ id: `test-${requests}`, type: 'message', role: 'assistant', model: input.model,
                content: [{ type: 'text', text: 'EDITOR_AUTH_OK' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 3 } }));
        });
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as import('node:net').AddressInfo).port;
    t.mock.method(ChatCliConfigService.prototype, 'getConfig', () => ({ enabled: true, cliPath: process.env.CCAI_EDITOR_TEST_CLI!, cwd, cliArgs: ['--bare'], cliEnv: { CLAUDE_CONFIG_DIR: cwd, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, transport: 'streamJsonStdio' as const }));
    const manager = { getProvider: () => ({ enabled: true }), getProviderWithSecret: async () => ({ id: 'p', apiType: 'anthropic', enabled: true, baseUrl: `http://127.0.0.1:${port}`, apiKey: 'synthetic', models: [] }),
        getProviderModel: () => ({ modelId: 'synthetic', contextLength: 200000 }), isModelEnabled: () => true, getGlobalSystemPrompt: () => '', getWorkspaceSystemPrompt: () => '', getResolvedUiLanguage: () => 'en', listProviders: () => [] } as unknown as import('../../configManager').ConfigManager;
    const value: EditorConversation = { version: 1, conversationId: randomUUID(), cwd, title: 'Auth', revision: 0, createdAt: Date.now(), updatedAt: Date.now(), messages: [], lastRunState: 'idle',
        settings: { normalModel: 'p/synthetic', taskFlowModel: '', compactionModel: '', reasoningEffort: 'auto', permissionMode: 'acceptEdits', subagentsEnabled: false, autoCompactEnabled: false, codePreviewEnabled: false, cacheTtl: 'default' } };
    const store = new EditorConversationStore(cwd, value.conversationId); await store.acquire();
    const panel = { webview: { postMessage: async () => true } } as unknown as import('vscode').WebviewPanel;
    const runtime = new EditorChatRuntime(value, store, panel, manager, async () => {}, async () => {});
    try {
        await runtime.start(); await runtime.send('hi');
        const deadline = Date.now() + 20000;
        while (value.lastRunState === 'running' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(value.lastRunState, 'idle', JSON.stringify(value.messages));
        assert.ok(requests > 0); assert.ok(value.messages.some(m => m.segments.some(s => s.text?.includes('EDITOR_AUTH_OK'))), JSON.stringify(value.messages));
    } finally { await runtime.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())); await fs.rm(cwd, { recursive: true, force: true }); }
});

/** Exercise the installed runtime callbacks without starting a model request or another CLI process. */
test('editor compaction failure pauses only its owning turn and stale outcomes cannot fail a newer turn', { timeout: 10000 }, async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-compact-failure-'));
    const value: EditorConversation = { version: 1, conversationId: randomUUID(), cwd, title: 'Test', revision: 0, createdAt: Date.now(), updatedAt: Date.now(), messages: [], lastRunState: 'idle',
        settings: { normalModel: 'p/main', taskFlowModel: '', compactionModel: 'p/summary', reasoningEffort: 'auto', permissionMode: 'acceptEdits', subagentsEnabled: false, autoCompactEnabled: false, codePreviewEnabled: false, cacheTtl: 'default' } };
    const store = new EditorConversationStore(cwd, value.conversationId); await store.acquire();
    const received: any[] = [], manager = { getResolvedUiLanguage: () => 'en' } as any;
    const panel = { webview: { postMessage: async (message: unknown) => { received.push(message); return true; } } } as any;
    const runtime = new EditorChatRuntime(value, store, panel, manager, async () => {}, async () => {});
    const owned = runtime as any;
    const { createRequestUsageContext } = await import('../../relay/requestUsage');
    const input = { turnId: 'first', sessionId: 's', cliInstanceId: 'cli', route: 'normal', originalPrompt: 'test', deliveryState: 'accepted' as const };
    try {
        owned.recoveryIdentity = owned.recovery.beginTurn(input);
        const usage = createRequestUsageContext({ metadata: { session_id: 's' } }, 'normal', 'p', 'summary', true);
        owned.relay.onRequest(usage.requestId);
        owned.relay.onOutcome({ context: usage, status: 'error', retryable: false, mappedStatus: 400, upstreamStatus: 503 });
        assert.equal(owned.recovery.getSnapshot().state, 'non_retryable');
        assert.equal(owned.turnFailed, true); assert.equal(owned.flowPaused, true);
        assert.equal(received.filter(event => event.message.type === 'compaction/failed').length, 1);
        owned.recoveryIdentity = owned.recovery.beginTurn({ ...input, turnId: 'second' });
        const stale = createRequestUsageContext({ metadata: { session_id: 's' } }, 'normal', 'p', 'summary', true);
        owned.relay.onRequest(stale.requestId);
        owned.recoveryIdentity = owned.recovery.beginTurn({ ...input, turnId: 'third' });
        owned.turnFailed = false; owned.flowPaused = false;
        owned.relay.onOutcome({ context: stale, status: 'error', retryable: false, mappedStatus: 400 });
        assert.equal(owned.recovery.getSnapshot().state, 'awaiting_request');
        assert.equal(owned.turnFailed, false); assert.equal(owned.flowPaused, false);
        assert.equal(received.filter(event => event.message.type === 'compaction/failed').length, 1);
    } finally { await runtime.close(); await fs.rm(cwd, { recursive: true, force: true }); }
});

/** Native completion must release the real Webview controls without fabricating a summary or a new session. */
test('independent chat compaction matches the sidebar UI and only explicit success completes', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-compact-ui-'));
    const sessionId = randomUUID();
    const value: EditorConversation = { version: 1, conversationId: randomUUID(), cliSessionId: sessionId, cwd, title: 'Compaction', revision: 0,
        createdAt: Date.now(), updatedAt: Date.now(), lastRunState: 'idle',
        messages: [{ id: 'existing-message', role: 'user', createdAt: 1, text: 'Keep visible history', segments: [{ kind: 'text', text: 'Keep visible history' }] }],
        settings: { normalModel: 'p/main', taskFlowModel: '', compactionModel: 'p/summary', reasoningEffort: 'auto', permissionMode: 'acceptEdits', subagentsEnabled: false, autoCompactEnabled: false, codePreviewEnabled: false, cacheTtl: 'default' } };
    const store = new EditorConversationStore(cwd, value.conversationId); await store.acquire();
    const source = readFileSync(path.resolve(__dirname, '../../../media/chat/main.js'), 'utf8');
    const start = source.indexOf("            case 'compaction/started':");
    const end = source.indexOf("            case 'sessions/list/result':", start);
    assert.ok(start > 0 && end > start);
    const ui = { composerCompacting: false, meterCompacting: false, cards: [] as unknown[], errors: [] as string[] };
    const received: any[] = [];
    const panel = { webview: { postMessage: async (envelope: any) => {
        const message = envelope.message; received.push(message);
        if (message.type.startsWith('compaction/')) runInNewContext('switch (message.type) { ' + source.slice(start, end) + ' }', {
            message,
            setComposerCompacting: (active: boolean) => { ui.composerCompacting = active; },
            setTokenMeterCompacting: (active: boolean) => { ui.meterCompacting = active; },
            renderCompactionCard: (info: unknown) => { ui.cards.push(info); },
            showToast: (level: string, text: string) => { if (level === 'error') ui.errors.push(text); },
            t: (key: string) => key, tf: (_key: string, args: { error: string }) => args.error
        });
        return true;
    } } };
    const manager = { getResolvedUiLanguage: () => 'en' } as any;
    const runtime = new EditorChatRuntime(value, store, panel, manager, async () => {}, async () => {});
    const owned = runtime as any;
    const originalHistory = JSON.stringify(value.messages);
    try {
        await owned.onEvent({ type: 'compact/status', status: 'compacting', sessionId });
        assert.equal(ui.composerCompacting, true); assert.equal(ui.meterCompacting, true);
        await owned.onEvent({ type: 'compact/status', status: null, compactResult: 'success', sessionId });
        assert.deepEqual(received.at(-1), { type: 'compaction/finished', oldSessionId: sessionId, newSessionId: sessionId,
            beforeTokens: 0, afterTokens: 0, summary: '' });
        assert.equal(ui.composerCompacting, false); assert.equal(ui.meterCompacting, false);
        assert.deepEqual(ui.cards, [], 'Native status contains no measured token counts or summary for the legacy card');
        assert.deepEqual(ui.errors, []);
        const beforeNoResult = received.length;
        await owned.onEvent({ type: 'compact/status', status: null, sessionId });
        assert.equal(received.length, beforeNoResult, 'A status reset without a result cannot fabricate success');
        for (const [result, error] of [['failed', 'quota exceeded'], ['cancelled', undefined], ['unknown', undefined], ['success', 'summary rejected']]) {
            await owned.onEvent({ type: 'compact/status', status: 'compacting', sessionId });
            await owned.onEvent({ type: 'compact/status', status: null, compactResult: result, compactError: error, sessionId });
            assert.equal(received.at(-1).type, 'compaction/failed');
            assert.equal(ui.errors.at(-1), error || result);
            assert.equal(ui.composerCompacting, false); assert.equal(ui.meterCompacting, false);
        }
        assert.equal(received.filter(message => message.type === 'compaction/finished').length, 1);
        assert.deepEqual(ui.cards, []);
        assert.equal(value.cliSessionId, sessionId, 'Compaction retains the existing CLI session');
        assert.equal(JSON.stringify(value.messages), originalHistory, 'Native compaction never rewrites visible history');
    } finally { await runtime.close(); await fs.rm(cwd, { recursive: true, force: true }); }
});
