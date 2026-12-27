/** D01: real SDK requests and synthetic file bytes. No configuration, bucket or network access. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import dns from 'node:dns';
import { Socket } from 'node:net';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPublicImageAddress, readClipboardImage } from '../../chatRuntime/clipboardImages';
import { CloudImageService } from '../service';
import { pixel } from './imageFixture';
import { RESPONSE_LIMIT } from '../providers/transport';
import { test, type TestContext } from 'node:test';
import { connection } from '../config';
import type { CloudCredentials, Connection } from '../types';
import type { Driver, SignedRead, Upload } from '../providers/contracts';
import { createClient } from '../providers/factory';
import { createFileStorage, fileTargetProbe, type FileStorageOptions } from '../providers/fileStorage';
import { fileExtensions, filePolicyRevision, filePrefix, type FileGrant } from '../types';
import { fileHeaders, newFileObject } from '../../fileAssistant/fileObject';
import { probePair } from '../../fileAssistant/probeSamples';
import { CloudError } from '../errors';
import { StorageClient, verifyObject } from '../providers/storage';
import { OfflineBucket, reply } from './offlineBucket';
import { HttpToolHost, type HttpFetchResponse } from '../../httpTools/httpHost';
import { publicProse } from '../../remoteWorkspace/publicProse';
import { splitProse } from '../../remoteWorkspace/splitProse';
import { safeMailReply } from '../../remoteWorkspace/mailReply';
import { safeToolResult } from '../../remoteWorkspace/toolResult';
import { cleanResponseJson, unsafeResponseHeader } from '../../relay/cloudEcho';
import { archivedAddress, redactCloudText } from '../redaction';

// Load the SDKs only after installing the guards. Even a swallowed network error fails the suite.
let attempts = 0;
test.before(() => {
    const denied = (): never => { attempts++; throw Error('offline contract only'); };
    test.mock.method(Socket.prototype, 'connect', denied);
    test.mock.method(dns, 'lookup', denied);
    test.mock.method(dns.promises, 'lookup', denied);
    test.mock.method(globalThis, 'fetch', denied);
});
test.after(() => { test.mock.restoreAll(); assert.equal(attempts, 0); });

const compatible = {kind:'s3-compatible', region:'auto', endpoint:'https://objects.invalid:9443'} as const;
const targets = [
    {kind:'tencent-cos', region:'ap-guangzhou', bucket:'sample-1250000000', host:'sample-1250000000.cos.ap-guangzhou.myqcloud.com'},
    {kind:'aliyun-oss', region:'oss-cn-hangzhou', host:'sample-files.oss-cn-hangzhou.aliyuncs.com'},
    {kind:'aws-s3', region:'us-east-1', host:'sample-files.s3.us-east-1.amazonaws.com'},
    {...compatible, addressingStyle:'path-style', host:'objects.invalid:9443'},
    {...compatible, addressingStyle:'virtual-hosted', host:'sample-files.objects.invalid:9443'}
] as const;

function driver(profile: Connection, secret: CloudCredentials): Driver {
    switch (profile.kind) {
        case 'tencent-cos': return (require('../providers/cos') as typeof import('../providers/cos')).cosDriver(profile,secret);
        case 'aliyun-oss': return (require('../providers/oss') as typeof import('../providers/oss')).ossDriver(profile,secret);
        default: return (require('../providers/s3') as typeof import('../providers/s3')).s3Driver(profile,secret);
    }
}

/** A blank one-page PDF with a binary comment and a real cross-reference table. */
function pdf(): Buffer {
    let body = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
    const entries = ['0000000000 65535 f '];
    for (const object of ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << >> >>']) {
        const offset = body.length;
        body += `${entries.length} 0 obj\n${object}\nendobj\n`;
        entries.push(`${String(offset).padStart(10,'0')} 00000 n `);
    }
    return Buffer.from(`${body}xref\n0 4\n${entries.join('\n')}\ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`, 'latin1');
}

const samples = [
    {ext:'txt', mime:'text/plain', bytes:Buffer.from('Offline · 字节回读\r\n')},
    {ext:'pdf', mime:'application/pdf', bytes:pdf()}
] as const;

/** Only the test adapter crosses the image-only TypeScript boundary to exercise its runtime guard. */
function sampleUpload(key: string, mime: string, bytes: Buffer): Upload {
    return {key, bytes, mime: mime as Upload['mime'], uploadId:randomUUID(),
        sha256:createHash('sha256').update(bytes).digest('hex'), md5:createHash('md5').update(bytes).digest('hex')};
}

/** Model exact grants, not vendor cryptography. A query string alone is never an accepted grant.
 * Preserve headers from the stored object, not from the expected test sample. */
