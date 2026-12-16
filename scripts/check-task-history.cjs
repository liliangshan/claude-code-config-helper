/** @file Offline task history dialog, using the real assembled chat and a temporary project. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {pathToFileURL} = require('node:url');
const {randomUUID} = require('node:crypto');
const {chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const {html} = require('./check-chat-long-content.cjs');

/** Only history intents cross the test bridge. No chat, actual clipboard or upstream side effects. */
function host() {
    const send = message => dispatchEvent(new MessageEvent('message',{data:{type:'from-extension',message}}));
    window.fixture={send,ready:false,mode:'normal',sends:0,copies:0,reads:0};
    window.acquireVsCodeApi=()=>({getState:()=>({}),setState(){},postMessage(m){
        if(m.type==='webview/ready')queueMicrotask(()=>{
            send({type:'queue/snapshot',snapshot:{queueId:'fixture',version:1,paused:null,items:[]}});
            send({type:'i18n/update',language:'zh-cn'});
            window.fixture.ready=true;
        });
        if(m.type==='queue/history') {
            const f=window.fixture;
            f.reads++;
            const receive=page=>send({type:'queue/historyPage',requestId:m.requestId,page});
            if(f.mode==='hold') {f.release=receive;return;}
            if(f.mode==='empty')return queueMicrotask(()=>receive({items:[]}));
            if(f.mode==='error')return queueMicrotask(()=>receive(null));
            window.readPage(m.before).then(receive);
        } else if(m.type==='clipboard/write') {
            window.fixture.copies++; queueMicrotask(()=>send({type:'clipboard/result',requestId:m.requestId,ok:true}));
        } else if(m.type==='queue/submit'||m.type==='user/send'||m.type==='user/cancel'||m.type==='queue/resume') window.fixture.sends++;
    }});
}

/** Compare the modal to the existing model picker, including keyboard, stale replies and narrow text. */
async function check(browser,file,area,width,readPage) {
    const page=await browser.newPage({viewport:{width,height:800}});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.name));
    page.setDefaultTimeout(4500);
    try {
        await page.exposeFunction('readPage',readPage);
        await page.goto(pathToFileURL(file).href);
        await page.waitForFunction(()=>window.fixture?.ready);
        const send=m=>page.evaluate(m=>window.fixture.send(m),m);
        const mode=mode=>page.evaluate(m=>window.fixture.mode=m,mode);
        const snap=async label=>{if(process.env.HISTORY_SHOTS)await page.screenshot({path:path.join(process.env.HISTORY_SHOTS,`${area}-${width}-${label}.png`),animations:'disabled'});};
        const trigger=page.locator('[data-role=task-history-open]'), dialog=page.locator('[data-role=task-history]');
        const part=name=>dialog.locator(`[data-history=${name}]`);
        const ready=()=>dialog.locator('[data-history=list][aria-busy=false]').waitFor();
        const rows=dialog.locator('details');
        const assertFit=async()=>assert.ok(await dialog.evaluate(d=>{
            const bounds=d.getBoundingClientRect();
            return bounds.x>=0 && bounds.right<=innerWidth+1 && bounds.top>=0 && bounds.bottom<=innerHeight+1 &&
                [d,...d.querySelectorAll('[data-history=list],.task-history__text,.task-history__summary,.model-picker__footer')].every(n=>n.scrollWidth<=n.clientWidth+1);
        }),`overflow at ${width} in ${area}`);
        await trigger.waitFor();assert.equal(await trigger.innerText(),'任务历史');
        assert.equal(await page.locator('[data-role=task-queue]').isVisible(),false);
        assert.equal(await trigger.evaluate(e=>e.previousElementSibling?.dataset.i18n),'ccTaskFlow');
        await trigger.hover();await snap('shortcut');
        await page.locator('[data-role=composer-normal-chip]').click();
        const ref=page.locator('[data-role=model-picker]');await ref.waitFor();
        const chrome=d=>d.evaluate(el=>{const s=getComputedStyle(el),h=getComputedStyle(el.querySelector('h2'));return [s.borderRadius,s.backgroundColor,s.borderColor,h.fontSize,h.lineHeight]});
        const reference=await chrome(ref);await page.keyboard.press('Escape');await ref.waitFor({state:'hidden'});
        await send({type:'chat/running',running:true});assert.ok(await trigger.isEnabled());
        await trigger.click();await ready();assert.deepEqual(await chrome(dialog),reference);
        assert.equal(await rows.count(),10);assert.equal(await part('prev').isDisabled(),true);
        assert.equal(await rows.first().locator('.task-history__title').innerText(),'检查首页移动端导航');
        await assertFit();await snap('list');
        const first=rows.first();await first.locator('summary').hover();await first.locator('summary').click();
        await first.locator('.task-history__detail').waitFor();
        assert.deepEqual(await first.locator('.task-history__heading h3').allTextContents(),['任务内容','模型回复 1','模型回复 2','任务结果']);
        assert.deepEqual(await first.locator('.task-history__text').allTextContents(),['检查首页移动端导航','已复现窄屏下的菜单遮挡。','正在核对导航展开后的间距。','已调整导航间距，窄屏可正常展开。']);
        const copy=first.locator('.task-history__copy').nth(1);
        await copy.hover();await copy.click();
        await page.waitForFunction(()=>fixture.copies===1);
        assert.equal(await copy.innerText(),'已复制');
        await assertFit();await snap('detail');
        await first.locator('.task-history__copy').last().click();
        await page.waitForFunction(()=>fixture.copies===2);
        await rows.nth(1).locator('summary').click();await rows.nth(1).locator('.task-history__detail').waitFor();
        assert.equal(await rows.nth(1).locator('img,script,a').count(),0);
        const longReply=rows.nth(1).locator('.task-history__text').nth(2);
        await longReply.scrollIntoViewIfNeeded();
        assert.ok((await longReply.textContent()).startsWith('<img src=x>'));
        await assertFit();await snap('long-reply');
        await rows.nth(2).locator('summary').click();await rows.nth(2).locator('.task-history__detail').waitFor();
        assert.deepEqual(await rows.nth(2).locator('h3').allTextContents(),['任务内容','任务结果']);
        await part('next').click();await ready();assert.equal(await part('page').innerText(),'第 2 页');
        await part('next').click();await ready();assert.equal(await rows.count(),3);assert.equal(await part('next').isDisabled(),true);
        await part('prev').click();await ready();assert.equal(await rows.count(),10);
        await part('refresh').click();await ready();assert.equal(await part('page').innerText(),'第 1 页');
        await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
        assert.ok(await trigger.evaluate(n=>document.activeElement===n));
        await mode('empty');await trigger.click();await ready();assert.equal(await rows.count(),0);await snap('empty');
        await mode('error');await part('refresh').click();await ready();assert.match(await part('list').innerText(),/无法读取/);
        await mode('hold');await part('refresh').click();await part('close').click();
        await mode('normal');await trigger.click();await ready();
        await page.evaluate(()=>window.fixture.release({items:[]}));assert.equal(await rows.count(),10);
        await send({type:'queue/snapshot',snapshot:{queueId:'changed',version:1,paused:null,items:[]}});
        await dialog.waitFor({state:'hidden'});
        assert.equal(await rows.count(),0);assert.equal(await page.evaluate(()=>fixture.sends),0);
        assert.deepEqual(errors,[]);console.log(`PASS ${area} ${width}px`);
    } finally {await page.close();}
}

