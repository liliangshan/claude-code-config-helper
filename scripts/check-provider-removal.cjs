/** @file Full, offline configuration Webview acceptance for provider deletion. Run after compiling. */
'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const assert = require('node:assert/strict');
const {browser} = require('./check-setup-draft.cjs');

/** Fake the extension transport only. No network, configuration writes or secrets. */
function hostStub() {
    const send = data => window.dispatchEvent(new MessageEvent('message',{data}));
    const rows = ['selected','other'].map(id=>({id,name:'Provider '+id,updatedAt:11,enabled:true,hasApiKey:true,autoFetchModels:false,apiType:'anthropic',authMode:'api_key',baseUrl:'https://example.invalid',models:[{modelId:id==='selected'?'long'.repeat(42):'other-only',enabled:true}]}));
    let deletion, writes=0;
    function refresh(){send({type:'state',payload:{providers:structuredClone(rows),currentModel:{providerId:'selected',modelId:rows[0].models[0].modelId},configuredLanguage:'zh-cn',resolvedLanguage:'zh-cn'}});}
    window.acquireVsCodeApi=()=>({postMessage(m){
        if(m.type==='ready'){refresh();return;}
        // Opening the full settings view also reads the local cloud catalog. Count
        // every other operation as before, including any accidental cloud write.
        if(m.type==='cloudStorage/list'){
            queueMicrotask(()=>send({type:'cloudStorage/result',requestId:m.requestId,ok:true,state:{revision:0,profiles:[],folders:[],urlFetchEnabled:false}}));
            return;
        }
        writes++;if(m.type==='deleteProvider')deletion=m;
    }});
    window.testHost={writes:()=>writes,deleted:()=>deletion?.payload,late(){rows[0].models.push({modelId:'late-model'});rows[0].updatedAt++;refresh();},
        finish(ok){if(ok){rows.shift();refresh();}send({type:'config/saveReceipt',submissionId:deletion.submissionId,ok});}};
}

/** Render the complete settings view, retaining the production markup, CSS, script order and CSP. */
function html(root, host = hostStub) {
    require('../out/chat/__tests__/testUtils/vscodeStub').installVscodeStub({values:{}});
    require('vscode').Uri.joinPath=(base,...parts)=>path.join(base,...parts);
    const {ConfigWebviewController}=require('../out/views/configView');
    const controller=Object.assign(Object.create(ConfigWebviewController.prototype),{context:{extensionUri:root},host:{webview:{asWebviewUri:p=>pathToFileURL(p).href,cspSource:'file:'}}});
    const page=controller.renderHtml(), nonce=page.match(/<script nonce="([^"]+)"/)[1];
    return page.replace('</head>',`<style>:root{--vscode-editor-background:#222;--vscode-editor-foreground:#eee;--vscode-sideBar-background:#282828;--vscode-descriptionForeground:#ccc;--vscode-panel-border:#555;--vscode-font-size:13px;--vscode-font-family:system-ui;--vscode-input-background:#333;--vscode-button-background:#2672a3;--vscode-button-foreground:white;--vscode-errorForeground:#f88}</style><script nonce="${nonce}">(${host.toString()})()</script></head>`);
}

/** Exercise the modal with real pointer and keyboard input in an isolated Chrome profile. */
async function check(driver,url,width) {
    const {targetId}=await driver.command('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await driver.command('Target.attachToTarget',{targetId,flatten:true});
    const cmd=(method,args)=>driver.command(method,args,sessionId);
    const evaluate=async expression=>{const r=await cmd('Runtime.evaluate',{expression,returnByValue:true});if(r.exceptionDetails) throw Error('Unexpected page exception');return r.result.value;};
    const click=async selector=>{
        const point=await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:null;})()`);
        assert.ok(point,`unreachable control ${selector}`);
        for(const type of ['mousePressed','mouseReleased'])await cmd('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
    };
    await cmd('Emulation.setDeviceMetricsOverride',{width,height:850,deviceScaleFactor:1,mobile:false});await cmd('Page.navigate',{url});
    const card='[data-provider-id="selected"] ';
    for(let i=0;i<100&&!await evaluate('!!document.querySelector(".provider-card")');i++)await new Promise(r=>setTimeout(r,25));
    await click(card+'.js-edit-provider');await evaluate(`window.modalStyle=()=>{const s=getComputedStyle(document.querySelector('.modal'));return [s.width,s.padding,s.fontSize,s.borderRadius].join('|');};window.reference=modalStyle()`);await click('#btn-cancel-modal');
    await click(card+'.js-delete-provider');
    assert.ok(await evaluate(`innerWidth===${width} && reference===modalStyle() && document.activeElement.id==='btn-cancel-modal' && testHost.writes()===0 && document.querySelector('.provider-removal li').textContent==='long'.repeat(42) && !document.querySelector('.provider-removal').textContent.includes('other-only') && document.querySelector('.modal').scrollWidth<=document.querySelector('.modal').clientWidth+1`));
    await cmd('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await cmd('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    assert.ok(await evaluate(`testHost.writes()===0 && !document.querySelector('.modal') && document.querySelectorAll('.provider-card').length===2`));
    await click(card+'.js-delete-provider');await click('#btn-cancel-modal');assert.equal(await evaluate('testHost.writes()'),0);
    await click(card+'.js-delete-provider');await evaluate('testHost.late()');await click('#btn-confirm-removal');
    assert.ok(await evaluate(`testHost.deleted().providerId==='selected' && testHost.deleted().expectedRevision===11 && document.querySelector('.modal-backdrop').inert`));
    await evaluate('testHost.finish(false)');await click('#btn-cancel-modal');await click(card+'.js-delete-provider');
    assert.ok(await evaluate(`document.querySelector('.provider-removal').textContent.includes('late-model')`));
    await click('#btn-confirm-removal');assert.equal(await evaluate('testHost.deleted().expectedRevision'),12);await evaluate('testHost.finish(true)');
    assert.ok(await evaluate(`testHost.writes()===2 && !document.querySelector('.modal') && document.querySelectorAll('.provider-card').length===1 && !!document.querySelector('[data-provider-id="other"]')`));
    await driver.command('Target.closeTarget',{targetId});console.log(`PASS ${width}px: scoped review, long model ID, pointer/keyboard cancel, stale receipt and reconfirmation`);
}

/** Use temporary local files and no installed extension instance. */
async function main(){const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'provider-review-'));let driver;
    try{const page=path.join(tmp,'view.html');await fs.writeFile(page,html(path.resolve(__dirname,'..')));driver=browser(tmp);for(const width of [320,760])await check(driver,pathToFileURL(page).href,width);}
    finally{if(driver)await driver.close();await fs.rm(tmp,{recursive:true,force:true});}}
module.exports = {html};
if (require.main === module) main().catch(e=>{console.error(e.message);process.exitCode=1;});
