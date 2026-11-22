/** @file Production Chat/Responses adapters forward tool-result images to loopback upstreams without paid API calls. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as http from 'node:http';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';

installVscodeStub({ values: { claudeCodeConfigHelper: {} } });
const { OpenAIChatProxyAdapter } = require('../openaiChatProxy') as typeof import('../openaiChatProxy');
const { OpenAIResponsesProxyAdapter } = require('../openaiResponsesProxy') as typeof import('../openaiResponsesProxy');

/** Bind a local fixture server to an operating-system-assigned port. */
async function listen(server: http.Server): Promise<number> {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as import('node:net').AddressInfo).port;
}

/** Close all fixture sockets, including keep-alive connections, after each assertion run. */
async function close(server: http.Server): Promise<void> {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
}

/** Respond using the selected upstream protocol without any model or external network call. */
function reply(response: http.ServerResponse, protocol: string, stream: boolean): void {
    const text = 'IMAGE_INPUT_RECEIVED';
    if (protocol === 'chat') {
        if (!stream) {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ id: 'chat-image', model: 'fixture', choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
        } else {
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            response.end(`data: ${JSON.stringify({ id: 'chat-image', model: 'fixture', choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
        }
    } else {
        const result = { id: 'resp-image', model: 'fixture', status: 'completed', output: [{ id: 'msg-image', type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] };
        if (!stream) {
            response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(result));
        } else {
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            response.write(`data: ${JSON.stringify({ type: 'response.created', response: { id: result.id, model: 'fixture' } })}\n\n`);
            response.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text })}\n\n`);
            response.end(`data: ${JSON.stringify({ type: 'response.completed', response: result })}\n\n`);
        }
    }
}

for (const protocol of ['chat', 'responses']) for (const stream of [false, true]) {
    test(`production ${protocol} relay preserves Read images with stream=${stream}`, { timeout: 10000 }, async () => {
        const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(2 * 1024 * 1024, 0x33)]);
        const data = bytes.toString('base64');
        const bodies: Array<{ path: string; length: number; declared: number; body: any }> = [];
        const upstream = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                const raw = Buffer.concat(chunks);
                bodies.push({ path: req.url!, length: raw.length, declared: Number(req.headers['content-length']), body: JSON.parse(raw.toString('utf8')) });
                reply(res, protocol, stream);
            });
        });
        const upstreamPort = await listen(upstream);
        const adapter = protocol === 'chat' ? new OpenAIChatProxyAdapter() : new OpenAIResponsesProxyAdapter();
        const relay = http.createServer((req, res) => {
            let raw = ''; req.setEncoding('utf8');
            req.on('data', chunk => raw += chunk);
            req.on('end', () => {
                void adapter.handle({ req, res, provider: { id: 'fixture', baseUrl: `http://127.0.0.1:${upstreamPort}`, apiType: adapter.apiType, authMode: 'none', models: [] } as any,
                    modelId: 'fixture', parsedBody: JSON.parse(raw), rawBody: raw }).catch(error => res.destroy(error));
            });
        });
        try {
            const body = { model: 'p/fixture', stream, messages: [
                { role: 'assistant', content: [{ type: 'tool_use', id: 'read-image', name: 'Read', input: { file_path: '/fixture/screenshot.png' } }, { type: 'tool_use', id: 'read-text', name: 'Read', input: { file_path: '/fixture/readme.txt' } }] },
                { role: 'user', content: [
                    { type: 'tool_result', tool_use_id: 'read-image', content: [{ type: 'text', text: '图片读取成功' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] },
                    { type: 'tool_result', tool_use_id: 'read-text', content: 'Text file contents' },
                ] },
            ] };
            const response = await fetch(`http://127.0.0.1:${await listen(relay)}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
            const wire = await response.text();
            assert.equal(response.status, 200, wire);
            assert.match(wire, /IMAGE_INPUT_RECEIVED/);
            assert.equal(bodies.length, 1, 'Conversion must not trigger retries or a separate image API request');
            const sent = bodies[0];
            assert.equal(sent.path, protocol === 'chat' ? '/chat/completions' : '/responses');
            assert.equal(sent.declared, sent.length);
            const items: any[] = sent.body.messages ?? sent.body.input;
            const outputs = items.filter(item => item.role === 'tool' || item.type === 'function_call_output');
            assert.deepEqual(outputs.map(item => item.tool_call_id ?? item.call_id), ['read-image', 'read-text']);
            assert.equal(outputs[1].content ?? outputs[1].output, 'Text file contents');
            const attachments = items.filter(item => item.role === 'user' && Array.isArray(item.content) && item.content.some((part: any) => part.type === 'image_url' || part.type === 'input_image'));
            assert.equal(attachments.length, 1);
            const attachment = attachments[0];
            assert.ok(items.indexOf(attachment) > items.indexOf(outputs[1]));
            assert.match(attachment.content[0].text, /"read-image"/);
            const image = attachment.content[1];
            assert.equal(typeof image.image_url === 'string' ? image.image_url : image.image_url.url, `data:image/png;base64,${data}`);
            assert.doesNotMatch(JSON.stringify(sent.body), /image omitted/);
        } finally { await close(relay); await close(upstream); }
    });
}
