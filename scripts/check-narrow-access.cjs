/** @file L05 offline keyboard, theme and narrow-pane acceptance; run after compilation. */
'use strict';
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {browser,pageHtml}=require('./check-setup-draft.cjs'),{html}=require('./check-chat-long-content.cjs');

/** Synthetic chat transport; record only action counts and never the edited title or form fields. */
function chatHost(){
    const send=message=>dispatchEvent(new MessageEvent('message',{data:{type:'from-extension',message}}));
    let ready=false,renames=0,replies=0,id='';
    window.acquireVsCodeApi=()=>({getState:()=>({}),setState(){},postMessage(m){if(m.type==='webview/ready')ready=true;if(m.type==='session/set-title')renames++;if(m.type==='remoteOffice/open')id=m.sessionId;if(m.type==='remoteOffice/reply')replies++;}});
    window.fx={ready:()=>ready,renames:()=>renames,replies:()=>replies,ask(){send({type:'askUser/request',route:'normal',requestId:'fixture-question',questions:[{header:'Fixture',question:'Choose one',options:[{label:'Option A'}]}]});},title(){send({type:'session/title',title:'Long title '.repeat(10),sessionId:'fixture'});},office(){send({type:'remoteOffice/prompt',sessionId:id,promptId:'fixture',prompt:{kind:'info',title:'Scan',boundRoute:'cn',scanSites:{cn:'https://example.invalid/',global:'https://example.invalid/'}}});}};
}
/** A deliberately delayed wizard host. Only an explicit completion frame ends a submitted operation. */
function wizardHost(){
    const send=data=>dispatchEvent(new MessageEvent('message',{data}));let calls=[],step=1;
    const show=(s=step,error='')=>{step=s;send({type:'setup',language:'en',busy:false,error,state:{lastStep:s,environmentId:'fixture'},installRoot:'/fixture',cliPath:'/fixture/cli',models:[{providerId:'p',modelId:'m',label:'Fixture '+ 'long '.repeat(20)}],current:{providerId:'p',modelId:'m'}});};
    window.acquireVsCodeApi=()=>({postMessage(m){if(m.type==='ready')show();else calls.push({type:m.type,requestId:m.requestId});}});
    window.fx={show,count:type=>calls.filter(c=>c.type===type).length,stale:()=>send({type:'setup/actionDone',requestId:0}),done:(error='')=>{const op=calls.findLast(c=>c.type==='next');show(step,error);send({type:'setup/actionDone',requestId:op?.requestId});}};
}

/** Apply representative VS Code theme tokens without changing any user settings. */
function theme(name){
    const light=name.endsWith('light'),hc=name.includes('high-contrast'),bg=light?'#ffffff':hc?'#000000':'#1e1e1e',fg=light?'#202020':'#ffffff';
    document.body.classList.remove('vscode-dark','vscode-light','vscode-high-contrast','vscode-high-contrast-light');document.body.classList.add(name);
    const tokens={'foreground':fg,'editor-background':bg,'editorWidget-background':bg,'sideBar-background':bg,'descriptionForeground':fg,'input-background':bg,'input-foreground':fg,'button-background':light?'#175a92':'#0e639c','button-foreground':'#ffffff','button-secondaryBackground':bg,'button-secondaryForeground':fg,'focusBorder':light?'#005a9e':'#f4dd49','contrastBorder':light?'#202020':'#ffffff','textLink-foreground':light?'#004e8c':'#9cdbff'};
    for(const [k,v] of Object.entries(tokens))document.documentElement.style.setProperty('--vscode-'+k,v);
}

/** Report contrast from the actual CSS foreground over its surface, including transparent badge backgrounds. */
function ratio(node,background){const ctx=document.createElement('canvas').getContext('2d');
    const lum=color=>{ctx.clearRect(0,0,1,1);for(const fill of [background,...color]){ctx.fillStyle=fill;ctx.fillRect(0,0,1,1);}const v=[...ctx.getImageData(0,0,1,1).data].slice(0,3).map(x=>x/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4);return v[0]*.2126+v[1]*.7152+v[2]*.0722;};
    const css=getComputedStyle(node),a=lum([css.backgroundColor]),b=lum([css.backgroundColor,css.color]);return +((Math.max(a,b)+.05)/(Math.min(a,b)+.05)).toFixed(2);}

