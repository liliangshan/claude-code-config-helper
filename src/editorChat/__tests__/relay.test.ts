/** @file Model/effort routing isolation against a local synthetic upstream. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { randomUUID } from 'node:crypto';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({ values: {} });
const { EditorRelay } = require('../relay') as typeof import('../relay');
const { EditorContinuation } = require('../continuation') as typeof import('../continuation');
const { LlsTaskService } = require('../../llsTask/service') as typeof import('../../llsTask/service');

/** Local lifecycle errors remain explicit and cannot be used to reach another or revoked CLI capability. */
test('independent relay denies wrong paths, old tokens and stopped generations with nonempty errors', async t => {
    const { Logger } = require('../../logger') as typeof import('../../logger');
    const warn = t.mock.method(Logger, 'warn', () => {});
    let providers = 0;
    const manager = { getProviderWithSecret: async () => { providers++; throw new Error('Must not reach provider'); } } as any;
    const service = new LlsTaskService(manager);
    const relay = new EditorRelay(manager, service, new EditorContinuation(service), () => {});
    const settings = { normalModel: 'p/m', taskFlowModel: '', compactionModel: '', reasoningEffort: 'auto' as const,
        permissionMode: 'acceptEdits' as const, subagentsEnabled: false, autoCompactEnabled: false, codePreviewEnabled: false, cacheTtl: 'default' as const };
    let tools = 0;
    relay.toolHandler = async () => { tools++; return { content: [] }; };
    /** Assert a structured rejection without publishing private URLs or silently accepting a request. */
    async function rejected(url: string, code: string, method = 'POST'): Promise<void> {
        const response = await fetch(url, { method, headers: { connection: 'close' }, ...(method === 'POST' ? { body: '{}' } : {}) });
        const body = await response.text();
        assert.equal(response.status, 403); assert.equal(response.headers.get('x-should-retry'), 'false');
        assert.equal(JSON.parse(body).error.code, code); assert.match(body, /not an account-login endpoint/);
        assert.equal(body.includes(new URL(relay.url).pathname.slice(1)), false);
    }
    try {
        await relay.start(); relay.configure(settings);
        await rejected(`${relay.url}/v1/messages`, 'EDITOR_RELAY_INACTIVE');
        relay.active = true;
        const warningsBefore = warn.mock.callCount();
        await rejected(`${new URL(relay.url).origin}/${randomUUID()}/v1/messages`, 'EDITOR_RELAY_REJECTED');
        await rejected(`${relay.url}/login`, 'EDITOR_RELAY_REJECTED');
        await rejected(`${relay.url}/v1/messages`, 'EDITOR_RELAY_REJECTED', 'GET');
        const previous = relay.url; relay.configure(settings);
        await rejected(`${previous}/v1/messages`, 'EDITOR_RELAY_REJECTED');
        assert.equal(warn.mock.callCount(), warningsBefore);
        relay.abort();
        await rejected(`${relay.url}/v1/messages`, 'EDITOR_RELAY_INACTIVE');
        await rejected(`${relay.url}/tools`, 'EDITOR_RELAY_INACTIVE');
        assert.equal(providers, 0); assert.equal(tools, 0);
    } finally { relay.dispose(); service.dispose(); }
});

