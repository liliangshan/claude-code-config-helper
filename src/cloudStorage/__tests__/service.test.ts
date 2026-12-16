/** @file D06: deterministic clock, isolated workspaces, synthetic objects and no external I/O. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CloudImageService, type CloudImageOptions } from '../service';
import { CloudError } from '../errors';
import { connection, digest } from '../config';
import type { CloudCredentials, CloudRequestScope } from '../types';
import type { ObjectInfo, Upload } from '../providers/contracts';
import { linkIdentity, SignedUrlCache, signingSeconds } from '../signedUrlCache';
import { expectedImages } from './imageFixture';
import { objectKey, objectIdentity } from '../indexStore';
import { scanImages } from '../scan';

class FakeClock {
    wall = Date.UTC(2026,11,14,10);
    tick = 0;
    now = () => this.wall;
    elapsed = () => this.tick;
    advance(ms:number) { this.wall+=ms; this.tick+=ms; }
}
function gate() {
    let release!:()=>void;
    const wait=new Promise<void>(r=>{release=r;});
    return {wait,release};
}
const live=new AbortController().signal;
const [a,b]=expectedImages;
function request(...data:string[]) {
    const parsedBody={model:'vision',messages:[{role:'user',content:data.map(bytes=>({type:'image',
        source:{type:'base64',media_type:'image/png',data:bytes}}))}]};
    return {parsedBody,rawBody:JSON.stringify(parsedBody)};
}
const one=request(a), pair=request(a,b);
const [first,second]=scanImages(pair.parsedBody);
const creds:CloudCredentials={mode:'long-term',accessKeyId:'synthetic',secretAccessKey:'fixture'};

/** The fake exposes method counts, never signed query strings. No default transport. */
class Bucket {
    readonly objects=new Map<string,ObjectInfo>();
    puts=0; heads=0; signs=0; clients=0; disposed=0; active=0; peak=0;
    seconds:number[]=[];
    hook?: (op:'put'|'head'|'sign',key:string,signal:AbortSignal)=>Promise<void>;
    loseWrite?: 'after'|'before'|'different'|'foreign';
    constructor(readonly clock:FakeClock) {}
    private async call<T>(op:'put'|'head'|'sign',key:string,signal:AbortSignal,fn:()=>T):Promise<T> {
        signal.throwIfAborted();this.active++;this.peak=Math.max(this.peak,this.active);
        try { await this.hook?.(op,key,signal); signal.throwIfAborted();return fn(); }
        finally {this.active--;}
    }
    readonly factory:NonNullable<CloudImageOptions['createStorage']>=(profile,_secret,opts)=>{
        this.clients++;
        assert.equal(opts?.timeoutMs,15000);
        const object=(key:string)=>`${profile.bucket}/${key}`;
        return {
            inspect:async(key,signal)=>{
                this.heads++;
                return this.call('head',key,signal,()=>this.objects.get(object(key))??{state:'missing' as const});
            },
            putIfAbsent:async(input:Upload,signal)=>{
                this.puts++;
                return this.call('put',input.key,signal,()=>{
                    if (this.loseWrite==='before') throw new CloudError('PUT_UNKNOWN');
                    const id=object(input.key);
                    if (this.objects.has(id)) return 'exists' as const;
                    this.objects.set(id,{state:'present',size:input.bytes.length,mime:input.mime,
                        sha256:this.loseWrite==='different'?'0'.repeat(64):input.sha256,
                        uploadId:this.loseWrite==='foreign'?randomUUID():input.uploadId,lastModifiedMs:this.clock.now()});
                    if (this.loseWrite) throw new CloudError('PUT_UNKNOWN');
                    return 'created' as const;
                });
            },
            signRead:async(key,seconds,signal)=>{
                const sequence=++this.signs;
                this.seconds.push(seconds);
                return this.call('sign',key,signal,()=>({url:`https://${profile.bucket}.invalid/${key}?sample=${sequence}`,
                    issuedAtMs:this.clock.now(),expiresAtMs:this.clock.now()+seconds*1000}));
            },
            dispose:()=>{this.disposed++;}
        };
    };
    counts(){return [this.puts,this.heads,this.signs];}
}

