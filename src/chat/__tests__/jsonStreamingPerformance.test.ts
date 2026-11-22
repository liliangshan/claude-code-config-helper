/** @file Incremental JSON and tool-argument performance tests, without executing a CLI or external tools. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JsonObjectScanner } from '../cli/jsonObjectScanner';
import { installVscodeStub } from './testUtils/vscodeStub';
installVscodeStub({ values: {} });
const { StreamJsonCliAdapter } = require('../cli/cliAdapter') as typeof import('../cli/cliAdapter');

/** Feed the production parser with deterministic JSONL chunks. */
function feed(adapter: InstanceType<typeof StreamJsonCliAdapter>, event: unknown) {
    return adapter.parseOutput({ source: 'stdout', text: JSON.stringify(event) + '\n', receivedAt: 1 });
}

/** Build a parser-only process substitute. */
function adapter() {
    return new StreamJsonCliAdapter({ onChunk: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }) } as any);
}

test('incremental scanner retains escaped strings, nested objects and cursor positions across chunks', () => {
    const scanner = new JsonObjectScanner();
    const raw = 'prefix ' + JSON.stringify({ value: 'a\\"}b', nested: [{ a: 'ok' }] });
    let boundary;
    for (let i = 1; i <= raw.length; i++) {
        boundary = scanner.scan(raw.slice(0, i));
        if (i < raw.length) { assert.equal(boundary, undefined); assert.equal((scanner as any).offset, i); }
    }
    assert.deepEqual(boundary, { start: 7, end: raw.length });
    assert.deepEqual(scanner.scan('{}'), { start: 0, end: 2 });
});

test('fragmented result is preserved while partial stdout scanning never restarts at the beginning', () => {
    const a = adapter();
    try {
        const content = 'safe output '.repeat(100000);
        const raw = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'fixture', content }] } });
        let events: any[] = [];
        for (let i = 0; i < raw.length; i += 8192) {
            events = events.concat(a.parseOutput({ source: 'stdout', text: raw.slice(i, i + 8192), receivedAt: 1 }));
            if (i + 8192 < raw.length) assert.equal((a as any).stdoutScanner.offset, i + 8192);
        }
        const tool = events.flatMap(event => event.segments || []).find(segment => segment.tool);
        assert.equal(tool.tool.resultText, content);
        const next = feed(a, { type: 'result', subtype: 'success', result: '', is_error: false });
        assert.ok(next.length > 0);
    } finally { a.dispose(); }
});

test('completed calls stop retaining payloads strongly but visible calls still receive late updates', () => {
    const a = adapter();
    try {
        feed(a, { type: 'assistant', message: { id: 'm', content: [{ type: 'tool_use', id: 'call', name: 'Read', input: { file_path: '/fixture' } }] } });
        const first = feed(a, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call', content: 'first' }] } });
        const segment = first.flatMap(event => event.type === 'segments' ? event.segments : [])[0];
        assert.equal((a as any).toolSegmentById.size, 0);
        assert.equal((a as any).completedTools.get('call').deref(), segment);
        const late = feed(a, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call', content: 'late' }] } });
        const updated = late.flatMap(event => event.type === 'segments' ? event.segments : [])[0];
        assert.equal(updated, segment); assert.equal(updated.tool?.resultText, 'late'); assert.equal(updated.tool?.name, 'Read');
        assert.equal(updated.responseCallId, 'call');
    } finally { a.dispose(); }
});

test('small argument deltas produce bounded partial previews and one exact completed input', () => {
    const a = adapter();
    try {
        feed(a, { type: 'message_start', message: { id: 'message' } });
        feed(a, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'write', name: 'Write', input: {} } });
        const input = { file_path: '/fixture/not-written.ts', content: 'x'.repeat(524288) };
        const raw = JSON.stringify(input);
        let emitted = 0, last: any;
        for (let i = 0; i < raw.length; i += 128) {
            const segments = feed(a, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: raw.slice(i, i + 128) } }).flatMap(event => event.type === 'segments' ? event.segments : []);
            emitted += segments.length;
            if (segments.length) last = segments[segments.length - 1];
        }
        assert.ok(emitted < 25, 'Partial preview count must not grow once per token');
        assert.deepEqual(last.tool.input, input);
        const done = feed(a, { type: 'content_block_stop', index: 0 });
        assert.deepEqual(done.flatMap(event => event.type === 'segments' ? event.segments : [])[0].tool?.input, input);
    } finally { a.dispose(); }
});
