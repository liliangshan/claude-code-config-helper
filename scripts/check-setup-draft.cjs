/** @file Offline, full-page setup draft regression. Run after compile: node scripts/check-setup-draft.cjs (CHROME_BIN may override Chrome). */
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');

/** Emit host-shaped events for two imaginary providers. Retain only submission IDs and counters, never credentials. */
function installHost() {
    const send=data=>window.dispatchEvent(new MessageEvent('message',{data}));
    const inner=message=>send({type:'setup/providers',message});
    const providers=['A','B'].map(id=>({id,name:'Provider '+id,baseUrl:'https://example.invalid/'+id,apiType:'openai-compatible',authMode:'auth_token',enabled:true,autoFetchModels:id==='A',hasApiKey:true,models:[],updatedAt:1}));
    const snapshot=()=>inner({type:'state',providersOnly:true,payload:{providers:structuredClone(providers),resolvedLanguage:'en'}});
    const setup=(step=2)=>send({type:'setup',language:'en',busy:false,canReturnToSettings:false,state:{environmentId:'offline:fixture',lastStep:step},models:providers.flatMap(p=>p.models.map(m=>({...m,providerId:p.id,label:m.displayName}))),installRoot:'/fixture',cliPath:'/fixture/cli'});
    let receipt='', saves=0, stateWrites=0;
    window.acquireVsCodeApi=()=>({setState(){stateWrites++;},postMessage(envelope){
        if(envelope.type==='ready')setup();
        const m=envelope.message;if(envelope.type!=='setup/providers'||!m)return;
        if(m.type==='ready')snapshot();
        else if(m.type==='saveProvider'||m.type==='saveModel'){receipt=m.submissionId;saves++;}
    }});
    window.flow={setup,receipt:(id,ok)=>inner({type:'config/saveReceipt',submissionId:id,ok}),last:()=>receipt,saves:()=>saves,stateWrites:()=>stateWrites,
        late(){providers[0].models=[{modelId:'model-after-A',displayName:'Discovered model',enabled:true}];providers[0].updatedAt=2;
            setup();snapshot();inner({type:'providerFetch',payload:{id:'A',revision:2,phase:'updated',count:1,saved:true,at:1}});setup();}};
}

/** Obtain the actual wizard HTML, script order and CSP from the setup controller; inject only a local host stub and theme. */
function pageHtml(root, host = installHost) {
    require('../out/chat/__tests__/testUtils/vscodeStub').installVscodeStub({values:{}});
    const vscode=require('vscode');vscode.Uri.joinPath=(base,...parts)=>path.join(base,...parts);
    const {SetupController}=require('../out/setup/controller');const noop=()=>({dispose(){}});
    const view={webview:{asWebviewUri:p=>pathToFileURL(p).href,cspSource:'file:',onDidReceiveMessage:noop}};
    const attached=SetupController.prototype.attach.call({context:{extensionUri:root},manager:{onDidChange:noop}},view);
    const html=view.webview.html;attached.dispose();const nonce=html.match(/<script nonce="([^"]+)"/)[1];
    return html.replace('</head>',`<link rel="stylesheet" href="theme.css"><script nonce="${nonce}">(${host.toString()})()</script></head>`);
}

