/** @file Synthetic dual-window, compatibility, privacy and serialized-size checks. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatMessage, ChatSegment } from '../../chat/protocol';
import { randomUUID } from 'node:crypto';
import { FILE_TOOL } from '../../fileAssistant/bridge';
import type { FileDisplay } from '../../fileAssistant/results';
import { indexFiles, fileDelivery } from '../fileRecords';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
import { rememberAssistantSource } from '../../chatRuntime/assistantSource';
import { FRAME_BYTES, RECORD_BYTES } from '../splitBudget';
import type { SplitSnapshot } from '../splitTranscript';
import type { RemoteImageRecord } from '../imageRecords';
installVscodeStub({values:{}});
const {selectTranscriptSlots, projectSplitSnapshot} = require('../splitTranscript') as typeof import('../splitTranscript');
const {visibleRecords} = require('../service') as typeof import('../service');
const markdown = (text: string, requestId = 'r'): ChatSegment => ({kind:'markdown', text, requestId});
const assistant = (id: string, segments: ChatSegment[], pending = false): ChatMessage =>
    ({role:'assistant', id, segments, pending, createdAt:1, remoteCommandId:'demo-command-0001'});
const user = (id: string, text = id): ChatMessage => ({role:'user', id, text, createdAt:1, segments:[]});
const call = (n: number, resultText?: string): ChatSegment => ({kind:'tool', id:`call${n}`, requestId:'r',
    tool:{name:'Read', status:'running', input:{file_path:`demo/${n}.ts`,command:'PRIVATE'}, ...(resultText === undefined ? {} : {resultText})}});
const calls = (n: number) => Array.from({length:n}, (_,i) => call(i+1, `T${i+1}`));
const prose = (n: number) => Array.from({length:n}, (_,i) => assistant(`C${i+1}`, [markdown(`C${i+1}`)]));
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
function snapshot(messages: ChatMessage[], secrets: string[] = [], generated?: Map<string, RemoteImageRecord>, envelope = {}) {
    const result = projectSplitSnapshot(selectTranscriptSlots(messages, secrets), secrets, generated, envelope);
    if ('error' in result) assert.fail(result.error);
    return result.snapshot;
}

/** Only emulate the controller's small read step. The old extension selects its own mixed window. */
function compatible(messages: ChatMessage[], secrets: string[] = [], generated?: Map<string, RemoteImageRecord>): SplitSnapshot {
    const snap = snapshot(messages, secrets, generated);
    const old = visibleRecords(messages, generated, secrets);
    const settled = snap.records.filter(row => !row.live);
    const rows = snap.legacyHead ? [snap.legacyHead, ...settled.slice(-19)] : settled.slice(-20);
    const projected = rows.map(({live,legacyId,...row}) => ({...row, id:legacyId ?? row.id}));
    for (const limit of [10,20]) assert.deepEqual(projected.slice(-limit), old.slice(-limit));
    assert.ok(snap.records.length <= 40 && bytes(snap) <= RECORD_BYTES);
    return snap;
}

