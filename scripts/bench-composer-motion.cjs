/** @file Offline composer performance matrix. Run after compile: node scripts/bench-composer-motion.cjs. */
'use strict';
const fs=require('node:fs/promises'), os=require('node:os'), path=require('node:path');
const {pathToFileURL}=require('node:url'), assert=require('node:assert/strict');
const {browser}=require('./check-setup-draft.cjs'), {html}=require('./check-chat-long-content.cjs');

const wait=ms=>new Promise(r=>setTimeout(r,ms));
const percentile=(values,q)=>values.slice().sort((a,b)=>a-b)[Math.ceil(values.length*q)-1];
const round=n=>Number(n.toFixed(2));

/** Count Chrome timeline Paint slices on the measured renderer thread, between two page-local marks. */
function paints(events){
    const a=events.find(e=>e.name==='motion-start'),b=events.find(e=>e.name==='motion-end');
    assert.ok(a && b && b.ts>a.ts,'missing timeline window');
    const hits=events.filter(e=>e.name==='Paint' && e.ph==='X' && e.pid===a.pid && e.tid===a.tid && e.ts>=a.ts && e.ts<b.ts);
    const secs=(b.ts-a.ts)/1e6;return {perSec:hits.length/secs,msPerSec:hits.reduce((n,e)=>n+e.dur,0)/1000/secs};
}

/** Record rAF intervals and trusted input-to-next-rAF delays. The latter is a proxy, not display hardware latency. */
function installProbe(){
    const field=document.querySelector('[data-role="composer"]');let active=false,last,intervals,latencies;
    function frame(now){if(!active)return;if(last!==undefined)intervals.push(now-last);last=now;requestAnimationFrame(frame);}
    field.addEventListener('input',e=>{if(!active || !e.isTrusted)return;const at=e.timeStamp;requestAnimationFrame(()=>latencies.push(performance.now()-at));});
    window.motion={prepare(running){probe.send({type:'chat/running',running});field.value='';field.focus();},
        begin(){intervals=[];latencies=[];last=undefined;active=true;performance.clearMarks();performance.mark('motion-start');requestAnimationFrame(frame);},
        end(){active=false;performance.mark('motion-end');return {intervals,latencies,focused:document.activeElement===field,stop:document.querySelector('[data-role="send"]').dataset.mode==='stop',sent:probe.sendCount()};}};
}

/** Reverse condition order on alternate passes, keeping the page, input count and workload constant. */
async function main(){
    const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'composer-motion-'));let driver, trace,complete;
    try{
        const page=path.join(tmp,'chat.html');await fs.writeFile(page,await html());
        driver=browser(tmp,m=>{if(m.method==='Tracing.dataCollected' && trace)trace.push(...m.params.value);if(m.method==='Tracing.tracingComplete')complete?.();});
        const {targetId}=await driver.command('Target.createTarget',{url:'about:blank'});
        const {sessionId}=await driver.command('Target.attachToTarget',{targetId,flatten:true});const cmd=(m,p)=>driver.command(m,p,sessionId);
        const ev=async expression=>{const r=await cmd('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error('page probe failed');return r.result.value;};
        await cmd('Page.navigate',{url:pathToFileURL(page).href});
        for(let i=0;i<100 && !await ev('window.probe?.ready()');i++)await wait(30);
        assert.ok(await ev('window.probe?.ready()'));await ev(`(${installProbe})()`);
        const version=await driver.command('Browser.getVersion');console.log(JSON.stringify({browser:version.product,passes:3,inputsPerWindow:10}));
        for(const width of [320,760]){
            await cmd('Emulation.setDeviceMetricsOverride',{width,height:850,mobile:false,deviceScaleFactor:1});
            await ev('motion.prepare(false)');
            const period=await ev(`new Promise(done=>{const ticks=[];function frame(t){ticks.push(t);if(ticks.length<32)requestAnimationFrame(frame);else done(ticks.slice(1).map((x,i)=>x-ticks[i]).sort((a,b)=>a-b)[15]);}requestAnimationFrame(frame);})`);
            const samples=new Map();
            for(let pass=0;pass<3;pass++)for(const state of pass%2?[3,2,1,0]:[0,1,2,3]){
                const running=!!(state&2),reduced=!!(state&1);
                await cmd('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:reduced?'reduce':'no-preference'}]});
                await ev(`motion.prepare(${running})`);await wait(350);
                assert.equal(await ev(`matchMedia('(prefers-reduced-motion: reduce)').matches`),reduced);
                trace=[];await driver.command('Tracing.start',{categories:'devtools.timeline,blink.user_timing',transferMode:'ReportEvents'});
                await ev('motion.begin()');
                for(let i=0;i<10;i++){await wait(117);await cmd('Input.insertText',{text:'a'});}
                await wait(160);const r=await ev('motion.end()');
                const end=new Promise(resolve=>{complete=resolve;});await driver.command('Tracing.end');await end;
                assert.equal(r.focused,true);assert.equal(r.stop,running);assert.equal(r.sent,0);assert.equal(r.latencies.length,10);
                assert.ok(r.intervals.length>10);const p=paints(trace);trace=undefined;
                const s=samples.get(state)||{paints:[],paintTime:[],latency:[],missed:0,slots:0};samples.set(state,s);
                s.paints.push(p.perSec);s.paintTime.push(p.msPerSec);s.latency.push(...r.latencies);
                for(const interval of r.intervals){const slots=Math.max(1,Math.round(interval/period));s.slots+=slots;s.missed+=slots-1;}
            }
            for(const [state,s] of samples)console.log(JSON.stringify({width,running:!!(state&2),reduced:!!(state&1),periodMs:round(period),paintEventsPerSec:round(percentile(s.paints,.5)),paintMsPerSec:round(percentile(s.paintTime,.5)),missed:s.missed,frameSlots:s.slots,inputRafP95Ms:round(percentile(s.latency,.95))}));
        }
    }finally{if(driver)await driver.close();await fs.rm(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:150});}
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