/** Neither a client-side MCP timeout nor a late tool error may retain or double-release the CLI. */
test('post-stop disconnected tool releases only itself without waiting for a host result', {timeout:7000}, async () => {
    const manager = {} as any, service = new LlsTaskService(manager);
    const relay = new EditorRelay(manager, service, new EditorContinuation(service), () => {});
    const abort = new AbortController();
    let started!: (signal:AbortSignal) => void, finish!: () => void, drained!: () => void, idle = 0;
    const entered = new Promise<AbortSignal>(resolve=>{started=resolve;});
    const pending = new Promise<void>(resolve=>{finish=resolve;});
    const released = new Promise<void>(resolve=>{drained=resolve;});
    try {
        await relay.start(); relay.configure({normalModel:'p/m',taskFlowModel:'',compactionModel:'',reasoningEffort:'auto',
            permissionMode:'acceptEdits',subagentsEnabled:false,autoCompactEnabled:false,codePreviewEnabled:false,cacheTtl:'default'});
        relay.active = true; relay.onIdle = ()=>{idle++; drained();};
        relay.toolHandler = async (_bridge,_name,_args,_id,signal)=>{started(signal!); await pending; throw Error('late failure');};
        const call = fetch(relay.url+'/tools',{method:'POST',body:JSON.stringify({bridge:'llsccaiBrowser',name:'browser_eval'}),signal:abort.signal}).catch(()=>undefined);
        const signal = await entered; assert.equal(relay.inFlight,1); assert.equal(signal.aborted,false);
        abort.abort(); await call; await released;
        assert.equal(signal.aborted,true); assert.equal(relay.inFlight,0); assert.equal(idle,1); assert.equal(relay.active,true);
        finish(); await new Promise<void>(resolve=>setImmediate(resolve));
        assert.equal(relay.inFlight,0); assert.equal(idle,1);
    } finally { finish(); abort.abort(); relay.dispose(); service.dispose(); }
});

/** A provider lookup cannot be cancelled through its socket. Its eventual result belongs to the retired CLI. */
test('post-stop late provider lookup cannot dispatch or drain the replacement turn', {timeout:7000}, async () => {
    let enter!:()=>void, release!:()=>void, start!:()=>void, finish!:()=>void, idle=0, checks=0;
    const entered = new Promise<void>(resolve=>{enter=resolve;}), lookup = new Promise<void>(resolve=>{release=resolve;});
    const next = new Promise<void>(resolve=>{start=resolve;}), tool = new Promise<void>(resolve=>{finish=resolve;});
    const manager = {getProviderWithSecret:async()=>{enter();await lookup;return {enabled:true};},
        getProviderModel:()=>{checks++;return undefined;},isModelEnabled:()=>false} as any;
    const service=new LlsTaskService(manager), relay=new EditorRelay(manager,service,new EditorContinuation(service),()=>{});
    const settings={normalModel:'p/m',taskFlowModel:'',compactionModel:'',reasoningEffort:'auto' as const,permissionMode:'acceptEdits' as const,
        subagentsEnabled:false,autoCompactEnabled:false,codePreviewEnabled:false,cacheTtl:'default' as const};
    try {
        await relay.start();relay.configure(settings);relay.active=true;relay.onIdle=()=>{idle++;};
        relay.toolHandler=async()=>{start();await tool;return {content:[]};};
        const old=fetch(relay.url+'/v1/messages',{method:'POST',body:JSON.stringify({model:'m',max_tokens:20,messages:[{role:'user',content:'fixture'}]})}).catch(()=>undefined);
        await entered;assert.equal(relay.inFlight,1);relay.abort();assert.equal(relay.inFlight,0);await old;
        relay.configure(settings);relay.active=true;
        const live=fetch(relay.url+'/tools',{method:'POST',body:JSON.stringify({bridge:'llsccaiVscode',name:'get_errors'})});
        await next;release();await new Promise<void>(resolve=>setImmediate(resolve));
        assert.equal(checks,0);assert.equal(idle,0);assert.equal(relay.inFlight,1);
        finish();assert.equal((await live).status,200);assert.equal(relay.inFlight,0);assert.equal(idle,1);
    } finally { release();finish();relay.dispose();service.dispose(); }
});

