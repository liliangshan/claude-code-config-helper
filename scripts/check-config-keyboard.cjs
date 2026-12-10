/** @file R29: exercise the complete config Webview with local fixture data and real Chrome input. Run after compile. */
'use strict';
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
const {pathToFileURL} = require('node:url');
const assert = require('node:assert/strict');
const {browser} = require('./check-setup-draft.cjs');
const {html} = require('./check-provider-removal.cjs');

/** Simulate only host messages. Keep counts and request IDs, never form payloads or input contents. */
function fixtureHost() {
    const send=data=>dispatchEvent(new MessageEvent('message',{data}));
    const providers=['p','q'].map(id=>({id,name:'Provider '+id,enabled:true,updatedAt:1,apiType:'openai-compatible',authMode:'auth_token',baseUrl:'https://fixture.invalid',autoFetchModels:false,models:[{modelId:'long'.repeat(38),displayName:'alias'.repeat(21),enabled:true}]}));
    const refresh=()=>send({type:'state',payload:{providers,currentModel:null,resolvedLanguage:'en',configuredLanguage:'en'}});
    const ad=()=>send({type:'ad',payload:{image:'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="80"><rect width="640" height="80" fill="gray"/></svg>'),url:'https://example.invalid'}});
    let saves=0,id='';window.testHost={ad,refresh,count:()=>saves,receipt:(ok)=>send({type:'config/saveReceipt',submissionId:id,ok})};
    window.acquireVsCodeApi=()=>({postMessage(m){if(m.type==='ready'){if(location.hash==='#early')ad();refresh();}if(m.type==='saveModel'||m.type==='saveProvider'){saves++;id=m.submissionId;}}});
}

/** Probe layout and exercise form submission through actual keyboard and pointer events. */
async function check(driver,url,width,baseline) {
    const {targetId}=await driver.command('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await driver.command('Target.attachToTarget',{targetId,flatten:true});
    const cmd=(method,args)=>driver.command(method,args,sessionId);
    const ev=async expression=>{const r=await cmd('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error('Unexpected fixture exception');return r.result.value;};
    const click=async selector=>{const point=await ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:null;})()`);assert.ok(point,'unreachable '+selector);for(const type of ['mousePressed','mouseReleased'])await cmd('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});};
    const key=async k=>{for(const type of ['keyDown','keyUp'])await cmd('Input.dispatchKeyEvent',{type,key:k,code:k,windowsVirtualKeyCode:{Enter:13,Escape:27,Tab:9}[k],...(k==='Enter'&&type==='keyDown'?{text:'\r',unmodifiedText:'\r'}:{})});};
    const card='[data-provider-id="p"] ', edit=card+'.js-edit-provider', toggle=card+'.js-toggle-models', add=card+'.js-add-model', row=card+'.js-edit-model';
    await cmd('Emulation.setDeviceMetricsOverride',{width,height:850,deviceScaleFactor:1,mobile:false});await cmd('Page.navigate',{url:url+(width===320?'#early':'#late')});
    for(let i=0;i<100&&!await ev('!!document.querySelector(".provider-card")');i++)await new Promise(r=>setTimeout(r,25));
    await click(edit);if(width===760)await ev('testHost.ad()');
    for(let i=0;i<60&&!await ev('document.querySelector("#adBanner").offsetHeight>0');i++)await new Promise(r=>setTimeout(r,25));
    const layout=await ev(`(()=>{scrollTo(0,0);const a=document.querySelector('.ad-label');const r=a.getBoundingClientRect();a.style.pointerEvents='auto';const over=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===a;a.style.removeProperty('pointer-events');return {adShown:a.offsetHeight>0,badgeOverModal:over,providerFocus:document.activeElement.id,labels:[...document.querySelectorAll('.modal label')].every(l=>!!l.control)};})()`);
    await key('Escape');layout.escape=await ev('!document.querySelector(".modal")');layout.returnFocus=await ev('document.activeElement.matches(".js-edit-provider")');
    if(!layout.escape)await click('#btn-cancel-modal');
    // Wait for the reference image to decode before sampling both sides of a synchronous list refresh.
    await ev(`document.getElementById('adBannerImg').decode()`);await ev(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
    // Sample within the same turn to detect removal of an already loaded image while expanding the list.
    Object.assign(layout,await ev(`(()=>{const banner=document.getElementById('adBanner'),h=banner.offsetHeight;document.querySelector('${toggle}').click();const table=document.querySelector('.model-table'),card=table.closest('article');return {heightStable:document.getElementById('adBanner').offsetHeight===h,tableOverflow:Math.ceil(table.getBoundingClientRect().right-card.getBoundingClientRect().right),pageOverflow:document.documentElement.scrollWidth-innerWidth};})()`));
    console.log(JSON.stringify({width,...layout}));
    if(baseline){await driver.command('Target.closeTarget',{targetId});return;}
    assert.ok(layout.adShown&&!layout.badgeOverModal&&layout.labels&&layout.escape&&layout.returnFocus&&layout.heightStable&&layout.tableOverflow<=1&&layout.pageOverflow<=1&&layout.providerFocus==='provider-name','keyboard/layout regression');
    await click(row);assert.ok(await ev(`document.activeElement.id==='model-display' && [...document.querySelectorAll('.modal label')].every(l=>!!l.control)`));
    await key('Escape');assert.ok(await ev(`document.activeElement.matches('.js-edit-model')`));
    await click(add);assert.equal(await ev('document.activeElement.id'),'model-id');
    await click('#model-display');await cmd('Input.insertText',{text:'draft alias'});await key('Enter');
    assert.ok(await ev(`testHost.count()===0 && document.querySelector('#model-display').value==='draft alias' && document.activeElement.id==='model-id'`));
    await cmd('Input.insertText',{text:'new-model'});await key('Enter');await key('Enter');await key('Escape');
    assert.ok(await ev(`testHost.count()===1 && !!document.querySelector('.modal')`));await ev('testHost.refresh();testHost.receipt(false)');
    assert.ok(await ev(`document.querySelector('#model-display').value==='draft alias' && !document.querySelector('.modal-backdrop').inert`));
    await click('#model-display');await key('Enter');await ev('testHost.receipt(true)');assert.ok(await ev(`testHost.count()===2 && document.activeElement.matches('.js-add-model')`));
    await click(edit);await click('#provider-base-url');await ev(`document.querySelector('#provider-base-url').value='not a URL'`);await key('Enter');
    assert.ok(await ev(`testHost.count()===2 && document.querySelector('#provider-base-url').value==='not a URL'`));
    await ev(`document.querySelector('#provider-base-url').value='https://fixture.invalid/edited'`);await key('Enter');await key('Enter');await ev('testHost.receipt(true)');
    assert.ok(await ev(`testHost.count()===3 && document.activeElement.matches('.js-edit-provider')`));await driver.command('Target.closeTarget',{targetId});
}

/** Run against an ephemeral browser profile and local data only. */
async function main(){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'config-keyboard-'));let driver;try{const page=path.join(dir,'config.html');await fs.writeFile(page,html(path.resolve(__dirname,'..'),fixtureHost));driver=browser(dir);for(const width of [320,760])await check(driver,pathToFileURL(page).href,width,process.argv.includes('--baseline'));}finally{if(driver)await driver.close();await fs.rm(dir,{recursive:true,force:true});}}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
