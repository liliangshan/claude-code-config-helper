/** @file Real provider drivers, synthetic credentials, offline transports only. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { CloudError } from '../errors';
import { mkdtemp, rm, readdir, realpath, readFile } from 'node:fs/promises';
import { CloudImageService } from '../service';
import type { CloudRequestScope } from '../types';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Socket } from 'node:net';
import { connection } from '../config';
import { createObjectStorage } from '../providers/factory';
import { verifyObject } from '../providers/storage';
import { archivedAddress, imageSecrets, redactCloudText } from '../redaction';
import { testStorageConnection } from '../connectionTest';
import type { CloudCredentials, StorageKind } from '../types';
import type { ProviderOptions, Upload } from '../providers/contracts';
import { OfflineBucket, reply } from './offlineBucket';
import { expectedImages } from './imageFixture';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({values:{}});
const {CloudConfigStore} = require('../configStore') as typeof import('../configStore');

// Defense in depth: a driver accidentally ignoring the injected transport must not reach a network.
let attempts = 0;
test.before(() => {
    test.mock.method(Socket.prototype, 'connect', () => { attempts++; throw Error('offline only'); });
});
test.after(() => { test.mock.restoreAll(); assert.equal(attempts,0); });

const profiles: Record<StorageKind, { region:string; bucket:string; host:string; endpoint?:string; addressingStyle?:string }> = {
    'aws-s3': {region:'us-east-1',bucket:'fixture-images',host:'fixture-images.s3.us-east-1.amazonaws.com'},
    's3-compatible': {region:'auto',bucket:'fixture-images',endpoint:'https://objects.invalid:9443',
        addressingStyle:'path-style',host:'objects.invalid:9443'},
    'tencent-cos': {region:'ap-guangzhou',bucket:'fixture-1250000000',host:'fixture-1250000000.cos.ap-guangzhou.myqcloud.com'},
    'aliyun-oss': {region:'oss-cn-hangzhou',bucket:'fixture-images',host:'fixture-images.oss-cn-hangzhou.aliyuncs.com'}
};
const key='llsoai/images/fixture/one.png';
const alive=new AbortController().signal;
const secret:CloudCredentials={mode:'temporary',accessKeyId:'offlineId',secretAccessKey:'syntheticOfflineOnly',
    sessionToken:'fixture+slash/equals=',expiresAtMs:Date.now()+7200000};
const input=(name=key, bytes=Buffer.from(expectedImages[0],'base64')):Upload=>({key:name,bytes,mime:'image/png',
    md5:createHash('md5').update(bytes).digest('hex'),sha256:createHash('sha256').update(bytes).digest('hex'),uploadId:randomUUID()});
function profile(kind: StorageKind) { return connection({...profiles[kind],kind,name:'fixture'}); }
function fixture(t:TestContext,kind:StorageKind,options:ProviderOptions={},credential:CloudCredentials=secret) {
    const bucket=new OfflineBucket(kind);
    const client=createObjectStorage(profile(kind),credential,{transport:bucket.transport,...options});
    t.after(()=>client.dispose());
    return {bucket,client};
}

async function saved(t:TestContext,kind:StorageKind) {
    const root=await mkdtemp(join(tmpdir(),'d04-probe-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const vault=new Map<string,string>();
    let reads=0;
    const store=new CloudConfigStore(root,{
        async get(ref){reads++;return vault.get(ref);},
        async store(ref,text){vault.set(ref,text);},
        async delete(ref){vault.delete(ref);}
    });
    const {id}=await store.save(0,undefined,profile(kind),{action:'replace',credentials:secret});
    const bucket=new OfflineBucket(kind);
    const options={signal:alive,current:()=>true,transport:bucket.transport};
    return {root,store,id,bucket,options,reads:()=>reads};
}

for (const kind of Object.keys(profiles) as StorageKind[]) {
    test(`T14 ${kind}: actual SDK output loses every grant component outside the wire`,async t=>{
        const {client}=fixture(t,kind);
        const signed=await client.signRead(key,600,alive);
        const target=new URL(signed.url);
        const values=imageSecrets({messages:[{content:[{type:'image',source:{type:'url',url:signed.url}}]}]});
        assert.ok(values.includes(secret.accessKeyId) && values.includes(secret.sessionToken));
        assert.ok(archivedAddress(signed.url)===target.origin+target.pathname);
        for (const text of [signed.url,encodeURIComponent(signed.url),JSON.stringify(signed.url).replace(/\//g,'\\/')]) {
            const safe=redactCloudText(text);
            assert.ok(!safe.includes('?') && !safe.includes(secret.accessKeyId) && !safe.includes('fixture+slash'));
        }
    });

    test(`D04 ${kind}: conditional PUT, exact metadata, same bytes reuse, no overwrites, signed GET`,async t=>{
        const {client,bucket}=fixture(t,kind);
        const original=input();
        assert.deepEqual(await client.inspect(key,alive),{state:'missing'});
        assert.equal(await client.putIfAbsent(original,alive),'created');
        const stored=verifyObject(await client.inspect(key,alive),original,original.uploadId);
        assert.equal(stored.versionId,'version-one');
        assert.equal(stored.etag,'"fixture-etag"');
        assert.equal(stored.lastModifiedMs,Date.UTC(2026,11,14,10));
        assert.equal(await client.putIfAbsent(input(),alive),'exists');
        await assert.rejects(client.putIfAbsent(input(key,Buffer.from(expectedImages[1],'base64')),alive),{code:'OBJECT_CONFLICT'});
        assert.equal(bucket.objects.size,1);
        assert.ok([...bucket.objects.values()][0].bytes.equals(original.bytes));
        assert.deepEqual(bucket.calls.map(r=>r.method),['HEAD','PUT','HEAD','HEAD','PUT','HEAD','PUT','HEAD']);
        const first=bucket.calls[1];
        const host=profiles[kind].host;
        const path=kind==='s3-compatible'?'/fixture-images/'+key:'/'+key;
        for (const call of bucket.calls) {
            assert.equal(call.url.host,host);assert.equal(call.url.pathname,path);assert.equal(call.url.protocol,'https:');
            assert.ok(call.headers.authorization?.length>20);
            assert.ok(call.headers[bucket.prefix+'security-token']===secret.sessionToken);
        }
        assert.equal(first.headers['content-md5'],Buffer.from(original.md5,'hex').toString('base64'));
        assert.equal(first.headers[bucket.prefix+'meta-llsoai-upload-id'],original.uploadId);
        assert.equal(first.headers[bucket.prefix+'meta-llsoai-sha256'],original.sha256);
        assert.equal(first.headers['content-type'],'image/png');
        assert.equal(Number(first.headers['content-length']),original.bytes.length);
        const previous=bucket.calls.length;
        const signed=await client.signRead(key,600,alive);
        const url=new URL(signed.url);
        assert.equal(url.host,host);assert.equal(url.pathname,path);assert.equal(url.protocol,'https:');
        assert.equal(signed.expiresAtMs-signed.issuedAtMs,600000);
        assert.ok(Math.abs(Date.now()-signed.issuedAtMs)<5000);
        assert.ok(!signed.url.includes(secret.secretAccessKey));
        const signature=kind==='tencent-cos'?'q-signature':kind==='aliyun-oss'?'x-oss-signature':'X-Amz-Signature';
        assert.ok(url.searchParams.get(signature));
        assert.equal(bucket.calls.length,previous,'signing must be local');
    });

    test(`T07 ${kind}: after a committed PUT loses its reply, HEAD once, reuse and recover across restart`,async t=>{
        const root=await realpath(await mkdtemp(join(tmpdir(),'cloud-recovery-')));
        const id=randomUUID(),targetFingerprint=createHash('sha256').update(id).digest('hex');
        const bucket=new OfflineBucket(kind);
        const scope:CloudRequestScope={root,storageId:id,workspaceId:randomUUID(),targetFingerprint,
            grantRevision:1,cleanupRevision:1,cleanupEnabled:false,retentionDays:7,
            profile:{...profile(kind),id,revision:1,targetFingerprint,credentialRevision:1,onFailure:'stop'},
            model:{providerId:'fixture',apiType:'anthropic',modelId:'vision',baseUrl:'https://model.invalid',updatedAt:1},
            credentials:async()=>secret,assertCurrent:async()=>{}};
        const open=()=>new CloudImageService({createStorage:(p,s,options)=>createObjectStorage(p,s,{
            ...options,transport:async (request,signal)=>{
                const answer=await bucket.transport(request,signal);
                if (request.method==='PUT' && bucket.calls.length===1) throw new Error('offline-lost-reply');
                return answer;
            }
        })});
        const parsedBody={messages:[{role:'user',content:[{type:'image',source:{type:'base64',
            media_type:'image/png',data:expectedImages[0]}}]}]};
        const body={parsedBody,rawBody:JSON.stringify(parsedBody)};
        const service=open(),restarted=open();
        t.after(async()=>{await service.dispose();await restarted.dispose();await rm(root,{recursive:true,force:true});});
        const methods=()=>bucket.calls.map(c=>c.method);
        const prepared=await service.prepare(scope,body,alive);
        assert.equal(prepared.mode,'url');await prepared.assertReady();
        const disk=await readFile(join(root,'.LLSOAI','cloud-storage','images.json'),'utf8');
        const markers=imageSecrets(prepared.body.parsedBody);
        assert.ok(markers.includes(secret.sessionToken));
        assert.ok([...markers,secret.secretAccessKey,'https://',expectedImages[0]].every(v=>!disk.includes(v) && !disk.includes(encodeURIComponent(v))));
        await service.prepare(scope,body,alive);
        assert.deepEqual(methods(),['PUT','HEAD']);
        await service.dispose();
        await restarted.prepare(scope,body,alive);
        assert.deepEqual(methods(),['PUT','HEAD','HEAD']);
        // With no local row, the adapter must validate the conditional collision, not overwrite it.
        await rm(join(root,'.LLSOAI','cloud-storage','images.json'));
        await restarted.prepare(scope,body,alive);
        assert.deepEqual(methods(),['PUT','HEAD','HEAD','PUT','HEAD']);
        assert.equal(bucket.objects.size,1);
        assert.ok([...bucket.objects.values()][0].bytes.equals(input().bytes));
    });

    test(`D04 ${kind}: explicit isolated probe verifies the first object, signed bytes and anonymous denial`, async t=>{
        const {root,store,id,bucket,options,reads}=await saved(t,kind);
        await assert.rejects(testStorageConnection(store,1,id,{...options,current:()=>false}),{code:'CLIENT_ABORTED'});
        assert.equal(reads(),0);assert.equal(bucket.calls.length,0);
        await testStorageConnection(store,1,id,options);
        const state=await store.list();
        assert.equal(state.revision,2);assert.equal(state.profiles[0].tested,true);
        assert.equal(state.grant,undefined);assert.equal(reads(),1);
        assert.deepEqual(await readdir(root),['cloud-storage']);
        assert.deepEqual(bucket.calls.map(r=>r.method),['PUT','HEAD','PUT','HEAD','GET','GET']);
        const [first,,second,,anonymous,download]=bucket.calls;
        assert.equal(state.profiles[0].publicRead,false);
        assert.ok(first.url.pathname.includes('/_probe/'));
        assert.ok(bucket.calls.every(r=>r.url.pathname===first.url.pathname));
        assert.ok(!first.body!.equals(second.body!));
        assert.ok(first.body!.equals([...bucket.objects.values()][0].bytes));
        assert.ok(download.url.search && !anonymous.url.search);
        assert.equal(Object.keys(download.headers).length+Object.keys(anonymous.headers).length,0);
        assert.equal(bucket.objects.size,1);
    });

    test(`D04 ${kind}: exact anonymous bytes pass without signing and the verified access survives a saved edit`,async t=>{
        const {store,id,bucket,options}=await saved(t,kind);
        bucket.anonymousStatus=200;
        const result=await testStorageConnection(store,1,id,options);
        assert.ok(result.publicRead);
        assert.equal(result.versioned,kind!=='s3-compatible');
        assert.deepEqual(bucket.calls.map(c=>c.method),['PUT','HEAD','PUT','HEAD','GET']);
        const get=bucket.calls.at(-1)!;
        assert.ok(!get.url.search && !get.url.hash && !Object.keys(get.headers).length);
        const checked=(await store.list()).profiles[0];
        assert.ok(checked.publicRead && checked.tested);
        const kept=await store.save(2,id,{...checked,name:'Renamed'},{action:'keep'});
        assert.ok(kept.publicRead && kept.tested);
        const changed=await store.save(3,id,{...kept,prefix:'changed/'},{action:'keep'});
        assert.ok(!changed.publicRead && !changed.tested);
    });

    test(`D04 ${kind}: overwritten, inconclusive, corrupted or unverified objects fail the probe`,async t=>{
        const {store,id,bucket,options}=await saved(t,kind);
        for (const [patch,code] of [
            [{anonymousStatus:200,wrongBytes:true},'PROBE_FAILED'],[{anonymousStatus:404},'PROBE_FAILED'],
            [{wrongBytes:true},'PROBE_FAILED'],[{ignoreCondition:true},'UNSUPPORTED_TARGET'],
            [{metadataMismatch:true},'OBJECT_CONFLICT']
        ] as const) {
            Object.assign(bucket,{wrongBytes:false,anonymousStatus:403,metadataMismatch:false,ignoreCondition:false},patch);
            await assert.rejects(testStorageConnection(store,1,id,options),{code});
            assert.equal((await store.list()).profiles[0].tested,false);
        }
        assert.equal(bucket.objects.size,5,'fresh random key for every probe');
    });

    test(`D04 ${kind}: changing the connection during a probe discards its result and stops subsequent requests`,async t=>{
        const {store,id,bucket,options}=await saved(t,kind);
        await assert.rejects(testStorageConnection(store,1,id,{...options,transport:async(req,signal)=>{
            const response=await bucket.transport(req,signal);
            await store.save(1,id,{...profile(kind),prefix:'replacement/'},{action:'keep'});
            return response;
        }}),{code:'CONFIG_CONFLICT'});
        const snapshot=await store.list();
        assert.deepEqual(bucket.calls.map(c=>c.method),['PUT']);
        assert.equal(snapshot.revision,2);
        assert.equal(snapshot.profiles[0].prefix,'replacement/');
        assert.equal(snapshot.profiles[0].tested,false);
    });

    test(`D04 ${kind}: cancelled probe never commits success or starts the signed GET`,async t=>{
        const {store,id,bucket,options}=await saved(t,kind);
        const cancel=new AbortController();
        await assert.rejects(testStorageConnection(store,1,id,{...options,signal:cancel.signal,transport:async(req,signal)=>{
            const response=await bucket.transport(req,signal);
            if (req.method==='GET') cancel.abort();
            return response;
        }}),{code:'CLIENT_ABORTED'});
        assert.deepEqual(bucket.calls.map(c=>c.method),['PUT','HEAD','PUT','HEAD','GET']);
        assert.equal((await store.list()).profiles[0].tested,false);
    });

    test(`D04 ${kind}: unsafe re-test invalidates earlier verification and grants, never re-enables them`,async t=>{
        const {store,id,bucket,options}=await saved(t,kind);
        const rootKey='a'.repeat(64);
        await testStorageConnection(store,1,id,options);
        await store.setUrlFetch(2,true,()=>true,id);
        const authorized=await store.list(rootKey);
        assert.ok(authorized.grant && authorized.profiles[0].tested);
        bucket.anonymousStatus=200;bucket.wrongBytes=true;
        await assert.rejects(testStorageConnection(store,authorized.revision,id,options),{code:'PROBE_FAILED'});
        const invalid=await store.list(rootKey);
        assert.equal(invalid.profiles[0].tested,false);
        assert.equal(invalid.grant,undefined);
        assert.equal(await store.capture(rootKey),undefined);
        bucket.anonymousStatus=403;bucket.wrongBytes=false;
        await testStorageConnection(store,invalid.revision,id,options);
        const fresh=await store.list(rootKey);
        assert.equal(fresh.profiles[0].tested,true);
        assert.equal(fresh.grant,undefined,'re-testing is not workspace authorization');
    });

    test(`D04 ${kind}: fail closed on ambiguous errors, mismatched metadata, invalid keys and write uncertainty`,async t=>{
        const {client,bucket}=fixture(t,kind);
        for (const name of ['outside/file.png',key+'/../other',key+'?other',key+'#x',key+'%2fother']) {
            await assert.rejects(client.signRead(name,600,alive),{code:'UNSUPPORTED_TARGET'});
            await assert.rejects(client.inspect(name,alive),{code:'UNSUPPORTED_TARGET'});
        }
        await assert.rejects(client.putIfAbsent({...input(),md5:'0'.repeat(32)},alive),{code:'OBJECT_CONFLICT'});
        assert.equal(bucket.calls.length,0);
        const upload=input();
        await client.putIfAbsent(upload,alive);
        const stored=[...bucket.objects.values()][0];
        for (const [field,value] of [['content-length','1'],['content-type','image/jpeg'],[bucket.prefix+'meta-llsoai-sha256','0'.repeat(64)]]) {
            const old=stored.headers[field];stored.headers[field]=value;
            await assert.rejects(client.putIfAbsent(upload,alive),{code:'OBJECT_CONFLICT'});
            stored.headers[field]=old;
        }
        for (const [status,serviceCode,code] of [
            [403,'AccessDenied','ACCESS_DENIED'],[403,'ExpiredToken','CREDENTIAL_EXPIRED'],
            [403,'InvalidAccessKeyId','INVALID_CREDENTIALS'],[403,'SignatureDoesNotMatch','INVALID_CREDENTIALS'],
            [400,'InvalidRegion','REGION_MISMATCH'],[301,'PermanentRedirect','REGION_MISMATCH'],
            [404,'NoSuchBucket','BUCKET_NOT_FOUND'],[404,undefined,'STORAGE_UNAVAILABLE'],
            [301,undefined,'UNSUPPORTED_TARGET'],[503,'ServiceUnavailable','STORAGE_UNAVAILABLE']
        ] as const) {
            let calls=0;
            const f=fixture(t,kind,{transport:async()=>{calls++;return reply(status,serviceCode);}});
            await assert.rejects(f.client.inspect(key,alive),{code});assert.equal(calls,1);
        }
        for (const [status,expected] of [[409,'OBJECT_CONFLICT'],[412,'OBJECT_CONFLICT'],[503,'PUT_UNKNOWN']] as const) {
            let calls=0;
            const f=fixture(t,kind,{transport:async()=>{calls++;return reply(status,'Other');}});
            await assert.rejects(f.client.putIfAbsent(upload,alive),{code:expected});assert.equal(calls,1);
        }
        const uncertain=fixture(t,kind,{transport:async()=>{throw Error('synthetic internal detail');}});
        await assert.rejects(uncertain.client.putIfAbsent(upload,alive),{code:'PUT_UNKNOWN',message:'PUT_UNKNOWN'});
    });

    test(`T07 ${kind}: distinguish timeouts on the wire from an already attempted HEAD`,{timeout:15000},async t=>{
        for (const phase of ['PUT','HEAD'] as const) {
            const bucket=new OfflineBucket(kind);
            const {client}=fixture(t,kind,{timeoutMs:600,transport:async (request,signal)=>{
                const response=await bucket.transport(request,signal);
                if (request.method===phase) {
                    await new Promise<void>(resolve=>signal.addEventListener('abort',()=>setImmediate(resolve),{once:true}));
                    throw Error('late');
                }
                return response;
            }});
            await assert.rejects(client.putIfAbsent(input(),alive),{code:phase==='PUT'?'PUT_UNKNOWN':'STORAGE_TIMEOUT'});
            assert.deepEqual(bucket.calls.map(call=>call.method),phase==='PUT'?['PUT']:['PUT','HEAD']);
        }
    });

    test(`D04 ${kind}: cancellation and disposal drain the underlying operation; do not retry`,{timeout:10000},async t=>{
        for (const phase of ['HEAD','PUT','dispose','timeout'] as const) {
            const controller=new AbortController();
            let entered!:()=>void, calls=0, drained=false;
            const started=new Promise<void>(resolve=>{entered=resolve;});
            const {client}=fixture(t,kind,{timeoutMs:phase==='timeout'?150:3000,transport:async(_request,signal)=>{
                calls++;entered();
                await new Promise<void>(resolve=>signal.addEventListener('abort',()=>setImmediate(resolve),{once:true}));
                drained=true;
                throw Error('private transport detail');
            }});
            const operation=phase==='PUT'?client.putIfAbsent(input(),controller.signal):client.inspect(key,controller.signal);
            const done=assert.rejects(operation,{code:phase==='timeout'?'STORAGE_TIMEOUT':'CLIENT_ABORTED'});
            await started;
            if (phase==='dispose') client.dispose(); else if (phase!=='timeout') controller.abort();
            await done;
            assert.ok(drained);assert.equal(calls,1);
            controller.abort();
            await assert.rejects(client.signRead(key,600,controller.signal),{code:'CLIENT_ABORTED'});
        }
    });

    test(`D04 ${kind}: explicit long-lived credentials, temporary lifetime and revocation`,async t=>{
        const long=fixture(t,kind,{}, {mode:'long-term',accessKeyId:'syntheticId',secretAccessKey:'syntheticSecret'});
        const link=await long.client.signRead(key,600,alive);
        assert.ok(!/security-token/i.test(link.url));
        for(const seconds of [0,300,3601,Infinity,600.5]) await assert.rejects(long.client.signRead(key,seconds,alive),{code:'SIGN_FAILED'});
        const short=fixture(t,kind,{}, {...secret,expiresAtMs:Date.now()+240000});
        await assert.rejects(short.client.signRead(key,600,alive),{code:'CREDENTIAL_EXPIRED'});
        const expiresAtMs=Date.now()+500000;
        const near=fixture(t,kind,{}, {...secret,expiresAtMs});
        const signed=await near.client.signRead(key,600,alive);
        assert.ok(signed.expiresAtMs<=expiresAtMs-60000 && signed.expiresAtMs>Date.now()+300000);
        let current=true;
        const revoked=fixture(t,kind,{assertCurrent:async()=>{if(!current) throw new CloudError('SCOPE_CHANGED');}});
        current=false;
        await assert.rejects(revoked.client.putIfAbsent(input(),alive),{code:'SCOPE_CHANGED'});
        assert.equal(revoked.bucket.calls.length,0);
    });
}