async function fixture(t:TestContext) {
    const root=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'cloud-service-')));
    const clock=new FakeClock(),bucket=new Bucket(clock);
    const services:CloudImageService[]=[];
    t.after(async()=>{
        try { await Promise.all(services.map(s=>s.dispose())); assert.equal(bucket.clients,bucket.disposed); }
        finally {await fs.rm(root,{recursive:true,force:true});}
    });
    const open=(budgetMs?:number,diagnostic?:CloudImageOptions['diagnostic'])=>{
        const service=new CloudImageService({clock,budgetMs,createStorage:bucket.factory,diagnostic});services.push(service);return service;
    };
    const service=open();
    const id=randomUUID(),targetFingerprint=digest([id]);
    const scope:CloudRequestScope={root,storageId:id,workspaceId:randomUUID(),targetFingerprint,grantRevision:1,
        cleanupRevision:1,cleanupEnabled:false,retentionDays:7,
        profile:{...connection({name:'fixture',bucket:'offline',region:'us-east-1',kind:'aws-s3',onFailure:'stop'}),
            id,revision:1,credentialRevision:1,targetFingerprint},
        model:{providerId:'p',modelId:'m',apiType:'anthropic',updatedAt:1,baseUrl:'https://model.invalid'},
        credentials:async()=>creds,assertCurrent:async()=>{}};
    const file=join(root,'.LLSOAI','cloud-storage','images.json');
    const index=async()=>JSON.parse(await fs.readFile(file,'utf8')).images;
    return {clock,bucket,scope,service,open,file,index};
}

test('T14: prepare emits only counters, byte sizes and stable codes, even when storage or the sink throws',async t=>{
    const {bucket,scope,clock,open}=await fixture(t);
    const rows:import('../diagnostics').CloudDiagnostic[]=[];
    const service=open(undefined,summary=>{rows.push(summary);throw Error('observer failed');});
    for (const ms of [0,1,3300000]) {
        clock.advance(ms);
        const result=await service.prepare(scope,request(a,a),live);
        await result.assertReady();
        assert.equal(rows.at(-1)?.requestBytes,Buffer.byteLength(result.body.rawBody));
    }
    bucket.hook=async()=>{throw Error('SyntheticCanaryT14');};
    await assert.rejects(service.prepare(scope,request(b),live),{code:'IMAGE_PREPARE_FAILED'});
    await service.prepare({...scope,profile:{...scope.profile,onFailure:'inline'}},request(b),live);
    assert.deepEqual(rows.map(r=>[r.stage,r.imageCount,r.uniqueCount,r.created,r.hits,r.renewed,r.reason]),[
        ['url',2,1,1,0,0,undefined],['url',2,1,0,1,0,undefined],['url',2,1,0,0,1,undefined],
        ['stop',1,1,0,0,0,'IMAGE_PREPARE_FAILED'],['inline',1,1,0,0,0,'IMAGE_PREPARE_FAILED']]);
    const text=JSON.stringify(rows);
    for (const value of ['SyntheticCanaryT14',first.sha256,scope.root,scope.storageId,a,'https:', 'sample=']) assert.ok(!text.includes(value));
});

for (const [label,advance,renew] of [['54:59',3299000,false],['55:00',3300000,true],['expired',3600001,true]] as const) {
    test(`T05 ${label}: absolute cutoff and no PUT on renewal`,async t=>{
        const {clock,bucket,scope,service,file}=await fixture(t);
        const original=await service.prepare(scope,one,live);
        assert.equal(original.mode,'url');
        clock.advance(advance);
        const next=await service.prepare(scope,one,live);
        assert.equal(next.mode,'url');await next.assertReady();
        assert.equal(next.body.rawBody===original.body.rawBody,!renew);
        assert.deepEqual(bucket.counts(),renew?[1,1,2]:[1,0,1]);
        assert.doesNotMatch(await fs.readFile(file,'utf8'),/sample=|https:|synthetic|accessKey/);
    });
}

