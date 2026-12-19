/** @file Task-flow menu parity and independent state/persistence tests; no CLI, provider or installation is used. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import type { EditorConversation } from '../store';

const stub = installVscodeStub({ values: {} });
const vscode = require('vscode') as typeof import('vscode');
const { EditorChatRuntime } = require('../runtime') as typeof import('../runtime');
const { EditorConversationStore } = require('../store') as typeof import('../store');
const { LlsTaskService } = require('../../llsTask/service') as typeof import('../../llsTask/service');
const { TaskFlowStore } = require('../../llsTask/store') as typeof import('../../llsTask/store');
const { AutoContinueScheduler } = require('../../llsTask/autoContinue') as typeof import('../../llsTask/autoContinue');
const { openTaskFlowMenu } = require('../../llsTask/menu') as typeof import('../../llsTask/menu');
const { getLlsCcaiTaskTexts } = require('../../llsTask/messages') as typeof import('../../llsTask/messages');
const { executeWorkflowTool } = require('../../llsTask/interceptor') as typeof import('../../llsTask/interceptor');
const { LLS_CCAI_TASK_CREATE_TOOL_NAME, LLS_CCAI_TASK_TOOL_NAME } = require('../../llsTask/tools') as typeof import('../../llsTask/tools');
const owners = new WeakMap<import('node:test').TestContext, Array<InstanceType<typeof EditorChatRuntime>>>();

/** Close all owned runtimes before removing their lock files, even if an assertion fails. */
async function tempWorkspace(t: import('node:test').TestContext, prefix: string): Promise<string> {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    const runtimes: Array<InstanceType<typeof EditorChatRuntime>> = [];
    owners.set(t, runtimes);
    t.after(async () => {
        try { await Promise.all(runtimes.map(runtime => runtime.close())); }
        finally { await fs.rm(cwd, { recursive: true, force: true }); owners.delete(t); }
    });
    return cwd;
}

/** Create a private left/editor runtime without starting a CLI; its workflow service and store are production implementations. */
async function fixture(t: import('node:test').TestContext, cwd: string, language = 'zh-cn') {
    const data: EditorConversation = {
        version: 1, conversationId: randomUUID(), cwd, title: 'Owned workflow', revision: 0,
        createdAt: Date.now(), updatedAt: Date.now(), messages: [], lastRunState: 'idle',
        settings: { normalModel: 'p/normal', taskFlowModel: 'p/flow', compactionModel: '', reasoningEffort: 'auto',
            permissionMode: 'acceptEdits', subagentsEnabled: false, autoCompactEnabled: false, codePreviewEnabled: false, cacheTtl: 'default' },
        draft: { text: 'old draft', attachments: [{ path: path.join(cwd, 'plan.md'), name: 'plan.md' }] },
    };
    const store = new EditorConversationStore(cwd, data.conversationId);
    await store.acquire(); await store.save(data);
    const posted: any[] = [];
    const runtime = new EditorChatRuntime(data, store, { webview: { postMessage: async (envelope: any) => { posted.push(envelope.message); return true; } } },
        { getResolvedUiLanguage: () => language } as any, async () => {}, async () => {});
    const owned = runtime as any;
    t.mock.method(runtime, 'send', async () => assert.fail('Task-flow menu must prepare a draft, not submit model work'));
    t.mock.method(owned, 'ensureCli', async () => assert.fail('Task-flow menu must not start or restart a CLI'));
    owners.get(t)!.push(runtime);
    return { runtime, owned, data, posted, service: owned.service as InstanceType<typeof LlsTaskService> };
}

/** Build a minimal workflow with IDs intentionally shared across independent owners. */
function workflow(title: string, status: 'pending' | 'completed' = 'pending') {
    return { title, summary: title + ' plan', tasks: [{ id: 'same-task', title: title + ' task', description: 'owned step', status }] };
}

/** Seven-language startup requires neither a modal nor submission and preserves the current conversation's attachments. */
test('left task-flow start directly fills the same localized prompt as right chat', async t => {
    const cwd = await tempWorkspace(t, 'flow-menu-start-');
    (vscode.window as any).showQuickPick = async () => assert.fail('Do not show the legacy Start/Continue/Clear picker');
    (vscode.window as any).showInformationMessage = async () => assert.fail('An empty task flow needs no confirmation');
    for (const language of ['en', 'zh-cn', 'zh-tw', 'ja', 'ko', 'fr', 'de']) {
        const f = await fixture(t, cwd, language);
        await f.runtime.receive({ type: 'taskFlow/open' });
        const prompt = getLlsCcaiTaskTexts(language as any).startPrompt;
        assert.equal(f.posted.at(-1)?.type, 'composer/fill');
        assert.equal(f.posted.at(-1)?.text, prompt);
        assert.equal(f.posted.at(-1)?.focus, true);
        assert.equal(f.data.draft?.text, prompt);
        assert.equal(f.data.draft?.attachments[0].name, 'plan.md');
        assert.equal(f.data.messages.length, 0);
        assert.equal(f.service.getSnapshot().workflow, null);
        await f.runtime.close();
    }
});

