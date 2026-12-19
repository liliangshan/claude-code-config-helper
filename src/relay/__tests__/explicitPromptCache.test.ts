/**
 * @file Chat 显式 Prompt Cache 请求处理单元测试。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    applyChatExplicitPromptCache,
    applyResponsesExplicitPromptCache,
    type ChatExplicitCacheBody,
    type ResponsesExplicitCacheBody,
    extractExplicitCacheSessionId
} from '../explicitPromptCache';
import { convertAnthropicToOpenAIChat } from '../converters/anthropicToOpenAIChat';
import { convertAnthropicToOpenAIResponses, type OpenAIResponsesInputItem } from '../converters/anthropicToOpenAIResponses';
import { arrangeResponsesPrefix } from '../converters/responsesInstructionLayout';

test('严格提取 metadata 中的纯 session_id，不回退到原始 user_id', () => {
    assert.equal(extractExplicitCacheSessionId({ metadata: { session_id: ' direct ' } }), 'direct');
    assert.equal(extractExplicitCacheSessionId({
        metadata: { user_id: JSON.stringify({ device_id: 'd', account_uuid: 'a', session_id: ' nested ' }) }
    }), 'nested');
    assert.equal(extractExplicitCacheSessionId({ metadata: { user_id: 'raw-user-id' } }), '');
    assert.equal(extractExplicitCacheSessionId({ metadata: { user_id: '{invalid' } }), '');
    assert.equal(extractExplicitCacheSessionId({ metadata: { user_id: JSON.stringify({ device_id: 'd' }) } }), '');
});

test('Chat 显式缓存一次写入 key、30m options 和 system 消息断点并保持幂等', () => {
    const body: ChatExplicitCacheBody = {
        messages: [
            { role: 'system', content: 'static prefix' },
            { role: 'user', content: 'dynamic suffix' }
        ]
    };
    assert.deepEqual(applyChatExplicitPromptCache(body, ' session-1 '), { applied: true });
    const once = JSON.stringify(body);
    assert.deepEqual(applyChatExplicitPromptCache(body, 'session-1'), { applied: true });
    assert.equal(JSON.stringify(body), once);
    assert.equal(body.prompt_cache_key, 'session-1');
    assert.deepEqual(body.prompt_cache_options, { mode: 'explicit', ttl: '30m' });
    assert.deepEqual(body.messages[0].cache_control, { prompt_cache_breakpoint: { mode: 'explicit' } });
    assert.equal('cache_control' in body.messages[1], false);
});

test('缺少 session_id 或 system 时不写入任何部分字段', () => {
    const missingSession = { messages: [{ role: 'system', content: 'prefix' }] };
    assert.deepEqual(applyChatExplicitPromptCache(missingSession, ''), {
        applied: false,
        reason: 'missing_session_id'
    });
    assert.equal('prompt_cache_key' in missingSession, false);
    assert.equal('cache_control' in missingSession.messages[0], false);

    const missingSystem = { messages: [{ role: 'user', content: 'hello' }] };
    assert.deepEqual(applyChatExplicitPromptCache(missingSystem, 'session-1'), {
        applied: false,
        reason: 'missing_system_message'
    });
    assert.equal('prompt_cache_key' in missingSystem, false);
});

test('转换器开启显式缓存时覆盖 passthrough 策略且不混入 ephemeral 标记', () => {
    const { body, warnings } = convertAnthropicToOpenAIChat({
        model: 'gpt-6-astra',
        system: [{ type: 'text', text: 'prefix', cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }] }],
        tools: [{ name: 'Read', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }]
    }, {
        cacheMode: 'passthrough',
        explicitCache: true,
        cacheSessionId: 'session-1'
    });

    assert.equal(body.prompt_cache_key, 'session-1');
    assert.deepEqual(body.prompt_cache_options, { mode: 'explicit', ttl: '30m' });
    assert.deepEqual(body.messages[0].cache_control, { prompt_cache_breakpoint: { mode: 'explicit' } });
    assert.equal(JSON.stringify(body).includes('ephemeral'), false);
    assert.ok(warnings.some((warning) => warning.code === 'unsupported_cache_control'));
});

test('显式缓存关闭时保持原 cacheMode 行为，开启但条件不足时仅返回 warning', () => {
    const original = {
        model: 'gpt-6-astra',
        system: [{ type: 'text', text: 'prefix', cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: 'hello' }]
    };
    const passthrough = convertAnthropicToOpenAIChat(original, {
        cacheMode: 'passthrough',
        explicitCache: false,
        cacheSessionId: 'ignored'
    });
    assert.equal(passthrough.body.prompt_cache_key, undefined);
    assert.ok(JSON.stringify(passthrough.body).includes('ephemeral'));

    const incomplete = convertAnthropicToOpenAIChat({ model: 'm', messages: [] }, {
        explicitCache: true,
        cacheSessionId: 'session-1'
    });
    assert.equal(incomplete.body.prompt_cache_key, undefined);
    assert.ok(incomplete.warnings.some((warning) => warning.code === 'explicit_cache_not_applied'));
});

test('Responses 显式缓存写入 key 和 options，保持 instructions 且不生成断点', () => {
    const body: ResponsesExplicitCacheBody = { instructions: 'static prefix' };
    assert.deepEqual(applyResponsesExplicitPromptCache(body, ' session-r '), { applied: true });
    const once = JSON.stringify(body);
    assert.deepEqual(applyResponsesExplicitPromptCache(body, 'session-r'), { applied: true });
    assert.equal(JSON.stringify(body), once);
    assert.equal(body.prompt_cache_key, 'session-r');
    assert.deepEqual(body.prompt_cache_options, { mode: 'explicit', ttl: '30m' });
    assert.equal(JSON.stringify(body).includes('cache_control'), false);
});

test('Responses 显式缓存缺少 session_id 或 instructions 时不写部分字段', () => {
    const missingSession = { instructions: 'prefix' };
    assert.deepEqual(applyResponsesExplicitPromptCache(missingSession, ''), {
        applied: false,
        reason: 'missing_session_id'
    });
    assert.equal('prompt_cache_key' in missingSession, false);

    const missingInstructions = {};
    assert.deepEqual(applyResponsesExplicitPromptCache(missingInstructions, 'session-r'), {
        applied: false,
        reason: 'missing_instructions'
    });
    assert.equal('prompt_cache_key' in missingInstructions, false);
});

test('Responses 显式缓存强制 instructions 并保留流式开关与工具消息配对', () => {
    const { body, warnings } = convertAnthropicToOpenAIResponses({
        model: 'gpt-6-astra',
        system: [{ type: 'text', text: 'prefix', cache_control: { type: 'ephemeral' } }],
        stream: true,
        messages: [
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' }, cache_control: { type: 'ephemeral' } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'result', cache_control: { type: 'ephemeral' } }] }
        ],
        tools: [{ name: 'lookup', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }]
    }, {
        cacheMode: 'passthrough',
        explicitCache: true,
        cacheSessionId: 'session-r'
    });

    assert.equal(body.instructions, 'Follow the developer instructions.');
    assert.equal(body.prompt_cache_key, 'session-r');
    assert.deepEqual(body.prompt_cache_options, { mode: 'explicit', ttl: '30m' });
    assert.equal(body.stream, true);
    assert.deepEqual(body.input, [
        { role: 'developer', content: [{ type: 'input_text', text: 'prefix' }] },
        { type: 'function_call', call_id: 'toolu_1', name: 'lookup', arguments: '{"q":"x"}' },
        { type: 'function_call_output', call_id: 'toolu_1', output: 'result' }
    ]);
    assert.equal(JSON.stringify(body).includes('cache_control'), false);
    assert.ok(warnings.some((warning) => warning.code === 'unsupported_cache_control'));
});

/** 与 CLI 首轮结构一致的合成文本；不读取实际项目、工具或历史记录。 */
const startup = [
    '# Environment', 'You have been invoked in the following environment: ',
    ' - Primary working directory: /fixture', ' - Platform: test', ' - OS Version: fixture', '',
    'The following deferred tools are now available via ToolSearch. Test catalog:', 'Example', '',
    "Today's date is 2026-12-17."
].join('\n');
const explicit = { explicitCache: true, cacheSessionId: 'session-r' };
const block = (text: string) => ({ type: 'text', text });
const inputText = (text: string) => ({ type: 'input_text', text });
/** Compare every item against the unoptimized wire history: only system roles may differ. */
const historyItem = (item: OpenAIResponsesInputItem): OpenAIResponsesInputItem =>
    'role' in item && item.role === 'system' ? { ...item, role: 'developer' } : item;
