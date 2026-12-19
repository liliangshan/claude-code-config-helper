/** Reboots are simulated by changing OS identity evidence, never by touching live locks or restarting the host. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import host = require('../../sharedFiles/lockHost');
import { OwnedFileLock, LockOwnershipError } from '../../sharedFiles/ownedFileLock';
import { QueueStore } from '../store';
import { ChatQueue } from '../queue';
import { queueKey } from '../model';
import { EditorConversationStore } from '../../editorChat/store';
import { resolveMainBinding } from '../mainIdentity';
import { desktopQueueError, readDesktopQueue } from '../legacyLock';
import { isBuiltin } from 'node:module';
import { setExtensionContext } from '../../runtime';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({values:{}});

const now:host.LockHost={host:'c'.repeat(32),boot:'a'.repeat(32),scope:'a'.repeat(64),started:Date.now()-100000};
const previous={...now,boot:'b'.repeat(32),scope:'b'.repeat(64)};
const foreign={...previous,host:'d'.repeat(32)};
const nativeWriter = isBuiltin('node:sqlite') && typeof require('node:sqlite').DatabaseSync === 'function';
const identity={workspaceId:'fixture',conversationId:'main',generation:'initial'};
async function fixture(t:TestContext) {
    const root=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'reboot-')));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const probe=t.mock.method(host,'lockHost',async():Promise<host.LockHost>=>now);
    const dir=join(root,'chat-queues');await fs.mkdir(dir);
    const key=queueKey(identity),file=join(dir,key+'.lock');
    async function orphan(source:host.LockHost|undefined, pid=process.pid, target=file) {
        await fs.mkdir(target);
        const info=await fs.lstat(target,{bigint:true});
        const tail=`${pid}-${info.dev}-${info.ino}-${randomUUID()}`;
        const name=source ? `owner2-${host.stamp(source,tail)}-${tail}` : `owner-${previous.scope}-${tail}`;
        const marker=join(target,name);await fs.writeFile(marker,'');return marker;
    }
    return {root,dir,key,file,orphan,probe};
}

/** No boot-time sleep or age watermark. Both readers see the same persisted checkpoint. */
test('reboot lock: main binding and queue recover a previous boot even after PID reuse',async t=>{
    const {root,dir,file,orphan}=await fixture(t);
    const loc={root,cwd:root,workspaceId:'test',configDir:root};
    await orphan(previous,process.pid,join(dir,'main-bindings.v1.json.lock'));
    const sid=randomUUID(),binding=await resolveMainBinding(loc,sid);
    assert.deepEqual((await resolveMainBinding(loc,sid)).identity,binding.identity);
    const gate={isCurrent:()=>true,canWrite:()=>true};
    const first=await ChatQueue.open(root,identity,gate);
    const a=await first.submit('a','fixture'), b=await first.submit('b','fixture');
    assert.ok(await first.write(a.dispatch!,g=>({runId:g.executionId})));await first.close();
    await orphan(previous);const second=await ChatQueue.open(root,identity,gate,true);
    try {
        const s=second.snapshot();assert.equal(s.pausedReason,'unknown');
        assert.deepEqual(s.items.map(i=>i.state),['unknown','waiting']);assert.equal(s.items[1].itemId,b.receipt.itemId);
        assert.equal(await second.claim(),undefined);
        if (nativeWriter) assert.ok((await fs.lstat(file)).isFile());
        else assert.equal((await fs.readdir(file))[0].startsWith('owner2-'),true);
        await assert.rejects(new OwnedFileLock(file,'chat').acquire(),LockOwnershipError);
        await assert.rejects(ChatQueue.open(root,identity,gate),LockOwnershipError);
    } finally {await second.close();}
});

for (const mode of ['live','foreign','denied','multiple','content','hardlink','invalid','unverifiable','legacy'] as const)
test(`reboot lock: preserve ${mode} marker`,async t=>{
    const {root,file,key,orphan,probe}=await fixture(t);
    const source=mode==='foreign'?foreign:mode==='live'||mode==='denied'?now:mode==='legacy'?undefined:previous;
    const marker=await orphan(source,mode==='denied'?123:process.pid);
    if(mode==='denied') t.mock.method(process,'kill',()=>{throw Object.assign(Error('denied'),{code:'EPERM'});});
    if(mode==='multiple')await fs.writeFile(join(file,'extra'),'');
    if(mode==='content')await fs.writeFile(marker,'bad');
    if(mode==='hardlink')await fs.link(marker,join(root,'extra'));
    if(mode==='invalid')await fs.rename(marker,marker.replace(previous.boot!,'0'.repeat(32)));
    if(mode==='unverifiable')probe.mock.mockImplementation(async()=>({scope:'unknown'}));
    const before=await fs.readdir(file);
    await assert.rejects(new QueueStore(root,key).acquire(),(e:unknown)=>e instanceof LockOwnershipError && !e.legacy);
    assert.ok(JSON.stringify(before)===JSON.stringify(await fs.readdir(file)));
});