/** Continue, cancel, clear and completed-start decisions must affect only the owner and never auto-send. */
test('left unfinished and completed menus match right-chat draft semantics', async t => {
    const cwd = await tempWorkspace(t, 'flow-menu-actions-');
    const f = await fixture(t, cwd), other = await fixture(t, cwd);
    f.service.createWorkflow(workflow('left')); other.service.createWorkflow(workflow('other'));
    const texts = getLlsCcaiTaskTexts('zh-cn');
    let choice: string | undefined = texts.continueAction;
    const dialogs: any[] = [];
    (vscode.window as any).showInformationMessage = async (message: string, ...choices: string[]) => { dialogs.push({ message, choices }); return choice; };
    await f.runtime.receive({ type: 'taskFlow/open' });
    assert.deepEqual(dialogs[0], { message: texts.runningTooltip, choices: [texts.continueAction, texts.clearAndNew, texts.cancel] });
    assert.equal(f.data.draft?.text, f.service.buildContinuePrompt());
    assert.equal(f.owned.flowPaused, true, 'Preparing a continue draft cannot resume execution');
    const previous = JSON.stringify(f.data), snapshot = JSON.stringify(f.service.getSnapshot());
    choice = texts.cancel;
    await f.runtime.receive({ type: 'taskFlow/open' });
    assert.equal(JSON.stringify(f.data), previous); assert.equal(JSON.stringify(f.service.getSnapshot()), snapshot);
    const right = new LlsTaskService({ getResolvedUiLanguage: () => 'en' } as any);
    const scheduler = new AutoContinueScheduler(right);
    t.after(() => { scheduler.disposeAll(); right.dispose(); });
    scheduler.armIdleWatchdog();
    f.owned.continuation.scheduleAfterWorkflowTool();
    let unwantedContinuation = false;
    f.owned.continuationTimer = setTimeout(() => { unwantedContinuation = true; }, 10000);
    choice = texts.clearAndNew;
    await f.runtime.receive({ type: 'taskFlow/open' });
    assert.equal(f.service.getSnapshot().workflow, null);
    assert.equal(f.data.draft?.text, texts.startPrompt);
    assert.equal(f.owned.continuationTimer, undefined);
    assert.equal(f.owned.continuation.consume(), false);
    assert.equal(unwantedContinuation, false);
    assert.equal(AutoContinueScheduler.hasPendingWork(), true, 'Left clear must not cancel the right static scheduler');
    assert.equal(other.service.getSnapshot().workflow?.title, 'other');
    scheduler.cancel('test cleanup');
    f.service.createWorkflow(workflow('completed', 'completed'));
    const count = dialogs.length;
    await f.runtime.receive({ type: 'taskFlow/open' });
    assert.equal(dialogs.length, count, 'A completed workflow restarts without a confirmation');
    assert.equal(f.service.getSnapshot().workflow, null);
    assert.equal(f.data.draft?.text, texts.startPrompt);
    const prepared: string[] = [];
    await openTaskFlowMenu({ service: right, texts, fill: async text => { prepared.push(text); },
        choose: async () => assert.fail('Empty right flow needs no modal'), reset() {} });
    assert.equal(prepared[0], f.data.draft?.text);
});

test('stopping one editor only cancels its own pending creation and retains finished tasks', async t => {
    const cwd = await tempWorkspace(t, 'flow-cancel-');
    const left = await fixture(t, cwd), parallel = await fixture(t, cwd);
    left.service.createWorkflow(workflow('done', 'completed'));
    const completed = left.service.getSnapshot();
    left.service.markWorkflowCreationPending();
    parallel.service.markWorkflowCreationPending();
    assert.equal(left.service.hasPendingWorkflowCreation(), true);
    await left.runtime.cancel(true);
    assert.equal(left.service.hasPendingWorkflowCreation(), false);
    assert.deepEqual(left.service.getSnapshot(), completed);
    assert.equal(parallel.service.hasPendingWorkflowCreation(), true);
});

