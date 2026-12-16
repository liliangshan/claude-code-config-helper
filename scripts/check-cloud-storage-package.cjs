/** T18. Run with the minimum host Node: node scripts/check-cloud-storage-package.cjs /path/to/unpacked/extension
 * Tests the actual factory in a fresh process per service. No SDK requests leave this process.
 */
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const Module=require('node:module');
const configs={
    'aws-s3':{region:'us-east-1',bucket:'fixture-images',host:'fixture-images.s3.us-east-1.amazonaws.com'},
    's3-compatible':{region:'auto',bucket:'fixture-images',endpoint:'https://images.invalid',addressingStyle:'path-style',host:'images.invalid'},
    'tencent-cos':{region:'ap-guangzhou',bucket:'fixture-1250000000',host:'fixture-1250000000.cos.ap-guangzhou.myqcloud.com'},
    'aliyun-oss':{region:'oss-cn-hangzhou',bucket:'fixture-images',host:'fixture-images.oss-cn-hangzhou.aliyuncs.com'}
};
let stage='input';
async function check(root,kind){
    let sockets=0,outside=0;
    const block=()=>{sockets++;throw Error('offline');};
    require('node:net').Socket.prototype.connect=block;
    require('node:dns').promises.lookup=block;
    const original=Module._resolveFilename;
    Module._resolveFilename=function(...args){
        const resolved=original.apply(this,args);
        if(!Module.isBuiltin(resolved) && !fs.realpathSync(resolved).startsWith(root+path.sep)) {
            outside++;throw Error('not in VSIX');
        }
        return resolved;
    };
    const load=Module.createRequire(path.join(root,'package.json'));
    const {host,...profile}=configs[kind];
    const aws=kind==='aws-s3'||kind==='s3-compatible';
    const prefix=aws?'X-Amz-':kind==='tencent-cos'?'x-cos-':'x-oss-';
    const signature=aws?'X-Amz-Signature':kind==='tencent-cos'?'q-signature':'x-oss-signature';
    const session=aws?'X-Amz-Security-Token':prefix+'security-token';
    stage='factory';
    const {createObjectStorage}=load('./out/cloudStorage/providers/factory.js');
    const key='fixture/one.png',signSecs=600;
    for(const temporary of [false,true]) {
        stage='construct';
        const creds={accessKeyId:'test-only',secretAccessKey:'offline-test',...(temporary?
            {mode:'temporary',sessionToken:'offline-session',expiresAtMs:Date.now()+3600000}:{mode:'long-term'})};
        const client=createObjectStorage({...profile,kind,name:'fixture',prefix:'fixture/'},creds,{transport:block});
        try {
            stage='sign';
            const signed=await client.signRead(key,signSecs,new AbortController().signal);
            const url=new URL(signed.url);
            stage='validate';
            assert.ok(url.protocol==='https:' && url.host===host && url.pathname===(kind==='s3-compatible'?'/fixture-images/':'/')+key);
            assert.ok(url.searchParams.get(signature));
            assert.ok(url.searchParams.get(session)===(temporary?creds.sessionToken:null));
            assert.equal(signed.expiresAtMs-signed.issuedAtMs,signSecs*1000);
        } finally {client.dispose();}
    }
    stage='boundaries';
    assert.equal(sockets+outside,0);
    const modules=Object.keys(require.cache).filter(file=>file!==__filename);
    assert.ok(modules.every(file=>file.startsWith(root+path.sep)));
    const library=aws?'@aws-sdk/client-s3':kind==='tencent-cos'?'cos-nodejs-sdk-v5':'ali-oss';
    assert.ok(modules.some(file=>file.startsWith(path.join(root,'node_modules',library)+path.sep)));
    if(aws)assert.ok(modules.some(file=>file.includes(path.join('node_modules','@aws-sdk','s3-request-presigner')+path.sep)));
    console.log(JSON.stringify({kind,signatures:2,modules:modules.length,sockets,outside}));
}