test('D07: file rows settle at the witnessed tool before truncation, preserve aliases, usage, head, and live tail',()=>{
    const rows:FileDisplay[]=[],messages:ChatMessage[]=[];
    const signed='https://objects.example.org/test?fixture='+randomUUID();
    for(let i=0;i<24;i++) {
        const tool=call(i,signed);tool.tool!.name=FILE_TOOL;
        tool.requestUsage={context:{requestId:'r'+i,modelId:'fixture'},outputTokens:1} as any;tool.requestId='r'+i;
        const msg=assistant('a'+i,[tool]);messages.push(msg);
        rows.push({id:'file-result-'+randomUUID(),createdAt:100+i,messageId:msg.id,segmentId:tool.id!,requestId:tool.requestId,
            fileResult:{version:1,name:'测试.txt',size:34,mime:'text/plain',status:'ready',access:'signed',url:signed,expiresAt:Date.now()+600000}});
    }
    const files=indexFiles(rows);
    const compare=(history:ChatMessage[])=>{
        const mixed=visibleRecords(history,undefined,[],files);
        const result=projectSplitSnapshot(selectTranscriptSlots(history,[],undefined,files));
        if ('error' in result) assert.fail(result.error);
        const snap=result.snapshot, settled=snap.records.filter(r=>!r.live);
        const legacy=snap.legacyHead ? [snap.legacyHead,...settled.slice(-19)] : settled.slice(-20);
        for(const n of [10,20])assert.deepEqual(legacy.slice(-n).map(({legacyId,...r})=>({...r,id:legacyId??r.id})),mixed.slice(-n));
        assert.ok(mixed.length<=20 && snap.records.length<=40 && bytes(snap)<=RECORD_BYTES);
        assert.ok(!JSON.stringify([mixed,snap]).includes(signed));
        assert.ok(snap.records.filter(r=>r.fileResult).every(r=>!r.usage && !r.live && !r.toolName && !r.commandId && !r.legacyId));
        return {mixed,snap};
    };
    const full=compare(messages);
    assert.equal(full.mixed.length,20);assert.equal(full.snap.records.length,40);
    assert.equal(full.snap.records.filter(r=>r.role==='tool').length,20);
    assert.deepEqual(fileDelivery(rows,{records:full.mixed}).ids,rows.slice(-10).map(r=>r.id));
    assert.equal(fileDelivery(rows,full.snap).links.length,20);
    assert.ok(full.mixed.at(-2)?.usage && !full.mixed.at(-2)?.toolResult);
    const last=messages.at(-1)!;last.pending=true;last.segments.push(markdown('streaming','r23'));
    const live=compare(messages).snap;
    assert.ok(live.records.at(-1)?.live);assert.equal(live.records.at(-2)?.id,rows.at(-1)!.id);
    assert.equal(live.records.at(-2)?.createdAt,123);assert.equal(live.records.length,40);
    const history=[messages[0],...prose(20)];history.at(-1)!.pending=true;
    const boundary=compare(history).snap;assert.equal(boundary.legacyHead?.id,rows[0].id);
    assert.equal(fileDelivery(rows,boundary).links.length,1);
    const forged=assistant('forged',[markdown(JSON.stringify({fileResult:{status:'ready'}}))]);
    assert.ok(visibleRecords([forged],undefined,[],files).every(r=>!r.fileResult));
    assert.equal(indexFiles(rows,['objects.example.org']).size,0);
    const pub:FileDisplay={...rows[0],fileResult:{...rows[0].fileResult,access:'public',expiresAt:null,url:'https://objects.example.org/'.padEnd(4096,'x')}};
    const projected=visibleRecords([messages[0]],undefined,[],indexFiles([pub]));
    assert.equal(projected.at(-1)?.fileResult?.url?.length,4096);assert.equal(fileDelivery([pub],{records:projected}).links.length,0);
    pub.fileResult.url+='x';assert.equal(indexFiles([pub]).size,0);
    pub.fileResult.url=signed;assert.equal(indexFiles([pub]).size,0);
});

