/** @file H-T01..06: offline sidebar verification, invoked by check-chat-long-content.cjs.
 * HISTORY_REFERENCE optionally points at the pre-pagination main.js and style.css.
 * HISTORY_SHOTS names a separate evidence directory; no probes ship with the Webview.
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { withFixtureQueue } = require('./check-main-task-queue.cjs');

const media = path.resolve(__dirname, '../media/chat');
const url = file => pathToFileURL(file).href;
const shots = process.env.HISTORY_SHOTS;
const nav = action => `[data-action="mainHistory/${action}"]`;
const encode = JSON.stringify;
const bytes = message => Buffer.byteLength(encode({type:'from-extension',message}));
const median = samples => samples.slice().sort((a,b)=>a-b)[Math.floor(samples.length/2)];

/** No real editor, clipboard, model calls or external resources. Observe the DOM at each mutation,
 * not only after a page has settled: briefly mounting 600 nodes before trimming also fails. */
function installProbe() {
    const sent = [];
    window.acquireVsCodeApi = () => ({getState:()=>({}), setState(){}, postMessage:m=>sent.push(m)});
    const $ = selector => document.querySelector(selector);
    const nodes = () => Array.from(list.querySelectorAll(':scope > .message_07S1Yg[data-id]'));
    const paint = () => new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    const send = message => dispatchEvent(new MessageEvent('message',{data:{type:'from-extension',message}}));
    let errors=0, list, mounted=0, domPeak=0, cachePeak=0;
    addEventListener('error',()=>errors++);
    addEventListener('unhandledrejection',()=>errors++);
    function watch() {
        list=$('[data-role=messages]');
        const count = group => Array.from(group).filter(n=>n.matches?.('.message_07S1Yg[data-id]')).length;
        new MutationObserver(records=>{
            for(const record of records){
                mounted+=count(record.addedNodes)-count(record.removedNodes);
                domPeak=Math.max(domPeak,mounted);
            }
        }).observe(list,{childList:true});
        document.documentElement.style.setProperty('--vscode-textLink-foreground','#83bff0');
        send({type:'i18n/update',language:'zh-cn'});
    }
    function anchor(){
        const top=list.getBoundingClientRect().top;
        const row=nodes().find(n=>n.getBoundingClientRect().bottom>top);
        return row && {id:row.dataset.id,offset:row.getBoundingClientRect().top-top};
    }
    function stats(){
        const dom=nodes().map(n=>n.dataset.id), cached=window.readCacheIds();
        const fits=[list,$('.main-history-nav'),document.documentElement].every(n=>!n || n.scrollWidth<=n.clientWidth+1);
        return {domPeak,cachePeak,errors,fits,ids:dom,same:mounted===dom.length && dom.length===cached.length &&
            dom.every((id,i)=>id===cached[i]) && new Set(dom).size===dom.length};
    }
    async function bench(frame){
        const start=performance.now();send(frame);
        const renderMs=performance.now()-start;
        await paint();
        return {renderMs,paintMs:performance.now()-start};
    }
    window.h={ $,paint,send,watch,anchor,stats,bench, sent, peak:n=>{cachePeak=Math.max(n,cachePeak);},
        last:type=>sent.filter(m=>m.type===type).at(-1), pages:()=>sent.filter(m=>m.type.startsWith('mainHistory/') && m.requestId),
        get list(){return list;}, bottom:()=>list.scrollHeight-list.clientHeight-list.scrollTop<2 };
}

