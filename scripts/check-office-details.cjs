/** @file R32: full chat Webview tests for literal office details and structured localized errors. Run after compiling. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
const {pathToFileURL} = require('node:url');
const {browser} = require('./check-setup-draft.cjs');
const {html} = require('./check-chat-long-content.cjs');

/** Emit only synthetic office prompt frames correlated to the locally opened dialog. */
function host() {
    const send=message=>dispatchEvent(new MessageEvent('message',{data:{type:'from-extension',message}}));
    let sid='',step=0;
    window.acquireVsCodeApi=()=>({getState:()=>({}),setState(){},postMessage(m){if(m.type==='remoteOffice/open')sid=m.sessionId;}});
    window.officeFixture={show(kind,detail,errorCode){send({type:'remoteOffice/prompt',sessionId:sid,promptId:String(++step),prompt:{kind,title:'Fixture',detail,errorCode}});},language(language){send({type:'i18n/update',language});}};
}

/** Open the actual dialog with pointer input; compare its displayed text, not its translation dictionary. */
async function check(driver,url,width,baseline){
    const {targetId}=await driver.command('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await driver.command('Target.attachToTarget',{targetId,flatten:true});
    const cmd=(name,args)=>driver.command(name,args,sessionId);
    const ev=async expression=>{const r=await cmd('Runtime.evaluate',{expression,returnByValue:true});if(r.exceptionDetails)throw Error('Office fixture exception');return r.result.value;};
    await cmd('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:false});await cmd('Page.navigate',{url});
    const selector='[data-role="remote-office-open"]';for(let i=0;i<100&&!await ev(`!!document.querySelector('${selector}')`);i++)await new Promise(r=>setTimeout(r,25));
    const pos=await ev(`(()=>{const b=document.querySelector('${selector}');b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    for(const type of ['mousePressed','mouseReleased'])await cmd('Input.dispatchMouseEvent',{type,...pos,button:'left',clickCount:1});
    const notice=require('../out/remoteWorkspace/status').remoteOfficeLabels('zh-cn').directoryAccess;
    assert.ok(notice.includes('任务摘要') && notice.includes('电脑附件'));
    const result=await ev(`(()=>{
        const f=officeFixture,p=()=>document.querySelector('dialog[open] .remote-office-dialog__detail');
        const access=${JSON.stringify(notice)};
        f.language('zh-cn');f.show('warning',access);
        const queueAccess=p()?.textContent===access && p().scrollWidth<=p().clientWidth+1;
        const plain=(kind,detail,code)=>{f.show(kind,detail,code);return p()?.textContent===detail;};
        const translated=(code,expected)=>{f.show('error','Context: FIXTURE_PC',code);return p()?.textContent===expected+' ('+code+')';};
        f.language('zh-cn');const literal=[plain('info','Machine: MY_PC'),plain('warning','Directory: API_V2'),plain('info','HTTPS_REQUIRED'),plain('error','Context: STALE_TARGET'),plain('info','Machine: HTTPS_REQUIRED','HTTPS_REQUIRED'),plain('error','Folder: API_V2','not a code')].every(Boolean);
        const local=translated('INVALID_SYSTEM_URL','服务地址必须以 /workspace/ 结尾');
        f.language('fr');const english=translated('INVALID_SYSTEM_URL','Use a service URL ending in /workspace/');
        const special=translated('PASSWORD_REQUIRED','Saisissez un mot de passe');
        const generic=translated('FIXTURE_UNKNOWN','Impossible de terminer cette étape. Réessayez.');
        const long='设备详情：<fixture>\\nDirectory: '+ 'LONG_DIRECTORY_'.repeat(20)+'API_V2';
        const exact=plain('info',long);const d=p().closest('dialog');const fits=p().scrollWidth<=p().clientWidth+1 && d.scrollWidth<=d.clientWidth+1;
        return {queueAccess,literal,local,english,special,generic,exact,fits};})()`);
    console.log(JSON.stringify({width,...result}));
    if(!baseline)assert.ok(Object.values(result).every(Boolean),'Detail or fallback mismatch');
    await cmd('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    assert.equal(await ev('!!document.querySelector(".remote-office-dialog[open]")'),false);
    await driver.command('Target.closeTarget',{targetId});
}

/** Use a disposable browser profile; never sign in, access a remote endpoint or load real workspace details. */
async function main(){const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'office-detail-'));let driver;try{const page=path.join(tmp,'chat.html');await fs.writeFile(page,await html(host));driver=browser(tmp);for(const width of [320,760])await check(driver,pathToFileURL(page).href,width,process.argv.includes('--baseline'));}finally{if(driver)await driver.close();await fs.rm(tmp,{recursive:true,force:true});}}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
