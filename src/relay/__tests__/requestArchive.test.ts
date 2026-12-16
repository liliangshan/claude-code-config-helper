/** @file Synthetic request archives only: never touch a real VS Code project, provider or transcript. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { createRequestUsageContext } from '../requestUsage';

const stub = installVscodeStub({ values: {} });
const workspace = require('vscode').workspace;
const day = '2026-12-04';
const startedAt = new Date(2026, 11, 4, 0, 1).getTime();
const { captureRequestArchive, archiveRequest } = require('../requestArchive') as typeof import('../requestArchive');

/** Each case owns an isolated trusted project and a sibling outside its workspace. */
async function fixture(t: TestContext) {
    const parent = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'relay-archive-')));
    const root = join(parent, 'project');
    await fs.mkdir(root);
    stub.workspaceFolderFsPath = root;
    workspace.isTrusted = true;
    t.after(async () => {
        delete workspace.isTrusted;
        stub.workspaceFolderFsPath = undefined;
        await fs.rm(parent, { recursive: true, force: true });
    });
    const chat = join(root, '.LLSOAI', 'chat');
    const context = (area: 'main' | 'parallel', owner: string, compact = false) => ({
        archiveTarget: captureRequestArchive(root, area, owner),
        usageContext: { ...createRequestUsageContext({}, 'normal', 'p', 'm', compact, 'anthropic'), startedAt },
        req: { headers: { authorization: 'Bearer synthetic-credential-marker' } } as never,
        provider: { apiKey: 'synthetic-key-marker', customHeaders: [{name:'x-synthetic', value:'synthetic-header-marker'}] } as never
    });
    return { root, parent, chat, context };
}

test('missing native IDs still isolate fallback owners under a shared date directory', async t => {
    const { chat, context } = await fixture(t);
    const main = context('main', '../session');
    const left = context('parallel', '../session');
    await Promise.all([archiveRequest(main, '{"value":1}'), archiveRequest(left, '{"value":2}')]);
    assert.deepEqual(await fs.readdir(chat), [day]);
    const daily = join(chat, day);
    const names = await fs.readdir(daily);
    assert.equal(names.length, 2);
    const read = async (dir: string, filename = 'latest.json') => JSON.parse(await fs.readFile(join(dir, filename), 'utf8'));
    const folders = new Map<number, string>();
    for (const name of names) {
        assert.match(name, /^fallback-[0-9a-f]{32}$/);
        const dir = join(daily, name);
        folders.set((await read(dir)).value, dir);
    }
    const a = folders.get(1), b = folders.get(2);
    assert.ok(a && b);
    if (process.platform !== 'win32') assert.equal((await fs.stat(join(b, 'latest.json'))).mode & 0o777, 0o600);
    await archiveRequest(context('main', '../session', true), '{"value":3}');
    assert.equal((await read(a)).value, 1);
    await archiveRequest(main, '{"value":4}');
    assert.equal((await read(a)).value, 4);
    const compact = (await fs.readdir(a)).filter(x => x.startsWith('compact-'));
    assert.equal(compact.length, 1);
    assert.equal((await read(join(a, compact[0]), 'before.json')).value, 1);
    assert.equal((await read(join(a, compact[0]), 'request.json')).value, 3);
    assert.deepEqual(await fs.readdir(b), ['latest.json']);
    await archiveRequest(context('main', 'second'), '{"value":5}');
    assert.equal((await fs.readdir(daily)).length, 3);
});

test('main and parallel sessions share a local date without area folders, including a resumed session', async t => {
    const { context, chat } = await fixture(t);
    const main = '4f1e095a-ccf7-4b33-93c1-7596733fcc47';
    const left = '8198805d-36da-4d92-b93a-a3cd2fb1a351';
    const send = (area: 'main' | 'parallel', id: string, compact = false) => archiveRequest({
        ...context(area, 'synthetic-view'),
        usageContext: { ...createRequestUsageContext({ metadata: { session_id: id } }, 'normal', 'p', 'm', compact), startedAt }
    }, JSON.stringify({ area, compact }));
    await Promise.all([send('main', main), send('parallel', left)]);
    const dir = join(chat, day);
    assert.deepEqual(await fs.readdir(chat), [day]);
    assert.deepEqual((await fs.readdir(dir)).sort(), [main, left]);
    const latest = async (id: string) => JSON.parse(await fs.readFile(join(dir, id, 'latest.json'), 'utf8'));
    assert.equal((await latest(main)).area, 'main');
    assert.equal((await latest(left)).area, 'parallel');
    await send('parallel', main, true);
    const backup = (await fs.readdir(join(dir, main))).find(x => x.startsWith('compact-'))!;
    assert.deepEqual(JSON.parse(await fs.readFile(join(dir, main, backup, 'before.json'), 'utf8')), await latest(main));
    assert.deepEqual(await fs.readdir(join(dir, left)), ['latest.json']);
    await send('main', '../escape');
    assert.ok((await fs.readdir(dir)).some(x => /^fallback-[a-f0-9]{32}$/.test(x)));
    assert.deepEqual(await fs.readdir(chat), [day]);
});