function offlineReader(bucket: OfflineBucket, grant: SignedRead, direct: string) {
    let now = grant.issuedAtMs;
    const reader = new HttpToolHost({isTrusted:()=>true, fetch:async (address, init) => {
        const url = new URL(String(address));
        if (init?.method !== 'GET' || init.credentials !== 'omit' || init.redirect !== 'manual' || !init.signal) {
            throw Error('unexpected download options');
        }
        new Headers(init.headers).forEach(() => { throw Error('download must not forward headers'); });
        if (url.search && (url.href !== grant.url || now < grant.issuedAtMs || now >= grant.expiresAtMs)) {
            return new Response(null, {status:403});
        }
        if (url.origin + url.pathname !== direct) return new Response(null, {status:404});
        const result = await bucket.transport({url, method:'GET', headers:{}}, init.signal);
        const headers = result.status === 200 ? bucket.objects.get(url.pathname)?.headers : undefined;
        return new Response(new Uint8Array(result.body), {status:result.status, headers});
    }});
    return {
        setTime(ms: number) { now = ms; },
        async get(url: string): Promise<HttpFetchResponse> {
            const response = await reader.execute('http_fetch', {url});
            assert.ok(!response.isError && typeof response.content[0].text === 'string', 'unexpected HTTP tool error');
            return JSON.parse(response.content[0].text);
        },
        dispose: () => reader.dispose()
    };
}

function checkRead(response: HttpFetchResponse, file: Upload) {
    assert.equal(response.status, 200);
    assert.ok(response.ok && !response.truncated && !response.redirectFollowed);
    assert.equal(response.headers['content-type'], file.mime);
    assert.equal(response.headers['content-length'], String(file.bytes.length));
    assert.equal(response.bytes, file.bytes.length);
    assert.equal(response.encoding, String(file.mime) === 'application/pdf' ? 'base64' : 'text');
    assert.ok(Buffer.from(response.body, response.encoding === 'base64' ? 'base64' : 'utf8').equals(file.bytes));
}

function checkRedaction(url: string, markers: string[]) {
    const args = JSON.stringify({content:[{type:'tool_use',input:{url}}]});
    const filtered = cleanResponseJson(args, {parsedBody:{messages:[]}});
    const results = [safeToolResult(url).text, publicProse(url,[]).text, splitProse(url,[]).text,
        safeMailReply(url).text, redactCloudText(encodeURIComponent(url)), archivedAddress(url), filtered];
    for (const text of results) {
        // Boolean checks avoid quoting the signed URL or credentials in a failure diff.
        assert.ok(!text.includes('?') && !text.includes(url), 'signed query escaped a projection');
        assert.ok(markers.every(value => !text.includes(value) && !text.includes(encodeURIComponent(value))),
            'a credential component escaped a projection');
    }
    assert.ok(unsafeResponseHeader('location',url,[]));
    assert.ok(!unsafeResponseHeader('content-type','application/pdf',[]));
}

/** Exercise production error mapping with fixed wire replies, without trusting XML or exposing signed URLs. */
async function checkFailures(t: TestContext, profile: Connection, secret: CloudCredentials, key: string,
    grant: SignedRead, prefix: string, signField: string, signal: AbortSignal) {
    const wire = driver(profile,secret);
    let returned = grant.url;
    const response = reply(403);
    let calls = 0;
    const client = new StorageClient(profile,secret,{...wire, sign:async()=>returned}, {
        transport:async()=>{ calls++; return response; }
    });
    t.after(()=>client.dispose());
    const reject = (code: string) => (error: Error) => error.message === code && !JSON.stringify(error).includes(grant.url);
    for (const [header,code] of [['SignatureDoesNotMatch','INVALID_CREDENTIALS'], ['ExpiredToken','CREDENTIAL_EXPIRED']]) {
        response.headers = {[prefix+'error-code']:header,location:grant.url};
        await assert.rejects(client.inspect(key,signal),reject(code));
    }
    response.status = 302;
    response.headers = {location:grant.url};
    await assert.rejects(client.inspect(key,signal),reject('UNSUPPORTED_TARGET'));
    assert.equal(calls,3,'no redirects or retries');

    // The SDK result itself can be malformed. Check the real address, token and time guards before delivery.
    for (const field of [signField,prefix+'security-token']) {
        const incomplete = new URL(grant.url);
        const name = Array.from(incomplete.searchParams.keys()).find(k=>k.toLowerCase() === field);
        assert.ok(name);
        incomplete.searchParams.delete(name);
        returned = incomplete.href;
        await assert.rejects(client.signRead(key,600,signal),reject('SIGN_FAILED'));
    }
    const other = new URL(grant.url);
    other.pathname += '.other';
    returned = other.href;
    await assert.rejects(client.signRead(key,600,signal),reject('UNSUPPORTED_TARGET'));
    returned = grant.url;
    await assert.rejects(client.signRead(key,601,signal),reject('SIGN_FAILED'));
    const clock = t.mock.method(Date,'now',()=>grant.expiresAtMs);
    try {
        await assert.rejects(client.signRead(key,600,signal),reject('SIGN_FAILED'));
        if (secret.mode === 'temporary') {
            clock.mock.mockImplementation(()=>secret.expiresAtMs);
            await assert.rejects(client.signRead(key,600,signal),reject('CREDENTIAL_EXPIRED'));
        }
    } finally { clock.mock.restore(); }
    assert.equal(calls,3,'invalid local results must not trigger any network requests');
}

