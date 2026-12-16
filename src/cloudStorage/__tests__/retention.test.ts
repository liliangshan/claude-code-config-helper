/** D10: fake time, private temporary roots and simulated versioned buckets only. */
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Socket} from 'node:net';
import {randomUUID} from 'node:crypto';
import {installVscodeStub} from '../../chat/__tests__/testUtils/vscodeStub';
import type {CloudRequestScope,StorageKind,ModelTarget} from '../types';
import type {Transport} from '../providers/contracts';
import {OfflineBucket,reply} from './offlineBucket';
import {expectedImages} from './imageFixture';
import {scanImages} from '../scan';
import {CloudImageService} from '../service';
import {createObjectStorage} from '../providers/factory';
import {CloudError} from '../errors';
import {objectKey,ImageIndexStore} from '../indexStore';
import {CloudAuthorization,type CloudHost} from '../authorization';
import {CleanupWorker} from '../cleanup';
import {CleanupScheduler} from '../cleanupScheduler';
import {DAY,HOUR,preview,targetId,validDays} from '../retentionStore';
import type {SettingsReply,SettingsRequest} from '../settings';
installVscodeStub({values:{}});
const {CloudConfigStore}=require('../configStore') as typeof import('../configStore');
const {CloudSettings}=require('../settings') as typeof import('../settings');
const vs=require('vscode');
const baseTime=Date.UTC(2026,10,1,4);
const live=new AbortController().signal;
const configs={
    'aws-s3':{bucket:'fixture-images',region:'us-east-1'},'tencent-cos':{bucket:'fixture-1250000000',region:'ap-guangzhou'},
    'aliyun-oss':{bucket:'fixture-images',region:'oss-cn-hangzhou'},
    's3-compatible':{bucket:'fixture-images',region:'auto',endpoint:'https://storage.invalid',addressingStyle:'path-style'}
};
function request(...data:string[]) {
    const parsedBody={messages:[{role:'user',content:data.map(bytes=>({type:'image',source:{type:'base64',media_type:'image/png',data:bytes}}))}]};
    return {parsedBody,rawBody:JSON.stringify(parsedBody)};
}
const one=request(expectedImages[0]),both=request(...expectedImages.slice(0,2));
const [red,green]=scanImages(both.parsedBody);
const model:ModelTarget={providerId:'test',apiType:'anthropic',modelId:'vision',baseUrl:'https://fixture.invalid',updatedAt:1};
let connections=0;
test.before(()=>{test.mock.method(Socket.prototype,'connect',()=>{connections++;throw Error('offline');});});
test.after(()=>{test.mock.restoreAll();assert.equal(connections,0);});
async function fixture(t:TestContext,kind:StorageKind='aws-s3',versioned=true,publicRead=false) {
    const base=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'retention-')));
    const root=join(base,'project'),home=join(base,'private');await fs.mkdir(root);
    const bucket=new OfflineBucket(kind);bucket.versioned=versioned;
    const state={time:baseTime,reads:0,signs:0,allow:true,trusted:true,transport:bucket.transport as Transport};
    const now=()=>state.time;bucket.now=now;
    const vault=new Map<string,string>();
    const secrets={async get(k:string){state.reads++;return vault.get(k);},async store(k:string,v:string){vault.set(k,v);},async delete(k:string){vault.delete(k);}};
    const folders=[{name:'fixture',uri:{fsPath:root,scheme:'file',authority:''}}];
    const host={domain:'offline',trusted:()=>state.trusted,folders:()=>folders,modelCurrent:()=>true} as unknown as CloudHost;
    const open=()=>new CloudAuthorization(new CloudConfigStore(home,secrets,now),host);
    const auth=open(),store=auth.store,owner=auth.settingsRoots()[0];
    const {id}=await store.save(0,undefined,{...configs[kind],kind,name:'fixture',onFailure:'inline'},
        {action:'replace',credentials:{mode:'long-term',accessKeyId:'synthetic',secretAccessKey:'private-only'}});
    await store.testConnection(1,id,()=>true,async()=>({versioned,publicRead}));
    await store.select(2,id,()=>true);await store.setUrlFetch(3,true,()=>true);
    const scope=async(a=auth)=>{const s=await a.capture(root,()=>true)?.bind(model,true);assert.ok(s);return s;};
    const cleanup=async(a=auth)=>{const s=await a.retentionScope(owner);assert.ok(s);return s;};
    const change=async(enabled=true,days=7)=>store.setRetention((await store.list()).revision,id,enabled,days,()=>true);
    const clients:CloudImageService[]=[];
    const create:typeof createObjectStorage=(profile,secret,options)=>{
        const client=createObjectStorage(profile,secret,{...options,transport:(r,s)=>state.transport(r,s),now});
        // The test clock controls expiry independently of SDK wall-clock time.
        client.signRead=async(key,seconds,signal)=>{signal.throwIfAborted();state.signs++;
            return {url:`https://fixture.invalid/${key}?example=${state.signs}`,issuedAtMs:now(),expiresAtMs:now()+seconds*1000};};
        return client;
    };
    const service=(a=auth)=>{const result=new CloudImageService({retention:a.store.retention,createStorage:create,clock:{now,elapsed:()=>now()-baseTime}});clients.push(result);return result;};
    const images=service();
    const worker=(a=auth)=>new CleanupWorker(a.store.retention,{now,createStorage:create,invalidate:(s,h,u)=>images.invalidateObject(s,h,u)});
    const scan=async()=>worker().scan(await cleanup(),live);
    const prepare=async(body=one,client=images)=>client.prepare(await scope(),body,live);
    const upload=async(body=one,client=images)=>{const prepared=await prepare(body,client);try{assert.equal(prepared.mode,'url');await prepared.assertReady();}finally{await prepared.release?.();}};
    const file=join(root,'.LLSOAI','cloud-storage','images.json');
    const rows=async()=> (await store.retention.read(await scope())).rows;
    const deletes=()=>bucket.calls.filter(c=>c.method==='DELETE');
    t.after(async()=>{await Promise.all(clients.map(s=>s.dispose()));await fs.rm(base,{recursive:true,force:true});});
    return {base,home,root,auth,store,owner,folders,id,scope,cleanup,open,change,worker,scan,prepare,upload,images,service,state,bucket,rows,file,deletes,create};
}

