/** @file Offline browser regression for request-local thinking in the shared extension Webview. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {pathToFileURL} = require('node:url');
const {chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const {html} = require('./check-chat-long-content.cjs');
const baseline = process.argv.includes('--baseline');
const captures = process.env.THINKING_SHOTS;

/** One visible reply, three provider requests, a reused block ID and a tool after each. */
function thought(n, complete, extra = '') {
    return {id:'thinking:1:0', kind:'markdown', requestId:`r${n}`, responseMessageId:`response-${n}`,
        thinking:{text:`示例 ${n} ${extra}`, complete}};
}
function tool(n) {
    return {id:`tool-${n}`, kind:'tool', requestId:`r${n}`, tool:{id:`t${n}`, name:'Bash', status:'success', input:{command:`fixture ${n}`}}};
}
const summary = n => ({context:{requestId:`r${n}`},inputTokens:400+n,cacheReadInputTokens:8000,cacheCreationInputTokens:0,outputTokens:80+n,cacheHitRate:95});

async function check(browser, file, area, width) {
    const page = await browser.newPage({viewport:{width,height:940}});
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.name));
    try {
        await page.goto(pathToFileURL(file).href);
        await page.waitForFunction(() => window.probe?.ready());
        const send = event => page.evaluate(event => window.probe.send(event), event);
        const patch = (segments, pending = true) => send({type:'message/patch',id:'reply',segments,pending});
        const reply = page.locator('[data-id="reply"]');
        const panels = reply.locator('.thinking-disclosure__panel');
        const headers = reply.locator('.requestUsageHeader');
        const states = () => panels.evaluateAll(nodes => nodes.map(node => node.open));
        const shot = async stage => {
            if (captures) await page.screenshot({path:path.join(captures,`${stage}-${area}-${width}.png`),animations:'disabled'});
        };
        await send({type:'i18n/update', language:'zh-cn'});
        await send({type:'session/init',replace:true,messages:[]});
        await send({type:'message/append',message:{id:'reply',role:'assistant',route:'normal',modelLabel:'Fixture',createdAt:1,pending:true,segments:[]}});
        const full = [];
        for (let n = 1; n <= 3; n++) {
            const end = thought(n, true, n === 2 ? 'LongUnbrokenString'.repeat(28) : '');
            await patch([thought(n,false)]);
            if (!baseline) assert.deepEqual(await states(), Array.from({length:n},(_,i)=>i===n-1));
            await patch([end,tool(n)]);
            await send({type:'request/usage',summary:summary(n)});
            full.push(end,tool(n));
        }
        await patch([],false);
        assert.equal(await headers.count(),3);
        assert.equal(await panels.count(),baseline ? 1 : 3);
        assert.equal(await reply.locator('.thinking-disclosure__block').count(),3);
        await shot(baseline ? 'before' : 'after');
        if (baseline) return;
        const layout = () => reply.evaluate(root => [...root.querySelectorAll('.requestUsageHeader,.thinking-disclosure,[data-tool-status]')].map(e =>
            [e.matches('.requestUsageHeader') ? 'usage' : e.matches('.thinking-disclosure') ? 'panel' : 'tool',e.closest('[data-output-request-id]')?.dataset.outputRequestId]));
        const expected = [1,2,3].flatMap(n=>['usage','panel','tool'].map(kind=>[kind,`r${n}`]));
        assert.deepEqual(await layout(), expected);
        assert.deepEqual(await states(), [false,false,false]);
        await panels.nth(1).locator('summary').hover();
        await panels.nth(1).locator('summary').click();
        assert.deepEqual(await states(), [false,true,false]);
        assert.ok(await panels.nth(1).evaluate(node => node.scrollWidth <= node.clientWidth+1 && node.getBoundingClientRect().right <= innerWidth+1));
        await shot('expanded');
        await send({type:'i18n/update',language:'de'});
        assert.deepEqual(await layout(),expected);
        assert.deepEqual(await states(),[false,true,false]);
        await panels.nth(1).locator('summary').press('Enter');
        assert.deepEqual(await states(),[false,false,false]);
        await send({type:'session/init',replace:true,messages:[{id:'history',role:'assistant',createdAt:2,segments:full}]});
        assert.equal(await page.locator('[data-id="history"] .thinking-disclosure').count(),3);
        assert.equal(await page.locator('[data-id="history"] .thinking-disclosure__panel[open]').count(),0);
        assert.deepEqual(errors, []);
    } finally { await page.close(); }
}

/** Use the real chat document and bundled assets; no external requests or real CLI. */
async function main() {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(),'thinking-ui-'));
    let browser;
    try {
        const template = await html();
        browser = await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true});
        for (const area of ['sidebar-chat','left-chat','editor-chat']) {
            const file = path.join(tmp, `${area}.html`);
            const body = area === 'editor-chat' ? '<body data-independent-queue>' : `<body class="${area}">`;
            await fs.writeFile(file,template.replace('<body class="sidebar-chat">',body));
            for (const width of [320,760]) {
                await check(browser,file,area,width);
                console.log(`PASS ${area} ${width}px: ${baseline ? 'one shared panel reproduced' : 'three request-local panels'}`);
            }
        }
    } finally {
        if (browser) await browser.close();
        await fs.rm(tmp,{recursive:true,force:true});
    }
}
if (require.main === module) main().catch(error => {console.error(error.stack);process.exitCode=1;});
