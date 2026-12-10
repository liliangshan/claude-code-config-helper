/** @file Offline extraction regressions: use inert tar members, private staging and an installer verifier stub. */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {extractPlatformArchive} from '../archive';
import {CliInstaller} from '../install';

/** Build a regular inert tar member and its block padding; no commands or external packages. */
function member(name: string, data: Buffer): Buffer {
    const header = Buffer.alloc(512);
    header.write(name); header.write(data.length.toString(8).padStart(11,'0')+'\0',124);
    header.fill(32,148,156); header[156]=48;
    header.write(header.reduce((n,b)=>n+b,0).toString(8).padStart(6,'0')+'\0 ',148);
    return Buffer.concat([header,data,Buffer.alloc((512-data.length%512)%512)]);
}
const binary = Buffer.alloc(256*1024+17, 'inert fixture');
const tar = Buffer.concat([member('package/docs/readme',Buffer.from('fixture')),member('package/claude',binary),Buffer.alloc(1024)]);
const archive = gzipSync(tar);

test('R21 async extraction retains exact bytes, padding, extra members and executable mode',async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'r21-output-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const file=await extractPlatformArchive(archive,root,'unix');
    assert.ok((await fs.readFile(file)).equals(binary));assert.equal(await fs.readFile(path.join(root,'package/docs/readme'),'utf8'),'fixture');
    if(process.platform!=='win32') assert.equal((await fs.stat(file)).mode & 0o777,0o700);
});

/** Use the same limit enforcement as production with a smaller ceiling; never allocate a near-limit fixture. */
test('R21 expanded byte ceiling includes the trailer, accepts the exact boundary and rejects one byte over',async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'r21-limit-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const extract=extractPlatformArchive as (b:Buffer,dir:string,p:string,opts:{maxOutputBytes:number})=>Promise<string>;
    const dir=await fs.mkdtemp(path.join(root,'stage-'));
    assert.ok(await extract(archive,dir,'unix',{maxOutputBytes:tar.length}));
    await assert.rejects(extract(archive,await fs.mkdtemp(path.join(root,'stage-')),'unix',{maxOutputBytes:tar.length-1}),/limit/i);
});

for(const kind of ['truncated gzip','truncated tar','corrupt checksum','entry limit','cancel'] as const) test(`R21 ${kind}: installer leaves previous files and no lock or staging`,async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'r21-install-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    let bytes=archive;
    if(kind==='truncated gzip') bytes=archive.subarray(0,archive.length-5);
    if(kind==='truncated tar') bytes=gzipSync(tar.subarray(0,tar.length-1023));
    if(kind==='corrupt checksum'){const damaged=Buffer.from(tar);damaged[0]^=1;bytes=gzipSync(damaged);}
    if(kind==='entry limit') bytes=gzipSync(Buffer.concat([member('package/claude',Buffer.from('fixture')),...Array.from({length:2048},(_,i)=>member(`package/f${i}`,Buffer.alloc(0))),Buffer.alloc(1024)]));
    const ac=new AbortController();let probes=0;
    const installer=new CliInstaller({download:async()=>bytes,verify:async()=>{probes++;return '1.2.3';}});
    const release={version:'1.2.3',packageName:'@anthropic-ai/claude-code-darwin-arm64',url:'https://registry.npmjs.org/fixture.tgz',integrity:'sha512-'+createHash('sha512').update(bytes).digest('base64')};
    await fs.writeFile(path.join(root,'previous'),'untouched');
    await assert.rejects(installer.install(release,root,ac.signal,()=>{},()=>{if(kind==='cancel')setImmediate(()=>ac.abort());}));
    assert.equal(probes,0);assert.deepEqual(await fs.readdir(root),['previous']);assert.equal(await fs.readFile(path.join(root,'previous'),'utf8'),'untouched');
});