for (const kind of Object.keys(configs) as StorageKind[]) {
    test(`T20/T22 ${kind}: strictly versioned deletion or fail closed, no bucket enumeration`,async t=>{
        const f=await fixture(t,kind);
        assert.equal((await f.scope()).cleanupEnabled,false);
        await f.upload();
        if(kind==='s3-compatible') {
            await assert.rejects(f.change(),{code:'UNSUPPORTED_TARGET'});
            f.state.time+=8*DAY;await f.upload();assert.equal(await f.scan(),undefined);
            assert.equal(f.deletes().length,0);return;
        }
        const [row]=await f.rows();
        assert.ok(row && row.versionId && row.state==='owned');
        const created=row.uploadedAtMs;
        assert.equal(created,baseTime);assert.equal(row.protectedUntilMs,created+HOUR);
        await f.change();
        f.state.time+=6*DAY;await f.upload();await f.upload();
        assert.equal((await f.rows())[0].uploadedAtMs,created);
        const calls=f.bucket.calls.length,reads=f.state.reads;
        f.state.time=created+7*DAY-1;
        assert.equal((await f.scan())?.deleted,0);assert.equal(f.state.reads,reads);assert.equal(f.bucket.calls.length,calls);
        f.state.time++;
        const result=await f.scan();
        assert.equal(result?.deleted,1);assert.equal(f.deletes().length,1);
        assert.ok(f.deletes()[0].headers.authorization);
        assert.equal(f.deletes()[0].url.searchParams.get('versionId'),row.versionId);
        assert.equal(f.bucket.objects.size,0);assert.equal((await f.rows()).length,0);
        assert.equal(JSON.parse(await fs.readFile(f.file,'utf8')).images.length,0);
        assert.ok(f.bucket.calls.every(c=>c.method!=='GET' && !c.url.searchParams.has('list-type')));
        await f.scan();assert.equal(f.deletes().length,1);
    });
    test(`T22 ${kind}: a bucket without immutable versions can transfer but cannot opt into deletion`,async t=>{
        const f=await fixture(t,kind,false);
        await f.upload();await f.upload();
        await assert.rejects(f.change(),{code:'UNSUPPORTED_TARGET'});
        assert.equal((await f.cleanup()).capable,false);
        f.state.time+=365*DAY;await f.scan();
        assert.equal(f.deletes().length,0);assert.equal((await f.rows()).length,0);
        assert.equal(f.bucket.objects.size,1);
    });
}