for (const target of targets) for (const sample of samples) {
    const label = [target.kind, 'addressingStyle' in target ? target.addressingStyle : 'native', sample.ext].join(' / ');
    test(`D01 offline file contract: ${label}`, async t => {
        const profile = connection({name:'offline', bucket:'sample-files', prefix:'samples/', ...target});
        const [accessKeyId, secretAccessKey, sessionToken] = [randomUUID(), randomUUID(), randomUUID() + '+/='];
        const secret = {mode:'temporary', accessKeyId, secretAccessKey, sessionToken, expiresAtMs:Date.now() + 7200000} as const;
        const bucket = new OfflineBucket(profile.kind);
        const signal = new AbortController().signal;
        const client = createClient(profile,secret,{transport:bucket.transport});
        t.after(() => client.dispose());
        const wire = driver(profile,secret);
        t.after(() => wire.dispose());
        // This raw driver baseline uses a neutral test key. The image client must not even sign the reserved file namespace.
        const key = `${profile.prefix}wire-contract/scope-id/sample.${sample.ext}`;
        const reserved = `${profile.prefix}file-assistant/v1/${randomUUID()}/${randomUUID()}.${sample.ext}`;
        await assert.rejects(client.signRead(reserved,600,signal),{code:'UNSUPPORTED_TARGET'});
        await assert.rejects(client.publicUrl(reserved,signal),{code:'UNSUPPORTED_TARGET'});
        await assert.rejects(client.inspect(reserved,signal),{code:'UNSUPPORTED_TARGET'});
        const path = (profile.addressingStyle === 'path-style' ? '/sample-files/' : '/') + key;
        const file = sampleUpload(key,sample.mime,sample.bytes);
        const prefix = bucket.prefix;
        const aws = prefix === 'x-amz-';

        // The image API must still reject file MIME before any storage request, even for a valid digest.
        await assert.rejects(client.putIfAbsent(file,signal), {code:'OBJECT_CONFLICT'});
        assert.equal(bucket.calls.length,0);
        const first = await wire.request(key,file,signal,bucket.transport);
        assert.equal(first.status,200);
        const other = sampleUpload(key,sample.mime,Buffer.concat([sample.bytes,Buffer.from('\n')]));
        const duplicate = await wire.request(key,other,signal,bucket.transport);
        assert.equal(duplicate.status,aws ? 412 : 409);
        assert.ok(duplicate.body.includes(aws ? 'PreconditionFailed' : 'FileAlreadyExists'));
        assert.equal(bucket.objects.size,1);
        const head = await wire.request(key,undefined,signal,bucket.transport);
        assert.equal(head.status,200);
        assert.equal(head.body.length,0);
        assert.deepEqual(bucket.calls.map(call=>call.method), ['PUT','PUT','HEAD']);
        for (const request of bucket.calls) {
            assert.equal(request.url.protocol,'https:');
            assert.equal(request.url.host,target.host);
            assert.equal(request.url.pathname,path);
            assert.ok(request.headers.authorization?.length > 20);
            assert.ok(request.headers[prefix+'security-token'] === secret.sessionToken);
            if (request.method === 'PUT') {
                assert.equal(request.headers[aws ? 'if-none-match' : prefix+'forbid-overwrite'],aws ? '*' : 'true');
                assert.equal(request.headers['content-type'],sample.mime);
                assert.equal(request.headers['content-length'],String(request.body!.length));
                assert.equal(request.headers['content-md5'],createHash('md5').update(request.body!).digest('base64'));
            }
        }
        const headers = head.headers;
        assert.equal(headers['content-type'],sample.mime);
        assert.equal(headers['content-length'],String(sample.bytes.length));
        assert.equal(headers[prefix+'meta-llsoai-upload-id'],file.uploadId);
        assert.equal(headers[prefix+'meta-llsoai-sha256'],file.sha256);
        assert.equal(headers[prefix+'version-id'],'version-one');
        const stored = {state:'present' as const, size:Number(headers['content-length']), mime:headers['content-type'],
            sha256:headers[prefix+'meta-llsoai-sha256'], uploadId:headers[prefix+'meta-llsoai-upload-id']};
        verifyObject(stored,file,file.uploadId);
        for (const invalid of [{size:other.bytes.length},{mime:'text/html'},{sha256:other.sha256},{uploadId:other.uploadId}]) {
            assert.throws(()=>verifyObject({...stored,...invalid},file,file.uploadId),{code:'OBJECT_CONFLICT'});
        }
        // A successful raw HEAD of a file must not turn into an accepted image.
        await assert.rejects(client.inspect(key,signal),{code:'OBJECT_CONFLICT'});

        const prior = bucket.calls.length;
        const publicAddress = await client.publicUrl(key,signal);
        const grant = await client.signRead(key,600,signal);
        const url = new URL(grant.url);
        assert.ok(publicAddress === `https://${target.host}${path}`);
        assert.ok(url.origin + url.pathname === publicAddress);
        assert.equal(grant.expiresAtMs - grant.issuedAtMs,600000);
        assert.ok(grant.issuedAtMs <= Date.now() && grant.expiresAtMs > Date.now());
        assert.ok(!grant.url.includes(secret.secretAccessKey));
        assert.equal(bucket.calls.length,prior,'local signing and URL creation must not fetch the object');
        const fields = new Map(Array.from(url.searchParams, ([name,value])=>[name.toLowerCase(),value]));
        const signField = (profile.kind === 'tencent-cos' ? 'q-' : prefix) + 'signature';
        const proof = fields.get(signField);
        assert.ok(proof && proof.length > 16);
        assert.ok(fields.get(prefix+'security-token') === secret.sessionToken);
        if (profile.kind === 'tencent-cos') {
            assert.ok(fields.get('q-ak') === secret.accessKeyId);
            assert.ok(fields.get('q-sign-time') === `${grant.issuedAtMs/1000};${grant.expiresAtMs/1000}`);
        } else {
            assert.ok(fields.get(prefix+'credential')?.startsWith(secret.accessKeyId+'/'));
            assert.equal(fields.get(prefix+'date'),new Date(grant.issuedAtMs).toISOString().replace(/[-:]|\.000/g,''));
            assert.equal(fields.get(prefix+'expires'),'600');
        }
        checkRedaction(grant.url,[secret.accessKeyId,secret.secretAccessKey,secret.sessionToken,proof]);

        const reader = offlineReader(bucket,grant,publicAddress);
        t.after(() => reader.dispose());
        assert.equal((await reader.get(publicAddress)).status,403);
        const downloaded = await reader.get(grant.url);
        checkRead(downloaded,file);
        assert.ok(downloaded.url === grant.url,'the HTTP tool echoes its target; never use it for private delivery');
        const wrongObject = new URL(grant.url);
        wrongObject.pathname += '.other';
        const changed = grant.url.replace(proof, (proof[0]==='a' ? 'b' : 'a') + proof.slice(1));
        assert.ok(changed !== grant.url);
        for (const invalid of [changed, wrongObject.href, publicAddress+'?unrelated=1']) {
            const denied = await reader.get(invalid);
            assert.equal(denied.status,403);
            assert.equal(denied.bytes,0);
        }
        reader.setTime(grant.expiresAtMs-1);
        checkRead(await reader.get(grant.url),file);
        reader.setTime(grant.expiresAtMs);
        assert.equal((await reader.get(grant.url)).status,403);
        bucket.anonymousStatus = 200;
        checkRead(await reader.get(publicAddress),file);
        assert.equal((await reader.get(publicAddress+'.other')).status,404);
        assert.equal(bucket.objects.size,1);
        await checkFailures(t,profile,secret,key,grant,prefix,signField,signal);
        assert.equal(attempts,0);
    });
}

