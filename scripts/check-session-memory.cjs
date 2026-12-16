/** @file Offline large-conversation regression. Run with node --max-old-space-size=192 after compile. */
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const {randomUUID, createHash} = require('node:crypto');
const {EditorConversationStore} = require('../out/editorChat/store');
const {ConversationWindow} = require('../out/editorChat/conversationWindow');
const {interruptHistory} = require('../out/editorChat/pagedHistory');
const MiB = 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

/** Build independent records one at a time, including a large tool result, escaped JSON, and multibyte text. */
function record(n) {
    const size = n === 322 ? 11 * MiB : 398000;
    const resultText = '值😀\\"[]},'.repeat(10) + 'x'.repeat(size);
    return {id:`m${n}`, role:'assistant', createdAt:n, segments:[
        {kind:'tool', id:`t${n}`, tool:{name:'Bash', status:'success', resultText, input:{args:['a', {s:'}],["messages":['}]}}},
        {kind:'markdown',text:`answer ${n}`} ]};
}

/** Exercise the shipping APIs on a temporary v1 file; never copy a user's history or call a real CLI. */
async function main(){
    const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'editor-memory-'));
    const id=randomUUID(), store=new EditorConversationStore(cwd,id);
    const expected=[];
    try {
        await store.acquire();
        const dir=await store.resolveDirectory(), file=path.join(dir,'meta.json');
        const settings={normalModel:'p/m', taskFlowModel:'', compactionModel:'', reasoningEffort:'auto',permissionMode:'default',subagentsEnabled:false,autoCompactEnabled:false,codePreviewEnabled:false,cacheTtl:'default'};
        const header={version:1,conversationId:id,cwd,settings,createdAt:1,updatedAt:1,revision:1,title:'私有 fixture'};
        const handle=await fs.open(file,'wx',0o600);
        try {
            await handle.writeFile(JSON.stringify(header).slice(0,-1)+',"messages":[');
            for(let n=0;n<707;n++){
                const raw=JSON.stringify(record(n));expected.push(hash(raw));
                await handle.writeFile((n?',':'')+raw);
            }
            await handle.writeFile('],"lastRunState":"running"}');
        }finally{await handle.close();}
        const originalBytes=(await fs.stat(file)).size;
        const start=performance.now();
        const listed=await EditorConversationStore.list(cwd);
        assert.equal(listed[0].conversation?.messages.length,0);
        const data=await store.load();
        assert.equal(data.messages.length,707);
        const resident=data.messages.filter(m=>m.segments.length).length;
        assert.ok(resident<=160);
        assert.equal(hash(JSON.stringify((await store.page([data.messages[0]]))[0])),expected[0]);
        assert.equal((await fs.stat(file)).size,originalBytes);
        const opened=performance.now();
        interruptHistory(data.messages);data.lastRunState='interrupted';data.revision++;
        await store.save(data);
        const converted=performance.now(), compactBytes=(await fs.stat(file)).size;
        assert.ok(compactBytes<18*MiB);
        const pagesBefore=await fs.readdir(path.join(dir,'history-bodies'));
        for(let i=0;i<5;i++){ data.revision++;data.updatedAt++;await store.save(data); }
        const checkpoints=performance.now();
        assert.deepEqual(await fs.readdir(path.join(dir,'history-bodies')),pagesBefore);
        const reopened=await store.load();assert.equal(reopened.revision,data.revision);
        const view=new ConversationWindow();let rows=view.latest(reopened.messages), last=707, count=0;
        for(;;){
            const page=await store.page(rows);
            last-=page.length;count++;
            assert.ok(page.length>0 && page.length<=80);
            for(const [i,msg] of page.entries())assert.equal(hash(JSON.stringify(msg)),expected[last+i]);
            if(!view.state(reopened.messages).older)break;
            rows=view.older(reopened.messages);
        }
        assert.equal(last,0);
        await store.archive(reopened);
        const names=await fs.readdir(path.join(dir,'archive'));
        assert.equal(names.length,1);
        assert.ok((await fs.stat(path.join(dir,'archive',names[0]))).size>=originalBytes-100);
        const mib=n=>Math.round(n/MiB*10)/10;
        console.log(JSON.stringify({originalMiB:mib(originalBytes),checkpointMiB:mib(compactBytes),resident,verifiedMessages:707,pages:count,immutableBodies:pagesBefore.length,openMs:Math.round(opened-start),firstSaveMs:Math.round(converted-opened),avgSaveMs:Math.round((checkpoints-converted)/5),peakRssMiB:mib(process.resourceUsage().maxRSS*1024)}));
    } finally {
        await store.release();await fs.rm(cwd,{recursive:true,force:true});
    }
}
main().catch(error=>{console.error(error.stack?.slice(0,650));process.exitCode=1;});