/** Instrument only a temporary copy of the original script; use the existing CSP and template. */
async function openPage(driver,tmp,template,width,kind) {
    const source=kind==='before'?path.resolve(process.env.HISTORY_REFERENCE):media;
    let js=await fs.readFile(path.join(source,'main.js'),'utf8');
    const marker='var renderedMessagesCache = [];';
    assert.ok(js.includes(marker));
    js=js.replace(marker,marker+' window.readCacheIds=()=>renderedMessagesCache.map(m=>m.id);')
        .replace(/renderedMessagesCache(?:\s*=\s*cloneMessagesForCache\(initMessages\)|\.(?:push|unshift)\([^;]*\));/g,
            '$& window.h.peak(renderedMessagesCache.length);');
    js=js.replace('state = next;\n            resend = new Set', 'state = next; window.readRevision = () => state.revision;\n            resend = new Set');
    const script=path.join(tmp,`probe-${kind}.js`),file=path.join(tmp,`history-${kind}.html`);
    await fs.writeFile(script,js);
    let doc=template.replace(url(path.join(media,'main.js')),url(script))
        .replace(url(path.join(media,'style.css')),url(path.join(source,'style.css')));
    if(kind==='editor')doc=doc.replace('class="sidebar-chat"','class="editor-chat" data-independent-queue');
    await fs.writeFile(file,doc);
    const {targetId}=await driver.command('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await driver.command('Target.attachToTarget',{targetId,flatten:true});
    const cmd=(name,args)=>driver.command(name,args,sessionId);
    const ev=async expression=>{
        const response=await cmd('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
        if(response.exceptionDetails)throw Error(`${width}/${kind}: browser evaluation failed at line ${response.exceptionDetails.lineNumber}`);
        return response.result.value;
    };
    await cmd('Emulation.setDeviceMetricsOverride',{width,height:850,deviceScaleFactor:1,mobile:false});
    await cmd('Page.navigate',{url:url(file)});
    let ready=false;
    for(let i=0;i<150 && !ready;i++)ready=await ev(`new Promise(resolve=>{
        const check=()=>!!window.h?.last('webview/ready') && !!window.readCacheIds;
        if(check())resolve(true);else requestAnimationFrame(()=>resolve(check()));
    })`);
    assert.ok(ready,'Incomplete sidebar boot');
    await ev('h.watch();h.paint()');
    const verify=async (expr,label)=>assert.ok(await ev(expr),`${width}/${kind}: ${label}`);
    const send=frame=>ev(`h.send(${encode(frame)});h.paint()`);
    const point=async (selector,click=true)=>{
        const pos=await ev(`(async()=>{const n=h.$(${encode(selector)});if(!n)return null;
            n.scrollIntoView({block:'nearest',inline:'nearest'});await h.paint();
            const r=n.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
            return n.contains(document.elementFromPoint(x,y))?{x,y}:null;})()`);
        assert.ok(pos,`${width}/${kind}: unreachable ${selector}`);
        await cmd('Input.dispatchMouseEvent',{type:'mouseMoved',...pos,button:'none',clickCount:0});
        for(let i=1;i<=(click==='double'?2:click?1:0);i++){
            for(const type of ['mousePressed','mouseReleased'])await cmd('Input.dispatchMouseEvent',{type,...pos,button:'left',clickCount:i});
        }
    };
    const key=async (selector,code='Enter')=>{
        await ev(`h.$(${encode(selector)}).focus({preventScroll:true})`);
        const space=code==='Space';
        for(const type of ['keyDown','keyUp'])await cmd('Input.dispatchKeyEvent',{type,code,key:space?' ':code,
            windowsVirtualKeyCode:space?32:13,...(type==='keyDown'?{text:space?' ':'\r'}:{})});
    };
    const shot=async name=>{
        if(!shots)return;
        await ev('h.paint()');const {data}=await cmd('Page.captureScreenshot',{format:'png'});
        await fs.writeFile(path.join(shots,`${width}-${kind}-${name}.png`),Buffer.from(data,'base64'));
    };
    const drag=async (a,b)=>{
        const [start,end]=await ev(`(${encode([a,b])}).map(s=>{const box=h.$(s).getBoundingClientRect();return {x:box.left+box.width/2,y:box.top+box.height/2}})`);
        await cmd('Input.dispatchMouseEvent',{type:'mousePressed',...start,button:'left',buttons:1,clickCount:1});
        for(let i=1;i<=6;i++)await cmd('Input.dispatchMouseEvent',{type:'mouseMoved',x:start.x+(end.x-start.x)*i/6,
            y:start.y+(end.y-start.y)*i/6,button:'left',buttons:1});
        await cmd('Input.dispatchMouseEvent',{type:'mouseReleased',...end,button:'left',clickCount:1});
        await ev('h.paint()');
    };
    return {ev,verify,send,point,key,shot,drag,close:()=>driver.command('Target.closeTarget',{targetId})};
}

async function benchmark(page,frame) {
    // One warmup then five forced initializations, each starting with an empty conversation.
    const samples=[];
    for(let run=0;run<6;run++){
        await page.send({...frame,messages:[],replace:true});
        const result=await page.ev(`h.bench(${encode({...frame,replace:true})})`);
        if(run)samples.push(result);
    }
    const stats=await page.ev('h.stats()');
    assert.equal(stats.errors,0); assert.ok(stats.same && stats.fits);
    assert.deepEqual(stats.ids,frame.messages.map(row=>row.id));
    assert.equal(stats.domPeak,frame.messages.length);assert.equal(stats.cachePeak,frame.messages.length);
    await page.shot('initial');
    return {bytes:bytes(frame),rows:stats.ids.length,domPeak:stats.domPeak,cachePeak:stats.cachePeak,
        renderMs:median(samples.map(s=>s.renderMs)),paintMs:median(samples.map(s=>s.paintMs)),samples};
}

const prompts=['检查配置','调整参数','运行测试','复核结果'];
const answers=['发现两项需要调整。','已更新两项，其他设置保持不变。','测试全部通过。','复核完成。'];
const range=(start,end)=>Array.from({length:end-start},(_,i)=>`m${i+start}`);

/** Mixed native rows; the last six visible rows belong to the three completed tasks. */
function transcript(sessionId,count,longFirst=false){
    const lines=[];
    for(let i=0;i<count;i++){
        const type=i%2?'assistant':'user';
        let content=i%2?`第 ${i+1} 项已核对，设置符合要求。`:`请检查第 ${i+1} 项。`;
        if(i%17===0)content+=' long_filename_'.repeat(10);
        if(i%23===1)content+='\n\n```ts\nconst checked = true;\n```';
        if(longFirst && i===700)content=Array.from({length:68},(_,n)=>`合成记录 ${n+1} · 检查阅读位置`).join('\n');
        if(i===999)content=[{type:'tool_use',id:'cross',name:'Read',input:{file_path:'fixture.txt'}}];
        if(i===1000)content=[{type:'tool_result',tool_use_id:'cross'},{type:'text',text:'检查跨页工具结果'}];
        if(i===803)content='```ts\n'+'// 中文跨块测试😀\n'.repeat(4400)+'```';
        if(i>=1194){const index=Math.floor((i-1194)/2);content=i%2?answers[index]:prompts[index];}
        if(i%101===0)lines.push('{damaged',encode({type:'progress'}));
        lines.push(encode({uuid:`m${i}`,type,sessionId,timestamp:1000+i,message:{content}}));
    }
    return lines.join('\r\n');
}

/** Use the compiled host and real JSONL; only the VS Code transport is replaced by a held frame list. */
async function openHost(tmp,count,cache,longFirst=false){
    const sessions=require('../out/chatRuntime/chatSession');
    const lifecycle=require('../out/chatRuntime/cliLifecycle');
    const runtime=require('../out/runtime');
    const {ChatViewHost}=require('../out/chat/chatViewHost');
    const {handleChatWebviewMessage}=require('../out/chatRuntime/webviewMessages');
    const cwd=path.join(tmp,'workspace'),config=path.join(tmp,'config'),sessionId=randomUUID();
    const dir=sessions.resolveClaudeProjectDir(cwd,config);
    await fs.mkdir(dir,{recursive:true});await fs.mkdir(cwd,{recursive:true});
    const file=path.join(dir,sessionId+'.jsonl'),raw=transcript(sessionId,count,longFirst);
    let suffix='',next=count;
    async function grow(n){
        let chunk='';
        for(let i=next;i<next+n;i++){
            const id=`m${i}`,role=i%2?'assistant':'user';
            chunk+='\n'+encode({uuid:id,type:role,sessionId,timestamp:1000+i,message:{content:'合成测试'}});
            const message={id,role,createdAt:1000+i,segments:[{kind:'text',text:'合成测试'}]};
            sessions.pushLiveChatMessage(message);await host.postMessage({type:'message/append',message});
        }
        await fs.appendFile(file,chunk);suffix+=chunk;next+=n;
    }
    await fs.writeFile(file,raw);
    const prior=lifecycle.getChatCliConfigService;
    lifecycle.getChatCliConfigService=()=>({getConfig:()=>({cwd,cliEnv:{CLAUDE_CONFIG_DIR:config}})});
    const parsed=await sessions.parseSessionJsonl(file,{strict:count>0});
    const live=sessions.chatSessionState;
    Object.assign(live,{messages:cache?parsed.slice(-cache):parsed,cwd,sessionId,remoteTargetEpoch:randomUUID(),activeAssistantMessageId:undefined});
    sessions.configureChatSession({getModelLabelForRoute:()=>''});
    const frames=[],host=new ChatViewHost({});
    host.target={view:{show(){}},webview:{postMessage:async ({message})=>{frames.push(structuredClone(message));return true;}}};
    runtime.setChatViewHost(host);
    const legacy={type:'session/init',cliPath:'',messages:structuredClone(live.messages)};
    await host.open(live.messages,'');
    const init=frames.shift();assert.equal(init.type,'session/init');
    assert.equal(init.messages.length,Math.min(count,cache||100));
    const request=async req=>{
        await handleChatWebviewMessage(req);
        const frame=frames.shift();
        assert.ok(frame?.type==='mainHistory/page' && frame.requestId===req.requestId,'wrong page response');
        assert.ok(frame.messages.length<=100);return frame;
    };
    const drain=async page=>{while(frames.length)await page.send(frames.shift());};
    async function close(){
        runtime.setChatViewHost(undefined);host.dispose();lifecycle.getChatCliConfigService=prior;
        sessions.restorePersistedChatSession();
        assert.ok((await fs.readFile(file)).equals(Buffer.from(raw+suffix)),'native source changed');
    }
    return {legacy,init,live,sessions,host,frames,request,drain,close,grow,handle:handleChatWebviewMessage,fileBytes:Buffer.byteLength(raw)};
}

async function checkRows(page,expected){
    const stats=await page.ev('h.stats()');
    assert.ok(stats.domPeak<=500 && stats.cachePeak<=500 && stats.same,'DOM/cache cap, order or uniqueness');
    assert.ok(stats.fits && !stats.errors,'overflow or page exception');
    assert.deepEqual(stats.ids,expected);
}

async function boundaries(page,tmp){
    for(const count of [0,80,100,101,500,501]){
        const f=await openHost(tmp,count);
        try{
            await page.send({...f.init,replace:true});
            let first=Math.max(0,count-100),end=count;
            await checkRows(page,range(first,end));
            while(first>0){
                if (end-first===500) await page.ev(`h.list.scrollTop=130;h.paint()`);
                await page.key(nav('older'));
                const frame=await f.request(await page.ev('h.pages().at(-1)'));
                assert.ok(!frame.error);await page.send(frame);
                first=Math.max(0,first-100);end=Math.min(count,first+500);
                await checkRows(page,range(first,end));
            }
            if(count===501){
                await page.key(nav('newer'));
                const frame=await f.request(await page.ev('h.pages().at(-1)'));
                assert.equal(frame.messages.length,1);assert.deepEqual(frame.dropIds,['m0']);
                await page.send(frame);await checkRows(page,range(1,501));
            }
        } finally {await f.close();}
    }
    const cache=await openHost(tmp,501,80);
    try{
        await page.send({...cache.init,replace:true});await checkRows(page,range(421,501));
        const restore=cache.frames.shift();assert.equal(restore.direction,'restore');assert.equal(restore.messages.length,20);
        await page.send(restore);await checkRows(page,range(401,501));
        await page.send({...restore,messages:[{id:'late',role:'user',segments:[]}]});
        await checkRows(page,range(401,501));
    } finally {await cache.close();}
}

/** Every admitted row is written through the controlled stream-json adapter. Do not count screenshots as writes. */
async function linkBatch({q,project,view},live){
    const {controlledCli}=require('../out/chatQueue/__tests__/controlledCli');
    const {StreamJsonCliAdapter}=require('../out/chat/cli/cliAdapter');
    const {readHistoryItem}=require('../out/chatQueue/history');
    const {adapter,writes}=controlledCli(StreamJsonCliAdapter);
    const start=async grant=>{
        let written;
        assert.ok(await q.write(grant,d=>{written=adapter.sendUserMessage(d.text);return {runId:d.executionId};}));
        await written;
    };
    let grant=(await q.submit('a',prompts[0])).dispatch;
    await q.submit('b',prompts[1]);await q.submit('c',prompts[2]);
    for(let i=0;i<3;i++){
        if(i)grant=await q.claim();
        const reply=live.messages.at(-5+2*i);
        assert.equal(reply.id,`m${1195+2*i}`);
        await start(grant);q.trackAssistant(grant.executionId,reply);
        assert.ok(await q.finish(grant,'succeeded',grant.executionId));
    }
    const completed=view();assert.equal(completed.batch.completed,3);assert.deepEqual(writes,prompts.slice(0,3));
    const detail=async request=>{
        assert.equal(request.queueId,q.id);assert.equal(request.itemId,completed.batch.rows[0].itemId);
        const target=q.resultReference(request.batchId,request.itemId);assert.ok(target);
        const result=await readHistoryItem(project,target.ref,target.status);
        assert.ok(result && result.result===answers[0]);
        assert.equal(q.version,completed.version);assert.equal(writes.length,3);
        return {...request,type:'queue/resultDetail',detail:result};
    };
    const submit=async (request,accept)=>{
        assert.equal(request.queueId,q.id);assert.ok(request.text===prompts[3]);
        const {submissionId,draftRevision,queueId}=request;
        if(accept){
            const d=await q.submit(submissionId,request.text);
            await start(d.dispatch);assert.deepEqual(writes,prompts);
        }else{
            await assert.rejects(q.submit(submissionId,request.text,false,[{path:path.join(project,'absent.png')}]));
            assert.deepEqual(view(),completed);assert.equal(writes.length,3);
        }
        return {type:'queue/receipt',queueId,submissionId,draftRevision,receiptKey:request.receiptKey,viewGeneration:request.viewGeneration,accepted:accept,kind:'saved'};
    };
    return {snap:()=>({type:'queue/snapshot',snapshot:view()}),writes,detail,submit,close:()=>adapter.dispose()};
}

async function exerciseHistory(page,f,queue) {
    const {ev,verify,send,key,point,shot}=page;
    const generation=f.init.mainHistory.generation;
    const progress=()=>ev(`h.$('.task-queue__count').textContent`);
    const latestRequest=()=>ev('h.pages().at(-1)');
    const requestCount=()=>ev('h.pages().length');
    const offsets=[];
    async function samePosition(before,label){
        const after=await ev('h.anchor()');
        assert.ok(before && after && before.id===after.id,`lost reading anchor: ${label}`);
        const delta=Math.abs(before.offset-after.offset);
        assert.ok(delta<=1,`${label}: ${delta}px`);offsets.push(delta);
    }
    const scroll=async direction=>{
        const before=await requestCount();
        await ev(`h.list.scrollTop=${direction==='older'?'41':'h.list.scrollHeight-h.list.clientHeight-34'};h.paint()`);
        assert.equal(await requestCount(),before+1,`${direction} boundary request`);
        const req=await latestRequest();assert.equal(req.type,`mainHistory/${direction}`);
        return req;
    };
    const move=async (direction,start,n)=>{
        const req=await scroll(direction),anchor=await ev('h.anchor()');
        const frame=await f.request(req);assert.ok(!frame.error);
        await send(frame);await samePosition(anchor,direction);
        await checkRows(page,range(start,start+n));
    };
    await send(queue.snap());assert.equal(await progress(),'3/3');
    await verify(`h.stats().ids.includes('m1195') && h.$('[data-id="m1195"]').textContent.includes(${encode(answers[0])})`,'task bubble initially present');
    const count=await requestCount();
    await point(nav('older'),false);await verify(`h.$('${nav('older')}').matches(':hover')`,'hover');await shot('hover');
    await key(nav('older'));await key(nav('older'));assert.equal(await requestCount(),count+1,'single flight');
    await verify(`h.$('.main-history-nav').getAttribute('aria-busy')==='true'`,'loading');await shot('loading');
    const first=await latestRequest(),before=await ev('h.anchor()');
    const failed={type:'mainHistory/page',direction:'older',generation,requestId:first.requestId,mainHistory:f.init.mainHistory,
        messages:[],dropIds:[],error:'retry'};
    await send(failed);await samePosition(before,'failure');await checkRows(page,range(1100,1200));
    await verify(`!h.$('${nav('retry')}').hidden`,'retry visible');await shot('retry');
    await key(nav('retry'),'Space');const retried=await latestRequest();assert.notEqual(retried.requestId,first.requestId);
    const firstPage=await f.request(retried);
    await send({...firstPage,requestId:first.requestId});await checkRows(page,range(1100,1200));
    await send(firstPage);await checkRows(page,range(1000,1200));
    for(let i=2;i<=11;i++){
        await move('older',1100-i*100,Math.min(500,(i+1)*100));
        if(i===2)await verify(`!!h.$('[data-id="m999"] [data-tool-status="success"]')`,'cross-page tool result');
        if(i===3){
            await verify(`h.$('[data-id="m803"]').textContent.includes('中文跨块测试')`,'large UTF-8 row');
            // Centering the fourth row on a wide screen can enter the 90px prefetch zone.
            // Align its start instead, and verify the screenshot itself didn't request a page.
            const beforeShot=await requestCount();
            await ev(`h.$('[data-id="m803"]').scrollIntoView({block:'start'});h.paint()`);
            await verify(`h.list.scrollTop>90 && h.anchor()?.id==='m803'`,'long row outside prefetch zone');
            await shot('long');assert.equal(await requestCount(),beforeShot,'unexpected page during long-row capture');
        }
        if(i===5)await shot('recycled');
    }
    assert.equal(await progress(),'3/3');
    await verify(`!h.$('[data-id="m1195"]') && !readCacheIds().includes('m1195') && !h.$('.chat-list .userMessageActions_07S1Yg')`,'read-only page and evicted bubble');
    await point('[data-queue-action="result"]');
    const lookup=await ev(`h.last('queue/result')`);
    await send(await queue.detail(lookup));
    await ev(`h.detail=h.$('[data-role=task-history][open] details[open] .task-history__detail')`);
    await verify(`h.detail.textContent.includes(${encode(answers[0])})`,'uncached answer from history');
    await shot('result');await point('[data-queue-action="copy-result"]');
    const copied=await ev(`h.last('clipboard/write')`);assert.ok(copied.text===answers[0]);
    await send({type:'clipboard/result',requestId:copied.requestId,ok:true});
    await point('[data-history="close"]');
    for(let i=1;i<=7;i++)await move('newer',i*100,500);
    await verify(`!h.detail.isConnected && h.$('[data-queue-action="result"]').getAttribute('aria-haspopup')==='dialog'`,'paging leaves closed result available');
    assert.equal(await progress(),'3/3');
    // Repeat across the 500 boundary, including the opposite direction after a previous eviction.
    for(let i=1;i<=3;i++)await move('older',700-i*100,500);
    for(let i=1;i<=3;i++)await move('newer',400+i*100,500);
    await move('older',600,500);await move('older',500,500);
    assert.equal(queue.writes.length,3);
    const anchor=await ev('h.anchor()');
    await send(f.init);await samePosition(anchor,'duplicate ready');await checkRows(page,range(500,1000));
    // A genuine stream arrives with its target outside the window. The host retains the patch,
    // and the renderer receives a notification instead of creating a disjoint bubble.
    const reply=await f.sessions.createActiveAssistantMessage();
    await f.sessions.appendAssistantSegments([{kind:'markdown',id:'stream',text:'流式测试：第一段'}],false);
    await f.drain(page);await samePosition(anchor,'offscreen stream');await checkRows(page,range(500,1000));
    await verify(`h.$('${nav('latest')}').dataset.unseen==='true'`,'unseen indication');await shot('unseen');
    await point(nav('latest'));const latest=await f.request(await latestRequest());await send(latest);
    await checkRows(page,[...range(1101,1200),reply.id]);
    await verify(`h.bottom() && h.list.lastElementChild.textContent.includes('第一段')`,'latest includes active reply');await shot('latest');
    // Hold transport delivery, then apply a newer patch before the older page arrives.
    const held=await f.request(await scroll('older')),during=await ev('h.anchor()');
    await f.sessions.appendAssistantSegments([{kind:'markdown',id:'stream',text:'流式测试：第二段'}],false);
    await f.sessions.finishActiveAssistantMessage();
    await f.host.postMessage({type:'chat/running',running:false});await f.drain(page);
    await send(held);await samePosition(during,'pending page and live patch');
    await checkRows(page,[...range(1001,1200),reply.id]);
    await verify(`h.list.lastElementChild.textContent.includes('第二段') && !h.list.lastElementChild.textContent.includes('第一段')`,'no stream replay');
    await send({...held,requestId:'out-of-order'});await checkRows(page,[...range(1001,1200),reply.id]);
    assert.equal(await progress(),'3/3');
    const submit=async accepted=>{
        await ev(`(()=>{const input=h.$('[data-role=composer]');input.value=${encode(prompts[3])};input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
        await point('[data-role=send]');const request=await ev(`h.last('queue/submit')`);
        const receipt=await queue.submit(request,accepted);
        await send(receipt);assert.equal(await progress(),'3/3','receipt cannot switch batch');
        await send(queue.snap());
    };
    const old=await ev('h.anchor()'),requests=await requestCount();
    await submit(false);await samePosition(old,'refused D');assert.equal(await requestCount(),requests);
    await verify(`h.$('[data-role=composer]').value.length>0 && h.$('[data-queue-action="result"]').getAttribute('aria-haspopup')==='dialog'`,'failed submission retains draft and result');
    await point('[data-queue-action="result"]');await send(await queue.detail(await ev(`h.last('queue/result')`)));
    await verify(`h.$('[data-role=task-history][open] .task-history__detail').textContent.includes(${encode(answers[0])})`,'result reopens after refusal');
    await point('[data-history="close"]');
    await shot('refused');await submit(true);
    assert.equal(await progress(),'0/1');assert.equal(await requestCount(),requests+1);
    const accepted=await latestRequest();assert.equal(accepted.type,'mainHistory/latest');
    await send(await f.request(accepted));await verify(`h.bottom() && !h.$('[data-role=task-history][open]')`,'accepted D returns to latest');
    await shot('accepted');assert.equal(queue.writes.length,4);
    await verify(`h.sent.filter(m=>m.type==='queue/submit').length===2 && !h.sent.some(m=>['user/send','user/cancel','queue/pause','queue/resume','askUser/answers'].includes(m.type))`,'no historical execution');
    await checkResend(page,f);
    const {domPeak,cachePeak,errors}=await ev('h.stats()');assert.equal(errors,0);
    assert.equal(domPeak,500);assert.equal(cachePeak,500);
    return {domPeak,cachePeak,anchors:offsets.length,maxDrift:Math.max(...offsets),batchStdin:queue.writes.length,readsAndRefusalStdin:0};
}

/** The real edit control sends an ID from the live suffix. Hold a page across the cut and
 * another across a switch. Do not dispatch an actual resend to a model from a browser test. */
async function checkResend(page,f) {
    const {ev,verify,send,key,point,shot}=page;
    const older=async()=>{
        await key(nav('older'));
        return f.request(await ev('h.pages().at(-1)'));
    };
    const late=await older();
    const target='m1198';
    await point(`[data-id="${target}"] .userMessageActionBtn_07S1Yg`);
    await shot('resend');
    const area='.userMessageResendTextarea_07S1Yg';
    await key(area);
    const first=await ev(`h.last('user/resend')`);
    assert.ok(first?.requestId && await ev(`h.$('${area}')?.readOnly`));
    await key(area);
    assert.equal(await ev(`h.last('user/resend')?.requestId`),first.requestId);
    // Simulated refusal keeps the original control. A stale receipt cannot unlock a newer edit.
    const refusal={type:'user/resendResult',id:target,requestId:first.requestId,generation:first.generation,status:'rejected'};
    await send(refusal);await verify(`!h.$('${area}').readOnly`,'editable on refusal');
    await key(area);const edit=await ev(`h.last('user/resend')`);
    assert.ok(edit && edit.requestId!==first.requestId && edit.id===target && edit.generation===f.init.mainHistory.generation);
    await send(refusal);await verify(`h.$('${area}').readOnly`,'old receipt ignored');
    assert.ok(f.host.canResend(edit.id,edit.generation));
    const index=f.live.messages.findIndex(row=>row.id===target);
    assert.ok(index>100,'display index must differ from live index');
    f.sessions.truncateMainSession(index);
    await f.host.postMessage({type:'messages/truncate',fromId:target,fromIndex:index});
    await f.drain(page);
    assert.ok(!f.host.canResend(edit.id,edit.generation));
    const retained=range(1098,1198);
    await checkRows(page,retained);
    await send(late);
    await send({type:'message/patch',generation:edit.generation,id:'m1197',segments:[{kind:'markdown',text:'obsolete'}]});
    await verify(`!h.list.textContent.includes('obsolete')`,'retired patch');
    await checkRows(page,retained);
    const oldSession=await older();
    f.live.sessionId=randomUUID();f.live.remoteTargetEpoch=randomUUID();
    f.live.messages=[{id:'replacement',role:'assistant',createdAt:1,segments:[{kind:'text',text:'新会话'}]}];
    // No native history is available for this synthetic fresh session.
    f.live.cwd=undefined;
    await f.host.postMessage({type:'session/init',messages:f.live.messages,cliPath:'',replace:true});
    await f.drain(page);await send(oldSession);await checkRows(page,['replacement']);
}

async function checkRichRows(page){
    const imageUrl='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5REAAAAASUVORK5CYII=';
    const text='const example = true; // 合成数据😀\n'.repeat(2200);
    const generation=randomUUID();
    const init={type:'session/init',replace:true,cliPath:'',mainHistory:{generation,older:'older',resendIds:[]},
        messages:[{id:'tail',role:'user',createdAt:1,segments:[{kind:'text',text:'核对长代码与图片'}]}]};
    await page.send(init);await page.key(nav('older'));
    const req=await page.ev('h.pages().at(-1)');
    assert.equal(req.generation,generation);
    await page.send({type:'mainHistory/page',direction:'older',generation,requestId:req.requestId,dropIds:[],
        mainHistory:{generation,resendIds:[]},messages:[{id:'rich',role:'assistant',createdAt:0,segments:[
            {kind:'image',imageUrl,alt:'临时预览'},{kind:'code',language:'ts',text}]}]});
    await page.ev(`h.$('[data-id="rich"] img').decode()`);
    await page.point('.chat-list details.long-output summary');
    await page.verify(`h.$('[data-id="rich"] img').naturalWidth===1 && h.$('details.long-output').open &&
        h.$('details.long-output pre').textContent.length===${text.length}`,'image load and full code disclosure');
    await checkRows(page,['rich','tail']);await page.shot('rich');
}

/** R09: real postMessage round trips, with independently delayable directions. */
async function readingMatrix(page,tmp,width){
    const {ev,send,verify,point,shot}=page, samples=[], drift=[];
    // The copy confirmation from H04 belongs to a different interaction.
    await ev('new Promise(resolve=>setTimeout(resolve,2100))');
    const at=async n=>ev(`(()=>{const r=h.$('[data-id="m${n}"]');r.scrollIntoView({block:'start'});h.list.scrollTop+=${n===700?'Math.round(r.clientHeight/2)':'7'};return h.paint()})()`);
    const anchor=()=>ev('h.anchor()');
    async function stable(before,label){
        const after=await anchor();
        assert.equal(after?.id,before.id,`R09 ${width}: ${label} anchor`);
        const delta=Math.abs(after.offset-before.offset);
        assert.ok(delta<=1,`R09 ${width}: ${label} ${delta}px`);drift.push(delta);return delta;
    }
    for(const where of ['first','second','near','bottom'])for(const n of [1,20,166]){
        const f=await openHost(tmp,1200,undefined,true);
        let cursor=await ev('h.sent.length'),rejected=0;
        const sync=async()=>{
            for(let cycle=0;cycle<16;cycle++){
                const updates=await ev(`({to:h.sent.length,messages:h.sent.slice(${cursor}).filter(m=>m.type.startsWith('mainHistory/'))})`);
                cursor=updates.to;
                for(const m of updates.messages){
                    if(m.rejectedRevision!==undefined)rejected++;
                    await f.handle(m);
                }
                if(!f.frames.length)break;
                const batch=f.frames.splice(0);
                await ev(`(${encode(batch)}).forEach(h.send);h.paint()`);
            }
            assert.ok(!f.frames.length && !f.host.history.proposal,'R09 unconfirmed offer');
        };
        const check=async (lo,hi)=>{
            await checkRows(page,range(lo,hi));
            assert.deepEqual(f.host.history.screen.ids,range(lo,hi));
            assert.equal(await ev('readRevision()'),f.host.history.screen.revision,'R09 confirmed revision');
        };
        const move=async (direction,rapid=false)=>{
            const total=await ev('h.pages().length');
            await ev(`(()=>{const b=h.$('${nav(direction)}');for(let i=0;i<${rapid?5:1};i++)b.click();return h.paint()})()`);
            assert.equal(await ev('h.pages().length'),total+1,`R09 ${direction} single flight`);
            await sync();
        };
        try{
            await send({...f.init,replace:true});await sync();
            for(let i=0;i<4;i++)await move('older');
            await check(700,1200);
            if(where==='first')await at(700);
            if(where==='second')await at(701);
            if(where==='near')await ev('h.list.scrollTop=h.list.scrollHeight-h.list.clientHeight-32;h.paint()');
            if(where==='bottom')await ev('h.list.scrollTop=h.list.scrollHeight;h.paint()');
            const delay=where==='first' && n===166;
            if(!delay)await sync();
            const before=await anchor();
            if(where==='first'||where==='second')assert.equal(before.id,where==='first'?'m700':'m701');
            if(delay)await shot('R09-first-before');
            await f.grow(n);
            if(delay){
                assert.equal(f.frames.filter(m=>m.type==='message/append').length,1,'R09 stale follow offer');
                const held=f.frames.splice(0);
                await ev(`(${encode(held)}).forEach(h.send);h.paint()`);
            }
            await sync();
            const follow=where==='bottom',shift=follow?n:0;
            await check(700+shift,1200+shift);
            const delta=follow?null:await stable(before,where+' +'+n);
            if(follow)await verify('h.bottom()','R09 follow');
            else await verify(`h.$('${nav('latest')}').dataset.unseen==='true'`,'R09 unseen');
            samples.push({where,n,drift:delta,firstStable:follow?undefined:true,atBottom:await ev('h.bottom()'),
                rejected,revision:f.host.history.screen.revision});
            if(delay){
                assert.equal(rejected,1);await shot('R09-first-after');
                await move('newer',true);await check(700,1200);
                assert.equal(rejected,2);await stable(before,'wrong edge');
                await verify(`!!h.$('.main-history-nav [role=status]').textContent`,'R09 boundary notice');await shot('R09-boundary');
                await ev('h.list.scrollTop=h.list.scrollHeight-h.list.clientHeight-120;h.paint()');
                for(const count of [100,166]){
                    const here=await anchor();await move('newer',true);await check(700+count,1200+count);await stable(here,'newer');
                }
                await at(870);const here=await anchor();await move('older',true);
                await check(766,1266);await stable(here,'reverse');
                await move('latest');await check(1266,1366);
                await ev('h.list.scrollTop-=170;h.paint()');const up=await anchor();
                await ev('new Promise(resolve=>setTimeout(resolve,340))');await stable(up,'late pin');
            }
            if(where==='bottom' && n===1){
                // An actual drag, followed by a late append and a forced reverse click.
                await page.drag('[data-id="m1198"] .userMessage_07S1Yg','[data-id="m1199"] .assistantMessage_07S1Yg');
                await verify(`(()=>{const s=getSelection();h.saved=s.toString();return !!h.saved &&
                    h.$('[data-id="m1198"]').contains(s.anchorNode) && h.$('[data-id="m1199"]').contains(s.focusNode)})()`,'R09 drag');
                const here=await anchor();await f.grow(1);await sync();await check(701,1201);
                await move('older',true);await check(701,1201);
                await stable(here,'selection');await shot('R09-selection');
                await verify(`getSelection().toString()===h.saved`,'R09 selection retained');
                await ev(`document.dispatchEvent(new KeyboardEvent('keydown',{ctrlKey:true,key:'c',bubbles:true}))`);
                await verify(`h.last('clipboard/write').text===h.saved`,'R09 copied range');
                await ev(`h.send({type:'clipboard/result',ok:true,requestId:h.last('clipboard/write').requestId});getSelection().removeAllRanges();h.paint()`);
                samples.at(-1).selection=true;
            }
            if(where==='bottom' && n===20){
                await point('[data-id="m1198"] .userMessageActionBtn_07S1Yg');
                await ev(`h.edit=h.$('.userMessageResendTextarea_07S1Yg');h.edit.value='draft-123456';h.edit.setSelectionRange(2,7);h.paint()`);
                const here=await anchor();await sync();await f.grow(166);await sync();await check(720,1220);
                await stable(here,'editor');
                await send({type:'i18n/update',language:'de'});
                await verify(`h.edit.isConnected && h.edit.value==='draft-123456' && h.edit.selectionStart===2 && h.edit.selectionEnd===7 &&
                    h.$('.userMessageResendIcon_07S1Yg--send').disabled`,'R09 retired editor');
                await shot('R09-edit');
                await ev(`h.edit.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));h.paint()`);
                await verify(`!h.edit.isConnected && !h.last('user/resend')?.text?.includes('draft-123456')`,'R09 escape');
                await send({type:'i18n/update',language:'zh-cn'});samples.at(-1).draft=true;
            }
            if(where==='second' && n===20){
                await ev(`(async()=>{const img=new Image();h.$('[data-id="m700"]').append(img);
                    img.src='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="70" height="147"></svg>');
                    await img.decode();await h.paint();await h.paint();})()`);
                await verify(`h.$('[data-id="m700"] img').naturalHeight===147`,'R09 late image');await stable(before,'image');
                await ev(`h.$('[data-id="m700"]').style.paddingBottom='84px';h.paint().then(h.paint)`);await stable(before,'resize');
            }
        } catch(error){await shot('R09-failure-'+where+'-'+n);throw error;}
        finally{await f.close();}
    }
    const {domPeak,cachePeak,errors}=await ev('h.stats()');
    return {samples,checks:drift.length,maxDrift:Math.max(...drift),domPeak,cachePeak,errors};
}

/** R10 uses the real host microbatcher and renderer. Only the transport can be held. */
async function patchOnly(page,tmp,width,fixture) {
    const {ev,verify,send,point,key,shot}=page;
    const f=await openHost(tmp,1200);
    let queue, cursor=await ev('h.sent.length');
    const todo=status=>({kind:'tool',id:'r10-todo',tool:{name:'TodoWrite',status:'success',input:{todos:
        status ? [{status,content:'检查历史记录',activeForm:'正在检查历史记录'}] : []}}});
    const unseen=`h.$('${nav('latest')}').dataset.unseen==='true'`;
    const title=ratio=>`h.$('.claudeTodoTitle_07S1Yg')?.textContent.includes('${ratio}')`;
    async function feedback() {
        const updates=await ev(`({n:h.sent.length,ms:h.sent.slice(${cursor}).filter(m=>m.type==='mainHistory/viewport')})`);
        cursor=updates.n;
        for(const m of updates.ms)await f.handle(m);
        await f.drain(page);
        return updates.ms;
    }
    async function move(dir,hold=false){
        const count=await ev('h.pages().length');
        await key(nav(dir),dir==='latest'?'Space':'Enter');
        assert.equal(await ev('h.pages().length'),count+1,'R10 navigation');
        const req=await ev('h.pages().at(-1)');assert.equal(req.type,'mainHistory/'+dir);
        await feedback();const frame=await f.request(req);assert.ok(!frame.error);
        if(!hold){await send(frame);await feedback();}
        return frame;
    }
    const snapshot=async()=>{
        await f.host.postMessage({type:'session/init',messages:f.live.messages,cliPath:'',replace:true});
        await f.drain(page);await feedback();
    };
    try {
        queue=await linkBatch(fixture,f.live);
        const active=f.live.messages.at(-1);
        f.live.activeAssistantMessageId=active.id;active.pending=true;active.segments=[todo('in_progress')];
        await snapshot();await send(queue.snap());
        await verify(title('0/1'),'R10 initial');
        await point('.claudeTodoHeader_07S1Yg');
        await verify(`h.$('.claudeTodoHeader_07S1Yg').getAttribute('aria-expanded')==='false'`,'R10 folded');
        for(let i=0;i<5;i++){
            if(i===4)await ev('h.list.scrollTop=145;h.paint()');
            const pageFrame=await move('older');assert.ok(!pageFrame.mainHistory.nativeTodo);
        }
        await checkRows(page,range(600,1100));
        await point('[data-queue-action="result"]');
        await send(await queue.detail(await ev(`h.last('queue/result')`)));
        await send({type:'taskFlow/status',snapshot:{workflow:{title:'合成任务流',tasks:[{id:'r10',title:'保留任务状态',status:'in_progress'}]}}});
        await send({type:'chat/running',running:true});
        await ev(`h.detail=h.$('[data-role=task-history][open] details[open] .task-history__detail');h.flow=h.$('.taskFlowTodoHeader_07S1Yg');
            h.draft=h.$('[data-role=composer]');h.draft.value='未发送草稿';h.draft.dispatchEvent(new Event('input',{bubbles:true}));h.paint()`);
        const unchanged=`!!h.$('[data-queue-action=result]') && h.flow?.isConnected && h.draft.isConnected && h.draft.value==='未发送草稿' &&
            h.$('.task-queue__count').textContent==='3/3' && h.$('.composer-box').dataset.running==='true'`;
        await verify(unchanged,'R10 neighboring panels before');await feedback();
        await f.sessions.appendAssistantSegments([{kind:'usage',usage:{inputTokens:5}}],false);
        assert.equal(f.frames.length,0);await verify(`!(${unseen})`,'R10 usage silent');
        for(let i=0;i<8;i++)await f.sessions.appendAssistantSegments([{kind:'markdown',id:'r10-text',text:'合成更新 '+i}],false);
        await f.sessions.appendAssistantSegments([todo('completed')],false);
        await f.sessions.finishActiveAssistantMessage();f.host.flushPatchQueue();
        assert.equal(f.frames.length,1);const notice=f.frames[0];
        assert.equal(notice.type,'mainHistory/state');assert.ok(notice.mainHistory.unseen && !notice.mainHistory.nativeTodo && !notice.messages);
        await f.drain(page);await checkRows(page,range(600,1100));
        await verify(`${unseen} && ${title('0/1')} && ${unchanged} && h.detail?.isConnected && !!h.detail.closest('dialog[open]')`,'R10 patch only');
        await point('[data-history=close]');
        await point(nav('latest'),false);await shot('R10-unseen');
        const latest=await move('latest',true);
        assert.ok(latest.mainHistory.unseen && latest.mainHistory.contentRevision);
        // Scroll away before the first painted read receipt, without disturbing the ID ack.
        await ev(`h.send(${encode(latest)});h.list.scrollTop-=165;h.paint()`);
        const early=await feedback();assert.ok(!early.some(m=>m.following && m.contentRevision));
        assert.ok(f.host.history.unseen);await verify(unseen,'R10 early scroll');
        await ev('h.list.scrollTop=h.list.scrollHeight;h.paint().then(h.paint)');await feedback();
        await verify(`!(${unseen}) && h.bottom() && ${title('1/1')} && ${unchanged} &&
            h.$('.claudeTodoHeader_07S1Yg').getAttribute('aria-expanded')==='false' &&
            h.list.textContent.split('合成更新 7').length===2`,'R10 latest once and folded');
        assert.ok(!f.host.history.unseen);await shot('R10-latest');
        await point('.claudeTodoHeader_07S1Yg');
        await verify(`!!h.$('.claudeTodoItem_07S1Yg--completed')`,'R10 expanded completion');await shot('R10-completed');
        // Hold a visible microbatch until a newer page has already been painted.
        // A repeated ID must not overwrite the latest text, nor reinstate a stale todo.
        f.live.activeAssistantMessageId=active.id;active.pending=true;
        await f.sessions.appendAssistantSegments([todo('in_progress'),{kind:'markdown',id:'r10-text',text:'旧版本'}],false);
        f.host.flushPatchQueue();
        const held=f.frames.splice(0).find(m=>m.type==='message/patch');assert.ok(held?.nativeTodo);
        await ev('h.list.scrollTop-=190;h.paint()');await feedback();
        await f.sessions.appendAssistantSegments([{kind:'markdown',id:'r10-text',text:'新版本'},todo('completed')],false);
        await f.sessions.appendAssistantSegments([{kind:'usage',usage:{inputTokens:7}}],false);
        f.host.flushPatchQueue();
        assert.equal(f.frames.filter(m=>m.type==='message/patch').length,1);
        await f.drain(page);await feedback();await verify(unseen,'R10 second unread interval');
        const fresh=await move('latest');assert.ok(fresh.mainHistory.contentRevision>held.contentRevision);
        await send(held);await send(notice);await send(latest);
        await verify(`!(${unseen}) && ${title('1/1')} && !h.list.textContent.includes('旧版本') &&
            h.list.textContent.split('新版本').length===2 && ${unchanged}`,'R10 late delivery ignored');
        // Keep the last evidence outside the 100-row page, then remove it explicitly.
        await ev('h.list.scrollTop-=190;h.paint()');await feedback();
        await f.grow(104);await f.drain(page);await feedback();
        const far=await move('latest');
        assert.ok(!far.messages.some(row=>row.segments.some(s=>s.tool?.name==='TodoWrite')));
        assert.equal(far.mainHistory.nativeTodo.items[0].status,'completed');
        await verify(`${title('1/1')} && ${unchanged}`,'R10 evidence outside latest page');
        await f.sessions.appendAssistantSegments([todo(null)],false);f.host.flushPatchQueue();
        await f.drain(page);await feedback();await verify(unseen,'R10 hidden clear');
        const cleared=await move('latest');assert.deepEqual(cleared.mainHistory.nativeTodo.items,[]);
        await verify(`!h.$('[data-role="claude-todo-panel"]') && ${unchanged}`,'R10 explicit clear');
        await shot('R10-clear');
        await f.sessions.appendAssistantSegments([todo('completed')],false);await f.drain(page);
        await move('latest');await verify(title('1/1'),'R10 restored evidence');
        const oldGeneration=f.host.mainHistoryGeneration;
        f.live.sessionId=randomUUID();f.live.remoteTargetEpoch=randomUUID();f.live.cwd=undefined;
        f.live.activeAssistantMessageId=undefined;
        f.live.messages=[{id:active.id,role:'assistant',createdAt:1,segments:[]}];
        await snapshot();assert.notEqual(f.host.mainHistoryGeneration,oldGeneration);
        await send(held);await send(notice);await send(fresh);
        await verify(`!(${unseen}) && !h.$('[data-role="claude-todo-panel"]') && !h.list.textContent.includes('旧版本')`,
            'R10 other generation');
        await verify(`!h.sent.some(m=>m.type==='askUser/answers'||m.type==='taskFlow/resume') && h.stats().fits && !h.stats().errors`,
            'R10 replay isolation');
        assert.equal(queue.writes.length,3);
        return {width,notices:1,append:0,usageNotices:0,readRevision:latest.mainHistory.contentRevision,foldRetained:true,
            batch:3,setupWrites:queue.writes.length,browseWrites:queue.writes.length-3,stablePanels:true,earlyScroll:true,
            interleaved:true,outsideLatest:true,explicitClear:true,isolated:true};
    } finally {queue?.close();await f.sessions.flushPersistedChatSession();await f.close();}
}

/** Same 1,200 visible rows and the same local browser for both sides of the comparison. */
async function checkMainHistory(driver,tmp,html){
    if(shots)await fs.mkdir(shots,{recursive:true});
    const template=await html(installProbe);
    const results=[];
    for(const width of [320,760]){
        const f=await openHost(tmp,1200);
        const result={width,fileBytes:f.fileBytes};
        try{
            if(process.env.HISTORY_REFERENCE){
                const before=await openPage(driver,tmp,template,width,'before');
                try{
                    // F00 is already paged. Feed it the same bounded rows as the new renderer,
                    // omitting fields introduced after F00. Keep support for pre-pagination baselines.
                    const paged=(await fs.readFile(path.join(process.env.HISTORY_REFERENCE,'main.js'),'utf8')).includes('main-history-nav');
                    let baseline=f.legacy;
                    if(paged){
                        const {generation,older,newer,resendIds}=f.init.mainHistory;
                        baseline={...f.init,mainHistory:{generation,older,newer,resendIds}};
                    }
                    result.before=await benchmark(before,baseline);
                    await before.verify(`${paged?'!!':'!'}h.$('.main-history-nav') && h.bottom()`,'original main list');
                } finally {await before.close();}
            }
            const editor=await openPage(driver,tmp,template,width,'editor');
            try{
                await editor.send({...f.legacy,messages:f.init.messages});
                await editor.send({type:'editorHistory/state',older:true,latest:true});
                const control='[data-action="editorHistory/older"]';
                await editor.point(control,false);await editor.key(control);
                await editor.verify(`!!h.last('editorHistory/older') && !h.$('.main-history-nav') && !h.pages().length`,'independent reference');
                await editor.shot('navigation');
            } finally {await editor.close();}
            const page=await openPage(driver,tmp,template,width,'main');
            try{
                result.after=await benchmark(page,f.init);
                await page.verify('h.bottom()','initial position');
                result.window=await withFixtureQueue('sidebar-chat',async fixture=>{
                    const queue=await linkBatch(fixture,f.live);
                    try {return await exerciseHistory(page,f,queue);}
                    finally {queue.close();}
                });
                await page.send({type:'queue/snapshot',snapshot:null});
                await boundaries(page,tmp);
                await checkRichRows(page);
                result.reading=await readingMatrix(page,tmp,width);
                result.r10=await withFixtureQueue('sidebar-chat',fixture=>patchOnly(page,tmp,width,fixture));
                results.push(result);
                console.log(JSON.stringify({stage:'H04',...result}));
            } catch(error){await page.shot('failure');throw error;}
            finally {await page.close();}
        } finally {await f.close();}
    }
    if(shots)await fs.writeFile(path.join(shots,'metrics.json'),JSON.stringify(results,null,2)+'\n');
}
// Keep failure probes on the same renderer, instrumentation and real host as the pagination checks.
module.exports={checkMainHistory,installProbe,openPage,openHost};