/** Drive native Tab, Enter, Escape and select navigation; collect flags without printing any page contents. */
async function check(driver,files,width,baseline){
    const {targetId}=await driver.command('Target.createTarget',{url:'about:blank'}),{sessionId}=await driver.command('Target.attachToTarget',{targetId,flatten:true});
    const cmd=(m,p)=>driver.command(m,p,sessionId),ev=async expression=>{const r=await cmd('Runtime.evaluate',{expression,returnByValue:true});if(r.exceptionDetails)throw Error('Page evaluation failed: '+(r.exceptionDetails.exception?.description||'unknown').split('\n')[0]);return r.result.value;};
    const open=async(file,ready)=>{await cmd('Page.navigate',{url:pathToFileURL(file).href});for(let i=0;i<120;i++){if(await ev(ready))return;await new Promise(r=>setTimeout(r,20));}throw Error('Page did not mount');};
    const key=async k=>{for(const type of ['keyDown','keyUp'])await cmd('Input.dispatchKeyEvent',{type,key:k,code:k,windowsVirtualKeyCode:{Enter:13,Escape:27,Tab:9,Home:36}[k],...(k==='Enter'&&type==='keyDown'?{text:'\r',unmodifiedText:'\r'}:{})});};
    await cmd('Emulation.setDeviceMetricsOverride',{width,height:450,mobile:false,deviceScaleFactor:1});
    await open(files.chat,'window.fx?.ready()');
    const results={};
    await ev(`fx.title();window.q=s=>document.querySelector(s);window.edit=q('[data-role="session-title-edit"]');window.contrast=${ratio};window.applyTheme=${theme};`);
    for(const name of ['vscode-dark','vscode-light','vscode-high-contrast','vscode-high-contrast-light']){
        await ev(`applyTheme('${name}');edit.focus()`);await key('Enter');
        results[name]=await ev(`(()=>{const d=q('.session-title-dialog'),f=d.querySelector('input'),ok=d.querySelector('.session-title-dialog__btn--primary'),r=d.getBoundingClientRect(),b=ok.getBoundingClientRect();return {named:!!f.labels.length && !!d.getAttribute('aria-labelledby'),fits:r.left>=8 && r.right<=innerWidth-8 && b.right<=innerWidth,focus:document.activeElement===f,contrast:contrast(ok,getComputedStyle(d).backgroundColor),border:getComputedStyle(q('.composer-box')).borderTopWidth};})()`);
        await key('Tab');await key('Tab');results[name].tab=await ev(`document.activeElement.matches('.session-title-dialog__btn--primary')`);await key('Escape');results[name].returned=await ev(`!q('.session-title-dialog') && document.activeElement===edit && fx.renames()===0`);
    }
    await ev('edit.focus()');await key('Enter');await cmd('Input.insertText',{text:'Edited fixture'});await key('Enter');results.titleCommit=await ev(`fx.renames()===1 && document.activeElement===edit`);
    await ev(`q('[data-role="remote-office-open"]').focus()`);await key('Enter');await ev(`fx.office();window.launch=q('.remote-scan__entry');launch.focus()`);
    for(const exit of ['Escape','Enter']){await key('Enter');assert.ok(await ev(`document.activeElement.matches('.remote-scan-popup .remote-office-dialog__close')`));await key(exit);results['scan'+exit]=await ev(`!q('.remote-scan-popup') && q('[data-role="remote-office-dialog"]').open && document.activeElement===launch && fx.replies()===0`);await ev('launch.focus()');}
    await key('Escape');await ev('fx.ask()');
    for(const name of Object.keys(results).filter(k=>k.startsWith('vscode-'))){await ev(`applyTheme('${name}')`);results[name].chip=await ev(`contrast(q('.ask-modal__chip'),getComputedStyle(q('.ask-modal')).backgroundColor)`);}
    await open(files.wizard,'!!document.querySelector(".actions .primary")');
    await ev(`window.q=s=>document.querySelector(s);q('.actions .primary').focus()`);await key('Enter');await key('Enter');
    results.single=await ev(`fx.count('next')===1 && q('.actions .primary').disabled`);
    await ev(`fx.show(1);fx.stale();q('.actions .primary').click()`);results.snapshotSafe=await ev(`fx.count('next')===1 && q('.actions .primary').disabled`);
    await ev(`scrollTo(0,0);fx.done('Verification failed. '+ 'long-path/'.repeat(20))`);await new Promise(r=>setTimeout(r,60));
    results.errorVisible=await ev(`(()=>{const e=q('#error'),r=e.getBoundingClientRect();return !!e.textContent && r.top>=0 && r.top<innerHeight && e.scrollWidth<=e.clientWidth+1 && !q('.actions .primary').disabled})()`);
    await ev('fx.show(3);q("#workspace-model").focus()');await key('Home');
    // Home is platform-dependent on closed selects. Exercise the placeholder explicitly if selectable.
    await ev(`{const s=q('#workspace-model');if(!s.options[0].disabled){s.selectedIndex=0;s.dispatchEvent(new Event('change'));}}`);
    results.requiredConsistent=await ev(`q('#workspace-model').value!=='' || q('.actions .primary').disabled`);
    console.log(JSON.stringify({width,...results}));
    if(!baseline){for(const [name,r] of Object.entries(results)){if(typeof r==='boolean')assert.ok(r,`${width}: ${name}`);else{assert.ok(r.named && r.fits && r.focus && r.tab && r.returned && r.contrast>=4.5 && r.chip>=4.5,`${width}: ${name}`);if(name.includes('high-contrast'))assert.equal(r.border,'2px');}}}
    await driver.command('Target.closeTarget',{targetId});
}

/** Use private local HTML and fake transports only. */
async function main(){const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'narrow-access-'));let driver;try{
    const files={chat:path.join(tmp,'chat.html'),wizard:path.join(tmp,'wizard.html')};await fs.writeFile(files.chat,await html(chatHost));await fs.writeFile(files.wizard,pageHtml(path.resolve(__dirname,'..'),wizardHost));await fs.writeFile(path.join(tmp,'theme.css'),':root{--vscode-font-family:system-ui;--vscode-foreground:#222;--vscode-editor-background:white;--vscode-errorForeground:#a01818}');driver=browser(tmp);
    for(const width of [240,320,760])await check(driver,files,width,process.argv.includes('--baseline'));
}finally{if(driver)await driver.close();await fs.rm(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:150});}}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
