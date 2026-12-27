/** D05 browser check. Real chat/config Webviews and host prompts; isolated Chrome profile, fake storage only. */
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {pathToFileURL}=require('node:url');
const {browser}=require('./check-setup-draft.cjs');
const {html}=require('./check-chat-long-content.cjs');
const config=require('./check-provider-removal.cjs');
const langs=['zh-cn','zh-tw','en','ja','ko','fr','de'];
function chatHost(){
    window.officeQueue=[];
    window.acquireVsCodeApi=()=>({getState:()=>({}),setState(){},postMessage(m){if(m.type.startsWith('remoteOffice/'))officeQueue.push(m);}});
    window.deliver=message=>dispatchEvent(new MessageEvent('message',{data:{type:'from-extension',message}}));
}
function settingsHost(){
    const send=data=>dispatchEvent(new MessageEvent('message',{data}));
    window.launches=0;
    window.acquireVsCodeApi=()=>({postMessage(m){
        if(m.type==='ready')send({type:'state',payload:{providers:[],configuredLanguage:'zh-cn',resolvedLanguage:'zh-cn'}});
        if(m.type==='cloudStorage/list')queueMicrotask(()=>send({type:'cloudStorage/result',requestId:m.requestId,ok:true,
            state:{revision:1,profiles:[{id:'example',kind:'aws-s3',name:'Cloud',region:'us-east-1',bucket:'fixture',hasCredentials:true,tested:true,signedUrlTtlMinutes:30}],urlFetchEnabled:false}}));
        if(m.type==='openRemoteWorkspace')window.launches++;
    }});
}
async function tab(driver,file,width,theme){
    const {targetId}=await driver.command('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await driver.command('Target.attachToTarget',{targetId,flatten:true});
    const cmd=(name,args)=>driver.command(name,args,sessionId);
    const ev=async expression=>{const r=await cmd('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error('Browser fixture exception');return r.result.value;};
    await cmd('Emulation.setDeviceMetricsOverride',{width,height:780,deviceScaleFactor:1,mobile:false});
    await cmd('Page.navigate',{url:pathToFileURL(file).href});
    const selector=file.endsWith('chat.html')?'[data-role="remote-office-open"]':'#cloud-toggle';
    for(let n=0;n<160 && !await ev(`!!document.querySelector('${selector}')`);n++)await new Promise(r=>setTimeout(r,20));
    await ev(`(()=>{const light=${theme==='light'};document.body.classList.add(light?'vscode-light':'vscode-dark');
        const colors={'foreground':light?'#202124':'#eee','editor-foreground':light?'#242424':'#eee','descriptionForeground':light?'#555':'#ccc',
            'sideBar-background':light?'#f6f7f8':'#28292a','panel-border':light?'#ccc':'#585858','input-background':light?'#fff':'#333',
            'input-foreground':light?'#222':'#eee','input-border':light?'#aaa':'#555','focusBorder':light?'#005a9e':'#69bfff',
            'editor-background':light?'#fff':'#202124','editorWidget-background':light?'#fff':'#303133',
            'button-secondaryBackground':light?'#f0f1f2':'#393b40','button-secondaryHoverBackground':light?'#e4e6e8':'#474a51','widget-border':light?'#adb5bd':'#777'};
        for(const [k,v] of Object.entries(colors))document.documentElement.style.setProperty('--vscode-'+k,v);
        window.$=s=>document.querySelector(s);window.choices=()=>[...document.querySelectorAll('dialog[open] .remote-office-dialog__choice')];
        window.styleOf=e=>{const s=getComputedStyle(e);return [s.fontSize,s.padding,s.borderRadius,s.borderWidth,s.textAlign].join('|');};
        window.fits=()=>{const d=$('dialog[open]');return !!d && d.scrollWidth<=d.clientWidth+1 && choices().every(b=>b.scrollWidth<=b.clientWidth+1);};
    })()`);
    async function pointer(expr,click=true){
        const p=await ev(`(()=>{const b=${expr};if(!b)return;b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;return b.contains(document.elementFromPoint(x,y))?{x,y}:null;})()`);
        assert.ok(p,`unreachable ${width} ${expr}`);await cmd('Input.dispatchMouseEvent',{type:'mouseMoved',...p});
        if(click)for(const type of ['mousePressed','mouseReleased'])await cmd('Input.dispatchMouseEvent',{type,...p,button:'left',clickCount:1});
    }
    const key=async(key,code)=>{for(const type of ['keyDown','keyUp'])await cmd('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:code,...(type==='keyDown'&&key==='Enter'?{text:'\r',unmodifiedText:'\r'}:{})});};
    const shot=async name=>{if(!process.env.D05_SCREENSHOTS)return;const {data}=await cmd('Page.captureScreenshot',{format:'png'});
        await fs.writeFile(path.join(process.env.D05_SCREENSHOTS,`${name}-${width}-${theme}.png`),Buffer.from(data,'base64'),{flag:'wx'});};
    return {pointer,ev,key,shot,close:()=>driver.command('Target.closeTarget',{targetId})};
}
async function check(driver,dir,width,theme){
    const ref=await tab(driver,path.join(dir,'settings.html'),width,theme);
    assert.ok(await ref.ev(`!!$('#cloud-toggle') && !$('#cloud-toggle').checked`),'image setting');
    await ref.pointer(`$('.cloud-url-fetch .switch-slider')`,false);await ref.shot('image');
    await ref.pointer(`$('#btn-remote-workspace')`);assert.equal(await ref.ev('launches'),1);await ref.close();
    const {ev,pointer,key,shot,close}=await tab(driver,path.join(dir,'chat.html'),width,theme);
    const {ChatOfficePrompts}=require('../out/remoteWorkspace/officeDialog');
    const {RemoteWorkspaceService}=require('../out/remoteWorkspace/service');
    const entry=require('../out/cloudStorage/entry');
    const {fileLabels}=require('../out/fileAssistant/settings');
    const {remoteOfficeLabels}=require('../out/remoteWorkspace/status');
    const {remoteRouteLabels,routeSwitchLabels,remoteRouteURL}=require('../out/remoteWorkspace/routes');
    const {randomUUID}=require('node:crypto');
    const vs=require('vscode'),cwd=await fs.realpath(dir);
    const folder=dir=>({scheme:'file',authority:'',fsPath:dir,path:dir,with:change=>folder(change.path),toString:()=>pathToFileURL(dir).href});
    vs.Uri.file=folder;vs.workspace.isTrusted=true;
    Object.defineProperty(vs.workspace,'workspaceFolders',{configurable:true,value:[{uri:folder(cwd),name:'Fixture',index:0}]});
    for(const lang of langs){
        const labels=fileLabels(lang);await ev(`deliver({type:'i18n/update',language:'${lang}'})`);
        await pointer(`$('[data-role="remote-office-open"]')`);
        const sid=await ev('officeQueue.shift()?.sessionId');assert.ok(sid);
        const frames=[];
        const ui=new ChatOfficePrompts(sid,{current:()=>true,context:{},post:m=>frames.push(m)});
        const id=randomUUID(),view={revision:1,enabled:false,storageId:id,defaultId:id,
            profiles:[{id,name:'Test-'+('LongName'.repeat(9)),kind:'s3-compatible',region:'us-east-1',maskedBucket:'st…'}],
            tested:{access:'signed',testedAt:Date.now(),ttlMinutes:30,extensions:['pdf','md','txt','csv','json','png','jpg','jpeg','webp','gif']}};
        const auth={fileAssistantSnapshot:async()=>structuredClone(view),async setFileAssistant(rev,on,live,accept){
            assert.ok(live() && view.revision===rev);if(on)assert.ok(await accept(view));view.enabled=on;view.revision++;
        }};
        entry.fileAssistantAuthorization=()=>auth;
        const binding={cwd,workspacePath:pathToFileURL(cwd).href,chatArea:'main',conversationId:'main',target:'main:initial',directoryBinding:true};
        let routeWrites=0;
        const service=Object.assign(Object.create(RemoteWorkspaceService.prototype),{
            manager:{getResolvedUiLanguage:()=>lang},bindings:[binding],conflicts:new Map(),epoch:'fixture',socket:{readyState:1},
            account:{base:remoteRouteURL('cn'),expiresAt:Date.now()+60000,computer:{name:'Desktop',id:'fixture',identityVersion:1}},
            bindingRuntime:()=>({data:{cwd},remoteTarget:()=>binding.target,remoteReady:()=>true,remoteBusy:()=>false,remoteWaitingApproval:()=>false}),
            generation:1,stopping:new Set(),restarting:new Set(),queueEdits:new Map(),
            computers:async()=>({items:[{id:'fixture',identityVersion:1}],enrollment:false}),disconnect(){this.generation++;this.epoch='';},
            context:{storageUri:{fsPath:cwd},secrets:{store:async()=>{routeWrites++;}}},
            setAccount(account){this.account=account;},start:async()=>{service.epoch='next';}
        });
        const done=service.openOffice({cwd,chatArea:'main'},ui);
        const frame=async()=>{for(let n=0;n<150 && !frames.length;n++)await new Promise(r=>setTimeout(r,5));
            const m=frames.shift();assert.ok(m && !JSON.stringify(m).includes(id));await ev(`deliver(${JSON.stringify(m)})`);
            assert.ok(await ev('fits()'),`${width} ${lang} ${m.prompt.kind} overflow`);};
        const reply=async()=>{const m=await ev('officeQueue.shift()');assert.equal(m?.type,'remoteOffice/reply');ui.reply(m.promptId,m.reply);await frame();};
        await frame();const office=remoteOfficeLabels(lang);
        const buttons=`[...document.querySelectorAll('dialog[open] footer .remote-office-dialog__primary')]`;
        const button=`${buttons}[1]`;
        const status=await ev(`(()=>{const b=${buttons};return {labels:b.map(x=>x.innerText),same:styleOf(b[0])===styleOf(b[1]),
            fit:b.every(x=>x.clientWidth>=x.scrollWidth-1),scan:!!$('.remote-scan')};})()`);
        assert.deepEqual(status.labels.slice(0,3),[office.manage,labels.title,office.website]);
        assert.ok(status.same && status.fit && status.scan && status.labels.includes(office.copyDiagnostics));
        await pointer(button,false);assert.ok(await ev(`${button}.matches(':hover')`));
        if(lang==='zh-cn' || lang==='de')await shot('bound-'+lang);
        const routes=remoteRouteLabels(lang),switcher=routeSwitchLabels(lang);
        for (const dest of ['global','cn']) {
            await pointer(`${buttons}[0]`);await reply();
            assert.equal(await ev(`choices()[1].innerText`),switcher.title);
            assert.equal(await ev('styleOf(choices()[0])'),await ev('styleOf(choices()[1])'));
            await pointer('choices()[1]',false);assert.ok(await ev(`choices()[1].matches(':hover')`));
            if(lang==='zh-cn' && dest==='global')await shot('manage');
            await pointer('choices()[1]');await reply();
            assert.ok(await ev(`choices().length===2 && choices()[0].innerText.includes(${JSON.stringify(switcher.current)})`));
            assert.equal(await ev('choices()[1].innerText'),routes[dest]);
            if((lang==='zh-cn'||lang==='fr') && dest==='cn')await shot('route-'+lang);
            if(theme==='dark'){await ev('choices()[0].focus()');await key('Tab',9);assert.ok(await ev('document.activeElement===choices()[1]'));await key('Enter',13);}
            else await pointer('choices()[1]');
            await reply();assert.equal(service.account.base,remoteRouteURL(dest));
            assert.ok(await ev(`$('.remote-office-dialog__detail').innerText.includes(${JSON.stringify(remoteRouteURL(dest))})`));
        }
        assert.equal(routeWrites,2);
        if(theme==='light')await pointer(button);
        else {await ev(`${buttons}[0].focus()`);await key('Tab',9);assert.ok(await ev(`document.activeElement===${button}`));await key('Enter',13);}
        await reply();
        assert.ok(await ev(`choices().length===3 && choices()[0].innerText.includes(${JSON.stringify(labels.enable)})`));
        assert.equal(await ev('styleOf(choices()[0])'),await ev('styleOf(choices()[1])'));await pointer('choices()[1]',false);
        if(lang==='zh-cn') await shot('global');
        await pointer('choices()[0]');await reply();assert.ok(await ev(`$('.remote-office-dialog__detail').innerText.includes(${JSON.stringify(labels.scope)})`));
        if(lang==='de')await shot('consent');
        await pointer(`$('dialog[open] .remote-office-dialog__primary')`);await reply();assert.ok(view.enabled);
        assert.ok(await ev(`choices()[0].innerText.includes(${JSON.stringify(labels.disable)})`));
        await pointer('choices()[0]');await reply();assert.equal(view.enabled,false);
        await key('Escape',27);assert.equal(await ev('officeQueue.shift()?.type'),'remoteOffice/close');ui.cancel();await done;
        assert.ok(await ev(`!$('dialog[open]')`));
    }
    await close();console.log(JSON.stringify({width,theme,languages:langs.length,routeRoundTrips:langs.length,enableDisable:true,fit:true,keyboard:true}));
}
async function main(){
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'file-settings-'));let driver;
    try {
        await fs.writeFile(path.join(dir,'settings.html'),config.html(path.resolve(__dirname,'..'),settingsHost));
        await fs.writeFile(path.join(dir,'chat.html'),await html(chatHost));driver=browser(dir);
        for(const width of [320,760])for(const theme of ['light','dark'])await check(driver,dir,width,theme);
    } finally {await driver?.close();await fs.rm(dir,{recursive:true,force:true,maxRetries:4});}
}
main().catch(error=>{console.error(error.message,error.stack?.split('\n').find(line=>line.includes('check-file-assistant.cjs')));process.exitCode=1;});
