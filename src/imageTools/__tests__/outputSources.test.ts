/** @file Large output, source privacy and actionable local-error regressions; no paid API calls. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ImageTaskStore } from '../taskStore';
import { ImageTaskManager } from '../taskManager';
import { defaultImageConfig, imageErrorCode } from '../types';
import { decodeImage } from '../imageClient';
import { imageErrorDetail, imageFailureText, parseImageErrorDetail } from '../errorDetail';
import { publicImageUrl } from '../outputSources';
import { withImageSources } from '../resultSources';
import { imageResultMessage, imageResultPrompt, imageResultMessageFromPrompt } from '../results';
import { projectImageCompletion } from '../../remoteWorkspace/imageRecords';

const png = Buffer.from('89504e470d0a1a0a', 'hex');

test('multi-megabyte Base64 does not overflow the regexp stack and malformed padding is rejected', () => {
    const bytes = Buffer.concat([png, Buffer.alloc(8 * 1024 * 1024)]);
    assert.deepEqual(decodeImage(bytes.toString('base64'), 10 * 1024 * 1024), bytes);
    for (const value of ['AA=A', 'A===', 'AAAA====', '!!!!', 'A', 'iVBORw0KGgo=\n']) assert.throws(() => decodeImage(value, 100));
});

test('output URLs preserve query strings and download signatures but exclude embedded or known request credentials', () => {
    for (const value of ['https://images.example.com/a%20b.png', 'https://example.com/a.png?X-Amz-Signature=download-fixture&Expires=123', 'http://example.com/a.png?token=image-download-fixture&custom=a%2Bb%3D']) assert.equal(publicImageUrl(value), value);
    for (const value of ['javascript:alert(1)', 'file:///a.png', 'https://user:pass@example.com/a.png', 'https://example.com/a.png#token']) assert.equal(publicImageUrl(value), undefined);
    assert.equal(publicImageUrl('https://example.com/known-api-secret.png', ['known-api-secret']), undefined);
    assert.equal(publicImageUrl('https://example.com/a.png?key=known-api-secret', ['known-api-secret']), undefined);
});

test('local errors disclose errno, stage and fixed reason without arbitrary messages, secrets or paths', () => {
    const error = Object.assign(new Error('Bearer secret /private/account.key'), { code: 'ENOSPC', syscall: 'write', path: '/private/account.key' });
    assert.equal(imageErrorCode(error), 'IMAGE_STORAGE_ENOSPC');
    const detail = imageErrorDetail(error, 'save-image');
    assert.deepEqual(detail, { stage: 'save-image', reason: 'ENOSPC', errno: 'ENOSPC', operation: 'write', message: 'The storage device has no free space.' });
    assert.doesNotMatch(imageFailureText(error), /secret|private|Bearer/);
    assert.equal(imageErrorCode(new RangeError('secret')), 'IMAGE_PROCESSING_LIMIT');
    assert.equal(imageErrorDetail(new RangeError('secret'), 'download').reason, 'RANGE_LIMIT');
    assert.equal(parseImageErrorDetail({ ...detail, message: '<script>secret</script>' })?.message, detail.message);
});

test('completion retains safe original URLs, hydrates Base64 only for results and projects before clipping', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'image-result-sources-'));
    const store = new ImageTaskStore(cwd), scope = 'a'.repeat(64);
    const large = Buffer.concat([png, Buffer.alloc(1024 * 1024)]);
    const queue = new ImageTaskManager(store, { generate: async () => [{ url: 'https://example.com/one.png' }, { b64_json: 'fixture' }], load: async () => large });
    try {
        const task = await queue.submit(scope, { config: defaultImageConfig(), headers: {}, generationUrl: 'https://example.invalid', editUrl: 'https://example.invalid', providerName: 'fixture' }, { operation: 'generate', prompt: 'fixture', size: '1x1' });
        await queue.idle();
        const saved = await store.get(scope, task.taskId);
        assert.equal(saved.images[0].url, 'https://example.com/one.png'); assert.equal(saved.images[1].dataUrl, undefined);
        const result = await withImageSources(cwd, saved);
        assert.ok(result.images[1].dataUrl?.startsWith('data:image/png;base64,'));
        const prompt = imageResultPrompt(result, cwd);
        assert.equal(imageResultMessageFromPrompt(prompt, 'en', 1)?.text, prompt);
        let uploads = 0;
        const remote = await projectImageCompletion(imageResultMessage(result, 'en', cwd), async (_data, mimeType) => { uploads++; return { src: '/workspace/api/v1/image-fixture', mimeType }; });
        assert.equal(uploads, 1); assert.equal(remote?.images.length, 2); assert.ok(JSON.stringify(remote).length < 2000);
        assert.doesNotMatch(JSON.stringify(remote), /base64|instruction|absolutePath/);
        const failed = await projectImageCompletion(imageResultMessage(result, 'en'), async () => { throw new Error('offline'); });
        assert.match(failed!.text, /IMAGE_OUTPUT_UNAVAILABLE/); assert.equal(failed!.images.length, 1);
        const checkpoint = await fs.readFile(path.join(cwd, '.LLSOAI/openapi-image-generation/tasks', task.taskId + '.json'), 'utf8');
        assert.doesNotMatch(checkpoint, /dataUrl|base64/);
    } finally { await queue.close(); await fs.rm(cwd, { recursive: true, force: true }); }
});

test('completion preserves URL-only and mixed provider outputs without Base64 conversion or remote re-upload', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'image-url-first-'));
    const store = new ImageTaskStore(cwd), scope = 'c'.repeat(64);
    const url = 'https://images.example.com/output.png?token=download-fixture&sig=a%2Fb%2Bc%3D&expires=123';
    const queue = new ImageTaskManager(store, { generate: async () => [{ url }, { url, b64_json: png.toString('base64') }], load: async () => png });
    try {
        const task = await queue.submit(scope, { config: defaultImageConfig(), headers: {}, generationUrl: 'https://example.invalid', editUrl: 'https://example.invalid', providerName: 'fixture' }, { operation: 'generate', prompt: 'fixture', size: '1x1' });
        await queue.idle();
        const saved = await store.get(scope, task.taskId);
        assert.ok(saved.images.every(image => image.url === url));
        // Deleting only these synthetic saved images proves the URL branch never rereads or encodes them.
        for (const image of saved.images) await fs.unlink(path.join(cwd, '.LLSOAI/openapi-image-generation', image.relativePath));
        const result = await withImageSources(cwd, saved);
        assert.ok(result.images.every(image => image.url === url && !image.dataUrl && !image.inlineUnavailable));
        const prompt = imageResultPrompt(result, cwd);
        const payload = JSON.parse(prompt.slice('[image-generation-result]\n'.length));
        assert.ok(payload.images.every((image: { url: string; dataUrl?: string }) => image.url === url && !image.dataUrl));
        assert.equal(imageResultMessageFromPrompt(prompt, 'en', 1)?.text, prompt);
        let uploads = 0;
        const remote = await projectImageCompletion(imageResultMessage(result, 'en', cwd), async () => { uploads++; throw new Error('URL must not upload'); });
        assert.equal(uploads, 0); assert.deepEqual(remote?.images.map(image => image.src), [url, url]);
    } finally { await queue.close(); await fs.rm(cwd, { recursive: true, force: true }); }
});

test('file-write errors survive task persistence and completion JSON with their exact stage', async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'image-errors-'));
    const store = new ImageTaskStore(cwd), queue = new ImageTaskManager(store, { generate: async () => [{}], load: async () => png });
    t.mock.method(store, 'saveImage', async () => { throw Object.assign(new Error('sensitive pathname'), { code: 'EACCES', syscall: 'open' }); });
    try {
        const task = await queue.submit('b'.repeat(64), { config: defaultImageConfig(), headers: {}, generationUrl: 'https://example.invalid', editUrl: 'https://example.invalid', providerName: 'fixture' }, { operation: 'generate', prompt: 'fixture', size: '1x1' });
        await queue.idle(); const saved = await store.get('b'.repeat(64), task.taskId);
        assert.equal(saved.error, 'IMAGE_STORAGE_EACCES'); assert.equal(saved.errorDetail?.stage, 'save-image');
        assert.match(imageResultPrompt(saved), /Permission denied/); assert.doesNotMatch(imageResultPrompt(saved), /sensitive pathname/);
    } finally { await queue.close(); await fs.rm(cwd, { recursive: true, force: true }); }
});
