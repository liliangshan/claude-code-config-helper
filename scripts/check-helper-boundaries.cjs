/** @file L06: exercise links and streaming replacements in a complete offline chat Webview. */
'use strict';
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {browser}=require('./check-setup-draft.cjs'),{html}=require('./check-chat-long-content.cjs');

/** Render a normal and nested link, then replace a streaming disclosure anchor under the same reply. */
async function check(driver,url,width){
    const {targetId}=await driver.command('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await driver.command('Target.attachToTarget',{targetId,flatten:true});
    const cmd=(name,args)=>driver.command(name,args,sessionId);
    const ev=async expression=>{const r=await cmd('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error('Fixture evaluation failed');return r.result.value;};
    try {
        await cmd('Emulation.setDeviceMetricsOverride',{width,height:800,mobile:false,deviceScaleFactor:1});await cmd('Page.navigate',{url});
        for(let i=0;i<100&&!await ev('window.probe?.ready()');i++)await new Promise(r=>setTimeout(r,20));
        const facts=await ev(`(()=>{
            const md={id:'m',kind:'markdown',text:${JSON.stringify('[plain](ref.ts) [items[0]](docs/a\\)b.ts#L3)')}};
            const thought=id=>({id,kind:'markdown',thinking:{text:'fixture '+id,complete:false}});
            probe.send({type:'session/init',replace:true,messages:[{id:'r',role:'assistant',createdAt:1,segments:[md,thought('a'),thought('b')]}]});
            const root=document.querySelector('[data-id="r"]'),links=root.querySelectorAll('a');
            const patch=segment=>probe.send({type:'message/patch',id:'r',segments:[segment],pending:true});
            if(!root.querySelector('details'))return {rendered:false};
            const summary=root.querySelector('details summary');summary.click();
            patch({id:'a',kind:'markdown',text:'plain replacement'});
            const survivor=root.querySelector('.thinking-disclosure__block');
            patch(thought('c'));
            return {links:[...links].some(e=>e.textContent==='items[0]'&&e.getAttribute('href')==='docs/a)b.ts#L3'),reference:[...links].some(e=>e.textContent==='plain'&&e.getAttribute('href')==='ref.ts'),
                remounted:survivor?.textContent==='fixture b',oneGroup:root.querySelectorAll('details.thinking-disclosure__panel').length===1,blocks:root.querySelectorAll('.thinking-disclosure__block').length,fits:document.documentElement.scrollWidth<=innerWidth+1};
        })()`);
        assert.deepEqual(facts,{links:true,reference:true,remounted:true,oneGroup:true,blocks:2,fits:true});console.log(`PASS ${width}px: nested link and surviving thinking disclosure`);
    } finally {await driver.command('Target.closeTarget',{targetId});}
}

/** Use a private profile with no host mutations, provider traffic or stored chat data. */
async function main(){const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'helper-boundaries-'));let driver;
    try{const file=path.join(tmp,'chat.html');await fs.writeFile(file,await html());driver=browser(tmp);for(const width of [320,760])await check(driver,pathToFileURL(file).href,width);}
    finally{if(driver)await driver.close();await fs.rm(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:150});}}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
