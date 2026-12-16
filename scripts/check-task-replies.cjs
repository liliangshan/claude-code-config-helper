/** @file R07: desktop result projections using real stream-json events and controlled stdin. */
'use strict';
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {setTimeout:tick} = require('node:timers/promises');
const path = require('node:path');
const {openQueuePage,applyTheme} = require('./check-main-task-queue.cjs');
const {owner} = require('./check-submission-recovery.cjs');
const assistant=(text,stop_reason)=>({type:'assistant',message:{id:randomUUID(),role:'assistant',stop_reason,content:[{type:'text',text}]}});
const end=(fields={})=>({type:'result',uuid:randomUUID(),...fields});
const progress='正在检查合成样本。', explanation='缺少指定文件，未能完成检查。', answer='合成样本检查完成。';
const diagnostic='diagnostic-only';
const tool=()=>({type:'assistant',message:{id:randomUUID(),stop_reason:'tool_use',content:[{type:'tool_use',id:randomUUID(),name:'Read',input:{file_path:'fixture.txt'}}]}});
const scenarios=[
    ['display','failed',[assistant(progress),end({is_error:true,result:diagnostic})],'',[progress]],
    ['empty','failed',[assistant(progress),end({is_error:true})],'',[progress]],
    ['dedup','failed',[assistant(progress),end({is_error:true,result:progress})],'',[progress]],
    ['usage','failed',[assistant(progress),end({subtype:'error_max_turns',usage:{input_tokens:3,output_tokens:2}})],'',[progress]],
    ['explanation','failed',[assistant(progress),tool(),assistant(explanation,'end_turn'),end({is_error:true,result:diagnostic})],explanation,[progress]],
    ['diagnostic','succeeded',[assistant(answer),{type:'diagnostic',text:diagnostic+'\n'},end({is_error:false,result:answer})],answer,[]],
    ['fallback','succeeded',[assistant(progress),end({is_error:false,result:answer})],answer,[progress]],
    ['cancel','cancelled',[assistant(progress)],'',[progress]],
    ['continuation','failed',[assistant(progress),end({is_error:false,result:progress})],'',[progress]],
    ['delayed','succeeded',[assistant(progress),end()],answer,[progress]],
    ['unwritten','failed',[],'',[]]
];

async function until(condition){
    const limit=Date.now()+5500;
    while(!condition()){if(Date.now()>limit)assert.fail('R07 deadline');await tick(12);}
}

