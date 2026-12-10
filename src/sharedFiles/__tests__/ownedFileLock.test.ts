/** @file R19: real isolated lock owners; no real installer, image provider or workspace is used. */
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {ImageFileLock} from '../../imageTools/storage';
import {ImageConfigStore} from '../../imageTools/configStore';
import {defaultImageConfig} from '../../imageTools/types';
import {OwnedFileLock} from '../ownedFileLock';
import {ArtifactIndex} from '../../artifacts/index';
import {CliInstaller} from '../../cliInstaller/install';

/** Create one real, canonical, private directory per test (including on macOS). */
async function fixture(t: TestContext) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'r19-lock-')));
    t.after(() => fs.rm(root, {recursive:true, force:true}));
    return root;
}
const release = {version:'1.2.3', packageName:'@anthropic-ai/claude-code-darwin-arm64', url:'https://registry.npmjs.org/fixture.tgz',integrity:'unused'};
const grant = 'fixture';
const indexFor = (root:string) => new ArtifactIndex(root,grant,'fixture-key',()=>{});
const event = {call:'fixture-call',name:'Write',input:{file_path:'note.md'},content:null};

/** Exit the isolated child inside the real critical section; no production process or service is stopped. */
for (const kind of ['installer','image','artifact'] as const) test(`R19 ${kind}: recover only after the actual owner exits`, async t => {
    const root = await fixture(t); await fs.writeFile(path.join(root,'note.md'),'fixture');
    const index = indexFor(root); await index.list(0);
    const lock = kind === 'installer' ? path.join(root,'.install.lock') : kind === 'image' ? path.join(root,'config.lock')
        : path.join(root,'.LLSOAI','artifacts',createHash('sha256').update(grant).digest('hex'),'.lock');
    const code = kind === 'installer' ? `const {CliInstaller}=require(process.argv[1]);await new CliInstaller({download:async()=>process.exit(17),verify:async()=>undefined}).install(JSON.parse(process.argv[4]),process.argv[2],new AbortController().signal,()=>{});`
        : kind === 'image' ? `const {ImageFileLock}=require(process.argv[1]);await new ImageFileLock(process.argv[3]).acquire();process.exit(17);`
        : `const {ArtifactIndex}=require(process.argv[1]),fs=require('node:fs');const i=new ArtifactIndex(process.argv[2],'fixture','fixture-key',()=>{if(fs.existsSync(process.argv[3]))process.exit(17);});await i.capture(JSON.parse(process.argv[4]));`;
    const module = require.resolve(kind==='installer'?'../../cliInstaller/install':kind==='image'?'../../imageTools/storage':'../../artifacts/index');
    const child = spawnSync(process.execPath,['-e',`(async()=>{${code}})().catch(()=>process.exit(18));`,module,root,lock,JSON.stringify(kind==='installer'?release:event)],{stdio:'ignore',timeout:10000});
    assert.equal(child.status,17);assert.ok(await fs.lstat(lock));
    const markers=await fs.readdir(lock);
    if(markers.some(name=>name.startsWith('owner-unknown-'))) {
        // Unsupported host/namespace: keep even a genuine orphan, rather than guessing from its PID.
        await assert.rejects(new OwnedFileLock(lock).acquire(),/Lock retained/);
        assert.deepEqual(await fs.readdir(lock),markers);return;
    }
    if(kind==='installer') {
        let calls=0;const client=new CliInstaller({download:async()=>{calls++;throw Error('fixture download');},verify:async()=>undefined});
        await assert.rejects(client.install(release,root,new AbortController().signal,()=>{}),/fixture download/);assert.equal(calls,1);
    } else if(kind==='image') {const owner=new ImageFileLock(lock);await owner.acquire();await owner.check();await owner.release();}
    else {assert.ok(await index.capture(event));assert.equal((await index.list(0)).items.length,1);}
    await assert.rejects(fs.lstat(lock),{code:'ENOENT'});
});

