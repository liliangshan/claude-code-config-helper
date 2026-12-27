/**
 * @file 本地 HTTP CLI path 路由解析与 Relay 归因测试。
 */

import * as assert from 'assert';
import * as http from 'http';
import * as fs from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** 压缩快照测试使用独立工作区，避免写入真实项目目录。 */
const WORKSPACE_ROOT = mkdtempSync(path.join(os.tmpdir(), 'ccai-compact-snapshot-'));

import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({
    workspaceFolderFsPath: WORKSPACE_ROOT,
    values: {
        claudeCodeConfigHelper: {
            'chat.compactionMode.project.enabled': true,
            'chat.compactionMode.project.model': 'p/compact-model'
        }
    },
    inspect: {
        claudeCodeConfigHelper: {
            'chat.compactionMode.project.enabled': { workspaceValue: true },
            'chat.compactionMode.project.model': { workspaceValue: 'p/compact-model' }
        }
    }
});

const { isRelayMessagesPath } = require('../server') as typeof import('../server');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createRelayRouter, parseLocalCliPath } = require('../router') as typeof import('../router');
type RelayUpstreamRequestInfo = import('../router').RelayUpstreamRequestInfo;
type UpstreamAdapter = import('../router').UpstreamAdapter;
/** 模拟工作区配置实时变化，不重新创建真实 CLI。 */
const { DebugRecorder } = require('../debugRecorder') as typeof import('../debugRecorder');
let debugEnabled = false;
let selectedEffort: 'auto' | 'low' | 'medium' | 'high' | 'xhigh' = 'auto';
type ProviderConfig = import('../../types').ProviderConfig;
type LlsTaskService = import('../../llsTask/service').LlsTaskService;

/** 单个 path 解析测试用例。 */
interface TestCase {
    /** 测试名称。 */
    name: string;
    /** 测试函数。 */
    run: () => void | Promise<void>;
}

/** 构造测试用 provider。 */
function buildProvider(): ProviderConfig {
    return {
        id: 'p',
        name: 'Provider',
        baseUrl: 'https://example.test',
        apiType: 'anthropic',
        models: [],
        enabled: true,
        autoFetchModels: false,
        createdAt: 0,
        updatedAt: 0,
        authMode: 'api_key',
        customHeaders: [],
        apiKey: 'secret'
    };
}

/** 用临时 HTTP server 和合法摘要响应执行一次 router 请求。 */
async function requestRouter(
    path: string,
    onStart: (info: RelayUpstreamRequestInfo) => void,
    body: Record<string, unknown> = { model: 'p/same-model', messages: [{role:'user',content:'fixture'}] },
    onHandle?: () => void,
    llsTaskService?: LlsTaskService,
    inNotificationTurn?: () => boolean
): Promise<{ status: number; body: string; contentType: string }> {
    const provider = buildProvider();
    const adapter: UpstreamAdapter = {
        apiType: 'anthropic',
        async handle(ctx) {
            onHandle?.();
            ctx.res.statusCode = 200;
            ctx.res.setHeader('content-type', 'application/json');
            const message = { ok: true, type: 'message', stop_reason: 'end_turn', reasoningEffort: ctx.reasoningEffort, content: [{ type: 'text', text: 'Synthetic summary' }] };
            ctx.outcome?.json(message);
            ctx.res.end(JSON.stringify(message));
        }
    };
    const router = createRelayRouter({
        configManager: {
            getChatReasoningEffort: () => selectedEffort,
            getCurrentModel: () => ({ providerId: 'p', modelId: 'same-model' }),
            getProviderModel: (_provider: string, modelId: string) => ({ modelId }),
            isModelEnabled: () => true,
            getProviderWithSecret: async () => provider
        } as never,
        adapters: [adapter],
        debugRecorder: new DebugRecorder(() => debugEnabled),
        llsTaskService,
        inNotificationTurn,
        onUpstreamRequestStart: onStart
    });
    const server = http.createServer((req, res) => { void router(req, res); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    try {
        const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
        });
        return { status: response.status, body: await response.text(), contentType: response.headers.get('content-type') || '' };
    } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
}