function configPath(profile:Connection) {
    return (profile.addressingStyle==='path-style' ? `/${profile.bucket}/` : '/')+profile.prefix;
}

const active=new AbortController().signal;
function fileFixture(target:typeof targets[number]=targets[2]) {
    const config=connection({name:'offline',bucket:'sample-files',prefix:'samples/'+filePrefix,...target});
    const profile={...config,id:randomUUID(),revision:1,credentialRevision:1,targetFingerprint:'1'.repeat(64)};
    const [accessKeyId,secretAccessKey,sessionToken]=[randomUUID(),randomUUID(),randomUUID()+'+/='];
    const secret={mode:'temporary',accessKeyId,secretAccessKey,sessionToken,expiresAtMs:Date.now()+7200000} as const;
    const bucket=new OfflineBucket(config.kind);
    const state={current:true,reads:0};
    const grant:FileGrant={profile,storageId:profile.id,grantRevision:2,policyRevision:filePolicyRevision,
        access:'signed',extensions:fileExtensions,ttlMinutes:60,testedAt:Date.now(),
        async credentials(){state.reads++;return secret;},
        async assertCurrent(){if (!state.current) throw new CloudError('SCOPE_CHANGED');}};
    const options:FileStorageOptions={transport:bucket.transport};
    return {grant,secret,bucket,state,options,profile};
}