const initial = {
    model: 'gpt-6.3-astra', system: [block('first'), block('second')],
    messages: [{ role: 'user', content: [block('question')] }, { role: 'system', content: [block(startup)] }],
    tools: [{ name: 'ToolSearch', input_schema: { type: 'object' } }, { name: 'Read', input_schema: { type: 'object' } }]
};

for (const model of ['gpt-6.3-astra', 'gpt-astra-last', 'custom/responses-alias']) for (const stream of [false, true]) {
    test(`Responses cache prefix: ${model} stream=${stream} preserves the complete prefix through tool rounds`, () => {
        const first = { ...initial, model, stream };
        const later = { ...first, messages: [...first.messages,
            { role: 'assistant', content: [{ type: 'tool_use', id: 'call1', name: 'Read', input: { file_path: 'fixture.md' } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call1', content: 'fixture result' }] },
            { role: 'system', content: [block('later reminder')] }, { role: 'user', content: [block('next')] }
        ] };
        const original = JSON.stringify(later);
        const a = convertAnthropicToOpenAIResponses(first, explicit).body;
        const b = convertAnthropicToOpenAIResponses(later, explicit).body;
        assert.ok(a.instructions?.trim() && a.instructions.length < 100);
        assert.deepEqual(a.input, [
            { role: 'developer', content: [inputText('first\nsecond')] },
            { role: 'user', content: [inputText('question')] },
            { role: 'developer', content: [inputText(startup)] }
        ]);
        assert.equal(b.instructions, a.instructions);
        assert.deepEqual(b.input.slice(0, a.input.length), a.input);
        const uncached = convertAnthropicToOpenAIResponses(later, { explicitCache: false }).body;
        const { prompt_cache_key, prompt_cache_options, ...wire } = b;
        assert.deepEqual(uncached, wire);
        assert.deepEqual(convertAnthropicToOpenAIResponses(later).body, wire);
        const originalLayout = convertAnthropicToOpenAIResponses(later, { preserveInstructionLayout: true }).body;
        assert.deepEqual(b.input.slice(1), originalLayout.input.map(historyItem));
        assert.deepEqual(b.tools, convertAnthropicToOpenAIResponses(first).body.tools);
        assert.equal(b.prompt_cache_key, 'session-r');
        assert.deepEqual(b.prompt_cache_options, { mode: 'explicit', ttl: '30m' });
        assert.equal(b.stream, stream);
        assert.equal(JSON.stringify(later), original);
        assert.deepEqual(convertAnthropicToOpenAIResponses(later, explicit).body, b);
        assert.equal(JSON.stringify(b).includes('prompt_cache_breakpoint'), false);
    });
}

const mcpNotice = 'The following MCP servers require authentication before their tools can be used:';
const startupWithMcp = startup.replace('Example\n', `Example\n\n${mcpNotice}\nfixture-server\n\nThis session is non-interactive, fixture.\n`);

test('Responses: an embedded MCP notice stays in the complete startup prefix across turns and cache settings', () => {
    for (const text of [startupWithMcp, startupWithMcp.replace(/\n/g, '\r\n')]) {
        const first = { ...initial, model: 'gpt-astra-last', messages: [initial.messages[0], { role: 'system', content: [block(text)] }] };
        const later = { ...first, messages: [...first.messages,
            { role: 'assistant', content: '1' }, { role: 'system', content: mcpNotice }, { role: 'user', content: 'next' }
        ] };
        const prefix = convertAnthropicToOpenAIResponses(first).body.input;
        assert.deepEqual(prefix, [
            { role: 'developer', content: [inputText('first\nsecond')] },
            { role: 'user', content: [inputText('question')] },
            { role: 'developer', content: [inputText(text)] }
        ]);
        const plain = convertAnthropicToOpenAIResponses(later, { preserveInstructionLayout: true }).body;
        for (const explicitCache of [false, true]) {
            const body = convertAnthropicToOpenAIResponses(later, { ...explicit, explicitCache }).body;
            assert.deepEqual(body.input, [...prefix, ...plain.input.slice(2).map(historyItem)]);
            assert.equal(body.prompt_cache_key, explicitCache ? 'session-r' : undefined);
        }
    }
});

test('Responses: map only system roles in place, never reinterpret user content or tool results', () => {
    const user = { role: 'user', content: [block(startup)] };
    const reminder = { role: 'system', content: [block('dynamic reminder')] };
    for (const messages of [
        [user, reminder, ...initial.messages],
        [user, { role: 'system', content: mcpNotice }],
        [user, reminder, { role: 'system', content: startupWithMcp }],
        [user, { role: 'system', content: startup + '\n' + mcpNotice }],
        ...['<task-notification>', '<system-reminder>', '[SYSTEM NOTIFICATION]'].map(event =>
            [user, { role: 'system', content: startupWithMcp.replace('fixture-server', event) }]),
        [user, { role: 'system', content: [block(startup), block('extra')] }],
        [user, { role: 'system', content: [block(startup + '\n<task-notification>')] }],
        [user, { role: 'system', content: [block('The following deferred tools are now available via ToolSearch.')] }],
        [user, { role: 'assistant', content: [block('response')] }, ...initial.messages],
        [user, { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'Read', input: {} }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: startup }] }]
    ]) {
        const source = { ...initial, messages };
        const ordinary = convertAnthropicToOpenAIResponses(source, { preserveInstructionLayout: true }).body;
        const cached = convertAnthropicToOpenAIResponses(source, explicit).body;
        assert.deepEqual(cached.input[0], { role: 'developer', content: [inputText('first\nsecond')] });
        assert.deepEqual(cached.input.slice(1), ordinary.input.map(historyItem));
    }
});

