/** V04: offline browser-origin acceptance. Only disposable Chrome contexts and two fixed loopback sites. */
'use strict';
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {runInNewContext} = require('node:vm');
const {browser} = require('./check-setup-draft.cjs');

require('../out/chat/__tests__/testUtils/vscodeStub').installVscodeStub({values:{}});
const {BrowserToolHost}=require('../out/browserTools/browserToolHost');
const {BrowserSessionStore}=require('../out/browserTools/sessionStore');
const {EXPORT_SCRIPT,NAVIGATION_ORIGIN_SCRIPT,buildImportScript}=require('../out/browserTools/sessionBridge');
const {LM_BROWSER_TOOLS:tools}=require('../out/browserTools/tools');
const {Logger}=require('../out/logger');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));

/** Serve only inert fixture documents and fixed local redirects. Different hosts (not just ports) isolate host cookies. */
async function sites(){
    const servers=[],origins={};
    const close=async()=>{await Promise.all(servers.map(s=>new Promise(resolve=>{s.close(resolve);s.closeAllConnections();})));};
    try{
        for(const id of ['A','B']){
            const server=http.createServer((req,res)=>{
                const allowed=new Set(['/blank','/seed1','/seed2']);
                res.setHeader('Cache-Control','no-store');
                if(id==='A' && (req.url==='/jump-seed'||req.url==='/jump-blank')){
                    res.writeHead(302,{location:origins.B+(req.url==='/jump-seed'?'/seed2':'/blank')});res.end();return;
                }
                if(!allowed.has(req.url)){res.writeHead(404);res.end();return;}
                const value=id+req.url.slice(-1),seed=req.url!=='/blank';
                if(seed)res.setHeader('Set-Cookie',`fixture_${id}=${value}; Path=/; HttpOnly; SameSite=Lax`);
                res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
                res.end(`<!doctype html><title>Fixture ${id}</title><main>Offline fixture ${id}</main><script>${seed?`localStorage.setItem('fixture_local','${value}');sessionStorage.setItem('fixture_session','${value}');`:''}document.documentElement.dataset.ready='yes';</script>`);
            });
            await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});servers.push(server);
            origins[id]=`http://v04-${id.toLowerCase()}.test:${server.address().port}`;
        }
        return {origins,close};
    }catch(e){await close();throw e;}
}

