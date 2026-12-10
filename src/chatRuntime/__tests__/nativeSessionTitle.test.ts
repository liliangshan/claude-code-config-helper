/** R03: operate only on synthetic native histories in temporary CLI configuration directories. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({values:{}});
const sessions = require('../chatSession') as typeof import('../chatSession');
const lifecycle = require('../cliLifecycle') as typeof import('../cliLifecycle');

/** Bind the real rename and title-resolution paths to a private, disposable CLI project directory. */
async function fixture(t: TestContext) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'r03-native-title-'));
    t.after(() => fs.rm(root, {recursive:true, force:true}));
    const cwd = path.join(root, 'workspace'), config = path.join(root, 'config'), id = randomUUID();
    t.mock.method(lifecycle, 'getChatCliConfigService', () => ({getConfig: () => ({cwd,cliEnv:{CLAUDE_CONFIG_DIR:config}})}) as never);
    const directory = sessions.resolveClaudeProjectDir(cwd, config);
    await fs.mkdir(directory, {recursive:true});
    const file = path.join(directory, `${id}.jsonl`);
    return {file, id, rename:(title:string) => sessions.writeSessionCustomTitle(cwd,id,title), read:() => sessions.extractSessionTitle(file)};
}

/** Each rename appends exactly one record even while a separate CLI-style append handle is active. */
test('R03 renames and clears keep original bytes, all interleaved messages, and all title records', async t => {
    const f = await fixture(t);
    const prefix = '{"type":"custom-title","customTitle":"old"}\r\n\r\n{"type":"ai-title","aiTitle":"auto"}\r\n';
    await fs.writeFile(f.file,prefix);
    const cli = await fs.open(f.file,'a');
    try {
        const names = ['first', '引用 " 🙂 \\path\\n', 'three', 'last'];
        for (const [i,name] of names.entries()) {
            await Promise.all([f.rename(name),cli.appendFile(JSON.stringify({type:'user',uuid:`m${i}`,message:{content:'fixture'}})+'\r\n')]);
            assert.equal(await f.read(),name);
        }
        await f.rename('  ');
        const bytes = await fs.readFile(f.file,'utf8');
        assert.ok(bytes.startsWith(prefix), 'must not rewrite the existing file prefix');
        const records = bytes.split(/\r?\n/).filter(Boolean).map(s=>JSON.parse(s));
        assert.deepEqual(records.filter(r=>r.type==='user').map(r=>r.uuid),names.map((_,i)=>`m${i}`));
        assert.deepEqual(records.filter(r=>r.type==='custom-title').map(r=>r.customTitle),['old',...names,'']);
        assert.equal(await f.read(),'auto');
    } finally { await cli.close(); }
});

/** Prefer only genuine top-level title records, newest within each rank, even across byte-block boundaries. */
test('R03 native and legacy titles decode JSON escapes once and ignore malformed tails and message fields', async t => {
    const f = await fixture(t);
    const rows = [JSON.stringify({customTitle:'old legacy'}), JSON.stringify({type:'ai-title',aiTitle:'old auto'}),
        '{"type":"custom-title","customTitle":"\\u6807\\u9898 \\uD83D\\uDE42 \\"q\\" \\\\path"}',
        JSON.stringify({type:'assistant',message:{customTitle:'nested decoy'}}),
        JSON.stringify({type:'user',summary:'not title metadata',message:{content:'fixture'}}), '{"customTitle":"broken"'];
    await fs.writeFile(f.file,rows.join('\n'));
    assert.equal(await f.read(),'标题 🙂 "q" \\path');
    const prefix = await fs.readFile(f.file); await f.rename('replacement');
    assert.deepEqual((await fs.readFile(f.file)).subarray(0,prefix.length),prefix);
    assert.equal(await f.read(),'replacement');
    await fs.appendFile(f.file,'{"aiTitle":"new auto"}\n{"type":"last-prompt","lastPrompt":"prompt"}\n{"summary":"legacy summary"}\n');
    await f.rename(''); assert.equal(await f.read(),'new auto');
    await fs.appendFile(f.file,'{"type":"custom-title","customTitle":null}\n'); assert.equal(await f.read(),'new auto');
    await fs.writeFile(f.file,'{"type":"summary","summary":"old summary"}\n{"summary":"new summary"}\n');
    assert.equal(await f.read(),'new summary');
    await fs.appendFile(f.file,'{"lastPrompt":"old prompt"}\n{"type":"last-prompt","lastPrompt":"new prompt"}\n');
    assert.equal(await f.read(),'new prompt');
    await fs.writeFile(f.file,JSON.stringify({type:'assistant',message:{summary:'nested'}})+'\n{"type":"user","aiTitle":"unrelated"}');
    assert.equal(await f.read(),'');
});

/** A title between the old head/tail windows remains visible; split UTF-8 characters are decoded after reassembly. */
test('R03 finds a title outside both 64 KiB windows and across a UTF-8 block boundary', async t=>{
    const f=await fixture(t);
    const big=JSON.stringify({type:'user',message:{content:'x'.repeat(70000)}})+'\n';
    const record=JSON.stringify({type:'custom-title',customTitle:'middle🙂title'});
    await fs.writeFile(f.file,big+record+'\n'+big);
    assert.equal(await f.read(),'middle🙂title');
    const prefix=record.slice(0,record.indexOf('🙂'));
    const padding=65536-Buffer.byteLength(record.slice(prefix.length)+'\n')+1;
    await fs.writeFile(f.file,record+'\n'+' '.repeat(padding));
    assert.equal(await f.read(),'middle🙂title');
});

/** The main history picker must not resurrect old append-only title records after a rename or clear. */
test('R03 sidebar title and history picker agree after consecutive renames and clear', async t => {
    const f = await fixture(t);
    const runtime = require('../../runtime') as typeof import('../../runtime');
    const { handleChatWebviewMessage } = require('../webviewMessages') as typeof import('../webviewMessages');
    const titles: string[] = [], listed: string[][] = [];
    t.mock.method(runtime, 'getChatViewHost', () => ({postMessage: async (m: import('../../chat/protocol').ExtensionToWebview) => {
        if (m.type === 'session/title') titles.push(m.title);
        if (m.type === 'sessions/list/result') listed.push(m.sessions.map(item => item.summary));
        return true;
    }}) as never);
    await fs.writeFile(f.file, '{"type":"ai-title","aiTitle":"automatic"}\n');
    for (const name of ['first', 'second 🙂', '']) {
        await f.rename(name);
        await handleChatWebviewMessage({type:'sessions/list'});
        assert.equal(titles.at(-1), name || 'automatic');
        assert.deepEqual(listed.at(-1), [name || 'automatic']);
    }
});

/** Renaming a nonexistent session must not create a title-only history. */
test('R03 a missing native session is not created by rename', async t=>{
    const f=await fixture(t); await f.rename('fixture');
    await assert.rejects(fs.stat(f.file),{code:'ENOENT'}); assert.equal(await f.read(),'');
});
