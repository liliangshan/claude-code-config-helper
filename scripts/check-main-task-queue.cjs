// Local-only full Webview interaction check. Start an isolated Chrome, no extension install or upstream requests.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
/** Shared by the desktop and H-T05 browser scenarios. Own the checkpoint and history until the last UI assertion. */
async function withFixtureQueue(area,check) {
    const {ChatQueue}=require('../out/chatQueue/queue');
    const {desktopQueueView}=require('../out/chatQueue/protocol');
    const {historyRootKey,writeHistoryRecord}=require('../out/chatQueue/history');
    const temp=fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(),'queue-view-')));
    const location={'sidebar-chat':'main','left-chat':'parallel','editor-chat':'editor'}[area];
    const project=path.join(temp,'project');fs.mkdirSync(project);
    const save={area:location,rootKey:historyRootKey(project),write:(id,entry)=>writeHistoryRecord(project,id,entry)};
    const q=await ChatQueue.open(path.join(temp,'private'),{workspaceId:'isolated',conversationId:area,generation:'fixture'},
        {isCurrent:()=>true,canWrite:()=>true,captureHistory:()=>save});
    try {
        const view=()=>desktopQueueView(q.snapshot());
        return await check({q,project,view});
    } finally {await q.close();fs.rmSync(temp,{recursive:true,force:true,maxRetries:3});}
}

// Browser timeline uses the production projection, not a second numbering implementation.
async function batchFixture(area) {
    const {readHistoryItem}=require('../out/chatQueue/history');
    return withFixtureQueue(area,async ({q,project,view})=>{
        const start=async grant=>{
            assert.ok(grant && await q.write(grant,item=>({runId:item.executionId})));
            return grant;
        };
        const finish=async (grant,text)=>{
            q.trackAssistant(grant.executionId,{id:grant.itemId,role:'assistant',createdAt:1,segments:[{kind:'markdown',text}]});
            assert.ok(await q.finish(grant,'succeeded',grant.executionId));
        };
        const a=await start((await q.submit('a','检查配置')).dispatch), direct=view();
        await q.submit('b','修改参数');
        const file=path.join(project,'界面预览.png');fs.writeFileSync(file,'fixture');
        await q.submit('c','运行测试',false,[{path:file}]);
        const queued=view();
        await finish(a,'找到两处需要调整的参数。\n请保留其他设置。');
        const b=await start(await q.claim()), active=view();
        await finish(b,'已更新两项，其他参数保持不变。');
        const c=await start(await q.claim()), second=view();
        await finish(c,'12 项通过，0 项失败。');
        const done=view(),details=[];
        for(const row of done.batch.rows){
            const {ref,status}=q.resultReference(done.batch.id,row.itemId);
            const detail=await readHistoryItem(project,ref,status);
            assert.ok(detail?.result.startsWith(row.resultPreview));details.push(detail);
        }
        await assert.rejects(q.submit('d','再次检查',false,[{path:path.join(project,'missing.png')}]));
        const rejected=view();assert.deepEqual(rejected,done);
        const d=await start((await q.submit('d','再次检查')).dispatch), next=view();
        await finish(d,'检查完成。');
        return {direct,queued,active,second,done,rejected,next,single:view(),details};
    });
}

const themes={
    dark:['#1e1e1e','#252526','#e1e1e1','#aeaeae','#464646','#83ce9b','#e5bf70','#f48771','#76b8ef'],
    light:['#f3f3f3','#ffffff','#202020','#5f5f5f','#cecece','#166534','#8a5200','#bd271e','#145a91'],
    'high-contrast':['#000','#000','#fff','#fff','#fff','#83ffb6','#ffff00','#ff9090','#8edcff']
};
const completeLabels={'zh-cn':'全部完成','zh-tw':'全部完成',en:'All completed',ja:'すべて完了',ko:'모두 완료',fr:'Tout est terminé',de:'Alle erledigt'};

async function applyTheme(p,theme) {
    await p.emulateMedia({colorScheme:theme==='light'?'light':'dark',forcedColors:theme==='high-contrast'?'active':'none'});
    await p.evaluate(({theme,colors})=>{
        document.body.classList.remove('vscode-dark','vscode-light','vscode-high-contrast');document.body.classList.add('vscode-'+theme);
        ['editor-background','editorWidget-background','foreground','descriptionForeground','panel-border','testing-iconPassed','notificationsWarningIcon-foreground','testing-iconFailed','notificationsInfoIcon-foreground'].forEach((key,i)=>document.documentElement.style.setProperty('--vscode-'+key,colors[i]));
        document.documentElement.style.setProperty('--vscode-textLink-foreground',colors[8]);
        document.documentElement.style.setProperty('--vscode-input-background',colors[1]);
    },{theme,colors:themes[theme]});
}