for (const target of targets) {
    const label=[target.kind,'addressingStyle' in target ? target.addressingStyle : 'native'].join(' / ');
    for (const access of ['signed','public'] as const) {
        test(`D03 ${label}: ${access} evidence for all formats; exact anonymous/signed GET and response headers`,async()=>{
            const {profile,secret,bucket,grant,options}=fileFixture(target);
            const anonymous=access==='public';
            if (anonymous) bucket.anonymousStatus=200;
            const result=await fileTargetProbe(active,fileExtensions,options)(profile,secret,grant.assertCurrent);
            assert.deepEqual(result,{access,extensions:fileExtensions});
            assert.equal(bucket.objects.size,fileExtensions.length);
            const verbs=anonymous ? ['PUT','HEAD','PUT','HEAD','GET'] : ['PUT','HEAD','PUT','HEAD','GET','GET'];
            assert.equal(bucket.calls.length,verbs.length*fileExtensions.length);
            fileExtensions.forEach((ext,i)=>{
                const calls=bucket.calls.slice(i*verbs.length,(i+1)*verbs.length);
                assert.deepEqual(calls.map(c=>c.method),verbs);
                const [put,,retry,,direct]=calls;
                const root=configPath(profile);
                assert.ok(calls.every(c=>c.url.host===target.host && c.url.protocol==='https:' && c.url.pathname===put.url.pathname));
                assert.ok(put.url.pathname.startsWith(root) && put.url.pathname.endsWith('.'+ext));
                assert.ok(!put.url.pathname.includes('probe.') && !put.body!.equals(retry.body!));
                const saved=bucket.objects.get(put.url.pathname)!;
                assert.ok(saved.bytes.equals(put.body!));
                const disposition=saved.headers['content-disposition'];
                assert.ok(disposition.startsWith(['csv','pdf'].includes(ext) ? 'attachment;' : 'inline;'));
                assert.ok(disposition.endsWith('probe.'+ext));
                assert.ok(!direct.url.search);
                assert.ok(calls.slice(4).every(c=>Object.keys(c.headers).length===0));
                if (!anonymous) {
                    const query=calls[5].url.searchParams;
                    assert.ok(Array.from(query.values()).includes(secret.sessionToken));
                    assert.ok([...query.keys()].some(name=>name.toLowerCase().endsWith('signature')));
                }
            });
        });
    }

    for (const sample of samples) test(`D03 ${label}: ${sample.ext} object ownership, exact bytes, TTL and no DELETE`,async t=>{
        const {bucket,grant,options,profile,secret}=fileFixture(target);
        const object=newFileObject(profile.prefix,`周报 (1).${sample.ext}`,sample.bytes);
        const client=await createFileStorage(grant,object,active,options);
        t.after(()=>client.dispose());
        assert.deepEqual(Object.keys(client).sort(),['dispose','inspect','publicUrl','putIfAbsent','signRead']);
        assert.equal((await client.inspect(active)).state,'missing');
        await assert.rejects(client.signRead(Date.now()+600000,active),{code:'OBJECT_CONFLICT'});
        const bytes=Buffer.from(sample.bytes);
        const pending=client.putIfAbsent(bytes,active);bytes.fill(0);
        const stored=await pending;
        assert.equal(stored.state,'created');assert.equal(stored.info.uploadId,object.uploadId);
        assert.equal(stored.info.versionId,'version-one');assert.equal(stored.info.mime,sample.mime);
        assert.equal((await client.putIfAbsent(sample.bytes,active)).state,'exists');
        const alien=await createFileStorage(grant,{...object,uploadId:randomUUID()},active,options);
        t.after(()=>alien.dispose());
        await assert.rejects(alien.putIfAbsent(sample.bytes,active),{code:'OBJECT_CONFLICT'});
        await assert.rejects(client.publicUrl(active),{code:'FILE_ACCESS_MISMATCH'});
        const path=configPath(profile)+object.key.slice(profile.prefix.length);
        const entry=bucket.objects.get(path)!;
        assert.ok(entry.bytes.equals(sample.bytes));
        assert.ok(entry.headers['content-disposition'].endsWith(`%E5%91%A8%E6%8A%A5%20%281%29.${sample.ext}`));
        const end=Date.now()+700000;
        const signed=await client.signRead(end,active);
        assert.ok(signed.expiresAtMs<=end && signed.expiresAtMs>Date.now()+690000);
        assert.ok(new URL(signed.url).pathname===path && new URL(signed.url).host===target.host);
        assert.ok(Array.from(new URL(signed.url).searchParams.values()).includes(secret.sessionToken));
        const direct=`https://${target.host}${path}`;
        const reader=offlineReader(bucket,signed,direct);t.after(()=>reader.dispose());
        const download=await reader.get(signed.url);
        checkRead(download,sampleUpload(object.key,sample.mime,sample.bytes));
        assert.equal(download.headers['content-disposition'],entry.headers['content-disposition']);
        const pub=await createFileStorage({...grant,access:'public',ttlMinutes:null},object,active,options);
        t.after(()=>pub.dispose());
        assert.equal(await pub.publicUrl(active),direct);
        await assert.rejects(pub.signRead(end,active),{code:'FILE_ACCESS_MISMATCH'});
        for (const [name,value] of [['content-type','text/html'],['content-length','0'],['content-disposition','attachment'],
            [bucket.prefix+'version-id','other'],[bucket.prefix+'meta-llsoai-upload-id',randomUUID()],[bucket.prefix+'meta-llsoai-sha256','0'.repeat(64)]]) {
            const old=entry.headers[name];entry.headers[name]=value;
            await assert.rejects(client.signRead(end,active),{code:'OBJECT_CONFLICT'});
            entry.headers[name]=old;
        }
        assert.ok(bucket.calls.every(call=>call.method!=='DELETE'));
    });
}

