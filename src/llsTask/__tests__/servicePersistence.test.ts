/** @file LlsTaskService 持久化接入单元测试（Node 内置 test runner）。 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { installVscodeStub } from './vscodeStub';

installVscodeStub();

// 安装 vscode 桩后再 require service，确保其顶层 import 'vscode' 命中桩。
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { LlsTaskService } = require('../service') as typeof import('../service');

import type { TaskFlowStore } from '../store';
import type { LlsTaskSnapshot } from '../types';

/** 记录 save/clear 调用的内存桩 store。 */
class FakeStore {
    public saved: LlsTaskSnapshot[] = [];
    public clearCount = 0;
    public loadResult: LlsTaskSnapshot | null = null;

    public async load(): Promise<LlsTaskSnapshot | null> {
        return this.loadResult;
    }

    public async save(snapshot: LlsTaskSnapshot): Promise<void> {
        this.saved.push(snapshot);
    }

    public async clear(): Promise<void> {
        this.clearCount += 1;
    }
}

/** 构造最小可用 configManager 桩。 */
function makeConfigManager() {
    return { getResolvedUiLanguage: () => 'en' } as unknown as ConstructorParameters<typeof LlsTaskService>[0];
}

/** 把 FakeStore 适配成 TaskFlowStore 的形参类型。 */
function asStore(store: FakeStore): TaskFlowStore {
    return store as unknown as TaskFlowStore;
}

/** 等待 service 内 250ms 防抖落盘触发。 */
function waitForPersist(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 320));
}

test('createWorkflow triggers a debounced save', async () => {
    const store = new FakeStore();
    const service = new LlsTaskService(makeConfigManager(), asStore(store));
    service.createWorkflow({
        title: 'Demo',
        summary: '',
        tasks: [{ id: '1', title: 'A', description: '', status: 'pending' }]
    });
    await waitForPersist();
    assert.ok(store.saved.length >= 1);
    assert.equal(store.saved[store.saved.length - 1].workflow?.title, 'Demo');
});

test('updateTaskStatuses saves the latest status', async () => {
    const store = new FakeStore();
    const service = new LlsTaskService(makeConfigManager(), asStore(store));
    service.createWorkflow({
        title: 'Demo',
        summary: '',
        tasks: [{ id: '1', title: 'A', description: '', status: 'pending' }]
    });
    service.updateTaskStatuses([{ taskId: '1', status: 'completed' }]);
    await waitForPersist();
    const last = store.saved[store.saved.length - 1];
    assert.equal(last.workflow?.tasks[0].status, 'completed');
});

/** 重复完成状态回写应提示执行下一项，真正的状态转换不受影响。 */
test('repeated updates guide continuation to the next task', () => {
    const service = new LlsTaskService(makeConfigManager());
    const workflow = {
        title: 'Demo', summary: '',
        tasks: [
            { id: '1', title: 'A', description: '', status: 'pending' },
            { id: '2', title: 'B', description: '', status: 'pending' }
        ]
    };
    service.createWorkflow(workflow);
    assert.equal(service.updateTaskStatuses([{ taskId: '1', status: 'completed' }]).updated, 1);
    const repeat = service.updateTaskStatuses([{ taskId: '1', status: 'completed' }]);
    assert.equal(repeat.updated, 0);
    assert.match(repeat.message, /No task status changed/);
    assert.match(service.buildContinuePrompt(), /Repeated status update detected/);
    assert.match(service.buildContinuePrompt(), /taskId: "2"/);
    assert.equal(service.updateTaskStatuses([{ taskId: '2', status: 'in_progress' }]).updated, 1);
    assert.doesNotMatch(service.buildContinuePrompt(), /Repeated status update detected/);
    service.updateTaskStatuses([{ taskId: '2', status: 'in_progress' }]);
    assert.match(service.buildContinuePrompt(), /perform its actual work first/);
    assert.equal(service.updateTaskStatuses([{ taskId: '2', status: 'completed' }]).updated, 1);
    service.createWorkflow(workflow);
    assert.doesNotMatch(service.buildContinuePrompt(), /Repeated status update detected/);
    service.dispose();
});