/** Capability rotation during body streaming must not let the old request enter the new generation. */
test('independent relay rechecks generation after asynchronous request-body reads', async () => {
    const manager = {} as any, service = new LlsTaskService(manager);
    const relay = new EditorRelay(manager, service, new EditorContinuation(service), () => {});
    const settings = { normalModel: 'p/m', taskFlowModel: '', compactionModel: '', reasoningEffort: 'auto' as const,
        permissionMode: 'acceptEdits' as const, subagentsEnabled: false, autoCompactEnabled: false, codePreviewEnabled: false, cacheTtl: 'default' as const };
    let entered!: () => void; const reading = new Promise<void>(resolve => { entered = resolve; });
    try {
        await relay.start(); relay.configure(settings); relay.active = true;
        (relay as any).server.once('request', entered);
        let request!: http.ClientRequest;
        const response = new Promise<{ status?: number; body: string }>((resolve, reject) => {
            request = http.request(`${relay.url}/v1/messages`, { method: 'POST' }, incoming => {
                let body = ''; incoming.on('data', chunk => { body += chunk; });
                incoming.on('end', () => resolve({ status: incoming.statusCode, body })); incoming.on('error', reject);
            });
            request.on('error', reject); request.write('{');
        });
        await reading; relay.configure(settings); request.end('}');
        const result = await response;
        assert.equal(result.status, 403); assert.equal(JSON.parse(result.body).error.code, 'EDITOR_RELAY_REVOKED');
        assert.equal(relay.inFlight, 0);
    } finally { relay.dispose(); service.dispose(); }
});

