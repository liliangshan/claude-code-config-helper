/** @file Ordered tool transcript privacy, stable identity and shared-window regressions. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatMessage, ChatSegment } from '../../chat/protocol';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { assistantTranscript, toolTranscriptFingerprint } from '../toolTranscript';
installVscodeStub({ values: {} });
const { visibleRecords } = require('../service') as typeof import('../service');

/** Make synthetic tool metadata whose non-path inputs stay private, with a distinct public result. */
function call(id: string, name = 'Read'): ChatSegment {
    return { id, kind: 'tool', requestId: 'request', tool: { name, status: 'running', input: { command: 'PRIVATE_INPUT' }, resultText: 'Visible result', detail: 'PRIVATE_DETAIL' } };
}
/** Build an assistant whose visible prose and tools have explicit deterministic order. */
function assistant(segments: ChatSegment[], pending = false): ChatMessage {
    return { id: 'assistant', role: 'assistant', segments, createdAt: 2, pending, remoteCommandId: 'command' };
}
const user: ChatMessage = { id: 'user', role: 'user', segments: [], text: 'question', createdAt: 1 };

test('tools sit between prose in the same transcript rather than in an aggregated footer', () => {
    const message = assistant([{ kind: 'markdown', text: 'Before' }, call('one'), { kind: 'markdown', text: 'Between' }, call('two', 'Bash'), { kind: 'markdown', text: 'After' }]);
    const records = visibleRecords([user, message]);
    assert.deepEqual(records.map(record => record.toolName || record.text), ['question', 'Before', 'Read', 'Between', 'Bash', 'After']);
    assert.deepEqual(records.map(record => record.role), ['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
    assert.doesNotMatch(JSON.stringify(records), /PRIVATE|input|resultText|detail/);
    assert.equal(new Set(records.map(record => record.id)).size, records.length);
    assert.ok(records.filter(record => record.role === 'tool').every(record => record.text === '' && record.commandId === 'command'));
});

test('pending calls publish immediately and retain identities when result patches and final text arrive', () => {
    const message = assistant([{ kind: 'markdown', text: 'Before' }, call('one'), { kind: 'markdown', text: 'UNFINISHED' }], true);
    const first = visibleRecords([user, message]);
    assert.deepEqual(first.map(record => record.toolName || record.text), ['question', 'Before', 'Read']);
    const fingerprint = toolTranscriptFingerprint([user, message]);
    message.segments[1].tool!.status = 'success'; message.segments[1].tool!.resultText = 'MORE_PRIVATE';
    assert.notEqual(toolTranscriptFingerprint([user, message]), fingerprint);
    assert.equal(visibleRecords([user, message])[2].toolResult, 'MORE_PRIVATE');
    assert.deepEqual(visibleRecords([user, message]).map(record => record.id), first.map(record => record.id));
    message.segments.push(call('two')); assert.notEqual(toolTranscriptFingerprint([user, message]), fingerprint);
    assert.equal(visibleRecords([user, message]).filter(record => record.toolName === 'Read').length, 2);
    message.pending = false;
    assert.equal(visibleRecords([user, message])[2].id, first[2].id);
});

test('same call deduplicates but repeated names and same call IDs in separate requests remain separate', () => {
    const one = call('one'), two = { ...call('one'), requestId: 'request-two' };
    const records = assistantTranscript(assistant([one, { ...one }, two, call('two')]));
    assert.equal(records.length, 3); assert.equal(new Set(records.map(record => record.id)).size, 3);
    assert.ok(records.every(record => record.toolName === 'Read' && record.id.length <= 128));
});

test('tools share the twenty-record cap and never expose hidden, malformed or credential-bearing identifiers', () => {
    const message = assistant(Array.from({ length: 30 }, (_, index) => call('call-'+index)));
    const full = assistantTranscript(message), records = visibleRecords([user, message]);
    assert.equal(records.length, 20); assert.deepEqual(records.map(record => record.id), full.slice(-20).map(record => record.id));
    const thinking = call('hidden'); thinking.thinking = { text: 'PRIVATE', complete: true };
    const unsafe = assistant([call('one', 'Bash /private'), call('two', 'System'), call('three', 'Agent'), call('four', 'PRIVATE_API_KEY'), thinking]);
    assert.deepEqual(visibleRecords([unsafe], undefined, ['PRIVATE_API_KEY']), []);
    assert.ok(Buffer.byteLength(JSON.stringify(records)) < 240 * 1024);
});

/** Export measured usage once, below the exact request's final visible row, without exporting context. */
test('request usage belongs only to the final matching tool or prose record', () => {
    const measured = { context: { requestId: 'r1', modelId: 'test-model', providerId: 'private-provider' },
        status: 'completed', completeness: 'partial', inputTokens: 0, cacheReadInputTokens: 42, outputTokens: 9 } as NonNullable<ChatSegment['requestUsage']>;
    const tool = { ...call('a'), requestId: 'r1', requestUsage: measured };
    const reply: ChatSegment = { kind:'markdown', text:'Reply', requestId:'r1', requestUsage:measured };
    const next: ChatSegment = { ...reply, text:'Other request', requestId:'r2' };
    const first = assistant([tool, reply, next]);
    assert.deepEqual(assistantTranscript(first).map(r => r.usage), [undefined, {modelId:'test-model',inputTokens:0,cacheReadInputTokens:42,outputTokens:9}, undefined]);
    assert.equal(assistantTranscript(first,['test-model'])[1].usage, undefined);
    assert.equal(assistantTranscript(assistant([tool]))[0].usage?.modelId, 'test-model');
    assert.equal(visibleRecords([{...assistant([tool]),id:'earlier'},{...assistant([reply]),id:'later'}]).filter(r => r.usage).length, 1);
});
