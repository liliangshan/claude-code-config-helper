/** @file Native history parsing accepts current CLI text formats and preserves active state on explicit-load failures. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs = require('node:fs/promises');
import * as os from 'node:os';
import * as path from 'node:path';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';

installVscodeStub({ values: {} });
const { parseSessionJsonl, NativeHistoryPager } = require('../chatSession') as typeof import('../chatSession');

test('R04: stream fragments are not native receipts; complete SDK wrappers and paired result UUIDs survive deduplication',async t=>{
    const {StreamJsonCliAdapter}=await import('../../chat/cli/cliAdapter');
    const {controlledCli}=await import('../../chatQueue/__tests__/controlledCli');
    const cli=controlledCli(StreamJsonCliAdapter);t.after(()=>cli.adapter.dispose());
    await cli.adapter.sendUserMessage('sample');assert.equal(cli.inputs.length,1);
    const stream=(event:unknown)=>({type:'stream_event',uuid:'fragment',session_id:'sid',event});
    const frames=[stream({type:'message_start',message:{id:'response',role:'assistant',content:[]}}),
        stream({type:'content_block_start',index:0,content_block:{type:'text',text:''}}),
        stream({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'sample'}}),
        stream({type:'content_block_stop',index:0}),
        {type:'assistant',uuid:'first',session_id:'sid',message:{id:'response',content:[{type:'text',text:'sample'}]}},
        {type:'assistant',uuid:'second',session_id:'sid',message:{id:'response',content:[{type:'tool_use',id:'call',name:'Read',input:{}}]}},
        {type:'user',uuid:'third',session_id:'sid',message:{content:[{type:'tool_result',tool_use_id:'call',content:'sample'}]}},
        {type:'assistant',uuid:'nested',session_id:'sid',parent_tool_use_id:'call',message:{id:'other',content:[{type:'text',text:'sample'}]}}];
    const events=cli.adapter.parseOutput({source:'stdout',receivedAt:1,text:frames.map(r=>JSON.stringify(r)).join('\n')+'\n'});
    const evidence=events.flatMap(e=>e.type==='segments' && e.nativeReceipt?[e.nativeReceipt]:[]);
    assert.deepEqual(evidence.map(e=>e.uuid),['first','second','third']);assert.deepEqual(evidence[1].calls,['call']);
    assert.deepEqual(evidence[2].results,['call']);assert.ok(!JSON.stringify(evidence).includes('sample'));
    assert.ok(events.some(e=>e.type==='segments' && e.segments.some(s=>s.responseMessageId==='response')));
});

/** Read mixed native formats without dropping string messages or crashing on malformed non-message records. */
test('native history preserves string and block text with stable IDs, timestamps and model labels', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'native-history-'));
    const file = path.join(directory, 'history.jsonl');
    const records = [null, 5, { type: 'queue-operation' },
        { type: 'user', uuid: 'string-user', timestamp: 10, message: { role: 'user', content: 'Original question' } },
        { type: 'assistant', uuid: 'string-assistant', timestamp: '2026-10-29T00:00:00Z', message: { role: 'assistant', model: 'example-model', content: 'Original answer' } },
        { type: 'user', uuid: 'tool-result', message: { content: [{ type: 'tool_result', content: 'not a new prompt' }] } },
        { type: 'assistant', uuid: 'block-assistant', message: { content: [null, { type: 'text', text: 'Block reply' }, { type: 'tool_use', id: 'call-one', name: 'Read', input: { file_path: 'sample.txt' } }] } },
        { type: 'user', uuid: 'sidechain', isSidechain: true, message: { content: 'Not this session' } }
    ];
    try {
        await fs.writeFile(file, records.map(record => JSON.stringify(record)).join('\n') + '\ninvalid-json\n');
        const messages = await parseSessionJsonl(file, { strict: true });
        assert.deepEqual(messages.map(message => message.id), ['string-user', 'string-assistant', 'block-assistant']);
        assert.equal(messages[0].text, 'Original question'); assert.equal(messages[0].createdAt, 10);
        assert.equal(messages[1].segments[0].text, 'Original answer'); assert.equal(messages[1].modelLabel, 'example-model');
        assert.equal(messages[2].segments[1].tool?.name, 'Read');
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('reverse history uses only the matching tool result and stops at the newest 160 messages', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(),'bounded-jsonl-'));
    t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    const file = path.join(dir,'native.jsonl');
    const items:unknown[] = Array.from({length:200},(_,i)=>({uuid:`u${i}`,type:'user',message:{content:`item ${i}`}}));
    items.push({uuid:'calls',type:'assistant',message:{content:['ok','error','missing'].map(id=>({type:'tool_use',id,name:'Bash'}))}},
        {type:'user',message:{content:[{type:'tool_result',tool_use_id:'error',is_error:true},{type:'tool_result',tool_use_id:'ok'}]}},
        {type:'user',isSidechain:true,message:{content:[{type:'tool_result',tool_use_id:'missing'}]}},
        {uuid:'last',type:'assistant',message:{content:'多字节😀'.repeat(16000)}});
    await fs.writeFile(file,items.map(item=>JSON.stringify(item)).join('\r\n'));
    const result=await parseSessionJsonl(file,{strict:true});
    assert.equal(result.length,160);assert.equal(result[0].id,'u42');assert.equal(result.at(-1)?.id,'last');
    assert.equal(result.at(-1)?.segments[0].text,'多字节😀'.repeat(16000));
    assert.deepEqual(result.at(-2)?.segments.map(s=>s.tool?.status),['success','failed','interrupted']);
});

