/** @file Offline R30 full chat Webview regression. Run after compilation: node scripts/check-chat-long-content.cjs. */
'use strict';
const fs=require('node:fs/promises'), os=require('node:os'), path=require('node:path');
const {pathToFileURL}=require('node:url');
const assert=require('node:assert/strict');
const {browser}=require('./check-setup-draft.cjs');

/** Inject only host messages, a private clipboard acknowledgment stub, and non-secret fixture data. */
function hostFixture() {
    const send=message=>dispatchEvent(new MessageEvent('message',{data:{type:'from-extension',message}}));
    let copies=0,correct=true,ready=false,sends=0;
    window.acquireVsCodeApi=()=>({getState:()=>({}),setState(){},postMessage(m){
        if(m.type==='webview/ready') {
            // The real sidebar waits for its queue identity before accepting a draft.
            queueMicrotask(()=>{send({type:'queue/snapshot',snapshot:{queueId:'long-fixture',version:1,paused:null,items:[]}});ready=true;});
        }
        if(m.type==='queue/submit' && m.queueId==='long-fixture')sends++; // No actual CLI receives the fixture.
        if(m.type==='clipboard/write'){const index=copies++;correct=correct&&m.text===['First selection','Second selection'][index];queueMicrotask(()=>send({type:'clipboard/result',requestId:m.requestId,ok:true}));}
    }});
    const texts=['First selection','Second selection'];
    function history(n=0){const messages=texts.map((text,i)=>({id:'u'+i,role:'user',createdAt:i+1,text,segments:[]}));
        messages.push({id:'stream',role:'assistant',createdAt:3,segments:[{id:'para',kind:'markdown',text:'Original reply'}]});
        if(n)messages.push({id:'todos',role:'assistant',createdAt:4,segments:[{id:'tool',kind:'tool',tool:{name:'TodoWrite',status:'success',input:{todos:Array.from({length:n},(_,i)=>({content:'Long task '+i+' '+('work '.repeat(30)),status:'pending'}))}}}]});
        send({type:'session/init',messages,replace:true});}
    function flow(n){send({type:'taskFlow/status',snapshot:n?{workflow:{title:'Fixture',tasks:Array.from({length:n},(_,i)=>({id:'t'+i,title:'Flow '+i,description:'Work '.repeat(20),status:'pending'}))}}:null});}
    function files(n){send({type:'composer/addAttachments',attachments:Array.from({length:n},(_,i)=>({path:'/fixture/'+i,name:'context-'+('file'.repeat(16))+i+'.md'}))});}
    function ask(){send({type:'askUser/request',route:'normal',requestId:'q',questions:[{question:'Choose one',options:[{label:'long'.repeat(45),description:'detail'.repeat(37)},{label:'Short alternative'}]}]});}
    function select(selector){const e=document.querySelector(selector);e.scrollIntoView({block:'center'});const r=document.createRange();r.selectNodeContents(e);const s=getSelection();s.removeAllRanges();s.addRange(r);return e;}
    window.probe={ready:()=>ready,history,flow,files,ask,select,send,sendCount:()=>sends,copyResult:()=>({copies,correct})};
}

/** Use the real main-chat builder, including the complete boot sequence and original CSP. */
async function html(host = hostFixture, stubConfig = {values:{}}) {
    require('../out/chat/__tests__/testUtils/vscodeStub').installVscodeStub(stubConfig);
    const vscode=require('vscode');vscode.Uri.joinPath=(uri,...parts)=>({fsPath:path.join(uri.fsPath,...parts)});
    const {ChatViewHost}=require('../out/chat/chatViewHost');
    const h=Object.assign(Object.create(ChatViewHost.prototype),{context:{extensionUri:{fsPath:path.resolve(__dirname,'..')}}});
    const page=await h.buildHtml({cspSource:'file:',asWebviewUri:u=>pathToFileURL(u.fsPath).href});const nonce=page.match(/<script nonce="([^"]+)"/)[1];
    return page.replace('</head>',`<style nonce="${nonce}">:root{--vscode-font-family:system-ui;--vscode-font-size:13px;--vscode-editor-background:#202124;--vscode-foreground:#eee;--vscode-descriptionForeground:#bbb;--vscode-panel-border:#555;--vscode-button-background:#286896;--vscode-editorWidget-background:#303033}</style><script nonce="${nonce}">(${host.toString()})()</script></head>`);
}

