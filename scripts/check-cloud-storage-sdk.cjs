/** D01: offline SDK contract probes. Only isolated synthetic credentials and in-memory transports. */
'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const load = createRequire(resolve(__dirname, '../package.json'));

// Run as a standalone process only. Block real transports before loading any SDK, including on test failure.
let connections = 0;
require('node:net').Socket.prototype.connect = function () { connections++; throw new Error('offline only'); };
const probe = {key:'fixture/one.png', version:'fixture-version', ttl:600, bytes:Buffer.from([1,2,3])};
const credentials = {accessKeyId:'fixture-id', secretAccessKey:'fixture-secret', sessionToken:'fixture-session'};
const manifest = load('./package.json');
const lock = load('./package-lock.json');
function check(value, description) { assert.ok(value, description); }
function header(headers, key) {
    return Object.entries(headers).find(([name])=>name.toLowerCase()===key)?.[1];
}
function signedGET(raw, signature, temporary, expires) {
    const url = new URL(raw);
    check(url.protocol==='https:' && url.pathname.endsWith('/'+probe.key),'HTTPS GET object');
    check(url.searchParams.get(signature)?.length>0,'signature');
    check(url.searchParams.get(temporary)===credentials.sessionToken,'temporary session');
    if (expires) check(url.searchParams.get(expires)===String(probe.ttl),'seconds');
    return url;
}

/** Exercise Smithy serialization with no HTTP sockets. Test propagation, not remote cancellation. */
async function s3(custom) {
    const { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand } = load('@aws-sdk/client-s3');
    const { getSignedUrl } = load('@aws-sdk/s3-request-presigner');
    const target = {Bucket:'fixture-bucket',Key:probe.key};
    const requests = [];
    const controller = new AbortController();
    const client = new S3Client({region:'us-east-1',credentials,maxAttempts:1,followRegionRedirects:false,
        ...(custom?{endpoint:'https://objects.invalid',forcePathStyle:true}:{}),
        requestHandler:{handle:async (request, options)=>{
            check(options.abortSignal===controller.signal,'AbortSignal propagation');
            requests.push(request);
            return {response:{statusCode:request.method==='DELETE'?204:200,headers:{'x-amz-version-id':probe.version}}};
        }}});
    try {
        const url = signedGET(await getSignedUrl(client,new GetObjectCommand(target),{expiresIn:probe.ttl}),
            'X-Amz-Signature','X-Amz-Security-Token','X-Amz-Expires');
        check(custom ? url.hostname==='objects.invalid' && url.pathname==='/fixture-bucket/'+probe.key
            : url.hostname.startsWith('fixture-bucket.s3.') && url.hostname.endsWith('.amazonaws.com'),'addressing style');
        const opts = {abortSignal:controller.signal};
        await client.send(new PutObjectCommand({...target,Body:probe.bytes,IfNoneMatch:'*'}),opts);
        await client.send(new HeadObjectCommand({...target,VersionId:probe.version}),opts);
        await client.send(new DeleteObjectCommand({...target,VersionId:probe.version}),opts);
        await client.send(new DeleteObjectCommand({...target,IfMatch:'"fixture-etag"'}),opts);
        assert.deepEqual(requests.map(r=>r.method),['PUT','HEAD','DELETE','DELETE']);
        check(header(requests[0].headers,'if-none-match')==='*','conditional create');
        check(requests.slice(1,3).every(r=>r.query.versionId===probe.version),'version selection');
        check(header(requests[3].headers,'if-match')==='"fixture-etag"','conditional delete');
    } finally {client.destroy();}
}

