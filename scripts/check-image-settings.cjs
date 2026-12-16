/** @file R31: offline image settings acceptance using the complete chat page, native input and a synthetic host. */
'use strict';
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
const {pathToFileURL} = require('node:url');
const assert = require('node:assert/strict');
const {browser} = require('./check-setup-draft.cjs');
const {html} = require('./check-chat-long-content.cjs');

/** Simulate configuration reads and explicit receipts; retain no submitted password or payload. */
function host() {
    const send=m=>dispatchEvent(new MessageEvent('message',{data:{type:'from-extension',message:m}}));
    const cfg={revision:1,enabled:true,source:'custom',providerId:'p',modelId:'chosen',baseUrl:'https://fixture.invalid',authMode:'bearer',supportsPng:true};
    let models=['alternative','chosen'],id='',checking=false,saves=0,checks=0,validReplacements=0,secretOnCheck=false,stateWrites=0;
    const state=requestId=>send({type:'imageGeneration/state',requestId,state:{config:{...cfg},hasApiKey:true,providers:[{id:'p',name:'Provider',baseUrl:'https://fixture.invalid',models:models.map(modelId=>({modelId,displayName:modelId}))}]}});
    window.acquireVsCodeApi=()=>({getState:()=>({}),setState(){stateWrites++;},postMessage(m){
        if(m.type==='imageGeneration/configGet') queueMicrotask(()=>state(m.requestId));
        if(m.type==='imageGeneration/tasksList') queueMicrotask(()=>send({type:'imageGeneration/taskUpdate',scopeId:'fixture',requestId:m.requestId,tasks:[]}));
        if(m.type==='imageGeneration/configSave'||m.type==='imageGeneration/configCheck') {
            id=m.requestId;checking=m.type.endsWith('Check');
            if(checking){checks++;secretOnCheck ||= 'apiKey' in m.input;}
            else {saves++;if(m.input.keyAction==='replace'&&m.input.apiKey==='offline-canary')validReplacements++;}
        }
    }});
    window.fixture={reply(ok){send({type:'imageGeneration/saveResult',requestId:id,ok,checked:checking,...(!ok?{error:'IMAGE_STORAGE_FAILED',errorDetail:{stage:'checkpoint',reason:'WRITE_FAILED',message:'Fixture storage is unavailable.'}}:{})});},
        provider(){cfg.source='provider';cfg.modelId='chosen';cfg.revision++;},drop(){models=['alternative'];state();},
        metrics:()=>({saves,checks,validReplacements,secretOnCheck,stateWrites})};
}

