/** Section 7.2 cross-module checks. Each case runs under the isolated R-series launcher. */
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {setTimeout:tick}=require('node:timers/promises');
const json=JSON.stringify;
const nav=key=>`[data-action="mainHistory/${key}"]`;
const action=key=>`[data-queue-action="${key}"]`;
const wait=async test=>{
    const end=Date.now()+5000;
    while(!test()){if(Date.now()>=end)assert.fail('cross deadline');await tick(10);}
};

/** Deliver recorded host frames in order; never auto-submit a Webview request. */
function bridge(f,p){
    let at=0;
    const drain=async()=>{
        while(at<f.frames.length){
            const rows=f.frames.slice(at);at+=rows.length;
            assert.ok(!/\.attachments[/\\]|historyManifest|attachmentBinding|detailIndex|detailRef/.test(json(rows)));
            await p.ev(`(${json(rows)}).forEach(h.send);h.paint()`);
        }
    };
    const request=async type=>{const m=await p.ev(`h.last(${json(type)})`);assert.ok(m);return m;};
    const start=async()=>{await f.start();await drain();};
    const discard=()=>{at=f.frames.length;};
    const finish=async(failed=false,i=0)=>{
        const owner=f.healing.getRecoveryAdapterIdentity(f.cli.adapter);
        const result='核对完成 '+(i+1)+'。'+'合成结果'.repeat(45);
        const rows=[{type:'assistant',message:{id:randomUUID(),stop_reason:failed?'tool_use':'end_turn',content:[{type:'text',text:failed?'progress-only':result}]}},
            {type:'result',uuid:randomUUID(),is_error:failed,result:failed?'':result}];
        const events=f.cli.adapter.parseOutput({source:'stdout',receivedAt:1,text:rows.map(x=>json(x)).join('\n')+'\n'});
        for(const event of events)await f.events.handleParsedCliEvent(event,'normal',owner);
    };
    return {drain,start,request,discard,finish};
}

async function race(f,p,queueFirst){
    const {writeBarrier}=require('../out/chatQueue/__tests__/controlledCli');
    const {drain,start,request}=bridge(f,p);
    let running=true,stops=0;
    f.route.routes.normal.process={isRunning:()=>running,getCwd:()=>f.cwd,stop:async()=>{running=false;stops++;}};
    await start();await f.submit('A');await drain();
    const source=f.healing.getRecoveryAdapterIdentity(f.cli.adapter),ids=await p.ev('h.stats().ids');
    const edit='.userMessageResendTextarea_07S1Yg';
    await p.point('.userMessageActionBtn_07S1Yg');
    await p.ev(`(()=>{const el=h.$('${edit}');el.value='edited';el.dispatchEvent(new Event('input',{bubbles:true}));
        el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
        el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:229,isComposing:true,bubbles:true}));
        el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));return h.paint()})()`);
    await p.verify(`!h.last('user/resend')`,'no IME resend');
    await p.point('.userMessageResendIcon_07S1Yg--send','double');const m=await request('user/resend');
    assert.equal(await p.ev(`h.sent.filter(r=>r.type==='user/resend').length`),1);
    const late=()=>f.events.handleParsedCliEvent({type:'done',turnFinished:true,turnResult:{isError:false}},'normal',source);
    if(queueFirst){
        const b=f.submit('B');await Promise.all([b,f.handle(m)]);await drain();
        assert.equal(f.snapshot().items[1]?.state,'waiting');assert.equal(f.cli.inputs.length,1);
        assert.equal(f.frames.findLast(r=>r.type==='user/resendResult').status,'rejected');
        assert.deepEqual(await p.ev('h.stats().ids'),ids);await p.verify(`h.$('${edit}').value==='edited'`,'retained');
        await p.shot('C01-queue-first');await late();await wait(()=>f.cli.inputs.length===2);
        const active=f.live.activeAssistantMessageId;await late();assert.ok(active && active===f.live.activeAssistantMessageId);
        await f.finish();assert.equal(stops,0);
    }else{
        const callback=writeBarrier();f.cli.plan({callback});const work=f.handle(m);
        try{
            await Promise.race([callback.entered,work.then(()=>assert.fail('missed resend barrier'))]);
            await f.submit('B');await f.handle(m);assert.ok(f.frames.some(v=>v.type==='queue/receipt' && !v.accepted));
            assert.equal(f.frames.filter(r=>r.type==='messages/truncate').length,0);
            await drain();await p.shot('C01-resend-first');
        }finally{callback.release();await work;}
        await drain();assert.equal(f.frames.findLast(r=>r.type==='user/resendResult').status,'confirmed');
        const active=f.live.activeAssistantMessageId;await late();assert.ok(active && active===f.live.activeAssistantMessageId);
        await f.events.handleParsedCliEvent({type:'done',turnFinished:true,turnResult:{isError:false}},'normal',f.healing.getRecoveryAdapterIdentity(f.cli.adapter));
        assert.equal(stops,1);
    }
    const cuts=f.frames.filter(m=>m.type==='messages/truncate').length;
    assert.equal(cuts,queueFirst?0:1);assert.equal(f.cli.inputs.length,2);
    assert.ok(f.cli.inputs[0].prompt==='A' && f.cli.inputs[1].prompt===(queueFirst?'B':'edited'));
    return {queueFirst,stops,cuts,imeWrites:0,lateWrites:0,duplicateWrites:0,second:queueFirst?'B':'resend'};
}

