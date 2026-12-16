/** @file D05: temporary workspace roots, real filesystem locks, no production object store. */
import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import * as fs from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {WorkspaceFolder} from 'vscode';
import {QueueAttachmentStore} from '../../chatQueue/attachments';
import {OwnedFileLock} from '../../sharedFiles/ownedFileLock';
import {connection,digest} from '../config';
import {CloudError} from '../errors';
import {ImageIndexStore,INDEX_LIMITS,objectIdentity,objectKey,type ImageRecord,type IndexScope} from '../indexStore';
import {resolveIndexedObject} from '../objectStore';
import {bindImageSources,captureImageSources,witnessPreview,safeRelative} from '../sourcePaths';
import {scanImages} from '../scan';
import {makeRequest} from './imageFixture';
import {OfflineBucket} from './offlineBucket';
import {createObjectStorage} from '../providers/factory';

const [red,green]=scanImages(makeRequest());
const alive=new AbortController().signal;
const fixed=Date.UTC(2026,11,14,10);
const folder=(fsPath:string)=>({uri:{scheme:'file',authority:'',fsPath}} as WorkspaceFolder);
const deferred=()=>{
    let resolve!:()=>void;
    const wait=new Promise<void>(ready=>{resolve=ready;});
    return {resolve,wait};
};
function makeScope(root:string, workspaceId:string=randomUUID(),bucket='offline-1250000000'):IndexScope {
    const id=randomUUID(), targetFingerprint=digest([id,bucket]);
    const profile={...connection({name:'fixture',bucket,kind:'tencent-cos',region:'ap-guangzhou'}),
        id,targetFingerprint,revision:1,credentialRevision:1};
    return {root,workspaceId,storageId:id,targetFingerprint,profile,assertCurrent:async()=>{}};
}
async function fixture(t:TestContext) {
    const base=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'cloud-index-')));
    t.after(()=>fs.rm(base,{recursive:true,force:true}));
    const root=join(base,'project'),other=join(base,'sibling');
    await Promise.all([fs.mkdir(root),fs.mkdir(other)]);
    const scope=makeScope(root);
    const dir=join(root,'.LLSOAI','cloud-storage'), file=join(dir,'images.json');
    const rows=async():Promise<ImageRecord[]>=>JSON.parse(await fs.readFile(file,'utf8')).images;
    const bucket=new OfflineBucket('tencent-cos');
    const client=createObjectStorage(scope.profile,{mode:'long-term',accessKeyId:'fixture',secretAccessKey:'synthetic'},
        {transport:bucket.transport});
    t.after(()=>client.dispose());
    const store=(s=scope)=>new ImageIndexStore(s,()=>fixed);
    const save=(localPaths:string[], image=red, s=scope)=>resolveIndexedObject(store({...s,sourcePaths:()=>localPaths}),image,client,alive);
    return {root,other,base,scope,dir,file,rows,bucket,client,store,save};
}

test('T03: concurrent main/left/editor claims issue one conditional creation and merge verified paths',async t=>{
    const {dir,scope,file,rows,bucket,save}=await fixture(t);
    const names=['main.png','docs/left.png','editor/图片.png'];
    const results=await Promise.all(names.map(name=>save([name])));
    assert.equal(results.filter(r=>r.state==='created').length,1);
    assert.equal(bucket.calls.filter(r=>r.method==='PUT').length,1);
    assert.ok(results.every(r=>r.indexSaved && r.key===objectKey(scope,red)));
    const records=await rows();assert.equal(records.length,1);
    const record=records[0];
    assert.deepEqual(record.localPaths.sort(),names.sort());
    assert.equal(record.objectKey,`llsoai/images/${scope.workspaceId}/${red.sha256}.png`);
    assert.equal(record.size,red.bytes.length);assert.equal(record.md5,red.md5);
    assert.equal(record.mimeType,red.mime);assert.equal(record.sha256,red.sha256);
    assert.deepEqual(await fs.readdir(dir),['images.json']);
    if (process.platform!=='win32') {
        assert.equal((await fs.stat(file)).mode&0o777,0o600);
        assert.equal((await fs.stat(dir)).mode&0o777,0o700);
    }
    assert.ok(!/https?:|base64|signature|credentials|secret|sessionId|synthetic/i.test(await fs.readFile(file,'utf8')));
});