test('D03: invalid names, untested formats, oversize content and wrong namespaces fail before transmission',async t=>{
    const {profile,grant,options,bucket,state}=fileFixture();
    const bytes=Buffer.from('fixture');
    for (const bad of ['.env.txt','x.txt\r\nheader: injected','dir/file.txt','dir\\file.txt','x\u0000.pdf','x‮.txt',
        'x.svg','x.exe','x.html','x.txt ','太'.repeat(65)+'.txt']) {
        assert.throws(()=>newFileObject(profile.prefix,bad,bytes),{code:'FILE_INVALID'});
    }
    assert.throws(()=>newFileObject('images/','x.txt',bytes),{code:'FILE_INVALID'});
    assert.throws(()=>newFileObject(profile.prefix,'x.txt',Buffer.alloc(2*1024*1024+1)),{code:'LIMIT_EXCEEDED'});
    const original=newFileObject(profile.prefix,'one.TXT',bytes);
    const headers=fileHeaders(profile.prefix,original,['txt']);
    assert.equal(headers.mime,'text/plain');
    for (const patch of [{key:'other/'+original.key},{key:original.key+'.txt'}, {key:profile.prefix+'../../x.txt'},
        {name:'changed.pdf'},{uploadId:'x'},{versionId:'null'},{size:0}]) {
        await assert.rejects(createFileStorage(grant,{...original,...patch},active,options),{code:'FILE_INVALID'});
    }
    await assert.rejects(createFileStorage({...grant,extensions:['pdf']},original,active,options),{code:'FILE_INVALID'});
    await assert.rejects(createFileStorage({...grant,ttlMinutes:90},original,active,options),{code:'TEST_REQUIRED'});
    await assert.rejects(createFileStorage(grant,original,AbortSignal.abort(),options),{code:'CLIENT_ABORTED'});
    assert.equal(state.reads,0);
    for (const [name,data] of [['a.png',bytes],['a.pdf',bytes],['a.json',bytes],['a.txt',Buffer.from([255])],
        ['a.csv',Buffer.from('x\0')],['a.md',Buffer.from(' ')]] as const) {
        const client=await createFileStorage(grant,newFileObject(profile.prefix,name,data),active,options);
        t.after(()=>client.dispose());
        await assert.rejects(client.putIfAbsent(data,active),{code:'FILE_INVALID'});
    }
    const owner=await createFileStorage(grant,original,active,options);t.after(()=>owner.dispose());
    await assert.rejects(owner.putIfAbsent(Buffer.alloc(bytes.length,65),active),{code:'FILE_INVALID'});
    assert.equal(bucket.calls.length,0);
});

test('D03: synthetic tests reject bad ACLs, false success, header drift, ignored conditions and redirects',async()=>{
    for (const [fault,code] of [['redirect','UNSUPPORTED_TARGET'],['oversize','STORAGE_UNAVAILABLE'],['wrongBytes','PROBE_FAILED'],
        ['wrongMime','PROBE_FAILED'],['wrongName','PROBE_FAILED'],['wrongLength','PROBE_FAILED'],['signedDenied','PROBE_FAILED'],
        ['missing','PROBE_FAILED'],['inconsistent','FILE_ACCESS_MISMATCH'],['condition','UNSUPPORTED_TARGET'],
        ['metadata','OBJECT_CONFLICT'],['changedVersion','OBJECT_CONFLICT']] as const) {
        const {bucket,profile,grant,secret}=fileFixture(targets[0]);
        bucket.ignoreCondition=fault==='condition';bucket.metadataMismatch=fault==='metadata';
        if (fault==='missing') bucket.anonymousStatus=404;
        const probe=fileTargetProbe(active,['txt','pdf'],{transport:async(req,signal)=>{
            if (fault==='inconsistent' && req.url.pathname.endsWith('.pdf')) bucket.anonymousStatus=200;
            const response=await bucket.transport(req,signal);
            if (fault==='changedVersion' && req.method==='PUT' && response.status===200) response.headers[bucket.prefix+'version-id']='wrong';
            if (req.method==='GET') {
                if (fault==='redirect') return {...reply(302),headers:{location:'https://other.invalid/'}};
                if (fault==='oversize') return {...reply(200),body:Buffer.alloc(RESPONSE_LIMIT+1)};
                if (fault==='signedDenied') return reply(403);
                if (fault==='wrongBytes') return {...reply(200),body:Buffer.from('<html>gateway</html>')};
                if (fault==='wrongMime') response.headers['content-type']='text/html';
                if (fault==='wrongName') delete response.headers['content-disposition'];
                if (fault==='wrongLength') response.headers['content-length']='7';
            }
            return response;
        }});
        await assert.rejects(probe(profile,secret,grant.assertCurrent),{code},fault);
        if (fault==='condition') assert.deepEqual(bucket.calls.map(c=>c.method),['PUT','HEAD','PUT']);
        assert.ok(bucket.calls.every(req=>req.url.host===targets[0].host && req.method!=='DELETE'));
    }
});