test('Responses cache prefix: an omitted assistant turn must not move a later environment across the user', () => {
    const source = { ...initial, messages: [initial.messages[0],
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'internal' }] },
        initial.messages[1], { role: 'user', content: 'next' }
    ] };
    const plain = convertAnthropicToOpenAIResponses(source, { preserveInstructionLayout: true }).body;
    const cached = convertAnthropicToOpenAIResponses(source, explicit).body;
    assert.deepEqual(cached.input.slice(1), plain.input.map(historyItem));
});

test('Responses cache prefix: keep user images, tool images, call IDs and later reminders in place', () => {
    const picture = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } };
    const source = { ...initial, messages: [
        { role: 'user', content: [picture, block('fixture')] }, initial.messages[1],
        { role: 'assistant', content: [{ type: 'tool_use', id: 'image', name: 'Read', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'image', content: [picture, block(startup)] }] },
        initial.messages[1]
    ] };
    const plain = convertAnthropicToOpenAIResponses(source, { preserveInstructionLayout: true }).body;
    const cached = convertAnthropicToOpenAIResponses(source, explicit).body;
    assert.deepEqual(cached.input.slice(1), plain.input.map(historyItem));
    assert.deepEqual(cached.input.map(v => 'role' in v ? v.role : v.type), [
        'developer', 'user', 'developer', 'function_call', 'function_call_output', 'user', 'developer'
    ]);
});

