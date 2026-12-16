/** @file Regression: model replies at step 14 of 44 must not drive an unbounded send loop. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { installVscodeStub } from './vscodeStub';
import type { LlsTaskInterceptorDeps } from '../interceptor';
import { LLS_CCAI_TASK_TOOL_NAME, LLS_CCAI_TASK_CREATE_TOOL_NAME } from '../tools';

installVscodeStub();
const { LlsTaskService } = require('../service') as typeof import('../service');
const { interceptAnthropicResponse } = require('../interceptor') as typeof import('../interceptor');
const { LlsTaskStreamingInterceptor } = require('../streamingInterceptor') as typeof import('../streamingInterceptor');
const { EditorContinuation } = require('../../editorChat/continuation') as typeof import('../../editorChat/continuation');
const { AutoContinueScheduler } = require('../autoContinue') as typeof import('../autoContinue');
const modes = ['json', 'buffered', 'stream'] as const;
const plan = { title: 'Fixture', tasks: Array.from({ length: 44 }, (_, i) => ({
    id: `step-${i + 1}`, title: `Phase ${i + 1}`, description: '',
    status: i < 13 ? 'completed' : i === 13 ? 'in_progress' : 'pending'
})) };

/** Feed the same local calls over each real response path, including arbitrary SSE chunk splits. */
function respond(mode: typeof modes[number], deps: LlsTaskInterceptorDeps, inputs: unknown[], name = LLS_CCAI_TASK_TOOL_NAME): string {
    deps.autoContinueScheduler.notifyRequestStarted();
    const content = inputs.map((input, i) => ({ type: 'tool_use', name, id: `call-${i}`, input }));
    const stop_reason = inputs.length ? 'tool_use' : 'end_turn';
    if (mode === 'json') return interceptAnthropicResponse(JSON.stringify({ content, stop_reason }), 'application/json', deps).body;
    const frames: object[] = content.flatMap(({ input, ...block }, index) => [
        { type: 'content_block_start', index, content_block: { ...block, input: {} } },
        { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
        { type: 'content_block_stop', index }
    ]);
    frames.push({ type: 'message_delta', delta: { stop_reason } }, { type: 'message_stop' });
    const body = frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
    if (mode === 'buffered') return interceptAnthropicResponse(body, 'text/event-stream', deps).body;
    const stream = new LlsTaskStreamingInterceptor(deps);
    let output = '';
    for (let start = 0; start < body.length; start += 17) output += stream.feed(body.slice(start, start + 17));
    output += stream.end();
    assert.equal(stream.end(), '');
    return output;
}

/** Build a valid tool envelope without ever using the visible ordinal as fallback. */
function update(taskId: string, status: string) { return { updates: [{ taskId, status }] }; }

for (const mode of modes) {
    test(`${mode}: invalid IDs and unchanged statuses stop at 13/44; a real update resets the budget`, t => {
        const service = new LlsTaskService({ getResolvedUiLanguage: () => 'zh-cn' } as never);
        const editor = new EditorContinuation(service);
        const deps = { service, autoContinueScheduler: editor };
        t.after(() => { editor.disposeAll(); service.dispose(); });
        respond(mode, deps, [{ workflow: plan }], LLS_CCAI_TASK_CREATE_TOOL_NAME);
        assert.equal(editor.consume(), true);
        const initial = service.getSnapshot();
        assert.match(service.buildContinuePrompt(), /14\. \[in_progress\] Phase 14/);
        assert.match(service.buildContinuePrompt(), /taskId: "step-14"/);
        for (const input of [update('14', 'completed'), update('step-14', 'in_progress'), update('step-14', 'blocked'), {}]) {
            editor.resetMissingToolCounter('new user turn');
            for (let i = 0; i < 8; i++) {
                const response = respond(mode, deps, [input, input]);
                assert.match(response, /No task status changed: 13\/44/);
                assert.match(response, /end_turn/);
                assert.equal(editor.consume(), i < 3);
                assert.equal(editor.consume(), false);
            }
            assert.equal(editor.pausedForNoProgress, true);
            assert.deepEqual(service.getSnapshot(), initial);
        }
        respond(mode, deps, [update('14', 'completed'), update('step-14', 'completed'), update('step-14', 'completed')]);
        assert.equal(editor.pausedForNoProgress, false);
        assert.equal(editor.consume(), true);
        assert.equal(editor.consume(), false);
        assert.match(service.buildContinuePrompt(), /taskId: "step-15"/);
        assert.equal(service.getSnapshot().workflow?.tasks[13].status, 'completed');
        for (let i = 0; i < 4; i++) {
            respond(mode, deps, i % 2 ? [] : [update('step-14', 'completed')]);
            assert.equal(editor.consume(), i < 3);
        }
        respond(mode, deps, [{ updates: plan.tasks.slice(14).map(task => ({ taskId: task.id, status: 'completed' })) }]);
        assert.equal(editor.consume(), false);
        assert.equal(service.isWorkflowCompleted(), true);
        assert.equal(editor.pausedForNoProgress, false);
    });
}

/** Run actual sidebar timers, not just a stub of the scheduler method. */
test('sidebar: three additional sends, one warning, then no pending watchdog or timer', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const service = new LlsTaskService({ getResolvedUiLanguage: () => 'zh-cn' } as never);
    const scheduler = new AutoContinueScheduler(service);
    const warnings: string[] = require('vscode').window.warningMessages;
    const before = warnings.length;
    t.after(() => { scheduler.disposeAll(); AutoContinueScheduler.setSubmitter(undefined); service.dispose(); });
    service.createWorkflow(plan);
    let sends = 0;
    AutoContinueScheduler.setSubmitter(async prompt => { assert.match(prompt, /taskId: "step-14"/); sends++; });
    const deps = { service, autoContinueScheduler: scheduler };
    for (let i = 0; i < 8; i++) {
        respond(modes[i % 3], deps, [update('14', 'completed')]);
        t.mock.timers.tick(4000);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(sends, Math.min(i + 1, 3));
    }
    assert.deepEqual(warnings.slice(before), [service.getTexts().missingToolCircuitBreaker]);
    assert.equal(AutoContinueScheduler.isPausedForNoProgress(), true);
    scheduler.armIdleWatchdog();
    assert.equal(AutoContinueScheduler.hasPendingWork(), false);
    AutoContinueScheduler.beginUserTurn();
    respond('stream', deps, [update('14', 'completed')]);
    assert.equal(AutoContinueScheduler.hasPendingWork(), true);
    respond('json', deps, [update('step-14', 'completed')]);
    assert.equal(AutoContinueScheduler.isPausedForNoProgress(), false);
    assert.equal(AutoContinueScheduler.hasPendingWork(), true);
});
