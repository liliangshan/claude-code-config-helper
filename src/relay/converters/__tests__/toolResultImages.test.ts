/** @file Tool-result images survive both OpenAI protocols without breaking tool-call pairing or mutating CLI history. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { convertAnthropicToOpenAIChat } from '../anthropicToOpenAIChat';
import { convertAnthropicToOpenAIResponses } from '../anthropicToOpenAIResponses';

/** Shared projection keeps assertions identical across text-only tools and multimodal user-message wire shapes. */
interface WireItem { role?: string; type?: string; content?: string | Array<{ type: string; text?: string; image_url?: string | { url: string }; cache_control?: unknown }>; tool_call_id?: string; call_id?: string; output?: string }

const protocols = [
    { name: 'Chat', convert: convertAnthropicToOpenAIChat, items: (body: any): WireItem[] => body.messages, textType: 'text', imageType: 'image_url' },
    { name: 'Responses', convert: convertAnthropicToOpenAIResponses, items: (body: any): WireItem[] => body.input, textType: 'input_text', imageType: 'input_image' },
];

/** Construct Anthropic image input without decoding or changing the provided bytes. */
function image(data = 'iVBORw0KGgo=', mediaType = 'image/png') {
    return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
}

/** Construct a paired synthetic tool turn with an optional ordinary follow-up in the same user message. */
function request(results: unknown[], trailing: unknown[] = []) {
    return { model: 'fixture', messages: [
        { role: 'assistant', content: results.map((_, index) => ({ type: 'tool_use', id: `call_${index}`, name: 'Read', input: { file_path: `/fixture/${index}.png` } })) },
        { role: 'user', content: [...results.map((content, index) => ({ type: 'tool_result', tool_use_id: `call_${index}`, content })), ...trailing] },
    ] };
}

/** Normalize only the wire representation for comparing exact image URL bytes in assertions. */
function imageUrls(item: WireItem): string[] {
    return Array.isArray(item.content) ? item.content.flatMap(part => part.image_url ? [typeof part.image_url === 'string' ? part.image_url : part.image_url.url] : []) : [];
}