/** Drive one real batch through the parser, pausing only at the physical write boundaries. */
async function batch(f,io,attachments=false){
    const sources=[];
    for(let i=0;i<2 && attachments;i++){
        const file=path.join(f.cwd,i+'.txt');await fs.writeFile(file,'frozen-'+i,{flag:'wx'});
        sources.push({path:file,name:'same.txt'});
    }
    await f.submit('A',sources.slice(0,1));await f.submit('B',sources.slice(1));await f.submit('C');
    for(let i=0;i<3;i++){
        await wait(()=>f.cli.inputs.length===i+1 && f.snapshot().batch.rows[i].state==='running');
        assert.ok(f.cli.inputs[i].prompt.endsWith('ABC'[i]));
        if(sources[i])assert.deepEqual(f.cli.inputs[i].files,[Buffer.from('frozen-'+i).toString('base64')]);
        await io.finish(attachments && i===2,i);
        await wait(()=>f.snapshot().batch.rows[i].state===(attachments && i===2?'failed':'succeeded'));
    }
    await wait(()=>!f.admission.mainLease());await io.drain();
    assert.equal(f.snapshot().batch.completed,attachments?2:3);
    return f.snapshot();
}

async function returnToSession(f,p){
    const io=bridge(f,p);
    f.live.messages=await f.sessions.parseSessionJsonl(f.file(f.sid));await io.start();
    const a=await batch(f,io);
    // The peer in this fixture has no native writer. Publish all six turns and
    // reopen this selection so the pending older-page request has a real overlap.
    const suffix=f.live.messages.slice(-6).map(row=>({uuid:randomUUID(),sessionId:f.sid,type:row.role,
        timestamp:row.createdAt,message:{role:row.role,content:row.text || row.segments.map(s=>s.text||'').join('')}}));
    await fs.appendFile(f.file(f.sid),suffix.map(r=>json(r)).join('\n')+'\n');
    await f.handle({type:'session/resume',sessionId:f.sid});await io.drain();
    assert.deepEqual(f.snapshot().batch,a.batch);
    const epoch=f.live.remoteTargetEpoch,view=f.host.mainHistoryGeneration;
    const first=a.batch.rows[0];assert.ok(first.canReadDetail);
    // Hold the older-page reply before opening the modal; the background becomes inert.
    await p.key(nav('older'));const req=await io.request('mainHistory/older');await f.handle(req);
    const page=f.frames.findLast(m=>m.type==='mainHistory/page' && m.requestId===req.requestId);
    assert.ok(page && !page.error && page.messages.length>0);io.discard();
    await p.key(action('result'));const detail=await io.request('queue/result');
    assert.equal(detail.itemId,first.itemId);await f.handle(detail);
    const held=f.frames.findLast(m=>m.type==='queue/resultDetail');assert.ok(held?.detail);io.discard();
    await p.verify(`!!h.$('[data-role=task-history][open] [aria-busy=true]')`,'C02 pending result');
    const select=async sessionId=>{await f.handle({type:'session/resume',sessionId});await io.drain();assert.equal(f.live.sessionId,sessionId);};
    await select(f.other);assert.notEqual(a.queueId,f.snapshot().queueId);await f.submit('D');await f.finish();await io.drain();
    await select(f.sid);assert.equal(f.snapshot().queueId,a.queueId);assert.deepEqual(f.snapshot().batch,a.batch);
    assert.notEqual(f.live.remoteTargetEpoch,epoch);assert.notEqual(f.host.mainHistoryGeneration,view);
    const ids=await p.ev('h.stats().ids'),n=f.frames.length;
    await p.send(held);await p.send(page);await f.handle(detail);await f.handle(req);await io.drain();
    assert.ok(!f.frames.slice(n).some(m=>m.type==='queue/resultDetail' || m.requestId===req.requestId));
    assert.deepEqual(await p.ev('h.stats().ids'),ids);
    await p.verify(`h.$('.task-queue__count').textContent==='3/3' && !h.$('[data-role=task-history][open]') && !h.$('${action('copy-result')}')`,'C02 restored');
    await p.shot('C02-return');assert.equal(f.cli.inputs.length,4);
    const q=await f.queue.boundMainQueue();await q.pause();await f.submit('E');const waiting=f.snapshot();
    await select(f.other);await select(f.sid);
    assert.equal(f.snapshot().items[0].itemId,waiting.items[0].itemId);assert.equal(f.snapshot().paused,'manual');
    assert.equal(f.cli.inputs.length,4);
    return {completed:3,oldFramesIgnored:2,manualRetained:true,rotated:true,switchWrites:0};
}