/** 构造可计数的任务流续推前压缩标记服务桩。 */
function buildCountingPreContinueCompactionService(): LlsTaskService & { consumed: () => number } {
    let pending = true;
    let count = 0;
    return {
        hasActiveWorkflow: () => true,
        consumePreContinueCompactionPending: () => {
            if (!pending) return false;
            pending = false;
            count += 1;
            return true;
        },
        consumed: () => count
    } as LlsTaskService & { consumed: () => number };
}

/** 构造只暴露续推前压缩标记消费能力的任务流服务桩。 */
function buildPreContinueCompactionService(): LlsTaskService {
    let pending = true;
    return {
        hasActiveWorkflow: () => true,
        consumePreContinueCompactionPending: () => {
            if (!pending) return false;
            pending = false;
            return true;
        }
    } as LlsTaskService;
}

/** path 解析与 Relay 归因测试集合。 */
const tests: TestCase[] = [
    {
        name: 'a native notification reaches the adapter without occupying the foreground queue',
        run: async () => {
            let starts=0,handled=0;
            const response=await requestRouter('/normal/v1/messages',()=>{starts++;},undefined,()=>{handled++;},undefined,()=>true);
            assert.equal(response.status,200);assert.equal(handled,1);assert.equal(starts,0);
        }
    },
    {
        name: '裸 /v1/messages 应兼容为 normal 路由',
        run: () => {
            assert.deepStrictEqual(parseLocalCliPath('/v1/messages'), {
                route: 'normal',
                upstreamPath: '/v1/messages'
            });
        }
    },
    {
        name: '/normal/v1/messages 应解析为 normal 路由',
        run: () => {
            assert.deepStrictEqual(parseLocalCliPath('/normal/v1/messages'), {
                route: 'normal',
                upstreamPath: '/v1/messages'
            });
        }
    },
    {
        name: '/taskFlow/v1/messages 应解析为 taskFlow 路由',
        run: () => {
            assert.deepStrictEqual(parseLocalCliPath('/taskFlow/v1/messages'), {
                route: 'taskFlow',
                upstreamPath: '/v1/messages'
            });
        }
    },
    {
        name: '未知 route 前缀应返回 undefined',
        run: () => {
            assert.strictEqual(parseLocalCliPath('/bad/v1/messages'), undefined);
        }
    },
    {
        name: '已下线的 expert/plan/review 前缀不再被识别',
        run: () => {
            assert.strictEqual(parseLocalCliPath('/expert/v1/messages'), undefined);
            assert.strictEqual(parseLocalCliPath('/plan/v1/messages'), undefined);
            assert.strictEqual(parseLocalCliPath('/review/v1/messages'), undefined);
        }
    },
    {
        name: 'route 前缀下的非 messages 路径只负责剥离 route',
        run: () => {
            assert.deepStrictEqual(parseLocalCliPath('/taskFlow/other'), {
                route: 'taskFlow',
                upstreamPath: '/other'
            });
        }
    },
    {
        name: 'Relay 命中路径应包含 normal/taskFlow 两路 CLI messages path',
        run: () => {
            assert.strictEqual(isRelayMessagesPath('/v1/messages'), true);
            assert.strictEqual(isRelayMessagesPath('/normal/v1/messages'), true);
            assert.strictEqual(isRelayMessagesPath('/taskFlow/v1/messages'), true);
            assert.strictEqual(isRelayMessagesPath('/taskFlow/other'), false);
            assert.strictEqual(isRelayMessagesPath('/expert/v1/messages'), false);
            assert.strictEqual(isRelayMessagesPath('/bad/v1/messages'), false);
        }
    },
    {
        name: 'Relay 生命周期归因应优先使用 path route 而不是 model',
        run: async () => {
            const starts: RelayUpstreamRequestInfo[] = [];
            const result = await requestRouter('/taskFlow/v1/messages', (info) => starts.push(info));
            assert.strictEqual(result.status, 200);
            assert.strictEqual(JSON.parse(result.body).ok, true);
            assert.strictEqual(starts.length, 1);
            assert.strictEqual(starts[0].route, 'taskFlow');
            assert.strictEqual(starts[0].providerId, 'p');
            assert.strictEqual(starts[0].modelId, 'same-model');
        }
    },
    {
        name: '思考等级按请求实时读取，auto 不传，切换不依赖 CLI 重启',
        run: async () => {
            try {
                for (const effort of ['auto', 'low', 'medium', 'high', 'xhigh', 'auto'] as const) {
                    selectedEffort = effort;
                    const result = await requestRouter('/normal/v1/messages', () => {});
                    const body = JSON.parse(result.body);
                    assert.strictEqual(body.reasoningEffort, effort === 'auto' ? undefined : effort);
                }
            } finally {
                selectedEffort = 'auto';
            }
        }
    },
    {
        name: '/compact 请求应使用压缩专用模型而不是请求体模型',
        run: async () => {
            const off = await requestRouter('/v1/messages', () => {}, { model:'p/same-model', messages:[{role:'user',content:'/compact'}] });
            assert.equal(off.status, 200);
            await assert.rejects(fs.stat(path.join(WORKSPACE_ROOT,'.LLSOAI')), {code:'ENOENT'});
            debugEnabled = true;
            const starts: RelayUpstreamRequestInfo[] = [];
            const result = await requestRouter('/v1/messages', (info) => starts.push(info), {
                model: 'p/same-model',
                messages: [{ role: 'user', content: '/compact' }]
            });
            assert.strictEqual(result.status, 200);
            assert.strictEqual(starts.length, 1);
            assert.strictEqual(starts[0].providerId, 'p');
            assert.strictEqual(starts[0].modelId, 'compact-model');
            assert.strictEqual(JSON.parse(result.body).ok, true);
            const debugDir = path.join(WORKSPACE_ROOT, '.LLSOAI');
            const chatDir = path.join(debugDir, 'chat');
            // 快照是异步旁路写入，等待文件完成后再检查目录和内容。
            let snapshotFiles: string[] = [];
            for (let attempt = 0; attempt < 100; attempt += 1) {
                snapshotFiles = await fs.readdir(chatDir, { recursive: true }).catch(() => []);
                const snapshotFile = snapshotFiles.find((name) => name.endsWith('.json'));
                if (snapshotFile) {
                    const text = await fs.readFile(path.join(chatDir, snapshotFile), 'utf8');
                    if (text.endsWith('\n')) break;
                }
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assert.ok(snapshotFiles.some((name) => name.endsWith('.json')));
            assert.deepStrictEqual(await fs.readdir(debugDir), ['chat']);
            const dates = await fs.readdir(chatDir);
            assert.strictEqual(dates.length, 1);
            assert.match(dates[0], /^\d{4}-\d{2}-\d{2}$/);
            const dateDir = path.join(chatDir, dates[0]);
            const files = await fs.readdir(dateDir);
            assert.strictEqual(files.length, 1);
            assert.match(files[0], /^compact-request-.*\.json$/);
            const snapshot = JSON.parse(await fs.readFile(path.join(dateDir, files[0]), 'utf8'));
            assert.deepEqual(Object.keys(snapshot).sort(), ['timestamp','route','apiType','requestId'].sort());
            assert.ok(starts[0].usageContext);
            assert.equal(snapshot.requestId, starts[0].usageContext.requestId);
            debugEnabled = false;
        }
    },
    {
        name: 'L07 活跃任务流本身不触发本地摘要，普通压缩仍只转发一次',
        run: async () => {
            // Use the real in-memory service with no store. Do not arm the dormant marker.
            const { LlsTaskService } = await import('../../llsTask/service');
            const service = new LlsTaskService({ getResolvedUiLanguage: () => 'en' } as never);
            try {
                assert.ok(service.createWorkflow({ title: 'Fixture', tasks: [{ id: 'a', title: 'First', status: 'pending' }] }).ok);
                assert.ok(service.hasActiveWorkflow());
                let forwarded = 0;
                const result = await requestRouter('/v1/messages', () => {}, {
                    model: 'p/same-model', messages: [{ role: 'user', content: '/compact' }]
                }, () => { forwarded++; }, service);
                assert.strictEqual(forwarded, 1);
                assert.strictEqual(result.status, 200);
                assert.strictEqual(JSON.parse(result.body).ok, true);
            } finally { service.dispose(); }
        }
    },
    {
        name: '任务流续推前 compact 标记命中时应直接返回 SSE 且不调用上游 adapter',
        run: async () => {
            const starts: RelayUpstreamRequestInfo[] = [];
            let handled = 0;
            const result = await requestRouter('/v1/messages', (info) => starts.push(info), {
                model: 'p/same-model',
                stream: true,
                messages: [
                    { role: 'user', content: [{ type: 'text', text: '<command-name>/compact</command-name>\n<command-message>compact</command-message>' }] },
                    { role: 'user', content: 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\nYour task is to create a detailed summary of the conversation so far.' }
                ]
            }, () => { handled += 1; }, buildPreContinueCompactionService());
            assert.strictEqual(result.status, 200);
            assert.strictEqual(starts.length, 0);
            assert.strictEqual(handled, 0);
            assert.match(result.contentType, /text\/event-stream/);
            assert.match(result.body, /event: message_start/);
            assert.match(result.body, /event: content_block_delta/);
            assert.match(result.body, /Task-flow pre-continue compaction completed/);
        }
    },
    {
        name: '任务流续推前 compact 标记只应消费一次',
        run: async () => {
            const service = buildCountingPreContinueCompactionService();
            const firstStarts: RelayUpstreamRequestInfo[] = [];
            const first = await requestRouter('/v1/messages', (info) => firstStarts.push(info), {
                model: 'p/same-model',
                stream: true,
                messages: [
                    { role: 'user', content: '/compact' }
                ]
            }, undefined, service);
            assert.strictEqual(first.status, 200);
            assert.strictEqual(firstStarts.length, 0);
            assert.strictEqual(service.consumed(), 1);
            assert.match(first.contentType, /text\/event-stream/);

            const secondStarts: RelayUpstreamRequestInfo[] = [];
            const second = await requestRouter('/v1/messages', (info) => secondStarts.push(info), {
                model: 'p/same-model',
                stream: true,
                messages: [
                    { role: 'user', content: '/compact' }
                ]
            }, undefined, service);
            assert.strictEqual(second.status, 200);
            assert.strictEqual(secondStarts.length, 1);
            assert.strictEqual(secondStarts[0].modelId, 'compact-model');
            assert.strictEqual(JSON.parse(second.body).ok, true);
            assert.strictEqual(service.consumed(), 1);
        }
    },
    {
        name: 'Claude 内部 summary 压缩请求也应使用压缩专用模型',
        run: async () => {
            const starts: RelayUpstreamRequestInfo[] = [];
            const result = await requestRouter('/v1/messages', (info) => starts.push(info), {
                model: 'p/same-model',
                stream: true,
                messages: [
                    { role: 'user', content: [{ type: 'text', text: '<command-name>/compact</command-name>\n<command-message>compact</command-message>' }] },
                    { role: 'assistant', content: [{ type: 'text', text: 'previous reply' }] },
                    { role: 'user', content: 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\nYour task is to create a detailed summary of the conversation so far.' }
                ]
            });
            assert.strictEqual(result.status, 200);
            assert.strictEqual(starts.length, 1);
            assert.strictEqual(starts[0].modelId, 'compact-model');
            assert.strictEqual(JSON.parse(result.body).ok, true);
        }
    }
];

/** 执行全部测试，结束后清理独立快照工作区。 */
async function main(): Promise<void> {
    try {
        for (const test of tests) {
            await test.run();
            // eslint-disable-next-line no-console
            console.log(`✓ ${test.name}`);
        }
    } finally {
        await fs.rm(WORKSPACE_ROOT, { recursive: true, force: true });
    }
}

void main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    process.exitCode = 1;
});
