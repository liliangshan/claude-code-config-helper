/** @file Independent-chat completion regressions run the real CLI parser and composer state handlers. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { EditorConversationStore, type EditorConversation } from '../store';

installVscodeStub({ values: { claudeCodeConfigHelper: {} } });
const { EditorChatRuntime } = require('../runtime') as typeof import('../runtime');
const { StreamJsonCliAdapter } = require('../../chat/cli/cliAdapter') as typeof import('../../chat/cli/cliAdapter');
const source = readFileSync(path.resolve(__dirname, '../../../media/chat/main.js'), 'utf8');

/** Minimal composer control for running the production activity and action handlers. */
class ComposerControl {
    public dataset: Record<string, string> = {};
    public classList = { toggle() {} };
    public textContent = '';
    /** Accept accessibility labels while the fixture tracks activity separately. */
    public setAttribute(): void {}
}

/** Create an isolated owned runtime and connect its posted state to the actual composer implementation. */
async function fixture() {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-completion-'));
    const data: EditorConversation = { version: 1, conversationId: randomUUID(), cliSessionId: randomUUID(), cwd, title: 'Completion fixture',
        revision: 0, createdAt: Date.now(), updatedAt: Date.now(), lastRunState: 'idle', messages: [],
        settings: { normalModel: 'p/m', taskFlowModel: '', compactionModel: '', reasoningEffort: 'auto', permissionMode: 'acceptEdits',
            subagentsEnabled: false, autoCompactEnabled: false, codePreviewEnabled: false, cacheTtl: 'default' } };
    const store = new EditorConversationStore(cwd, data.conversationId); await store.acquire();
    const button = new ComposerControl();
    const state = { chatRunning: false, backendRunning: false, hasHostRunningState: false, compacting: false, attachments: [] };
    const queueControls = { active: false, controls(active: boolean) { this.active = active; } };
    const start = source.indexOf('    function setChatRunning(running) {');
    const end = source.indexOf('\n    /**', source.indexOf('    function setChatPendingFromMessage(', start));
    assert.ok(start > 0 && end > start);
    const ui = runInNewContext(source.slice(start, end) + '\n({setChatRunning,setChatPendingFromMessage});', {
        composerState: state, queuePanel: queueControls, desktopQueueView: true, composerEl: { value: 'fixture draft' }, pendingSidebarSend: undefined,
        document: { querySelector: () => null }, HTMLElement: ComposerControl, HTMLButtonElement: ComposerControl,
        composerShellEl: null, tokenMeterWrapEl: null, sendEl: button, applyRunningDisabledControls() {},
        closeTokenMeterPopover() {}, t: (key: string) => key
    });
    const posted: any[] = [];
    const runtime = new EditorChatRuntime(data, store, { webview: { postMessage: async (envelope: any) => {
        const message = envelope.message; posted.push(message);
        if (message.type === 'chat/running') { state.hasHostRunningState = true; state.backendRunning = message.running; ui.setChatRunning(message.running); }
        if (message.type === 'message/patch') ui.setChatPendingFromMessage(message.pending);
        return true;
    } } }, { getResolvedUiLanguage: () => 'en' } as any, async () => {}, async () => {});
    const owned = runtime as any;
    const adapter = new StreamJsonCliAdapter({ onChunk: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }), getCwd: () => cwd } as any);
    /** Begin a fresh local turn without spawning a CLI or contacting any provider. */
    function begin() {
        owned.busy = true; owned.turnFinished = false; owned.turnFailed = false; owned.relay.active = true;
        owned.assistant = { id: randomUUID(), role: 'assistant', createdAt: Date.now(), segments: [], pending: true };
        data.messages.push(owned.assistant); data.lastRunState = 'running'; state.backendRunning = true; ui.setChatRunning(true);
    }
    /** Parse real stdout records before delivering serialized events to the independent runtime. */
    async function feed(record: Record<string, unknown>) {
        for (const event of adapter.parseOutput({ source: 'stdout', text: JSON.stringify(record) + '\n', receivedAt: Date.now() })) await owned.onEvent(event);
    }
    /** Complete one CLI turn with explicit success; stream message_stop alone is not sufficient. */
    async function result() { await feed({ type: 'result', subtype: 'success', is_error: false, result: 'Finished', session_id: data.cliSessionId }); }
    /** Send an authoritative running-task list, including a valid empty snapshot. */
    async function snapshot(ids: string[], sessionId = data.cliSessionId) {
        await feed({ type: 'system', subtype: 'background_tasks_changed', session_id: sessionId,
            tasks: ids.map(task_id => ({ task_id, task_type: 'local_bash', description: 'Local fixture task' })) });
    }
    /** Send a partial background update without inventing missing status fields. */
    async function update(taskId: string, patch: Record<string, unknown>, sessionId = data.cliSessionId) {
        await feed({ type: 'system', subtype: 'task_updated', task_id: taskId, patch, session_id: sessionId });
    }
    /** Release only this test's runtime and temporary files, even after a failed assertion. */
    async function close() {
        adapter.dispose();
        try { await runtime.close(); } finally { await fs.rm(cwd, { recursive: true, force: true }); }
    }
    begin();
    return { runtime, owned, data, store, state, button, queueControls, posted, begin, feed, result, snapshot, update, close };
}