test('parallel editor relays freeze separate settings and closing A leaves B available', async () => {
    const requests: any[] = [], headers: http.IncomingHttpHeaders[] = [];
    const beta = 'thinking-display-updates-2026-08-18, future-feature-2099-01-01';
    const upstream = http.createServer((req, res) => {
        let body = ''; req.on('data', chunk => body += chunk); req.on('end', () => {
            const value = JSON.parse(body); requests.push(value); headers.push(req.headers);
            res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'same', type: 'message', role: 'assistant', model: value.model, content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 1 } }));
        });
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as import('node:net').AddressInfo).port;
    const manager = { getProviderWithSecret: async () => ({ id: 'p', enabled: true, apiType: 'anthropic', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'synthetic', models: [] }),
        getProviderModel: () => ({}), isModelEnabled: () => true, getGlobalSystemPrompt: () => '', getWorkspaceSystemPrompt: () => '', getResolvedUiLanguage: () => 'en' } as unknown as import('../../configManager').ConfigManager;
    const services = [new LlsTaskService(manager), new LlsTaskService(manager)];
    const relays = services.map(service => new EditorRelay(manager, service, new EditorContinuation(service), () => {}));
    try {
        await Promise.all(relays.map(relay => relay.start()));
        relays.forEach((relay, i) => { relay.configure({ normalModel: `p/model-${i}`, taskFlowModel: '', compactionModel: 'p/compact', reasoningEffort: i ? 'low' : 'high', permissionMode: 'acceptEdits', subagentsEnabled: !!i, autoCompactEnabled: false, codePreviewEnabled: false, cacheTtl: 'default' }); relay.active = true; relay.sessionId = `session-${i}`; });
        const send = (relay: InstanceType<typeof EditorRelay>, text: string) => fetch(`${relay.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'anthropic-beta': beta, authorization: 'Bearer client-secret', 'x-api-key': 'client-key' }, body: JSON.stringify({ thinking: { type: 'adaptive', display: 'updates' }, messages: [{ role: 'user', content: text }], tools: [{ name: 'Agent', input_schema: { type: 'object' } }], model: 'wrong', max_tokens: 20, metadata: { user_id: 'native-user' } }) });
        await Promise.all(relays.map(async relay => { const response = await send(relay, 'hello'); assert.equal(response.status, 200); await response.text(); }));
        assert.equal(requests.find(r => r.model === 'model-0').output_config.effort, 'high');
        assert.equal(requests.find(r => r.model === 'model-1').output_config.effort, 'low');
        assert.equal(requests.find(r => r.model === 'model-0').tools.length, 0);
        relays[0].dispose(); const b = await send(relays[1], '/compact'); assert.equal(b.status, 200); await b.text();
        assert.equal(requests[requests.length - 1].model, 'compact');
        // Anthropic rejects unknown metadata keys; the relay's internal session binding must stay local.
        assert.equal(requests.length, 3);
        for (const sent of requests) assert.deepEqual(sent.metadata, { user_id: 'native-user' });
        // Beta-gated body fields must travel with their declaration, never with client credentials.
        assert.equal(requests[0].thinking.display, 'updates');
        for (const sent of headers) {
            assert.equal(sent['anthropic-beta'], beta);
            assert.equal(JSON.stringify(sent).includes('client-'), false);
        }
        // Without CLI metadata, the internal binding must not leave an empty object behind either.
        const bare = await fetch(`${relays[1].url}/v1/messages`, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], model: 'wrong', max_tokens: 20 }) });
        assert.equal(bare.status, 200); await bare.text();
        assert.equal('metadata' in requests[requests.length - 1], false);
        assert.equal(headers[headers.length - 1]['anthropic-beta'], undefined);
    } finally { relays.forEach(relay => relay.dispose()); services.forEach(service => service.dispose()); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())); }
});

/** Workflow creation and state-update tools traverse real local relays without mutating another side's service or continuation queue. */
test('workflow tools from separate relays never overwrite another task flow', async () => {
    const upstream = http.createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const body = JSON.parse(raw);
            const update = body.messages.at(-1)?.content === 'update';
            const owner = body.model;
            const tool = update
                ? { name: 'update_llsccai_task_workflow', input: { updates: [{ taskId: 'same-task', status: 'completed' }] } }
                : { name: 'create_llsccai_task_workflow', input: { workflow: { title: owner, summary: 'owned plan', tasks: [{ id: 'same-task', title: owner + ' step', description: '', status: 'pending' }] } } };
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ id: 'same-upstream-id', type: 'message', role: 'assistant', model: owner,
                content: [{ type: 'tool_use', id: 'same-call', ...tool }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } }));
        });
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as import('node:net').AddressInfo).port;
    const manager = { getProviderWithSecret: async () => ({ id: 'p', enabled: true, apiType: 'anthropic', baseUrl: `http://127.0.0.1:${port}`, authMode: 'none', models: [] }),
        getProviderModel: () => ({}), isModelEnabled: () => true, getGlobalSystemPrompt: () => '', getWorkspaceSystemPrompt: () => '', getResolvedUiLanguage: () => 'en' } as any;
    const right = new LlsTaskService(manager);
    right.createWorkflow({ title: 'right', summary: '', tasks: [{ id: 'same-task', title: 'right task', description: '', status: 'pending' }] });
    const services = [new LlsTaskService(manager), new LlsTaskService(manager)];
    const continuations = services.map(service => new EditorContinuation(service));
    const relays = services.map((service, i) => new EditorRelay(manager, service, continuations[i], () => {}));
    try {
        await Promise.all(relays.map(relay => relay.start()));
        relays.forEach((relay, index) => {
            relay.configure({ normalModel: `p/flow-${index}`, taskFlowModel: '', compactionModel: '', reasoningEffort: 'auto', permissionMode: 'acceptEdits', subagentsEnabled: false, autoCompactEnabled: false, codePreviewEnabled: false, cacheTtl: 'default' });
            relay.active = true; relay.sessionId = 'workflow-session-' + index;
        });
        /** Send workflow traffic only to the explicitly selected capability, using no external provider. */
        const send = async (index: number, text: string) => {
            const response = await fetch(`${relays[index].url}/v1/messages`, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: text }], model: 'ignored', max_tokens: 100 }) });
            assert.equal(response.status, 200); await response.text();
        };
        await Promise.all([send(0, '@llsccai-task left fixture'), send(1, '@llsccai-task parallel fixture')]);
        assert.deepEqual(services.map(service => service.getSnapshot().workflow?.title), ['flow-0', 'flow-1']);
        assert.equal(right.getSnapshot().workflow?.title, 'right');
        assert.equal(continuations[0].consume(), true); assert.equal(continuations[1].consume(), true);
        await send(0, 'update');
        assert.equal(services[0].isWorkflowCompleted(), true);
        assert.equal(services[1].getSnapshot().workflow?.tasks[0].status, 'pending');
        assert.equal(right.getSnapshot().workflow?.tasks[0].status, 'pending');
        relays[0].dispose();
        await send(1, 'update');
        assert.equal(services[1].isWorkflowCompleted(), true);
        assert.equal(right.isWorkflowCompleted(), false);
    } finally {
        relays.forEach(relay => relay.dispose()); continuations.forEach(continuation => continuation.disposeAll());
        services.forEach(service => service.dispose()); right.dispose(); upstream.closeAllConnections();
        await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
});