test('T03/T05: a second host and a restarted service inspect existing objects rather than uploading',async t=>{
    const {bucket,scope,open,service}=await fixture(t);
    await service.prepare(scope,one,live);
    const other=open();await other.prepare(scope,one,live);
    await service.dispose();await open().prepare(scope,one,live);
    assert.deepEqual(bucket.counts(),[1,2,3]);
});

test('T04/T06: path changes, TTL, credential and target revisions, new bytes and independent roots',async t=>{
    const {clock,bucket,scope,service,index}=await fixture(t);
    const use=(s:CloudRequestScope)=>service.prepare(s,one,live);
    await use({...scope,sourcePaths:()=>['one.png']});
    await use({...scope,sourcePaths:()=>['two.png']});
    assert.deepEqual((await index())[0].localPaths,['one.png','two.png']);
    assert.deepEqual(bucket.counts(),[1,0,1]);
    const shorter={...scope,profile:{...scope.profile,signedUrlTtlMinutes:15}};
    await use(shorter);
    await use({...shorter,profile:{...shorter.profile,credentialRevision:2}});
    await use({...scope,grantRevision:2});
    assert.deepEqual(bucket.counts(),[1,3,4]);
    assert.deepEqual(bucket.seconds,[3600,900,900,3600]);
    await service.prepare({...scope,sourcePaths:()=>['two.png']},request(b),live);
    assert.deepEqual((await index()).find((r:{sha256:string})=>r.sha256===first.sha256).localPaths,['one.png']);
    const targetFingerprint=digest(['new-target']);
    await use({...scope,targetFingerprint,profile:{...scope.profile,bucket:'elsewhere',targetFingerprint}});
    const root=join(scope.root,'separate');await fs.mkdir(root);
    await use({...scope,root,workspaceId:randomUUID()});
    assert.deepEqual(bucket.counts(),[4,3,7]);
    clock.wall-=60000;
    await use(scope);
    assert.deepEqual(bucket.counts(),[4,4,8]);
});

function inline(scope:CloudRequestScope):CloudRequestScope {
    return {...scope,profile:{...scope.profile,onFailure:'inline'}};
}

test('T03: main, parallel and editor share a PUT; first caller leaving does not own the producer',async t=>{
    const {scope,service,bucket,index,open}=await fixture(t);
    const started=gate(),resume=gate(),caller=new AbortController();
    let producer!:AbortSignal;
    bucket.hook=async (phase,_key,signal)=>{
        if (phase==='put') {producer=signal;started.release();await resume.wait;}
    };
    const leader={...scope,assertCurrent:async()=>caller.signal.throwIfAborted(),sourcePaths:()=>['removed.png']};
    const cancelled=assert.rejects(service.prepare(leader,one,caller.signal),{code:'CLIENT_ABORTED'});
    const others=['parallel.png','editor.png'].map(path=>service.prepare({...scope,sourcePaths:()=>[path]},one,live));
    await started.wait;
    caller.abort();
    await cancelled;
    resume.release();
    const [parallel,editor]=await Promise.all(others);
    assert.equal(producer.aborted,false);
    assert.ok(parallel.body.rawBody===editor.body.rawBody);
    assert.deepEqual((await index())[0].localPaths.sort(),['editor.png','parallel.png']);
    assert.deepEqual(bucket.counts(),[1,0,1]);
    await open().prepare(scope,one,live);
    assert.deepEqual(bucket.counts(),[1,1,2]);
});

test('T03: switching editor while awaiting credentials drops the old callback but not the second waiter',async t=>{
    const {scope,service,bucket}=await fixture(t);
    const started=gate(),resume=gate();
    let alive=true,reads=0;
    const editor={...scope,credentials:async()=>{
        started.release();await resume.wait;
        if (!alive) throw new CloudError('SCOPE_CHANGED');
        return creds;
    }};
    const closing=assert.rejects(service.prepare(inline(editor),one,live),{code:'SCOPE_CHANGED'});
    const main=service.prepare({...scope,credentials:async()=>{reads++;return creds;}},one,live);
    await started.wait;alive=false;resume.release();
    await closing;await (await main).assertReady();
    assert.equal(reads,1);
    assert.deepEqual(bucket.counts(),[1,0,1]);
});