/** Cancelling a process retires every unfinished tool owned by it, not just the last assistant bubble. */
test('cancel patches interrupted tools and preserves confirmed history on disk', async () => {
    const f = await fixture();
    try {
        const first = f.data.messages[0];
        first.pending = false;
        first.segments.push({ id: 'early', kind: 'tool', tool: { name: 'Read', status: 'running' } });
        f.begin();
        const last = f.data.messages[1];
        last.segments.push({ id: 'done', kind: 'tool', tool: { name: 'Read', status: 'success' } },
            { id: 'live', kind: 'tool', tool: { name: 'Bash', status: 'pending' } });
        await f.runtime.cancel(true);
        const saved = await f.store.load();
        assert.equal(saved.lastRunState, 'interrupted');
        assert.equal(saved.messages[1].pending, false);
        assert.deepEqual(saved.messages.flatMap(row => row.segments.map(s => s.tool?.status)), ['interrupted', 'success', 'interrupted']);
        const patches = f.posted.filter(message => message.type === 'message/patch');
        assert.deepEqual(patches.map(message => message.id), [first.id, last.id]);
        assert.deepEqual(patches.flatMap(message => message.segments.map((s: any) => s.id)), ['early', 'live']);
        assert.ok(patches.every(message => message.pending === false && message.append === true));
    } finally { await f.close(); }
});

/** Both checkpoint failures must be reported without retaining the stopped runtime's exclusive lock. */
for (const stage of ['persist', 'wakeup'] as const) test(`close releases history ownership after ${stage} fails`, async t => {
    const f = await fixture();
    try {
        await f.owned.persist();
        if (stage === 'persist') t.mock.method(f.owned, 'persist', async () => { throw Error(stage); });
        else t.mock.method(f.owned.wakeupStore, 'saveAll', async () => { throw Error(stage); });
        await assert.rejects(f.runtime.close(), new RegExp(stage));
        assert.ok(f.runtime.ownershipReleased);
        const next = new EditorConversationStore(f.data.cwd, f.data.conversationId);
        await next.acquire();
        try { assert.equal((await next.load()).conversationId, f.data.conversationId); } finally { await next.release(); }
    } finally { await f.close().catch(() => {}); }
});

/** Remote question replies share the local pending request and await the original adapter's confirmed write. */
test('parallel AskUserQuestion accepts remote selections once and closes the local dialog', async () => {
    const f=await fixture();const replies:any[]=[];
    f.owned.adapter={respondToToolPermissionConfirmed:async(id:string,response:unknown)=>{replies.push({id,response});},respondToToolPermission:(id:string,response:unknown)=>{replies.push({id,response});},dispose(){}};
    try {
        const input={questions:[{question:'Choose?',options:[{label:'A'},{label:'B'}]}]};
        await f.owned.onEvent({type:'tool/permissionRequest',requestId:'local-ask',toolName:'AskUserQuestion',input});
        const viewId=f.posted.find(m=>m.type==='askUser/request').requestId;
        const question=f.runtime.remoteQuestions()[0];assert.ok(question);
        await f.runtime.answerRemoteQuestion(question.id,[{selected:[1]}],'notes');
        assert.equal(replies.length,1);assert.deepEqual({...replies[0].response.updatedInput.answers},{'Choose?':'B'});
        assert.deepEqual(replies[0].response.updatedInput.annotations,{'Choose?':{notes:'notes'}});
        assert.ok(f.posted.some(message=>message.type==='askUser/closed'&&message.requestId===viewId));
        await f.runtime.receive({type:'askUser/answers',requestId:viewId,route:'normal',answers:{'Choose?':'A'}});
        assert.equal(replies.length,1);assert.deepEqual(f.runtime.remoteQuestions(),[]);
    } finally {await f.close();}
});