/** Drive the complete chat renderer and measure both footer reachability and gesture-specific results. */
async function check(driver,url,width,baseline) {
    const {targetId}=await driver.command('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await driver.command('Target.attachToTarget',{targetId,flatten:true});
    const cmd=(method,args)=>driver.command(method,args,sessionId);
    const ev=async expression=>{const r=await cmd('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error('Page evaluation failed: '+(r.exceptionDetails.exception?.description||'').split('\n')[0]);return r.result.value;};
    const point=selector=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:null;})()`);
    const click=async(selector,button='left')=>{const pos=await point(selector);if(!pos){const geometry=await ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;const r=e.getBoundingClientRect();return {top:r.top,height:r.height,hit:document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.className,footer:document.querySelector('.chat-input').offsetHeight,panels:[...document.querySelector('.chat-input').children].filter(n=>n.offsetHeight).map(n=>[n.className,Math.round(n.getBoundingClientRect().top),n.offsetHeight]),scroll:window.scrollY};})()`);assert.fail(`${width}px unreachable ${selector}: ${JSON.stringify(geometry)}`);}for(const type of ['mousePressed','mouseReleased'])await cmd('Input.dispatchMouseEvent',{type,...pos,button,clickCount:1});};
    const metrics=async()=>({input:!!await point('[data-role="composer"]'),send:!!await point('[data-role="send"]'),list:await ev(`Math.round(document.querySelector('.chat-list').getBoundingClientRect().height)`)});
    const animate=()=>ev('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
    await cmd('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:false});await cmd('Page.navigate',{url});
    for(let i=0;i<100&&!await ev('!!window.probe?.ready()');i++)await new Promise(r=>setTimeout(r,25));
    assert.ok(await ev(`probe.ready() && !!document.querySelector('[data-role="composer-shortcut-bar"]')`),'Incomplete chat boot');
    await ev('probe.history(36)');await animate();assert.equal(await ev(`document.querySelectorAll('.claudeTodoList_07S1Yg > *').length`),36);const native=await metrics();
    // The workflow is folded on arrival. Explicitly open it before measuring its scrollable body.
    await ev('probe.history();probe.flow(36)');await animate();
    if(!baseline)assert.equal(await ev(`document.querySelector('.taskFlowTodoHeader_07S1Yg').getAttribute('aria-expanded')`),'false');
    if(await ev(`document.querySelector('.taskFlowTodoHeader_07S1Yg').getAttribute('aria-expanded')==='false'`)){await click('.taskFlowTodoHeader_07S1Yg');await animate();}
    assert.equal(await ev(`document.querySelectorAll('.taskFlowTodoList_07S1Yg > *').length`),36);const flow=await metrics();
    await ev('probe.flow(0);probe.files(24)');await animate();assert.equal(await ev(`document.querySelectorAll('.attachment-pill').length`),24);const attachments=await metrics();
    await ev('probe.history(36);probe.flow(36)');await animate();
    if(!baseline){
        await ev(`probe.send({type:'queue/snapshot',snapshot:{queueId:'long-fixture',version:2,paused:null,items:Array.from({length:20},(_,i)=>({itemId:'row-'+i,sequence:i+1,state:'waiting',revision:1,text:'Task '+i}))}})`);
        await click('.taskFlowTodoHeader_07S1Yg');await click('.task-queue__toggle');await animate();
        assert.equal(await ev(`document.querySelectorAll('.task-queue li').length`),20);
    }
    const together=await metrics();
    if(!baseline){for(const m of [native,flow,attachments,together])assert.ok(m.input&&m.send&&m.list>40,`${width}px footer or transcript inaccessible: ${JSON.stringify(m)}`);
        for(const selector of ['.claudeTodoList_07S1Yg','.taskFlowTodoList_07S1Yg','.attachment-bar'])assert.ok(await ev(`(()=>{const e=document.querySelector('${selector}');e.scrollTop=e.scrollHeight;return e.scrollTop>0 && e.lastElementChild.getBoundingClientRect().bottom<=e.getBoundingClientRect().bottom+1;})()`),selector);
        await click('.claudeTodoHeader_07S1Yg');await click('.claudeTodoHeader_07S1Yg');await click('.taskFlowTodoHeader_07S1Yg');await click('.taskFlowTodoHeader_07S1Yg');
        await click('[data-role="composer"]');await cmd('Input.insertText',{text:'fixture input'});await click('[data-role="send"]');assert.equal(await ev('probe.sendCount()'),1);
    }
    await ev(`probe.history();probe.flow(0);document.querySelectorAll('.attachment-pill__remove').length && document.querySelector('[data-role="context-clear"]').click();probe.ask()`);await animate();
    // Wait for the dialog's deferred autofocus before moving to the option. Two animation
    // frames alone may finish before the scheduled focus and send Enter to the textarea.
    assert.ok(await ev(`(async()=>{for(let i=0;i<90;i++){
        if(document.activeElement?.matches('.ask-modal__custom-input'))return true;
        await new Promise(resolve=>requestAnimationFrame(resolve));
    }return false;})()`),'Question did not receive initial focus');
    await ev(`document.querySelector('.ask-modal__option').focus()`);for(const type of ['keyDown','keyUp'])await cmd('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13,...(type==='keyDown'?{text:'\r'}:{})});
    const question=await ev(`(()=>{const e=document.querySelector('.ask-modal__option.is-selected'),b=document.querySelector('.ask-modal__body');return {checks:[e,e.querySelector('.ask-modal__option-label')].filter(x=>getComputedStyle(x,'::after').content.includes('✓')).length,overflow:b.scrollWidth-b.clientWidth};})()`);
    // The non-paged compatibility view still performs its last initial scroll at 300 ms.
    // Select only after that scheduled scroll; it can otherwise land between selection and hit testing.
    await ev(`probe.send({type:'askUser/closed',requestId:'q'});probe.history();new Promise(resolve=>setTimeout(resolve,310))`);await animate();
    // Use one real secondary click, then explicitly reproduce a compatibility mousedown after selection collapse.
    const bubble=i=>`[data-id="u${i}"] .userMessage_07S1Yg`;
    await ev(`probe.select('${bubble(0)}')`);await click(bubble(0),'right');await click('.chat-copy-menu button');
    await ev(`(()=>{const e=probe.select('${bubble(1)}'),r=e.getBoundingClientRect(),args={bubbles:true,cancelable:true,button:2,clientX:r.x+4,clientY:r.y+4};e.dispatchEvent(new PointerEvent('pointerdown',args));getSelection().removeAllRanges();e.dispatchEvent(new MouseEvent('mousedown',args));e.dispatchEvent(new MouseEvent('contextmenu',args));})()`);
    if(await point('.chat-copy-menu button'))await click('.chat-copy-menu button');
    const copy=await ev('probe.copyResult()');
    await ev(`getSelection().removeAllRanges();probe.select('[data-id="stream"] .assistantMessage_07S1Yg');for(const text of ['intermediate','latest fixture reply'])probe.send({type:'message/patch',id:'stream',segments:[{id:'para',kind:'markdown',text}],pending:false})`);
    const deferred=await ev(`getSelection().toString().includes('Original reply') && !document.querySelector('[data-id="stream"]').textContent.includes('latest fixture reply')`);
    await ev('getSelection().removeAllRanges()');await animate();const latest=await ev(`document.querySelector('[data-id="stream"]').textContent.includes('latest fixture reply')`);
    console.log(JSON.stringify({width,native,flow,attachments,together,question,copy,deferred,latest}));
    if(!baseline){assert.deepEqual(question,{checks:1,overflow:0});assert.deepEqual(copy,{copies:2,correct:true});assert.ok(deferred&&latest);}
    await driver.command('Target.closeTarget',{targetId});
}

/** Run only against temporary local files and a disposable browser profile. */
async function main() {
    const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'chat-long-content-'));
    const baseline=process.argv.includes('--baseline');
    let driver;
    try {
        const file=path.join(tmp,'chat.html');
        await fs.writeFile(file,await html());
        driver=browser(tmp);
        for(const width of [320,760]) await check(driver,pathToFileURL(file).href,width,baseline);
        if (!baseline) await require('./check-main-history.cjs').checkMainHistory(driver,tmp,html);
    } finally {
        if(driver) await driver.close();
        await fs.rm(tmp,{recursive:true,force:true,maxRetries:3});
    }
}
module.exports = {html};
if (require.main === module) main().catch(e=>{console.error(e.message);process.exitCode=1;});