/** The right toolbar adapter still injects its own singleton and composer, rather than adopting a left/runtime service. */
test('right menu retains its own service and composer when both sides contain workflows', async t => {
    const cwd = await tempWorkspace(t, 'flow-right-adapter-');
    const f = await fixture(t, cwd);
    f.service.createWorkflow(workflow('left-untouched'));
    const runtimeAccess = await import('../../runtime');
    const messaging = await import('../../chatRuntime/chatMessaging');
    const { openLlsCcaiTaskMenu } = await import('../../taskFlow/taskFlowCommands');
    const right = new LlsTaskService({ getResolvedUiLanguage: () => 'zh-cn' } as any);
    t.after(() => { right.dispose(); });
    t.mock.method(runtimeAccess, 'getConfigManager', () => ({ getResolvedUiLanguage: () => 'zh-cn' } as any));
    t.mock.method(runtimeAccess, 'getLlsTaskService', () => right);
    const rightDrafts: string[] = [];
    t.mock.method(messaging, 'fillBuiltInChatComposer', async (text: string) => { rightDrafts.push(text); });
    const texts = getLlsCcaiTaskTexts('zh-cn');
    (vscode.window as any).showInformationMessage = async () => texts.clearAndNew;
    await openLlsCcaiTaskMenu();
    assert.equal(rightDrafts[0], texts.startPrompt);
    right.createWorkflow(workflow('right'));
    await openLlsCcaiTaskMenu();
    assert.equal(right.getSnapshot().workflow, null);
    assert.equal(f.service.getSnapshot().workflow?.title, 'left-untouched');
    assert.equal(f.data.draft?.text, 'old draft');
    assert.equal(f.posted.some(message => message.type === 'composer/fill'), false);
});

/** Confirmation results cannot clear or continue a workflow replaced while the modal was open. */
test('task-flow menu rejects stale workflow confirmation', async t => {
    const cwd = await tempWorkspace(t, 'flow-menu-stale-');
    const f = await fixture(t, cwd);
    f.service.createWorkflow(workflow('original'));
    (vscode.window as any).showInformationMessage = async () => {
        f.service.createWorkflow(workflow('replacement'));
        return getLlsCcaiTaskTexts('zh-cn').clearAndNew;
    };
    await f.runtime.receive({ type: 'taskFlow/open' });
    assert.equal(f.service.getSnapshot().workflow?.title, 'replacement');
    assert.equal(f.data.draft?.text, 'old draft');
    assert.equal(f.posted.some(message => message.type === 'composer/fill'), false);
});

/** Identical task IDs in the right service and two editor instances must persist independently and use only local interceptors. */
test('right, left and parallel workflow state never overwrites another owner', async t => {
    const cwd = await tempWorkspace(t, 'flow-isolation-');
    stub.workspaceFolderFsPath = cwd;
    t.after(() => { stub.workspaceFolderFsPath = undefined; });
    const rightStore = new TaskFlowStore();
    const right = new LlsTaskService({ getResolvedUiLanguage: () => 'en' } as any, rightStore);
    t.after(() => { right.dispose(); });
    const left = await fixture(t, cwd), parallel = await fixture(t, cwd);
    const owners = [right, left.service, parallel.service];
    for (const [index, service] of owners.entries()) {
        const continuation = index === 0 ? new AutoContinueScheduler(service) : index === 1 ? left.owned.continuation : parallel.owned.continuation;
        executeWorkflowTool({ workflow: workflow(['right', 'left', 'parallel'][index]) }, { service, autoContinueScheduler: continuation }, LLS_CCAI_TASK_CREATE_TOOL_NAME);
    }
    executeWorkflowTool({ updates: [{ taskId: 'same-task', status: 'completed' }] }, { service: left.service, autoContinueScheduler: left.owned.continuation }, LLS_CCAI_TASK_TOOL_NAME);
    assert.equal(left.service.isWorkflowCompleted(), true);
    assert.equal(right.getSnapshot().workflow?.tasks[0].status, 'pending');
    assert.equal(parallel.service.getSnapshot().workflow?.tasks[0].status, 'pending');
    assert.notEqual(left.owned.service, right); assert.notEqual(left.owned.service, parallel.owned.service);
    assert.equal(left.owned.relay.service, left.service); assert.equal(parallel.owned.relay.service, parallel.service);
    await Promise.all(owners.map(service => service.flush()));
    const rightFile = path.join(cwd, '.LLSOAI/task-flow.json');
    const leftFile = path.join(cwd, '.LLSOAI/editor-sessions', left.data.conversationId, 'task-flow.json');
    const parallelFile = path.join(cwd, '.LLSOAI/editor-sessions', parallel.data.conversationId, 'task-flow.json');
    const persisted = await Promise.all([rightFile, leftFile, parallelFile].map(async file => JSON.parse(await fs.readFile(file, 'utf8'))));
    assert.deepEqual(persisted.map(value => value.snapshot.workflow.title), ['right', 'left', 'parallel']);
    assert.deepEqual(persisted.map(value => value.snapshot.workflow.tasks[0].status), ['pending', 'completed', 'pending']);
    const rightBytes = await fs.readFile(rightFile, 'utf8'), parallelBytes = await fs.readFile(parallelFile, 'utf8');
    await left.runtime.receive({ type: 'taskFlow/open' });
    await left.service.flush();
    assert.equal(await fs.readFile(rightFile, 'utf8'), rightBytes);
    assert.equal(await fs.readFile(parallelFile, 'utf8'), parallelBytes);
    const restored = new LlsTaskService({ getResolvedUiLanguage: () => 'en' } as any, new TaskFlowStore(parallelFile));
    try { assert.equal(await restored.restore(), true); assert.equal(restored.getSnapshot().workflow?.title, 'parallel'); }
    finally { restored.dispose(); }
});