/** Missing input is a valid case for ordinary approvals, never an implicit answer to a malformed question. */
test('parallel malformed AskUserQuestion is denied even in bypass mode, and argument-free tools can be declined', async () => {
    const f = await fixture();
    const window = require('vscode').window, previous = window.showWarningMessage;
    const replies: string[] = [];
    f.owned.adapter = {respondToToolPermission: (_id: string, reply: {behavior: string}) => replies.push(reply.behavior), dispose() {}};
    try {
        f.owned.applied = JSON.stringify({permissionMode:'bypassPermissions'});
        await f.owned.onEvent({type:'tool/permissionRequest',requestId:'invalid',toolName:'AskUserQuestion'});
        assert.deepEqual(f.runtime.remoteQuestions(), []);
        f.owned.applied = JSON.stringify({permissionMode:'acceptEdits'});
        window.showWarningMessage = async (message: string) => { assert.match(message,/无参数/); return undefined; };
        await f.owned.onEvent({type:'tool/permissionRequest',requestId:'no-args',toolName:'Other'});
        assert.deepEqual(replies,['deny','deny']); assert.equal(f.runtime.remoteWaitingApproval(),false);
    } finally {window.showWarningMessage=previous; await f.close();}
});

/** Left/editor browsers bypass only the extension's duplicate modal; unrelated tools still require confirmation. */
test('independent browser permissions skip extension confirmation without approving other tools', async () => {
    const f = await fixture();
    const vscode = require('vscode') as typeof import('vscode');
    const { BROWSER_TOOL_SCHEMAS, BROWSER_FULL_TOOL_PREFIX } = await import('../../browserTools/tools');
    const previous = vscode.window.showWarningMessage;
    const responses: Array<{ id: string; response: any }> = [];
    let prompts = 0;
    (vscode.window as any).showWarningMessage = async () => { prompts++; return undefined; };
    f.owned.adapter = { respondToToolPermission: (id: string, response: unknown) => responses.push({ id, response }), dispose() {} };
    f.owned.applied = JSON.stringify({ permissionMode: 'acceptEdits' });
    try {
        for (const [index, tool] of BROWSER_TOOL_SCHEMAS.entries()) {
            const input = { url: 'https://example.invalid/', script: 'return page.title();' };
            await f.owned.onEvent({ type: 'tool/permissionRequest', requestId: 'browser-' + index, toolName: BROWSER_FULL_TOOL_PREFIX + tool.name, input });
            assert.equal(responses.at(-1)?.response.behavior, 'allow');
            assert.equal(responses.at(-1)?.response.updatedInput, input);
        }
        assert.equal(prompts, 0);
        for (const toolName of ['Bash', 'mcp__other__browser_open', 'mcp__llsccaiBrowser__browser_unknown']) {
            await f.owned.onEvent({ type: 'tool/permissionRequest', requestId: toolName, toolName, input: {} });
            assert.equal(responses.at(-1)?.response.behavior, 'deny');
        }
        assert.equal(prompts, 3);
        assert.equal(f.data.settings.permissionMode, 'acceptEdits');
        assert.equal(f.runtime.remoteWaitingApproval(), false);
    } finally { (vscode.window as any).showWarningMessage = previous; await f.close(); }
});

