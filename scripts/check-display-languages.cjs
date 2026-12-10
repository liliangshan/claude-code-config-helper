/** @file L01 offline Chrome acceptance for localized settings, shared prompts and the chat context popover. */
'use strict';
const assert=require('node:assert/strict'), fs=require('node:fs/promises'), os=require('node:os'), path=require('node:path');
const {pathToFileURL}=require('node:url');
const {browser}=require('./check-setup-draft.cjs');

/** Supply synthetic settings for a single provider; the Webview never reaches the network. */
function configHost(){
    const send=data=>dispatchEvent(new MessageEvent('message',{data}));
    window.setLanguage=language=>send({type:'state',payload:{resolvedLanguage:language,configuredLanguage:language,currentModel:null,providers:[{id:'fixture',name:'Fixture',enabled:true,autoFetchModels:false,models:[],apiType:'openai-compatible',updatedAt:1}]}});
    window.acquireVsCodeApi=()=>({postMessage(m){if(m.type==='ready')window.setLanguage('en');}});
}

/** Open each real Webview shell at the requested width and drive only local controls. */
async function check(driver,files,width){
    const {targetId}=await driver.command('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await driver.command('Target.attachToTarget',{targetId,flatten:true});
    const cmd=(name,args)=>driver.command(name,args,sessionId);
    const ev=async expression=>{const r=await cmd('Runtime.evaluate',{expression,returnByValue:true});if(r.exceptionDetails)throw Error('Browser fixture exception');return r.result.value;};
    const open=async (file,ready)=>{await cmd('Page.navigate',{url:pathToFileURL(file).href});for(let i=0;i<100;i++){if(await ev(ready))return;await new Promise(r=>setTimeout(r,30));}throw Error('Missing page state: '+ready);};
    const fits=()=>ev('document.documentElement.scrollWidth <= innerWidth+1');
    await cmd('Emulation.setDeviceMetricsOverride',{width,height:850,mobile:false,deviceScaleFactor:1});
    await open(files.config,'!!document.querySelector(".js-add-model")');
    for(const [locale,cache,reason] of [['en','Prompt Cache Mode','Thinking Mode'],['fr','Cache du prompt','Mode de raisonnement'],['de','Prompt-Cache-Modus','Denkmodus']]){
        await ev(`setLanguage(${JSON.stringify(locale)});document.querySelector('.js-add-model').click()`);
        assert.deepEqual(await ev(`[...document.querySelectorAll('label[for="model-cache-mode"],label[for="model-reasoning-mode"]')].map(e=>e.textContent)`),[cache,reason]);
        assert.ok(await ev(`(()=>{const m=document.querySelector('.modal'),ref=document.querySelector('#model-id');return m.scrollWidth<=m.clientWidth+1 && getComputedStyle(ref).fontSize===getComputedStyle(document.querySelector('#model-cache-mode')).fontSize})()`),'model editor layout '+width+' '+locale);
        await ev(`document.querySelector('#btn-cancel-modal').click()`);
    }
    await open(files.shared,'!!window.flow?.count("ready")');
    assert.equal(await ev(`document.querySelector('#save-global').textContent`),'Globale Einstellungen speichern');
    await ev(`document.querySelector('#tab-workspace').click();flow.send({type:'workspaceScope',available:false})`);
    assert.ok(await fits() && await ev(`document.querySelector('#save-workspace').disabled && !document.querySelector('#workspace-unavailable').hidden && document.querySelector('#workspace-unavailable').textContent.includes('globalen Einstellungen')`));
    await open(files.chat,'!!window.probe?.ready()');
    await ev(`probe.send({type:'tokenBudget/usage',used:50,limit:2000});document.querySelector('[data-role="token-meter"]').click()`);
    for(const [language,title] of [['de','Kontextfenster'],['fr','Fenêtre de contexte'],['unsupported','Context window']]){
        await ev(`probe.send({type:'i18n/update',language:${JSON.stringify(language)}})`);
        assert.equal(await ev(`document.querySelector('[data-i18n="contextWindowTitle"]').textContent`),title);
    }
    assert.ok(await fits());
    await driver.command('Target.closeTarget',{targetId});console.log(`PASS ${width}px: EN/FR/DE model options, workspace scope and chat language fallback`);
}

/** Keep all three generated pages and the Chrome profile private to this test run. */
async function main(){
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'display-languages-'));let driver;
    try{
        const files=Object.fromEntries(['config','shared','chat'].map(k=>[k,path.join(dir,k+'.html')]));
        const config=require('./check-provider-removal.cjs').html(path.resolve(__dirname,'..'),configHost);
        const shared=require('./check-shared-settings.cjs').pageHtml('de');
        const chat=await require('./check-chat-long-content.cjs').html();
        await Promise.all([fs.writeFile(files.config,config),fs.writeFile(files.shared,shared),fs.writeFile(files.chat,chat)]);
        driver=browser(dir);for(const width of [320,760])await check(driver,files,width);
    }finally{if(driver)await driver.close();await fs.rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:150});}
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