test('live explanations, two calls, status patches and finalization keep their original IDs', () => {
    const a = assistant('a', [], true), messages = [user('U'), a];
    assert.deepEqual(compatible([]), {recordsVersion:1,records:[]});
    a.segments.push(markdown('A'));
    const first = compatible(messages).records[1];
    assert.ok(first.live && first.id !== a.id && !first.legacyId);
    for (const chunk of [' one',' two']) {
        a.segments[0].text += chunk;
        assert.equal(compatible(messages).records[1].id, first.id);
    }
    a.segments.push(call(1,'one'), markdown('B'));
    const before = compatible(messages).records;
    assert.equal(before[1].id, first.id); assert.equal(before[1].live, undefined);
    assert.equal(before[3].live, true);
    a.segments.push(call(2), {...call(1),tool:{name:'Read',status:'failed'}}, markdown('F'));
    const after = compatible(messages).records;
    assert.deepEqual(after.map(r => r.toolName || r.text), ['U','A one two','Read','B','Read','F']);
    assert.deepEqual(after.slice(0,4).map(r=>r.id),before.map(r=>r.id));
    assert.equal(after[2].toolResult,'one'); assert.equal(after[2].toolStatus,'failed');
    assert.equal(after[4].toolResult, undefined); assert.equal(after[5].live, true);
    a.pending = false;
    const last = compatible(messages).records;
    assert.deepEqual(last.map(r=>r.id),after.map(r=>r.id)); assert.ok(last.every(r=>!r.live));
    assert.doesNotMatch(JSON.stringify(last), /PRIVATE|call1|sourceText/);
});

test('dialogue timestamps follow first visible text across tools, patches, settlement and reload', t => {
    const a = assistant('a', [], true), messages = [user('u'), a];
    const accept = (s: ChatSegment, index = a.segments.length) => {
        rememberAssistantSource(a, s, index); a.segments[index] = s;
    };
    t.mock.timers.enable({apis:['Date'], now:1700000000000});
    accept({...markdown('intermediate'), id:'first'});
    t.mock.timers.tick(2000);
    accept({...markdown('intermediate continued'), id:'first'}, 0);
    accept(call(1));
    t.mock.timers.tick(3000);
    accept({kind:'code', language:'js', text:'const n=1', requestId:'r'});
    accept(markdown('\n'));
    t.mock.timers.tick(1000);
    accept(markdown('answer'));
    const live = compatible(messages).records;
    assert.deepEqual(live.map(row=>row.createdAt), [1,1700000000000,1,1700000006000]);
    assert.equal(live.at(-1)?.live, true);
    t.mock.timers.tick(60000);
    accept(markdown('continued')); a.pending = false;
    const restored = compatible(JSON.parse(JSON.stringify(messages))).records;
    assert.deepEqual(restored.map(r=>[r.id,r.createdAt]),live.map(r=>[r.id,r.createdAt]));
    assert.ok(restored.every(r=>!('firstTextAt' in r)));
    assert.equal(snapshot([assistant('old',[markdown('saved')])]).records[0].createdAt,1);
});

test('displaced dialogue, mixed windows, tool-only windows and finalized aliases match legacy 10/20', () => {
    const prior = assistant('prior', calls(30));
    const messages = [prior, ...prose(21)];
    messages[21].pending = true;
    const pending = compatible(messages);
    assert.equal(pending.legacyHead?.legacyId,'C1'); assert.equal(pending.records.length,40);
    assert.equal(pending.records[0].toolResult,'T11'); assert.equal(pending.records[20].text,'C2');
    messages[21].pending = false;
    const done = compatible(messages);
    assert.equal(done.legacyHead,undefined); assert.equal(done.records[39].legacyId,'C21');
    assert.deepEqual(done.records.map(r=>r.id),pending.records.map(r=>r.id));
    const tail = compatible([...prose(25),prior]);
    assert.deepEqual(tail.records.slice(0,20).map(r=>r.text), prose(25).slice(-20).map(m=>m.id));
    assert.deepEqual(tail.records.slice(-3).map(r=>r.toolResult), ['T28','T29','T30']);
    for (let n = 0; n <= 21; n++) {
        const m = [...prose(23), prior, ...prose(n).map(m=>({...m,id:'after-'+m.id})), assistant('end',[markdown('now')],true)];
        assert.equal(!!compatible(m).legacyHead, n >= 20);
    }
});