test('T05/T06: expiry ceiling, 60 second credential margin, TTL boundaries and floor rounding',async t=>{
    const {scope,service,clock,bucket}=await fixture(t);
    for (const ttl of [9,1441,0,15.1,NaN]) assert.throws(()=>signingSeconds(ttl,creds,clock.now()),{code:'INVALID_PROFILE'});
    for (const ttl of [10,1440]) assert.equal(signingSeconds(ttl,creds,clock.now()),ttl*60);
    const temp=(ms:number):CloudCredentials=>({...creds,mode:'temporary',sessionToken:'fixture',expiresAtMs:clock.wall+ms});
    for (const left of [240000,360000,360999]) {
        await assert.rejects(service.prepare({...scope,credentials:async()=>temp(left)},one,live),{code:'CREDENTIAL_EXPIRED'});
    }
    assert.deepEqual(bucket.counts(),[0,0,0]);
    const secret=temp(362900);
    const grant={...scope,credentials:async()=>secret};
    const prepared=await service.prepare(grant,one,live);
    assert.deepEqual(bucket.seconds,[302]);
    clock.advance(2000);
    await assert.rejects(prepared.assertReady(),{code:'LINK_TOO_CLOSE_TO_EXPIRY'});
    await assert.rejects(service.prepare(grant,one,live),{code:'CREDENTIAL_EXPIRED'});
    assert.deepEqual(bucket.counts(),[1,0,1]);
});

test('T05: monotonic bound, SDK cutoff, credential generation, 512 entry LRU and rollback',async t=>{
    const {scope,clock}=await fixture(t);
    const cache=new SignedUrlCache(clock),object=objectIdentity(scope,first.sha256);
    const key=linkIdentity(scope,object);
    assert.notEqual(key,linkIdentity({...scope,profile:{...scope.profile,credentialRevision:2}},object));
    const put=(k:string,ttl=3600)=>cache.save(k,object,scope,{uploadedAt:null,indexSaved:true},
        {url:'https://offline.invalid/image',issuedAtMs:clock.wall,expiresAtMs:clock.wall+ttl*1000},clock.wall,clock.tick,3600);
    const short=put(key,601);
    clock.tick+=301000;
    assert.equal(cache.usable(short),false);
    const current=put(key);
    for (let i=0;i<511;i++) put(String(i));
    assert.ok(cache.get(key)===current);
    put('more');assert.equal(cache.get('0'),undefined);
    assert.ok(cache.get(key));
    clock.tick--;
    assert.equal(cache.get(key),undefined);
    assert.equal(cache.usable(current),false);
    assert.equal(cache.get('more'),undefined);
});

test('T07: a hot link does not probe, reliable loss evidence causes one conditional recreate',async t=>{
    const {scope,bucket,service,index}=await fixture(t);
    const ready=await service.prepare(scope,one,live);
    const old=(await index())[0].uploadId;
    bucket.objects.clear();
    await service.prepare(scope,one,live);
    assert.deepEqual(bucket.counts(),[1,0,1]);
    service.invalidateObject(scope,first.sha256);
    await assert.rejects(ready.assertReady(),{code:'LINK_TOO_CLOSE_TO_EXPIRY'});
    await service.prepare(scope,one,live);
    assert.notEqual((await index())[0].uploadId,old);
    assert.deepEqual(bucket.counts(),[2,1,2]);
});

