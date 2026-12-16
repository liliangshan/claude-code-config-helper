/** @file Relay failure-log regressions: real local transports, safe error details and correlated usage fallbacks. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as http from 'node:http';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { createRequestUsageContext } from '../requestUsage';
import { RequestOutcomeReporter } from '../requestOutcome';
import { safeRelayDiagnostic } from '../failureDiagnostics';
installVscodeStub({ values: { claudeCodeConfigHelper: {} } });
const { Logger } = require('../../logger') as typeof import('../../logger');
const { UsageReporter } = require('../usageReporter') as typeof import('../usageReporter');

/** Listen only on loopback and never connect to a real model service. */
async function listen(server: http.Server): Promise<number> {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as import('node:net').AddressInfo).port;
}

/** Shut down fixture connections after each scenario, including failed assertions. */
async function close(server: http.Server): Promise<void> {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
}

/** Log text must redact first, stay single-line and never retain URL credentials or binary bodies. */
test('diagnostic excerpts redact secrets before truncation', () => {
    const text = safeRelayDiagnostic('Quota exhausted PRIVATE_KEY \nAuthorization: Bearer TOKEN cookie="COOKIE" https://user:pass@example.com/a?token=QUERY#FRAGMENT data:image/png;base64,AAAA ' + 'x'.repeat(600), ['PRIVATE_KEY']);
    assert.match(text, /Quota exhausted/);
    assert.doesNotMatch(text, /PRIVATE_KEY|TOKEN|COOKIE|user:pass|QUERY|FRAGMENT|AAAA|[\r\n]/);
    assert.ok(Array.from(text).length <= 501);
    assert.doesNotMatch(safeRelayDiagnostic('Bad request: messages=[{"content":"PRIVATE_PROMPT"}]'), /PRIVATE_PROMPT/);
});

test('public HTTP failures preserve safe validation details without returning raw provider bodies', () => {
    const { publicUpstreamHttpFailure } = require('../converters/openAIErrorToAnthropic') as typeof import('../converters/openAIErrorToAnthropic');
    const secret = 'fixture/secret?value';
    for (const value of [secret, encodeURIComponent(secret)]) {
        const body = JSON.stringify({ error: { message: `Invalid parameter: ${value}` }, extra: 'not public' });
        const result = publicUpstreamHttpFailure(400, body, [secret]);
        assert.equal(result.error.message, 'Invalid parameter: [REDACTED]');
        assert.equal(publicUpstreamHttpFailure(429, body, [secret]).error.type, 'rate_limit_error');
        assert.equal(publicUpstreamHttpFailure(429, body, [secret]).error.message, '上游请求失败：HTTP 429');
    }
    assert.equal(publicUpstreamHttpFailure(400, secret, [secret]).error.message, '上游请求失败：HTTP 400');
});

/** A successful response without usage still reports once, without writing a request log. */
test('successful requests without usage are silent and keep their request identity', t => {
    const info = t.mock.method(Logger, 'info', () => {});
    const warn = t.mock.method(Logger, 'warn', () => {});
    const context = createRequestUsageContext({}, 'normal', 'p', 'requested-model');
    const reports: import('../usageReporter').UsageReport[] = [];
    const reporter = new UsageReporter(report => reports.push(report), context);
    reporter.feedJson('{}'); reporter.end('error');
    assert.equal(reports.length, 1);
    assert.equal(reports[0].summary?.context, context);
    assert.equal(reports[0].summary?.status, 'completed');
    assert.equal(reports[0].summary?.completeness, 'missing');
    assert.equal(info.mock.callCount(), 0);
    assert.equal(warn.mock.callCount(), 0);
});

