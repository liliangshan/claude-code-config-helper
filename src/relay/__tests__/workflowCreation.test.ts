/** @file Exercise task tool availability across native tool round trips on both relay paths. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { LLS_CCAI_TASK_CREATE_TOOL_NAME as create, LLS_CCAI_TASK_TOOL_NAME as update } from '../../llsTask/tools';

installVscodeStub({ values: {} });
const { LlsTaskService } = require('../../llsTask/service') as typeof import('../../llsTask/service');
const { EditorContinuation } = require('../../editorChat/continuation') as typeof import('../../editorChat/continuation');
const { EditorRelay } = require('../../editorChat/relay') as typeof import('../../editorChat/relay');
const { createRelayRouter } = require('../router') as typeof import('../router');
const { AnthropicProxyAdapter } = require('../anthropicProxy') as typeof import('../anthropicProxy');

async function listen(server: http.Server) {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

for (const host of ['main', 'parallel']) test(`${host}: creation survives Read and ToolSearch after a completed workflow`, async t => {
    // Observe actual forwarded definitions: accepting a synthetic create response alone would mask the bug.
    let offered: string[] = [];
    let next: { name: string; input: object } | undefined;
    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        offered = (body.tools ?? []).map((tool: {name: string}) => tool.name).filter((name: string) => name === create || name === update);
        const content = next ? [{ type: 'tool_use', id: 'call', ...next }] : [{ type: 'text', text: 'ok' }];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'message', role: 'assistant', content, stop_reason: next ? 'tool_use' : 'end_turn' }));
    });
    const baseUrl = await listen(upstream);
    t.after(() => { upstream.closeAllConnections(); upstream.close(); });
    const manager = { getCurrentModel: () => ({ providerId: 'p', modelId: 'm' }), getProviderModel: () => ({}), isModelEnabled: () => true,
        getProviderWithSecret: async () => ({ id: 'p', apiType: 'anthropic', baseUrl, authMode: 'none', enabled: true, models: [] }),
        getResolvedUiLanguage: () => 'en', getChatCacheTtl: () => 'default', getGlobalSystemPrompt: () => '', getWorkspaceSystemPrompt: () => ''
    } as unknown as import('../../configManager').ConfigManager;
    const service = new LlsTaskService(manager), scheduler = new EditorContinuation(service);
    t.after(() => { scheduler.disposeAll(); service.dispose(); });
    let url: string;
    if (host === 'main') {
        const deps = { configManager: manager, llsTaskService: service, autoContinueScheduler: scheduler };
        const router = createRelayRouter({ ...deps, adapters: [new AnthropicProxyAdapter(undefined, deps)] });
        const server = http.createServer((req, res) => { void router(req, res); });
        url = await listen(server);
        t.after(() => { server.closeAllConnections(); server.close(); });
    } else {
        const relay = new EditorRelay(manager, service, scheduler, () => {});
        t.after(() => relay.dispose());
        await relay.start();
        relay.configure({ normalModel: 'p/m', taskFlowModel: '', compactionModel: '', reasoningEffort: 'auto', permissionMode: 'default',
            subagentsEnabled: false, autoCompactEnabled: false, codePreviewEnabled: false, cacheTtl: 'default' });
        relay.active = true;
        url = relay.url;
    }
    const trigger = { role: 'user', content: '@llsccai-task fixture.md' };
    const messages: object[] = [trigger];
    async function send(history: object[], expected: string[], tool?: typeof next, system = '') {
        next = tool;
        const response = await fetch(`${url}/v1/messages`, { method: 'POST', body: JSON.stringify({ model: 'p/m', max_tokens: 100,
            messages: history, system, tools: ['Read', 'ToolSearch'].map(name => ({ name, input_schema: { type: 'object' } })) }) });
        const result = await response.json() as { content: object[] };
        assert.equal(response.status, 200);
        assert.deepEqual(offered, expected);
        return result.content;
    }

    service.createWorkflow({ tasks: [{ id: 'old' }] }, 'old.md', 'old request');
    service.updateTaskStatuses([{ taskId: 'old', status: 'completed' }]);
    const completed = service.getSnapshot();
    // A title request may repeat the user's trigger but must not put the next chat into creation mode.
    await send([trigger], [], undefined, 'Generate a concise, sentence-case title for this conversation.');
    await send([{ role: 'user', content: 'ordinary' }], []);
    for (const name of ['Read', 'ToolSearch']) {
        const content = await send(messages, [create], { name, input: {} });
        messages.push({ role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'ok' }] });
        assert.deepEqual(service.getSnapshot(), completed);
    }
    await send([{ role: 'user', content: '/compact' }], []);
    await send(messages, [create], { name: create, input: { workflow: { tasks: [] } } });
    assert.deepEqual(service.getSnapshot(), completed);
    await send(messages, [create], { name: create, input: { workflow: { tasks: [{ id: 'next' }] } } });
    assert.equal(service.hasPendingWorkflowCreation(), false);
    assert.equal(service.getSnapshot().workflow?.tasks[0].id, 'next');
    assert.equal(service.getSnapshot().originalUserPrompt, undefined);
    await send([trigger], [update], { name: update, input: { updates: [{ taskId: 'next', status: 'completed' }] } });
    await send([{ role: 'user', content: 'ordinary' }], []);
    assert.equal(service.isWorkflowCompleted(), true);
});