test('T21: disabling image URL delivery leaves independent retention and the selected destination intact',async t=>{
    const f=await fixture(t);await f.upload();await f.change(true,1);
    const s=await f.cleanup();
    await f.store.setUrlFetch((await f.store.list()).revision,false,()=>true);
    assert.equal(await f.auth.capture(f.root,()=>true)?.bind(model,true),undefined);
    await s.assertCurrent();
    const retained=await f.cleanup();
    assert.equal(retained.workspaceId,s.workspaceId);assert.equal(retained.cleanupRevision,s.cleanupRevision);
    f.state.time+=DAY;assert.equal((await f.scan())?.deleted,1);
});

test('T20: a public URL has no signature but keeps the per-request pin and original retention cutoff',async t=>{
    const f=await fixture(t,'tencent-cos',true,true);
    await f.change(true,1);
    const result=await f.prepare();
    assert.equal(result.mode,'url');assert.equal(f.state.signs,0);
    assert.ok(!result.body.rawBody.includes('?') && result.body.rawBody.includes(red.sha256));
    f.state.time+=DAY;
    assert.equal((await f.prepare()).mode,'inline');
    assert.equal((await f.scan())?.deferred,1);assert.equal(f.deletes().length,0);
    await result.release?.();f.state.time+=HOUR;
    assert.equal((await f.scan())?.deleted,1);assert.equal(f.state.signs,0);
});

test('T20: a shortened policy respects the longest previously issued grant, not last use',async t=>{
    const f=await fixture(t);
    await f.upload();
    f.state.time+=DAY-10*60000;await f.upload();
    const until=(await f.rows())[0].protectedUntilMs;
    await f.change(true,1);
    f.state.time=baseTime+DAY;
    const response=await f.prepare();assert.equal(response.mode,'inline');
    assert.equal(f.state.signs,2);assert.equal((await f.scan())?.deferred,1);assert.equal(f.deletes().length,0);
    assert.equal((await f.rows())[0].protectedUntilMs,until);
    f.state.time+=HOUR;assert.equal((await f.scan())?.deleted,1);
});

test('T20: an in-flight model holds an independent pin per subscriber, even after a restart',async t=>{
    const f=await fixture(t);await f.change(true,1);
    const results=await Promise.all([f.prepare(),f.prepare()]);
    assert.ok(results.every(item=>item.mode==='url'));assert.equal(f.state.signs,1);
    await results[0].release?.();
    f.state.time+=DAY;
    const other=f.open();const worker=f.worker(other);
    assert.equal((await worker.scan(await f.cleanup(other),live))?.deferred,1);
    assert.equal(f.deletes().length,0);
    await results[1].release?.();f.state.time+=HOUR;
    assert.equal((await f.scan())?.deleted,1);
});

test('T20: limit signing to the original expiry and reject the final five minutes',async t=>{
    const f=await fixture(t);await f.change(true,1);await f.upload();
    f.state.time=baseTime+DAY-600000;await f.upload();
    assert.equal((await f.rows())[0].protectedUntilMs,baseTime+DAY);
    f.state.time+=300000;const result=await f.prepare();assert.equal(result.mode,'inline');
    assert.equal(f.state.signs,2);assert.equal(f.deletes().length,0);
});