/** Implement only the Playwright page calls used by the compiled session bridge, backed by real CDP sessions. */
async function fixture(driver,origins,store){
    const {browserContextId}=await driver.command('Target.createBrowserContext');
    const {targetId}=await driver.command('Target.createTarget',{url:'about:blank',browserContextId});
    const {sessionId}=await driver.command('Target.attachToTarget',{targetId,flatten:true});
    const allowed=new Set(Object.values(origins));let href='about:blank';
    const sessions=new Set(), stats={attached:0,detached:0,reads:0,writes:0,injected:0};
    const hook={fail:'',beforeStorage:null};
    const cmd=(name,params)=>driver.command(name,params,sessionId);
    /** Evaluate only fixture probes or the two production storage callbacks in our private page. */
    async function evaluate(expression){const r=await cmd('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error('fixture DOM evaluation failed');return r.result.value;}
    /** Wait for the actual final document; never substitute a requested URL for location.href. */
    async function navigate(url){
        const u=new URL(url);if(!allowed.has(u.origin))throw Error('unexpected fixture origin');
        const expected=u.pathname==='/jump-seed'?origins.B+'/seed2':u.pathname==='/jump-blank'?origins.B+'/blank':url;
        const r=await cmd('Page.navigate',{url});if(r.errorText)throw Error('fixture navigation: '+(/^net::ERR_[A-Z0-9_]+$/.test(r.errorText)?r.errorText:'failed'));
        for(let i=0;i<180;i++){
            const state=await evaluate(`({url:location.href,ready:document.readyState==='complete' && document.documentElement.dataset.ready==='yes'})`).catch(()=>null);
            if(state?.url===expected && state.ready){href=state.url;return;}
            await wait(20);
        }
        throw Error('final fixture document not ready');
    }
    const page={url:()=>href,
        evaluate:async(fn,arg)=>{
            if(arg && hook.beforeStorage){const destination=hook.beforeStorage;hook.beforeStorage=null;await navigate(destination);}
            const v=await evaluate(`(${fn.toString()})(${arg===undefined?'':JSON.stringify(arg)})`);href=await evaluate('location.href');return v;
        },context:()=>({newCDPSession:async()=>{
            const {sessionId:id}=await driver.command('Target.attachToTarget',{targetId,flatten:true});sessions.add(id);stats.attached++;
            return {send:async(method,params)=>{
                if(!['Network.getCookies','Network.setCookies'].includes(method))throw Error('unexpected bridge operation');
                if(hook.fail===method){hook.fail='';stats.injected++;throw Error('injected transport failure');}
                if(method==='Network.getCookies')stats.reads++;else stats.writes++;
                return driver.command(method,params,id);
            },detach:async()=>{await driver.command('Target.detachFromTarget',{sessionId:id});if(!sessions.delete(id))throw Error('unexpected detach');stats.detached++;}};
        }})};
    const id=randomUUID();
    /** Fake the VS Code LM transport only. Only exact production export/import scripts are executable. */
    const lm={invokeTool:async(name,{input})=>{
        if(name===tools.open){await navigate(input.url);return 'Page ID: '+id;}
        if(input.pageId!==id)throw Error('wrong fixture page');
        if(name===tools.navigate){await navigate(input.url);return 'navigated';}
        if(name===tools.read)return 'fixture content';
        if(name!==tools.eval)throw Error('unexpected fixture tool');
        if(input.code!==EXPORT_SCRIPT && input.code!==NAVIGATION_ORIGIN_SCRIPT){
            const snapshots=await Promise.all([...allowed].map(o=>store.load(o)));
            if(!snapshots.some(s=>s && input.code===buildImportScript(s)))throw Error('unexpected bridge script');
        }
        href=await evaluate('location.href');const fn=runInNewContext(`(async(page)=>{${input.code}})`,{URL});
        return 'Result: '+JSON.stringify(await fn(page));
    }};
    const host=new BrowserToolHost({sessionStore:store,lm,env:{uiKind:1},revealPage:async()=>{},createCancellation:()=>({token:undefined,dispose(){}})});
    /** Read only our fixture keys and host cookies as boolean evidence; do not log values. */
    async function state(site,version){
        const expected=version===null?null:site+version;
        const local=await evaluate(`localStorage.getItem('fixture_local')===${JSON.stringify(expected)} && sessionStorage.getItem('fixture_session')===${JSON.stringify(expected)}`);
        const {cookies}=await cmd('Network.getCookies',{urls:[origins[site]+'/blank']});
        const cookie=expected===null?cookies.length===0:cookies.length===1&&cookies[0].name==='fixture_'+site&&cookies[0].value===expected&&cookies[0].httpOnly;
        return {storage:local,cookie};
    }
    return {host,navigate,state,stats,hook,url:()=>href,live:()=>sessions.size,
        close:async()=>{try{await driver.command('Target.detachFromTarget',{sessionId});}finally{await driver.command('Target.disposeBrowserContext',{browserContextId});}}};
}

/** Inspect only synthetic snapshot equality: require the right host, values, flags and no other site's entries. */
function matches(snapshot,origin,site,version){
    const expected=site+version,c=snapshot?.cookies;
    const entry=(pairs,key)=>pairs?.length===1 && pairs[0][0]===key && pairs[0][1]===expected;
    return snapshot?.origin===origin && c?.length===1 && c[0].domain===new URL(origin).hostname &&
        c[0].name==='fixture_'+site && c[0].value===expected && c[0].httpOnly && c[0].path==='/' &&
        entry(snapshot.localStorage,'fixture_local') && entry(snapshot.sessionStorage,'fixture_session');
}

/** Use real capture/save/restore via public host methods. Each cold restore gets its own empty browser context. */
async function verify(driver,origins){
    const memory=new Map();
    const store=new BrowserSessionStore({get:async k=>memory.get(k),store:async(k,v)=>{memory.set(k,v);},delete:async k=>{memory.delete(k);}});
    const checks=[];
    const check=(name,pass)=>{checks.push({name,pass:!!pass});};
    const same=({storage,cookie})=>storage&&cookie;
    async function context(name,run){
        const f=await fixture(driver,origins,store);
        try{await run(f);}finally{
            check(name+'-cdp-released',f.stats.attached>0 && f.stats.attached===f.stats.detached && f.live()===0);
            console.log(JSON.stringify({context:name,...f.stats,live:f.live()}));await f.close();
        }
    }
    const execute=async(f,name,url)=>{
        const r=await f.host.execute(name,url?{url}:{});
        if(r.isError){
            const reason=r.content?.[0]?.text || '';
            const category=/net::ERR_[A-Z0-9_]+/.exec(reason)?.[0] || (reason.includes('not ready')?'document-not-ready':'tool-error');
            throw Error(`${name}: ${category}`);
        }
    };
    await context('capture',async f=>{
        await execute(f,'browser_open',origins.A+'/seed1');await execute(f,'browser_get_content');
        check('A-direct-capture',matches(await store.load(origins.A),origins.A,'A',1));
        await execute(f,'browser_navigate',origins.B+'/seed1');
        check('B-direct-capture-without-A',matches(await store.load(origins.B),origins.B,'B',1));
        await execute(f,'browser_navigate',origins.A+'/jump-seed');
        check('302-landed-on-B2',f.url()===origins.B+'/seed2' && same(await f.state('B',2)));
        check('final-B2-captured-on-navigation',matches(await store.load(origins.B),origins.B,'B',2));
        await execute(f,'browser_get_content');
        check('final-B2-captured-after-read',matches(await store.load(origins.B),origins.B,'B',2));
        check('A-not-overwritten',matches(await store.load(origins.A),origins.A,'A',1));
        check('only-two-origin-keys',(await store.listOrigins()).sort().join('|')===Object.values(origins).sort().join('|'));
    });
    await context('cold-restore',async f=>{
        await f.navigate(origins.B+'/blank');check('B-fresh-profile-empty',same(await f.state('B',null)));
        await execute(f,'browser_open',origins.B+'/blank');
        check('restored-latest-B2',same(await f.state('B',2)));
        await f.navigate(origins.A+'/blank');check('B-not-restored-into-A',same(await f.state('A',null)));
        await execute(f,'browser_open',origins.A+'/blank');check('restored-A1',same(await f.state('A',1)));
    });
    await context('write-guard',async f=>{
        // Destination changes after the outer page.url() check but before the DOM callback. Inspect B afterwards.
        f.hook.beforeStorage=origins.B+'/blank';await execute(f,'browser_open',origins.A+'/blank');
        check('write-time-navigation-exercised',f.hook.beforeStorage===null && f.stats.writes===1);
        await f.navigate(origins.B+'/blank');check('B-unchanged-on-raced-import',same(await f.state('B',null)));
    });
    await context('faults',async f=>{
        f.hook.fail='Network.setCookies';await execute(f,'browser_open',origins.A+'/blank');
        check('failed-import-released',f.stats.injected===1 && f.stats.attached===1 && f.stats.detached===1 && f.live()===0);
        check('failed-import-no-partial-storage',same(await f.state('A',null)));
        f.hook.fail='Network.getCookies';await execute(f,'browser_get_content');
        check('failed-capture-released',f.stats.injected===2 && f.stats.attached===2 && f.stats.detached===2 && f.live()===0);
        check('failed-capture-keeps-last-A',matches(await store.load(origins.A),origins.A,'A',1));
    });
    return checks;
}

/** Report only case names, booleans and handle counts. Remove the private profile after Chrome closes. */
async function main(){
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'v04-origin-'));
    let driver,server; const warn=Logger.warn;
    try{
        Logger.warn=()=>{}; // Transport failures are injected deliberately; never dump a snapshot or CDP payload.
        server=await sites();driver=browser(dir,undefined,true);
        const checks=await verify(driver,server.origins);
        console.log(JSON.stringify({checks,passed:checks.filter(c=>c.pass).length,total:checks.length}));
        if(checks.some(c=>!c.pass))process.exitCode=1;
    }finally{
        Logger.warn=warn;
        try{if(driver)await driver.close();}finally{
            try{if(server)await server.close();}finally{await fs.rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:150});}
        }
    }
}
if(require.main===module)main().catch(error=>{const label=/^browser_(?:open|navigate|get_content): (?:net::ERR_[A-Z0-9_]+|document-not-ready|tool-error)$/.test(error.message)?error.message:'fixture setup or cleanup';console.error('V04 fixture did not complete: '+label);process.exitCode=2;});