/** Click real controls in the original chat Webview and return only counts, booleans and contrast ratios. */
async function exercise(driver,url,width,baseline){
    const {targetId}=await driver.command('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await driver.command('Target.attachToTarget',{targetId,flatten:true});
    const cmd=(m,p)=>driver.command(m,p,sessionId);
    const ev=async expression=>{const r=await cmd('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error('Unexpected page exception');return r.result.value;};
    const click=async selector=>{const pt=await ev(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return null;el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return el.contains(document.elementFromPoint(x,y))?{x,y}:null})()`);assert.ok(pt,'Control not reachable: '+selector);for(const type of ['mousePressed','mouseReleased'])await cmd('Input.dispatchMouseEvent',{type,...pt,button:'left',clickCount:1});};
    const chip='[data-role="composer-image-chip"]',key='input[name="apiKey"]', save='.image-picker__button--primary', check='.image-picker__footer > button',remove='.image-picker__key-row button';
    await cmd('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:false});await cmd('Page.navigate',{url});
    for(let i=0;i<100&&!await ev('!!document.querySelector(".composer-shortcut-bar")');i++)await new Promise(r=>setTimeout(r,25));
    await ev(`document.body.classList.add('vscode-light');for(const [k,v] of Object.entries({'editor-background':'#fff','editorWidget-background':'#f3f3f3','foreground':'#333','descriptionForeground':'#565656','input-background':'#fff','input-foreground':'#333','textLink-foreground':'#005a9e'})) document.body.style.setProperty('--vscode-'+k,v);window.$=s=>document.querySelector(s);window.health=()=>$('.image-picker__enable-row + .image-picker__summary').children[1].textContent`);
    await click(chip);await click(key);await cmd('Input.insertText',{text:'offline-canary'});await click(save);await ev('fixture.reply(false)');
    const retained=await ev(`$('${key}').value==='offline-canary'`);
    const contrast=await ev(`(()=>{const lum=c=>c.match(/[\\d.]+/g).slice(0,3).map(x=>+x/255).map(x=>x<=0.04045?x/12.92:((x+0.055)/1.055)**2.4).reduce((s,x,i)=>s+x*[.2126,.7152,.0722][i],0);const a=lum(getComputedStyle($('.image-picker__feedback')).color),b=lum(getComputedStyle($('.image-picker')).backgroundColor);return +((Math.max(a,b)+.05)/(Math.min(a,b)+.05)).toFixed(2)})()`);
    await click(save);await ev('fixture.reply(false)');await click(check);await ev('fixture.reply(false)');
    const checkDetail=await ev(`health().includes('checkpoint') && health().includes('WRITE_FAILED') && !$('.image-picker__feedback').textContent`);
    await click(check);await ev('fixture.reply(true)');const checkSuccess=await ev(`health().includes('not been tested') && !$('.image-picker__feedback').textContent`);
    await click(remove);const deleteMarked=await ev(`$('${remove}').getAttribute('aria-pressed')==='true' && $('${key}').disabled && $('#image-key-status').textContent!=='No key saved'`);await click(remove);
    const memoryOnly=await ev(`!localStorage.length && !sessionStorage.length && !document.body.innerHTML.includes('offline-canary')`);
    // HTMLDialogElement.close() queues its close event. Wait for the form reset
    // before opening the next case, rather than racing that event with the next click.
    const watchClose=()=>ev(`void(window.closedPicker=new Promise(resolve=>{
        const timer=setTimeout(()=>resolve(false),3000);
        $('.image-picker').addEventListener('close',()=>{clearTimeout(timer);resolve(true);},{once:true});
    }))`);
    const closed=async()=>assert.equal(await ev('window.closedPicker'),true,'Dialog close did not settle');
    await watchClose();await click(save);await ev('fixture.reply(true)');await closed();const cleared=await ev(`!$('.image-picker').open && !$('${key}').value`);
    await ev('fixture.provider()');await click(chip);await ev('fixture.drop()');const noFallback=()=>ev(`$('select[name="providerModel"]').value!=='alternative'`);
    const removedLive=await noFallback();const before=await ev('fixture.metrics().saves');await click(save);const blocked=await ev(`fixture.metrics().saves===${before}`);
    if(!blocked)await ev('fixture.reply(false)');await watchClose();await click('.image-picker__close');await closed();await click(chip);const removedOnOpen=await noFallback();
    const missingPlaceholder=await ev(`$('select[name="providerModel"]').selectedOptions[0]?.disabled && $('select[name="providerModel"]').selectedOptions[0]?.textContent.includes('chosen')`);
    // Only an explicit selection can replace the missing ID. A cancelled draft and its late receipt must not affect the next opening.
    if(!baseline) {
        assert.ok(missingPlaceholder,'Deleted model must be visibly unavailable');
        await ev(`const select=$('select[name="providerModel"]');select.value='alternative';select.dispatchEvent(new Event('input',{bubbles:true}));select.dispatchEvent(new Event('change',{bubbles:true}))`);
        await click(check);assert.equal(await ev('fixture.metrics().checks'),3);await ev('fixture.reply(true)');
        await click('.image-picker__source-option:last-child span');await click(key);await cmd('Input.insertText',{text:'offline-canary'});await click(save);
        await watchClose();
        for(const type of ['keyDown','keyUp']) await cmd('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        await closed();assert.ok(await ev(`!$('.image-picker').open && !$('${key}').value`),'Escape must discard the password even during a save');
        await click(chip);await ev('fixture.reply(true)');assert.ok(await ev(`$('.image-picker').open && !$('${key}').value && !$('.image-picker__reload').disabled`),'Old receipt must not close or lock the new dialog');
    }
    const fits=await ev(`$('.image-picker__body').scrollWidth <= $('.image-picker__body').clientWidth+1`);
    const metrics=await ev('fixture.metrics()');console.log(JSON.stringify({width,retained,contrast,checkDetail,checkSuccess,deleteMarked,memoryOnly,cleared,removedLive,removedOnOpen,blocked,fits,...metrics}));
    if(!baseline){assert.ok(retained&&checkDetail&&checkSuccess&&deleteMarked&&memoryOnly&&cleared&&removedLive&&removedOnOpen&&blocked&&fits&&contrast>=4.5);assert.deepEqual(metrics,{saves:4,checks:3,validReplacements:4,secretOnCheck:false,stateWrites:0});}
    await driver.command('Target.closeTarget',{targetId});
}

/** Run with private scratch files and a disposable Chrome profile, never a live image service. */
async function main(){const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'image-settings-'));let driver;try{const file=path.join(tmp,'chat.html');await fs.writeFile(file,await html(host));driver=browser(tmp);for(const width of [320,760])await exercise(driver,pathToFileURL(file).href,width,process.argv.includes('--baseline'));}finally{if(driver)await driver.close();await fs.rm(tmp,{recursive:true,force:true,maxRetries:4});}}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