test('one owner, 120 same-name calls: skip retired outputs, inputs, patches and out-of-window history', () => {
    const tools = calls(120);
    const retired = () => assert.fail('retired input or output read');
    const patch = call(1);
    for (const s of [...tools.slice(0,100), patch]) {
        for (const key of ['resultText','input']) Object.defineProperty(s.tool!,key,{get:retired});
    }
    const segments = [markdown('before'), ...tools.slice(0,80), markdown('between'), ...tools.slice(80), patch];
    const a = assistant('owner',segments,true);
    const before = compatible([a]).records;
    assert.deepEqual(before.slice(0,2).map(r=>r.text), ['before','between']);
    assert.equal(before.length,22); assert.equal(before[2].toolResult,'T101');
    a.segments.push(call(103,'changed'), markdown('final'));
    const after = compatible([a]).records;
    assert.deepEqual(after.slice(0,-1).map(r=>r.id),before.map(r=>r.id));
    assert.equal(after[4].toolResult,'changed'); assert.equal(after[22].live,true);
    const history: ChatMessage = {...user('retired'), get role() {return retired();}};
    assert.equal(snapshot([history,...prose(25),a]).records.length,40);
    const sameRequest = assistant('other',[call(103,'other')]);
    const both = compatible([a, user('next'), sameRequest]).records;
    assert.equal(both.filter(r=>r.live).length,0); assert.equal(both.filter(r=>r.toolResult==='changed').length,1);
    assert.equal(both[both.length-1].toolResult,'other');
});

test('source marks survive replacement; selected status-only patches retain their previous real result', () => {
    const m = assistant('x',[],true);
    const accept = (s: ChatSegment, index = m.segments.length) => {
        rememberAssistantSource(m,s,index); m.segments[index] = s;
    };
    accept(markdown('first')); accept({...call(1),id:undefined}); accept(call(2,'retained'));
    const before = snapshot([m]).records;
    accept(markdown('second'),0);
    for (const status of ['running','failed'] as const) accept({...call(2),tool:{name:'Read',status}},2);
    m.segments.unshift({kind:'usage'});
    const next = snapshot([m]).records;
    assert.deepEqual(next.map(r=>r.id),before.map(r=>r.id));
    assert.equal(next[2].toolResult,'retained'); assert.equal(next[2].toolStatus,'failed');
    assert.deepEqual(next[2].toolPaths,['demo/2.ts']);
    accept(call(2,'new'),3); assert.equal(snapshot([m]).records[2].toolResult,'new');
    assert.equal(JSON.stringify(m).includes('retained'),false);
});

test('late usage binding cannot rename an accepted segment or transfer a result to a different owner', () => {
    const a = assistant('one',[],true);
    const b = assistant('two',[],true);
    const prose = {kind:'markdown' as const,id:'s1',text:'now',requestId:undefined as string|undefined};
    const tool = {...call(1,'previous'),requestId:undefined as string|undefined};
    for (const part of [tool,prose]) { rememberAssistantSource(a,part); a.segments.push(part); }
    const before = snapshot([a]).records;
    tool.requestId = 'late'; prose.requestId = 'late';
    const replacement: ChatSegment = {...call(1),requestId:'late',tool:{name:'Read',status:'success'}};
    rememberAssistantSource(a,replacement,0); a.segments[0] = replacement;
    rememberAssistantSource(b,replacement); b.segments.push(replacement);
    const next = snapshot([a,{...user('draft'),pending:true}]).records;
    assert.deepEqual(next.map(r=>r.id),before.map(r=>r.id)); assert.ok(next[1].live);
    assert.equal(next[0].toolResult,'previous'); assert.equal(snapshot([b]).records[0].toolResult,undefined);
});