/** Byte bounds apply even when fewer than 160 native messages exist; the source file stays intact. */
test('native restore never pulls a large older row into a full recent byte window', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'native-byte-window-'));
    t.after(() => fs.rm(dir, {recursive:true, force:true}));
    const file = path.join(dir, 'history.jsonl');
    const chunk = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 18; i++) {
        await fs.appendFile(file, JSON.stringify({uuid:`a${i}`, type:'assistant', message:{content:chunk}}) + '\n');
    }
    const size = (await fs.stat(file)).size;
    const records = await parseSessionJsonl(file, {strict:true});
    assert.equal(records.length, 15);
    assert.equal(records[0].id, 'a3');
    assert.equal(records.at(-1)?.id, 'a17');
    const pager = new NativeHistoryPager(file);
    const recent = await pager.read();
    assert.deepEqual(recent.messages.map(m => m.id), records.map(m => m.id));
    assert.equal(recent.older, 1);
    const previous = await pager.read(1);
    assert.deepEqual(previous.messages.map(m => m.id), ['a0', 'a1', 'a2']);
    assert.equal(previous.older, undefined);
    assert.deepEqual((await pager.read(0)).messages.map(m => m.id), recent.messages.map(m => m.id));
    assert.equal((await fs.stat(file)).size, size);
});

/** Automatic recovery may tolerate absence, but a user-selected unreadable history must not become empty chat. */
test('strict history loading rejects missing and empty transcripts while optional startup reads remain tolerant', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'history-errors-'));
    const file = path.join(directory, 'empty.jsonl');
    try {
        await assert.rejects(parseSessionJsonl(file, { strict: true }), { code: 'ENOENT' });
        assert.deepEqual(await parseSessionJsonl(file), []);
        await fs.writeFile(file, JSON.stringify({ type: 'custom-title', customTitle: 'Title without transcript' }));
        await assert.rejects(parseSessionJsonl(file, { strict: true }), /no readable conversation messages/);
        assert.deepEqual(await parseSessionJsonl(file), []);
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

/** Synthetic transcripts only. A page is counted in projected messages, never physical rows. */
async function pageFixture(t: TestContext, data: string) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'native-pages-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'native.jsonl');
    await fs.writeFile(file, data);
    return { file, pager: new NativeHistoryPager(file) };
}

function row(i: number, text = 'same') {
    return JSON.stringify({ type: i % 2 ? 'assistant' : 'user', uuid: `m${i}`, timestamp: 42, message: { content: text } });
}

const hidden = ['{bad', '', 'null', '[]', '{"type":"progress"}', '{"type":"assistant","message":{"content":[null]}}',
    '{"type":"user","isSidechain":true,"message":{"content":"ignored"}}',
    '{"type":"user","message":{"content":[{"type":"image"}]}}'].join('\r\n');