test('midnight compaction backs up the latest earlier day for this session only, without touching legacy files', async t => {
    const { chat, context } = await fixture(t);
    const sid = 'b97dbee8-4d1f-4713-b2da-ced251e8301b';
    const legacy = join(chat, 'main', sid);
    await fs.mkdir(legacy, { recursive: true });
    await fs.writeFile(join(legacy, 'latest.json'), 'legacy');
    const save = (time: number, value: number, compact = false) => {
        const ctx = context('main', sid, compact);
        return archiveRequest({ ...ctx, usageContext: { ...ctx.usageContext, startedAt: time } }, JSON.stringify({ value }));
    };
    await save(new Date(2026, 11, 1, 12).getTime(), 1);
    await save(new Date(2026, 11, 2, 23, 59).getTime(), 2);
    const third = join(chat, '2026-12-03');
    await fs.mkdir(third);
    await fs.writeFile(join(third, 'session-fixture.json'), '{}');
    await save(new Date(2026, 11, 5, 12).getTime(), 5);
    await save(startedAt, 3, true);
    const today = join(chat, day, sid);
    const backups = await fs.readdir(today);
    assert.equal(backups.length, 1);
    assert.match(backups[0], /^compact-/);
    const read = async (...parts: string[]) => JSON.parse(await fs.readFile(join(...parts), 'utf8')).value;
    assert.equal(await read(today, backups[0], 'before.json'), 2);
    assert.equal(await read(today, backups[0], 'request.json'), 3);
    await save(startedAt + 1000, 4);
    assert.equal(await read(today, 'latest.json'), 4);
    assert.equal(await read(chat, '2026-12-02', sid, 'latest.json'), 2);
    assert.equal(await read(chat, '2026-12-05', sid, 'latest.json'), 5);
    assert.deepEqual(await fs.readdir(third), ['session-fixture.json']);
    assert.equal(await fs.readFile(join(legacy, 'latest.json'), 'utf8'), 'legacy');
});

test('cross-day backup skips a redirected session directory', async t => {
    const { parent, chat, context } = await fixture(t);
    const sid = '9187e040-8bb6-43a3-b601-f82a27a99317';
    const old = join(chat, '2026-12-03');
    await fs.mkdir(old, { recursive:true });
    const sibling = join(parent, 'sibling');
    await fs.mkdir(sibling);
    await fs.writeFile(join(sibling, 'latest.json'), 'outside');
    await fs.symlink(sibling, join(old, sid), process.platform === 'win32' ? 'junction' : 'dir');
    await archiveRequest(context('main', sid, true), '{"value":1}');
    const today = join(chat, day, sid);
    const [backup] = await fs.readdir(today);
    assert.deepEqual(await fs.readdir(join(today, backup)), ['request.json']);
});

test('concurrent checkpoint, summary and following input commit in dispatch order', async t => {
    const { chat, context } = await fixture(t);
    const send = (value: number, compact = false) => archiveRequest(context('parallel', 'ordered', compact), JSON.stringify({value}));
    await Promise.all([send(1), send(2, true), send(3), send(4, true), send(5)]);
    const parent = join(chat, day);
    const dir = join(parent, (await fs.readdir(parent))[0]);
    const names = await fs.readdir(dir);
    assert.equal(names.length, 3);
    assert.equal(JSON.parse(await fs.readFile(join(dir, 'latest.json'), 'utf8')).value, 5);
    for (const name of names.filter(n => n.startsWith('compact-'))) {
        const read = async (file: string) => JSON.parse(await fs.readFile(join(dir, name, file), 'utf8')).value;
        assert.equal(await read('before.json'), (await read('request.json')) - 1);
    }
});