test('R19 installer staging cleanup failure still releases its lock',async t=>{
    const root=await fixture(t);const api=require('node:fs/promises') as typeof fs,rm=api.rm.bind(api);
    t.mock.method(api,'rm',async (file:Parameters<typeof fs.rm>[0],opts:Parameters<typeof fs.rm>[1])=>{
        if(String(file).startsWith(path.join(root,'.staging-'))) throw Error('fixture cleanup failure');return rm(file,opts);
    });
    const client=new CliInstaller({download:async()=>{throw Error('fixture download');},verify:async()=>undefined});
    await assert.rejects(client.install(release,root,new AbortController().signal,()=>{}),/fixture cleanup failure/);
    await assert.rejects(fs.lstat(path.join(root,'.install.lock')),{code:'ENOENT'});
});

test('R19 concurrent image releases cannot unlink twice or release a successor',async t=>{
    const file=path.join(await fixture(t),'config.lock'), owner=new ImageFileLock(file);await owner.acquire();
    await Promise.all([owner.release(),owner.release()]);const next=new ImageFileLock(file);await next.acquire();
    await owner.release();await next.check();await next.release();
});

/** All three public callers must leave unfamiliar locks untouched, even if their timestamp is old. */
for (const kind of ['installer','image','artifact'] as const) test(`R19 ${kind}: legacy lock is retained with recovery guidance`,async t=>{
    const root=await fixture(t), index=indexFor(root); await index.list(0);
    const lock=kind==='installer'?path.join(root,'.install.lock'):kind==='image'?path.join(root,'config.lock'):
        path.join(root,'.LLSOAI','artifacts',createHash('sha256').update(grant).digest('hex'),'.lock');
    const legacy=JSON.stringify({pid:2147483647,startedAt:1});await fs.writeFile(lock,legacy);await fs.utimes(lock,1,1);
    const run=kind==='installer'?new CliInstaller({download:async()=>assert.fail('unexpected download'),verify:async()=>undefined}).install(release,root,new AbortController().signal,()=>{}):
        kind==='image'?new ImageFileLock(lock).acquire():index.cleanup();
    await assert.rejects(run,(e:Error & {detail?:{message?:string}})=>/all writers/.test(e.detail?.message??e.message));
    assert.equal(await fs.readFile(lock,'utf8'),legacy);
});

/** Simulate a temporary-file publication failure: cleanup of an image draft may also fail synchronously. */
test('R19 image draft cleanup failure cannot strand the configuration lock',async t=>{
    const root=await fixture(t);const secrets={get:async()=>undefined,store:async()=>{},delete:()=>{throw Error('fixture cleanup failure');}};
    const store=new ImageConfigStore(root,secrets,{} as never);t.after(()=>store.dispose());
    const api=require('node:fs/promises') as typeof fs, rename=api.rename.bind(api);
    t.mock.method(api,'rename',async(from:Parameters<typeof fs.rename>[0],to:Parameters<typeof fs.rename>[1])=>{
        if(path.basename(String(to))==='config.json') throw Error('fixture publish failure'); return rename(from,to);
    });
    await assert.rejects(store.save({expectedRevision:0,config:{...defaultImageConfig()},keyAction:'replace',apiKey:'fixture'}),/fixture cleanup failure/);
    await assert.rejects(fs.lstat(path.join(root,'image-generation','config.lock')),{code:'ENOENT'});
});

/** Artifact publication must release its lock even when both rename and cleanup of the private temp fail. */
test('R19 artifact staging failure releases the lock and the next capture can commit',async t=>{
    const root=await fixture(t);await fs.writeFile(path.join(root,'note.md'),'fixture');const index=indexFor(root);
    const api=require('node:fs/promises') as typeof fs, rename=api.rename.bind(api),unlink=api.unlink.bind(api);
    const ren=t.mock.method(api,'rename',async(from:Parameters<typeof fs.rename>[0],to:Parameters<typeof fs.rename>[1])=>{
        if(path.basename(String(to))==='index.json') throw Error('fixture publish failure');return rename(from,to);
    });
    const del=t.mock.method(api,'unlink',async(file:Parameters<typeof fs.unlink>[0])=>{
        if(String(file).endsWith('.tmp')) throw Error('fixture cleanup failure');return unlink(file);
    });
    try {await assert.rejects(index.capture(event),/fixture publish failure/);} finally {ren.mock.restore();del.mock.restore();}
    assert.ok(await index.capture(event));assert.equal((await index.list(0)).items.length,1);
});