for (const protocol of protocols) {
    test(`${protocol.name}: Read tool JPEG images reach vision content with their original call ID`, () => {
        const source = request([[{ type: 'text', text: 'Read screenshot' }, image('/9j/2Q==', 'image/jpeg'), { type: 'text', text: 'End of image' }]]);
        const before = JSON.stringify(source);
        const converted = protocol.convert(source);
        const items = protocol.items(converted.body);
        const output = items.find(item => item.role === 'tool' || item.type === 'function_call_output')!;
        assert.equal(output.tool_call_id ?? output.call_id, 'call_0');
        assert.match(String(output.content ?? output.output), /Read screenshot/);
        assert.match(String(output.content ?? output.output), /End of image/);
        assert.doesNotMatch(String(output.content ?? output.output), /base64|image omitted/);
        const attachment = items.at(-1)!;
        assert.equal(attachment.role, 'user');
        assert.ok(Array.isArray(attachment.content));
        assert.match(attachment.content[0].text!, /"call_0"/);
        assert.match(attachment.content[0].text!, /tool output, not a new user request/);
        assert.equal(attachment.content[1].type, protocol.imageType);
        assert.deepEqual(imageUrls(attachment), ['data:image/jpeg;base64,/9j/2Q==']);
        assert.equal(converted.warnings.length, 0);
        assert.equal(JSON.stringify(source), before);
        assert.deepEqual(protocol.convert(source), converted, 'Repeated history conversion must not append images twice');
    });

    test(`${protocol.name}: parallel tools all finish before associated image messages and ordinary follow-up`, () => {
        const url = 'https://example.invalid/a.png?sig=a%2Fb&expires=123';
        const converted = protocol.convert(request([
            [image(), { type: 'text', text: 'second frame' }, { type: 'image', source: { type: 'url', url } }],
            'plain tool result',
            [image('UklGRg==', 'image/webp')],
        ], [{ type: 'text', text: 'Compare the returned pictures.' }, image('R0lGODlh', 'image/gif')]));
        const items = protocol.items(converted.body);
        const outputs = items.filter(item => item.role === 'tool' || item.type === 'function_call_output');
        assert.deepEqual(outputs.map(item => item.tool_call_id ?? item.call_id), ['call_0', 'call_1', 'call_2']);
        assert.equal(outputs[1].content ?? outputs[1].output, 'plain tool result');
        const lastOutput = items.indexOf(outputs.at(-1)!);
        const users = items.filter(item => item.role === 'user');
        assert.equal(users.length, 3);
        assert.ok(users.every(item => items.indexOf(item) > lastOutput));
        assert.match((users[0].content as any[])[0].text, /"call_0"/);
        assert.deepEqual(imageUrls(users[0]), ['data:image/png;base64,iVBORw0KGgo=', url]);
        assert.match((users[1].content as any[])[0].text, /"call_2"/);
        assert.deepEqual(imageUrls(users[1]), ['data:image/webp;base64,UklGRg==']);
        assert.equal((users[2].content as any[])[0].text, 'Compare the returned pictures.');
        assert.deepEqual(imageUrls(users[2]), ['data:image/gif;base64,R0lGODlh']);
        assert.equal(converted.warnings.length, 0);
    });

    test(`${protocol.name}: image-only tool output preserves multi-megabyte bytes exactly once`, () => {
        const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(4 * 1024 * 1024, 0x51)]);
        const data = bytes.toString('base64');
        const converted = protocol.convert(request([[image(data)]]));
        const items = protocol.items(converted.body);
        assert.deepEqual(items.flatMap(imageUrls), [`data:image/png;base64,${data}`]);
        const output = items.find(item => item.role === 'tool' || item.type === 'function_call_output')!;
        assert.equal(typeof (output.content ?? output.output), 'string');
        assert.ok(String(output.content ?? output.output).length < 200);
        assert.equal(converted.warnings.length, 0);
    });

    test(`${protocol.name}: unsupported tool images warn without fabricating attachments`, () => {
        const source = request([[{ type: 'text', text: 'partial result' }, { type: 'image', source: { type: 'file', file_id: 'private-file-id' } }, { type: 'unknown_kind' }]]);
        const converted = protocol.convert(source);
        const items = protocol.items(converted.body);
        assert.equal(items.some(item => item.role === 'user'), false);
        assert.deepEqual(converted.warnings.map(warning => [warning.code, warning.path]), [
            ['unsupported_image_source', 'messages[1].content[0].content[1]'],
            ['unsupported_tool_result_block', 'messages[1].content[0].content[2]'],
        ]);
        assert.doesNotMatch(JSON.stringify(converted), /private-file-id/);
        assert.match(String(items.at(-1)!.content ?? items.at(-1)!.output), /partial result/);
    });

    test(`${protocol.name}: text-only tool results retain their previous wire shape`, () => {
        const converted = protocol.convert(request(['plain', [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }], null]));
        const items = protocol.items(converted.body);
        assert.equal(items.some(item => item.role === 'user'), false);
        const outputs = items.filter(item => item.role === 'tool' || item.type === 'function_call_output');
        assert.deepEqual(outputs.map(item => item.content ?? item.output), ['plain', 'one\ntwo', '']);
        assert.equal(converted.warnings.length, 0);
    });

    test(`${protocol.name}: direct user images and cache passthrough remain intact`, () => {
        const source = request([[image()]], [{ type: 'text', text: 'Follow-up', cache_control: { type: 'ephemeral' } }]);
        const converted = protocol.convert(source, { cacheMode: 'passthrough' });
        const items = protocol.items(converted.body);
        assert.deepEqual((items.at(-1)!.content as any[])[0], { type: protocol.textType, text: 'Follow-up', cache_control: { type: 'ephemeral' } });
        assert.deepEqual(items.flatMap(imageUrls), ['data:image/png;base64,iVBORw0KGgo=']);
        const direct = protocol.convert({ messages: [{ role: 'user', content: [image()] }] });
        const directItems = protocol.items(direct.body);
        assert.equal(directItems.length, 1);
        assert.equal((directItems[0].content as any[]).length, 1);
        assert.deepEqual(imageUrls(directItems[0]), ['data:image/png;base64,iVBORw0KGgo=']);
        assert.equal(direct.warnings.length, 0);
    });
}