/** Join native pages to the live tail while the first mounted ID stays in view. */
async function stream(f,p){
    const file=f.file(f.sid),rows=(await fs.readFile(file,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    const expected=rows.map(r=>r.uuid);
    // Read within the first row without deliberately crossing the 90 px auto-page edge.
    rows[700].message.content='检查首行位置。\n'.repeat(35);
    await fs.writeFile(file,rows.map(r=>json(r)).join('\n')+'\n');
    f.live.messages=await f.sessions.parseSessionJsonl(file);
    const io=bridge(f,p);let cursor=0,maxRows=0;
    const sync=async()=>{
        for(let k=0;k<12;k++){
            const fresh=await p.ev(`({end:h.sent.length,ms:h.sent.slice(${cursor}).filter(m=>m.type.startsWith('mainHistory/'))})`);
            cursor=fresh.end;
            if(!fresh.ms.length)break;
            for(const m of fresh.ms)await f.handle(m);
            await io.drain();
        }
        assert.ok(!f.host.history.proposal);
    };
    const check=async(lo,hi)=>{
        const s=await p.ev('h.stats()');assert.ok(s.same && s.fits && !s.errors && s.domPeak<=500 && s.cachePeak<=500);
        assert.deepEqual(s.ids,expected.slice(lo,hi));assert.deepEqual(s.ids,f.host.history.screen.ids);
    };
    const move=async direction=>{
        const count=await p.ev('h.pages().length');await p.key(nav(direction));await sync();
        assert.equal(await p.ev('h.pages().length'),count+1);
        const page=f.frames.findLast(m=>m.type==='mainHistory/page');
        assert.ok(page && !page.error && page.messages.length<=100);maxRows=Math.max(maxRows,page.messages.length);
        return page;
    };
    await io.start();await sync();await check(1100,1200);
    for(let i=0;i<4;i++)await move('older');await check(700,1200);
    await p.ev('h.list.scrollTop=140;h.paint().then(h.paint)');await sync();
    const anchor=await p.ev('h.anchor()');assert.equal(anchor.id,expected[700]);await p.shot('C04-first');
    const added=[];
    for(let i=1200;i<1366;i++){
        const id=randomUUID(),role=i%2?'assistant':'user';expected.push(id);
        added.push({type:role,sessionId:f.sid,uuid:id,timestamp:1000+i,message:{content:'合成测试'}});
        const row={id,role,createdAt:1000+i,segments:[{kind:'text',text:'合成测试'}],pending:i===1365};
        f.sessions.pushLiveChatMessage(row);await f.host.postMessage({type:'message/append',message:row});
    }
    await fs.appendFile(file,added.map(r=>json(r)).join('\n')+'\n');const source=await fs.readFile(file);
    await io.drain();await sync();await check(700,1200);
    f.live.activeAssistantMessageId=expected[1365];const at=f.frames.length;
    await f.sessions.appendAssistantSegments([{kind:'tool',id:'cross-todo',tool:{name:'TodoWrite',status:'success',input:{todos:[{content:'完成检查',status:'completed'}]}}}],false);
    await f.sessions.finishActiveAssistantMessage();f.host.flushPatchQueue();await io.drain();await sync();
    assert.equal(f.frames.slice(at).filter(m=>m.type==='message/append'||m.type==='message/patch').length,0);
    const after=await p.ev('h.anchor()'),drift=Math.abs(anchor.offset-after.offset);
    assert.ok(after.id===anchor.id && drift<=1);await check(700,1200);
    await p.verify(`h.$('${nav('latest')}').dataset.unseen==='true'`,'C04 unseen');await p.shot('C04-unseen');
    await p.ev('h.list.scrollTop=h.list.scrollHeight-h.list.clientHeight-120;h.paint()');await sync();
    const first=await move('newer');await check(800,1300);
    const second=await move('newer');await check(866,1366);
    assert.deepEqual(first.messages.concat(second.messages).map(m=>m.id),expected.slice(1200));
    await move('latest');await check(1266,1366);
    await p.verify(`h.bottom() && h.$('.claudeTodoTitle_07S1Yg').textContent.includes('1/1')`,'C04 todo');await p.shot('C04-latest');
    assert.ok(source.equals(await fs.readFile(file)));assert.equal(f.cli.inputs.length,0);
    return {anchorRetained:true,drift,maxRows,appended:166,restored:[first.messages.length,second.messages.length],todoCompleted:true,readWrites:0};
}

async function retainedResult(f,p){
    const io=bridge(f,p);await io.start();const snapshot=await batch(f,io,true);
    const [a,b,c]=snapshot.batch.rows;
    assert.ok(a.resultPreview!==b.resultPreview && c.state==='failed' && !c.resultPreview && !c.canReadDetail);
    const original=f.live.messages[0];assert.ok(original.privateAttachmentPrompt);
    for(let i=0;i<166;i++)f.sessions.pushLiveChatMessage({id:randomUUID(),role:'assistant',createdAt:i+1,segments:[{kind:'text',text:'合成测试'}]});
    await f.host.postMessage({type:'session/init',messages:f.live.messages,cliPath:'',replace:true});await io.drain();
    assert.ok(!f.live.messages.includes(original) && !(await p.ev('h.stats().ids')).includes(original.id));
    const q=await f.queue.boundMainQueue(),before=q.snapshot(),{ref}=q.resultReference(snapshot.batch.id,a.itemId);
    const file=path.join(f.cwd,'.LLSOAI','task-history',`${ref.completedAt}-${ref.executionId}.json`);
    const data=JSON.parse(await fs.readFile(file,'utf8'));
    assert.ok(data.task==='A' && data.result.startsWith(a.resultPreview) && data.attachments[0]==='same.txt');
    const open=async expected=>{
        const button=`li[data-item-id="${a.itemId}"] ${action('result')}`;
        if(await p.ev(`h.$('${action('toggle')}').getAttribute('aria-expanded')==='false'`))await p.key(action('toggle'));
        if(await p.ev(`!!h.$('[data-role=task-history][open]')`))await p.key('[data-history=close]');
        await p.key(button);const m=await io.request('queue/result');assert.equal(m.itemId,a.itemId);
        await f.handle(m);await io.drain();
        const reply=f.frames.findLast(r=>r.type==='queue/resultDetail' && r.requestId===m.requestId);
        assert.ok(reply && (expected?reply.detail?.result===data.result:reply.detail===null));
        if(!expected)await p.verify(`!h.$('${action('copy-result')}') && !document.body.innerText.includes('mismatch-marker')`,'summary only');
        await p.key(action(expected?'copy-result':'copy-summary'));
        const copy=await io.request('clipboard/write');assert.ok(copy.text===(expected?data.result:a.resultPreview));
        await p.send({type:'clipboard/result',requestId:copy.requestId,ok:true});
    };
    await open(true);await fs.writeFile(file,json({...data,result:a.resultPreview+'mismatch-marker'}));
    await open(false);await p.shot('C05-summary');assert.deepEqual(q.snapshot(),before);
    await f.sessions.flushPersistedChatSession();
    // Switching away releases the queue writer; closing the extension would
    // permanently fence all further requests in this host process.
    await f.handle({type:'session/resume',sessionId:f.other});await io.drain();
    assert.notEqual(f.snapshot().queueId,snapshot.queueId);
    await f.handle({type:'session/resume',sessionId:f.sid});await io.drain();
    assert.deepEqual(f.snapshot().batch,snapshot.batch);
    assert.notEqual(await f.queue.boundMainQueue(),q);
    await open(false);await p.shot('C05-reopened');assert.equal(f.cli.inputs.length,3);
    assert.equal((await f.queue.boundMainQueue()).version,before.queueVersion);
    return {evicted:true,copies:3,full:1,summary:2,failedNoResult:true,readWrites:0};
}

module.exports.run=(f,p,mode)=>{
    if(mode.startsWith('C01-'))return race(f,p,mode==='C01-queue');
    if(mode==='C02')return returnToSession(f,p);
    if(mode==='C04')return stream(f,p);
    if(mode==='C05')return retainedResult(f,p);
    assert.fail('unknown cross scenario');
};
