/** @file Name-only tool progress privacy, turn isolation and reset regressions. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatMessage, ChatSegment } from '../../chat/protocol';
import { recentToolNames } from '../toolProgress';

/** Create one synthetic conversation message without invoking tools or models. */
function message(role: ChatMessage['role'], segments: ChatSegment[] = []): ChatMessage {
    return { id: role, role, segments, text: 'PRIVATE_PROMPT', createdAt: 1 };
}
/** Include deliberately private call fields to prove that projection can return only the identifier. */
function tool(name: string): ChatSegment {
    return { kind: 'tool', tool: { name, status: 'running', input: { command: 'PRIVATE_COMMAND', path: '/private/input' }, resultText: 'PRIVATE_RESULT', detail: 'PRIVATE_DETAIL' } };
}

test('tool progress contains only current user-turn names, including quick completed calls', () => {
    const completed = tool('Read'); completed.tool!.status = 'success';
    const messages = [message('user'), message('assistant', [tool('OldTool')]), message('user'), message('assistant', [completed, tool('Bash'), tool('Read'), tool('mcp__llsccaiImage__openapi_generate_image')])];
    assert.deepEqual(recentToolNames(messages, true), ['Bash', 'Read', 'mcp__llsccaiImage__openapi_generate_image']);
    assert.doesNotMatch(JSON.stringify(recentToolNames(messages, true)), /PRIVATE|private|OldTool/);
    assert.deepEqual(recentToolNames(messages, false), []);
    assert.deepEqual(recentToolNames([...messages, message('user')], true), []);
});

test('tool progress rejects descriptions, unsafe names, hidden tools and non-assistant segments', () => {
    const thinking = tool('Hidden'); thinking.thinking = { text: 'PRIVATE', complete: true };
    assert.deepEqual(recentToolNames([message('user'), message('system', [tool('SystemSecret')]), message('assistant', [thinking, tool('System'), tool('Agent'), tool('Task'), tool('EnterPlanMode'), tool('ExitPlanMode'), tool('/private/path'), tool('Bash --secret'), tool('<script>'), tool('a'.repeat(129)), tool('Edit')])], true), ['Edit']);
    assert.deepEqual(recentToolNames([message('assistant', [tool('Historical')])], true), []);
});

test('names remain bounded, preserve recent order and never leak between independent runtime inputs', () => {
    const left = [message('user'), message('assistant', Array.from({ length: 20 }, (_, index) => tool('Tool' + index)))];
    const right = [message('user'), message('assistant', [tool('RightOnly')])];
    assert.deepEqual(recentToolNames(left, true), Array.from({ length: 8 }, (_, index) => 'Tool' + (index + 12)));
    assert.deepEqual(recentToolNames(right, true), ['RightOnly']);
});