/** Tool-name updates publish immediately, remain local to their runtime and clear on actual completion. */
test('independent tool progress exposes names only and notifies without waiting for a checkpoint', async () => {
    const f = await fixture(), other = await fixture();
    const { onRemoteChange } = await import('../../remoteWorkspace/registry');
    let changes = 0; const release = onRemoteChange(() => { changes++; });
    try {
        f.data.messages.unshift({ id: 'user', role: 'user', text: 'PRIVATE', segments: [], createdAt: 1 });
        await f.owned.onEvent({ type: 'segments', segments: [{ id: 'tool-one', kind: 'tool', tool: { name: 'Read', status: 'running', input: { file_path: '/private' }, resultText: 'SECRET' } }] });
        assert.deepEqual(f.runtime.remoteToolNames(), ['Read']); assert.deepEqual(other.runtime.remoteToolNames(), []); assert.ok(changes > 0);
        const beforeResult = changes;
        await f.owned.onEvent({ type: 'segments', segments: [{ id: 'tool-one', kind: 'tool', tool: { name: 'Read', status: 'success', resultText: 'Read output' } }] });
        assert.ok(changes > beforeResult, 'A result for the same tool must publish before the next checkpoint');
        const { visibleRecords } = await import('../../remoteWorkspace/service');
        assert.equal(visibleRecords(f.data.messages).find(record => record.role === 'tool')?.toolResult, 'Read output');
        await f.result(); assert.deepEqual(f.runtime.remoteToolNames(), []);
        f.data.messages.push({ id: 'next-user', role: 'user', segments: [], createdAt: 2 }); f.begin();
        assert.deepEqual(f.runtime.remoteToolNames(), []);
        await f.owned.onEvent({ type: 'segments', segments: [{ id: 'tool-two', kind: 'tool', tool: { name: 'Bash', status: 'running' } }] });
        assert.deepEqual(f.runtime.remoteToolNames(), ['Bash']);
        await f.runtime.cancel(); assert.deepEqual(f.runtime.remoteToolNames(), []);
    } finally { release(); await f.close(); await other.close(); }
});

/** A streamed explicit path must invalidate only its owning independent chat's transcript before results arrive. */
test('independent path-only updates publish without exposing other tool inputs', async () => {
    const f = await fixture(), other = await fixture();
    const { onRemoteChange } = await import('../../remoteWorkspace/registry');
    const { visibleRecords } = await import('../../remoteWorkspace/service');
    let changes = 0; const release = onRemoteChange(() => { changes++; });
    try {
        await f.owned.onEvent({ type: 'segments', segments: [{ id: 'path-call', kind: 'tool', tool: { name: 'Edit', status: 'running', input: {} } }] });
        const before = changes, id = visibleRecords(f.data.messages).find(record => record.role === 'tool')!.id;
        await f.owned.onEvent({ type: 'segments', segments: [{ id: 'path-call', kind: 'tool', tool: { name: 'Edit', status: 'running', input: { file_path: '/work/parallel.ts', new_string: 'PRIVATE_CHANGE' } } }] });
        const record = visibleRecords(f.data.messages).find(record => record.role === 'tool')!;
        assert.ok(changes > before); assert.equal(record.id, id); assert.deepEqual(record.toolPaths, ['/work/parallel.ts']);
        assert.equal(record.toolResult, undefined); assert.doesNotMatch(JSON.stringify(record), /PRIVATE_CHANGE/);
        assert.equal(visibleRecords(other.data.messages).some(item => item.toolPaths?.length), false);
    } finally { release(); await f.close(); await other.close(); }
});

/** Late result patches must update the original call rather than append a duplicate under a later turn. */
test('late parallel tool results keep their original assistant ownership', async () => {
    const f = await fixture();
    try {
        const original = f.owned.assistant;
        await f.owned.onEvent({ type: 'segments', segments: [{ id:'old-call',requestId:'old-request',kind:'tool',tool:{name:'Read',status:'running'} }] });
        await f.result();
        f.data.messages.push({id:'new-user',role:'user',segments:[],createdAt:2});f.begin();
        await f.owned.onEvent({ type: 'segments', segments: [{ id:'old-call',requestId:'old-request',kind:'tool',tool:{name:'Read',status:'success',resultText:'late result'} }] });
        const { visibleRecords } = await import('../../remoteWorkspace/service');
        const tools = visibleRecords(f.data.messages).filter(record=>record.role==='tool');
        assert.equal(tools.length,1);assert.equal(tools[0].toolResult,'late result');
        assert.equal(original.segments[0].tool.resultText,'late result');assert.equal(f.owned.assistant.segments.length,0);
    } finally { await f.close(); }
});