const restored = [
    'The following skills were invoked EARLIER in this session (before the conversation was compacted), not on the current turn.',
    'IMPORTANT: Do NOT re-execute these skills. It is NOT the user\'s current message and NOT a new request.',
    '### Skill: fixture', '## User Request', 'historical example',
    'The following deferred tools are now available via ToolSearch. Fixture catalog:', 'Example',
    '# Environment', 'You have been invoked in the following environment: ',
    ' - Primary working directory: /fixture', ' - Platform: test', 'You are powered by the model fixture.'
].join('\n');
const readNote = 'Note: example.md was read before the last conversation was summarized, but the contents are too large to include. Use Read tool if you need to access it.';

test('Responses: keep restored CLI context, date, auth, tool images and task notices in chronological order', () => {
    const picture = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } };
    for (const text of [restored, [readNote, readNote, '', restored].join('\n').replace(/\n/g, '\r\n')]) {
        const source = { ...initial, model: 'gpt-astra-last', messages: [
            { role: 'user', content: [block('summary'), picture] },
            { role: 'system', content: "Today's date is 2026-12-17." },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'Read', input: {} }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [picture, block(text)] }, block('next')] },
            { role: 'system', content: [block(text)] },
            { role: 'system', content: 'The following MCP servers require authentication before their tools can be used:' },
            { role: 'system', content: '[SYSTEM NOTIFICATION] fixture' },
            { role: 'user', content: 'continue' }
        ] };
        const original = JSON.stringify(source);
        const plain = convertAnthropicToOpenAIResponses(source, { preserveInstructionLayout: true }).body;
        const ordinary = convertAnthropicToOpenAIResponses(source).body;
        const { prompt_cache_key, prompt_cache_options, ...cached } = convertAnthropicToOpenAIResponses(source, explicit).body;
        assert.equal(prompt_cache_key, 'session-r');
        assert.deepEqual(prompt_cache_options, { mode: 'explicit', ttl: '30m' });
        assert.deepEqual(cached, ordinary);
        assert.deepEqual(ordinary.input, [
            { role: 'developer', content: [inputText('first\nsecond')] },
            ...plain.input.map(historyItem)
        ]);
        assert.deepEqual(ordinary.input[7], { role: 'developer', content: [inputText(text)] });
        assert.equal(JSON.stringify(source), original);
    }
});