test('T03: distinct object work overlaps, then short transactions merge without overwriting each other',{timeout:10000},async t=>{
    const {store,rows}=await fixture(t);
    const first=deferred(),second=deferred();
    await Promise.all([store().withObject(red,alive,async lease=>{
        first.resolve();await second.wait;
        await lease.record({uploadedAt:fixed,uploadId:randomUUID()});
    }),store().withObject(green,alive,async lease=>{
        second.resolve();await first.wait;
        await lease.record({uploadedAt:fixed,uploadId:randomUUID()});
    })]);
    assert.deepEqual((await rows()).map(row=>row.sha256).sort(),[red.sha256,green.sha256].sort());
});

test('T03: two independent Node processes cannot both create the same object', {timeout:20000},async t=>{
    const {scope,rows,dir}=await fixture(t);
    const run=promisify(execFile);
    // Neither child shares a JS mutex or an in-memory index. Keep the first object lease
    // open briefly so the next process has to re-read after the first publication.
    const child=`
        const {ImageIndexStore}=require(process.argv[1]);
        const {scanImages}=require(process.argv[2]);
        const {makeRequest}=require(process.argv[3]);
        const scope=JSON.parse(process.argv[4]);
        scope.sourcePaths=()=>[process.argv[5]];
        scope.assertCurrent=async()=>{};
        const [image]=scanImages(makeRequest());
        new ImageIndexStore(scope).withObject(image,new AbortController().signal,async lease=>{
            if (!lease.previous) await new Promise(resolve=>setTimeout(resolve,120));
            await lease.record({uploadedAt:1800000000000});
            process.stdout.write(lease.previous?'reused':'created');
        }).catch(()=>{process.exitCode=1});`;
    const inputs=['one.png','two.png'];
    const outcomes=await Promise.all(inputs.map(name=>run(process.execPath,['-e',child,
        require.resolve('../indexStore'),require.resolve('../scan'),require.resolve('./imageFixture'),JSON.stringify(scope),name],
        {timeout:15000,encoding:'utf8'})));
    assert.deepEqual(outcomes.map(v=>v.stdout).sort(),['created','reused']);
    assert.deepEqual((await rows())[0].localPaths.sort(),inputs);
    assert.deepEqual(await fs.readdir(dir),['images.json']);
});

test('T03: cancelled waiter and bounded lock timeout leave the live writer intact', {timeout:10000},async t=>{
    const {scope,store,rows,dir}=await fixture(t);
    const entered=deferred(),resume=deferred();
    const first=store().withObject(red,alive,async lease=>{
        entered.resolve();await resume.wait;
        await lease.record({uploadedAt:fixed});
    });
    await entered.wait;
    const controller=new AbortController();
    try {
        const waiting=store().withObject(red,controller.signal,async()=>assert.fail('cancelled waiter entered'));
        const rejected=assert.rejects(waiting,{code:'CLIENT_ABORTED'});
        await assert.rejects(new ImageIndexStore(scope,()=>fixed,60).withObject(red,alive,async()=>assert.fail('stole lock')),
            {code:'INDEX_BUSY'});
        controller.abort();await rejected;
        assert.deepEqual(await fs.readdir(dir),[`object-${objectIdentity(scope,red.sha256)}.lock`]);
    } finally {controller.abort();resume.resolve();await first;}
    assert.equal((await rows()).length,1);
    assert.deepEqual(await fs.readdir(dir),['images.json']);
});

test('T04: a renamed image reuses its digest; replacing the same path removes the old association only',async t=>{
    const {rows,save,bucket,scope}=await fixture(t);
    const a=await save(['old.png']);
    const b=await save(['assets/photo.png']);
    assert.equal(a.key,b.key);
    assert.equal(bucket.calls.filter(c=>c.method==='PUT').length,1);
    assert.deepEqual((await rows())[0].localPaths,['old.png','assets/photo.png']);
    const c=await save(['assets/photo.png'],green);
    assert.notEqual(c.key,a.key);
    const records=await rows();
    assert.equal(records.length,2);
    assert.deepEqual(records.find(r=>r.sha256===red.sha256)?.localPaths,['old.png']);
    assert.deepEqual(records.find(r=>r.sha256===green.sha256)?.localPaths,['assets/photo.png']);
    assert.equal(bucket.objects.size,2);
    const moved=makeScope(scope.root,scope.workspaceId,'different-1250000000');
    const target=new OfflineBucket('tencent-cos');
    const client=createObjectStorage(moved.profile,{mode:'long-term',accessKeyId:'fixture',secretAccessKey:'synthetic'},
        {transport:target.transport});
    t.after(()=>client.dispose());
    await resolveIndexedObject(new ImageIndexStore(moved),red,client,alive);
    assert.equal(target.calls[0].method,'PUT');assert.equal(target.objects.size,1);
    assert.equal((await rows()).length,3);
    assert.equal((await save([],red)).state,'exists');
    assert.equal(bucket.calls.filter(c=>c.method==='PUT').length,2);
});

