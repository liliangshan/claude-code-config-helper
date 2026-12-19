/** @file Verify bound-route selection, bounded transfer and private storage without contacting production. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { encode } from 'jpeg-js';
import { downloadQueueImage, inputDownloadBudget, inputImageURL, materializeInputImage, validInputImage } from '../inputImage';
import { remoteRouteURL } from '../routes';

const fixture = { userId:'fixture', token:'fixture-token', expiresAt:Date.now()+90000, computer:{id:'pc', credential:'fixture', name:'sample', identityVersion:2} };
const command = 'command-fixture-0001';
const route = '/workspace/api/v1/computers/pc/commands/' + command + '/input-image';

test('input photo uses the saved binding domain for either region and respects an older controller deadline', () => {
    for (const [region, host] of [['cn','work.hlwidc.com'], ['global','www.zhineng.dev']]) {
        const account = {...fixture,base:remoteRouteURL(region)};
        assert.equal(inputImageURL(account,command).href, 'https://' + host + route);
        for (let i=0;i<5;i++) assert.equal(inputImageURL(account,command,i).href,'https://' + host + route + '?index='+i);
        assert.throws(() => inputImageURL(account,command,5),/INVALID_IMAGE/);
    }
    assert.equal(inputDownloadBudget(211000,1000),180000);
    assert.equal(inputDownloadBudget(91000,1000),90000);
    assert.equal(inputDownloadBudget(31000,1000),30000);
    assert.throws(() => inputDownloadBudget(900,1000),/INPUT_IMAGE_TIMEOUT/);
});

test('only the verified JPEG is cached; timeouts cover the response body and redirects are not followed', async t => {
    const storage = await fs.mkdtemp(path.join(os.tmpdir(),'mobile-photo-'));
    t.after(() => fs.rm(storage,{recursive:true,force:true}));
    const data = Buffer.from([255,216,255,217]), digest = createHash('sha256').update(data).digest('hex');
    const day = new Date(Date.now()+8*3600000).toISOString().slice(0,10), ref = day+'/'+digest;
    let mode = 'ok', redirected = 0;
    const server = http.createServer((req,res) => {
        if (req.url !== route) { redirected++; res.writeHead(404).end(); return; }
        assert.equal(req.headers.authorization,'Bearer fixture-token');
        assert.equal(req.headers['x-computer-version'],'2');
        assert.equal(req.headers['x-computer-credential'],'fixture');
        if (mode === 'redirect') { res.writeHead(302,{location:'/other'}).end(); return; }
        res.writeHead(200,{'content-type':'image/jpeg'});
        if (mode === 'slow') { res.write(data.subarray(0,1)); return; }
        res.end(data);
    });
    await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
    t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
    const account = {...fixture,base:`http://127.0.0.1:${(server.address() as AddressInfo).port}/workspace/`};
    const download = (reference:string, wait=90000) => materializeInputImage(account,command,reference,storage,Date.now()+wait);
    assert.equal(validInputImage('../'+digest),false);
    const file = await download(ref);
    assert.deepEqual(await fs.readFile(file.path),data); assert.equal(path.basename(file.path),digest+'.jpg');
    await assert.rejects(download(day+'/'+'0'.repeat(64)),/INVALID_IMAGE/);
    mode='redirect'; await assert.rejects(download(ref),/INPUT_IMAGE_UNAVAILABLE/); assert.equal(redirected,0);
    mode='slow'; await assert.rejects(download(ref,150),/INPUT_IMAGE_TIMEOUT/);
});

test('Markdown handoff preserves UTF-8 and uses a digest path; mismatched types, names and binary payloads fail closed', async t => {
    const storage=await fs.mkdtemp(path.join(os.tmpdir(),'mobile-md-'));
    t.after(()=>fs.rm(storage,{recursive:true,force:true}));
    let data=Buffer.from('# 说明\n\n'+'工作项'.repeat(6000)), mime='text/markdown';
    const server=http.createServer((_req,res)=>{res.writeHead(200,{'content-type':mime}).end(data);});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>{server.closeAllConnections();server.close();});
    const account={...fixture,base:`http://127.0.0.1:${(server.address() as AddressInfo).port}/workspace/`};
    const day=new Date(Date.now()+8*3600000).toISOString().slice(0,10);
    const ref=(name:string)=>day+'/'+createHash('sha256').update(data).digest('hex')+'.'+Buffer.from(name).toString('hex')+'.md';
    const name='开发 文档.MD', valid=ref(name);
    for(const bad of ['../doc.md','note.pdf','test.md.exe','a\\test.md','a\0.md'])assert.equal(validInputImage(ref(bad)),false);
    const local=await materializeInputImage(account,command,valid,storage,Date.now()+5000);
    assert.equal(local.name,name);assert.match(path.basename(local.path),/^[a-f0-9]{64}\.md$/);
    assert.deepEqual(await fs.readFile(local.path),data);
    const get=(reference:string)=>downloadQueueImage(account,'a'.repeat(48),reference,0,Date.now()+5000);
    assert.deepEqual((await get(valid)).bytes,data);
    mime='image/jpeg';await assert.rejects(get(valid),/UNAVAILABLE/);mime='text/markdown';
    data=Buffer.from('changed');await assert.rejects(get(valid),/INVALID_IMAGE/);
    for(const bytes of [Buffer.from([0xff,0xfe]),Buffer.from('a\0b'),Buffer.alloc(1048577,97)]){
        data=bytes;await assert.rejects(get(ref(name)));
    }
});

test('queue handoff verifies digest and JPEG pixels on the exact relay slot without following redirects', async t => {
    const relay = 'a'.repeat(48);
    const jpeg = Buffer.from(encode({width:1,height:1,data:Buffer.from([12,34,56,255])},88).data);
    const ref = (b: Buffer) => '2026-12-11/'+createHash('sha256').update(b).digest('hex');
    const expected = `/workspace/api/v1/computers/pc/queue-images/${relay}?index=2`;
    let bytes = jpeg, redirect = false;
    const requests: string[] = [];
    const server = http.createServer((req,res) => {
        requests.push(req.url ?? '');
        if (req.url !== expected || req.headers.authorization !== 'Bearer fixture-token'
            || req.headers['x-computer-version'] !== '2' || req.headers['x-computer-credential'] !== 'fixture') {
            res.writeHead(403).end(); return;
        }
        if (redirect) { res.writeHead(302,{location:'/unrelated'}).end(); return; }
        res.writeHead(200,{'content-type':'image/jpeg'}).end(bytes);
    });
    await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
    t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
    const account = {...fixture,base:`http://127.0.0.1:${(server.address() as AddressInfo).port}/workspace/`};
    const download = (value: string) => downloadQueueImage(account,relay,value,2,Date.now()+3000);
    const result = await download(ref(jpeg));
    assert.deepEqual(result.bytes,jpeg);
    assert.equal(result.name,'image-3.jpg');
    await assert.rejects(download(ref(Buffer.from('wrong digest'))),/INVALID_IMAGE/);
    bytes = Buffer.from([255,216,255,217]);
    await assert.rejects(download(ref(bytes)),/INVALID_IMAGE/);
    redirect = true;
    await assert.rejects(download(ref(jpeg)),/INPUT_IMAGE_UNAVAILABLE/);
    assert.deepEqual(requests,Array(4).fill(expected));
});