test('T19: panel previews are local, single-use, scoped and bound to revision and actual impact',async t=>{
    const f=await fixture(t);await f.upload();
    const secretReads=f.state.reads,calls=f.bucket.calls.length;
    const orig=vs.window.showWarningMessage,dialogs:string[]=[];
    vs.window.showWarningMessage=async(_title:string,o:{detail:string;modal:boolean},ok:string)=>{
        assert.ok(o.modal);dialogs.push(o.detail);return f.state.allow?ok:undefined;
    };
    t.after(()=>{vs.window.showWarningMessage=orig;});
    function panel(){
        let last:SettingsReply;
        const ui=new CloudSettings({getResolvedUiLanguage:()=> 'zh-cn',listProviders:()=>[]} as any,m=>last=m,f.auth);
        t.after(()=>ui.dispose());
        return async(type:SettingsRequest['type'],payload:Partial<SettingsRequest>={})=>{
            const requestId=randomUUID();await ui.handle({type,requestId,...payload});assert.equal(last.requestId,requestId);
            assert.ok(!/uploadId|versionId|targetFingerprint|workspaceId|private-only|receipts\.json/.test(JSON.stringify(last)));
            return last;
        };
    }
    const send=panel(),other=panel();
    const initial=(await send('cloudStorage/list')).state!;
    assert.ok(!('folders' in initial));
    assert.ok(initial.retention?.capable);assert.equal(initial.retention.enabled,false);
    assert.equal(initial.retention.days,7);assert.equal(dialogs.length,0);
    const original={storageId:f.id,revision:initial.revision};
    const alternate={...original,revision:(await other('cloudStorage/list')).state!.revision};
    const previewType='cloudStorage/previewRetention',saveType='cloudStorage/saveRetention';
    for(const days of [0,366,7.5,undefined,NaN,'',null,'7'] as any[]) {
        assert.equal(validDays(days),false);
        assert.equal((await send(previewType,{...original,days})).error,'INVALID_PROFILE');
        assert.equal((await send(saveType,{...original,enabled:true,days})).error,'INVALID_PROFILE');
    }
    const input={...original,days:1,enabled:true};
    assert.equal((await send(saveType,input)).error,'CONFIG_CONFLICT');
    assert.equal((await send(previewType,{...original,days:1,key:'ignored'} as any)).error,'INVALID_PROFILE');
    const first=(await send(previewType,{...original,days:1})).impact!;
    assert.equal(first.total,1);assert.equal(first.bytes,first.count*red.bytes.length);
    assert.equal((await other(saveType,{...input,...alternate,previewId:first.previewId})).error,'CONFIG_CONFLICT');
    f.state.allow=false;
    assert.equal((await send(saveType,{...input,previewId:first.previewId})).error,'NOT_CONFIRMED');
    assert.equal((await f.cleanup()).cleanupEnabled,false);
    f.state.allow=true;
    assert.equal((await send(saveType,{...input,previewId:first.previewId})).error,'CONFIG_CONFLICT');
    assert.ok(dialogs[0].includes('所有受信任的工作区') && dialogs[0].includes('fixture-images') && !dialogs[0].includes(f.root));
    const previewId=(await send(previewType,{...original,days:7})).impact!.previewId;
    assert.ok((await send(saveType,{...input,days:7,previewId})).ok);
    assert.equal((await other(saveType,{...alternate,enabled:false,days:7})).error,'CONFIG_CONFLICT');
    assert.ok((await send(saveType,{...input,revision:5,days:365})).ok);
    assert.equal(dialogs.length,2);
    const shorten={...original,revision:6,days:1};
    assert.equal((await send(saveType,{...shorten,enabled:true})).error,'CONFIG_CONFLICT');
    const impact=(await send(previewType,shorten)).impact!;
    assert.ok((await send(saveType,{...shorten,enabled:true,previewId:impact.previewId})).ok);
    assert.ok((await send(saveType,{...input,revision:7,enabled:false})).ok);
    assert.equal((await send(saveType,{...input,revision:8})).error,'CONFIG_CONFLICT');
    const again=(await send(previewType,{...original,revision:8,days:1})).impact!;
    assert.ok((await send(saveType,{...input,revision:8,previewId:again.previewId})).ok);
    assert.equal(dialogs.length,4);
    assert.ok((await send('cloudStorage/retentionStatus',{...original,revision:9})).state?.retention?.enabled);
    assert.equal(f.state.reads,secretReads);assert.equal(f.bucket.calls.length,calls);
    const stale=(await send(previewType,{...original,revision:9,days:1})).impact!;
    await f.change(false,1);
    assert.equal((await send(saveType,{...input,revision:10,previewId:stale.previewId})).error,'CONFIG_CONFLICT');
    const before=(await send(previewType,{...original,revision:10,days:1})).impact!;
    await f.upload(both);
    assert.equal((await send(saveType,{...input,revision:10,previewId:before.previewId})).error,'CONFIG_CONFLICT');
    assert.equal((await f.cleanup()).cleanupEnabled,false);
});