test('T04: a queued image only contributes a host-witnessed physical path and matching bytes',async t=>{
    const {base,root,other,scope,rows,store,client}=await fixture(t);
    const file=join(root,'real.png'), external=join(other,'outside.png');
    const nested=join(root,'nested');await fs.mkdir(nested);
    await fs.writeFile(file,red.bytes);await fs.writeFile(external,red.bytes);
    const resource=join(base,'private.attachments');
    const queue=new QueueAttachmentStore(resource);
    const manifest=await queue.prepare([{path:file,name:'not-the-path.png'},{path:external}]);
    assert.ok(!JSON.stringify(manifest).includes(root));
    // The index must not reopen even the genuine path after the queue froze it.
    await fs.unlink(file);
    const files=await queue.resolve(manifest);
    const host={},folders=[folder(root),folder(other),folder(nested)];
    const direct={path:join(root,'direct.png')}, child={path:join(nested,'nested.png')};
    witnessPreview(direct,direct.path,red.bytes);witnessPreview(child,child.path,red.bytes);
    bindImageSources(host,[...files,direct,child,{path:join(root,'not-witnessed.png')}]);
    const sourcePaths=captureImageSources(host,root,folders);
    assert.deepEqual(sourcePaths(red.sha256),['real.png','direct.png']);
    assert.deepEqual(sourcePaths(green.sha256),[]);
    bindImageSources(host,[]);
    assert.deepEqual(captureImageSources(host,root,folders)(red.sha256),[]);
    await resolveIndexedObject(store({...scope,sourcePaths}),red,client,alive);
    assert.deepEqual((await rows())[0].localPaths,['real.png','direct.png']);
    const restored=await new QueueAttachmentStore(resource).resolve(manifest);
    bindImageSources(host,restored);
    assert.deepEqual(captureImageSources(host,root,folders)(red.sha256),[]);
    assert.deepEqual(await fs.readdir(other),['outside.png']);
});

test('T04: physical roots have separate keys, indexes and locks, even on the same target',async t=>{
    const {root,other,scope,save,bucket,rows}=await fixture(t);
    const sibling={...scope,root:other,workspaceId:randomUUID()};
    const [one,two]=await Promise.all([save(['a.png']),save(['b.png'],red,sibling)]);
    assert.notEqual(one.key,two.key);
    assert.equal(bucket.calls.filter(r=>r.method==='PUT').length,2);
    assert.deepEqual((await rows())[0].localPaths,['a.png']);
    const otherFile=join(other,'.LLSOAI','cloud-storage','images.json');
    assert.deepEqual(JSON.parse(await fs.readFile(otherFile,'utf8')).images[0].localPaths,['b.png']);
    const saved=await fs.readFile(otherFile);
    await fs.copyFile(join(root,'.LLSOAI','cloud-storage','images.json'),otherFile);
    const calls=bucket.calls.length;
    await assert.rejects(save([],red,sibling),{code:'INDEX_UNSAFE'});
    assert.equal(bucket.calls.length,calls);
    assert.notDeepEqual(await fs.readFile(otherFile),saved);
});

test('T04: only bounded safe hints persist; unchanged hits coalesce touches for ten minutes',async t=>{
    const {scope,file,rows}=await fixture(t);
    const paths=Array.from({length:11},(_,i)=>`images/${i}.png`);
    const invalid=['','../outside.png','/absolute.jpg','C:/temp/file.jpg','a\\b.png','a//b.png','a/./b',
        '.LLSOAI/private.png','.git/config','private.attachments/origin.png','lls-ccai-chat-uploads/clip.png',
        'workspaceStorage/item.png','mobile-inputs/shot.png','a\0b.png','界'.repeat(350)];
    assert.ok(invalid.every(p=>!safeRelative(p)));
    let now=fixed;
    const index=new ImageIndexStore({...scope,sourcePaths:()=>[...paths,...invalid,paths[10]]},()=>now);
    const write=()=>index.withObject(red,alive,lease=>lease.record({uploadedAt:null}));
    await write();
    const first=await fs.stat(file,{bigint:true});
    const [record]=await rows();
    assert.deepEqual(record.localPaths,paths.slice(-8));assert.equal(record.uploadedAt,null);
    now+=INDEX_LIMITS.touchMs-1;await write();
    assert.equal((await fs.stat(file,{bigint:true})).ino,first.ino);
    assert.equal((await rows())[0].lastUsedAt,new Date(fixed).toISOString());
    now++;await write();assert.equal((await rows())[0].lastUsedAt,new Date(now).toISOString());
});