for (const count of [0, 80, 100, 101, 500, 501, 1200]) {
    test(`H-T01 ${count} visible messages survive full round trips across malformed and hidden records`, async t => {
        const ids = Array.from({ length: count }, (_, i) => `m${i}`);
        const data = [hidden, ...ids.map((_, i) => `${row(i)}\r\n${hidden}`), '{torn'].join('\r\n');
        const { file, pager } = await pageFixture(t, data);
        const pages = Math.max(1, Math.ceil(count / 100));
        const expected = (index: number) => ids.slice(Math.max(0, count - 100 * (index + 1)), count - 100 * index);
        await assert.rejects(pager.read(1), /Invalid native history page/);
        let page = await pager.read();
        for (let i = 0; i < pages; i++) {
            assert.deepEqual(page.messages.map(m => m.id), expected(i));
            assert.equal(page.newer, i ? i - 1 : undefined);
            assert.equal(page.older, i + 1 < pages ? i + 1 : undefined);
            if (page.older !== undefined) page = await pager.read(page.older);
        }
        await assert.rejects(pager.read(pages), /Invalid native history page/);
        for (let i = pages - 2; i >= 0; i--) {
            assert.equal(page.newer, i);
            page = await pager.read(page.newer);
            assert.deepEqual(page.messages.map(m => m.id), expected(i));
        }
        assert.equal(page.newer, undefined);
        assert.ok((await fs.readFile(file)).equals(Buffer.from(data)));
    });
}

test('H-T02 tool evidence crosses multiple pages and survives rereads without consuming lookahead twice', async t => {
    const calls = (uuid: string, ids: string[]) => JSON.stringify({ type: 'assistant', uuid, message: { id: `r-${uuid}`,
        content: ids.map(id => ({ type: 'tool_use', id, name: 'Read' })) } });
    const results = (id: string, extra = false, side = false, failed = false) => JSON.stringify({ type: 'user', isSidechain: side,
        message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: failed }, ...(extra ? [{ type: 'text', text: 'visible' }] : [])] } });
    const data = [calls('old', ['ok', 'error', 'unknown', 'side', 'nearest', 'mixed']),
        results('nearest'), calls('lookahead', ['nearest']), results('side', false, true), results('error', false, false, true),
        ...Array.from({ length: 99 }, (_, i) => row(i)), results('mixed', true), results('ok'),
        results('nearest', false, false, true), ...Array.from({ length: 100 }, (_, i) => row(99 + i))].join('\n');
    const { pager } = await pageFixture(t, data);
    const newest = await pager.read();
    const middle = await pager.read(newest.older);
    assert.equal(middle.messages.length, 100);
    assert.ok(middle.messages.at(-1)?.id.startsWith('hist_'));
    const oldest = await pager.read(middle.older);
    assert.deepEqual(oldest.messages.map(m => m.id), ['old', 'lookahead']);
    assert.deepEqual(oldest.messages[0].segments.map(s => s.tool?.status),
        ['success', 'failed', 'interrupted', 'interrupted', 'success', 'success']);
    assert.equal(oldest.messages[1].segments[0].tool?.status, 'failed');
    assert.equal(oldest.messages[1].segments[0].responseCallId, 'nearest');
    assert.equal(oldest.messages[1].segments[0].responseMessageId, 'r-lookahead');
    assert.deepEqual(await pager.read(oldest.newer), middle);
    assert.deepEqual(await pager.read(middle.older), oldest);
});

test('H-T02 multi-block UTF-8, identical UUID-less records and image events have stable distinct identities', async t => {
    const text = '```ts\n' + '中文😀'.repeat(21000) + '\n```';
    const legacy = JSON.stringify({ type: 'assistant', message: { content: text } });
    const taskId = '20261201T120000000Z_00000000-0000-4000-8000-000000000001';
    const prompt = '[image-generation-result]\n' + JSON.stringify({ taskId, scopeId: 'a'.repeat(64), operation: 'generate',
        status: 'failed', model: 'fixture', size: '1024x1024', images: [] });
    const { pager, file } = await pageFixture(t, [legacy, legacy, row(2, prompt), ...Array.from({ length: 98 }, (_, i) => row(i + 3))].join('\r\n'));
    const latest = await pager.read();
    const older = await pager.read(latest.older);
    assert.equal(older.messages.length, 1);
    assert.notEqual(older.messages[0].id, latest.messages[0].id);
    assert.ok(older.messages[0].segments[0].text === text && latest.messages[0].segments[0].text === text);
    assert.equal(latest.messages[1].id, `image-result-${taskId}`);
    assert.deepEqual((await pager.read(0)).messages.map(m => m.id), latest.messages.map(m => m.id));
    const restored = await parseSessionJsonl(file, { strict: true });
    assert.deepEqual(restored.map(m => m.id), [...older.messages, ...latest.messages].map(m => m.id));
});