// Every theme exercises actual controls and the adjacent CC workflow. No external page or API.
async function checkBatch({p,area,width,theme,fixture,send,showFlow,flow,flowToggle,panel,draft,sendButton,request,imageUrl}) {
    const {direct,queued,active,second,done,rejected,next,single,details}=fixture;
    const dialog=p.locator('[data-role=task-history]');
    const action=(name,root=['copy-result','retry-result'].includes(name)?dialog:panel)=>root.locator(`[data-queue-action="${name}"]`);
    const row=i=>panel.locator('li[data-item-id]').nth(i);
    const list=panel.locator('ol'), toggle=action('toggle'),count=panel.locator('.task-queue__count');
    const paint=()=>p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const shot=async label=>{
        if(process.env.QUEUE_SHOTS)await p.screenshot({path:path.join(process.env.QUEUE_SHOTS,`batch-${area}-${width}-${theme}-${label}.png`),animations:'disabled'});
    };
    const fits=async label=>{
        const layout=await panel.evaluate(root=>{
            const nodes=[root,...root.querySelectorAll('.task-queue__bar,ol,li,.task-queue__actions,.task-queue__result,.task-history__text,.task-queue__attachments')];
            const overflow=Math.max(...nodes.map(n=>n.scrollWidth-n.clientWidth),document.documentElement.scrollWidth-innerWidth);
            const input=document.querySelector('.composer-box').getBoundingClientRect();
            return {overflow,above:root.getBoundingClientRect().bottom<=input.top+1,reachable:input.top>=0 && input.bottom<=innerHeight+1};
        });
        assert.ok(layout.overflow<=1 && layout.above && layout.reachable,`${area}/${width}/${theme} ${label}: ${JSON.stringify(layout)}`);
    };
    const update=snapshot=>send({type:'queue/snapshot',snapshot});
    const run=running=>send({type:'chat/running',running});
    const reply=(req,detail)=>send({...req,type:'queue/resultDetail',detail});
    const receipt=(req,accepted)=>send({type:'queue/receipt',queueId:req.queueId,submissionId:req.submissionId,draftRevision:req.draftRevision,receiptKey:req.receiptKey,viewGeneration:req.viewGeneration,kind:'saved',accepted});
    const submit=async text=>{
        await draft.fill(text);await sendButton.click();
        const m=await request('queue/submit');assert.equal(m.queueId,direct.queueId);assert.equal(m.text,text);return m;
    };
    const copy=async (button,expected)=>{
        await button.click();const m=await request('clipboard/write');assert.ok(m?.text===expected);
        await send({type:'clipboard/result',requestId:m.requestId,ok:true});
    };
    const progress=async (expected,numbers)=>{
        assert.equal(await count.innerText(),expected);
        assert.equal(await panel.locator('progress').getAttribute('aria-valuetext'),expected);
        assert.deepEqual(await panel.locator('.task-queue__sequence').allTextContents(),numbers.map(n=>'#'+n));
        await fits(expected);
    };
    const controlCount=()=>p.evaluate(()=>requests.filter(m=>['queue/submit','queue/edit','queue/pause','queue/resume','user/cancel','queue/stopItem','queue/reviewStop','queue/continueItem'].includes(m.type)).length);
    await applyTheme(p,theme);
    await send({type:'i18n/update',language:'zh-cn'});await run(false);await update(null);
    await draft.fill('');await draft.focus();await update(direct);await run(true);
    assert.ok(await draft.evaluate(n=>n===document.activeElement));
    assert.equal(await toggle.getAttribute('aria-expanded'),'true');await progress('0/1',[1]);
    const clock=panel.locator('.task-queue__response-time');
    const receivedAt=await p.evaluate(()=>new Date(2026,11,16,7,5,9).getTime());
    const updateClock={type:'queue/modelResponse',queueId:direct.queueId,itemId:direct.items[0].itemId,receivedAt};
    assert.equal(await clock.innerText(),'--:--:--');
    await send(updateClock);await clock.hover();await paint();
    assert.equal(await clock.innerText(),'07:05:09');assert.equal(await clock.getAttribute('title'),'模型最后响应时间');
    assert.ok(await draft.evaluate(n=>n===document.activeElement));
    await fits('response time');await shot('response');
    await update(queued);await progress('0/3',[1,2,3]);
    await send({...updateClock,receivedAt:receivedAt-4000});
    await send({...updateClock,queueId:'stale',receivedAt:receivedAt+5000});
    assert.equal(await clock.innerText(),'07:05:09');
    await toggle.click();await send({...updateClock,receivedAt:receivedAt+1000});await toggle.click();
    assert.equal(await clock.innerText(),'07:05:10');
    await update(active);await progress('1/3',[1,2,3]);
    await send({...updateClock,receivedAt:receivedAt+2000});assert.equal(await clock.innerText(),'--:--:--');
    await update({...active,response:{itemId:active.items[0].itemId,receivedAt:receivedAt+3000}});
    assert.equal(await clock.innerText(),'07:05:12');
    assert.equal(await action('begin',row(0)).count(),0);assert.equal(await action('remove',row(0)).count(),0);
    assert.equal(await action('result').count(),1);
    await showFlow(active.batch.rows.map((r,i)=>({id:'step-'+i,title:r.title,description:r.resultPreview,status:['completed','in_progress','pending'][i]})));
    await flowToggle.click();await action('result',row(0)).hover();await paint();
    const alignment=await panel.evaluate(root=>{
        const reference=document.querySelector('[data-role=task-flow-todo-panel]');
        return ['.task-panel__heading','.task-flow__meter','.taskFlowTodoStatusDot_07S1Yg','.taskFlowTodoItemTitle_07S1Yg'].map(selector=>{
            const a=reference.querySelector(selector),b=root.querySelector(selector);
            return [Math.abs(a.getBoundingClientRect().left-b.getBoundingClientRect().left),getComputedStyle(a).fontSize===getComputedStyle(b).fontSize];
        });
    });
    assert.ok(alignment.every(([offset,font])=>offset<2 && font),`CC reference ${JSON.stringify(alignment)}`);
    assert.ok(await panel.locator('progress').evaluate(n=>n.value===1 && n.max===3 && n.offsetHeight===3));
    assert.ok(await action('result',row(0)).evaluate(n=>n.matches(':hover')));
    await shot('active');
    const beforeReads=await controlCount(),historyReads=await p.evaluate(()=>requests.filter(m=>m.type==='queue/history').length);
    await action('result',row(0)).click();const first=await request('queue/result');
    assert.deepEqual(Object.keys(first).sort(),['batchId','itemId','queueId','requestId','type']);
    assert.equal(first.itemId,active.batch.rows[0].itemId);
    for (const key of ['requestId','queueId','batchId','itemId'])await reply({...first,[key]:'stale'},details[1]);
    assert.ok(await dialog.locator('[aria-busy=true]').isVisible());
    assert.equal(await panel.locator('.task-queue__result').count(),0);
    assert.equal(await action('result',row(0)).getAttribute('aria-haspopup'),'dialog');
    assert.equal(await dialog.locator('[data-history=prev]:visible,[data-history=next]:visible').count(),0);
    await reply(first,details[0]);await copy(action('copy-result'),details[0].result);
    await update(second);await progress('2/3',[1,2,3]);
    assert.equal(await dialog.locator('details[open] .task-history__text').last().textContent(),details[0].result);
    await dialog.locator('summary').hover();await shot('result');
    await dialog.locator('summary').click();assert.equal(await dialog.locator('details[open]').count(),0);
    await dialog.locator('summary').press('Enter');assert.ok(await action('copy-result').isVisible());
    await p.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});await paint();
    assert.ok(await action('result',row(0)).evaluate(el=>el===document.activeElement));
    await action('result',row(1)).click();const b=await request('queue/result');await reply(first,details[0]);
    assert.equal(await action('copy-result').count(),0);await reply(b,null);
    await copy(action('copy-summary',dialog),second.batch.rows[1].resultPreview);
    await action('retry-result').click();const retry=await request('queue/result');assert.notEqual(retry.requestId,b.requestId);
    await reply(retry,details[1]);await copy(action('copy-result'),details[1].result);
    await dialog.locator('[data-history=refresh]').click();const refresh=await request('queue/result');
    assert.equal(refresh.itemId,b.itemId);assert.notEqual(refresh.requestId,retry.requestId);
    assert.equal(await p.evaluate(()=>requests.filter(m=>m.type==='queue/history').length),historyReads);
    await dialog.locator('[data-history=all]').click();const history=await request('queue/history');
    assert.ok(history && !history.before);await reply(refresh,details[1]);
    assert.equal(await action('copy-result').count(),0);
    await send({type:'queue/historyPage',requestId:history.requestId,page:{items:[{...details[0],area:'main',status:'succeeded',completedAt:Date.now(),attachments:[]}]}});
    assert.equal(await dialog.locator('details:not([open])').count(),1);
    assert.equal(await dialog.locator('[data-history=page]').innerText(),'第 1 页');
    await dialog.locator('[data-history=close]').click();
    await toggle.press('Space');assert.equal(await flowToggle.getAttribute('aria-expanded'),'true');
    await run(false);await update(done);assert.equal(await toggle.getAttribute('aria-expanded'),'false');
    await toggle.press('Enter');await progress('3/3',[1,2,3]);
    assert.equal(await action('pause').count()+await action('stop').count(),0);
    await list.evaluate(n=>n.scrollTop=0);await shot('completed');
    await action('result',row(2)).click();const c=await request('queue/result');
    await reply(c,details[2]);await copy(action('copy-result'),details[2].result);
    assert.equal(await controlCount(),beforeReads,'reading and copying must never mutate or submit');
    await dialog.locator('[data-history=close]').click();
    await showFlow(null);
    // A receipt never changes the batch, and an older draft cannot clear a newer one.
    // No receipt: a repeated 3/3 snapshot must neither clear the draft nor retry the submit.
    const refused=await submit('再次检查');
    const submitted=await controlCount();
    await update(rejected);await draft.press('Enter');
    assert.equal(await controlCount(),submitted);assert.equal(await draft.inputValue(),'再次检查');
    assert.equal(await action('result',row(2)).getAttribute('aria-haspopup'),'dialog');
    await action('result',row(2)).press('Enter');await reply(await request('queue/result'),details[2]);
    await progress('3/3',[1,2,3]);
    await receipt(refused,false);await update(rejected);
    await send({type:'toast',level:'warn',text:'本地队列不可写，草稿未清除。'});
    assert.equal(await draft.inputValue(),'再次检查');await progress('3/3',[1,2,3]);
    assert.ok(await dialog.isVisible());
    assert.equal(await dialog.locator('details[open] .task-history__text').last().innerText(),details[2].result);
    await dialog.locator('[data-history=close]').click();
    await shot('refused');
    const accepted=await submit('再次检查');await draft.fill('保留新草稿');
    await draft.press('Enter');assert.equal((await request('queue/submit')).submissionId,accepted.submissionId);
    await receipt(refused,true);assert.equal(await draft.inputValue(),'保留新草稿');
    if(width===320){await receipt(accepted,true);await progress('3/3',[1,2,3]);}
    await update(next);await run(true);await progress('0/1',[1]);
    await toggle.click();assert.equal(await toggle.getAttribute('aria-expanded'),'false');
    if(width===760)await receipt(accepted,true);
    await update(next);await update(done);await reply(c,details[2]);
    assert.equal(await toggle.getAttribute('aria-expanded'),'false');await toggle.press('Enter');
    assert.equal(await draft.inputValue(),'保留新草稿');assert.equal(await action('copy-result').count(),0);
    await progress('0/1',[1]);await shot('new');
    await run(false);await update(single);await progress('1/1',[1]);
    await batchInteractions({p,area,width,theme,fixture,send,request,imageUrl,action,panel,list,row,draft,update,run,reply,shot,paint,fits,progress});
    console.log(`Q06 ${area} ${width} ${theme}: 7 languages, timeline, results, receipts, attachments and long list passed`);
}

