/** @file R08: exercise only controlled files, native fixtures, and local desktop Webviews. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID}=require('node:crypto');
const {owner}=require('./check-submission-recovery.cjs');
const {openQueuePage,applyTheme,themes,completeLabels}=require('./check-main-task-queue.cjs');
const {setTimeout:tick}=require('node:timers/promises');
const encode=rows=>rows.map(r=>JSON.stringify(r)).join('\n')+'\n';
const clean=value=>!/(?:\.attachments[/\\]|attachmentBinding|historyManifest|historyAttachmentIds)/.test(JSON.stringify(value));
const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
async function until(fn){
    const end=Date.now()+4000;
    while(!fn()){if(Date.now()>end)assert.fail('R08 deadline');await tick(10);}
}

/** One real adapter / frozen store per surface. Only the VS Code presentation and the CLI peer are doubles. */
async function check(f,area,width,browser){
    const main=area==='main',vscode=require('vscode');
    const {visibleRecords}=require('../out/remoteWorkspace/service');
    const {readHistory}=require('../out/chatQueue/history');
    const {inputs,adapter}=f.cli;
    const file=f.file(f.sid), native=(await fs.readFile(file,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    const frozen=path.join(f.storage,'chat-queues','a'.repeat(64)+'.attachments',randomUUID()+'.txt');
    const ordinary='@team', typed='/workspace/docs/notes.txt';
    const local=(offset,text)=>{const row=native.at(-offset);row.type='user';row.message={role:'user',content:text};return row.uuid;};
    const rawOnly=local(86,'@'+frozen),legacy=local(54,'@'+frozen+'\n\n旧版附件'),mention=local(52,ordinary),manual=local(50,typed);
    await fs.writeFile(file,encode(native));
    const prior=(await f.sessions.parseSessionJsonl(file)).slice(-170);
    const legacyRow=prior.find(m=>m.id===legacy);
    Object.assign(legacyRow,{text:'@'+frozen+'\n\n旧版附件',segments:[{kind:'markdown',text:'旧版附件'},
        {kind:'fileRef',text:'legacy.txt',filePath:frozen,sourceText:frozen}]});
    delete legacyRow.privateAttachmentPrompt;delete legacyRow.attachmentUnavailable;
    if(main)f.live.messages=prior;else f.runtime.data.messages=prior;
    const messages=()=>main?f.live.messages:f.runtime.data.messages;
    let readCount=0,dialogs=0;
    vscode.workspace.fs={stat:uri=>fs.stat(uri.fsPath),readFile:uri=>{assert.ok(uri.fsPath.startsWith(f.storage+path.sep));readCount++;return fs.readFile(uri.fsPath);}};
    vscode.window.showWarningMessage=async(_,options,accept)=>{assert.ok(options.modal && accept==='Resend');dialogs++;return accept;};
    const source=async(name,bytes,label=name)=>{
        const target=path.join(f.cwd,name);await fs.writeFile(target,bytes,{flag:'wx'});return {path:target,name:label};
    };
    const first=await source('first.png',image), second=await source('second.png',Buffer.concat([image,Buffer.from([1])])),
        left=await source('one.txt','one','same.txt'),right=await source('two.txt','two','same.txt'),
        selection={...await source('range.md','disk','review_'+('section_'.repeat(11))+'.md'),selectedText:'unsaved range',startLine:1,endLine:3,startColumn:2,endColumn:6},
        lost=await source('lost.md','lost');
    const scenarios=[['image','单图',[first]],['mixed','附件核对',[second,left,first,selection,right]],['pure','',[left]],['missing','保留编辑',[lost]]];
    let cursor=0,p,send,errors,copies=0,editableCopies=0,checkedFrames=0;
    const mount=async()=>{
        if(p){assert.equal(errors.length,0);await p.close();}
        ({p,send,errors}=await openQueuePage(browser,main?'sidebar-chat':area+'-chat',width));
        p.setDefaultTimeout(3000);await applyTheme(p,'dark');
    };
    const drain=async()=>{
        while(cursor<f.frames.length){
            const m=f.frames[cursor++];
            if(!main && m.viewGeneration && m.viewGeneration!==f.runtime.viewEpochs.get(f.view))continue;
            assert.ok(clean(m));checkedFrames++;await send(m);
            if(main){
                const feedback=await p.evaluate(()=>{
                    const reports=window.requests.filter(r=>r.type==='mainHistory/viewport');
                    window.requests=window.requests.filter(r=>r.type!=='mainHistory/viewport');return reports;
                });
                for(const report of feedback)await f.handle(report);
            }
        }
    };
    const latest=async()=>{
        if(!main)return;
        const button=p.locator('[data-action="mainHistory/latest"]');
        // Let the layout observer finish rebuilding navigation before operating it.
        await p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
        const feedback=await get('mainHistory/viewport');if(feedback)await f.handle(feedback);
        await drain();
        if(await button.isVisible() && await button.isEnabled()){
            await button.press('Enter');const request=await get('mainHistory/latest');assert.ok(request);
            await f.handle(request);await drain();
        }
    };
    const row=id=>p.locator(`[data-role=messages] [data-id="${id}"]`);
    const bubble=id=>row(id).locator('.userMessage_07S1Yg');
    const textarea=p=>p.locator('.userMessageResendTextarea_07S1Yg');
    const get=type=>p.evaluate(t=>{const i=window.requests.findIndex(r=>r.type===t);return i<0?undefined:window.requests.splice(i,1)[0];},type);
    const checkDom=async()=>{
        assert.ok(await p.evaluate(()=>{
            const root=document.querySelector('[data-role=messages]');
            return !/\.attachments|attachmentBinding|historyManifest/.test(root.outerHTML+JSON.stringify(window.pageState)) &&
                document.documentElement.scrollWidth<=innerWidth+1 && root.scrollWidth<=root.clientWidth+1 &&
                [...root.querySelectorAll('.managed-file-label')].every(n=>n.tagName==='SPAN' && !n.hasAttribute('title') && n.scrollWidth<=n.clientWidth+1);
        }));assert.equal(errors.length,0);
    };
    const shot=async (state,theme='dark',language='zh-cn')=>{
        await checkDom();if(process.env.HISTORY_SHOTS)await p.screenshot({animations:'disabled',path:path.join(process.env.HISTORY_SHOTS,`R08-${area}-${width}-${theme}-${language}-${state}.png`)});
    };
    const terminal=async (record=false)=>{
        const user={type:'user',uuid:randomUUID(),sessionId:f.sid,parentUuid:native.at(-1).uuid,message:{role:'user',content:inputs.at(-1).prompt}};
        const answer={type:'assistant',uuid:randomUUID(),sessionId:f.sid,parentUuid:user.uuid,message:{id:randomUUID(),role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:'已检查'}]}};
        if(record){native.push(user,answer);await fs.appendFile(file,encode([user,answer]));}
        const events=adapter.parseOutput({source:'stdout',receivedAt:1,text:encode([{...answer,session_id:f.sid},{type:'result',uuid:randomUUID(),is_error:false,result:'已检查'}])});
        const identity=main && f.healing.getRecoveryAdapterIdentity(adapter);
        for(const e of events)await (main?f.events.handleParsedCliEvent(e,'normal',identity):f.runtime.onEvent(e));
        await until(()=>main?!f.admission.mainLease():!f.runtime.busy && !f.runtime.taskQueue.execution);
    };
    await mount();await f.start();await drain();await send({type:'i18n/update',language:'zh-cn'});
    const q=await f.read(),queueId=q.id;
    const cases=[];
    for(const [mode,text,attachments] of scenarios){
        const n=inputs.length;
        await f.handle({type:'queue/submit',queueId,viewGeneration:main?f.host.mainHistoryGeneration:f.runtime.viewEpochs.get(f.view),
            submissionId:randomUUID(),draftRevision:n+1,text,attachments});
        await until(()=>inputs.length===n+1);
        const current=messages().at(-2),id=current.id;
        assert.ok(current.privateAttachmentPrompt && current.attachmentBinding && current.text===text);
        const expected=await Promise.all(attachments.map(async a=>Buffer.from(a.selectedText??await fs.readFile(a.path)).toString('base64')));
        assert.deepEqual(inputs[n].files,expected);assert.ok(inputs[n].prompt.includes('.attachments'));
        await terminal(true);await until(()=>q.snapshot().items.at(-1).state==='succeeded');await drain();
        if(main && !await bubble(id).count())await latest();
        const node=bubble(id);assert.ok((await node.textContent()).includes(text||'〔附件〕'));
        const images=attachments.filter(a=>a.path.endsWith('.png')).length;
        assert.equal(await node.locator('img').count(),images);
        assert.equal(await node.locator('.managed-file-label').count(),attachments.length-images);
        if(images)await node.evaluate(async el=>{await Promise.all([...el.querySelectorAll('img')].map(img=>img.decode()));});
        if(mode==='mixed'){
            assert.equal(await node.locator('.managed-file-label').filter({hasText:'same.txt'}).count(),2);
            await node.locator('.managed-file-label').nth(1).hover();await shot('mixed-hover');
        }
        cases.push({mode,text,id,expected,images,labels:attachments.length-images,initial:inputs[n]});
    }
    const originalFile=await fs.readFile(file), records=(await readHistory(f.cwd)).items;
    assert.ok(records.length===4 && clean(records) && clean(visibleRecords(messages())));
    assert.equal(readCount,3);
    await fs.rename(first.path,first.path+'.moved');for(const item of [second,left,right,selection,lost])await fs.unlink(item.path);
    await mount();const beforeOpen=f.frames.length;
    if(main){
        await f.sessions.flushPersistedChatSession();const saved=f.store.get('claudeRouter.chat.session.v1');
        assert.equal(saved.messages.length,80);assert.ok(!JSON.stringify(saved.messages).includes('.attachments'));
        const old=saved.messages.find(m=>m.id===legacy);Object.assign(old,structuredClone(legacyRow));delete old.privateAttachmentPrompt;
        const snapshot=JSON.stringify(saved);f.sessions.restorePersistedChatSession();assert.ok(JSON.stringify(saved)===snapshot);
        await f.sessions.ensureSidebarHistoryRestored();await f.remount();
    }else{
        await f.runtime.persist();const data=await f.runtime.store.load();f.runtime.data.messages=data.messages;
        await f.runtime.ready(true,f.view);
    }
    const opened=f.frames.slice(beforeOpen),init=opened.find(m=>m.type==='session/init');
    assert.equal(init.messages.length,80);assert.ok(clean(init));await drain();
    if(main){
        const prefix=opened.find(m=>m.direction==='restore');
        assert.ok(prefix && !prefix.error && prefix.messages.some(m=>m.id===rawOnly && m.privateAttachmentPrompt && !m.text));
    }else{await f.handle({type:'editorHistory/older'});await drain();}
    assert.ok((await bubble(rawOnly).textContent()).includes('〔附件〕'));
    if(!main){await copy(rawOnly,'〔附件〕');await f.handle({type:'editorHistory/latest'});await drain();}
    await send({type:'i18n/update',language:'en'});await checkDom();
    assert.equal(inputs.length,4);assert.ok(originalFile.equals(await fs.readFile(file)));
    async function copy(id,wanted){
        const node=bubble(id);
        const selection=await node.evaluate(el=>{
            const s=getSelection(),range=document.createRange();range.selectNodeContents(el);s.removeAllRanges();s.addRange(range);
            const text=s.toString();el.dispatchEvent(new ClipboardEvent('copy',{bubbles:true,cancelable:true,clipboardData:new DataTransfer()}));s.removeAllRanges();return text;
        });
        const command=await get('clipboard/write');assert.ok(command && command.text===selection && clean(command) && selection.includes(wanted));
        await send({type:'clipboard/result',ok:true,requestId:command.requestId});copies++;
    };
    for(const [id,value] of [[legacy,'旧版附件'],[mention,ordinary],[manual,typed]])await copy(id,value);
    if(main)await copy(rawOnly,'〔附件〕');
    const beginEdit=async(id,text)=>{
        await row(id).hover();await row(id).locator('.userMessageActions_07S1Yg button').first().click();
        const editor=textarea(p);assert.ok(await editor.inputValue()===text);
        const safe=await editor.evaluate((el,body)=>{el.select();return el.value.slice(el.selectionStart,el.selectionEnd)===body && !el.value.includes('.attachments');},text);
        assert.ok(safe);editableCopies++;return editor;
    };
    for(const [id,text] of [[mention,ordinary],[manual,typed]]){
        const editor=await beginEdit(id,text);await editor.press('Escape');assert.equal(await textarea(p).count(),0);
    }
    if(main)assert.equal(await row(legacy).locator('.userMessageActions_07S1Yg button').count(),0);
    else{
        const editor=await beginEdit(legacy,'旧版附件');assert.ok(await p.locator('.userMessageResendIcon_07S1Yg--send').isDisabled());
        await editor.press('Enter');assert.ok(!await get('user/resend'));await editor.press('Escape');
    }
    for(const {id,text,images,labels} of cases){
        assert.equal(await bubble(id).locator('img').count(),images);assert.equal(await bubble(id).locator('.managed-file-label').count(),labels);
        await copy(id,text||'〔附件〕');
    }
    let layouts=0;
    for(const theme of Object.keys(themes)){
        await applyTheme(p,theme);
        for(const language of Object.keys(completeLabels)){
            await send({type:'i18n/update',language});await checkDom();
            assert.equal(await bubble(cases[1].id).locator('.managed-file-label').count(),3);
            layouts++;
        }
        await send({type:'i18n/update',language:'en'});
        await bubble(cases[1].id).locator('.managed-file-label').nth(1).hover();await shot('reopen',theme,'en');
    }
    await applyTheme(p,'dark');
    const results=[];
    // Work backward so the main view's confirmed local cut leaves the next source intact.
    for(const {mode,text,id,expected,initial} of cases.reverse()){
        const n=inputs.length,missing=mode==='missing',edited=mode==='pure'?'':text+' · 修订';
        const editor=await beginEdit(id,text);await editor.fill(edited);
        await editor.evaluate(el=>el.setSelectionRange(0,Math.min(el.value.length,2)));
        await send({type:'i18n/update',language:'zh-cn'});assert.ok(await editor.inputValue()===edited);
        if(mode==='pure'){
            assert.ok(await p.locator('[data-role=chat-toast]').evaluate(el=>!el.textContent.includes('附件不可用')));
            await shot('pure-edit');
        }
        if(missing){
            const item=q.snapshot().items.at(-1);await fs.unlink(path.join(f.storage,'chat-queues',queueId+'.attachments',item.historyAttachmentIds[0]));
        }
        await p.locator('.userMessageResendIcon_07S1Yg--send').click();
        const request=await get('user/resend');
        assert.ok(request && request.id===id && request.managed && request.text===edited && clean(request) && !('attachments' in request));
        await f.handle({...request,requestId:randomUUID(),attachments:[{path:frozen}]});assert.equal(inputs.length,n);
        await f.handle(request);await drain();
        const receipt=f.frames.findLast(m=>m.type==='user/resendResult' && m.requestId===request.requestId);
        assert.ok(receipt);assert.equal(receipt.status,missing?'rejected':'confirmed');
        if(missing){
            assert.equal(inputs.length,n);assert.ok(receipt.attachmentUnavailable);
            assert.ok(await p.locator('[data-role=chat-toast]').evaluate(el=>el.getAttribute('aria-hidden')==='false' && el.textContent.includes('附件不可用')));
            assert.ok(await editor.evaluate((el,value)=>el.value===value && el.selectionStart===0 && el.selectionEnd===2 && !el.readOnly,edited));
            await shot('missing-retained');await editor.press('Escape');
        }else{
            assert.equal(inputs.length,n+1);assert.deepEqual(inputs[n].files,expected);
            assert.ok(inputs[n].prompt===[initial.prompt.split('\n\n')[0],edited].filter(Boolean).join('\n\n'));
            assert.equal(await textarea(p).count(),0);await terminal();await drain();
            assert.ok(messages().at(-2).privateAttachmentPrompt && messages().at(-2).text===edited);
            await f.handle(request);await drain();assert.equal(inputs.length,n+1);
        }
        results.push({mode,stdin:inputs.length-n,files:expected.length,retained:missing});await checkDom();
    }
    assert.equal(dialogs,main?0:3);assert.ok(originalFile.equals(await fs.readFile(file)));
    await shot('confirmed');await p.close();
    return {checkedFrames,cache:init.messages.length,copies,editableCopies,layouts,dialogs,results,history:records.length,
        nativeUnchanged:true,errors:errors.length,forgedWrites:0,replayWrites:0};
}

module.exports.run=async(f,area,width)=>{
    const {chromium}=require(process.env.PLAYWRIGHT_PATH||'playwright');
    const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});let context;
    try{context=await owner(f,area);return await check(context,area,width,browser);}
    finally{try{await context?.dispose();}finally{await browser.close();}}
};