test('reboot lock: competing windows admit one writer; other consumers do not steal chat locks',async t=>{
    const {root,key,file,orphan}=await fixture(t);await orphan(previous);
    await assert.rejects(new OwnedFileLock(file).acquire(),LockOwnershipError);
    const a=new QueueStore(root,key),b=new QueueStore(root,key);
    const results=await Promise.allSettled([a.acquire(),b.acquire()]);
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    const [winner,loser]=results[0].status==='fulfilled'?[a,b]:[b,a];
    await loser.release();await winner.check();await winner.release();
});

test('reboot lock: editor permits a proven previous boot but rejects foreign, damaged and live owners',async t=>{
    const {root}=await fixture(t);const id=randomUUID(),store=new EditorConversationStore(root,id);
    await store.acquire();const file=join(await store.resolveDirectory(),'runtime.lock');
    const lock=JSON.parse(await fs.readFile(file,'utf8'));assert.equal(lock.version,2);await store.release();
    const binding=`${id}:${lock.ownerToken}:${lock.pid}:${lock.createdAt}`;
    const old={...lock,identity:host.stamp(previous,binding)};
    for (const entry of [lock,{...old,identity:host.stamp(foreign,binding)},{...old,createdAt:1},{...old,identity:undefined}]) {
        await fs.writeFile(file,JSON.stringify(entry));await assert.rejects(store.recover());
        assert.ok(await fs.readFile(file,'utf8')===JSON.stringify(entry));
    }
    await fs.writeFile(file,JSON.stringify(old));
    const listed=(await EditorConversationStore.list(root)).find(entry=>entry.id===id);
    assert.equal(listed?.occupied,false);assert.ok(await fs.readFile(file,'utf8')===JSON.stringify(old));
    await store.acquireOrRecover();
    try {
        assert.equal((await EditorConversationStore.list(root)).find(entry=>entry.id===id)?.occupied,true);
        await assert.rejects(new EditorConversationStore(root,id).acquireOrRecover(),/local owner/);
    } finally {await store.release();}
});

/** Only explicit local confirmation for the same private storage can migrate a v1 marker. */
for (const mode of ['confirm','cancel','switched','changed','replaced','remote','untrusted','newer','pid-reused','ambiguous','unknown-confirm','unknown-live','unknown-remote'] as const)
test(`reboot lock: legacy migration ${mode}`,async t=>{
    const {root,key,file,orphan,probe}=await fixture(t);
    let marker=await orphan(undefined,12345);
    if (mode.startsWith('unknown-')) {
        probe.mock.mockImplementation(async()=>({scope:'unknown'}));
        const unscoped=marker.replace(`owner-${previous.scope}-`,'owner-unknown-');
        await fs.rename(marker,unscoped);marker=unscoped;
    } else if (mode!=='newer') {
        const stamp=new Date(now.started!-60000);
        await fs.utimes(marker,stamp,stamp);await fs.utimes(file,stamp,stamp);
    }
    const vscode=require('vscode');let live=true,dialogs=0,checks=0;
    vscode.workspace.isTrusted=mode!=='untrusted';vscode.env.remoteName=mode.endsWith('remote')?'ssh-remote':undefined;
    setExtensionContext({storageUri:{fsPath:root,scheme:'file',authority:''}} as never);
    t.after(()=>{setExtensionContext(undefined);delete vscode.workspace.isTrusted;delete vscode.env.remoteName;delete vscode.window.showWarningMessage;});
    t.mock.method(process,'kill',()=>{
        checks++;if(mode==='unknown-live' || (mode==='pid-reused' && checks>1))return true;
        throw Object.assign(Error('fixture'),{code:mode==='ambiguous'?'EPERM':'ESRCH'});
    });
    vscode.window.showWarningMessage=async (title:string,options:{modal:boolean;detail:string},confirm:string)=>{
        dialogs++;assert.equal(options.modal,true);assert.ok(!(title+options.detail).includes(root));
        if(mode==='switched')live=false;
        if(mode==='changed')await fs.writeFile(marker,'changed');
        if(mode==='replaced'){await fs.rename(file,file+'.old');await orphan(now);}
        return mode==='cancel'?undefined:confirm;
    };
    const queue=new QueueStore(root,key);
    const open=()=>readDesktopQueue(()=>queue.acquire(),()=>live);
    if(mode==='confirm'||mode==='unknown-confirm') {await open();await queue.check();await queue.release();}
    else {await assert.rejects(open());assert.equal((await fs.readdir(file)).length,1);}
    assert.equal(dialogs,['remote','untrusted','newer','ambiguous','unknown-live','unknown-remote'].includes(mode)?0:1);
});

test('queue writer: an empty 142 directory cannot strand the queue or the main index', {skip:!nativeWriter},async t=>{
    const {root,dir,key,file,probe}=await fixture(t);
    probe.mock.mockImplementation(async()=>({scope:'unknown'}));
    await fs.mkdir(file);await fs.mkdir(join(dir,'main-bindings.v1.json.lock'));
    const loc={root,cwd:root,workspaceId:'fixture',configDir:root};
    await resolveMainBinding(loc,randomUUID());
    const q=new QueueStore(root,key);
    await q.acquire();await q.check();await q.release();
    assert.equal(probe.mock.callCount(),0);
});