test('T19/T21: one preview counts closed roots, excludes other destinations and never scans a closed project',async t=>{
    const f=await fixture(t);await f.upload();
    const root=join(f.base,'second');await fs.mkdir(root);
    const folder={name:'second',uri:{fsPath:root,scheme:'file',authority:''}};
    f.folders.push(folder);
    const sibling=await f.auth.capture(root,()=>true)?.bind(model,true);
    assert.ok(sibling && sibling.workspaceId!==(await f.scope()).workspaceId);
    const store=f.store.retention,now=()=>f.state.time;
    const first=await store.overview(sibling,1,now());assert.equal(first.total,1);
    const result=await f.images.prepare(sibling,one,live);
    try {assert.equal(result.mode,'url');await result.assertReady();} finally {await result.release?.();}
    f.folders.pop();
    await assert.rejects(sibling.assertCurrent(),{code:'SCOPE_CHANGED'});
    await assert.rejects(store.commitOverview(sibling,1,first.stamp,async()=>assert.fail(),now),{code:'CONFIG_CONFLICT'});
    const otherId=randomUUID();
    await store.intent({...sibling,storageId:otherId,profile:{...sibling.profile,id:otherId}},green,randomUUID(),baseTime);
    f.state.time+=DAY;
    const before=f.bucket.calls.length;
    const impact=await store.overview(sibling,1,now());
    assert.equal(impact.count,2);assert.equal(impact.total,2);assert.equal(impact.bytes,2*red.bytes.length);
    await store.commitOverview(sibling,1,impact.stamp,()=>f.change(true,1),now);
    assert.equal(f.bucket.calls.length,before);
    const scheduler=new CleanupScheduler(f.auth,f.worker(),assert.fail,now);t.after(()=>scheduler.dispose());
    await scheduler.wake();assert.equal(f.deletes().length,1);
    assert.ok(f.bucket.objects.has('/'+objectKey(sibling,red)));
    f.folders.push(folder);await scheduler.wake();assert.equal(f.deletes().length,2);
    const summary=await store.overview(await f.cleanup(),1,now());
    assert.equal(summary.total,0);assert.equal(summary.report?.deleted,2);
});

test('T19: UTC preview invalidates at the exact boundary and commit cannot cross a changed receipt set',async t=>{
    const f=await fixture(t);await f.upload();const s=await f.scope();
    const rows=await f.rows(),now=baseTime+7*DAY;
    const old=preview(rows,7,now-1),fresh=preview(rows,7,now);
    assert.equal(old.count,0);assert.equal(fresh.count,1);assert.equal(fresh.bytes,red.bytes.length);
    let saved=false;
    const impact=await f.store.retention.overview(s,7,now-1);
    assert.equal(impact.count,0);assert.equal((await f.store.retention.overview(s,7,now)).count,1);
    await assert.rejects(f.store.retention.commitOverview(s,7,impact.stamp,async()=>{saved=true;},()=>now),{code:'CONFIG_CONFLICT'});
    assert.equal(saved,false);
});