/** First-byte timeout, stream idle and client cancellation remain distinct from one another. */
test('failure log preserves first reason and is emitted once', t => {
    const logs: Array<{ message: string; meta: any }> = [];
    t.mock.method(Logger, 'warn', (message: string, meta: unknown) => { logs.push({ message, meta }); });
    t.mock.method(Logger, 'info', (message: string, meta: unknown) => { logs.push({ message, meta }); });
    for (const [stage, code, aborted] of [['upstream_first_byte', 'first_byte_timeout', false], ['upstream_stream', 'stream_idle_timeout', false], [undefined, 'client_aborted', true]] as const) {
        const reporter = new RequestOutcomeReporter(createRequestUsageContext({}, 'normal', 'p', 'm'));
        reporter.fail(stage, code, aborted); reporter.end(502); reporter.end(200);
        assert.equal(logs.at(-1)!.meta.code, code);
        assert.equal(logs.at(-1)!.meta.status, aborted ? 'aborted' : 'error');
        assert.ok(logs.at(-1)!.meta.reason);
    }
    assert.equal(logs.length, 3);
    const reporter = new RequestOutcomeReporter(undefined, undefined, ['PRIVATE_KEY']);
    reporter.headers(429); reporter.json({ error: { code: 'quota', message: 'Quota exhausted PRIVATE_KEY' } });
    reporter.fail('upstream_stream', 'ECONNRESET', false, 'socket hang up'); reporter.end(429);
    assert.match(logs.at(-1)!.meta.reason, /Quota exhausted/);
    assert.equal(logs.at(-1)!.meta.stage, 'upstream_http');
    assert.doesNotMatch(JSON.stringify(reporter.diagnostics()), /PRIVATE_KEY|socket hang up/);
});

/** All protocols emit one correlated failure with status/code/message, without retaining error-body request echoes. */
test('real adapters log HTTP, inline and connection failures with requested model and no secrets', async t => {
    const logs: Array<{ message: string; meta: any }> = [];
    for (const method of ['info', 'warn', 'error'] as const) t.mock.method(Logger, method, (message: string, meta?: unknown) => { logs.push({ message, meta }); });
    const constructors = [require('../anthropicProxy').AnthropicProxyAdapter, require('../openaiChatProxy').OpenAIChatProxyAdapter, require('../openaiResponsesProxy').OpenAIResponsesProxyAdapter];
    for (const Adapter of constructors) for (const scenario of ['http429', 'http413', 'http_html', 'sse_error', 'inline', 'reset', 'invalid_json']) {
        logs.length = 0;
        const upstream = http.createServer((req, res) => {
            req.resume();
            req.on('end', () => {
                if (scenario === 'reset') { req.socket.destroy(); return; }
                const status = scenario === 'http429' ? 429 : scenario === 'http413' ? 413 : scenario === 'http_html' ? 502 : 200;
                const payload = { type: 'error', error: { code: 'insufficient_quota', message: 'Quota exhausted PRIVATE_KEY PRIVATE_CUSTOM' }, echo: 'REQUEST_BODY_MUST_NOT_LOG' };
                res.writeHead(status, { 'content-type': scenario === 'sse_error' ? 'text/event-stream' : 'application/json' });
                res.end(scenario === 'http_html' || scenario === 'invalid_json' ? '<html>PRIVATE_RESPONSE_BODY</html>' : scenario === 'sse_error' ? `data: ${JSON.stringify(payload)}\n\n` : JSON.stringify(payload));
            });
        });
        const port = await listen(upstream);
        const adapter = new Adapter();
        const context = createRequestUsageContext({}, 'normal', 'p', 'requested-model', false, adapter.apiType);
        let done!: () => void;
        const finished = new Promise<void>(resolve => { done = resolve; });
        const relay = http.createServer((req, res) => {
            req.resume();
            const outcome = new RequestOutcomeReporter(context);
            const body = { model: 'requested-model', stream: scenario === 'sse_error', max_tokens: 20, messages: [{ role: 'user', content: 'REQUEST_BODY_MUST_NOT_LOG' }] };
            void adapter.handle({ req, res, provider: { id: 'p', apiType: adapter.apiType, baseUrl: `http://127.0.0.1:${port}`, authMode: 'auth_token', apiKey: 'PRIVATE_KEY', customHeaders: [{ key: 'X-Custom-Auth', value: 'PRIVATE_CUSTOM' }], models: [] }, modelId: 'requested-model', rawBody: JSON.stringify(body), parsedBody: body, usageContext: context, outcome })
                .catch((error: Error) => { outcome.fail('upstream_connect', undefined, false, error.message); if (!res.writableEnded) res.end(); })
                .finally(() => { outcome.end(res.statusCode); done(); });
        });
        try {
            const response = await fetch(`http://127.0.0.1:${await listen(relay)}/v1/messages`, { method: 'POST', body: '{}', signal: AbortSignal.timeout(5000) });
            await response.text(); await finished;
            const failed = logs.filter(log => log.message === '[relay] 请求失败');
            assert.equal(failed.length, 1, `${adapter.apiType} ${scenario}`);
            assert.equal(failed[0].meta.model, 'requested-model'); assert.equal(failed[0].meta.requestId, context.requestId);
            if (scenario === 'reset') { assert.equal(failed[0].meta.code, 'ECONNRESET'); assert.equal(failed[0].meta.stage, 'upstream_connect'); }
            else if (scenario === 'invalid_json') assert.equal(failed[0].meta.code, 'invalid_json');
            else if (scenario === 'http_html') assert.match(failed[0].meta.reason, /HTTP 502/);
            else { assert.equal(failed[0].meta.code, 'insufficient_quota'); assert.match(failed[0].meta.reason, /Quota exhausted/); }
            const usage = logs.find(log => log.message.startsWith('[usage]'));
            assert.ok(usage?.message.includes('model=requested-model'));
            assert.ok(usage?.message.includes('status=error'));
            assert.ok(!logs.some(log => /请求结束：|输入合计=|缓存命中率=| headers=| auth=/.test(log.message)));
            assert.doesNotMatch(JSON.stringify(logs), /PRIVATE_KEY|PRIVATE_CUSTOM|REQUEST_BODY_MUST_NOT_LOG|PRIVATE_RESPONSE_BODY/);
        } finally { await close(relay); await close(upstream); }
    }
});