/** Exercise the same on-disk paging function as the extension with isolated, synthetic records. */
async function main() {
    const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'task-history-ui-')));
    let browser;
    try {
        const template=await html(host);
        const {writeHistory,readHistory}=require('../out/chatQueue/history');
        const tasks=['检查首页移动端导航','复核导出文件名和下载路径','整理登录页面的多语言文案','排查资源加载失败','核对任务队列的完成回执','更新产品说明与使用示例'];
        for(let i=0;i<23;i++) {
            const status=i%5===2?'cancelled':i%5===3?'failed':'succeeded';
            await writeHistory(root,['main','parallel','editor'][i%3],randomUUID(),{
                task:(tasks[i%tasks.length]+(i===1?'\n'+'长文本'.repeat(88):'')),
                replies:i===0?['已复现窄屏下的菜单遮挡。','正在核对导航展开后的间距。']:i===1?['<img src=x>\n'+'LongReply.'.repeat(100)]:undefined,
                result:i===0?'已调整导航间距，窄屏可正常展开。':i===1?'<img src=x>\n'+'ExampleName.'.repeat(100):'',
                attachments:i===1?['report.txt']:[],status,completedAt:new Date(2026,11,14,15,15,30).getTime()-i*1740000
            });
        }
        browser=await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true});
        for(const area of ['sidebar-chat','left-chat','editor-chat']) {
            const file=path.join(root,area+'.html');
            await fs.writeFile(file,template.replace('<body class="sidebar-chat">',area==='editor-chat'?'<body data-independent-queue>':`<body class="${area}">`));
            for(const width of [320,760]) await check(browser,file,area,width,before=>readHistory(root,before));
        }
    } finally {
        if(browser)await browser.close();
        await fs.rm(root,{recursive:true,force:true});
    }
}
if(require.main===module)main().catch(error=>{console.error(error.stack);process.exitCode=1;});
