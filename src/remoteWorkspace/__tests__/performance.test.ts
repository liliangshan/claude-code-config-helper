/** @file Bounded performance regressions for remote projections, redaction and coalesced publication. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import type { ChatMessage } from '../../chat/protocol';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { safeToolResult } from '../toolResult';
import { assistantTranscript } from '../toolTranscript';
import { RunNotifications } from '../runNotifications';
installVscodeStub({ values: {} });
const { visibleRecords, RemoteWorkspaceService } = require('../service') as typeof import('../service');

/** Build one result with a getter that detects work on discarded history. */
function message(index: number, read: () => string): ChatMessage {
    return { id: 'm' + index, role: 'assistant', createdAt: index, segments: [{ id: 'call' + index, kind: 'tool', tool: { name: 'Read', status: 'success', get resultText() { return read(); } } }] };
}

test('redaction handles long labels, escaped values and oversized data without unbounded backtracking', () => {
    const module = require.resolve('../toolResult');
    const run = spawnSync(process.execPath, ['-e', `const {safeToolResult}=require(${JSON.stringify(module)});for(const text of ['a'.repeat(65536),'a_'.repeat(32768),' '.repeat(65536)+'password="hidden\\\\\"still-secret"'])safeToolResult(text);`], { timeout: 3000, encoding: 'utf8' });
    assert.equal(run.error, undefined); assert.equal(run.status, 0, run.stderr);
    assert.equal(safeToolResult('A'.repeat(2 * 1024 * 1024)).truncated, true);
    const result = safeToolResult('{"password":"first\\"second","api_key":"key-value","ok":true}\nANTHROPIC_AUTH_TOKEN=hide-me\nbase64="binary"');
    assert.doesNotMatch(result.text, /first|second|key-value|hide-me|binary/); assert.match(result.text, /"ok":true/);
    assert.doesNotMatch(safeToolResult('password="unterminated secret').text, /unterminated secret/);
    assert.doesNotMatch(safeToolResult('password\n=\n"multiline-secret"').text, /multiline-secret/);
});

test('discarded historical results are never read or redacted while the latest twenty retain order', () => {
    const messages = Array.from({ length: 160 }, (_, index) => message(index, () => {
        if (index < 140) assert.fail('Discarded result was accessed');
        return 'result-' + index;
    }));
    const records = visibleRecords(messages);
    assert.equal(records.length, 20); assert.equal(records[0].toolResult, 'result-140'); assert.equal(records[19].toolResult, 'result-159');
});

test('one large assistant selects tool slots before reading output and retains duplicate result patches', () => {
    const owner: ChatMessage = { id: 'owner', role: 'assistant', createdAt: 1, segments: Array.from({ length: 100 }, (_, index) => message(index, () => {
        if (index < 80) assert.fail('Discarded call was redacted'); return 'output-' + index;
    }).segments[0]) };
    owner.segments.push({ id: 'call99', kind: 'tool', tool: { name: 'Read', status: 'failed', resultText: 'late patch' } });
    const records = assistantTranscript(owner, [], 20);
    assert.equal(records.length, 20); assert.equal(records[19].toolResult, 'late patch'); assert.equal(records[19].toolStatus, 'failed');
});

test('fifty invalidations during an active pass produce only one latest follow-up', async () => {
    let calls = 0, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const service = new RemoteWorkspaceService({ workspaceState: { get: (_: string, fallback: unknown) => fallback }, secrets: { get: async () => undefined } } as any,
        { listProviders: () => [{ id: 'fixture' }], getProviderWithSecret: async () => { calls++; if (calls === 1) await gate; return {}; } } as any);
    const state = service as any;
    state.account = { token: 'synthetic', computer: { credential: 'synthetic' } }; state.epoch = 'fixture';
    state.journal = { pending: () => [], flush: async () => {} };
    try {
        const first = state.publish(); await new Promise<void>(resolve => setImmediate(resolve));
        const queued = Array.from({ length: 50 }, () => state.publish());
        release(); await Promise.all([first, ...queued]); assert.equal(calls, 2);
    } finally { release(); await service.close(); }
});