/** Local completion metadata follows the foreground result, not the lifetime of a job. */
test('independent notification settles once before background exit and records explicit cancellation only after stop', async () => {
    const f = await fixture();
    try {
        f.owned.notificationRuns.begin(f.runtime.remoteTarget());
        await f.snapshot(['notification-background']);
        await f.result();
        assert.equal(f.runtime.runCompletions().length, 1);
        assert.equal(f.runtime.remoteTurnBusy(), false);
        assert.equal(f.runtime.remoteBusy(), true);
        await f.update('notification-background', { status: 'completed' });
        const events = f.runtime.runCompletions();
        assert.equal(events.length, 1);
        assert.equal(events[0].status, 'succeeded');
        assert.equal(events[0].result, 'Finished');
        f.runtime.acknowledgeRun(events[0].runId);
        f.owned.notificationRuns.begin(f.runtime.remoteTarget());
        Object.assign(f.owned.manager, { getProvider: () => ({enabled:true}), getProviderModel: () => ({}), isModelEnabled: () => true });
        await f.runtime.cancel(true);
        assert.equal(f.runtime.remoteRunID(), '');
        assert.equal(f.runtime.remoteReady(), true, 'A completed local stop must allow a new remote turn on this target');
        assert.equal(f.runtime.runCompletions()[0].status, 'cancelled');
    } finally { await f.close(); }
});

/** A remote result must require the same CLI completion evidence and must not include visible thinking. */
test('remote outcome waits for true completion and preserves command identity', async () => {
 const f=await fixture();
 try{
  f.owned.remoteCommand='remote-fixture';
  await f.owned.onEvent({type:'segments',segments:[{kind:'markdown',text:'PRIVATE_THINKING',thinking:{text:'PRIVATE_THINKING',complete:true}},{kind:'markdown',text:'Visible final result'}]});
  await f.snapshot(['background']);await f.result();assert.equal(Boolean(f.runtime.remoteOutcome),true);
  await f.update('background',{status:'completed'});
  assert.equal(f.runtime.remoteOutcome?.commandId,'remote-fixture');assert.equal(f.runtime.remoteOutcome?.status,'succeeded');
  assert.equal(f.runtime.remoteOutcome?.text,'Visible final result\nFinished');
  assert.equal(f.runtime.remoteOutcome?.text.includes('PRIVATE_THINKING'),false);
  assert.equal(f.runtime.remoteOutcome?.finalReply,'Visible final result\nFinished');
  f.runtime.acknowledgeRemote('different');assert.ok(f.runtime.remoteOutcome);
  f.runtime.acknowledgeRemote('remote-fixture');assert.equal(f.runtime.remoteOutcome,undefined);
 }finally{await f.close();}
});

/** A queued local wakeup survives a remote turn and cannot overwrite its pending result receipt. */
test('remote completion delivers queued local wakeups without workspace reservation errors', async t => {
    const f = await fixture();
    const delivered: string[] = [];
    t.mock.method(f.runtime, 'send', async (text: string, _a: unknown, _c: unknown, _image: unknown, observe: import('../../chat/cli/types').CliWriteObserver) => {
        assert.equal(f.runtime.remoteOutcome?.commandId, 'remote-wakeup-fixture');
        observe('attempted'); delivered.push(text); observe('confirmed');
    });
    try {
        f.owned.remoteCommand = 'remote-wakeup-fixture';
        const phases: string[] = [];
        const delivering = f.owned.wakeups.onFire({prompt:'queued local wakeup'}, (phase: string) => phases.push(phase));
        assert.deepEqual(phases, []);
        assert.equal(delivered.length, 0);
        await f.result();
        await delivering;
        assert.deepEqual(phases, ['attempted', 'confirmed']);
        assert.deepEqual(delivered, ['queued local wakeup']);
        const outcome = JSON.stringify(f.runtime.remoteOutcome);
        assert.equal(f.runtime.remoteOutcome?.status, 'succeeded');
        await f.runtime.cancel();
        assert.equal(JSON.stringify(f.runtime.remoteOutcome), outcome);
        assert.equal(f.posted.some(message => message.type === 'toast'), false);
    } finally { await f.close(); }
});