for (const code of ['ACCESS_DENIED','UNSUPPORTED_TARGET','OBJECT_CONFLICT','STORAGE_UNAVAILABLE'] as const) {
    test(`T07: HEAD ${code} cannot be converted into an upload or a link`,async t=>{
        const {scope,bucket,service,clock}=await fixture(t);
        await service.prepare(scope,one,live);clock.advance(3300000);
        if (code==='OBJECT_CONFLICT') {
            const stored=bucket.objects.get(`${scope.profile.bucket}/${objectKey(scope,first)}`)!;
            stored.sha256='a'.repeat(64);
        } else bucket.hook=async phase=>{if (phase==='head') throw new CloudError(code);};
        await assert.rejects(service.prepare(scope,one,live),{code});
        assert.deepEqual(bucket.counts(),[1,1,1]);
    });
}
for (const loss of ['after','before','different','foreign','timeout'] as const) {
    test(`T07: uncertain PUT (${loss}) has at most one verification and never a second write`,async t=>{
        const {scope,bucket,service,file,index}=await fixture(t);
        if (loss==='timeout') bucket.hook=async phase=>{if (phase==='put') throw new CloudError('STORAGE_TIMEOUT');};
        else bucket.loseWrite=loss;
        const result=service.prepare(scope,one,live);
        if (loss==='after' || loss==='foreign') {
            assert.equal((await result).mode,'url');
            assert.equal((await index())[0].uploadId,[...bucket.objects.values()][0].uploadId);
            assert.deepEqual(bucket.counts(),[1,1,1]);
        } else {
            const code=loss==='different'?'OBJECT_CONFLICT':loss==='timeout'?'STORAGE_TIMEOUT':'PUT_UNKNOWN';
            await assert.rejects(result,{code});
            await assert.rejects(fs.stat(file),{code:'ENOENT'});
            assert.deepEqual(bucket.counts(),[1,loss==='timeout'?0:1,0]);
        }
    });
}

for (const mode of ['stop','inline'] as const) {
    test(`T08: one failed image under ${mode}; no partial delivery or second model request`,async t=>{
        const {scope,bucket,service}=await fixture(t);
        const signed=gate();
        bucket.hook=async (phase,key)=>{
            if (phase!=='sign') return;
            if (key===objectKey(scope,second)) {await signed.wait;throw new CloudError('SIGN_FAILED');}
            signed.release();
        };
        const sent:unknown[]=[];
        const dispatch=async()=>{
            const prepared=await service.prepare(mode==='inline'?inline(scope):scope,pair,live);
            await prepared.assertReady();sent.push(prepared.body);
            assert.equal(prepared.mode,'inline');
            assert.equal(prepared.reason,'SIGN_FAILED');
        };
        if (mode==='stop') await assert.rejects(dispatch(),{code:'SIGN_FAILED'});
        else {await dispatch();assert.ok(sent[0]===pair);}
        assert.equal(sent.length,mode==='inline'?1:0);
        assert.equal(bucket.puts,2);
        assert.equal(bucket.signs,2);
        assert.ok(JSON.stringify(pair.parsedBody)===pair.rawBody);
    });
}

for (const phase of ['put','sign'] as const) {
    test(`T09: all subscribers cancel during ${phase}; a late completion cannot escape its lease`,async t=>{
        const {scope,bucket,service,index,file}=await fixture(t);
        const entered=gate(),finish=gate();
        let underlying!:AbortSignal;
        bucket.hook=async (op,_key,signal)=>{
            if (op!==phase) return;
            underlying=signal;entered.release();await finish.wait;
        };
        const callers=[new AbortController(),new AbortController()];
        const tasks=callers.map(c=>assert.rejects(service.prepare(inline(scope),one,c.signal),{code:'CLIENT_ABORTED'}));
        await entered.wait;
        callers[0].abort();await tasks[0];const firstAborted=underlying.aborted;
        callers[1].abort();await tasks[1];const lastAborted=underlying.aborted;
        const dir=join(scope.root,'.LLSOAI','cloud-storage');
        const locked=(await fs.readdir(dir)).some(s=>s.startsWith('object-'));
        let drained=false;
        const drain=service.dispose().then(()=>{drained=true;});
        await new Promise<void>(done=>setImmediate(done));
        const premature=drained;
        finish.release();await drain;
        assert.equal(firstAborted,false);assert.equal(lastAborted,true);
        assert.ok(locked && !premature);
        assert.equal((await fs.readdir(dir)).some(s=>s.endsWith('.lock')),false);
        if (phase==='put') await assert.rejects(fs.stat(file),{code:'ENOENT'});
        else assert.equal((await index()).length,1);
        await assert.rejects(service.prepare(scope,one,live),{code:'CLIENT_ABORTED'});
        assert.equal(bucket.active,0);
    });
}