/** Invalid input never mutates the workflow or echoes the original request into a tool reply. */
test('wrong ordinal, malformed status and net-zero batches preserve the checkpoint', () => {
    const service = new LlsTaskService(makeConfigManager());
    service.createWorkflow({ tasks: [{ id: 'step-A', status: 'in_progress' }] }, '', 'fixture-original');
    const snapshot = service.getSnapshot();
    let changes = 0;
    service.onDidChange(() => changes++);
    const unknown = service.updateTaskStatuses([{ taskId: '1', status: 'completed' }]);
    assert.equal(unknown.ok, false);
    assert.match(unknown.message, /Unknown taskId/);
    assert.doesNotMatch(unknown.message, /fixture-original/);
    assert.match(service.buildContinuePrompt(), /taskId: "step-A"/);
    assert.match(service.buildContinuePrompt(), /Unknown taskId/);
    assert.match(service.updateTaskStatuses([{ taskId: 'step-A', status: 'blocked' }]).message, /Invalid status/);
    assert.equal(service.updateTaskStatuses([]).ok, false);
    const netZero = service.updateTaskStatuses([{ taskId: 'step-A', status: 'pending' }, { taskId: 'step-A', status: 'in_progress' }]);
    assert.equal(netZero.updated, 0);
    assert.deepEqual(service.getSnapshot(), snapshot);
    assert.equal(changes, 0);
    const mixed = service.updateTaskStatuses([{ taskId: '1', status: 'completed' }, { taskId: 'step-A', status: 'completed' }]);
    assert.equal(mixed.updated, 1);
    assert.match(mixed.message, /Unknown taskId/);
    assert.equal(changes, 1);
    service.dispose();
});

test('a replacement stays pending without overwriting a completed checkpoint until creation succeeds', async t => {
    const store = new FakeStore();
    const service = new LlsTaskService(makeConfigManager(), asStore(store));
    t.after(() => service.dispose());
    service.createWorkflow({ tasks: [{ id: 'old' }] }, 'old.md', 'old request');
    service.markWorkflowCreationPending('ignored.md');
    service.updateTaskStatuses([{ taskId: 'old', status: 'completed' }]);
    await service.flush();
    const completed = service.getSnapshot();
    assert.equal(service.hasPendingWorkflowCreation(), false);
    assert.equal(completed.planningDocumentPath, 'old.md');
    service.markWorkflowCreationPending();
    service.markWorkflowCreationPending();
    assert.equal(service.createWorkflow({ tasks: [] }).ok, false);
    assert.equal(service.hasPendingWorkflowCreation(), true);
    assert.deepEqual(service.getSnapshot(), completed);
    await service.flush();
    assert.deepEqual(store.saved, [completed]);
    assert.equal(store.clearCount, 0);
    assert.equal(service.createWorkflow({ tasks: [{ id: 'next' }] }, 'new.md').ok, true);
    assert.equal(service.hasPendingWorkflowCreation(), false);
    assert.equal(service.hasActiveWorkflow(), true);
    await service.flush();
    assert.equal(store.saved.length, 2);
    assert.equal(store.saved[1].planningDocumentPath, 'new.md');
    assert.equal(store.saved[1].originalUserPrompt, undefined);
    service.updateTaskStatuses([{ taskId: 'next', status: 'completed' }]);
    assert.equal(service.hasPendingWorkflowCreation(), false);
    service.markWorkflowCreationPending();
    service.clear();
    assert.equal(service.hasPendingWorkflowCreation(), false);
});

test('an invalid first create leaves the tool available and the retry action remains single-use', t => {
    const service = new LlsTaskService(makeConfigManager());
    t.after(() => service.dispose());
    service.markWorkflowCreationPending('plan.md');
    assert.equal(service.createWorkflow({ tasks: [] }).ok, false);
    assert.equal(service.hasPendingWorkflowCreation(), true);
    assert.match(service.retryWorkflowCreation(), /plan\.md/);
    assert.equal(service.retryWorkflowCreation(), '');
    assert.equal(service.hasPendingWorkflowCreation(), true);
    service.failWorkflowCreationRetry('fixture');
    assert.equal(service.hasPendingWorkflowCreation(), false);
    assert.match(service.retryWorkflowCreation(), /plan\.md/);
    assert.equal(service.hasPendingWorkflowCreation(), true);
    assert.equal(service.createWorkflow({ tasks: [{ id: 'first' }] }).ok, true);
    assert.equal(service.hasPendingWorkflowCreation(), false);
});