/** A completed turn must not revoke a still-running CLI's private relay capability. */
test('completed left chat accepts late CLI messages without reopening the finished turn', async t => {
    const f = await fixture();
    const { AnthropicProxyAdapter } = await import('../../relay/anthropicProxy');
    const relay = f.owned.relay as import('../relay').EditorRelay;
    let forwarded = 0, upstreamStatus = 200;
    Object.assign(f.owned.manager, {
        getProviderWithSecret: async () => ({ id: 'p', enabled: true, apiType: 'anthropic', baseUrl: 'https://example.invalid' }),
        getProviderModel: () => ({}), isModelEnabled: () => true
    });
    t.mock.method(AnthropicProxyAdapter.prototype, 'handle', async (context: Parameters<InstanceType<typeof AnthropicProxyAdapter>['handle']>[0]) => {
        forwarded++;
        context.res.writeHead(upstreamStatus, { 'content-type': 'application/json' });
        context.res.end(JSON.stringify(upstreamStatus === 200 ? { type: 'message', content: [{ type: 'text', text: 'late fixture response' }] }
            : { error: { type: 'permission_error', message: 'Real provider refusal' } }));
    });
    try {
        await relay.start(); relay.configure(f.data.settings); relay.active = true; relay.sessionId = f.data.cliSessionId!;
        const originalUrl = relay.url;
        await f.result();
        assert.equal(f.owned.busy, false); assert.equal(f.button.textContent, '↑');
        const transcript = JSON.stringify(f.data.messages);
        const request = await fetch(`${originalUrl}/v1/messages?beta=true`, { method: 'POST', body: JSON.stringify({
            model: 'p/m', system: 'Generate a concise, sentence-case title for this conversation.',
            messages: [{ role: 'user', content: 'Summarize the finished local fixture.' }], max_tokens: 10
        }) });
        const body = await request.text();
        assert.equal(request.status, 200, body); assert.equal(forwarded, 1);
        await f.owned.events;
        assert.equal(relay.url, originalUrl); assert.equal(f.owned.busy, false);
        assert.equal(f.button.textContent, '↑'); assert.equal(f.owned.assistant.pending, false);
        assert.equal(f.data.lastRunState, 'idle'); assert.equal(f.owned.turnFailed, false);
        assert.equal(JSON.stringify(f.data.messages), transcript);
        assert.equal(f.posted.some(message => message.type === 'message/error'), false);
        upstreamStatus = 403;
        // Use a valid Messages envelope so the denial comes from the fixture upstream, not local validation.
        const upstreamDenied = await fetch(`${originalUrl}/v1/messages`, { method: 'POST', headers: { connection: 'close' }, body: JSON.stringify({model:'p/m',messages:[{role:'user',content:'fixture'}],max_tokens:8}) });
        assert.equal(upstreamDenied.status, 403); assert.equal((await upstreamDenied.json() as any).error.message, 'Real provider refusal');
        assert.equal(forwarded, 2, 'A genuine upstream permission failure must not be hidden or converted to success');
        await f.runtime.cancel();
        const denied = await fetch(`${originalUrl}/v1/messages`, { method: 'POST', headers: { connection: 'close' }, body: '{}' });
        assert.equal(denied.status, 403); await denied.text(); assert.equal(forwarded, 2);
    } finally { await f.close(); }
});

