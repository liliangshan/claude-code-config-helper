/** @file Opt-in metadata-only diagnostic writers, tested against a temporary workspace. */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';

/** 本次测试的假工作区根；DebugRecorder 会在其下创建 .LLSOAI 目录。 */
const WORKSPACE_ROOT = mkdtempSync(path.join(os.tmpdir(), 'ccai-debugrec-'));

installVscodeStub({ values: { claudeCodeConfigHelper: {} }, workspaceFolderFsPath: WORKSPACE_ROOT });

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DebugRecorder } = require('../debugRecorder') as typeof import('../debugRecorder');

/** 调试目录路径。 */
const DEBUG_DIR = path.join(WORKSPACE_ROOT, '.LLSOAI');

/**
 * 构造一条最小可用的转发快照。
 *
 * @param body 请求体文本。
 * @returns DebugRecorder.recordChatSnapshot 可接受的 entry。
 */
function makeEntry(body: string): Parameters<InstanceType<typeof DebugRecorder>['recordChatSnapshot']>[0] {
    return {
        providerId: 'p1',
        modelId: 'm1',
        upstreamUrl: 'https://example.com/v1/messages',
        method: 'POST',
        requestHeaders: {},
        requestBody: body,
        responseStatus: 200,
        responseHeaders: {},
        responseBody: '',
        startedAt: Date.now(),
        endedAt: Date.now()
    };
}

const marker = 'private-fixture-content';

/** Exercise actual writers against a private temporary workspace, not recorder call counts. */
test('opt-in snapshots contain routing metadata only; disabled writes do not create or overwrite files', async () => {
    let enabled = false;
    const recorder = new DebugRecorder(() => enabled);
    const entry = { ...makeEntry(marker), requestId: 'host-request', sessionId: marker, upstreamUrl: `https://example.test/?q=${marker}`,
        requestHeaders: { 'x-custom': marker }, upstreamRequestHeaders: { 'x-custom': marker }, responseHeaders: { 'set-cookie': marker },
        responseBody: marker, upstreamResponseBody: marker, upstreamRequestBody: marker, error: marker };
    const write = async () => {
        await recorder.recordChatSnapshot(entry);
        await recorder.recordCompactRequest('normal', 'anthropic', 'host-request');
        await recorder.recordUpstreamError(400, marker, marker);
        await recorder.recordToolJsonError({protocol:'responses',providerId:marker,modelId:marker,startedAt:1,endedAt:2,reason:marker,
            httpComplete:true,readableEnded:true,destroyed:false,upstreamResponseBytes:42, diagnosticCount:1, warningCount:0});
    };
    await write(); await assert.rejects(fs.stat(DEBUG_DIR), { code: 'ENOENT' });
    enabled = true; await write();
    const files = (await fs.readdir(DEBUG_DIR, {recursive:true})).filter(name=>name.endsWith('.json')).sort();
    assert.equal(files.length, 4);
    for (const name of files) {
        const file = path.join(DEBUG_DIR, name);
        assert.ok(!name.includes(marker) && !(await fs.readFile(file,'utf8')).includes(marker));
        if (name.includes('session-')) assert.equal(JSON.parse(await fs.readFile(file,'utf8')).requestId, 'host-request');
        await fs.writeFile(file, 'sentinel');
    }
    enabled = false; await write();
    assert.deepEqual((await fs.readdir(DEBUG_DIR,{recursive:true})).filter(name=>name.endsWith('.json')).sort(), files);
    for (const name of files) assert.equal(await fs.readFile(path.join(DEBUG_DIR,name),'utf8'),'sentinel');
    await fs.rm(WORKSPACE_ROOT,{recursive:true,force:true});
});