test('H-T02 one oversized message remains intact without losing the neighbor on either side', async t => {
    // A user message is retained as plain text and a segment; together these exceed 16 MiB.
    const text = 'x'.repeat(8 * 1024 * 1024);
    const { pager } = await pageFixture(t, [row(1), row(2, text), row(3)].join('\n'));
    const latest = await pager.read();
    assert.deepEqual(latest.messages.map(m => m.id), ['m3']);
    const middle = await pager.read(latest.older);
    assert.equal(middle.messages.length, 1);
    assert.ok(middle.messages[0].text === text);
    const oldest = await pager.read(middle.older);
    assert.deepEqual(oldest.messages.map(m => m.id), ['m1']);
    assert.ok((await pager.read(oldest.newer)).messages[0].text === text);
    assert.deepEqual(await pager.read(middle.newer), latest);
});

/** Count actual positioned reads; reject whole-file shortcuts. The hook runs after snapshot stat. */
function observeReads(t: TestContext, file: string, hook?: () => Promise<void>) {
    const open = fs.open.bind(fs);
    const reads: { position: number; bytes: number }[] = [];
    let opened = 0, closed = 0;
    t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
        if (args[0] !== file) return open(...args);
        assert.equal(args[1], 'r');
        const handle = await open(...args);
        opened++;
        const read = handle.read.bind(handle), close = handle.close.bind(handle);
        handle.readFile = async () => { throw Error('Unexpected whole-file read'); };
        handle.close = async () => { await close(); closed++; };
        handle.read = (async (buffer: Buffer, offset: number, length: number, position: number) => {
            assert.ok(length <= 65536 && position >= 0);
            if (hook) { const once = hook; hook = undefined; await once(); }
            const result = await read(buffer, offset, length, position);
            reads.push({ position, bytes: result.bytesRead });
            return result;
        }) as typeof handle.read;
        return handle;
    });
    return { reads, bytes: () => reads.reduce((n, r) => n + r.bytes, 0), handles: () => [opened, closed] };
}

test('R05: split UTF-8 at the snapshot boundary and again at a 64 KiB block; finish without LF exactly once',async t=>{
    const base=row(0)+'\n',one=Buffer.from(row(1,'😀')),cut=one.indexOf(Buffer.from('😀'))+2;
    const {file,pager}=await pageFixture(t,base);
    await fs.appendFile(file,one.subarray(0,cut));
    const original=await pager.read(),tail=pager.additions!;
    assert.deepEqual(original.messages.map(m=>m.id),['m0']);
    assert.equal(tail.progress.complete,Buffer.byteLength(base));
    const two=Buffer.from(row(2,'x'.repeat(65535-one.length-1-Buffer.byteLength(row(2,'😀').split('😀')[0]))+'😀'));
    const firstChunk=Buffer.concat([one,Buffer.from('\n'),two]);assert.equal(firstChunk.lastIndexOf(Buffer.from('😀')),65535);
    await fs.appendFile(file,firstChunk.subarray(cut,65537));await pager.refresh();
    assert.equal(tail.progress.visible,1);assert.equal(tail.progress.complete,Buffer.byteLength(base)+one.length+1);
    await fs.appendFile(file,firstChunk.subarray(65537));await pager.refresh();
    assert.equal(tail.progress.visible,2);assert.equal(tail.progress.complete,tail.progress.observed);
    assert.ok(tail.progress.needsSeparator);await pager.refresh();assert.equal(tail.records.length,2);
    const extra='\r\n{bad\n'+hidden+'\n'+row(3)+'\n';await fs.appendFile(file,extra);await pager.refresh();
    assert.deepEqual(tail.records.filter(r=>r.visible).map(r=>r.visible),['m1','m2','m3']);
    const rows=await tail.project(tail.records.filter(r=>r.visible).map(r=>({id:r.visible!,role:r.role,records:[r]})),()=>true,16*1024*1024);
    assert.ok(rows[1].text?.endsWith('😀'));assert.equal(tail.progress.needsSeparator,false);
    assert.deepEqual(await pager.read(),original);
    assert.ok((await fs.readFile(file)).equals(Buffer.concat([Buffer.from(base),firstChunk,Buffer.from(extra)])));
});