for (const reason of ['revoke','disconnect','expire','shutdown'] as const) {
    test(`T09: ${reason} while waiting for archive prevents the model send`,async t=>{
        const {scope,service,bucket,clock}=await fixture(t);
        const paused=gate(),resume=gate(),caller=new AbortController();
        let valid=true,sends=0;
        const dispatch=async()=>{
            const prepared=await service.prepare({...inline(scope),assertCurrent:async()=>{
                if (!valid) throw new CloudError('GRANT_REVOKED');
            }},one,caller.signal);
            await prepared.assertReady();
            paused.release();await resume.wait;
            await prepared.assertReady();sends++;
        };
        const failure=assert.rejects(dispatch(),{code:reason==='expire'?'LINK_TOO_CLOSE_TO_EXPIRY':
            reason==='revoke'?'SCOPE_CHANGED':'CLIENT_ABORTED'});
        await paused.wait;
        if (reason==='revoke') valid=false;
        if (reason==='disconnect') caller.abort();
        if (reason==='expire') clock.advance(3300000);
        if (reason==='shutdown') await service.dispose();
        resume.release();await failure;
        assert.equal(sends,0);
        assert.deepEqual(bucket.counts(),[1,0,1]);
    });
}

for (const reason of ['profile','root'] as const) {
    test(`T09: ${reason} invalidation detaches only affected callers, never publishes the late result`,async t=>{
        const {scope,service,bucket,file}=await fixture(t);
        const root=join(scope.root,'sibling'),id=randomUUID(),targetFingerprint=digest([id]);
        await fs.mkdir(root);
        const other={...scope,root,workspaceId:randomUUID(),storageId:id,targetFingerprint,
            profile:{...scope.profile,id,targetFingerprint}};
        const ready=await service.prepare(other,one,live);
        const entered=gate(),resume=gate();let producer!:AbortSignal;
        bucket.hook=async (phase,_key,signal)=>{
            if (phase==='put') {producer=signal;entered.release();await resume.wait;}
        };
        const pending=assert.rejects(service.prepare(inline(scope),one,live),{code:'SCOPE_CHANGED'});
        await entered.wait;
        if (reason==='root') service.invalidateRoot(scope.root);
        else service.invalidateProfile(scope.storageId);
        const aborted=producer.aborted;
        resume.release();await pending;await ready.assertReady();
        await service.prepare(other,one,live);
        await service.dispose();
        assert.ok(aborted);
        assert.deepEqual(bucket.counts(),[2,0,1]);
        await assert.rejects(fs.stat(file),{code:'ENOENT'});
    });
}

function group(start:number,count:number) {
    const {PNG}=require('pngjs');
    return request(...Array.from({length:count},(_,i)=>{
        const png=new PNG({width:1,height:1});
        png.data.set([start+i,55,77,255]);
        return PNG.sync.write(png).toString('base64');
    }));
}

for (const batches of [1,3]) {
    test(`T03/T09: ${batches} concurrent batches use at most 3 workers each and 6 host permits`,{timeout:20000},async t=>{
        const {scope,bucket,service}=await fixture(t);
        const limit=batches===1?3:6,full=gate(),release=gate();
        bucket.hook=async phase=>{
            if (phase!=='put') return;
            if (bucket.active===limit) full.release();
            await release.wait;
        };
        const requests=Array.from({length:batches},(_,i)=>service.prepare(scope,group(10*i,5),live));
        await full.wait;
        const queued=new AbortController();
        if (batches===3) {
            const waiting=service.prepare(inline(scope),one,queued.signal);
            await new Promise<void>(done=>setImmediate(done));
            queued.abort();
            await assert.rejects(waiting,{code:'CLIENT_ABORTED'});
        }
        release.release();
        const all=await Promise.all(requests);
        assert.ok(all.every(p=>p.mode==='url' && p.uniqueCount===5));
        assert.equal(bucket.peak,limit);
        assert.deepEqual(bucket.counts(),[5*batches,0,5*batches]);
    });
}

