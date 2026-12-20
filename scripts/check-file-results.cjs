/** D06: render both actual Webview templates in Chrome; only synthetic, never navigated addresses. */
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {pathToFileURL}=require('node:url');
const {browser}=require('./check-setup-draft.cjs');
const {html}=require('./check-chat-long-content.cjs');
const root=path.resolve(__dirname,'..');
function host(){
    const send=message=>dispatchEvent(new MessageEvent('message',{data:{type:'from-extension',message}}));
    const id='file-result-'+crypto.randomUUID(),call='tool:'+crypto.randomUUID();
    let view='',ready=false,accept=true,copies=0,leak=false,sends=0,source='',clipboard='',userState={};
    const tool={kind:'tool',id:call,requestId:'request',tool:{name:'mcp__llsccaiFileAssistant__upload_file',input:{file_path:'报告.pdf'},status:'running',summary:'upload_file'}};
    const row={id:'anchor',role:'assistant',createdAt:Date.now(),pending:true,segments:[tool]};
    const user={id:'user',role:'user',text:'上传 报告.pdf',createdAt:Date.now(),segments:[]};
    const file={id,messageId:row.id,requestId:tool.requestId,segmentId:call,createdAt:Date.now()};
    function init(rows=[user,row]){
        view=crypto.randomUUID();
        send({type:'session/init',fileView:view,messages:rows,replace:true,cliPath:'',...(document.body.classList.contains('sidebar-chat')?
            {mainHistory:{generation:view,revision:1,resendIds:[],unseen:false}}:{})});
    }
    function result(length=210,status='ready',signed=true,ttl=3600000,which=view){
        const start='https://files.example.invalid/exports/%E6%8A%A5%E5%91%8A.pdf'+(signed?'?a=A+B&b=%2F%25&time=123&sig=':'/');
        source=start+'x'.repeat(length-start.length);
        const fileResult={version:1,name:'季度报告与明细.pdf',size:238412,mime:'application/pdf',access:signed?'signed':'public',status,
            expiresAt:signed?Date.now()+ttl:null,...(status==='ready'?{url:source}:{})};
        send({type:'fileAssistant/results',view:which,rows:[{...file,fileResult}]});
    }
    window.acquireVsCodeApi=()=>({getState:()=>userState,setState:s=>{userState=s;if(JSON.stringify(s).includes('files.example.invalid'))leak=true;},postMessage:m=>{
        if(m.type==='webview/ready')ready=true;
        if(m.type==='user/send'||m.type==='queue/submit')sends++;
        if(JSON.stringify(m).includes('files.example.invalid'))leak=true;
        if(m.type==='fileAssistant/copy'&&m.view===view&&m.id===id){
            copies++;if(accept)clipboard=source;
            queueMicrotask(()=>send({type:'fileAssistant/copied',id,view,requestId:m.requestId,ok:accept}));
        }
    }});
    const $=s=>document.querySelector(s);
    const wait=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))));
    window.checkFile={send,init,result,wait,$,view:()=>view,ready:()=>ready,accept:v=>{accept=v;},
        metrics:()=>({copies,leak,sends,exact:clipboard===source,match:$('.file-result__url')?.textContent===source}),
        stream(){send({type:'message/patch',generation:view,contentRevision:2,id:'anchor',segments:[{...tool,tool:{...tool.tool,status:'success'}},{kind:'markdown',text:'后续模型回复'}],pending:true,append:true});},
        history(){const rows=Array.from({length:25},(_,i)=>({id:`row-${i}`,role:'assistant',createdAt:i+1,segments:[{kind:'markdown',text:'History '+i+' · '+('item '.repeat(24))}]}));init([user,row,...rows]);},
        reference(){const canvas=document.createElement('canvas');canvas.width=128;canvas.height=72;const c=canvas.getContext('2d');c.fillStyle='#4385ae';c.fillRect(0,0,128,72);c.fillStyle='#e4f0ff';c.beginPath();c.arc(95,22,11,0,Math.PI*2);c.fill();c.fillStyle='#2b5a73';c.beginPath();c.moveTo(0,72);c.lineTo(60,19);c.lineTo(128,72);c.fill();
            init([{id:'code',role:'assistant',segments:[{kind:'code',language:'txt',text:'Quarterly report'}]},
            {id:'image-result-example',role:'user',segments:[{kind:'text',text:'Image generated'},{kind:'image',imageUrl:canvas.toDataURL()}]}]);},
        fits(){const r=$('.file-result'),u=$('.file-result__url'),p=$('[data-role="messages"]');return !!r && [r,u,p].filter(Boolean).every(n=>n.scrollWidth<=n.clientWidth+1) && !r.querySelector('a,iframe,img,pre');}
    };
}
async function left(){
    const {LeftChatView}=require('../out/editorChat/leftView');
    const view={webview:{cspSource:'file:',asWebviewUri:uri=>pathToFileURL(uri.fsPath).href}};
    const panel=Object.assign(Object.create(LeftChatView.prototype),{view,visible:true,generation:1,context:{extensionUri:{fsPath:root}},session:{attach:async()=>{}}});
    await panel.renderChat(view);
    const page=view.webview.html,nonce=page.match(/<script nonce="([^"]+)"/)[1];
    assert.ok(!page.includes('{{fileResults') && page.includes('left-chat'));
    return page.replace('</head>',`<script nonce="${nonce}">(${host.toString()})()</script></head>`);
}
async function run(driver,file,area,width,theme){
    const {targetId}=await driver.command('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await driver.command('Target.attachToTarget',{targetId,flatten:true});
    const cmd=(method,args)=>driver.command(method,args,sessionId);
    const ev=async expression=>{
        const r=await cmd('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
        if(r.exceptionDetails)throw Error(`Browser exception ${area} ${width} ${r.exceptionDetails.lineNumber}`);
        return r.result.value;
    };
    const test=async (expression,label)=>assert.ok(await ev(expression),`${area} ${width} ${theme}: ${label}`);
    const shot=async name=>{if(process.env.D06_SCREENSHOTS){const {data}=await cmd('Page.captureScreenshot',{format:'png'});
        await fs.writeFile(path.join(process.env.D06_SCREENSHOTS,`${area}-${width}-${theme}-${name}.png`),Buffer.from(data,'base64'),{flag:'wx'});}};
    const click=async selector=>{
        await ev(`$('${selector}').scrollIntoView({block:'center'});f.wait()`);
        const p=await ev(`(()=>{const b=$('${selector}');if(!b)return;const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return b.contains(document.elementFromPoint(x,y))?{x,y}:null;})()`);
        assert.ok(p,`unreachable ${selector}`);await cmd('Input.dispatchMouseEvent',{type:'mouseMoved',...p});
        for(const type of ['mousePressed','mouseReleased'])await cmd('Input.dispatchMouseEvent',{type,...p,button:'left',clickCount:1});
    };
    await cmd('Network.enable');await cmd('Emulation.setDeviceMetricsOverride',{width,height:820,deviceScaleFactor:1,mobile:false});
    await cmd('Page.navigate',{url:pathToFileURL(file).href});
    for(let n=0;n<120 && !await ev('!!window.checkFile?.ready()');n++)await new Promise(r=>setTimeout(r,20));
    await test('!!window.checkFile?.ready()','Webview boot');
    await ev(`(()=>{window.f=checkFile;window.$=f.$;const light=${theme==='light'};
        document.body.classList.add(light?'vscode-light':'vscode-dark');const colors={'font-family':'system-ui','font-size':'13px','editor-background':light?'#fff':'#202124',
            'editor-foreground':light?'#202124':'#eee','foreground':light?'#202124':'#eee','panel-border':light?'#ccd0d4':'#575759',
            'textLink-foreground':light?'#04549b':'#79beff','descriptionForeground':light?'#555':'#ccc','focusBorder':light?'#005a9e':'#69bfff',
            'input-background':light?'#fff':'#333','editorWidget-background':light?'#f7f8f9':'#303133','button-background':'#1769a5'};
        for(const [k,v] of Object.entries(colors))document.documentElement.style.setProperty('--vscode-'+k,v);
        f.send({type:'i18n/update',language:'zh-cn'});f.reference();return f.wait();})()`);
    await test(`!!$('.copyButton_CEmTFw') && !!$('.userMessage_07S1Yg')`,'image result and code reference');
    // Legacy parallel init deliberately schedules 50/150/300ms scroll corrections for image layout.
    const stable=()=>ev(area==='parallel' ? `new Promise(r=>setTimeout(r,330)).then(f.wait)` : 'f.wait()');
    await shot('reference');await ev(`f.init();f.wait()`);await stable();
    await ev(`window.composer=$('[data-role="composer"]');composer.value='draft';composer.focus();f.result();f.wait()`);
    await test(`f.fits() && f.metrics().match && $('.file-result').previousElementSibling.dataset.toolStatus==='running' && $('.file-result__expiry') && document.activeElement===composer && composer.value==='draft'`,'no final reply, correct anchor, draft and focus');
    await shot('result');await click('.file-result__url');
    await test(`f.metrics().exact && f.metrics().copies===1 && $('.file-result__url').matches(':hover')`,'URL click, exact copy and hover');
    await ev(`f.accept(false);$('.file-result__url').focus()`);
    for(const type of ['keyDown','keyUp'])await cmd('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    await test(`f.metrics().copies===2 && $('[data-role="chat-toast"]').dataset.level==='error' && f.metrics().match`,'keyboard error feedback, manual copy remains possible');
    await ev(`f.accept(true);f.stream();f.wait()`);
    await test(`$('.file-result').previousElementSibling.dataset.toolStatus==='success' && $('.file-result').nextElementSibling.textContent.includes('后续模型回复') && document.querySelectorAll('.file-result').length===1`,'subsequent live patch');
    await shot('stream');
    for(const length of [284,4096]){
        await ev(`f.result(${length});f.result(${length});f.wait()`);
        await test(`f.fits() && f.metrics().match && document.querySelectorAll('.file-result').length===1`,'long URL and stable ID');
        await click('.file-result button');await test('f.metrics().exact',`exact icon copy ${length} ${JSON.stringify(await ev('f.metrics()'))}`);
    }
    await ev(`f.result(4097);f.wait()`);await test(`!$('.file-result')`,'overlong URL rejected');
    await ev(`f.result(180,'ready',false);f.wait()`);await test(`f.fits() && !$('.file-result__expiry') && f.metrics().match`,'public read');
    for(const status of ['failed','unknown','uploaded_no_link','verified','unavailable','expired']){
        await ev(`f.result(180,'${status}');f.wait()`);await test(`f.fits() && !$('.file-result button') && !$('.file-result__url')`,'status '+status);
    }
    await ev(`f.result(210,'ready',true,20);new Promise(r=>setTimeout(r,60))`);
    await test(`!$('.file-result__url') && $('.file-result').textContent.includes('链接已过期')`,'automatic expiry');
    await ev(`window.retired=f.view();f.init();f.wait()`);
    await ev(`f.result(210,'ready',true,5000,retired);f.wait()`);await test(`!$('.file-result')`,'stale view ignored');
    await ev(`f.result();f.wait()`);
    for(const language of ['zh-cn','zh-tw','en','ja','ko','fr','de']){
        await ev(`f.send({type:'i18n/update',language:'${language}'});f.wait()`);
        await test(`f.fits() && f.metrics().match && !!$('.file-result button').getAttribute('aria-label')`,'language '+language);
    }
    await ev(`f.history();f.wait()`);await stable();
    await ev(`window.scroller=$('[data-role="messages"]');scroller.scrollTop=scroller.scrollHeight/2;f.wait()`);
    await ev(`window.visibleRow=Array.from(scroller.querySelectorAll('.message_07S1Yg')).find(n=>n.getBoundingClientRect().top>scroller.getBoundingClientRect().top+5);window.offset=visibleRow.getBoundingClientRect().top;f.result(284);f.wait()`);
    await test(`Math.abs(visibleRow.getBoundingClientRect().top-offset)<2 && f.metrics().sends===0 && !f.metrics().leak && f.fits()`,'reading position, no model sends, URLs outside persisted state');
    await driver.command('Target.closeTarget',{targetId});console.log(JSON.stringify({area,width,theme,locales:7,passed:true}));
}
async function main(){
    const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'file-results-'));let driver,external=0;
    try {
        await fs.writeFile(path.join(tmp,'main.html'),await html(host));await fs.writeFile(path.join(tmp,'parallel.html'),await left());
        driver=browser(tmp,m=>{if(m.method==='Network.requestWillBeSent' && m.params.request.url.includes('files.example.invalid'))external++;});
        for(const area of ['main','parallel']) for(const width of [320,760]) for(const theme of ['dark','light']) await run(driver,path.join(tmp,area+'.html'),area,width,theme);
        assert.equal(external,0);
    } finally {await driver?.close();await fs.rm(tmp,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error.message,error.stack?.split('\n').find(line=>line.trim().startsWith('at ')));process.exitCode=1;});