test('stable segment IDs, request boundaries, tables and final-only code use their original identities', () => {
    const a = assistant('stable',[{kind:'code',requestId:'r',language:'ts',text:'let n = 1'},
        {...markdown('| a |\n| --- |\n'),id:'private-id'}, markdown('| b |')],true);
    const initial = compatible([a]).records[0];
    assert.equal(initial.text,'| a |\n| --- |\n| b |'); assert.equal(initial.live,true);
    a.segments.unshift({kind:'error',text:'PRIVATE'});
    assert.equal(compatible([a]).records[0].id,initial.id);
    a.pending = false;
    const done = compatible([a]).records[0];
    assert.match(done.text,/^```ts\nlet n = 1\n```\n\| a/);
    assert.equal(done.id,initial.id); assert.equal(done.legacyId,'stable');
    const code = assistant('only',[{kind:'code',language:'md',text:'```js\n```'}],true);
    assert.equal(compatible([code]).records.length,0); code.pending=false;
    assert.match(compatible([code]).records[0].text,/^````md/);
    const runs = assistant('runs',[markdown('same','a'),markdown('same','b')],true);
    const two = compatible([runs]).records;
    assert.equal(two.length,2); assert.notEqual(two[0].id,two[1].id); assert.equal(two[0].legacyId,runs.id);
    runs.pending=false;
    assert.deepEqual(compatible([runs]).records.map(r=>r.id),two.map(r=>r.id));
});

test('usage stays on the old visible call until finalization and never doubles or carries internal metadata', () => {
    const summary = {context:{requestId:'r', modelId:'fixture-model',providerId:'PRIVATE'},inputTokens:0,
        outputTokens:7,cacheHitRate:50,cacheReadInputTokens:-1} as NonNullable<ChatSegment['requestUsage']>;
    const a = assistant('one',[{...call(1),requestUsage:summary},markdown('live')],true);
    const measured = compatible([a]).records;
    assert.deepEqual(measured.map(r=>r.usage),[{modelId:'fixture-model',inputTokens:0,outputTokens:7,cacheHitRate:50},undefined]);
    assert.ok(compatible([a],['fixture-model']).records.every(r=>!r.usage));
    a.pending=false;
    assert.deepEqual(compatible([a]).records.map(r=>r.usage),[undefined,measured[0].usage]);
    const other = assistant('two',[{...markdown('ok'),requestUsage:summary},{...markdown('new','other'),requestUsage:summary}],true);
    assert.equal(compatible([a,other]).records.filter(r=>r.usage).length,1);
    const pure = assistant('live',[{...markdown('ok'),requestUsage:summary}],true);
    assert.deepEqual(compatible([pure]).records[0].usage, measured[0].usage);
});

test('select generated images outside the last 20 messages and on the old-only boundary, never the instruction', () => {
    const uuid = '00000000-0000-0000-0000-000000000000';
    const url = 'https://example.invalid/sample.png';
    const envelope = '[image-generation-result]\n' + JSON.stringify({scopeId:'b'.repeat(64), taskId:`20261219T110000000Z_${uuid}`,
        status:'succeeded',operation:'generate',size:'1024x1024',model:'demo',instruction:'PRIVATE',
        images:[{url,mimeType:'image/png',bytes:48,path:`.LLSOAI/openapi-image-generation/images/${uuid}.png`}]});
    const image = {...user('pic',envelope),segments:[{kind:'text' as const,text:'done'}]};
    const messages = [image, ...Array.from({length:30}, (_,i)=>assistant('tools'+i,[call(i)]))];
    const sources = selectTranscriptSlots(messages).imageSources;
    assert.equal(sources.length,1); assert.equal(sources[0],image);
    const initial = compatible(messages).records[0];
    assert.equal(initial.text,'done'); assert.deepEqual(initial.images,[{src:url,mimeType:'image/png'}]);
    const replacement = new Map([['pic',{text:'uploaded',images:[{src:'data:image/png;base64,PRIVATE',mimeType:'image/png'},
        {src:'/workspace/api/v1/computers/pc/images/'+'a'.repeat(64)+'?chatArea=main',mimeType:'image/png'}]}]]);
    const next = compatible(messages,[],replacement).records[0];
    assert.equal(next.id,initial.id); assert.equal(next.images?.length,1);
    assert.doesNotMatch(JSON.stringify(next), /PRIVATE|data:|instruction|LLSOAI/);
    const boundary = [image,...prose(19),assistant('live',[markdown('now')],true)];
    assert.equal(selectTranscriptSlots(boundary).imageSources[0],image);
    assert.deepEqual(compatible(boundary).legacyHead,initial);
    boundary[20].pending=false;
    const retired = selectTranscriptSlots(boundary,[],()=>assert.fail('retired image parsed'));
    assert.deepEqual(retired.imageSources,[]);
    const malformed = user('bad','[image-generation-result]\nPRIVATE');
    const only = snapshot([...prose(20),malformed, {...user('draft'),pending:true},user('empty','')]);
    assert.equal(only.records.length,20); assert.equal(only.records[0].text,'C1');
    assert.doesNotMatch(JSON.stringify(only),/PRIVATE|image-generation-result|draft/);
});

