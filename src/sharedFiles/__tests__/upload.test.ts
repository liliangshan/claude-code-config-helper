/** @file Exercise actual worker-side compression, scoped file approval snapshots and same-route binary transfer. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import {imageSize} from 'image-size';
import {prepareShare,resolveShare,postShare,SHARE_TIMEOUT} from '../upload';

/** A transparent portrait is scaled on the worker, and small images are not enlarged. */
test('share JPEG preparation caps both edges, strips transparency and never enlarges',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'share-images-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));const {PNG}=require('pngjs');
 for(const [w,h,expected] of [[2000,1200,[1000,600]],[400,1600,[250,1000]],[7,4,[7,4]]] as const){
 const file=path.join(root,'image.png');await fs.writeFile(file,PNG.sync.write(new PNG({width:w,height:h})));const prepared=await prepareShare(await resolveShare(root,file),new AbortController().signal);const size=imageSize(prepared.bytes);assert.equal(size.type,'jpg');assert.deepEqual([size.width,size.height],expected);assert.equal(prepared.mime,'image/jpeg');
 }
});
/** Local substitutions and a remote redirect must never upload a different file or expose controller credentials. */
test('share uploads a bounded Markdown snapshot and accepts only the canonical relative receipt',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'share-md-')), outside=await fs.mkdtemp(path.join(os.tmpdir(),'share-other-'));t.after(async()=>{await fs.rm(root,{recursive:true,force:true});await fs.rm(outside,{recursive:true,force:true})});
 const md='# 项目笔记\n', file=path.join(root,'note.md');await fs.writeFile(file,md);await fs.writeFile(path.join(outside,'outside.md'),md);await fs.symlink(path.join(outside,'outside.md'),path.join(root,'link.md'));await assert.rejects(resolveShare(root,'link.md'),/OUTSIDE/);
 const signal=new AbortController().signal,f=await resolveShare(root,'note.md'),prepared=await prepareShare(f,signal);await fs.writeFile(file,'changed-size');await assert.rejects(prepareShare(f,signal),/FILE_CHANGED/);
 const ref='/workspace/api/v1/shared-files/2026-11-21/'+'a'.repeat(48)+'.md';let mode='ok',requests=0;
 const server=http.createServer(async(req,res)=>{requests++;assert.ok(req.url?.startsWith('/workspace/api/v1/computers/pc/shared-files?'));assert.equal(req.headers.authorization,'Bearer fixture');assert.equal(req.headers['x-computer-credential'],'fixture-device');const chunks=[];for await(const part of req)chunks.push(part);assert.equal(Buffer.concat(chunks).toString(),md);if(mode==='redirect'){res.writeHead(307,{location:'/bad'}).end();return}res.setHeader('content-type','application/json');res.end(JSON.stringify({path:mode==='ok'?ref:'https://example.invalid'+ref}));});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close()});const base='http://127.0.0.1:'+(server.address() as import('net').AddressInfo).port+'/workspace/';const account={base,token:'fixture',expiresAt:Date.now()+60000,userId:'u',computer:{id:'pc',name:'PC',credential:'fixture-device',identityVersion:1}};
 const upload=()=>postShare(account,{workspacePath:'file:///fixture'},prepared,signal);assert.equal(await upload(),ref);mode='absolute';await assert.rejects(upload());mode='redirect';await assert.rejects(upload());assert.equal(requests,3);assert.equal(SHARE_TIMEOUT,600000);
});