test('T21: offline, untrusted, deferred and competing hosts share a single authorized catch-up',async t=>{
    const f=await fixture(t);await f.upload();
    const other=f.open(),start=f.bucket.calls.length,reads=f.state.reads;
    const a=new CleanupScheduler(f.auth,f.worker(),assert.fail,()=>f.state.time);
    const b=new CleanupScheduler(other,f.worker(other),assert.fail,()=>f.state.time);
    t.after(async()=>{await a.dispose();await b.dispose();});
    await a.wake();await f.change(true,1);await a.wake();await b.wake();
    assert.equal(f.bucket.calls.length,start);assert.equal(f.state.reads,reads);
    const real=await f.cleanup();
    for(const target of [{...real,workspaceId:randomUUID()},{...real,storageId:randomUUID()}]) {
        const isolated={...target,profile:{...target.profile,id:target.storageId}};
        await f.store.retention.intent(isolated,green,randomUUID(),baseTime);
    }
    f.state.trusted=false;f.state.time+=3*DAY;await b.wake();assert.equal(f.bucket.calls.length,start);
    f.state.trusted=true;await Promise.all([a.wake(),a.wake(),b.wake()]);
    const total=f.bucket.calls.length;
    assert.equal(f.deletes().length,1);assert.ok(f.bucket.calls.every(r=>r.url.pathname.includes(red.sha256)));
    await b.wake();assert.equal(f.bucket.calls.length,total);
    await a.dispose();await b.dispose();f.state.time+=DAY;await a.wake();assert.equal(f.bucket.calls.length,total);
});

test('T22: forged project rows, foreign creation, test objects and corrupt private evidence never authorize removal',async t=>{
    const f=await fixture(t);await f.change(true,1);await f.upload();
    const source=JSON.parse(await fs.readFile(f.file,'utf8'));
    const s=await f.scope(),key=objectKey(s,green),fake=randomUUID();
    const original=[...f.bucket.objects.values()][0];
    const headers={...original.headers,'x-amz-meta-llsoai-upload-id':fake,'x-amz-meta-llsoai-sha256':green.sha256,'content-length':String(green.bytes.length)};
    const probe='/_probe/'+randomUUID()+'.png';
    f.bucket.objects.set('/'+key,{headers,bytes:green.bytes});f.bucket.objects.set(probe,original);
    source.images.push({...source.images[0],sha256:green.sha256,uploadId:fake,objectKey:key,uploadedAt:new Date(1).toISOString()});
    source.images[0].uploadedAt=new Date(1).toISOString();
    await fs.writeFile(f.file,JSON.stringify(source));
    assert.equal((await f.scan())?.deleted,0);
    f.state.time+=DAY;source.images[0].objectKey=probe;
    await fs.writeFile(f.file,JSON.stringify(source));
    const file=join(f.home,'cloud-storage','retention',targetId(s),'receipts.json');
    const good=await fs.readFile(file,'utf8'),bad=JSON.parse(good);bad.rows[0].key=key;
    await fs.writeFile(file,JSON.stringify(bad));await assert.rejects(f.scan(),{code:'RETENTION_UNSAFE'});
    assert.equal(f.deletes().length,0);
    await fs.writeFile(file,good);assert.equal((await f.scan())?.deleted,1);
    assert.ok(f.deletes().every(r=>r.url.pathname.endsWith(red.sha256+'.png')));
    assert.ok(f.bucket.objects.has('/'+key) && f.bucket.objects.has(probe));
});

test('T22: a conditional collision is not a receipt, even with matching digest and a valid upload ID',async t=>{
    const f=await fixture(t);await f.upload();const s=await f.scope();
    await f.store.retention.update(s,j=>{j.rows=[];});await fs.unlink(f.file);
    await f.upload(one,f.service());assert.equal((await f.rows()).length,0);
    await f.change(true,1);f.state.time+=DAY;await f.scan();assert.equal(f.deletes().length,0);
});

for(const kind of ['aws-s3','tencent-cos','aliyun-oss'] as const) {
    test(`T22 ${kind}: replacement before verification or at DELETE cannot delete the new generation`,async t=>{
        const f=await fixture(t,kind);await f.change(true,1);await f.upload(both);f.state.time+=DAY;
        const s=await f.scope(),bucket=f.bucket;
        const replace=(pathname:string)=>{
            const item=bucket.objects.get(pathname)!;
            item.headers[bucket.prefix+'version-id']='different-version';
            item.headers[bucket.prefix+'meta-llsoai-upload-id']=randomUUID();
        };
        replace('/'+objectKey(s,green));
        f.state.transport=async(r,signal)=>{
            if(r.method==='DELETE') replace(r.url.pathname);
            return bucket.transport(r,signal);
        };
        const report=await f.scan();
        assert.equal(report?.deleted,0);assert.equal(report?.failed,1);assert.equal(report?.missing,1);
        assert.equal(f.deletes().length,1);assert.equal(bucket.objects.size,2);
        assert.ok((await f.rows()).some(r=>r.state==='conflict'));
    });
}