test('all parsed prefixes, including parser line splits and URI/JSON forms, stay private before clipping', () => {
    const key = 'Z9fixture/secret+"never';
    for (const form of [key, encodeURIComponent(key),JSON.stringify(key).slice(1,-1)]) {
        const a = assistant('owner',[markdown('public ' + form[0])],true);
        for (let n=1; n<=form.length; n++) {
            a.segments = [markdown('public '+form.slice(0,Math.min(n,5))), ...n>5 ? [markdown(form.slice(5,n))] : []];
            const row = snapshot([a],[key]).records[0];
            assert.equal(row.text,n === form.length ? 'public [REDACTED]' : 'public ');
        }
        a.pending=false;
        assert.equal(snapshot([a],[key]).records[0].text,'public [REDACTED]');
        const cut = assistant('cut',[markdown('中'.repeat(15996)+form),markdown('more')],true);
        const clipped = snapshot([cut],[key]).records[0];
        assert.ok(clipped.truncated && !clipped.text.includes('Z9'));
    }
    const live = assistant('held',[markdown(key.slice(0,8))],true);
    const hidden = snapshot([...prose(20), live],[key]);
    assert.ok(!hidden.legacyHead && hidden.records.length===20 && hidden.records.every(r=>!r.live));
    live.pending = false;
    assert.equal(snapshot([live],[key]).records[0].text,'[REDACTED]');
    live.pending = true;
    live.segments.push(markdown(' independent'));
    assert.ok(snapshot([live],[key]).records[0].live);
    const signed = 'https://' + 'private.invalid/demo?' + 'X-Amz-' + 'Signature=' + 'PRIVATE';
    for (const value of [signed,encodeURIComponent(signed),'data:image/png;base64,PRIVATE']) {
        const a = assistant('url',[],true);
        for (let i=1; i<=value.length; i++) {
            a.segments.push(markdown(i===1 ? 'safe '+value[0] : value[i-1]));
            const snap = snapshot([a]);
            assert.doesNotMatch(snap.records[0].text.replace(/\s/g,''),/private\.invalid|PRIVATE|base64,/);
        }
        a.pending = false;
        assert.doesNotMatch(snapshot([a]).records[0].text.replace(/\s/g,''),/private\.invalid|PRIVATE|base64,/);
    }
});