/** Connect over inherited pipes. For the two-origin fixture only, resolve its reserved .test hosts to loopback and nothing else. */
function browser(tmp, onEvent, loopbackSites = false) {
    const bin=process.env.CHROME_BIN||(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'chromium');
    const resolver=loopbackSites?'MAP v04-a.test 127.0.0.1,MAP v04-b.test 127.0.0.1,MAP * ~NOTFOUND':'MAP * ~NOTFOUND';
    const child=spawn(bin,['--headless','--remote-debugging-pipe','--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run','--no-default-browser-check',...(loopbackSites?['--no-proxy-server']:[]),'--host-resolver-rules='+resolver,'--user-data-dir='+path.join(tmp,'profile'),'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
    const pending=new Map();let next=0,buf='';
    const closed=new Promise(resolve=>child.once('close',resolve));
    const fail=()=>{for(const p of pending.values())p.reject(new Error('Browser pipe closed'));pending.clear();};
    child.on('error',fail);child.on('close',fail);child.stdio[4].setEncoding('utf8');child.stdio[4].on('data',s=>{buf+=s;let pos;while((pos=buf.indexOf('\0'))>=0){const msg=JSON.parse(buf.slice(0,pos));buf=buf.slice(pos+1);if(msg.method){onEvent?.(msg);continue;}const p=pending.get(msg.id);if(!p)continue;pending.delete(msg.id);if(msg.error)p.reject(new Error(p.method+' failed'));else p.resolve(msg.result);}});
    const command=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const id=++next;pending.set(id,{resolve,reject,method});child.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');});
    return {command,close:async()=>{child.kill();await closed;}};
}

/** Click and type through Chrome input, and check the live DOM without returning field contents. */
async function runWidth(driver,url,width,tmp) {
    const {targetId}=await driver.command('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await driver.command('Target.attachToTarget',{targetId,flatten:true});
    const cmd=(name,args)=>driver.command(name,args,sessionId);
    const evalPage=async(expression)=>{const r=await cmd('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error('Unexpected page exception');return r.result.value;};
    const check=async(expr,label)=>assert.ok(await evalPage(expr),`${width}px: ${label}`);
    const click=async(selector)=>{
        const at=await evalPage(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:null})()`);
        assert.ok(at,`${width}px: control not reachable: ${selector}`);for(const type of ['mousePressed','mouseReleased'])await cmd('Input.dispatchMouseEvent',{type,...at,button:'left',clickCount:1});
    };
    const key=async(key,code)=>{for(const type of ['keyDown','keyUp'])await cmd('Input.dispatchKeyEvent',{type,key,code,windowsVirtualKeyCode:key==='Tab'?9:13,...(type==='keyDown'&&key==='Enter'?{text:'\r',unmodifiedText:'\r'}:{})});};
    const edit=id=>`[data-provider-id="${id}"] .js-edit-provider`;
    await cmd('Emulation.setDeviceMetricsOverride',{width,height:850,deviceScaleFactor:1,mobile:false});await cmd('Page.navigate',{url});
    for(let i=0;i<100&&!await evalPage('!!document.querySelector(\'[data-provider-id="B"]\')');i++)await new Promise(r=>setTimeout(r,25));
    await check(`innerWidth===${width} && !!document.querySelector('#setup-providers')`,'full wizard did not mount');
    await click(edit('A'));await evalPage(`window.modalStyle=()=>{const s=getComputedStyle(document.querySelector('.modal'));return [s.fontSize,s.padding,s.borderRadius,s.width].join('|')};window.referenceStyle=modalStyle()`);
    await click('#btn-save-provider');await evalPage(`window.aReceipt=flow.last();flow.receipt(aReceipt,true)`);
    await click(edit('B'));await click('#provider-base-url');await key('Tab','Tab');await check(`document.activeElement.id==='provider-api-key'`,'keyboard focus did not reach key field');
    // Browser-local synthetic canary; never return it, persist it or log submitted payloads.
    await cmd('Input.insertText',{text:'offline-only-canary'});
    await evalPage(`window.draftName='Long provider '+('model-name-'.repeat(18));document.querySelector('#provider-name').value=draftName;document.querySelector('#provider-enabled').checked=false;document.querySelector('#provider-api-key').setSelectionRange(2,5);`);
    await evalPage(`flow.late();flow.receipt(aReceipt,true)`);
    await check(`document.querySelector('#provider-name')?.value===draftName && !document.querySelector('#provider-enabled').checked && document.querySelector('#provider-api-key').value==='offline-only-canary'`,'late A updates erased B draft');
    await check(`document.activeElement.id==='provider-api-key' && document.activeElement.selectionStart===2 && document.activeElement.selectionEnd===5`,'refresh moved the caret');
    await check(`modalStyle()===referenceStyle && document.documentElement.scrollWidth<=innerWidth && document.querySelector('.modal').scrollWidth<=document.querySelector('.modal').clientWidth+1`,'form style or narrow layout changed');
    await check(`flow.saves()===1 && flow.stateWrites()===0 && !document.body.innerHTML.includes('offline-only-canary') && !localStorage.length && !sessionStorage.length`,'draft escaped the live form');
    await click('#btn-save-provider');await evalPage(`window.firstB=flow.last();flow.late();flow.receipt(aReceipt,true)`);
    await check(`document.querySelector('.modal-backdrop').inert && flow.saves()===2`,'stale success unlocked B');
    await evalPage(`flow.receipt(firstB,false)`);await check(`document.querySelector('#provider-name').value===draftName && document.querySelector('#provider-api-key').value==='offline-only-canary' && !document.querySelector('.modal-backdrop').inert`,'failed save lost draft');
    await click('#btn-save-provider');await evalPage(`flow.receipt(firstB,true)`);await check(`document.querySelector('.modal-backdrop').inert`,'previous attempt closed retry');
    await evalPage(`flow.receipt(flow.last(),true)`);await check(`!document.querySelector('.modal') && !document.querySelector('.actions .primary').disabled && document.querySelector('[data-provider-id="A"]').textContent.includes('model-after-A')`,'success did not close or apply the latest catalog');
    await click(edit('B'));await check(`document.querySelector('#provider-api-key').value===''`,'saved secret restored');
    await click('#provider-api-key');await cmd('Input.insertText',{text:'discard-this-fixture'});await evalPage(`flow.late()`);await click('#btn-cancel-modal');
    await click(edit('B'));await check(`document.querySelector('#provider-api-key').value==='' && flow.saves()===3`,'cancel retained or submitted a draft');await click('#btn-cancel-modal');
    await click('[data-provider-id="B"] .js-add-model');await click('#model-id');await cmd('Input.insertText',{text:'offline-model'});await evalPage(`flow.late()`);
    await check(`document.querySelector('#model-id').value==='offline-model' && document.activeElement.id==='model-id'`,'model draft lost on refresh');
    await cmd('Runtime.evaluate',{expression:`document.querySelector('#btn-cancel-modal').focus()`});await key('Enter','Enter');await check(`!document.querySelector('.modal')`,'keyboard cancel did not close');
    await driver.command('Target.closeTarget',{targetId});console.log(`PASS ${width}px: provider and model drafts, late receipt, failed save, cancel, keyboard and layout`);
}

/** Run both required viewport sizes in private files and profiles; remove only this run's scratch directory. */
async function main() {
    const root=path.resolve(__dirname,'..'),tmp=await fs.mkdtemp(path.join(os.tmpdir(),'setup-draft-'));let driver;
    try {
        await fs.writeFile(path.join(tmp,'theme.css'),':root{--vscode-font-family:system-ui;--vscode-font-size:13px;--vscode-editor-background:#202122;--vscode-editor-foreground:#eee;--vscode-foreground:#eee;--vscode-descriptionForeground:#bbb;--vscode-input-background:#383838;--vscode-panel-border:#555;--vscode-sideBar-background:#292929;--vscode-focusBorder:#48a;--vscode-button-background:#2672a3;--vscode-button-foreground:white}');
        const page=path.join(tmp,'wizard.html');await fs.writeFile(page,pageHtml(root));driver=browser(tmp);
        for(const w of [320,760])await runWidth(driver,pathToFileURL(page).href,w,tmp);
    } finally {if(driver)await driver.close();await fs.rm(tmp,{recursive:true,force:true});}
}
module.exports = { browser, pageHtml };
if (require.main === module) main().catch(e=>{console.error(e.message);process.exitCode=1;});