test('R05: delayed tool result crosses the frozen EOF, matches the nearest call only, and cannot change page boundaries',async t=>{
    const call=(uuid:string,id:string)=>JSON.stringify({type:'assistant',uuid,message:{content:[{type:'tool_use',name:'Read',id}]}});
    const result=(id:string,failed=false)=>JSON.stringify({type:'user',message:{content:[{type:'tool_result',tool_use_id:id,is_error:failed}]}});
    const base=[call('old','same'),call('new','same'),call('none','missing'),...Array.from({length:98},(_,i)=>row(i))].join('\n');
    const {file,pager}=await pageFixture(t,base);const a=await pager.read();const b=await pager.read(1);
    assert.equal(a.messages[0].segments[0].tool?.status,'interrupted');
    const more=['',result('same',true),result('unrelated'),call('third','same'),result('same'),''].join('\n');
    await fs.appendFile(file,more);await pager.refresh();
    const newer=await pager.read(0);assert.deepEqual(newer.messages.map(r=>r.id),a.messages.map(r=>r.id));
    assert.equal(newer.messages[0].segments[0].tool?.status,'failed');assert.equal(newer.messages[1].segments[0].tool?.status,'interrupted');
    assert.deepEqual(await pager.read(1),b);assert.equal(b.messages[0].segments[0].tool?.status,'interrupted');
    const tail=pager.additions!,record=tail.records.find(r=>r.visible==='third')!;
    const [third]=await tail.project([{id:'third',role:'assistant',records:[record]}],()=>true,10000);
    assert.equal(third.segments[0].tool?.status,'success');assert.equal(tail.progress.visible,1);
    assert.equal(await fs.readFile(file,'utf8'),base+more);
});

test('R05: coalesce scans, then revisit one known old page at constant byte cost',async t=>{
    const lines=Array.from({length:1200},(_,i)=>row(i,'x'.repeat(2048))+'\n');
    const {file,pager}=await pageFixture(t,lines.join(''));const io=observeReads(t,file);
    const first=await pager.read(),second=await pager.read(1);const oldBytes=(await fs.stat(file)).size;
    const firstEnd=Buffer.byteLength(lines.slice(0,1100).join('')),secondStart=Buffer.byteLength(lines.slice(0,1000).join(''));
    const costs=[];let expected=lines.join('');
    for(const n of [1,166,1200]){
        const offset=Buffer.byteLength(expected),extra=Array.from({length:n},(_,i)=>row(i+offset,'z'.repeat(2048))+'\n').join('');
        expected+=extra;await fs.appendFile(file,extra);io.reads.length=0;
        const before=io.handles()[0];await Promise.all([pager.refresh(),pager.refresh(),pager.refresh()]);
        assert.equal(io.handles()[0]-before,1);assert.ok(io.reads.every(r=>r.position>=offset-4096));
        const append=Buffer.byteLength(extra),scan=io.bytes();assert.ok(scan<=append+8192);
        io.reads.length=0;assert.deepEqual(await pager.read(1),second);
        assert.ok(io.reads.every(r=>r.position>=secondStart && r.position+r.bytes<=firstEnd));
        assert.equal(io.bytes(),firstEnd-secondStart);costs.push({n,append,scan,recheck:scan-append,revisit:io.bytes()});
        assert.deepEqual(await pager.read(0),first);
    }
    const [opened,closed]=io.handles();assert.equal(opened,closed);assert.equal(await fs.readFile(file,'utf8'),expected);
    t.diagnostic('R05IO '+JSON.stringify({oldBytes,range:[secondStart,firstEnd],opened,closed,costs}));
});

for(const mode of ['replace','rewrite','shrink','sameSize','cancel'] as const)test(`R05: ${mode} during append cannot commit a foreign range`,async t=>{
    const data=row(0)+'\n'+row(1)+'\n';const {file,pager}=await pageFixture(t,data);await pager.read();
    const before=pager.additions!.progress;let current=true;
    if(mode==='sameSize'){
        await fs.writeFile(file,data.replace('m1','x1'));const date=new Date(Date.now()+3000);await fs.utimes(file,date,date);
    }else if(mode==='shrink')await fs.truncate(file,5);
    else if(mode==='rewrite')await fs.writeFile(file,data.replace('m1','x1')+row(2));
    else await fs.appendFile(file,row(2));
    const io=observeReads(t,file,async()=>{
        if(mode==='cancel')current=false;
        if(mode==='replace'){await fs.writeFile(file+'.next',data+row(2));await fs.rename(file+'.next',file);}
    });
    if(mode==='cancel')await pager.refresh(()=>current);else await assert.rejects(pager.refresh(),/history changed/i);
    assert.deepEqual(pager.additions!.progress,before);assert.equal(io.handles()[0],io.handles()[1]);
    if(mode==='cancel'){await pager.refresh();assert.equal(pager.additions!.progress.visible,1);}
});