/** Substitute only the COS transport in this process before requiring the SDK. */
async function cos() {
    const transport = createRequire(load.resolve('cos-nodejs-sdk-v5')).resolve('cos-request');
    load(transport);
    const module = require.cache[transport];
    const original = module.exports;
    const requests = [];
    let aborts = 0, cancelUpload;
    module.exports = request => {
        const sender = new EventEmitter();
        sender.abort = () => { aborts++; };
        requests.push(request);
        queueMicrotask(()=>{
            if (cancelUpload) { cancelUpload(); return; }
            sender.emit('response',{statusCode:request.method==='DELETE'?204:200,headers:{'x-cos-version-id':probe.version}});
            sender.emit('end');
        });
        return sender;
    };
    let COS;
    try { COS = load('cos-nodejs-sdk-v5'); } finally { module.exports = original; }
    const client = new COS({SecretId:credentials.accessKeyId,SecretKey:credentials.secretAccessKey,
        SecurityToken:credentials.sessionToken,Protocol:'https:',FollowRedirect:false,AutoSwitchHost:false,
        CorrectClockSkew:false,ChunkRetryTimes:0,Timeout:2000});
    const target = {Region:'ap-guangzhou',Bucket:'fixture-1250000000',Key:probe.key};
    const raw = await new Promise((ok,no)=>client.getObjectUrl({...target,Method:'GET',Sign:true,Expires:probe.ttl},
        (err,response)=>err?no(err):ok(response.Url)));
    const url = signedGET(raw,'q-signature','x-cos-security-token');
    const times = url.searchParams.get('q-sign-time').split(';').map(Number);
    check(times[1]-times[0]===probe.ttl,'COS signed interval');
    await client.putObject({...target,Body:probe.bytes,Headers:{'x-cos-forbid-overwrite':'true'}});
    await client.headObject({...target,VersionId:probe.version});
    await client.deleteObject({...target,VersionId:probe.version});
    assert.deepEqual(requests.map(r=>r.method),['PUT','HEAD','DELETE']);
    check(header(requests[0].headers,'x-cos-forbid-overwrite')==='true','COS conditional header');
    check(requests.slice(1).every(r=>r.qs.versionId===probe.version),'COS version');
    check(requests.every(r=>r.followRedirect===false && r.url.startsWith('https://')),'COS transport policy');
    // Test that cancelTask calls the in-flight transport's abort. Do not assume callback settlement.
    await new Promise((ok,no)=>{
        let task;
        cancelUpload = ()=>{client.cancelTask(task);ok();};
        client.putObject({...target,Body:probe.bytes,onTaskReady:id=>{task=id;}},()=>no(new Error('unexpected completion')));
    });
    check(aborts===1,'COS task cancellation');
}

/** Pass a private in-memory urllib instance; no cloud request is sent. */
async function oss() {
    const OSS = load('ali-oss');
    const requests = [];
    const client = new OSS({region:'oss-cn-hangzhou',bucket:'fixture-bucket',accessKeyId:credentials.accessKeyId,
        accessKeySecret:credentials.secretAccessKey,stsToken:credentials.sessionToken,refreshSTSTokenInterval:300000,
        secure:true,authorizationV4:true,retryMax:0,urllib:{request:async (url,params)=>{
            requests.push({url:new URL(url),method:params.method,headers:params.headers});
            const status=params.method==='DELETE'?204:200;
            const headers={'x-oss-version-id':probe.version};
            return {status,headers,res:{status,headers},data:Buffer.alloc(0)};
        }}});
    signedGET(await client.signatureUrlV4('GET',probe.ttl,{},probe.key),
        'x-oss-signature','x-oss-security-token','x-oss-expires');
    await client.put(probe.key,probe.bytes,{headers:{'x-oss-forbid-overwrite':'true'}});
    await client.head(probe.key,{versionId:probe.version});
    await client.delete(probe.key,{versionId:probe.version});
    assert.deepEqual(requests.map(r=>r.method),['PUT','HEAD','DELETE']);
    check(header(requests[0].headers,'x-oss-forbid-overwrite')==='true','OSS conditional header');
    check(requests.slice(1).every(r=>r.url.searchParams.get('versionId')===probe.version),'OSS version');
    check(requests.every(r=>r.url.protocol==='https:'),'OSS HTTPS');
}

let stage='dependencies';
async function main() {
    for (const name of ['@aws-sdk/client-s3','@aws-sdk/s3-request-presigner','cos-nodejs-sdk-v5','ali-oss']) {
        const pin=manifest.dependencies[name];
        assert.match(pin,/^\d+\.\d+\.\d+$/);
        assert.equal(lock.packages[`node_modules/${name}`].version,pin);
        assert.equal(load(`./node_modules/${name}/package.json`).version,pin);
    }
    for(const [name,run] of [['aws-s3',()=>s3(false)],['s3-compatible',()=>s3(true)],['tencent-cos',cos],['aliyun-oss',oss]]) {
        stage=name;
        await run();
        assert.equal(connections,0);
        console.log(`PASS ${name}: offline GET signature, PUT condition and HEAD/DELETE version selection`);
    }
}
const deadline=setTimeout(()=>{console.error(`FAIL ${stage}: timeout`);process.exit(1);},15000);
main().catch(error=>{
    // Never print a URL, header, credential, SDK exception or response body.
    const where=error.stack?.split('\n').find(line=>line.includes('check-cloud-storage-sdk.cjs:'))?.match(/\.cjs:(\d+):/)?.[1];
    console.error(`FAIL ${stage}: ${error.name} at line ${where??'unknown'}; socket attempts=${connections}`);
    process.exitCode=1;
}).finally(()=>clearTimeout(deadline));