/** Releasing twice is one unlink, after close; a failed directory removal can be retried by this owner only. */
for (const name of ['.install.lock','config.lock','.lock']) test(`R19 ${name}: close before deletion, retry and repeated release`,async t=>{
    const file=path.join(await fixture(t),name), lock=new OwnedFileLock(file);
    const api=require('node:fs/promises') as typeof fs, open=api.open.bind(api),unlink=api.unlink.bind(api),rmdir=api.rmdir.bind(api);
    let closed=false,removals=0,fail=true;
    t.mock.method(api,'open',async(...args:Parameters<typeof fs.open>)=>{
        const handle=await open(...args);if(path.dirname(String(args[0]))===file){const close=handle.close.bind(handle);
            t.mock.method(handle,'close',async()=>{await close();closed=true;});}return handle;
    });
    t.mock.method(api,'unlink',async(p:Parameters<typeof fs.unlink>[0])=>{if(path.dirname(String(p))===file){assert.ok(closed);removals++;}return unlink(p);});
    t.mock.method(api,'rmdir',async(p:Parameters<typeof fs.rmdir>[0])=>{if(p===file&&fail){fail=false;throw Error('fixture busy');}return rmdir(p);});
    await lock.acquire();await assert.rejects(lock.release(),/Lock retained/);
    await assert.rejects(new OwnedFileLock(file).acquire(),/Lock retained/);
    await Promise.all([lock.release(),lock.release()]);assert.equal(removals,1);
    const next=new OwnedFileLock(file);await next.acquire();await lock.release();await next.check();await next.release();
});

/** A live PID, changed directory identity, or different boot/namespace is never grounds for takeover. */
test('R19 refuse live, foreign and substituted owners',async t=>{
    const file=path.join(await fixture(t),'lock'),owner=new OwnedFileLock(file);await owner.acquire();
    await assert.rejects(new OwnedFileLock(file).acquire(),/Lock retained/);
    const [original]=await fs.readdir(file), foreign='owner-unknown-'+original.split('-').slice(2).join('-');
    if(foreign!==original){await fs.rename(path.join(file,original),path.join(file,foreign));
        await assert.rejects(new OwnedFileLock(file).acquire(),/Lock retained/);assert.deepEqual(await fs.readdir(file),[foreign]);}
    await fs.rename(file,file+'.old');const next=new OwnedFileLock(file);await next.acquire();
    await assert.rejects(owner.release(),/Lock retained/);await next.check();await next.release();
});

/** Start two recoverers from the same observed orphan. Only the winner may remove its marker and enter. */
test('R19 competing recoverers admit one successor and leave it owned', async t => {
    const file = path.join(await fixture(t), 'lock');
    const modulePath = require.resolve('../ownedFileLock');
    const child = spawnSync(process.execPath, ['-e',
        `new (require(process.argv[1]).OwnedFileLock)(process.argv[2]).acquire().then(()=>process.exit(17),()=>process.exit(18))`,
        modulePath, file], {stdio:'ignore', timeout:10000});
    assert.equal(child.status, 17);
    const [marker] = await fs.readdir(file);
    const a = new OwnedFileLock(file), b = new OwnedFileLock(file);
    const results = await Promise.allSettled([a.acquire(), b.acquire()]);
    if (marker.startsWith('owner-unknown-')) {
        assert.ok(results.every(r => r.status === 'rejected')); assert.deepEqual(await fs.readdir(file), [marker]); return;
    }
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    const [winner, loser] = results[0].status === 'fulfilled' ? [a,b] : [b,a];
    await loser.release(); await winner.check(); await winner.release();
});