test('queue writer: a remounted volume needs a verified prior boot, original stamp and matching inode',async t=>{
    const {root,file,key}=await fixture(t);
    await fs.mkdir(file);
    const info=await fs.lstat(file,{bigint:true});
    for(const [source,ino,allow] of [[now,info.ino,false],[foreign,info.ino,false],
        [previous,info.ino+1n,false],[previous,info.ino,true]] as const){
        const tail=`${process.pid}-${info.dev+1n}-${ino}-${randomUUID()}`;
        const marker=join(file,`owner2-${host.stamp(source,tail)}-${tail}`);
        await fs.writeFile(marker,'');
        const q=new QueueStore(root,key);
        if(!allow) {
            await assert.rejects(q.acquire(),LockOwnershipError);
            await fs.unlink(marker);
        } else {await q.acquire();await q.check();await q.release();}
    }
});

test('queue writer: a failed compatibility unlink does not hold a system lock or require a PID check', {skip:!nativeWriter},async t=>{
    const {root,key,file,probe}=await fixture(t);
    const first=new QueueStore(root,key),second=new QueueStore(root,key);
    await first.acquire();
    const api=require('node:fs/promises') as typeof fs,unlink=api.unlink;
    const blocked=t.mock.method(api,'unlink',async(p:Parameters<typeof unlink>[0])=>{
        if (p===file) throw Object.assign(Error('fixture'),{code:'EBUSY'});
        return unlink(p);
    });
    try {await assert.rejects(first.release(),{code:'EBUSY'});}finally{blocked.mock.restore();}
    await second.acquire();
    try {
        await first.release();await second.check();
        await assert.rejects(first.acquire(),(e:unknown)=>e instanceof LockOwnershipError && e.reason==='busy');
        assert.equal(probe.mock.callCount(),0);
    } finally {await second.release();}
});

test('queue writer: preserve unexpected files, links and a replaced compatibility marker', {skip:!nativeWriter},async t=>{
    const {root,key,file}=await fixture(t);
    const q=new QueueStore(root,key),db=file+'.writer';
    const other=join(root,'other');await fs.writeFile(other,'');
    await fs.link(other,db);await assert.rejects(q.acquire(),LockOwnershipError);await fs.unlink(db);
    await fs.writeFile(db,'not an empty database');await assert.rejects(q.acquire(),LockOwnershipError);
    assert.equal(await fs.readFile(db,'utf8'),'not an empty database');await fs.unlink(db);
    await fs.writeFile(file,'');await assert.rejects(q.acquire(),LockOwnershipError);await fs.unlink(file);
    await q.acquire();
    await fs.unlink(file);await fs.writeFile(file,'foreign');
    await assert.rejects(q.check(),LockOwnershipError);
    await q.release();assert.equal(await fs.readFile(file,'utf8'),'foreign');
});

test('desktop errors distinguish active writers, permissions, disk space and unverified legacy owners',()=>{
    assert.match(desktopQueueError(new LockOwnershipError(undefined,'busy')),/正在使用/);
    assert.match(desktopQueueError(new LockOwnershipError(undefined,'unverified')),/归属/);
    for(const [code,expected] of [['EPERM',/权限/],['ENOSPC',/空间/],['EIO',/存储异常/]] as const){
        const message=desktopQueueError(Object.assign(Error('private path'),{code}));
        assert.match(message,expected);assert.doesNotMatch(message,/private|其他窗口/);
    }
});

/** Exercise an actual child exit and the exact lock names emitted on the current OS. */
test('reboot lock: native child exits without releasing queue or editor',async t=>{
    const root=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'lock-native-')));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const id=randomUUID(),key=queueKey(identity);
    const result=spawnSync(process.execPath,['-e',`(async()=>{
      const root=process.argv[1];await new (require(process.argv[2]).QueueStore)(root,process.argv[3]).acquire();
      await new (require(process.argv[4]).EditorConversationStore)(root,process.argv[5]).acquire();process.exit(17);
    })().catch(()=>process.exit(19));`,root,require.resolve('../store'),key,require.resolve('../../editorChat/store'),id],{stdio:'ignore',timeout:12000});
    assert.equal(result.status,17);
    const {scope,host:identified}=await host.lockHost(true);
    const queue=new QueueStore(root,key),session=new EditorConversationStore(root,id);
    const file=join(root,'chat-queues',key+'.lock');
    if(nativeWriter) {
        assert.ok((await fs.lstat(file)).isFile());
        const unavailable=t.mock.method(host,'lockHost',async()=>({scope:'unknown'}));
        try {
            await queue.acquire();await queue.check();await queue.release();
            assert.equal(unavailable.mock.callCount(),0);
        } finally {unavailable.mock.restore();}
    } else {
        const [marker]=await fs.readdir(file);
        assert.equal(marker.startsWith('owner2-'),!!identified);
        if(scope==='unknown')await assert.rejects(queue.acquire(),LockOwnershipError);
        else {await queue.acquire();await queue.check();await queue.release();}
    }
    await session.recover();await session.acquire();await session.release();
});