/** A completed turn must not become visually active when titles, heartbeats or ignored records arrive later. */
test('completed independent chat ignores empty segments from late CLI notifications', async () => {
    const f = await fixture();
    try {
        await f.result(); assert.equal(f.button.textContent, '↑');
        const count = f.posted.length;
        for (const record of [
            { type: 'system', subtype: 'session_title_changed', title: 'Finished' },
            { type: 'stream_event', event: { type: 'ping' } },
            { type: 'system', subtype: 'status', status: null },
            { type: 'system', subtype: 'task_notification', task_id: 'old-task', status: 'completed' },
            { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 20 },
            { type: 'tool_progress', heartbeat: true, tool_use_id: 'old-heartbeat', tool_name: 'Bash' }
        ]) await f.feed(record);
        assert.equal(f.posted.length, count, 'Silent adapter events must not publish pending=true patches');
        assert.equal(f.owned.busy, false); assert.equal(f.state.chatRunning, false); assert.equal(f.button.textContent, '↑');
        assert.equal(f.owned.assistant.pending, false);
        assert.equal((await f.store.load()).messages.at(-1)?.pending, false);
        f.begin(); await f.owned.onEvent({ type: 'segments', segments: [{ kind: 'markdown', text: 'Next turn' }] });
        assert.equal(f.button.textContent, '↑', 'A real new turn keeps the send action');
        assert.equal(f.queueControls.active, true, 'A real new turn keeps the queue stop action');
    } finally { await f.close(); }
});

/** Late visible content is still rendered without resurrecting the completed assistant's pending state. */
test('late nonempty patches preserve completed pending state and another conversation stays running', async () => {
    const f = await fixture(), other = await fixture();
    try {
        await f.result();
        const segment = { id: 'late-metadata', kind: 'markdown', text: 'Final metadata' };
        await f.owned.onEvent({ type: 'segments', segments: [segment], done: false });
        assert.deepEqual(f.owned.assistant.segments.at(-1), segment);
        assert.equal(f.posted.at(-1).pending, false); assert.equal(f.button.textContent, '↑');
        assert.equal(other.owned.busy, true); assert.equal(other.queueControls.active, true);
    } finally { await f.close(); await other.close(); }
});

/** A successful explicitly detached shell may outlive the chat. A CLI result, not text or the launch receipt, ends the foreground turn. */
test('a detached sandbox server does not keep the composer on Stop after the CLI result', async () => {
    const f = await fixture();
    try {
        await f.snapshot(['server', 'worker']);
        await f.feed({type:'assistant',message:{content:[{type:'tool_use',name:'Bash',id:'launch',input:{run_in_background:true}}]}});
        await f.feed({type:'user',session_id:f.data.cliSessionId,message:{content:[{type:'tool_result',tool_use_id:'launch',content:'Command running in background with ID: server. Output is being written to: /fixture/output'}]}});
        await f.feed({type:'message_stop'});
        assert.equal(f.queueControls.active, true);
        await f.result(); assert.equal(f.queueControls.active, false);
        assert.equal(f.runtime.isBusy(),true,'background jobs still guard lifecycle operations');
        await f.feed({type:'system',subtype:'task_notification',task_id:'worker',status:'completed',session_id:randomUUID()});
        assert.equal(f.owned.background.has('worker'),true);
        await f.feed({type:'system',subtype:'task_notification',task_id:'worker',status:'completed',session_id:f.data.cliSessionId});
        assert.equal(f.button.textContent,'↑'); assert.equal(f.runtime.remoteRunID(),'');
        assert.equal(f.owned.background.has('server'),true,'unlocking input is not a task exit');
        f.begin(); await f.snapshot(['server']); await f.result(); assert.equal(f.button.textContent,'↑');
        f.begin(); f.owned.remoteCommand='remote-turn'; await f.result();
        assert.equal(f.queueControls.active, false); assert.equal(f.runtime.remoteOutcome?.status,'succeeded');
        await f.feed({type:'system',subtype:'task_notification',task_id:'server',status:'stopped',session_id:f.data.cliSessionId});
        assert.equal(f.button.textContent,'↑'); assert.equal(f.owned.background.size,0);
    } finally { await f.close(); }
});

/** Shell metadata is not an end-of-turn signal, regardless of the original request flag. */
test('background launch metadata cannot release a foreground turn before result', async () => {
    const f = await fixture();
    try {
        await f.snapshot(['server']);
        for (const [tool, explicit, error, paired] of [['Bash',false,false,true],['Read',true,false,true],['Bash',true,true,true],['Bash',true,false,false]] as const) {
            const id = randomUUID();
            await f.feed({type:'tool_use',name:tool,id,input:{run_in_background:explicit}});
            await f.feed({type:'user',tool_use_result:{backgroundTaskId:'server'},message:{content:[{type:'tool_result',is_error:error,tool_use_id:paired?id:'other',content:'ok'}]}});
            assert.equal(f.queueControls.active,true,'a tool receipt alone is never a CLI result');
        }
        await f.result(); assert.equal(f.queueControls.active, false);
        await f.feed({type:'tool_use',name:'Bash',id:'owned',input:{run_in_background:true}});
        await f.feed({type:'user',tool_use_result:{backgroundTaskId:'server'},message:{content:[{type:'tool_result',tool_use_id:'owned',content:'ok'}]}});
        assert.equal(f.button.textContent,'↑');
    } finally { await f.close(); }
});