test('clear delegates to store.clear', () => {
    const store = new FakeStore();
    const service = new LlsTaskService(makeConfigManager(), asStore(store));
    service.createWorkflow({
        title: 'Demo',
        summary: '',
        tasks: [{ id: '1', title: 'A', description: '', status: 'pending' }]
    });
    service.clear();
    assert.equal(store.clearCount, 1);
    assert.equal(service.hasActiveWorkflow(), false);
});

test('restore recovers an unfinished workflow', async () => {
    const store = new FakeStore();
    store.loadResult = {
        workflow: {
            title: 'Resumed',
            summary: '',
            tasks: [
                { id: '1', title: 'A', description: '', status: 'completed' },
                { id: '2', title: 'B', description: '', status: 'pending' }
            ]
        },
        updatedAt: Date.now()
    };
    const service = new LlsTaskService(makeConfigManager(), asStore(store));
    const restored = await service.restore();
    assert.equal(restored, true);
    assert.equal(service.hasActiveWorkflow(), true);
    assert.equal(service.getSnapshot().workflow?.title, 'Resumed');
});

test('restore skips a fully completed workflow', async () => {
    const store = new FakeStore();
    store.loadResult = {
        workflow: {
            title: 'Done',
            summary: '',
            tasks: [{ id: '1', title: 'A', description: '', status: 'completed' }]
        },
        updatedAt: Date.now()
    };
    const service = new LlsTaskService(makeConfigManager(), asStore(store));
    const restored = await service.restore();
    assert.equal(restored, false);
    assert.equal(service.hasActiveWorkflow(), false);
});

test('buildContinuePrompt returns empty when no pending or in_progress task remains', async () => {
    // 历史落盘数据里可能残留 blocked 任务：既不算全部完成，也没有可执行的下一步。
    // 若此时仍返回续推提示，调度器会无限续推。
    const store = new FakeStore();
    store.loadResult = {
        workflow: {
            title: 'Stuck',
            summary: '',
            tasks: [
                { id: '1', title: 'A', description: '', status: 'completed' },
                { id: '2', title: 'B', description: '', status: 'blocked' }
            ]
        },
        updatedAt: Date.now()
    };
    const service = new LlsTaskService(makeConfigManager(), asStore(store));
    await service.restore();
    assert.equal(service.isWorkflowCompleted(), false);
    assert.equal(service.buildContinuePrompt(), '');
});

test('createWorkflow downgrades an unsupported blocked status to pending', () => {
    const service = new LlsTaskService(makeConfigManager(), asStore(new FakeStore()));
    service.createWorkflow({
        title: 'Demo',
        summary: '',
        tasks: [{ id: '1', title: 'A', description: '', status: 'blocked' }]
    });
    assert.equal(service.getSnapshot().workflow?.tasks[0].status, 'pending');
});

test('updateTaskStatuses rejects the blocked status', () => {
    const service = new LlsTaskService(makeConfigManager(), asStore(new FakeStore()));
    service.createWorkflow({
        title: 'Demo',
        summary: '',
        tasks: [{ id: '1', title: 'A', description: '', status: 'pending' }]
    });
    const result = service.updateTaskStatuses([{ taskId: '1', status: 'blocked' }]);
    assert.equal(result.updated, 0);
    assert.equal(service.getSnapshot().workflow?.tasks[0].status, 'pending');
});

test('restore does not write back on load (no save during restore)', async () => {
    const store = new FakeStore();
    store.loadResult = {
        workflow: {
            title: 'Resumed',
            summary: '',
            tasks: [{ id: '1', title: 'A', description: '', status: 'pending' }]
        },
        updatedAt: Date.now()
    };
    const service = new LlsTaskService(makeConfigManager(), asStore(store));
    await service.restore();
    await waitForPersist();
    assert.equal(store.saved.length, 0);
});