test('Responses: changing the contents of a reminder never changes its position or an adjacent role', () => {
    const guard = 'IMPORTANT: Do NOT re-execute these skills';
    const catalog = 'The following deferred tools are now available via ToolSearch.';
    for (const content of [
        [block(restored), block('extra')], 'unrelated\n' + restored, restored + '\nextra',
        restored.replace(guard, ''), restored.replace('NOT a new request', ''), restored.replace(catalog, ''),
        restored.replace('# Environment', '# Other'), restored.replace('### Skill:', '### Other:'),
        ...['<task-notification>', '<system-reminder>', '[SYSTEM NOTIFICATION]', 'The following MCP servers require authentication']
            .map(event => restored.replace('historical example', event))
    ]) {
        const source = { ...initial, messages: [
            { role: 'user', content: restored }, { role: 'system', content }, { role: 'user', content: 'next' }
        ] };
        const plain = convertAnthropicToOpenAIResponses(source, { preserveInstructionLayout: true }).body;
        assert.deepEqual(convertAnthropicToOpenAIResponses(source).body.input.slice(1), plain.input.map(historyItem));
    }
});

test('Responses: layout preserves passthrough breakpoints and also works in off mode', () => {
    const control = { type: 'ephemeral' };
    const source = { ...initial, system: [block('first'), { ...block('second'), cache_control: control }] };
    const passthrough = convertAnthropicToOpenAIResponses(source, { cacheMode: 'passthrough' }).body;
    assert.deepEqual(passthrough.input[0], { role: 'developer', content: [inputText('first'), { ...inputText('second'), cache_control: control }] });
    assert.equal(passthrough.prompt_cache_key, undefined);
    const forced = convertAnthropicToOpenAIResponses(source, { cacheMode: 'passthrough', ...explicit }).body;
    assert.deepEqual(passthrough.input.slice(1), forced.input.slice(1));
    assert.equal(JSON.stringify(forced).includes('ephemeral'), false);
    for (const cacheMode of ['auto', 'off', 'passthrough'] as const) {
        assert.deepEqual(convertAnthropicToOpenAIResponses(initial, { cacheMode }).body, convertAnthropicToOpenAIResponses(initial).body);
    }
});

test('Responses: valid top-level instructions are independent of the first historical item', () => {
    for (const messages of [
        [],
        [{ role: 'assistant', content: 'fixture' }, ...initial.messages],
        [{ role: 'system', content: 'first\nsecond' }, ...initial.messages],
        [{ role: 'user', content: [] }, ...initial.messages],
        [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'id', content: 'fixture' }] }, ...initial.messages]
    ]) {
        const source = { ...initial, messages };
        const history = convertAnthropicToOpenAIResponses({ ...source, system: undefined }).body.input;
        const body = convertAnthropicToOpenAIResponses(source).body;
        assert.equal(body.instructions, 'Follow the developer instructions.');
        assert.deepEqual(body.input, [{ role: 'developer', content: [inputText('first\nsecond')] }, ...history]);
    }
});

test('Responses: a historical tool_addition warning cannot invalidate the existing prefix', () => {
    const later = { ...initial, messages: [...initial.messages,
        { role: 'system', content: [block('catalog update'), { type: 'tool_addition', tool: { name: 'Read' } }] },
        { role: 'user', content: 'next' }
    ] };
    for (const cacheMode of ['auto', 'off', 'passthrough'] as const) for (const explicitCache of [false, true]) {
        const options = { ...explicit, explicitCache, cacheMode };
        const before = convertAnthropicToOpenAIResponses(initial, options).body;
        const { body, warnings } = convertAnthropicToOpenAIResponses(later, options);
        assert.ok(warnings.some(w => w.code === 'unsupported_system_block'));
        assert.equal(body.instructions, before.instructions);
        assert.deepEqual(body.input, [
            ...before.input,
            { role: 'developer', content: [inputText('catalog update')] },
            { role: 'user', content: [inputText('next')] }
        ]);
        assert.deepEqual(body.tools, before.tools);
        assert.equal(body.prompt_cache_key, before.prompt_cache_key);
    }
});