/** Exercise controls on the joined display and FIFO, including delayed replies and non-owner views. */
async function batchInteractions({p,fixture,send,request,imageUrl,action,panel,list,row,draft,update,run,reply,shot,paint,fits,progress}) {
    const {active,done,details}=fixture;
    let version=fixture.single.version;
    const publish=s=>update({...s,version:++version});
    const a=active.batch.rows[0].itemId,b=active.items[0].itemId,c=active.items[1].itemId;
    const [running,waiting]=active.items;
    await publish(active);await run(true);
    await action('stop').click();assert.equal((await request('user/cancel')).queueItemId,b);
    await action('pause').click();assert.equal((await request('queue/pause')).version,version);
    await publish({...active,paused:'manual'});await action('pause').click();
    assert.equal((await request('queue/resume')).version,version);
    const files=structuredClone(active);
    files.items[1].attachments[0].name='窄屏附件-'.repeat(24)+'.png';
    await publish(files);
    await action('preview',row(2)).hover();await action('preview',row(2)).click();
    const preview=await request('queue/preview');assert.equal(preview.itemId,c);
    await send({...preview,type:'queue/previewResult',image:{imageUrl,alt:'界面预览'}});
    assert.ok(await row(2).locator('img').isVisible());await fits('attachment');await shot('attachment');
    await action('begin',row(2)).click();
    const edit=await request('queue/edit');assert.equal(edit.itemId,c);assert.equal(edit.revision,waiting.revision);
    const edited=structuredClone(files);
    edited.items[1].state=edited.batch.rows[2].state='editing';edited.items[1].revision++;
    await publish(edited);
    const field=panel.locator('textarea');assert.match(await field.getAttribute('aria-label'),/#3/);
    await field.fill('保留行内编辑草稿');await field.evaluate(n=>n.setSelectionRange(1,4));
    await publish(edited);
    assert.ok(await field.evaluate(n=>n===document.activeElement && n.selectionStart===1 && n.selectionEnd===4));
    await action('remove-attachment').click();await action('pick').click();
    const picked=await request('queue/pick'),attachment={name:'验收说明.txt',path:'/fixture/check.txt'};
    await send({...picked,type:'queue/picked',attachments:[attachment]});
    await action('save').click();const saved=await request('queue/edit');
    assert.equal(saved.itemId,c);assert.equal(saved.text,'保留行内编辑草稿');assert.deepEqual(saved.attachments,[attachment]);
    assert.equal(await draft.inputValue(),'保留新草稿');
    edited.items[1].editableHere=false;await publish(edited);assert.equal(await field.count(),0);
    await run(false);
    const gap=structuredClone(active);gap.items=[{...waiting,sequence:1}];gap.batch.rows.splice(1,1);
    gap.batch.total=2;gap.batch.currentItemId=c;
    await publish(gap);await progress('1/2',[1,3]);
    await action('remove',row(1)).click();assert.equal((await request('queue/edit')).itemId,c);
    const review=structuredClone(active);review.paused='unknown';review.unknownId='exec-b';review.canContinue=true;
    review.items[0].state=review.batch.rows[1].state='unknown';await publish(review);
    const follow=action('continue');assert.equal(await follow.innerText(),'继续');assert.equal(await action('hold').count(),0);
    await follow.hover();await fits('continue');await shot('continue');
    const prior=await p.evaluate(()=>requests.length);await follow.click();
    const continued=await request('queue/continueItem');
    assert.deepEqual([continued.queueId,continued.itemId,continued.version,continued.revision,continued.executionId],
        [review.queueId,b,version,running.revision,'exec-b']);
    assert.ok(!('text' in continued || 'attachments' in continued));
    assert.deepEqual(await p.evaluate(n=>requests.slice(n).filter(m=>m.type.startsWith('queue/')).map(m=>m.type),prior),['queue/continueItem']);
    assert.equal(await draft.inputValue(),'保留新草稿');
    await action('pause').click();assert.equal((await request('queue/resume')).acknowledgeUnknown,'exec-b');
    const recovery={itemId:b,revision:running.revision,forceId:'f'.repeat(64),continueId:'c'.repeat(64)};
    await publish({...active,recovery});
    await action('force-continue').hover();await fits('recovery');await shot('recovery');
    await action('ask-force').click();await fits('confirm force');await shot('confirm-force');
    await action('cancel-force').click();await action('ask-force').click();
    await publish({...active,recovery:{...recovery,forceId:'a'.repeat(64)}});
    assert.equal(await action('confirm-force').count(),0);
    await action('force-continue').click();const followRequest=await request('queue/forceContinue');
    assert.equal(followRequest.itemId,b);assert.equal(followRequest.attemptId,recovery.continueId);
    assert.ok(!('text' in followRequest || 'attachments' in followRequest));
    await publish({...active,recovery});await action('ask-force').click();await action('confirm-force').click();
    const stopRequest=await request('queue/forceNext');
    assert.deepEqual([stopRequest.version,stopRequest.itemId,stopRequest.attemptId],[version,b,recovery.forceId]);
    assert.equal(await draft.inputValue(),'保留新草稿');
    await publish({...active,idleId:'idle-b'});await action('hold').click();
    assert.equal((await request('queue/stopItem')).itemId,running.itemId);
    const mixed=structuredClone(done);mixed.batch.completed=1;mixed.batch.phase='ended';
    Object.assign(mixed.batch.rows[1],{state:'failed',canReadDetail:false,resultPreview:undefined});
    Object.assign(mixed.batch.rows[2],{state:'skipped',canReadDetail:false,resultPreview:undefined});
    mixed.items=[{...running,state:'failed'},{...running,state:'failed',sequence:2,itemId:'prior',text:'上次失败'}];
    await publish(mixed);await fits('earlier failure');
    assert.ok(await panel.locator('.task-queue__previous').isVisible());
    assert.equal(await panel.locator('.task-queue__sequence').count(),3);
    assert.equal(await action('pause').count()+await action('stop').count(),0);
    await action('copy',row(3)).click();const original=await request('clipboard/write');assert.equal(original.text,'上次失败');
    await send({type:'clipboard/result',requestId:original.requestId,ok:true});
    // Stress the view with 55 rows and changing heights above the reader, without 55 fake CLI calls.
    const long=structuredClone(done);
    long.batch.rows=Array.from({length:55},(_,i)=>({...done.batch.rows[0],number:i+1,itemId:i?`item-${i}`:a,
        title:i?`核对任务 ${i+1}`:'W'.repeat(120),resultPreview:i?'检查通过':'word'.repeat(40),canReadDetail:!i}));
    long.batch.total=long.batch.completed=55;
    await publish(long);await list.evaluate(n=>n.scrollTop=0);
    assert.equal(await panel.locator('li[data-item-id]').count(),55);
    assert.ok(await list.evaluate(n=>n.clientHeight>0 && n.scrollHeight>n.clientHeight && n.clientHeight<=240));
    assert.ok(await row(0).locator('.task-queue__summary').evaluate(n=>getComputedStyle(n).webkitLineClamp==='2'));
    const offset=await list.evaluate(n=>{n.focus({preventScroll:true});n.scrollTop=n.children[30].offsetTop+4;return n.children[30].offsetTop-n.scrollTop;});
    long.batch.rows[0].title='首项';await publish(long);await paint();
    assert.ok(await list.evaluate((n,x)=>document.activeElement===n && Math.abs(n.children[30].offsetTop-n.scrollTop-x)<=1,offset));
    const bottom=await list.evaluate(n=>{n.scrollTop=n.scrollHeight;return n.scrollTop;});
    assert.ok(await list.evaluate(n=>n.lastElementChild.getBoundingClientRect().bottom<=n.getBoundingClientRect().bottom+1));
    await action('toggle').click();await publish(long);await action('toggle').click();
    assert.ok(await list.evaluate((n,y)=>Math.abs(n.scrollTop-y)<=2,bottom));
    await shot('tail');await list.evaluate(n=>n.scrollTop=0);
    long.batch.rows[0].title='W'.repeat(120);await publish(long);
    await action('result',row(0)).click();const req=await request('queue/result');
    await reply(req,{task:'检查配置',result:'<svg onload=alert(0)>\n'+'X'.repeat(750),truncated:true});
    const dialog=p.locator('[data-role=task-history]');
    assert.equal(await dialog.locator('.task-history__detail svg').count(),0);
    assert.match(await dialog.locator('.task-history__text').last().textContent(),/^<svg/);
    const translations=new Set();
    for(const [language,expected] of Object.entries(completeLabels)) {
        await send({type:'i18n/update',language});await paint();
        assert.equal(await panel.locator('.task-flow__current').innerText(),expected);
        assert.ok(await action('copy-result').isVisible());
        assert.ok(await dialog.locator('details[open] .task-history__notice').isVisible());
        assert.ok(await dialog.evaluate(d=>[d,...d.querySelectorAll('.task-history__text,.task-history__summary,.model-picker__body,.model-picker__footer')]
            .every(el=>el.scrollWidth<=el.clientWidth+1) && d.getBoundingClientRect().right<=innerWidth+1));
        translations.add(await action('copy-summary',row(1)).innerText());
        await fits(`long ${language}`);
        if(language==='de')await shot('long');
    }
    assert.equal(translations.size,7);await send({type:'i18n/update',language:'zh-cn'});
    await dialog.locator('[data-history=close]').click();
    await action('toggle').click();await action('toggle').press('Enter');await reply(req,details[0]);
    assert.equal(await action('copy-result').count(),0);
    await action('result',row(0)).click();const previous=await request('queue/result');
    await update({...done,queueId:'another-conversation',version:1});await reply(previous,details[0]);
    assert.ok(!await dialog.isVisible());assert.equal(await action('copy-result').count(),0);
    await progress('3/3',[1,2,3]);await draft.fill('');
}

// Reuse the real template and the offline request allowlist for receipt recovery.
async function openQueuePage(browser,area,width,state={}) {
const root=path.resolve(__dirname,'../media/chat');const names={styleUri:'style.css',chatPolishStyleUri:'chatPolish.css',imageStyleUri:'imageGeneration.css',permissionStyleUri:'permissionPicker.css',remoteOfficeStyleUri:'remoteOffice.css',cacheSolutionScriptUri:'cacheSolution.js',clipboardUri:'clipboard.js',imageScriptUri:'imageGeneration.js',fileResultsScriptUri:'fileResults.js',thinkingScriptUri:'thinking.js',remoteOfficeScriptUri:'remoteOffice.js',markdownLinksUri:'markdownLinks.js',permissionScriptUri:'permissionPicker.js',taskQueueScriptUri:'taskQueue.js',taskHistoryScriptUri:'taskHistory.js',scriptUri:'main.js',nonce:'fixture',cspSource:"'self'"};
const template=fs.readFileSync(path.join(root,'index.html'),'utf8').replaceAll(/\{\{(\w+)\}\}/g,(_,k)=>names[k]);
const html=template.replace('<body>',`<body class="${area}" ${area==='editor-chat'?'data-independent-queue':''}>`);const p=await browser.newPage({viewport:{width,height:720}});const errors=[];p.on('pageerror',e=>errors.push(e.message));
await p.route('**/*',r=>{const u=new URL(r.request().url());if(u.origin!=='http://localhost')return r.abort(); const name=u.pathname.slice(1); if(!name)return r.fulfill({contentType:'text/html',body:html});if(!Object.values(names).includes(name))return r.abort();return r.fulfill({path:path.join(root,name)});});
await p.addInitScript(initial=>{window.requests=[];window.pageState=initial;window.acquireVsCodeApi=()=>({postMessage:m=>window.requests.push(structuredClone(m)),getState:()=>window.pageState,setState:value=>{window.pageState=structuredClone(value);}});},state);await p.goto('http://localhost');
const send=m=>p.evaluate(m=>window.dispatchEvent(new MessageEvent('message',{data:m})),m);
const panel=p.locator('[data-role=task-queue]'),draft=p.locator('[data-role=composer]'),sendButton=p.locator('[data-role=send]');
await p.waitForFunction(()=>window.requests.some(m=>m.type==='webview/ready'));assert.equal(await panel.isVisible(),false);
return {p,errors,send,panel,draft,sendButton};
}
/** The real textarea must not treat a cursor move as candidate selection or send twice on a held key. */
async function checkComposerEnter(browser,area,width) {
    const {p,errors,send,draft,sendButton}=await openQueuePage(browser,area,width);
    try {
        await send({type:'queue/snapshot',snapshot:{queueId:'q',version:1,items:[],paused:null}});
        const submissions=()=>p.evaluate(()=>requests.filter(m=>m.type==='queue/submit' || m.type==='user/cancel'));
        const text='第一行\n'+ '编辑光标位置'.repeat(30);
        await draft.fill(text);
        await draft.dispatchEvent('compositionstart');
        await draft.dispatchEvent('keydown',{key:'Enter',isComposing:false,keyCode:13});
        await draft.dispatchEvent('compositionend');
        await draft.dispatchEvent('keydown',{key:'Enter',keyCode:229});
        await draft.dispatchEvent('keydown',{key:'Enter',repeat:true});
        assert.equal((await submissions()).length,0);
        if(await p.evaluate(()=>/Mac/i.test(navigator.platform))) {
            // Simulate the macOS picker consuming an arrow after an early compositionend: no caret motion.
            await draft.dispatchEvent('compositionstart');await draft.dispatchEvent('compositionend');
            await draft.dispatchEvent('keydown',{key:'ArrowDown'});
            await draft.press('Enter');
            assert.equal((await submissions()).length,0);assert.equal(await draft.inputValue(),text);
        }
        await draft.dispatchEvent('compositionstart');await draft.dispatchEvent('compositionend');
        await draft.press('ArrowLeft');await draft.press('Enter');
        const sent=await submissions();assert.equal(sent.length,1);assert.equal(sent[0].text,text);
        assert.equal(await draft.inputValue(),text);assert.ok(await sendButton.isDisabled());
        await draft.press('Enter');assert.equal((await submissions()).length,1);
        await send({...sent[0],type:'queue/receipt',accepted:true,kind:'saved'});
        await draft.fill('光标已在末尾');await draft.press('ArrowRight');await draft.press('Enter');
        assert.equal((await submissions()).length,2);assert.deepEqual(errors,[]);
        console.log('OK composer Enter',area,width);
    } finally {await p.close();}
}
module.exports={withFixtureQueue,openQueuePage,applyTheme,themes,completeLabels,checkComposerEnter};
if (require.main===module) (async()=>{
const {chromium}=require(process.env.PLAYWRIGHT_PATH || 'playwright');
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true});try{
for(const area of ['sidebar-chat','left-chat','editor-chat'])for(const width of [320,760]){
await checkComposerEnter(browser,area,width);
const {p,errors,send,panel,draft,sendButton}=await openQueuePage(browser,area,width);
// Both lists start folded; opening either one must not dispatch an operation.
assert.ok(await p.locator('[data-role=task-panel]').isHidden());
const item={itemId:'b',sequence:2,revision:1,state:'waiting',text:'后续任务：'.repeat(40)};
const active={itemId:'a',sequence:1,revision:1,state:'running',text:'检查移动端导航，并在窄屏下验证实际布局'};
const snapshot=(v,items,paused=null)=>send({type:'queue/snapshot',snapshot:{queueId:'q',version:v,items,paused}});
await send({type:'i18n/update',language:'zh-cn'});
await send({type:'chat/running',running:true});
const stop=panel.locator('[data-queue-action=stop]');
assert.ok(await stop.isVisible(),'a running task can still stop before the first queue snapshot');
assert.equal(await sendButton.getAttribute('data-mode'),'send');assert.equal(await sendButton.textContent(),'↑');assert.ok(await sendButton.isDisabled());
const count=panel.locator('.task-queue__count');
assert.equal(await count.innerText(),'1','a live run counts even before a snapshot');
// Use the same running task and progress ratio as the mobile card; no real queue or CLI is connected.
const card=p.locator('[data-role=task-panel]'),flow=card.locator('[data-role=task-flow-todo-panel]');
const flowToggle=flow.locator('button'),meter=flow.locator('progress');
const steps=Array.from({length:44},(_,i)=>({id:'step-'+i,title:i===10?'核对工作区状态':'检查任务 '+(i+1),description:i===1?'VeryLongDescription'.repeat(18):'',status:i<10?'completed':i===10?'in_progress':i===11?'blocked':'pending'}));
const showFlow=tasks=>send({type:'taskFlow/status',snapshot:tasks?{workflow:{title:'Fixture',tasks}}:null});
await snapshot(0,[active]);await showFlow(steps);
assert.equal(await count.innerText(),'1');assert.equal(await flowToggle.getAttribute('aria-expanded'),'false');
assert.equal(await flow.locator('[role=listitem]').count(),0);assert.equal(await flow.locator('.task-panel__count').innerText(),'10/44');
assert.equal(await flow.locator('.task-flow__current').innerText(),steps[10].title);
assert.ok(await meter.evaluate(e=>e.value===10 && e.max===44 && e.offsetHeight===3));
assert.ok(await card.evaluate(el=>{const parts=el.querySelectorAll('.task-panel__heading');return parts.length===2 && Math.abs(parts[0].getBoundingClientRect().left-parts[1].getBoundingClientRect().left)<1;}));
if(process.env.QUEUE_SHOTS)await card.screenshot({path:path.join(process.env.QUEUE_SHOTS,`folded-${area}-${width}.png`)});
await snapshot(1,[active,item]);
const toggle=panel.locator('[data-queue-action=toggle]');
assert.equal(await count.innerText(),'2','one active row plus one waiting item');
assert.equal(await toggle.getAttribute('aria-expanded'),'false');assert.equal(await panel.locator('li').count(),0);assert.ok(await stop.isVisible());
await flowToggle.hover();await flowToggle.click();
assert.equal(await flow.locator('[role=listitem]').count(),44);assert.equal(await panel.locator('li').count(),0);
const flowList=flow.locator('[role=list]');
assert.ok(await flowList.evaluate(el=>{el.scrollTop=80;return el.scrollTop>0 && el.scrollWidth<=el.clientWidth+1;}));
await showFlow(steps.map((step,i)=>i===10?{...step,status:'completed'}:step));
assert.equal(await flow.locator('.task-panel__count').innerText(),'11/44');
assert.ok(await flowList.evaluate(el=>el.scrollTop>0));
await toggle.click();assert.equal(await panel.locator('li:visible').count(),2);
assert.equal(await flowToggle.getAttribute('aria-expanded'),'true');
assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().bottom<=document.querySelector('.composer-box').getBoundingClientRect().top));
await flowToggle.press('Enter');assert.equal(await flowList.count(),0);assert.equal(await toggle.getAttribute('aria-expanded'),'true');
await showFlow(null);assert.equal(await flow.count(),0);assert.ok(await panel.isVisible());
const pause=panel.locator('[data-queue-action=pause]');
await pause.click();assert.equal(await p.evaluate(()=>requests.at(-1).type),'queue/pause');
await snapshot(2,[active,item],'manual');await pause.click();assert.equal(await p.evaluate(()=>requests.at(-1).type),'queue/resume');
await snapshot(3,[active,item]);
const edit=panel.locator('[data-queue-action=begin]');await edit.hover();await edit.click();assert.equal(await p.evaluate(()=>requests.at(-1).action),'begin');
await snapshot(4,[active,{...item,revision:2,state:'editing'}]);
const field=panel.locator('textarea');await field.fill('已修改的待办');
await field.evaluate(el=>el.setSelectionRange(1,3));
await snapshot(5,[active,{...item,revision:2,state:'editing'}]);
assert.deepEqual(await field.evaluate(el=>[el.value,el.selectionStart,el.selectionEnd,el===document.activeElement]),['已修改的待办',1,3,true]);
await panel.locator('[data-queue-action=cancel]').click();assert.equal(await p.evaluate(()=>requests.at(-1).action),'cancel');
await snapshot(6,[active,item]);
// Shift+Enter inserts a newline. A composing Enter must not become either a send or a stop.
await draft.fill('第一行');await draft.press('Shift+Enter');await p.keyboard.insertText('第二行');assert.equal(await draft.inputValue(),'第一行\n第二行');await draft.dispatchEvent('keydown',{key:'Enter',isComposing:true,keyCode:229});assert.equal(await p.evaluate(()=>requests.filter(m=>m.type==='queue/submit'||m.type==='user/cancel').length),0);
const ring=p.locator('.composer-running-ring');
assert.equal(await ring.evaluate(el=>getComputedStyle(el,'::before').animationName),'lls-input-working-border-spin');
const pathPrompt='/Users/fixture/test-1/example.png再看下这个';
await draft.fill(pathPrompt);await sendButton.click();
const sub=await p.evaluate(()=>requests.filter(m=>m.type==='queue/submit').at(-1));assert.equal(sub.text,pathPrompt);assert.deepEqual(sub.attachments,[]);assert.ok(await sendButton.isDisabled());
const nextPathPrompt='/Users/fixture/test-1/下一张.png 再看下这个';
await draft.fill(nextPathPrompt);await draft.press('Enter');
assert.equal(await p.evaluate(()=>requests.filter(m=>m.type==='queue/submit').length),1,'do not send again before the receipt');
await send({...sub,type:'queue/receipt',accepted:true,kind:'saved'});assert.equal(await draft.inputValue(),nextPathPrompt);assert.ok(await sendButton.isEnabled());
await draft.press('Enter');
const last=await p.evaluate(()=>requests.filter(m=>m.type==='queue/submit').at(-1));assert.equal(last.text,nextPathPrompt);
await send({...last,type:'queue/receipt',accepted:true,kind:'saved'});assert.equal(await draft.inputValue(),'');assert.ok(await sendButton.isDisabled());
await draft.fill('/compact 保留重点');await sendButton.click();
const command=await p.evaluate(()=>requests.filter(m=>m.type==='queue/submit').at(-1));
await send({...command,type:'queue/receipt',accepted:false,kind:'saved'});assert.ok(await sendButton.isEnabled());assert.equal(await draft.inputValue(),'/compact 保留重点');
const toast=p.locator('[data-role=chat-toast]');
await send({type:'toast',level:'warn',text:'斜杠命令只能在会话空闲时直接发送，草稿已保留。'});
await p.waitForFunction(()=>getComputedStyle(document.querySelector('[data-role=chat-toast]')).opacity==='1');
assert.equal(await toast.getAttribute('aria-hidden'),'false');
const toastBounds=await toast.boundingBox();assert.ok(toastBounds && toastBounds.x>=0 && toastBounds.x+toastBounds.width<=width && toastBounds.y>=0);
if(process.env.QUEUE_SHOTS && area==='sidebar-chat') await p.screenshot({path:path.join(process.env.QUEUE_SHOTS,`queue-warning-${width}.png`)});
await draft.fill('最后看一下对齐');
assert.equal(await p.evaluate(()=>requests.some(m=>m.type==='user/cancel')),false);
assert.equal(await ring.evaluate(el=>getComputedStyle(el,'::before').animationName),'lls-input-working-border-spin');
const metrics=await panel.evaluate(el=>{const box=el.getBoundingClientRect(),composer=document.querySelector('.composer-box').getBoundingClientRect(),text=el.querySelector('li[data-state="waiting"] .task-queue__text');return {width:box.width,overflow:Math.max(el.scrollWidth-el.clientWidth,el.querySelector('ol').scrollWidth-el.querySelector('ol').clientWidth),above:box.bottom<composer.top,truncated:text.scrollWidth>text.clientWidth};});
assert.ok(metrics.above);assert.ok(metrics.overflow<=1);assert.ok(metrics.truncated);
if(process.env.QUEUE_SHOTS && area==='sidebar-chat') await p.locator('[data-role=composer-shell]').screenshot({path:path.join(process.env.QUEUE_SHOTS,`queue-${width}.png`)});
// Compare the queue's pills to the existing composer attachment bar, then drive real edit/preview controls.
const longName='项目界面截图与验收记录-'.repeat(20)+'.png';
const saved={resourceId:'saved-image',name:longName,image:true};
const editable={...item,revision:3,attachments:[saved]};
await snapshot(7,[active,editable]);
// The optional current file belongs to the draft, not to the queue or its saved attachments.
const context=p.locator('[data-role=context-panel]');
const pending=context.locator('.attachment-pill--pending');
const currentName='current-file-'.repeat(6)+'.json';
await send({type:'composer/defaultAttachment',attachment:{path:'/fixture/'+currentName,name:currentName}});
await pending.hover();
if(process.env.QUEUE_SHOTS) await p.locator('[data-role=composer-shell]').screenshot({path:path.join(process.env.QUEUE_SHOTS,`pending-${area}-${width}.png`)});
/** Check actual panel positions as well as adjacency, including when the queue is collapsed. */
async function checkDraftPosition() {
    const [queue,files,box]=await Promise.all([panel.boundingBox(),context.boundingBox(),p.locator('.composer-box').boundingBox()]);
    assert.ok(queue && files && box && queue.y+queue.height<=files.y && files.y+files.height<=box.y,'queue → draft files → composer');
    assert.ok(await context.evaluate(el=>el.nextElementSibling?.matches('.composer-box') && el.scrollWidth<=el.clientWidth+1));
}
await checkDraftPosition();
assert.ok(await pending.locator('.attachment-pill__label').evaluate(el=>el.scrollWidth>el.clientWidth));
await toggle.click();await checkDraftPosition();await pending.click();
assert.equal(await pending.count(),0);
await toggle.click();await checkDraftPosition();
await context.locator('.attachment-pill__remove').click();
await send({type:'composer/addAttachments',attachments:[{path:'/fixture/reference.png',name:'参考截图.png'}]});
const row=panel.locator('li[data-item-id=b]');
const request=type=>p.evaluate(type=>requests.findLast(m=>m.type===type),type);
const imageButton=row.locator('[data-queue-action=preview]');
await imageButton.hover(); await imageButton.click();
const previewRequest=await request('queue/preview');
const imageUrl='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5REAAAAASUVORK5CYII=';
await send({...previewRequest,type:'queue/previewResult',requestId:'wrong',image:{imageUrl,alt:longName}});
assert.equal(await row.locator('img').count(),0);
await send({...previewRequest,type:'queue/previewResult',image:{imageUrl,alt:longName}});
assert.ok(await row.locator('img').isVisible());
const pills=await row.evaluate(el=>{const preview=el.querySelector('.task-queue__preview-button'), card=el.closest('.task-queue'), original=document.querySelector('[data-role=attachments] .attachment-pill'), pill=preview.closest('.attachment-pill');return {overflow:card.scrollWidth-card.clientWidth,truncated:preview.scrollWidth>preview.clientWidth,matched:getComputedStyle(original).borderRadius===getComputedStyle(pill).borderRadius};});
assert.ok(pills.overflow<=1 && pills.truncated && pills.matched);
if(process.env.QUEUE_SHOTS) await p.screenshot({path:path.join(process.env.QUEUE_SHOTS,`attachments-${area}-${width}.png`)});
await row.locator('[data-queue-action=begin]').click();
const editSnapshot={...editable,state:'editing',revision:4};
await snapshot(8,[active,editSnapshot]);
await row.locator('[data-queue-action=pick]').click(); const cancelledPicker=await request('queue/pick');
await row.locator('[data-queue-action=remove-attachment]').click();
await row.locator('[data-queue-action=cancel]').click();
await snapshot(9,[active,{...editable,revision:5}]);
await send({...cancelledPicker,type:'queue/picked',attachments:[{path:'/fixture/stale.txt',name:'不得显示.txt'}]});
assert.equal(await p.getByText('不得显示.txt',{exact:true}).count(),0);
assert.ok(await row.locator('[data-queue-action=preview]').isVisible());
await row.locator('[data-queue-action=begin]').click(); await snapshot(10,[active,{...editSnapshot,revision:6}]);
await row.locator('[data-queue-action=pick]').click(); const picker=await request('queue/pick');
const freshFile={path:'/fixture/next.txt',name:'替换后的报告.txt'};
await send({...picker,type:'queue/picked',attachments:[freshFile]});
assert.ok(await row.getByText(freshFile.name,{exact:true}).isVisible());
await row.locator('[data-queue-action=remove-attachment]').first().click();
await row.locator('textarea').fill('B′');
await row.locator('[data-queue-action=save]').click();
const savedEdit=await request('queue/edit'); assert.equal(savedEdit.text,'B′'); assert.deepEqual(savedEdit.attachments,[freshFile]);
assert.equal(await draft.inputValue(),'最后看一下对齐');
await snapshot(11,[active,{...editable,revision:7,text:'B′',attachments:[]}]);
// A changed attachment list (even with unchanged text) belongs to a newer draft.
await sendButton.click();const sentAttachments=await request('queue/submit');
assert.ok(sentAttachments.attachments.some(a=>a.name==='参考截图.png'));
await send({type:'composer/addAttachments',attachments:[{path:'/fixture/late.txt',name:'新草稿文件.txt'}]});
await send({...sentAttachments,type:'queue/receipt',accepted:true,kind:'saved'});
assert.equal(await draft.inputValue(),'最后看一下对齐');
assert.ok(await p.getByText('新草稿文件.txt',{exact:true}).isVisible());
await sendButton.click();const newDraft=await request('queue/submit');
await send({...newDraft,type:'queue/receipt',accepted:true,kind:'saved'});assert.equal(await draft.inputValue(),'');
await draft.fill('最后看一下对齐');
// The existing square stops only the visible turn. No UI-generated pause, resume or replay.
const startStop=await p.evaluate(()=>requests.length);
await stop.hover();assert.ok(await stop.getAttribute('title'));
await stop.click();assert.deepEqual(await p.evaluate(()=>requests.at(-1)),{type:'user/cancel',queueItemId:active.itemId});
await send({type:'chat/running',running:false});assert.equal(await stop.isVisible(),false);assert.equal(await ring.isVisible(),false);assert.ok(await sendButton.isEnabled());
// The previous item is gone. The same edited successor moves from #2 to #1.
assert.deepEqual(await panel.locator('.task-queue__sequence').allTextContents(),['#1','#2']);
await snapshot(12,[{...editable,sequence:1,state:'running',revision:7,text:'B′'}]);
assert.deepEqual(await panel.locator('.task-queue__sequence').allTextContents(),['#1']);
await send({type:'chat/running',running:true});assert.ok(await stop.isVisible());
assert.equal(await panel.locator('.task-queue__paused').count(),0);assert.equal(await draft.inputValue(),'最后看一下对齐');
if(process.env.QUEUE_SHOTS)await panel.screenshot({path:path.join(process.env.QUEUE_SHOTS,`after-stop-${area}-${width}.png`)});
await stop.click();await send({type:'chat/running',running:false});await snapshot(13,[]);
assert.ok(await panel.isHidden());await sendButton.click();const nextDraft=await request('queue/submit');
assert.equal(nextDraft.text,'最后看一下对齐');
assert.deepEqual(await p.evaluate(n=>requests.slice(n).filter(m=>['user/cancel','queue/submit','queue/pause','queue/resume'].includes(m.type)).map(m=>m.type),startStop),['user/cancel','user/cancel','queue/submit']);
await send({...nextDraft,type:'queue/receipt',accepted:true,kind:'saved'});
await snapshot(14,[{...active,itemId:'fresh',text:nextDraft.text}]);
assert.equal(await toggle.getAttribute('aria-expanded'),'false');assert.equal(await count.innerText(),'1');
assert.equal(await panel.locator('li').count(),0);await toggle.click();
assert.deepEqual(await panel.locator('.task-queue__sequence').allTextContents(),['#1']);
await draft.fill('   ');assert.ok(await sendButton.isDisabled());
if (area === 'left-chat') {
    // Show the same failed task and old transcript before and after a model repair, without a send.
    const oldReply = '保留之前的并行回复';
    await send({type:'message/append',message:{id:'old-reply',role:'assistant',createdAt:1,segments:[{kind:'markdown',text:oldReply}]}});
    const failed = {...item,sequence:1,state:'failed',text:'失败时保留这条任务正文'};
    await snapshot(15,[failed],'failed');
    await send({type:'toast',level:'warn',text:'并行任务未发送：当前模型已禁用或不存在。请点输入框下方的「普通」选择可用模型。'});
    await p.waitForFunction(()=>getComputedStyle(document.querySelector('[data-role=chat-toast]')).opacity==='1');
    const failure = panel.locator('li[data-state=failed]');
    // Compare the workflow pause with the existing model warning in the same left pane.
    const warningStyle = () => toast.evaluate(el => {
        const s = getComputedStyle(el);
        return [s.fontSize, s.color, s.borderColor, s.padding, s.borderRadius];
    });
    const reference = await warningStyle();
    const { getLlsCcaiTaskTexts } = require('../out/llsTask/messages');
    await showFlow(steps.map((step,i)=>({...step,status:i<13?'completed':i===13?'in_progress':'pending'})));
    assert.equal(await flow.locator('.task-panel__count').innerText(),'13/44');
    for (const language of ['zh-cn','de','fr','en','ja','ko','zh-tw']) {
        const text = getLlsCcaiTaskTexts(language).missingToolCircuitBreaker;
        await send({type:'toast',level:'warn',text});
        assert.equal(await toast.innerText(),text);
        assert.deepEqual(await warningStyle(),reference);
        assert.ok(await toast.evaluate(el=>{
            const r=el.getBoundingClientRect();
            return r.x>=0 && r.right<=innerWidth+1 && r.top>=0 && el.scrollWidth<=el.clientWidth+1;
        }));
    }
    await send({type:'toast',level:'warn',text:getLlsCcaiTaskTexts('zh-cn').missingToolCircuitBreaker});
    await flowToggle.hover();await flowToggle.click();
    assert.equal(await flow.locator('[role=listitem]').count(),44);
    await flowToggle.click();
    if(process.env.QUEUE_SHOTS) await p.screenshot({path:path.join(process.env.QUEUE_SHOTS,`workflow-pause-${width}.png`)});
    await showFlow(null);
    assert.ok(await failure.getByText(failed.text,{exact:true}).isVisible());
    assert.ok(await p.getByText(oldReply,{exact:true}).isVisible());
    await failure.locator('[data-queue-action=copy]').click();
    const copy = await p.evaluate(()=>requests.filter(m=>m.type==='clipboard/write').at(-1));assert.equal(copy.text,failed.text);
    await send({type:'clipboard/result',requestId:copy.requestId,ok:true});
    const model = {providerId:'p',providerName:'本地夹具',modelId:'valid',displayName:'可用模型'};
    const models = currentNormal => send({type:'models/snapshot',normalModels:[model],taskFlowModels:[model],compactionModels:[model],currentNormal});
    await models({providerId:'p',modelId:'disabled'});
    const before = await p.evaluate(()=>requests.filter(m=>m.type==='queue/submit').length);
    await p.locator('[data-role=composer-normal-chip]').click();
    const dialog = p.locator('[data-role=model-picker]');
    await dialog.locator('[data-role=model-picker-normal-select]').selectOption('p/valid');
    await dialog.locator('[data-role=model-picker-save]').click();
    const choice = await p.evaluate(()=>requests.filter(m=>m.type==='models/applyPair').at(-1));
    assert.deepEqual(choice.normal,{providerId:'p',modelId:'valid'});
    await models(choice.normal);
    await snapshot(16,[failed]);
    assert.ok(await failure.getByText(failed.text,{exact:true}).isVisible());
    assert.ok(await p.getByText(oldReply,{exact:true}).isVisible());
    assert.equal(await p.evaluate(()=>requests.filter(m=>m.type==='queue/submit').length),before);
    if(process.env.QUEUE_SHOTS) await p.screenshot({path:path.join(process.env.QUEUE_SHOTS,`parallel-failure-${width}.png`)});
    await failure.locator('[data-queue-action=remove]').click();
    assert.equal(await p.evaluate(()=>requests.filter(m=>m.type==='queue/edit').at(-1).action),'remove');
}
// Reference for the mini-program: review a paused original without submitting its text again.
await send({type:'queue/snapshot',snapshot:{queueId:'q',version:17,paused:'unknown',unknownId:'fixture-review',items:[{...active,state:'unknown',text:'继续'},{...item,text:'继续。'}]}});
assert.equal(await count.innerText(),'2');
if(await toggle.getAttribute('aria-expanded')==='true')await toggle.click();
assert.equal(await panel.locator('li').count(),0);
const reviewed=panel.getByRole('button',{name:'已核对，跳过该项并继续'});
await reviewed.hover();assert.ok(await reviewed.isEnabled());
if(process.env.QUEUE_SHOTS && area==='left-chat')await panel.screenshot({path:path.join(process.env.QUEUE_SHOTS,`desktop-review-${width}.png`)});
await reviewed.click();assert.equal((await request('queue/resume')).acknowledgeUnknown,'fixture-review');
const hold=panel.locator('[data-queue-action=hold]');
await hold.hover();await hold.click();assert.equal((await request('queue/reviewStop')).executionId,'fixture-review');
await send({type:'queue/snapshot',snapshot:{queueId:'q',version:18,idleId:'idle-original',items:[active,item]}});
await hold.click();assert.equal((await request('queue/stopItem')).executionId,'idle-original');
await send({type:'queue/snapshot',snapshot:{queueId:'q',version:19,paused:'remote-unavailable',items:[item]}});
assert.equal(await hold.count(),0);assert.ok(await panel.getByText(/连接.*保留/).isVisible());
assert.ok(await panel.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
if(process.env.QUEUE_SHOTS)await panel.screenshot({path:path.join(process.env.QUEUE_SHOTS,`offline-${area}-${width}.png`)});
// A new owner, a cleared workflow and new work after idle must never inherit open details.
await snapshot(20,[]);assert.ok(await card.isHidden());
await showFlow(steps);assert.equal(await flowToggle.getAttribute('aria-expanded'),'false');
await snapshot(21,[{...active,state:'dispatching'},item,{...item,itemId:'c',sequence:3,state:'editing',editableHere:false},
    {...item,itemId:'f',sequence:4,state:'failed'},{...item,itemId:'s',sequence:5,state:'cancelled'}]);
assert.equal(await count.innerText(),'3');assert.equal(await toggle.getAttribute('aria-expanded'),'false');
await toggle.click();await flowToggle.click();
await send({type:'queue/snapshot',snapshot:{queueId:'another',version:1,paused:null,items:[active]}});
assert.equal(await count.innerText(),'1');assert.equal(await toggle.getAttribute('aria-expanded'),'false');
assert.equal(await flowToggle.getAttribute('aria-expanded'),'false');
await send({type:'chat/running',running:true});
const startActions=await p.evaluate(()=>requests.filter(m=>m.type.startsWith('queue/') || m.type==='user/cancel').length);
const sample=[{id:'a',title:'确认工作区状态',status:'completed'},{id:'b',title:'同步任务流列表',status:'in_progress',description:'核对主区和并行区的显示进度。'},
    {id:'c',title:'检查窄屏下的按钮',status:'pending'},{id:'d',title:'等待确认',status:'blocked'}];
await showFlow(sample);
await send({type:'queue/snapshot',snapshot:{queueId:'another',version:2,paused:null,items:[active,{...item,text:'检查任务完成后的显示'}]}});
await p.mouse.move(2,2);
if(area==='sidebar-chat') {
    // Render the actual VS Code theme variables in both contrast modes without changing any user settings.
    for(const theme of ['vscode-light','vscode-dark','vscode-high-contrast']) {
        await p.evaluate(theme=>{
            document.body.classList.remove('vscode-dark','vscode-light','vscode-high-contrast');document.body.classList.add(theme);
            const colors=theme==='vscode-light'?['#f3f3f3','#ffffff','#202020','#5f5f5f','#cecece','#166534','#8a5200','#bd271e','#145a91']:
                theme==='vscode-high-contrast'?['#000','#000','#fff','#fff','#fff','#83ffb6','#ffff00','#ff9090','#8edcff']:
                ['#1e1e1e','#252526','#e1e1e1','#aeaeae','#464646','#83ce9b','#e5bf70','#f48771','#76b8ef'];
            ['editor-background','editorWidget-background','foreground','descriptionForeground','panel-border','testing-iconPassed','notificationsWarningIcon-foreground','testing-iconFailed','notificationsInfoIcon-foreground'].forEach((key,i)=>document.documentElement.style.setProperty('--vscode-'+key,colors[i]));
        },theme);
        await showFlow(sample);
        if(process.env.QUEUE_SHOTS)await card.screenshot({path:path.join(process.env.QUEUE_SHOTS,`panel-${theme}-${width}.png`)});
        await flowToggle.click();await toggle.click();await p.mouse.move(2,2);
        assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && el.querySelectorAll('[role=listitem]').length===4));
        if(process.env.QUEUE_SHOTS)await card.screenshot({path:path.join(process.env.QUEUE_SHOTS,`details-${theme}-${width}.png`),animations:'disabled'});
        await toggle.click();await flowToggle.click();
    }
    const long=sample.map(step=>step.id==='b'?{...step,title:'UnbrokenStep'.repeat(50)}:step);
    await showFlow(long);
    for(const language of ['en','zh-tw','fr','ja','ko','de','zh-cn']) {
        await send({type:'i18n/update',language});
        assert.equal(await toggle.getAttribute('aria-expanded'),'false');assert.equal(await flowToggle.getAttribute('aria-expanded'),'false');
        assert.ok(await flow.locator('.task-flow__current').evaluate(n=>n.scrollWidth>n.clientWidth && getComputedStyle(n).textOverflow==='ellipsis'));
        assert.ok(await card.evaluate(n=>[n,...n.querySelectorAll('button')].every(e=>e.scrollWidth<=e.clientWidth+1)));
        assert.ok(await stop.isVisible());
    }
}
assert.equal(await p.evaluate(()=>requests.filter(m=>m.type.startsWith('queue/') || m.type==='user/cancel').length),startActions);
await showFlow(null);await send({type:'chat/running',running:false});
await send({type:'queue/snapshot',snapshot:{queueId:'another',version:3,paused:null,items:[]}});
assert.ok(await card.isHidden());
{
    // Compare a recovered tool with the real live and completed badges in the same conversation.
    const tools=['success','running','interrupted'].map((status,i)=>({kind:'tool',id:'tool-'+i,tool:{name:'Bash',status,input:{command:'fixture '.repeat(60)}}}));
    await send({type:'session/init',replace:true,messages:[{id:'restored',role:'assistant',segments:tools,createdAt:1}]});
    const card=p.locator('[data-tool-status=interrupted]'),button=card.locator('button').first();
    await button.waitFor();await button.hover();assert.equal(await card.locator('.toolStatusBadge_ZUQaOA').innerText(),'已中断');
    assert.equal(await p.locator('[data-tool-status=running]').count(),1);
    assert.equal(await p.locator('[data-tool-status=success]').count(),1);
    assert.ok(await card.evaluate(n=>n.scrollWidth<=n.clientWidth+1));
    await button.click();assert.equal(await button.getAttribute('aria-expanded'),'true');
    assert.ok(await card.evaluate(n=>n.scrollWidth<=n.clientWidth+1 && document.documentElement.scrollWidth<=innerWidth+1));
    await button.click();assert.equal(await button.getAttribute('aria-expanded'),'false');
    if(process.env.QUEUE_SHOTS)await p.screenshot({path:path.join(process.env.QUEUE_SHOTS,`interrupted-${area}-${width}.png`)});
}
assert.deepEqual(errors,[]);console.log(area,width+'px:',metrics,'paint, hover, edit, send, stop, review and composer animation passed');
// Only the legacy fixtures above use compact live numbering and a folded first snapshot.
const fixture=await batchFixture(area);
p.setDefaultTimeout(5000);
for(const theme of Object.keys(themes)) {
    try {
        await checkBatch({p,area,width,theme,fixture,send,showFlow,flow,flowToggle,panel,draft,sendButton,request,imageUrl});
        assert.deepEqual(errors,[]);
    } catch(error) {
        if(process.env.QUEUE_SHOTS)await p.screenshot({path:path.join(process.env.QUEUE_SHOTS,`failed-${area}-${width}-${theme}.png`)});
        throw error;
    }
}
await p.close();}
}finally{await browser.close();}})().catch(e=>{console.error(e);process.exitCode=1;});
