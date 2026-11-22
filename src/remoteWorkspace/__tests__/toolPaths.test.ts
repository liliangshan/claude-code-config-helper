/** @file Display-only tool paths: allowlisted inputs, streaming updates, credential redaction and frame bounds. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatMessage, ChatSegment } from '../../chat/protocol';
import { transcriptToolPaths } from '../toolPaths';
import { assistantTranscript, toolTranscriptFingerprint } from '../toolTranscript';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({ values: {} });
const { visibleRecords } = require('../service') as typeof import('../service');

/** Create a real-shaped call without executing a tool or touching the filesystem. */
function call(input: unknown, name = 'Read', id = 'call'): ChatSegment {
    return { id, requestId: 'request', kind: 'tool', tool: { name, status: 'running', input } };
}
/** Put calls in one pending assistant to exercise the production transcript projection. */
function message(segments: ChatSegment[]): ChatMessage {
    return { id: 'assistant', role: 'assistant', pending: true, createdAt: 1, segments };
}

test('explicit file, notebook and search paths are sent without unrelated arguments', () => {
    for (const name of ['Read', 'Edit', 'Write', 'MultiEdit', 'functions.Read', 'mcp__files__read']) {
        const records = assistantTranscript(message([call({ file_path: '/work/项目/file.ts', content: 'PRIVATE_CONTENT', old_string: 'PRIVATE_OLD', new_string: 'PRIVATE_NEW', description: 'PRIVATE_DESCRIPTION' }, name)]));
        assert.deepEqual(records[0].toolPaths, ['/work/项目/file.ts']);
        assert.equal(records[0].toolResult, undefined);
        assert.doesNotMatch(JSON.stringify(records), /PRIVATE|content|old_string|description/);
    }
    assert.deepEqual(transcriptToolPaths(call({ notebook_path: 'notes/test.ipynb' }, 'NotebookEdit')), ['notes/test.ipynb']);
    assert.deepEqual(transcriptToolPaths(call({ path: '/work/project', pattern: 'PRIVATE_PATTERN' }, 'Grep')), ['/work/project']);
    assert.deepEqual(transcriptToolPaths(call({ filePath: 'C:\\work\\main.ts', directoryPath: '\\\\server\\share' })), ['C:\\work\\main.ts', '\\\\server\\share']);
    assert.deepEqual(transcriptToolPaths(call({ paths: ['a.ts', 'a.ts', 'b.ts'], file: './a b.txt', filename: 'test.md' })), ['a.ts', 'b.ts', './a b.txt', 'test.md']);
});

test('non-path payloads, schemes, controls, oversized and malformed values are omitted', () => {
    for (const value of ['', ' ', 'https://example.com/file?token=hidden', ' file:///private/file', 'javascript:alert(1)', 'data:image/png;base64,AAAA', '/one\n/two', '/work/\u202eabc', '/work/\u0085abc', 'x'.repeat(1025), '🙂'.repeat(513), {}, 42, null]) {
        assert.deepEqual(transcriptToolPaths(call({ file_path: value })), [], String(value));
    }
    for (const input of [null, [], '/work/test', { command: 'cat /work/secret', pattern: '/private/**', input: { file_path: '/nested' } }]) {
        assert.deepEqual(transcriptToolPaths(call(input, 'Bash')), []);
    }
    const hidden = call({ file_path: '/hidden' }); hidden.thinking = { text: 'hidden', complete: true };
    assert.deepEqual(transcriptToolPaths(hidden), []);
    assert.deepEqual(transcriptToolPaths(call({ paths: Array.from({ length: 20 }, (_, index) => '/work/' + index) })), Array.from({ length: 8 }, (_, index) => '/work/' + index));
    assert.deepEqual(transcriptToolPaths(call({ file_path: '/work/known-secret-value.ts' }), ['known-secret-value']), ['/work/[REDACTED].ts']);
    assert.deepEqual(transcriptToolPaths(call({ file_path: '/work/password=hidden' })), ['/work/password="[REDACTED]"']);
    assert.deepEqual(transcriptToolPaths(call({ file_path: '/work/' + '中'.repeat(1007) + '/password=a' })), []);
});

test('streamed paths trigger synchronization and keep call identity through result-only patches', () => {
    const segment = call({}), owner = message([segment]);
    const before = assistantTranscript(owner), fingerprint = toolTranscriptFingerprint([owner]);
    assert.equal(before[0].toolPaths, undefined);
    segment.tool!.input = { file_path: '/work/main.ts', content: 'PRIVATE' };
    const withPath = assistantTranscript(owner), changed = toolTranscriptFingerprint([owner]);
    assert.notEqual(changed, fingerprint); assert.equal(withPath[0].id, before[0].id);
    segment.tool!.input = { file_path: '/work/main.ts', content: 'CHANGED_PRIVATE' };
    assert.equal(toolTranscriptFingerprint([owner]), changed);
    owner.segments.push({ ...call(undefined), tool: { name: 'Read', status: 'success', resultText: 'done' } });
    const done = assistantTranscript(owner);
    assert.equal(done.length, 1); assert.deepEqual(done[0].toolPaths, ['/work/main.ts']); assert.equal(done[0].toolResult, 'done');
    segment.tool!.input = { file_path: '/work/other.ts' };
    assert.notEqual(toolTranscriptFingerprint([owner]), changed);
});

test('path metadata remains inside the existing twenty-record and serialized frame budgets', () => {
    const owner = message(Array.from({ length: 25 }, (_, index) => call({ paths: Array.from({ length: 8 }, (_, path) => String(path) + '中'.repeat(1023)) }, 'Read', 'call-' + index)));
    const records = visibleRecords([owner]);
    assert.equal(records.length, 20);
    assert.ok(Buffer.byteLength(JSON.stringify(records)) <= 240 * 1024);
    assert.ok(records.some(record => record.truncated));
    const redacted = visibleRecords([message([call({ file_path: '/work/known-secret-value.ts' })])], undefined, ['known-secret-value']);
    assert.deepEqual(redacted[0].toolPaths, ['/work/[REDACTED].ts']);
});