test('T23: pause a denied target without retrying or counting a deletion, preserve transfer elsewhere',async t=>{
    const f=await fixture(t);await f.change(true,1);await f.upload();f.state.time+=DAY;
    f.state.transport=async(r,s)=>r.method==='DELETE'?reply(403,'AccessDenied'):f.bucket.transport(r,s);
    const report=await f.scan();assert.ok(report?.paused);assert.equal(report.failed,1);assert.equal(report.deleted+report.missing,0);
    const calls=f.bucket.calls.length;f.state.time+=DAY;await f.scan();assert.equal(f.bucket.calls.length,calls);
    await f.upload(request(expectedImages[1]));
    await f.change(false,1);await f.change(true,1);f.state.transport=f.bucket.transport;
    assert.equal((await f.scan())?.deleted,1);assert.equal(f.bucket.objects.size,1);
});

test('T23: partial success and retention lock defer independently with capped exponential retry',async t=>{
    const f=await fixture(t);await f.change(true,1);await f.upload(both);f.state.time+=DAY;
    f.state.transport=async(r,s)=>r.method==='DELETE' && r.url.pathname.includes(red.sha256)?reply(403,'ObjectLocked'):f.bucket.transport(r,s);
    for (const [i,delay] of [HOUR,2*HOUR,4*HOUR,DAY,DAY].entries()) {
        const report=await f.scan();assert.equal(report?.deferred,1);assert.equal(report?.failed,0);
        assert.equal(report?.deleted,i?0:1);assert.equal((await f.rows())[0].retryAt,f.state.time+delay);
        const count=f.bucket.calls.length;f.state.time+=delay-1;await f.scan();assert.equal(f.bucket.calls.length,count);f.state.time++;
    }
    f.state.transport=f.bucket.transport;assert.equal((await f.scan())?.deleted,1);assert.equal(f.bucket.objects.size,0);
});

test('T23: timeout following commit and crash before tombstone reconcile the exact version, never replay DELETE blindly',async t=>{
    for(const crash of [true,false]) {
        const f=await fixture(t);await f.change(true,1);await f.upload();f.state.time+=DAY;
        f.state.transport=async(r,s)=>{
            const result=await f.bucket.transport(r,s);
            if(r.method==='DELETE') {
                if(crash)f.state.trusted=false;else throw new CloudError('STORAGE_TIMEOUT');
            }
            return result;
        };
        if(crash)await assert.rejects(f.scan(),{code:'SCOPE_CHANGED'});else assert.equal((await f.scan())?.failed,1);
        f.state.trusted=true;assert.equal((await f.rows())[0].state,'deleting');
        f.state.time+=HOUR;const next=f.open();
        assert.equal((await f.worker(next).scan(await f.cleanup(next),live))?.missing,1);
        assert.equal(f.deletes().length,1);assert.equal((await f.rows()).length,0);
        assert.ok(f.bucket.calls.at(-1)?.url.searchParams.has('versionId'));
    }
});

for(const action of ['revoke','extend','disable','close'] as const) {
    test(`T23: ${action} during version verification stops the old plan before commit`,async t=>{
        const f=await fixture(t);await f.change(true,1);await f.upload();f.state.time+=DAY;
        f.state.transport=async(r,s)=>{
            if(r.method==='HEAD' && r.url.searchParams.has('versionId')) {
                if(action==='revoke')await f.store.remove((await f.store.list()).revision,f.id);
                if(action==='close')f.folders.splice(0);
                if(action==='extend')await f.change(true,365);
                if(action==='disable')await f.change(false,1);
            }
            return f.bucket.transport(r,s);
        };
        await assert.rejects(f.scan(),{code:'SCOPE_CHANGED'});assert.equal(f.deletes().length,0);
        if(action==='extend') {await f.scan();assert.equal(f.deletes().length,0);}
    });
}