async function check(f,area,width,browser){
    const {p,send,panel,errors}=await openQueuePage(browser,area==='main'?'sidebar-chat':area+'-chat',width);
    p.setDefaultTimeout(3000);await applyTheme(p,'dark');
    const {readHistory}=require('../out/chatQueue/history');
    const {QueueStore}=require('../out/chatQueue/store');
    const {adapter,inputs}=f.cli;
    const parse=rows=>adapter.parseOutput({source:'stdout',receivedAt:1,text:rows.map(v=>JSON.stringify(v)).join('\n')+'\n'});
    const deliver=event=>area==='main'?f.events.handleParsedCliEvent(event,'normal',f.healing.getRecoveryAdapterIdentity(adapter)):f.runtime.onEvent(event);
    const command=m=>f.handle(area==='main'?{...m,viewGeneration:f.host.mainHistoryGeneration}:m);
    let cursor=0;
    const drain=async()=>{
        while(cursor<f.frames.length){
            const m=f.frames[cursor++];
            if(f.runtime && m.viewGeneration && m.viewGeneration!==f.runtime.viewEpochs.get(f.view))continue;
            await send(m);
        }
    };
    const get=type=>p.evaluate(type=>{const i=window.requests.findIndex(m=>m.type===type);return i<0?null:window.requests.splice(i,1)[0];},type);
    const shot=async state=>{if(process.env.HISTORY_SHOTS)await p.screenshot({path:path.join(process.env.HISTORY_SHOTS,`R07-${area}-${width}-dark-zh-cn-${state}.png`),animations:'disabled'});};
    let copies=0;
    const copy=async(button,expected)=>{
        await button.click();const req=await get('clipboard/write');assert.ok(req && req.text===expected);
        await send({type:'clipboard/result',ok:true,requestId:req.requestId});copies++;
    };
    await f.start();await drain();await send({type:'i18n/update',language:'zh-cn'});
    const q=await f.read(), queueId=q.id, disk=new QueueStore(f.storage,queueId);
    const observations=[];
    for(const [mode,status,rows,expected,replies] of scenarios){
        // End the previous synthetic recovery context separately from queue resume.
        // No test clicks Retry or sends a failed task a second time.
        if(observations.length){
            const recovery=f.runtime?.recovery ?? f.healing.requestRecoveryController;
            if(recovery.hasPendingRecovery()) recovery.cancelRecovery('R07 fixture boundary');
        }
        if(q.snapshot().pausedReason)await command({type:'queue/resume',queueId,version:q.version});
        const text='合成任务 '+mode, before=inputs.length;
        const unwritten=mode==='unwritten';
        const launch=f.runtime ?? require('../out/chatRuntime/cliLifecycle');
        const method=f.runtime?'ensureCli':'ensureChatCliStarted', previous=launch[method];
        if(unwritten)launch[method]=async()=>{throw Error('fixture unavailable before stdin');};
        try{await command({type:'queue/submit',queueId,submissionId:randomUUID(),draftRevision:1,text});}
        finally{if(unwritten)launch[method]=previous;}
        if(!unwritten)await until(()=>inputs.length===before+1);
        const running=q.snapshot(),item=running.items.at(-1);
        assert.ok(item && item.state===(unwritten?'failed':'running'));
        assert.equal(item.execution.stage,unwritten?'claimed':'written');
        if(mode==='display') {
            await drain();
            const at=await p.evaluate(()=>new Date(2026,11,16,14,32,8).getTime());
            const model=async (frame,receivedAt)=>{
                const parsed=adapter.parseOutput({source:'stdout',text:JSON.stringify(frame)+'\n',receivedAt});
                for(const event of parsed)await deliver(event);
                await drain();
            };
            const clock=panel.locator('.task-queue__response-time');
            const version=q.version, start=f.frames.length;
            assert.equal(await clock.innerText(),'--:--:--');
            await model({type:'stream_event',event:{type:'message_start',message:{id:'response-a',role:'assistant'}}},at-1000);
            const chunk=text=>({type:'stream_event',event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text}}});
            await model(chunk(progress.slice(0,2)),at);await model(chunk(progress.slice(2,4)),at+500);
            assert.equal(await clock.innerText(),'14:32:08');
            await model({type:'ping'},at+3000);await model({type:'tool_progress',heartbeat:true},at+4000);
            assert.equal(await clock.innerText(),'14:32:08');
            assert.equal(f.frames.slice(start).filter(m=>m.type==='queue/modelResponse').length,1);
            await model(chunk(progress.slice(4)),at+5000);assert.equal(await clock.innerText(),'14:32:13');
            await command({type:'queue/read'});await drain();
            assert.equal(f.snapshot()?.response?.receivedAt,at+5000);
            assert.equal(q.version,version);assert.equal(inputs.length,before+1);
            await clock.hover();await shot('response-time');
            // The first progress reply arrived in three buffered deltas, not a second wrapper.
            await model({type:'content_block_stop',index:0},at+6000);await model({type:'message_stop'},at+6000);
            assert.equal(await clock.innerText(),'14:32:13');
        }
        const events=unwritten?[]:parse(mode==='display'?rows.slice(1):rows), terminal=events.at(-1);
        if(mode==='empty' || mode==='dedup')assert.ok(terminal.type==='done' && terminal.turnFinished && terminal.turnResult.isError===true);
        if(mode==='display')assert.ok(terminal.type==='segments' && terminal.segments.some(require('../out/chat/parser/chatParser').isDisplayOnly));
        if(mode==='continuation'){
            const rt=require('../out/runtime');
            const {AutoContinueScheduler}=require('../out/llsTask/autoContinue');
            const {LlsTaskService}=require('../out/llsTask/service');
            const service=f.runtime?.service ?? new LlsTaskService({getResolvedUiLanguage:()=> 'en'});
            const scheduler=f.runtime?.continuation ?? new AutoContinueScheduler(service,f.route.currentCliTurnResult);
            if(!f.runtime){
                rt.setLlsTaskService(service);
                AutoContinueScheduler.setSubmitter((prompt,current)=>f.messaging.appendUserMessageAndSend(prompt,{queueContinuation:true,isTargetCurrent:current}));
            }
            try{
                service.createWorkflow({tasks:[{id:'first',status:'in_progress'}]});
                scheduler.scheduleAfterWorkflowTool();
                const stale=parse([end({is_error:true,result:diagnostic})]).at(-1);
                for(const event of events)await deliver(event);
                if(!f.runtime){
                    // Exercise the actual guarded submitter; advance only the isolated fixture timer.
                    clearTimeout(AutoContinueScheduler.timer);
                    await scheduler.runIfCurrent(AutoContinueScheduler.version);
                }
                await until(()=>inputs.length===before+2);
                assert.equal(q.snapshot().activeItemId,item.itemId);
                assert.equal(q.snapshot().items.length,running.items.length);
                service.updateTaskStatuses([{taskId:'first',status:'completed'}]);
                await deliver(stale);
                assert.ok(f.runtime ? !f.runtime.turnFinished : !f.admission.mainLease()?.terminal);
                for(const e of parse([end({is_error:true})]))await deliver(e);
            } finally {
                if(!f.runtime){AutoContinueScheduler.setSubmitter(undefined);scheduler.disposeAll();service.dispose();rt.setLlsTaskService(undefined);}
            }
        }else{
            for(const event of events)await deliver(event);
            if(mode==='cancel'){
                if(f.runtime)await f.runtime.cancel(true);
                else {
                    const old=f.route.routes.normal.process;
                    f.route.routes.normal.process={isRunning:()=>true,stop:async()=>{}};
                    try{await command({type:'user/cancel',queueItemId:item.itemId});}
                    finally{f.route.routes.normal.process=old;f.route.routes.normal.adapter=adapter;}
                }
            }
            if(mode==='delayed'){
                await until(()=>f.snapshot()?.batch?.rows.some(r=>r.itemId===item.itemId && r.state==='unknown'));
                assert.equal((await readHistory(f.cwd)).items.some(r=>r.task===text),false);
                assert.equal(await q.finish({queueId,executionId:item.execution.id},'succeeded','wrong'),false);
                const late=parse([end({is_error:false,result:answer})]).at(-1);
                await deliver(late);const version=q.version;await deliver(late);
                assert.equal(q.version,version);assert.equal(q.snapshot().pausedReason,'manual');
            }
        }
        await until(()=>f.snapshot()?.batch?.rows.some(r=>r.itemId===item.itemId && r.state===status));
        await drain();
        const snapshot=f.snapshot(),batch=snapshot.batch, row=batch.rows.find(r=>r.itemId===item.itemId);
        const checkpoint=await disk.read(), saved=checkpoint.displayBatch.rows.find(r=>r.itemId===item.itemId);
        const writes=unwritten?0:mode==='continuation'?2:1;
        assert.equal(inputs.length,before+writes);
        assert.equal(row.resultPreview,expected || undefined);assert.equal(row.canReadDetail,!!expected);
        assert.equal(saved.resultPreview,row.resultPreview);assert.equal(!!saved.detailRef,!!expected);
        assert.equal(batch.completed,batch.rows.filter(r=>r.state==='succeeded').length);
        const records=(await readHistory(f.cwd)).items.filter(r=>r.task===text);
        assert.equal(records.length,1);assert.equal(records[0].result,expected);assert.equal(records[0].status,status);
        assert.deepEqual(records[0].replies,replies);
        assert.ok(!JSON.stringify(records).includes(diagnostic));
        const version=q.version, target={queueId,batchId:batch.id,itemId:item.itemId};
        const li=panel.locator(`li[data-item-id="${item.itemId}"]`);
        const button=action=>li.locator(`[data-queue-action="${action}"]`);
        if(await panel.locator('[data-queue-action=toggle]').getAttribute('aria-expanded')==='false')await panel.locator('[data-queue-action=toggle]').click();
        assert.equal(await li.count(),1);
        if(status==='failed')await copy(button('copy'),text);
        if(expected){
            assert.equal(await li.locator('.task-queue__summary').innerText(),expected);
            await button('result').hover();await button('result').click();
            const request=await get('queue/result');assert.ok(request && request.itemId===item.itemId);
            await command(request);await drain();
            const dialog = p.locator('[data-role=task-history][open]');
            assert.equal(await dialog.locator('details[open]').count(),1);
            await copy(dialog.locator('[data-queue-action=copy-result]'),expected);
            await dialog.locator('[data-history=close]').click();
        }else{
            assert.equal(await button('result').count()+await button('copy-result').count()+await button('copy-summary').count(),0);
            assert.equal(await li.locator('.task-queue__summary').count(),0);
            const requestId=randomUUID();await command({type:'queue/result',requestId,...target});
            assert.equal(f.frames.findLast(m=>m.type==='queue/resultDetail' && m.requestId===requestId)?.detail,null);
        }
        if(['display','explanation','delayed'].includes(mode))await shot(mode);
        if(['display','explanation'].includes(mode)){
            await p.locator('[data-role=task-history-open]').click();const request=await get('queue/history');
            assert.ok(request);await command(request);await drain();
            const entry=p.locator('.task-history__item').filter({hasText:text});
            await entry.locator('summary').click();const fields=entry.locator('.task-history__field');
            await fields.last().waitFor();assert.equal(await fields.count(),3);
            await copy(fields.first().locator('button'),text);await copy(fields.nth(1).locator('button'),progress);
            if(expected)await copy(fields.last().locator('button'),expected);
            else assert.equal(await fields.last().locator('button').count(),0);
            await shot('history-'+mode);await p.keyboard.press('Escape');
        }
        assert.equal(q.version,version);assert.equal(inputs.length,before+writes);
        assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && document.documentElement.scrollWidth<=innerWidth+1));
        assert.equal(errors.length,0);
        observations.push({mode,status,hasResult:!!row.resultPreview,detail:row.canReadDetail,history:records.length,replies:records[0].replies.length,
            doneOnly:terminal?.type==='done' && !!terminal.turnFinished,writes,lookupWrites:inputs.length-before-writes});
    }
    await p.close();
    return {observations,copies,errors:errors.length};
}

module.exports.run=async(f,area,width)=>{
    const {chromium}=require(process.env.PLAYWRIGHT_PATH || 'playwright');
    const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
    let context;
    try {
        context=await owner(f,area);
        return await check(context,area,width,browser);
    } finally {
        try { await context?.dispose(); } finally { await browser.close(); }
    }
};