test('H-T02 fixed EOF excludes a concurrent append, even when it completes an incomplete last line', async t => {
    const prefix = Array.from({ length: 201 }, (_, i) => row(i)).join('\n') + '\n';
    const data = prefix + row(201).slice(0, -2);
    const extra = row(201).slice(-2) + '\n' + row(202);
    const { file, pager } = await pageFixture(t, data);
    const stats = observeReads(t, file, () => fs.appendFile(file, extra));
    const newest = await pager.read();
    assert.equal(newest.messages.at(-1)?.id, 'm200');
    assert.ok(stats.reads.every(r => r.position + r.bytes <= Buffer.byteLength(data)));
    const older = await pager.read(newest.older);
    assert.equal(older.messages.at(-1)?.id, 'm100');
    assert.deepEqual(await pager.read(older.newer), newest);
    assert.equal((await new NativeHistoryPager(file).read()).messages.at(-1)?.id, 'm202');
    assert.deepEqual(stats.handles(), [4, 4]);
    assert.ok((await fs.readFile(file)).equals(Buffer.from(data + extra)));
});

test('H-T02 actual I/O tracks the requested range, not the full transcript or the already scanned tail', async t => {
    const rows = Array.from({ length: 1200 }, (_, i) => row(i, 'x'.repeat(2048)) + '\n');
    const { file, pager } = await pageFixture(t, rows.join(''));
    const stats = observeReads(t, file);
    const size = (await fs.stat(file)).size;
    const first = await pager.read();
    const firstBytes = stats.bytes();
    assert.ok(firstBytes < size / 8);
    const secondEnd = Buffer.byteLength(rows.slice(0, 1100).join(''));
    stats.reads.length = 0;
    const second = await pager.read(first.older);
    const secondBytes = stats.bytes();
    assert.ok(secondBytes < size / 8 && stats.reads.every(r => r.position + r.bytes <= secondEnd));
    for (let i = 2; i < 12; i++) await pager.read(i);
    stats.reads.length = 0;
    assert.deepEqual(await pager.read(1), second);
    const secondStart = Buffer.byteLength(rows.slice(0, 1000).join(''));
    assert.equal(stats.bytes(), secondEnd - secondStart);
    assert.ok(stats.reads.every(r => r.position >= secondStart && r.position + r.bytes <= secondEnd));
    assert.deepEqual(stats.handles(), [13, 13]);
    t.diagnostic(`H01 file=${size} firstRead=${firstBytes} olderRead=${secondBytes} revisitRead=${stats.bytes()} projected=${Buffer.byteLength(JSON.stringify(first.messages))}`);
});

test('H-T02 interrupted reads release the handle and leave the same frontier retryable', async t => {
    const { file, pager } = await pageFixture(t, Array.from({ length: 101 }, (_, i) => row(i)).join('\n'));
    const newest = await pager.read();
    const stats = observeReads(t, file, async () => { throw Error('fixture interrupted'); });
    const pending = pager.read(newest.older);
    await assert.rejects(pager.read(newest.older), /Invalid native history page/);
    await assert.rejects(pending, /fixture interrupted/);
    assert.deepEqual(stats.handles(), [1, 1]);
    assert.deepEqual((await pager.read(newest.older)).messages.map(m => m.id), ['m0']);
    assert.deepEqual(await pager.read(0), newest);
    assert.deepEqual(stats.handles(), [3, 3]);
});

test('H-T02 replacement during a read cannot commit a page from a retired file', async t => {
    const data = Array.from({ length: 101 }, (_, i) => row(i)).join('\n');
    const { file, pager } = await pageFixture(t, data);
    const newest = await pager.read();
    await fs.writeFile(`${file}.next`, data);
    const stats = observeReads(t, file, () => fs.rename(`${file}.next`, file));
    await assert.rejects(pager.read(newest.older), /history changed/);
    await assert.rejects(pager.read(), /history changed/);
    assert.deepEqual(stats.handles(), [1, 1]);
    assert.equal((await new NativeHistoryPager(file).read()).messages.length, 100);
});

test('H-T02 reject truncation and changed content masquerading as a pure append', async t => {
    const data = Array.from({ length: 101 }, (_, i) => row(i)).join('\n');
    const { file, pager } = await pageFixture(t, data);
    const newest = await pager.read();
    await fs.writeFile(file, data.replace('"m100"', '"x100"') + '\n' + row(101));
    await assert.rejects(pager.read(0), /page changed/);
    await fs.writeFile(file, row(1));
    await assert.rejects(pager.read(newest.older), /history changed/);
});