/** Mid-stream resets and downstream cancellation are diagnosed without converting them into successful zero-token responses. */
test('stream interruption and client cancellation produce distinct correlated terminal logs', async t => {
    const logs: Array<{ message: string; meta: any }> = [];
    for (const method of ['info', 'warn', 'error'] as const) t.mock.method(Logger, method, (message: string, meta?: unknown) => { logs.push({ message, meta }); });
    const constructors = [require('../anthropicProxy').AnthropicProxyAdapter, require('../openaiChatProxy').OpenAIChatProxyAdapter, require('../openaiResponsesProxy').OpenAIResponsesProxyAdapter];
    for (const Adapter of constructors) for (const scenario of ['stream_reset', 'cancel']) {
        logs.length = 0;
        let trigger!: () => void, reached!: () => void;
        const ready = new Promise<void>(resolve => { reached = resolve; });
        const upstream = http.createServer((req, res) => {
            req.resume(); req.on('end', () => {
                res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': heartbeat\n\n');
                trigger = () => res.destroy(); reached();
            });
        });
        const port = await listen(upstream), adapter = new Adapter();
        const context = createRequestUsageContext({}, 'normal', 'p', 'requested-model', false, adapter.apiType);
        let finish!: () => void;
        const finished = new Promise<void>(resolve => { finish = resolve; });
        const relay = http.createServer((req, res) => {
            req.resume(); const outcome = new RequestOutcomeReporter(context);
            const body = { model: 'requested-model', stream: true, messages: [] };
            void adapter.handle({ req, res, provider: { id: 'p', apiType: adapter.apiType, baseUrl: `http://127.0.0.1:${port}`, authMode: 'none', models: [] }, modelId: 'requested-model', parsedBody: body, rawBody: JSON.stringify(body), usageContext: context, outcome })
                .finally(() => { outcome.end(res.statusCode); finish(); });
        });
        const client = http.request({ host: '127.0.0.1', port: await listen(relay), method: 'POST', path: '/v1/messages' }, res => { res.on('error', () => {}); res.resume(); });
        client.on('error', () => {}); client.end('{}');
        const deadline = setTimeout(() => { client.destroy(); trigger?.(); }, 4000);
        try {
            await ready;
            // Confirm response headers were observed before creating the intended failure.
            await new Promise(resolve => setTimeout(resolve, 25));
            if (scenario === 'cancel') client.destroy(); else trigger();
            await finished;
            const terminal = logs.filter(log => log.message === '[relay] 请求失败' || log.message === '[relay] 请求中断');
            assert.equal(terminal.length, 1, adapter.apiType + ' ' + scenario);
            assert.equal(terminal[0].meta.code, scenario === 'cancel' ? 'client_aborted' : 'ECONNRESET');
            assert.equal(terminal[0].meta.status, scenario === 'cancel' ? 'aborted' : 'error');
            assert.equal(terminal[0].meta.requestId, context.requestId);
        } finally { clearTimeout(deadline); client.destroy(); await close(relay); await close(upstream); }
    }
});