test('slow image uploads stay outside publication with two-job concurrency and stale completion fencing', async t => {
    const records = require('../imageRecords') as typeof import('../imageRecords');
    const upload = require('../imageUpload') as typeof import('../imageUpload');
    const registry = require('../registry') as typeof import('../registry');
    const service = new RemoteWorkspaceService({ workspaceState: { get: (_: string, fallback: unknown) => fallback }, secrets: { get: async () => undefined } } as any, { listProviders: () => [] } as any);
    const state = service as any;
    const account = { token: 'synthetic', computer: { id: 'pc', credential: 'synthetic' } };
    const binding = { cwd: '/fixture', workspacePath: 'file:///fixture', target: 'one:initial', targetVersion: 1, conversationId: 'one', chatArea: 'parallel' };
    const releases: Array<(value: any) => void> = [];
    t.mock.method(records, 'imageCompletion', () => ({ text: 'image completed', images: Array.from({ length: 3 }, (_, index) => ({ src: 'data:image/png;base64,fixture' + index, mimeType: 'image/png' })) }));
    t.mock.method(upload, 'uploadRemoteImage', async () => new Promise(resolve => { releases.push(resolve); }));
    t.mock.method(registry, 'remoteRuntime', () => ({ remoteTarget: () => binding.target } as any));
    state.account = account; state.bindings = [binding]; state.generation = 1;
    try {
        const source: ChatMessage = { id: 'image', role: 'user', text: 'fixture', segments: [], createdAt: 1 };
        const pending = state.projectImages(source, binding, account, 1);
        assert.equal(pending.images.length, 0); assert.match(pending.text, /IMAGE_OUTPUT_UNAVAILABLE/);
        await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(releases.length, 2);
        const jobs = [...state.imageJobs.values()];
        releases[0]({ src: '/workspace/api/v1/images/one', mimeType: 'image/png' }); await jobs[0];
        assert.equal(state.projectImages(source, binding, account, 1).images.length, 1);
        await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(releases.length, 3);
        const remaining = [...state.imageJobs.values()]; state.generation++;
        releases[1]({ src: '/workspace/api/v1/images/two', mimeType: 'image/png' });
        releases[2]({ src: '/workspace/api/v1/images/three', mimeType: 'image/png' });
        await Promise.all(remaining); assert.equal(state.uploadedImages.size, 1);
    } finally { await service.close(); }
});

/** A heartbeat can retry a transient upload, but never invalid data, an expired binding or the model request. */
test('image retries use the same generated output with a bounded backoff', async t => {
    const service = new RemoteWorkspaceService({ workspaceState: {get: (_: string, v: unknown) => v} } as any, {listProviders: () => []} as any);
    const state = service as any, account = {computer:{id:'pc'}}, binding = {workspacePath:'file:///root',target:'t',conversationId:'c'};
    const records = require('../imageRecords'), transport = require('../imageUpload');
    let now = Date.now(), uploads = 0, mode = 'temporary'; t.mock.method(Date, 'now', () => now);
    t.mock.method(records, 'imageCompletion', () => ({text:'fixture', images:[{src:'data:image/png;base64,fixture',mimeType:'image/png'}]}));
    t.mock.method(transport, 'uploadRemoteImage', async () => { uploads++; if (mode === 'ok') return {src:'/workspace/api/v1/images/fixture',mimeType:'image/png'};
        throw Error(mode === 'temporary' ? 'IMAGE_OUTPUT_UNAVAILABLE' : 'IMAGE_OUTPUT_INVALID'); });
    state.bindingRuntime=()=>({remoteTarget:()=>binding.target}); state.account=account; state.bindings=[binding];
    const render=async (m: object) => {const r=state.projectImages(m,binding,account,state.generation);await Promise.all(state.imageJobs.values());return r;};
    const message=()=>({role:'user',id:'fixture',text:'output',segments:[]});
    try {
        const a=message(); await render(a); mode='ok'; await render(a); assert.equal(uploads,1);
        now+=60000; await render(a); assert.equal((await render(a)).images.length,1); assert.equal(uploads,2);
        const b=message(); mode='invalid'; await render(b); now+=60000; await render(b); assert.equal(uploads,3);
        const c=message(); mode='temporary'; for(let i=0;i<5;i++){await render(c);now+=60000;} assert.equal(uploads,6);
        const d=message(); await render(d); now+=60000; state.bindings=[]; await render(d); assert.equal(uploads,7);
    } finally { await service.close(); }
});

test('logical completion defers mail projection until consumed and never persists raw text', () => {
    const runs = new RunNotifications(); runs.begin('fixture'); runs.end('succeeded', 'password="PRIVATE"\nanswer');
    assert.equal((runs as any).completed[0].result, undefined);
    const event = runs.pending()[0]; assert.match(event.result!, /answer/); assert.doesNotMatch(event.result!, /PRIVATE/);
    assert.equal((runs as any).replies.size, 0);
    runs.acknowledge(event.runId); assert.deepEqual(runs.pending(), []);
});