test('hidden and private metadata stay out; a stopped answer keeps only its already-public prose', t => {
    const runtime = require('../../runtime') as typeof import('../../runtime');
    const root = '/fixture/storage';
    runtime.setExtensionContext({storageUri:{fsPath:root}} as never);
    t.after(()=>runtime.setExtensionContext(undefined));
    const local = `${root}/chat-queues/${'c'.repeat(64)}.attachments/00000000-0000-0000-0000-000000000000.md`;
    const attachment = {...user('attachment','@'+local),privateAttachmentPrompt:true as const};
    const a = assistant('a',[{kind:'code',text:'PRIVATE'}, {kind:'tool',tool:{name:'Agent',status:'success',resultText:'PRIVATE'}},
        {...markdown('PRIVATE'),thinking:{text:'PRIVATE',complete:true}},markdown('> 💭 PRIVATE'),
        {kind:'permission',text:'PRIVATE'}, {kind:'fileRef',filePath:local},
        {kind:'tool',tool:{name:'Read',input:{file_path:local,command:'PRIVATE'},resultText:local,status:'failed',detail:'PRIVATE'}},
        markdown('safe'),{kind:'error',text:'PRIVATE'}],true);
    for (const pending of [true,false]) {
        a.pending=pending;
        const rows = snapshot([attachment,a]).records;
        assert.deepEqual(rows.map(r=>r.text),['〔附件〕','','safe']);
        assert.equal(!!rows[2].live,pending); assert.equal(rows[1].toolStatus,'failed');
        assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|attachments|fixture\/storage|success/);
    }
});

test('serialized UTF-8 and full frame budgets include legacyHead, escape costs and immutable image references', () => {
    const long = '中🟢"\\\t'.repeat(2450);
    const tools = calls(20);
    for (const s of tools) {
        s.tool!.resultText = long;
        s.tool!.input = {paths:Array.from({length:8},(_,i)=>i+'文'.repeat(960))};
    }
    const messages = [assistant('tools',tools), ...Array.from({length:19},(_,i)=>user('u'+i,long)),
        user('image'),assistant('last',[markdown(long)],true)];
    const images = Array.from({length:16},(_,i)=>({src:`https://example.invalid/${i}/${'a'.repeat(7600)}`,mimeType:'image/png'}));
    const captured = structuredClone(messages);
    const route = {type:'records.snapshot',seq:9007199254740991,workspacePath:'文'.repeat(11000),targetVersion:20};
    const slots = selectTranscriptSlots(messages,[],m=>m.id === 'image' ? {text:'image',images} : undefined);
    const project = () => projectSplitSnapshot(slots,[],new Map(),route);
    const result = project();
    if ('error' in result) assert.fail(result.error);
    const snap = result.snapshot;
    assert.ok(snap.legacyHead?.truncated && snap.records.length===40);
    assert.ok(bytes(snap)<=RECORD_BYTES && bytes({...route,...snap})<=FRAME_BYTES);
    for (const r of snap.records) {
        if (r.role==='tool') {
            assert.equal(r.toolStatus,'running'); assert.ok(r.truncated && !r.toolPaths?.length);
        } else assert.ok(r.text.length>0 && r.text.length<=16000);
        assert.doesNotMatch(r.text+(r.toolResult || ''),/[\ud800-\udbff]$/);
    }
    assert.equal(snap.records[39].text,long); assert.equal(snap.records[39].live,true);
    assert.deepEqual(messages,captured); assert.equal(images.length,16);
    assert.deepEqual(project(),result);
    assert.deepEqual(projectSplitSnapshot(slots,[],new Map(),{path:'x'.repeat(FRAME_BYTES)}),{error:'over_budget'});
});

test('prefer old results over paths or prose; never send ambiguous or overlong record identities', () => {
    const tools = calls(20);
    for (const s of tools) s.tool!.resultText='中'.repeat(5500);
    const rows = snapshot([user('question'), assistant('a',[...tools,markdown('answer')])]).records;
    assert.equal(rows[1].truncated,true); assert.equal(rows[20].truncated,false);
    assert.ok(rows.slice(1,-1).every(r=>r.toolPaths?.length===1));
    assert.equal(rows[0].truncated,false); assert.equal(rows[21].truncated,false);
    for (const messages of [[user('a'),user('a')],[user('a'),assistant('a',[markdown('b')])],[user('中'.repeat(43))]]) {
        assert.deepEqual(projectSplitSnapshot(selectTranscriptSlots(messages)),{error:'invalid_shape'});
    }
});