test('T21: identical bucket aliases cannot share read protections or inherit cleanup consent',async t=>{
    const f=await fixture(t);await f.change(true,1);await f.upload();
    const first=await f.scope();
    const next=await f.store.save(5,undefined,{...configs['aws-s3'],kind:'aws-s3',name:'alias'},
        {action:'replace',credentials:{mode:'long-term',accessKeyId:'test-id',secretAccessKey:'test-only'}});
    await f.store.testConnection(6,next.id,()=>true,async()=>({versioned:true,publicRead:false}));
    await f.store.select(7,next.id,()=>true);
    await assert.rejects(first.assertCurrent(),{code:'SCOPE_CHANGED'});
    const alias=await f.scope();assert.notEqual(alias.workspaceId,first.workspaceId);assert.equal(alias.cleanupEnabled,false);
    await f.store.setRetention(8,next.id,true,7,()=>true);
    await f.upload();assert.equal(f.bucket.objects.size,2);
    await f.store.select(9,f.id,()=>true);
    assert.equal((await f.scope()).cleanupEnabled,false);assert.equal((await f.scope()).workspaceId,first.workspaceId);
    f.state.time+=2*DAY;await f.change(true,1);assert.equal((await f.scan())?.deleted,1);
    assert.ok(f.bucket.objects.has('/'+objectKey(alias,red)));
});

test('T23: receipt recovery after interrupted PUT allows reuse without claiming a foreign object',async t=>{
    const f=await fixture(t);await f.upload();const s=await f.scope();
    await f.store.retention.update(s,j=>{j.rows[0].state='intent';delete j.rows[0].versionId;});
    await fs.unlink(f.file);await f.upload(one,f.service());
    assert.equal((await f.rows())[0].state,'owned');assert.equal((await f.rows()).length,1);
    await f.change(true,1);f.state.time+=DAY;assert.equal((await f.scan())?.deleted,1);
});

test('T23: date drift pauses, ambiguous 404 never confirms absence, delete markers do not count as success',async t=>{
    for(const condition of ['clock','version-clock','404','marker']) {
        const f=await fixture(t);await f.change(true,1);await f.upload();f.state.time+=DAY;
        f.state.transport=async(r,s)=>{
            if(condition==='404')return reply(404);
            if(r.method==='DELETE')return {...reply(204),headers:{'x-amz-delete-marker':'true'}};
            const result=await f.bucket.transport(r,s);
            if(condition==='clock') result.headers.date=new Date(baseTime).toUTCString();
            if(condition==='version-clock' && r.url.searchParams.has('versionId')) result.headers.date=new Date(f.state.time-1000).toUTCString();
            return result;
        };
        const result=(await f.scan())!;assert.equal(result.deleted+result.missing,0);
        if(condition.endsWith('clock'))assert.ok(result.paused && result.deferred===1);else assert.equal(result.failed,1);
        assert.equal((await f.rows()).length,1);
    }
});

test('T24: stale completion cannot evict a new upload, local originals or archives',async t=>{
    const f=await fixture(t);await f.upload();const old=(await f.rows())[0];
    const local=['source.png','history.json','compaction.json'].map(name=>join(f.root,name));
    for(const file of local)await fs.writeFile(file,red.bytes);
    const independent=f.service(f.open());await f.upload(one,independent);
    await f.change(true,1);f.state.time+=DAY;assert.equal((await f.scan())?.deleted,1);
    await f.upload(one,independent);const fresh=(await f.rows())[0];
    assert.notEqual(fresh.uploadId,old.uploadId);assert.equal(fresh.uploadedAtMs,f.state.time);
    const s=await f.scope();independent.invalidateObject(s,red.sha256,old.uploadId);
    await new ImageIndexStore(s).forgetGeneration(red.sha256,old.uploadId,live);
    assert.equal(JSON.parse(await fs.readFile(f.file,'utf8')).images[0].uploadId,fresh.uploadId);
    const calls=f.bucket.calls.length;await f.upload(one,independent);assert.equal(f.bucket.calls.length,calls);
    for(const file of local)assert.ok((await fs.readFile(file)).equals(red.bytes));
});
