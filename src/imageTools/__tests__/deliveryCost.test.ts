/** @file Offline retry-cost measurement. Report counts only, never image data, prompts, paths or encoded strings. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { ImageResultReceipts } from '../delivery';
import { ImageTaskStore } from '../taskStore';
import type { ImageTask } from '../types';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';

const settings = installVscodeStub({values:{}});
const vscode = require('vscode');
const { ImageToolHost } = require('../imageToolHost') as typeof import('../imageToolHost');
const fileSize = 256 * 1024;
/** Only count OS-facing reads in the fixture tree and Base64 conversions of its exact payload length. */
function measureFiles(image: string, record: string) {
    const counters = {imageReads:0, imageBytes:0, taskReads:0, taskBytes:0, encodes:0, encodeBytes:0, receipts:0, sends:0};
    const mutable = require('node:fs/promises') as typeof fs;
    const open = mutable.open, stringify = Buffer.prototype.toString;
    mutable.open = async (...args: Parameters<typeof fs.open>) => {
        const handle = await open(...args);
        const kind = args[0] === image ? 'image' : args[0] === record ? 'task' : undefined;
        if (kind) {
            const read = handle.read.bind(handle) as (...params: unknown[])=>Promise<{bytesRead:number}>;
            // Count only successful reads returning bytes, not EOF probes. Never retain a buffer or arguments.
            handle.read = (async (...params:unknown[])=>{
                const result=await read(...params);
                if (result.bytesRead) { counters[kind==='image'?'imageReads':'taskReads']++; counters[kind==='image'?'imageBytes':'taskBytes']+=result.bytesRead; }
                return result;
            }) as typeof handle.read;
        }
        return handle;
    };
    Buffer.prototype.toString = function(this:Buffer, ...args:Parameters<Buffer['toString']>) {
        if (args[0]==='base64' && this.length===fileSize) { counters.encodes++; counters.encodeBytes+=this.length; }
        return stringify.apply(this,args);
    };
    return {counters, restore(){mutable.open=open;Buffer.prototype.toString=stringify;}};
}

/** Drive the real host retry timer with a virtual clock; keep one delivery open while another notification arrives. */
test('R23 no pending, busy retries, idle, in-flight and replay: exact I/O cost and one receipt', async t=>{
    const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'image-cost-')));
    settings.workspaceFolderFsPath=root; vscode.workspace.isTrusted=true;
    const saved=new Map<string,boolean>();
    const ctx={globalStorageUri:{fsPath:root}, secrets:{}, workspaceState:{get:(k:string)=>saved.get(k),update:async(k:string,v:boolean)=>{saved.set(k,v);}}} as unknown as import('vscode').ExtensionContext;
    const host=new ImageToolHost(ctx,{onDidChange:()=>({dispose(){}})} as never);
    const store=new ImageTaskStore(root), scope={id:'a'.repeat(64),cwd:root,title:'fixture'};
    const task:ImageTask={version:1,taskId:`20261201T000000000Z_${randomUUID()}`,scopeId:scope.id,operation:'generate',prompt:'fixture',model:'fixture',size:'1x1',configRevision:1,createdAt:1,status:'running',images:[]};
    const dir=path.join(root,'.LLSOAI/openapi-image-generation');
    let release!:()=>void, entered!:()=>void, busy=false;
    const gate=new Promise<void>(r=>{release=r;}), inFlight=new Promise<void>(r=>{entered=r;});
    let restore=()=>{};
    try {
        await store.acquire(); const bytes=Buffer.alloc(fileSize); bytes.writeUInt32BE(0x89504e47); bytes.writeUInt32BE(0x0d0a1a0a,4);
        const image=await store.saveImage(scope.id,bytes); await store.save(task,true);
        const meter=measureFiles(path.join(dir,image.relativePath),path.join(dir,'tasks',task.taskId+'.json')); restore=meter.restore;
        const {counters}=meter, receipts=new ImageResultReceipts(ctx.workspaceState);
        const view={scope:async()=>scope,post(){},readyForResult:()=>!busy,delivered:(s:typeof scope,v:ImageTask)=>receipts.has(s,v),
            complete:async(s:typeof scope,v:ImageTask)=>{
                if(receipts.has(s,v)) return true;
                if(busy) return false;
                entered(); await gate;
                if(!await receipts.claim(s,v)) return true;
                counters.receipts++; counters.sends++; return true;
            }};
        host.attach(view);
        // Observe only completion promises so timer ticks can be joined without sleeps or polling.
        const h=host as any, publish=h.publishTasks.bind(h); let active:Promise<void>|undefined;
        h.publishTasks=(...args:unknown[])=>active=publish(...args);
        t.mock.timers.enable({apis:['setTimeout']});
        const tick=async()=>{active=undefined; t.mock.timers.tick(750); await active;};
        const sample=()=>({...counters}); let prev=sample();
        const phase=(label:string)=>{const now=sample(),delta={...now};for(const k of Object.keys(now) as (keyof typeof now)[]) delta[k]-=prev[k];prev=now;t.diagnostic(JSON.stringify({label,...delta}));return delta;};
        await h.notifyTasks(root,scope.id); await tick(); const empty=phase('noPending');
        task.status='succeeded';task.images=[image];await store.save(task);
        busy=true;await h.notifyTasks(root,scope.id);const first=phase('busyNotification');
        await tick();await tick();const repeats=phase('twoBusyRetries');
        busy=false; t.mock.timers.tick(750); await inFlight; const original=active; const idle=phase('idleStarted');
        await h.notifyTasks(root,scope.id);await tick(); const concurrent=phase('alreadyInFlight');
        release();await original;const done=phase('completed');
        await host.receive({type:'imageGeneration/tasksList',requestId:'history'},view);const replay=phase('receiptedRefresh');
        assert.equal(empty.imageReads,0); assert.equal(empty.encodes,0);
        assert.equal(counters.receipts,1);assert.equal(counters.sends,1);assert.equal(saved.size,1);
        assert.equal(idle.encodes,1);assert.equal(idle.encodeBytes,fileSize);assert.equal(idle.imageBytes,fileSize+12);
        assert.equal(concurrent.encodes,0);assert.equal(concurrent.imageReads,0);assert.equal(done.sends,1);
        assert.equal(first.imageReads,0);assert.equal(first.encodes,0);
        assert.equal(repeats.taskReads,0);assert.equal(repeats.imageReads,0);assert.equal(repeats.encodes,0);
        assert.equal(replay.encodes,0);assert.equal(replay.imageReads,0);
    } finally {release();restore();await host.close();await store.release();settings.workspaceFolderFsPath=undefined;await fs.rm(root,{recursive:true,force:true});}
});