test('T09: a batch running out of time during an uncertain PUT may not spend a new budget on HEAD',async t=>{
    const {scope,service,clock,bucket}=await fixture(t);
    bucket.hook=async phase=>{if (phase==='put') clock.advance(30000);};
    bucket.loseWrite='after';
    const result=await service.prepare(inline(scope),one,live);
    assert.equal(result.mode,'inline');assert.equal(result.reason,'STORAGE_TIMEOUT');
    assert.ok(result.body===one);
    await result.assertReady();await service.dispose();
    assert.deepEqual(bucket.counts(),[1,0,0]);
});

test('T09: a later subscriber retains its own budget when the leader expires',async t=>{
    const {scope,service,bucket,clock}=await fixture(t);
    const processing=gate(),resume=gate();let producer!:AbortSignal;
    bucket.hook=async (phase,_key,signal)=>{
        if (phase==='put') {producer=signal;processing.release();await resume.wait;}
    };
    const expired=assert.rejects(service.prepare(scope,one,live),{code:'STORAGE_TIMEOUT'});
    await processing.wait;
    clock.advance(25000);
    const other=service.prepare(scope,one,live);
    await new Promise<void>(done=>setImmediate(done));
    clock.advance(5000);resume.release();
    await expired;await (await other).assertReady();
    assert.equal(producer.aborted,false);
    assert.deepEqual(bucket.counts(),[1,0,1]);
});

test('T09: wall timer stops a stalled operation; no producer lock leaks after draining', {timeout:15000},async t=>{
    const {scope,bucket,open}=await fixture(t);
    const service=open(1500);
    let stopped=false;
    bucket.hook=async (phase,_key,signal)=>{
        if (phase==='put') await new Promise<void>(resolve=>signal.addEventListener('abort',()=>{
            stopped=true;setImmediate(resolve);
        },{once:true}));
    };
    await assert.rejects(service.prepare(scope,one,live),{code:'STORAGE_TIMEOUT'});
    await service.dispose();
    assert.equal(stopped,true);
    assert.deepEqual(await fs.readdir(join(scope.root,'.LLSOAI','cloud-storage')),[]);
    assert.deepEqual(bucket.counts(),[1,0,0]);
});

test('T05: a sibling crosses the refresh margin while signing; refresh the earlier link only once',async t=>{
    const {scope,bucket,service,clock}=await fixture(t);
    await service.prepare(scope,one,live);
    clock.advance(3299000);
    bucket.hook=async (phase,key)=>{if (phase==='sign' && key===objectKey(scope,second)) clock.advance(1000);};
    const prepared=await service.prepare(scope,pair,live);
    await prepared.assertReady();
    assert.deepEqual(bucket.counts(),[2,1,3]);
    assert.ok(!prepared.body.rawBody.includes('sample=1'));
});

test('T17: twenty cache hits read no credentials, make no storage calls and keep both occurrences',async t=>{
    const {scope,service,bucket,clock}=await fixture(t);
    let lookups=0;
    const current={...scope,credentials:async()=>{lookups++;return creds;}};
    const repeated=request(a,a);
    const initial=await service.prepare(current,repeated,live);
    for (let i=0;i<20;i++) {
        clock.advance(60000);
        const hit=await service.prepare(current,repeated,live);
        assert.equal(hit.mode,'url');assert.equal(hit.imageCount,2);assert.equal(hit.uniqueCount,1);
        assert.ok(hit.body.rawBody===initial.body.rawBody);
        assert.equal(hit.body.rawBody.includes(a),false);
    }
    assert.deepEqual(bucket.counts(),[1,0,1]);
    assert.equal(lookups,1);
});
