/** R04: exercise both native-history pickers using only temporary CLI files and real tracked file handles. */
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import type { SessionListItem, ExtensionToWebview } from '../../chat/protocol';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({values:{}});
const {editorProjectHistory, listEditorNativeHistory} = require('../../editorChat/nativeHistory') as typeof import('../../editorChat/nativeHistory');
const {handleChatWebviewMessage} = require('../webviewMessages') as typeof import('../webviewMessages');
const lifecycle = require('../cliLifecycle') as typeof import('../cliLifecycle');
const runtime = require('../../runtime') as typeof import('../../runtime');
const id = (i:number) => `00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;

/** Use distinct mtimes in reverse enumeration order. Both pickers must enumerate exactly this project. */
async function setup(t: TestContext, count: number) {
    const root = await fs.mkdtemp(path.join(tmpdir(),'r04-history-list-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const cwd=path.join(root,'workspace'), config=path.join(root,'config'), dir=editorProjectHistory(cwd,config);
    await fs.mkdir(dir,{recursive:true});
    const file=(n:number)=>path.join(dir,id(n)+'.jsonl');
    for(let i=0;i<count;i++) {
        await fs.writeFile(file(i),'{"type":"custom-title","customTitle":"older"}\n'+JSON.stringify({type:'custom-title',customTitle:`new-${i}`})+'\n');
        await fs.utimes(file(i),1700000000+i,1700000000+i);
    }
    t.mock.method(lifecycle,'getChatCliConfigService',()=>({getConfig:()=>({cwd,cliEnv:{CLAUDE_CONFIG_DIR:config}})}) as never);
    let result:SessionListItem[]|undefined;
    t.mock.method(runtime,'getChatViewHost',()=>({postMessage:async (m:ExtensionToWebview)=>{
        if(m.type==='sessions/list/result') result=m.sessions; return true;
    }}) as never);
    return {dir,file, editor:()=>listEditorNativeHistory(cwd,config), sidebar:async()=>{
        result=undefined;await handleChatWebviewMessage({type:'sessions/list'});assert.ok(result);return result as SessionListItem[];
    }};
}

/** Count live real file handles from open until close resolves. Inject errors independently of OS user privileges. */
function track(t:TestContext,dir:string,denied?:string,broken?:string) {
    const api=require('node:fs/promises') as typeof fs, original=api.open.bind(api);
    let live=0,peak=0,opened=0,closed=0,readFailures=0,openFailures=0;
    t.mock.method(api,'open', async (...args:Parameters<typeof fs.open>)=>{
        if(typeof args[0]!=='string'||path.dirname(args[0])!==dir) return original(...args);
        if(args[0]===denied){openFailures++;throw Object.assign(new Error('fixture'),{code:'EACCES'});}
        const handle=await original(...args); opened++; live++; peak=Math.max(peak,live);
        const release=handle.close.bind(handle);
        handle.close=async()=>{await release();closed++;live--;};
        if(args[0]===broken) handle.read=async()=>{readFailures++;throw Object.assign(new Error('fixture'),{code:'EIO'});};
        // Yield with the real fd held, so the measured peak includes overlapping open/read work.
        await new Promise<void>(resolve=>setImmediate(resolve));
        return handle;
    });
    return ()=>({live,peak,opened,closed,readFailures,openFailures});
}

/** No result-count cap or second open for titles, even when sidebar and editor requests overlap. */
test('R04 both pickers keep all 144 histories in order with a shared bound on live handles',async t=>{
    const n=144,f=await setup(t,n),counts=track(t,f.dir);
    const lists=await Promise.all([f.editor(),f.sidebar()]);
    const expected=Array.from({length:n},(_,k)=>id(n-1-k));
    for(const rows of lists){assert.deepEqual(rows.map(r=>r.sessionId),expected);assert.equal(rows[0].summary,`new-${n-1}`);}
    const stats=counts();assert.ok(stats.peak<=8,`peak=${stats.peak}`);assert.ok(stats.peak>0);
    assert.equal(stats.opened,2*n);assert.equal(stats.closed,stats.opened);assert.equal(stats.live,0);
    t.diagnostic(`histories=${n}, listings=2, peak=${stats.peak}, opens=${stats.opened}, closes=${stats.closed}`);
});

/** One unreadable, disappearing or damaged record must not abort either list or leak its handle. */
for (const picker of ['editor','sidebar'] as const) test(`R04 ${picker} isolates broken entries and preserves its original fallback`,async t=>{
    const f=await setup(t,10);
    await fs.writeFile(f.file(10),'{broken\n');
    await fs.writeFile(f.file(11),JSON.stringify({type:'user',isSidechain:true,message:{role:'user',content:'private-fixture'}})+'\n');
    await fs.writeFile(f.file(12),JSON.stringify({type:'user',gitBranch:'fixture-branch',message:{role:'user',content:[{type:'text',text:'fixture fallback'}]}})+'\n{bad tail');
    await fs.utimes(f.file(12),1700000012,1700000012);
    await fs.mkdir(f.file(13));await fs.writeFile(path.join(f.dir,'not-a-session.jsonl'),'{}');
    const counts=track(t,f.dir,f.file(1),f.file(8));
    const rows=await f[picker]();
    assert.deepEqual(rows.map(r=>r.sessionId),[12,9,7,6,5,4,3,2,0].map(id));
    assert.equal(rows[0].summary,picker==='editor'?id(12):'fixture fallback');
    if(picker==='sidebar') assert.equal(rows[0].gitBranch,'fixture-branch');
    assert.equal(rows[1].summary,'new-9');assert.equal(rows[1].fileSize,(await fs.stat(f.file(9))).size);
    const stats=counts();assert.equal(stats.openFailures,1);assert.equal(stats.readFailures,1);
    assert.equal(stats.opened,stats.closed);assert.equal(stats.live,0);
});
