/** @file Final mail prose selection and redaction regressions never contact SMTP or providers. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { finalAssistantText, finalAssistantReply } from '../finalReply';
import { RunNotifications } from '../runNotifications';
import { fitMailFrame, MAIL_REPLY_LIMIT, safeMailReply } from '../mailReply';
import { safeToolResult } from '../toolResult';
import type { ChatMessage } from '../../chat/protocol';

/** Mail contains trailing final prose rather than the tool transcript, hidden thinking or partial output. */
test('final assistant text excludes pre-tool commentary, tools, thinking and pending messages', () => {
    const message: ChatMessage = { id: 'reply', role: 'assistant', createdAt: 1, segments: [
        { kind: 'markdown', text: 'intermediate commentary' },
        { kind: 'tool', tool: { name: 'Read', status: 'success', resultText: 'PRIVATE_TOOL' } },
        { kind: 'markdown', text: 'PRIVATE_THINKING', thinking: { text: 'PRIVATE_THINKING', complete: true } },
        { kind: 'markdown', text: 'Final answer <script>literal</script>' },
        { kind: 'code', text: 'const result = 42;', language: 'ts' },
        { kind: 'fileRef', text: 'result.ts:7', filePath: '/private/result.ts' },
    ] };
    assert.equal(finalAssistantText(message), 'Final answer <script>literal</script>\n```ts\nconst result = 42;\n```\nresult.ts:7');
    assert.equal(finalAssistantText({ ...message, pending: true }), '');
    assert.equal(finalAssistantText({ ...message, role: 'user' }), '');
    assert.equal(finalAssistantText(undefined), '');
    assert.equal(finalAssistantText({ ...message, segments: message.segments.slice(0, 2) }), '');
});

/** Usage-only result rows cannot hide final prose, and substantive later work prevents a fallback to old commentary. */
test('final reply skips statistics tails but stops at tools, thinking and user boundaries', () => {
    const prose: ChatMessage = { id: 'final', role: 'assistant', createdAt: 1, segments: [{ kind: 'markdown', text: 'VISIBLE_FINAL_REPLY' }] };
    const usage: ChatMessage = { id: 'usage', role: 'assistant', createdAt: 2, segments: [{ kind: 'usage', usage: { inputTokens: 1 } }] };
    const empty: ChatMessage = { id: 'empty', role: 'assistant', createdAt: 3, segments: [] };
    assert.equal(finalAssistantReply([prose, usage, empty]), 'VISIBLE_FINAL_REPLY');
    const tool: ChatMessage = { id: 'tool', role: 'assistant', createdAt: 4, segments: [{ kind: 'tool', tool: { name: 'Bash', status: 'success' } }] };
    assert.equal(finalAssistantReply([prose, tool, usage]), '');
    const thinking: ChatMessage = { id: 'thinking', role: 'assistant', createdAt: 5, segments: [{ kind: 'markdown', text: 'PRIVATE', thinking: { text: 'PRIVATE', complete: true } }] };
    assert.equal(finalAssistantReply([prose, thinking, usage]), '');
    assert.equal(finalAssistantReply([prose, { ...empty, role: 'user' }, usage]), '');
    assert.equal(finalAssistantReply([prose, { ...empty, pending: true }]), '');
    assert.equal(finalAssistantReply([usage, empty]), '');
});

/** Adjacent final response messages are parts of the same answer, not a reason to mail only the last short sentence. */
test('final reply includes consecutive paragraphs and code after the last tool', () => {
    const messages: ChatMessage[] = [
        { id: 'old', role: 'assistant', createdAt: 1, segments: [{ kind: 'markdown', text: 'OLD_COMMENTARY' }] },
        { id: 'tool', role: 'assistant', createdAt: 2, segments: [{ kind: 'tool', tool: { name: 'Read', status: 'success', resultText: 'PRIVATE_TOOL' } }] },
        { id: 'first', role: 'assistant', createdAt: 3, segments: [{ kind: 'markdown', text: 'First complete paragraph' }] },
        { id: 'second', role: 'assistant', createdAt: 4, segments: [{ kind: 'text', text: 'Second paragraph' }, { kind: 'code', language: 'json', text: '{"ok": true}' }] },
        { id: 'usage', role: 'assistant', createdAt: 5, segments: [{ kind: 'usage', usage: { outputTokens: 10 } }] },
    ];
    const result = finalAssistantReply(messages);
    assert.equal(result, 'First complete paragraph\n\nSecond paragraph\n```json\n{"ok": true}\n```');
    assert.doesNotMatch(result, /OLD_COMMENTARY|PRIVATE_TOOL/);
});

/** Mail has its own larger budget while browser/tool records stay unchanged and secret redaction remains enabled. */
test('mail preserves long answers independently from tool result budgets', () => {
    const value = '中'.repeat(50000) + '\nEND_OF_FULL_REPLY';
    const mail = safeMailReply(value);
    assert.equal(mail.text, value);
    assert.equal(mail.truncated, false);
    assert.equal(safeToolResult(value).text.length, 16000);
    assert.equal(safeToolResult(value).truncated, true);
    const astral = safeMailReply('😀'.repeat(MAIL_REPLY_LIMIT / 2) + 'tail');
    assert.equal(astral.text.length, MAIL_REPLY_LIMIT);
    assert.equal(astral.truncated, true);
});

/** Escaped code can exceed the fixed WS frame; clip only the mail field and signal truncation instead of silently dropping the result. */
test('mail frames preserve completion identity and browser result under escaped payload pressure', () => {
    const normal = { type: 'run.ended', runId: 'id', result: '中'.repeat(MAIL_REPLY_LIMIT) };
    assert.equal(fitMailFrame(normal, 'result', 'truncated'), normal);
    const frame = { type: 'task.result', commandId: 'id', result: 'UNCHANGED_WEB_RESULT', finalReply: '\t'.repeat(MAIL_REPLY_LIMIT * 3), finalReplyTruncated: false };
    const fitted = fitMailFrame(frame, 'finalReply', 'finalReplyTruncated');
    assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= 256 * 1024);
    assert.equal(fitted.commandId, 'id');
    assert.equal(fitted.result, 'UNCHANGED_WEB_RESULT');
    assert.equal(fitted.finalReplyTruncated, true);
    assert.equal(frame.finalReplyTruncated, false);
    assert.equal(fitted.finalReply.length < frame.finalReply.length, true);
});

/** Completion evidence sanitizes first, clips safely and never reuses a previous reply on cancellation. */
test('run completion retains only bounded sanitized final reply text', () => {
    const runs = new RunNotifications();
    runs.begin('main:one');
    runs.end('succeeded', 'Final answer\npassword=synthetic-private\nhttps://user:pass@example.com/result?signature=private\n' + '中'.repeat(MAIL_REPLY_LIMIT + 1000));
    const event = runs.pending()[0];
    assert.ok(event.result?.startsWith('Final answer'));
    assert.doesNotMatch(event.result || '', /synthetic-private|user:pass|signature=private/);
    assert.equal(event.truncated, true);
    assert.ok((event.result?.length || 0) <= MAIL_REPLY_LIMIT);
    runs.begin('main:two');
    runs.end('cancelled', 'not a final completed reply');
    assert.equal(runs.pending()[1].result, undefined);
});