test('preserve inline images, but not other binaries, signatures or credentials', async t => {
    const { chat, context } = await fixture(t);
    const ctx = context('main', 'safe');
    const bytes = Buffer.from('synthetic bytes for the image fixture').toString('base64');
    const uri = `data:image/png;base64,${bytes}`;
    const request = JSON.stringify({
        model: 'fixture-model', max_tokens: 120, messages: [{ role: 'user', content: [
            { type: 'text', text: 'sample synthetic-key-marker synthetic-credential-marker synthetic-header-marker' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes } },
            { type: 'image_url', image_url: { url: uri } },
            { type: 'tool_use', input: { password: 'private-password', token: 'private-token' } },
            { type: 'thinking', signature: 'private-signature' },
            { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'private-binary' } },
            { type: 'redacted_thinking', data: 'private-thinking' },
            { type: 'tool_result', content: [{type:'image', source:{type:'base64',media_type:'image/jpeg',data:bytes}}] },
            { type: 'text', text: `image: ${uri} authorization: private-marker` }
        ] }], input: [{type:'input_image',image_url:uri}, { type: 'function_call', arguments: JSON.stringify({ apiKey: 'private-argument' }) }]
    });
    await archiveRequest(ctx, request);
    const files = await fs.readdir(chat, {recursive:true});
    const raw = await fs.readFile(join(chat, files.find(x => x.endsWith('latest.json'))!), 'utf8');
    assert.ok(!/private-|synthetic-/.test(raw));
    assert.ok(request.includes('private-token'));
    const parsed = JSON.parse(raw), parts = parsed.messages[0].content;
    assert.equal(parsed.max_tokens, 120);
    assert.equal(parts[1].source.data, bytes);
    assert.equal(parts[2].image_url.url, uri);
    assert.equal(parsed.input[0].image_url, uri);
    assert.equal(parts[7].content[0].source.data, bytes);
    assert.ok(parts[8].text.includes(uri));
    assert.equal(parts[5].source.data, '[BINARY OMITTED]');
    assert.equal(parts[6].data, '[BINARY OMITTED]');
});

test('untrusted, unbound and switched projects never write a request; symlinked chat folders are refused', async t => {
    const { root, parent, chat, context } = await fixture(t);
    const original = context('main', 'owner');
    assert.equal(captureRequestArchive(parent, 'main', 'owner'), undefined);
    workspace.isTrusted = false;
    assert.equal(captureRequestArchive(root, 'main', 'owner'), undefined);
    await archiveRequest(original, '{}');
    workspace.isTrusted = true;
    stub.workspaceFolderFsPath = undefined;
    await archiveRequest(original, '{}');
    assert.deepEqual(await fs.readdir(root), []);
    stub.workspaceFolderFsPath = root;
    const other = join(parent, 'other');
    await fs.mkdir(other);
    await fs.mkdir(join(root, '.LLSOAI'));
    await fs.symlink(other, chat, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.doesNotReject(archiveRequest(original, '{}'));
    assert.deepEqual(await fs.readdir(other), []);
});

test('archive failures allow forwarding, but a disconnected client never starts a new upstream request', async t => {
    const { root, context } = await fixture(t);
    const { archiveBeforeSend } = require('../requestArchive') as typeof import('../requestArchive');
    const { RequestOutcomeReporter } = require('../requestOutcome') as typeof import('../requestOutcome');
    const ctx = context('main', 'writer');
    await fs.writeFile(join(root, '.LLSOAI'), 'fixture');
    const outcome = new RequestOutcomeReporter(ctx.usageContext);
    const res = {destroyed:false};
    const input = { ...ctx, res, outcome, modelId:'m', parsedBody:{}, rawBody:'{}' };
    assert.equal(await archiveBeforeSend(input as never, '{}'), true);
    res.destroyed = true;
    assert.equal(await archiveBeforeSend(input as never, '{}'), false);
    assert.equal(outcome.snapshot()?.status, 'aborted');
    assert.equal(await fs.readFile(join(root, '.LLSOAI'), 'utf8'), 'fixture');
});

test('main local pre-continue compaction archives the original input even without an upstream request', async t => {
    const { root, chat } = await fixture(t);
    const { createRelayRouter } = require('../router') as typeof import('../router');
    const http = await import('node:http');
    let forwarded = 0;
    const handler = createRelayRouter({
        configManager: { getCurrentModel: () => ({ providerId: 'p', modelId: 'm' }),
            getProviderWithSecret: async () => ({ id: 'p', apiType: 'anthropic', enabled: true, baseUrl: 'https://example.invalid' }) } as never,
        adapters: [{ apiType: 'anthropic', async handle(ctx) { forwarded++; ctx.res.end(); } }],
        captureArchiveTarget: () => captureRequestArchive(root, 'main', 'synthetic'),
        llsTaskService: { consumePreContinueCompactionPending: () => true } as never
    });
    const server = http.createServer((req, res) => { void Promise.resolve(handler(req, res)).catch(() => res.destroy()); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const body = { model: 'p/m', messages: [{ role: 'user', content: '/compact' }] };
    const response = await fetch(`http://127.0.0.1:${address.port}/normal/v1/messages`, { method: 'POST', body: JSON.stringify(body) });
    await response.arrayBuffer();
    assert.equal(response.status, 200);
    assert.equal(forwarded, 0);
    const files = (await fs.readdir(chat, {recursive:true})).filter(f => f.endsWith('.json'));
    assert.equal(files.length, 1);
    assert.ok(files[0].endsWith('local-request.json'));
    assert.deepEqual(JSON.parse(await fs.readFile(join(chat, files[0]), 'utf8')), body);
});