test('T11: untrusted or revoked scope cannot create directories, upload or publish a late result',async t=>{
    const {root,scope,store,client,bucket,file,dir}=await fixture(t);
    let live=false;
    const index=store({...scope,assertCurrent:async()=>{if (!live) throw Error('private root');}});
    await assert.rejects(resolveIndexedObject(index,red,client,alive),{code:'SCOPE_CHANGED'});
    assert.deepEqual(await fs.readdir(root),[]);assert.equal(bucket.calls.length,0);
    live=true;
    await assert.rejects(index.withObject(red,alive,async lease=>{
        live=false;await lease.record({uploadedAt:fixed});
    }),{code:'SCOPE_CHANGED'});
    await assert.rejects(fs.stat(file),{code:'ENOENT'});
    assert.deepEqual(await fs.readdir(dir),[]);
});

test('T11: malformed, redirected, duplicate, oversize and unknown records fail closed without replacing the file',async t=>{
    const {save,bucket,file,rows,dir}=await fixture(t);
    await save(['safe.png']);
    const [row]=await rows();const before=bucket.calls.length;
    const invalid=[{targetFingerprint:'bad'},{storageId:randomUUID()},{sha256:'a'.repeat(64)},{md5:'0'.repeat(32)},
        {objectKey:`other/${row.objectKey}`},{objectKey:'https://foreign.invalid/object'},
        {objectKey:'../unsafe.png'},{objectKey:row.objectKey+'?secret=fixture'},{mimeType:'image/svg+xml'},
        {size:row.size+1},{size:-1},{size:1.5},{uploadId:'not-a-uuid'},{localPaths:['../a.png']},
        {localPaths:['same.png','same.png']},{localPaths:Array.from({length:9},(_,i)=>String(i))},
        {uploadedAt:'2026-02-31T01:02:03Z'},{lastUsedAt:null},{url:'https://external.invalid/never'}];
    const records=[Buffer.from([0xff,0x00]),Buffer.alloc(0),Buffer.from('{'),
        ...[{version:2,images:[row]},{version:1,images:[row,row]},{version:1,images:{}},
            {version:1,images:Array(INDEX_LIMITS.rows+1).fill(null)},
            ...invalid.map(patch=>({version:1,images:[{...row,...patch}]}))].map(v=>Buffer.from(JSON.stringify(v)))];
    for (const raw of records) {
        await fs.writeFile(file,raw);
        await assert.rejects(save([]),{code:'INDEX_UNSAFE'});
        assert.ok((await fs.readFile(file)).equals(raw));
    }
    await fs.truncate(file,INDEX_LIMITS.bytes+1);
    await assert.rejects(save([]),{code:'INDEX_UNSAFE'});
    assert.equal((await fs.stat(file)).size,INDEX_LIMITS.bytes+1);
    assert.equal(bucket.calls.length,before);assert.deepEqual(await fs.readdir(dir),['images.json']);
});

test('T11: a live index lock cannot be stolen and a read-only target never admits storage',async t=>{
    const {scope,dir,client,bucket,save,file}=await fixture(t);
    await fs.mkdir(dir,{recursive:true});
    const lock=new OwnedFileLock(join(dir,'images.json.lock'));
    await lock.acquire();
    try {
        await assert.rejects(resolveIndexedObject(new ImageIndexStore(scope,()=>fixed,40),red,client,alive),{code:'INDEX_BUSY'});
        await lock.check();
    } finally { await lock.release(); }
    const api=require('node:fs/promises') as typeof fs;
    const mkdir=api.mkdir;
    const denied=t.mock.method(api,'mkdir',async (name:string,opts:Parameters<typeof fs.mkdir>[1])=>{
        if (name===dir) throw Object.assign(Error('synthetic read-only disk'),{code:'EROFS'});
        return mkdir(name,opts);
    });
    try { await assert.rejects(save([]),{code:'INDEX_SAVE_FAILED'}); }
    finally { denied.mock.restore(); }
    assert.equal(bucket.calls.length,0);
    await assert.rejects(fs.lstat(file),{code:'ENOENT'});
    assert.deepEqual(await fs.readdir(dir),[]);
});