test('Responses: only nonblank top-level text creates a prefix, even with unsupported blocks', () => {
    const messages = [{ role: 'system', content: 'history' }, { role: 'user', content: 'question' }];
    const unsupported = { type: 'unsupported' };
    for (const cacheMode of ['auto', 'passthrough'] as const) {
        const history = convertAnthropicToOpenAIResponses({ messages }, { cacheMode }).body.input;
        for (const system of [undefined, '  ', [unsupported], [block('   '), unsupported]]) {
            const { body } = convertAnthropicToOpenAIResponses({ system, messages }, { cacheMode });
            assert.equal(body.instructions, undefined);
            assert.deepEqual(body.input, history);
        }
        const system = [block(' A '), unsupported, block('B')];
        const { body, warnings } = convertAnthropicToOpenAIResponses({ system, messages }, { cacheMode });
        assert.ok(warnings.some(w => w.code === 'unsupported_system_block'));
        assert.deepEqual(body.input, [{ role: 'developer', content: [inputText(' A \nB')] }, ...history]);
    }
});

test('Responses layout is independent of explicit caching and a usable session ID', () => {
    const plain = convertAnthropicToOpenAIResponses(initial, { preserveInstructionLayout: true }).body;
    const uncached = convertAnthropicToOpenAIResponses(initial).body;
    const disabled = convertAnthropicToOpenAIResponses(initial, { ...explicit, explicitCache: false }).body;
    assert.deepEqual(uncached, disabled);
    assert.deepEqual(disabled.input, convertAnthropicToOpenAIResponses(initial, explicit).body.input);
    assert.equal(disabled.prompt_cache_key, undefined);
    assert.equal(disabled.prompt_cache_options, undefined);
    const missing = convertAnthropicToOpenAIResponses(initial, { ...explicit, cacheSessionId: ' ' });
    assert.deepEqual(missing.body, disabled);
    assert.ok(missing.warnings.some(w => w.code === 'explicit_cache_not_applied'));
    const blank = convertAnthropicToOpenAIResponses({ ...initial, system: ' ' }, explicit).body;
    assert.equal(blank.prompt_cache_key, undefined);
    assert.deepEqual(blank.input, plain.input.map(historyItem));
    const search = { ...initial, model: 'another-model', tools: [{ type: 'web_search_20250305', name: 'web_search' }] };
    const oldLayout = convertAnthropicToOpenAIResponses(search, explicit).body;
    assert.equal(oldLayout.instructions, plain.instructions);
    assert.deepEqual(oldLayout.input, plain.input);
    assert.equal(oldLayout.prompt_cache_key, 'session-r');
    const internal = convertAnthropicToOpenAIResponses(initial, { ...explicit, preserveInstructionLayout: true }).body;
    assert.deepEqual(internal.input, plain.input);
    assert.equal(internal.instructions, plain.instructions);
});

test('Responses cache prefix: repeated application does not duplicate content or mutate shared input', () => {
    const history = convertAnthropicToOpenAIResponses({ ...initial, system: undefined }).body;
    const original = JSON.stringify(history);
    const ordinary = { ...history, instructions: 'first\nsecond' };
    arrangeResponsesPrefix(ordinary);
    arrangeResponsesPrefix(ordinary);
    assert.deepEqual(ordinary, convertAnthropicToOpenAIResponses(initial).body);
    assert.equal(JSON.stringify(history), original);
    const body = { ...ordinary };
    const before = JSON.stringify(ordinary);
    assert.ok(applyResponsesExplicitPromptCache(body, 'session-r').applied);
    assert.deepEqual(body, convertAnthropicToOpenAIResponses(initial, explicit).body);
    const once = JSON.stringify(body);
    assert.ok(applyResponsesExplicitPromptCache(body, 'session-r').applied);
    assert.equal(JSON.stringify(body), once);
    assert.equal(JSON.stringify(ordinary), before);
});

test('Responses 非流式显式缓存关闭时保留原始断点并使用 developer 前缀', () => {
    const { body } = convertAnthropicToOpenAIResponses({
        model: 'm',
        system: [{ type: 'text', text: 'prefix', cache_control: { type: 'ephemeral' } }],
        stream: false,
        messages: [{ role: 'user', content: 'hello' }]
    }, { cacheMode: 'passthrough', explicitCache: false, cacheSessionId: 'ignored' });
    assert.equal(body.instructions, 'Follow the developer instructions.');
    assert.deepEqual(body.input[0], { role: 'developer', content: [{ ...inputText('prefix'), cache_control: { type: 'ephemeral' } }] });
    assert.equal(body.prompt_cache_key, undefined);
    assert.equal(body.stream, false);
    assert.ok(JSON.stringify(body).includes('cache_control'));
});