/** Foreground relay drain and CLI result are both required. Background exit is not. */
test('independent completion waits only for result and foreground relay drain in either event order', async t => {
    const f = await fixture();
    try {
        await f.feed({ type: 'message_stop' }); assert.equal(f.owned.busy, true);
        const pending = t.mock.getter(f.owned.relay, 'inFlight', () => 1);
        await f.snapshot(['one', 'two']); await f.result();
        assert.equal(f.owned.busy, true); assert.equal(f.queueControls.active, true);
        await f.update('one', { status: 'completed' }); assert.equal(f.owned.busy, true);
        await f.update('two', { description: 'Still working' }); assert.equal(f.owned.busy, true);
        pending.mock.restore(); f.owned.relay.onIdle(); await f.owned.events;
        assert.equal(f.owned.busy, false); assert.equal(f.button.textContent, '↑');
        f.begin(); await f.snapshot(['three']); await f.update('three', { status: 'completed' });
        assert.equal(f.owned.busy, true, 'Task completion is not the end of the CLI turn');
        await f.result(); assert.equal(f.button.textContent, '↑');
        f.begin(); await f.snapshot(['four']); await f.result(); await f.snapshot([]);
        assert.equal(f.button.textContent, '↑', 'An empty snapshot cannot reopen the completed turn');
    } finally { await f.close(); }
});

/** Description-only patches do not create tasks; both cancellation spellings and explicit end times settle work. */
test('background partial updates do not resurrect finished tasks or invent active work', async () => {
    const f = await fixture();
    try {
        for (const patch of [{}, { description: 'metadata' }, { end_time: null }, { status: 'future_status' }]) await f.update('unknown', patch);
        assert.equal(f.owned.background.size, 0);
        for (const status of ['running', 'pending', 'queued']) {
            await f.update('active', { status }); assert.equal(f.owned.background.has('active'), true);
            await f.update('active', { description: 'update', end_time: null }); assert.equal(f.owned.background.has('active'), true);
            await f.update('active', { status: 'future_status' }); assert.equal(f.owned.background.has('active'), true);
            await f.update('active', { end_time: 123 }); assert.equal(f.owned.background.size, 0);
        }
        for (const terminal of [{ status: 'completed' }, { status: 'failed' }, { status: 'cancelled' }, { status: 'canceled' }, { status: 'killed' }, { end_time: 0 }, { end_time: 123 }]) {
            await f.snapshot(['finished']); await f.update('finished', terminal);
            await f.update('finished', { description: 'Final metadata' }); await f.update('finished', { end_time: null });
            assert.equal(f.owned.background.size, 0, JSON.stringify(terminal));
        }
        await f.result(); assert.equal(f.owned.busy, false); assert.equal(f.button.textContent, '↑');
        await f.update('finished', { description: 'Late metadata' }); assert.equal(f.owned.isBusy(), false);
    } finally { await f.close(); }
});

/** Session-tagged events from another conversation must neither create nor remove this runtime's blockers. */
test('foreign-session background snapshots and patches cannot change independent completion', async () => {
    const f = await fixture();
    try {
        const foreign = randomUUID();
        await f.snapshot(['foreign'], foreign); await f.update('foreign', { status: 'running' }, foreign);
        assert.equal(f.owned.background.size, 0);
        await f.snapshot(['owned']); await f.result();
        await f.snapshot([], foreign); await f.update('owned', { status: 'completed' }, foreign);
        assert.equal(f.owned.busy, false); assert.equal(f.owned.background.has('owned'), true);
        await f.update('owned', { end_time: 123 }); assert.equal(f.button.textContent, '↑');
    } finally { await f.close(); }
});
