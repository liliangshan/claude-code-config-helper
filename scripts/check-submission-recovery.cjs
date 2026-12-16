/** @file R06: actual desktop renderers, isolated queue writers and controlled stream-json transports. */
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {openQueuePage,applyTheme,themes,completeLabels}=require('./check-main-task-queue.cjs');

// The outer runner gives each renderer its own process, home, workspace and config.
async function owner(f,area){
    if(area==='main')return {...f,read:()=>f.queue.boundMainQueue(),dispose:async()=>{},
        remount:async()=>{
            const target=f.host.target;
            f.host.target={...target,webview:{...target.webview}};f.host.history=undefined;
            await f.start();
        }};
    const {EditorConversationStore}=require('../out/editorChat/store');
    const {EditorChatRuntime}=require('../out/editorChat/runtime');
    const {ChatCliConfigService}=require('../out/chat/cli/cliConfig');
    const {retainEditorOwner}=require('../out/editorChat/localOwners');
    const conversationId=randomUUID(),store=new EditorConversationStore(f.cwd,conversationId);
    const data={version:1,cwd:f.cwd,conversationId,title:'Fixture',revision:0,createdAt:1,updatedAt:1,lastRunState:'idle',messages:[],
        settings:{normalModel:'p/m',taskFlowModel:'',compactionModel:'',reasoningEffort:'auto',permissionMode:'acceptEdits',
            cacheTtl:'default',codePreviewEnabled:false,autoCompactEnabled:false,subagentsEnabled:false}};
    await store.acquire();await store.save(data);
    const view=area+':fixture',panel={webview:f.host.target.webview};
    ChatCliConfigService.prototype.getConfig=()=>({cliPath:'offline',cliEnv:{CLAUDE_CONFIG_DIR:f.config}});
    const runtime=new EditorChatRuntime(data,store,panel,{getResolvedUiLanguage:()=>'zh-cn',listProviders:()=>[]},async()=>{},async()=>{});
    runtime.ensureCli=async()=>{runtime.adapter=f.cli.adapter;};
    const dispose=retainEditorOwner(runtime,view,panel);
    const start=()=>runtime.ready(false,view);
    return {...f,dispose,start,runtime,view,read:()=>runtime.boundQueue(),handle:m=>runtime.receive(m,view),
        finish:()=>runtime.onEvent({type:'done',turnFinished:true,turnResult:{isError:false}}),
        remount:async()=>{await runtime.detachQueueEditor(view);await start();}};
}

