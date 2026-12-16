/** R11-B: real desktop result actions against a controlled, modified history file. */
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {openQueuePage,applyTheme,themes,completeLabels,withFixtureQueue}=require('./check-main-task-queue.cjs');

async function check(f,browser,area,width){
    const name=area==='main'?'sidebar-chat':area+'-chat';
    const {replyQueueResult}=require('../out/chatQueue/historyHost');
    const {decodeSnapshot}=require('../out/chatQueue/model');
    const {desktopQueueView}=require('../out/chatQueue/protocol');
    return withFixtureQueue(name,async({q,project,view})=>{
        f.stub.workspaceFolderFsPath=project;
        const {p,panel,send,errors,draft}=await openQueuePage(browser,name,width);p.setDefaultTimeout(3000);
        const prefix='校验工作区任务。'.repeat(20),answer=prefix+'原始结论',marker='unverified-fixture';
        const grant=(await q.submit('fixture','检查任务结果')).dispatch;
        let writing;await q.write(grant,d=>{writing=f.cli.adapter.sendUserMessage(d.text);return {runId:d.executionId};});await writing;
        q.trackAssistant(grant.executionId,{id:'answer',role:'assistant',createdAt:1,segments:[{kind:'markdown',text:answer}]});
        await q.finish(grant,'succeeded',grant.executionId);
        const before=q.snapshot(),snapshot=view(),row=snapshot.batch.rows[0],ref=before.displayBatch.rows[0].detailRef;
        assert.ok(row.canReadDetail && row.resultPreview.length===160 && row.previewTruncated);
        const filename=path.join(project,'.LLSOAI','task-history',`${ref.completedAt}-${ref.executionId}.json`);
        const bytes=await fs.readFile(filename),record=JSON.parse(bytes),old=structuredClone(before);
        delete old.displayBatch.rows[0].detailRef.integrity;
        const legacy=desktopQueueView(decodeSnapshot(JSON.stringify(old),q.id));
        assert.ok(!legacy.batch.rows[0].canReadDetail && legacy.batch.rows[0].resultPreview===row.resultPreview);
        const publicOnly=value=>!JSON.stringify(value).includes(ref.integrity.sha256) && !/rootKey|detailIndex|integrity|detailRef|sha256|unverified-fixture/.test(JSON.stringify(value));
        assert.ok(publicOnly([snapshot,legacy]));
        const dialog=p.locator('[data-role=task-history]');
        const button=action=>p.locator(`[data-queue-action="${action}"]:visible`);
        const open=async data=>{
            await send({type:'queue/snapshot',snapshot:data});
            if(await button('toggle').getAttribute('aria-expanded')==='false')await button('toggle').press('Enter');
        };
        const get=type=>p.evaluate(t=>{const i=window.requests.findIndex(m=>m.type===t);return i<0?null:window.requests.splice(i,1)[0];},type);
        let queries=0,copies=0,layouts=0;
        const load=async expected=>{
            const request=await get('queue/result');assert.ok(request && request.itemId===grant.itemId);
            let response;
            await replyQueueResult(request,q,()=>project,()=>true,m=>{response=m;});queries++;
            assert.ok(response && publicOnly(response) && (expected?response.detail?.result===answer:response.detail===null));
            await send(response);
            assert.equal(await dialog.locator('details[open]').count(),1);
            assert.ok(!await dialog.evaluate((el,value)=>el.outerHTML.includes(value),marker));
            assert.equal(await get('queue/history'),null);
        };
        const copy=async(kind,text)=>{
            await button(kind).click();const message=await get('clipboard/write');
            assert.ok(message && publicOnly(message) && message.text===text);copies++;
            await send({type:'clipboard/result',requestId:message.requestId,ok:true});
        };
        const shot=async(theme,language,state)=>{
            if(process.env.HISTORY_SHOTS)await p.screenshot({animations:'disabled',path:path.join(process.env.HISTORY_SHOTS,`R11-${area}-${width}-${theme}-${language}-${state}.png`)});
        };
        const fits=async()=>{
            assert.ok(await panel.evaluate(el=>[el,...el.querySelectorAll('ol,li,.task-queue__actions,.task-history__notice'),
                ...document.querySelectorAll('[data-role=task-history][open] :is(.task-history__detail,.task-history__text,.task-history__notice)')]
                .every(n=>n.scrollWidth<=n.clientWidth+1) && document.documentElement.scrollWidth<=innerWidth+1));
            assert.equal(errors.length,0);
        };
        await draft.fill('保留草稿');
        for(const theme of Object.keys(themes)){
            await applyTheme(p,theme);await send({type:'i18n/update',language:'zh-cn'});await open(snapshot);
            // One field changes, the stored preview, filename and valid envelope all stay the same.
            await fs.writeFile(filename,JSON.stringify({...record,result:row.resultPreview+marker}));
            await button('result').hover();await button('result').click();await load(false);
            assert.equal(await button('copy-result').count(),0);
            assert.deepEqual(await dialog.locator('.task-history__text').allTextContents(),[row.resultPreview]);
            await copy('copy-summary',row.resultPreview);await fits();await shot(theme,'zh-cn','mismatch');
            await fs.writeFile(filename,bytes);await button('retry-result').press('Space');await load(true);
            await copy('copy-result',answer);await fits();
            await open(legacy);
            assert.ok(!await dialog.isVisible());
            const labels=new Set();
            for(const language of Object.keys(completeLabels)){
                await send({type:'i18n/update',language});
                assert.equal(await button('result').count()+await button('copy-result').count(),0);
                const notice=await panel.locator('.task-history__notice').innerText();
                if(language==='zh-cn')assert.equal(notice,'仅有摘要');
                labels.add(notice);await fits();layouts++;
            }
            assert.equal(labels.size,7);await send({type:'i18n/update',language:'zh-cn'});
            await button('copy-summary').hover();await shot(theme,'zh-cn','legacy');await copy('copy-summary',row.resultPreview);
            assert.equal(await get('queue/result'),null);assert.ok(await draft.inputValue()==='保留草稿');
        }
        assert.equal(f.cli.inputs.length,1);assert.deepEqual(q.snapshot(),before);assert.ok(bytes.equals(await fs.readFile(filename)));
        await p.close();return {queries,copies,layouts,errors:errors.length,mismatches:3,versionUnchanged:true,readStdin:0};
    });
}
module.exports.run=async(f,area,width)=>{
    const {chromium}=require(process.env.PLAYWRIGHT_PATH||'playwright');
    const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
    try{return await check(f,browser,area,width);}finally{await browser.close();}
};