function audit(root) {
    stage='package';
    const json=file=>JSON.parse(fs.readFileSync(file,'utf8'));
    const project=path.resolve(__dirname,'..');
    assert.notEqual(root,project);
    const manifest=json(path.join(root,'package.json'));
    const lock=json(path.join(project,'package-lock.json')).packages;
    assert.deepEqual(manifest.dependencies,lock[''].dependencies);
    const names=new Set();
    function walk(dir){
        for(const entry of fs.readdirSync(dir,{withFileTypes:true})) {
            const file=path.join(dir,entry.name);
            assert.ok(!entry.isSymbolicLink());
            if(entry.isDirectory())walk(file);
            else {
                assert.ok(entry.isFile());
                const rel=path.relative(root,file).split(path.sep).join('/');
                assert.ok(!/(^|\/)(\.LLSOAI|\.claude|\.github|\.vscode|\.env[^/]*|__tests__|test|tests|fixtures|__fixtures__|__snapshots__|examples?)(\/|$)|\.(map|ts|snap|vsix|log|pem|key)$|(^|\/)(test|example|[^/]+\.test)\.js$/i.test(rel));
                assert.ok(!/^(src|scripts|design)\/|^package-lock\.json$/.test(rel));
                names.add(rel);
            }
        }
    }
    walk(root);
    assert.ok(names.has('out/extension.js') && names.has('media/cloudStorageSettings.js'));
    stage='production';
    let packages=0;
    const load=Module.createRequire(path.join(root,'package.json'));
    for(const [dir,meta] of Object.entries(lock)) {
        if(!dir)continue;
        if(meta.dev){assert.ok(!names.has(dir+'/package.json'));continue;}
        assert.ok(meta.integrity?.startsWith('sha512-'));
        const actual=json(path.join(root,dir,'package.json'));
        assert.equal(actual.version,meta.version);
        if(actual.main)assert.ok(load.resolve('./'+dir).startsWith(root+path.sep));
        for(const file of fs.readdirSync(path.join(project,dir),{withFileTypes:true})) {
            if(file.isFile() && /^(licen[sc]e|notice|copyright)/i.test(file.name))assert.ok(names.has(dir+'/'+file.name));
        }
        packages++;
    }
    const files=[...names].filter(f=>f.startsWith('node_modules/'));
    for(const file of files) {
        const dir=file.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1];
        assert.ok(dir && lock[dir] && !lock[dir].dev);
        assert.ok(fs.readFileSync(path.join(root,file)).equals(fs.readFileSync(path.join(project,file))));
    }
    console.log(JSON.stringify({node:process.versions.node,packages,dependencyFiles:files.length}));
}

async function main(){
    const root=fs.realpathSync(process.argv[2]);
    if(process.argv[3]==='--probe')return check(root,process.argv[4]);
    audit(root);
    const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'vsix-adapters-'));
    try {
        for (const kind of Object.keys(configs)) {
            stage=kind;
            const env={HOME:dir,USERPROFILE:dir,TMPDIR:dir,TMP:dir,TEMP:dir,CI:'1'};
            if(process.env.SystemRoot)env.SystemRoot=process.env.SystemRoot;
            const result=spawnSync(process.execPath,['--no-global-search-paths',__filename,root,'--probe',kind],
                {env,cwd:dir,encoding:'utf8',timeout:30000});
            if(result.status!==0){
                const phase=/^FAIL (\w+)$/m.exec(result.stderr||'')?.[1];
                stage+=':'+(phase||'worker');throw Error('adapter check failed');
            }
            const row=JSON.parse(result.stdout);
            assert.ok(row.kind===kind && row.signatures===2 && row.outside===0 && row.sockets===0 && Number.isSafeInteger(row.modules));
            console.log(`PASS ${kind}: ${row.modules} modules, 2 signatures, 0 sockets, 0 external loads`);
        }
    } finally {fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});}
}
main().catch(()=>{console.error('FAIL '+stage);process.exitCode=1;});