async function check(f,area,width,browser,clock){
    const name=area==='main'?'sidebar-chat':area+'-chat';
    const {writeBarrier}=require('../out/chatQueue/__tests__/controlledCli');
    const paths=['one.txt','two.txt'].map(n=>path.join(f.cwd,n));
    await Promise.all(paths.map((file,i)=>fs.writeFile(file,'fixture-'+i,{flag:'wx'})));
    let p,send,draft,sendButton,errors,cursor=0,held=[],queries=0,submits=0,latest=0;
    const mount=async state=>{
        ({p,send,draft,sendButton,errors}=await openQueuePage(browser,name,width,state));
        p.setDefaultTimeout(3500);await p.evaluate(clock);
        await applyTheme(p,'dark');
    };
    const drain=async(drop=false)=>{
        while(cursor<f.frames.length){
            const m=f.frames[cursor++];
            if(drop && m.type==='queue/receipt')held.push(m);else await send(m);
        }
    };
    const outgoing=async()=>{
        const req=await p.evaluate(()=>window.requests.splice(0));
        const commands=[];
        for(const m of req){
            if(m.type==='editorSession/draft' || m.type==='composer/pendingDraft' || m.type==='composer/recoverDraft')await f.handle(m);
            if(m.type==='mainHistory/latest'){latest++;await f.handle(m);}
            if(m.type==='queue/submit'){submits++;commands.push(m);}
            if(m.type==='queue/submissionStatus'){
                assert.ok(!['text','attachments','path','executionId'].some(k=>k in m));queries++;commands.push(m);
            }
        }
        return commands;
    };
    const take=async type=>{const a=await outgoing();assert.deepEqual(a.map(m=>m.type),['queue/'+type]);return a[0];};
    const none=async()=>assert.equal((await outgoing()).length,0);
    const tick=ms=>p.evaluate(ms=>window.tick(ms),ms);
    const bar=()=>p.locator('[data-role=submission-status]');
    const phase=async state=>{assert.ok(await bar().isVisible());assert.equal(await bar().getAttribute('data-state'),state);};
    const action=name=>bar().locator(`[data-submission-action=${name}]`);
    const shot=async(label,theme='dark',language='zh-cn')=>{
        if(process.env.HISTORY_SHOTS)await p.screenshot({animations:'disabled',path:path.join(process.env.HISTORY_SHOTS,`R06-${area}-${width}-${theme}-${language}-${label}.png`)});
    };
    const add=i=>send({type:'composer/addAttachments',attachments:[{path:paths[i],name:i?'revision-two.txt':'revision-one.txt'}]});
    const original='draft A',replacement='draft B';
    await mount();await f.start();await drain();await send({type:'i18n/update',language:'zh-cn'});
    await tick(6000);await send({type:'request/recovery',state:{state:'exhausted',attemptsUsed:5}});
    const reference=p.locator('#requestRecoveryStatus');assert.ok(await reference.isVisible());
    const font=await reference.evaluate(n=>getComputedStyle(n).fontSize);
    await reference.locator('button').hover();await shot('reference');await send({type:'request/recovery',state:null});
    const q=await f.read(),before=q.version;
    await draft.fill(original);await add(0);await sendButton.click();
    const first=await take('submit');assert.ok(first.receiptKey && first.viewGeneration && first.attachments.length===1);
    const gate=writeBarrier(),storage=q.store.attachments,prepare=storage.prepare;
    storage.prepare=async function(...args){await gate.hold();return prepare.apply(this,args);};
    const work=f.handle(first);
    try{
        await Promise.race([gate.entered,work.then(()=>assert.fail('preparation barrier'))]);
        await tick(4999);await none();await tick(1);await phase('checking');await shot('checking');
        const preparing=await take('submissionStatus');await f.handle(preparing);await drain();await phase('processing');
        assert.equal(q.version,before);assert.equal(f.cli.inputs.length,0);assert.ok(await action('another').isDisabled());
        await draft.fill(replacement);await p.locator('[data-role=attachments] .attachment-pill__remove').click();await add(1);
        await draft.press('Enter');await none();assert.ok(await sendButton.isDisabled());
    }finally{gate.release();await work;storage.prepare=prepare;}
    await drain(true);assert.equal(held.length,1);assert.ok(held[0].accepted && held[0].kind==='saved');
    await f.finish();await drain(true);assert.equal(f.cli.inputs.length,1);
    assert.equal(f.snapshot().items.length,0);assert.equal(f.snapshot().batch.completed,1);
    const complete=q.snapshot(),boundaries=f.live.messages.map(m=>m.id);
    const state=await p.evaluate(()=>window.pageState);
    assert.deepEqual(Object.keys(state.pendingSubmission).sort(),['direct','id','queueId','receiptKey','revision']);
    await tick(10000);const old=await take('submissionStatus');assert.ok(old.requestId!==first.submissionId);
    await f.handle(old);const reply=f.frames.at(-1);assert.equal(reply.state,'saved');cursor=f.frames.length;
    assert.equal(errors.length,0);await p.close();await mount(state);await f.remount();await drain();
    const again=await take('submissionStatus');assert.notEqual(again.viewGeneration,first.viewGeneration);
    assert.equal(again.submissionId,first.submissionId);assert.equal(again.receiptKey,first.receiptKey);
    await drain();await send({type:'i18n/update',language:'zh-cn'});await send(reply);await phase('checking');assert.ok(await sendButton.isDisabled());
    await f.handle(again);await drain();await phase('saved');await shot('saved');
    assert.equal(await draft.inputValue(),replacement);assert.ok(await sendButton.isEnabled());
    await send(held[0]);await send({...reply,viewGeneration:again.viewGeneration});await none();await drain();
    await f.handle({...first,viewGeneration:again.viewGeneration,text:'replacement',receiptKey:randomUUID()});await drain();
    assert.equal(await draft.inputValue(),replacement);assert.ok(await sendButton.isEnabled());
    assert.equal(f.cli.inputs.length,1);assert.deepEqual(q.snapshot(),complete);assert.deepEqual(f.live.messages.map(m=>m.id),boundaries);
    assert.equal(f.snapshot().paused,null);assert.equal(f.admission.mainLease(),undefined);
    const savedVersion=q.version;
    if(width===320)await draft.press('Enter');else await sendButton.click();
    const second=await take('submit');assert.notEqual(second.submissionId,first.submissionId);
    assert.ok(second.text===replacement && second.attachments.length===1 && second.attachments[0].path===paths[1]);
    await f.handle(second);await drain(true);assert.equal(held.length,2);assert.equal(f.cli.inputs.length,2);
    assert.ok(f.cli.inputs.every((entry,i)=>entry.files.length===1 && entry.files[0]===Buffer.from('fixture-'+i).toString('base64')));
    await tick(5000);const racing=await take('submissionStatus');await f.handle(racing);
    await send(held[1]);await drain();await send(held[1]);await none();await drain();
    assert.equal(await draft.inputValue(),'');assert.equal(await p.locator('[data-role=attachments] .attachment-pill').count(),0);
    assert.ok(latest<=1);await f.finish();await drain();assert.equal(f.cli.inputs.length,2);
    const confirmed={before,savedVersion,nextVersion:q.version,originalStdin:1,lookupStdin:0,nextStdin:1,draftKept:true,filesKept:true,remounted:true};
    // Receipt before the next snapshot, then a delayed copy: only the still-identical draft may clear.
    await draft.fill('attachment only change');await sendButton.click();const probe=await take('submit');
    await add(0);const early={type:'queue/receipt',kind:'saved',accepted:true,viewGeneration:probe.viewGeneration,
        queueId:probe.queueId,submissionId:probe.submissionId,draftRevision:probe.draftRevision,receiptKey:probe.receiptKey};
    await send({...early,receiptKey:first.receiptKey});assert.ok(await sendButton.isDisabled());
    const count=latest;await send(early);await send(early);await none();await drain();
    assert.equal(latest-count,Number(area==='main'));assert.equal(await draft.inputValue(),probe.text);
    assert.equal(await p.locator('[data-role=attachments] .attachment-pill').count(),1);
    await p.locator('[data-role=attachments] .attachment-pill__remove').click();
    await send({type:'queue/snapshot',snapshot:f.snapshot(),viewGeneration:probe.viewGeneration});
    await tick(45000);await none();assert.equal(f.cli.inputs.length,2);
    // Drop the whole next request. Time is a reason to read, not permission to resubmit.
    await draft.fill('not delivered');await draft.press('Enter');const lost=await take('submit');
    const ids=new Set();let last;
    for(const ms of [5000,10000,20000]){
        await tick(ms-1);await none();await tick(1);last=await take('submissionStatus');
        assert.equal(last.submissionId,lost.submissionId);ids.add(last.requestId);
    }
    await tick(60000);await none();assert.equal(ids.size,3);await phase('unknown');
    assert.ok(await action('another').isDisabled());await draft.press('Enter');await none();
    const wrong={...last,type:'queue/submissionState',state:'saved'};
    for(const patch of [{requestId:[...ids][0]},{submissionId:first.submissionId},{viewGeneration:first.viewGeneration},
        {draftRevision:last.draftRevision+1},{queueId:'wrong'},{state:'written'}])await send({...wrong,...patch});
    await phase('unknown');assert.ok(await sendButton.isDisabled());
    for(const theme of Object.keys(themes)){
        await applyTheme(p,theme);const labels=new Set();
        for(const language of Object.keys(completeLabels)){
            await send({type:'i18n/update',language});labels.add(await bar().innerText());
            assert.ok(await bar().evaluate((el,font)=>{
                const input=document.querySelector('[data-role=composer]'),r=input.getBoundingClientRect();
                return getComputedStyle(el).fontSize===font && el.getBoundingClientRect().bottom<=r.top+1 && r.bottom<=innerHeight
                    && [el,...el.children].every(n=>n.scrollWidth<=n.clientWidth+1) && document.documentElement.scrollWidth<=innerWidth+1;
            },font));
            if(language==='de'){
                await action('check').hover();await draft.focus();
                for(let i=0;i<8 && !await action('check').evaluate(n=>n===document.activeElement);i++)await p.keyboard.press('Shift+Tab');
                assert.ok(await action('check').evaluate(n=>n===document.activeElement && n.matches(':focus-visible')));
                await shot('timeout',theme,language);
            }
        }
        assert.equal(labels.size,7);
    }
    await applyTheme(p,'dark');await send({type:'i18n/update',language:'zh-cn'});
    await action('check').press('Space');const manual=await take('submissionStatus');
    await f.handle(manual);await drain();await phase('unknown');assert.ok(await action('another').isEnabled());await shot('unknown');
    await action('another').press('Enter');await none();assert.equal(await draft.inputValue(),'');
    await draft.fill('independent');await action('original').click();assert.equal(await draft.inputValue(),lost.text);
    await draft.press('Enter');await none();assert.ok(await sendButton.isDisabled());
    await action('original').click();assert.equal(await draft.inputValue(),'independent');assert.ok(await sendButton.isEnabled());
    await send({...lost,type:'queue/receipt',kind:'saved',accepted:true});assert.equal(await draft.inputValue(),'independent');
    // A genuine preparation failure is a retryable refusal, not an unknown write.
    await send({type:'composer/addAttachments',attachments:[{path:path.join(f.cwd,'absent.txt'),name:'absent.txt'}]});
    await sendButton.click();const refused=await take('submit');await f.handle(refused);await drain(true);
    await tick(5000);await f.handle(await take('submissionStatus'));await drain();await phase('rejected');
    assert.ok(await sendButton.isEnabled());assert.equal(await draft.inputValue(),'independent');
    assert.equal(q.version,confirmed.nextVersion);assert.equal(f.cli.inputs.length,2);
    await p.locator('[data-role=attachments] .attachment-pill__remove').click();
    // Confirmed and ambiguous direct invocations must not count as normal saved tasks.
    for(const outcome of ['confirm','callbackError']){
        await draft.fill('/compact');await sendButton.click();const cmd=await take('submit');
        f.cli.plan({outcome});await f.handle(cmd);await drain(true);await tick(5000);
        const lookup=await take('submissionStatus');await f.handle(lookup);await drain();
        const ok=outcome==='confirm';await phase(ok?'written':'unknown');
        assert.equal(await draft.inputValue(),ok?'':'/compact');assert.equal(f.cli.inputs.length,ok?3:4);
        if(ok){await f.finish();await drain();}
        else{assert.ok(await action('another').isDisabled());await shot('unconfirmed');}
        await f.handle(cmd);await drain(true);assert.equal(f.cli.inputs.length,ok?3:4);
    }
    // Change owner while the old lookup is outstanding. Neither timer nor reply follows it.
    await action('check').click();const stale=await take('submissionStatus');await draft.fill('retain');
    await send({type:'queue/snapshot',viewGeneration:stale.viewGeneration,snapshot:{queueId:'new',version:1,items:[],paused:null}});
    await send({...stale,type:'queue/submissionState',state:'written'});await tick(60000);await none();
    assert.equal(await draft.inputValue(),'retain');assert.ok(await bar().isHidden());assert.ok(await sendButton.isEnabled());
    assert.equal(errors.length,0);assert.equal(f.cli.inputs.length,4);assert.equal(f.cli.counts().confirmed,3);
    await p.close();
    return {...confirmed,queries,submits,latest,autoChecks:ids.size,lateIgnored:true,unknownProtected:true,
        directConfirmed:1,directUnknown:1,paused:q.snapshot().pausedReason,themes:3,languages:7,errors:0};
}
module.exports.owner=owner;
module.exports.run=async(f,area,width,clock)=>{
    const {chromium}=require(process.env.PLAYWRIGHT_PATH || 'playwright');
    const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
    let context;
    try{context=await owner(f,area);return await check(context,area,width,browser,clock);}
    finally{try{await context?.dispose();}finally{await browser.close();}}
};