test('T11: disk full after a verified PUT preserves both the old index and the no-replay result',async t=>{
    const {dir,file,save,bucket}=await fixture(t);
    await save(['first.png']);
    const original=await fs.readFile(file);
    const api=require('node:fs/promises') as typeof fs;
    const rename=api.rename;
    let publishes=0;
    const full=t.mock.method(api,'rename',async(from:Parameters<typeof fs.rename>[0],to:Parameters<typeof fs.rename>[1])=>{
        if (to===file) { publishes++;throw Object.assign(Error('synthetic disk full'),{code:'ENOSPC'}); }
        return rename(from,to);
    });
    try {
        const result=await save(['second.png'],green);
        assert.equal(result.state,'created');assert.equal(result.indexSaved,false);
    } finally { full.mock.restore(); }
    assert.equal(publishes,1);
    assert.equal(bucket.calls.filter(c=>c.method==='PUT').length,2);
    assert.equal(bucket.objects.size,2);
    assert.ok((await fs.readFile(file)).equals(original));
    assert.deepEqual(await fs.readdir(dir),['images.json']);
});

test('T11: an external replacement after temporary sync cannot be overwritten at rename',async t=>{
    const {dir,file,save,bucket}=await fixture(t);
    await save(['first.png']);
    const api=require('node:fs/promises') as typeof fs;
    const open=api.open.bind(api);
    const edit=t.mock.method(api,'open',async(...args:Parameters<typeof fs.open>)=>{
        const handle=await open(...args);
        if (String(args[0]).startsWith(file+'.') && String(args[0]).endsWith('.tmp')) {
            const sync=handle.sync.bind(handle);
            t.mock.method(handle,'sync',async()=>{
                await sync();
                await fs.writeFile(file+'.other','externally changed',{flag:'wx'});
                await fs.rename(file+'.other',file);
            });
        }
        return handle;
    });
    try {await assert.rejects(save(['other.png'],green),{code:'INDEX_UNSAFE'});}
    finally {edit.mock.restore();}
    assert.equal(await fs.readFile(file,'utf8'),'externally changed');
    assert.equal(bucket.calls.filter(c=>c.method==='PUT').length,2);
    assert.deepEqual(await fs.readdir(dir),['images.json']);
});

test('T11: a substituted staging file is neither published nor removed by the old writer',async t=>{
    const {file,save,dir}=await fixture(t);
    await save(['initial.png']);
    const first=await fs.readFile(file);
    const api=require('node:fs/promises') as typeof fs;
    const open=api.open.bind(api);
    let substituted='';
    const change=t.mock.method(api,'open',async(...args:Parameters<typeof fs.open>)=>{
        const handle=await open(...args);
        const temp=String(args[0]);
        if (temp.startsWith(file+'.') && temp.endsWith('.tmp')) {
            const close=handle.close.bind(handle);
            t.mock.method(handle,'close',async()=>{
                await close();
                await fs.rename(temp,join(dir,'detached'));
                await fs.writeFile(temp,'substituted',{flag:'wx'});
                substituted=temp;
            });
        }
        return handle;
    });
    try { await assert.rejects(save(['new.png'],green),{code:'INDEX_UNSAFE'}); }
    finally { change.mock.restore(); }
    assert.ok((await fs.readFile(file)).equals(first));
    assert.equal(await fs.readFile(substituted,'utf8'),'substituted');
});