test('D03: staging, time budget, credential reserve and recovery are independent of object TTL',async t=>{
    const {grant,profile,secret,options,bucket,state}=fileFixture();
    const {original,first}=probePair(profile.prefix,'txt');
    const expiration=Date.now()+550000;
    const client=await createFileStorage({...grant,credentials:async()=>({...secret,expiresAtMs:expiration})},original,active,options);
    t.after(()=>client.dispose());
    await client.putIfAbsent(first,active);
    const max=Date.now()+7200000;
    const signed=await client.signRead(max,active);
    assert.ok(signed.expiresAtMs<=expiration-60000 && signed.expiresAtMs>Date.now()+300000);
    await assert.rejects(client.signRead(Date.now()+300000,active),{code:'LINK_TOO_CLOSE_TO_EXPIRY'});
    const expired=await createFileStorage({...grant,credentials:async()=>({...secret,expiresAtMs:Date.now()+340000})},original,active,options);
    t.after(()=>expired.dispose());
    await assert.rejects(expired.signRead(max,active),{code:'CREDENTIAL_EXPIRED'});
    const recovered=await createFileStorage(grant,{...original,versionId:'version-one'},active,options);
    t.after(()=>recovered.dispose());
    await assert.rejects(recovered.putIfAbsent(first,active),{code:'UNSUPPORTED_TARGET'});
    const renewed=await recovered.signRead(max,active);
    assert.equal(renewed.expiresAtMs-renewed.issuedAtMs,3600000);
    const [sessionToken]=['x'.repeat(4200)];
    const large={...secret,sessionToken};
    const over=await createFileStorage({...grant,credentials:async()=>large},original,active,options);
    t.after(()=>over.dispose());
    await assert.rejects(over.signRead(max,active),{code:'LINK_TOO_LONG'});
    assert.equal(bucket.calls.filter(c=>c.method==='PUT').length,1);
    state.current=false;
    const count=bucket.calls.length;
    await assert.rejects(client.signRead(max,active),{code:'SCOPE_CHANGED'});
    assert.equal(bucket.calls.length,count);
});

test('D03: cancellation and timeouts drain the current request without replaying PUT or HEAD', {timeout:10000},async t=>{
    for (const phase of ['put-timeout','total','abort','dispose','lost','head'] as const) {
        const {grant,profile,bucket}=fileFixture(targets[0]);
        const {original,first}=probePair(profile.prefix,'pdf');
        const controller=new AbortController();
        let drained=false;
        const storage=await createFileStorage(grant,original,controller.signal,{
            timeoutMs:phase==='total' ? 150 : 5000, putTimeoutMs:phase==='put-timeout' ? 150 : 3000,
            transport:async(req,signal)=>{
                const result=await bucket.transport(req,signal);
                if (phase==='lost') throw Error('response lost');
                if (phase==='head') {
                    if (req.method==='HEAD') throw new CloudError('STORAGE_TIMEOUT');
                    return result;
                }
                if (phase==='abort') controller.abort();
                if (phase==='dispose') storage.dispose();
                if (!signal.aborted) await new Promise<void>(resolve=>{
                    const hold=setTimeout(resolve,2000);
                    signal.addEventListener('abort',()=>{clearTimeout(hold);resolve();},{once:true});
                });
                drained=signal.aborted;
                signal.throwIfAborted();return result;
            }
        });
        t.after(()=>storage.dispose());
        await assert.rejects(storage.putIfAbsent(first,active),{code:phase==='head'?'STORAGE_TIMEOUT':'PUT_UNKNOWN'},phase);
        assert.deepEqual(bucket.calls.map(r=>r.method),phase==='head'?['PUT','HEAD']:['PUT']);
        if (phase!=='lost' && phase!=='head') assert.ok(drained);
    }
});

/** Exercise the production lookup, SDK and reply checks, substituting only DNS and HTTPS I/O. */
function mockStorageNetwork(t:TestContext) {
    let address='',host='',bucket:OfflineBucket;
    t.mock.method(require('node:dns/promises'),'lookup',async (name:string)=>{
        assert.equal(name,host);return [{address,family:address.includes(':')?6:4}];
    });
    type Options={method:'HEAD'|'PUT'|'GET'|'DELETE';headers:Record<string,string>;signal:AbortSignal;
        agent:boolean;rejectUnauthorized:boolean;checkServerIdentity?:unknown;servername?:string;
        lookup(name:string,opts:{all:boolean},cb:(error:Error|null,ips:{address:string}[])=>void):void};
    t.mock.method(require('node:https'),'request',(url:URL,options:Options)=>{
        assert.equal(url.protocol,'https:');assert.equal(url.hostname,host);
        assert.equal(options.agent,false);assert.equal(options.rejectUnauthorized,true);
        assert.equal(options.checkServerIdentity,undefined);assert.equal(options.servername??url.hostname,host);
        const req=Object.assign(new EventEmitter(),{end(body?:Buffer){
            options.lookup(url.hostname,{all:true},async (error,ips)=>{
                try {
                    if (error) throw error;
                    assert.equal(ips[0].address,address);
                    const result=await bucket.transport({url,headers:options.headers,method:options.method,body},options.signal);
                    const res=Object.assign(new EventEmitter(),{statusCode:result.status,headers:result.headers,complete:true});
                    req.emit('response',res);res.emit('data',result.body);res.emit('end');
                } catch (e) {req.emit('error',e);} finally {req.emit('close');}
            });
        }});
        return req;
    });
    return (target:typeof targets[number],ip:string)=>{
        const f=fileFixture(target);address=ip;host=target.host.split(':')[0];bucket=f.bucket;
        return f;
    };
}