test('T11: multibyte origins evict by UTF-8 byte budget before the record ceiling', {timeout:30000},async t=>{
    const {dir,file,scope,save,rows}=await fixture(t);
    await fs.mkdir(dir,{recursive:true});
    const hints=Array.from({length:8},(_,i)=>`assets/${'界'.repeat(330)}-${i}.png`);
    const items:string[]=[];
    const begin='{"version":1,"images":[', end=']}\n';
    let size=Buffer.byteLength(begin+end);
    for (let i=0; i<INDEX_LIMITS.rows; i++) {
        const sha256=digest(['bounded',i]);
        const json=JSON.stringify({storageId:scope.storageId,targetFingerprint:scope.targetFingerprint,
            localPaths:hints.map(name=>`${i}/${name}`),md5:red.md5,sha256,size:red.bytes.length,mimeType:red.mime,
            objectKey:`${scope.profile.prefix}${scope.workspaceId}/${sha256}.png`,uploadedAt:null,
            lastUsedAt:new Date(fixed-INDEX_LIMITS.rows+i).toISOString()});
        const cost=Buffer.byteLength(json)+(items.length?1:0);
        if (size+cost>INDEX_LIMITS.bytes) break;
        items.push(json);size+=cost;
    }
    assert.ok(items.length>1 && items.length<INDEX_LIMITS.rows);
    await fs.writeFile(file,begin+items.join(',')+end);
    const longest=Array.from({length:8},(_,i)=>`${'界'.repeat(339)}${i}.png`);
    await save(longest);
    const saved=await rows();
    assert.ok((await fs.stat(file)).size<=INDEX_LIMITS.bytes);
    assert.ok(saved.length<=items.length);
    assert.deepEqual(saved.find(r=>r.sha256===red.sha256)?.localPaths,longest);
    assert.ok(!saved.some(r=>r.sha256===digest(['bounded',0])));
});

test('T11: a dropped or replaced directory cannot redirect an existing index instance',async t=>{
    const {dir,store,bucket,client}=await fixture(t);
    const index=store();
    await resolveIndexedObject(index,red,client,alive);
    const count=bucket.calls.length;
    await fs.rename(dir,dir+'.saved');await fs.mkdir(dir);
    await assert.rejects(resolveIndexedObject(index,green,client,alive),{code:'INDEX_UNSAFE'});
    assert.equal(bucket.calls.length,count);
    assert.deepEqual(await fs.readdir(dir),[]);
    assert.deepEqual(await fs.readdir(dir+'.saved'),['images.json']);
});

test('T11: a full but valid index evicts only the least recently used hint, never a cloud object', {timeout:20000},async t=>{
    const {dir,file,scope,save,rows,bucket}=await fixture(t);
    await fs.mkdir(dir,{recursive:true});
    const images=Array.from({length:INDEX_LIMITS.rows},(_,i)=>{
        const sha256=digest(['old',i]);
        return {storageId:scope.storageId,targetFingerprint:scope.targetFingerprint,localPaths:[],md5:red.md5,
            sha256,size:red.bytes.length,mimeType:red.mime,objectKey:`${scope.profile.prefix}${scope.workspaceId}/${sha256}.png`,
            uploadedAt:null,lastUsedAt:new Date(fixed-INDEX_LIMITS.rows+i).toISOString()};
    });
    await fs.writeFile(file,JSON.stringify({version:1,images}));
    await save(['new.png']);
    const saved=await rows();
    assert.equal(saved.length,INDEX_LIMITS.rows);
    assert.ok((await fs.stat(file)).size<=INDEX_LIMITS.bytes);
    assert.ok(saved.some(row=>row.sha256===red.sha256));
    assert.ok(!saved.some(row=>row.sha256===images[0].sha256));
    assert.ok(saved.some(row=>row.sha256===images[1].sha256));
    assert.deepEqual(bucket.calls.map(c=>c.method),['PUT','HEAD']);
});

for (const part of ['root','parent','storage','file','hardlink','object-lock','index-lock'] as const) {
    test(`T11: never follow a redirected ${part}`,async t=>{
        const {base,root,other,scope,dir,file,save,bucket}=await fixture(t);
        const external=join(other,'outside');await fs.writeFile(external,'untouched');
        let selected=scope;
        const linkType=process.platform==='win32'?'junction':'dir';
        if (part==='root') {
            const alias=join(base,'alias');await fs.symlink(root,alias,linkType);selected={...scope,root:alias};
        } else if (part==='parent') await fs.symlink(other,join(root,'.LLSOAI'),linkType);
        else if (part==='storage') {
            await fs.mkdir(join(root,'.LLSOAI'));await fs.symlink(other,dir,linkType);
        } else {
            await fs.mkdir(dir,{recursive:true});
            if (part==='hardlink') await fs.link(external,file);
            else if (part==='file') await fs.symlink(external,file,'file');
            else await fs.symlink(other,join(dir,part==='index-lock'?'images.json.lock':`object-${objectIdentity(scope,red.sha256)}.lock`),linkType);
        }
        await assert.rejects(save([],red,selected),{code:'INDEX_UNSAFE'});
        assert.equal(bucket.calls.length,0);assert.deepEqual(await fs.readdir(other),['outside']);
        assert.equal(await fs.readFile(external,'utf8'),'untouched');
    });
}