test('pasted PNG uses the configured COS VPC upload route, not the clipboard URL download rule',async t=>{
    const ip='169.254.0.47';
    const {profile,secret,bucket}=mockStorageNetwork(t)(targets[0],ip);
    assert.equal(isPublicImageAddress(ip),false);
    const pasted=await readClipboardImage('data:image/png;base64,'+pixel(10,20));
    assert.equal(bucket.calls.length,0);
    const root=await realpath(await mkdtemp(join(tmpdir(),'clipboard-cos-')));
    const images=new CloudImageService();
    t.after(async()=>{await images.dispose();await rm(root,{recursive:true,force:true});});
    const source={type:'base64',media_type:pasted.mime,data:pasted.bytes.toString('base64')};
    const parsedBody={messages:[{role:'user',content:[{type:'image',source}]}]};
    const prepared=await images.prepare({root,workspaceId:randomUUID(),storageId:profile.id,targetFingerprint:profile.targetFingerprint,
        grantRevision:1,cleanupRevision:1,cleanupEnabled:false,retentionDays:7,
        profile:{...profile,prefix:'images/',onFailure:'stop'},
        model:{providerId:'fixture',apiType:'anthropic',modelId:'vision',baseUrl:'https://model.invalid',updatedAt:1},
        credentials:async()=>secret,assertCurrent:async()=>{}}, {parsedBody,rawBody:JSON.stringify(parsedBody)}, active);
    try {
        assert.equal(prepared.mode,'url');await prepared.assertReady();
        assert.deepEqual(bucket.calls.map(c=>c.method),['PUT','HEAD']);
        assert.ok(bucket.calls[0].body?.equals(pasted.bytes));
        const link=new URL(JSON.parse(prepared.body.rawBody).messages[0].content[0].source.url);
        assert.equal(link.hostname,targets[0].host);assert.equal(link.protocol,'https:');
        assert.ok(link.searchParams.has('q-signature'));
    } finally {await prepared.release?.();}
});

test('storage probes and uploads accept private DNS while retaining the configured TLS name',async t=>{
    const network=mockStorageNetwork(t);
    const routes=[
        [targets[0],'169.254.0.47'],[targets[1],'100.118.28.15'],[targets[2],'10.20.30.40'],
        [targets[3],'192.168.12.7'],[targets[4],'172.20.1.8'],[targets[3],'fd12:3456::8']
    ] as const;
    for(const [target,ip] of routes){
        const f=network(target,ip),bucket=f.bucket;
        const probe=await fileTargetProbe(active,['txt'])(f.profile,f.secret,f.grant.assertCurrent);
        assert.equal(probe.access,'signed');
        assert.deepEqual(bucket.calls.map(c=>c.method),['PUT','HEAD','PUT','HEAD','GET','GET']);
        const pair=probePair(f.profile.prefix,'txt');
        const client=await createFileStorage(f.grant,pair.original,active);
        try {
            assert.equal((await client.putIfAbsent(pair.first,active)).state,'created');
            assert.equal(new URL((await client.signRead(Date.now()+600_000,active)).url).host,target.host);
        } finally {client.dispose();}
        const images=createClient({...f.profile,prefix:'images/'},f.secret);
        try {
            const key=`images/_probe/${randomUUID()}.png`;
            const bytes=probePair(f.profile.prefix,'png');
            const result=await images.probe(sampleUpload(key,'image/png',bytes.first),sampleUpload(key,'image/png',bytes.other),active);
            assert.equal(result.publicRead,false);
            assert.equal(await images.putIfAbsent(sampleUpload('images/fixture/one.png','image/png',bytes.first),active),'created');
        } finally {images.dispose();}
    }
});

test('D03: storage transport still rejects mixed loopback, metadata and private cleanup destinations',async t=>{
    const {grant,profile,secret}=fileFixture(targets[3]);
    const {original}=probePair(profile.prefix,'txt');
    const calls:string[]=[];
    let address='127.0.0.1';
    t.mock.method(require('node:dns/promises'),'lookup',async()=>[
        {address:'1.1.1.1',family:4},{address,family:address.includes(':')?6:4}
    ]);
    type RequestOptions={agent:boolean;rejectUnauthorized:boolean;lookup(host:string,options:{all:boolean},
        cb:(error:Error|null)=>void):void};
    t.mock.method(require('node:https'),'request',(url:URL,options:RequestOptions)=>{
        assert.equal(options.agent,false);assert.equal(options.rejectUnauthorized,true);
        const req=Object.assign(new EventEmitter(),{end(){
            options.lookup(url.hostname,{all:true},error=>{
                calls.push(error?.message || 'accepted');
                if (error) req.emit('error',error);
                req.emit('close');
            });
        }});
        return req;
    });
    const client=await createFileStorage(grant,original,active);
    t.after(()=>client.dispose());
    const denied={code:'UNSUPPORTED_TARGET'};
    for (address of ['127.0.0.1','169.254.169.254','169.254.0.47','100.100.100.200','::1','fd00:ec2::254']) {
        await assert.rejects(client.inspect(active),denied);
    }
    const cos=fileFixture(targets[0]);
    const native=await createFileStorage(cos.grant,probePair(cos.profile.prefix,'txt').original,active);
    t.after(()=>native.dispose());
    for(address of ['169.254.0.23','169.254.169.254']) await assert.rejects(native.inspect(active),denied);
    const cleanup=createClient({...profile,prefix:'images/'},secret,{authorizeDelete:async()=>{}});
    t.after(()=>cleanup.dispose());
    address='10.0.0.5';
    await assert.rejects(cleanup.inspect('images/fixture/one.png',active),denied);
    assert.deepEqual(calls,Array(9).fill('UNSUPPORTED_TARGET'));
});
