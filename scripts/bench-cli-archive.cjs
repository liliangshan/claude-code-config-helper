/** Offline extraction benchmark. Run after compiling: node --expose-gc scripts/bench-cli-archive.cjs. */
'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {performance} = require('node:perf_hooks');
const {gzipSync} = require('node:zlib');
const {createHash} = require('node:crypto');
const {extractPlatformArchive} = require('../out/cliInstaller/archive');

/** Prepare one ordinary padded tar member. Fixture generation and digest checks are outside the timing window. */
function fixture(size) {
    const content = Buffer.alloc(size, 'offline fixture ');
    const header = Buffer.alloc(512);
    header.write('package/claude'); header.write(size.toString(8).padStart(11,'0')+'\0',124);
    header.fill(32,148,156); header[156]=48;
    header.write(header.reduce((n,b)=>n+b,0).toString(8).padStart(6,'0')+'\0 ',148);
    const tar = Buffer.concat([header,content,Buffer.alloc((512-size%512)%512+1024)]);
    return {bytes:gzipSync(tar,{level:1}),digest:createHash('sha256').update(content).digest('hex')};
}

/** Measure extraction and the maximum excess over a 2 ms heartbeat, including the last partial interval. */
async function sample(dir, input) {
    global.gc?.();
    await new Promise(r=>setImmediate(r));
    const start=performance.now(); let last=start, gap=0;
    const beat=()=>{const now=performance.now();gap=Math.max(gap,now-last);last=now;};
    const timer=setInterval(beat,2);
    let file,elapsed,syncPrefix;
    try {
        const begin=performance.now();
        const pending=extractPlatformArchive(input.bytes,dir,'unix');
        syncPrefix=performance.now()-begin;
        file=await pending;elapsed=performance.now()-start;beat();
    }
    finally {clearInterval(timer);}
    if(createHash('sha256').update(await fs.readFile(file)).digest('hex')!==input.digest) throw Error('Fixture output mismatch');
    return {elapsedMs:+elapsed.toFixed(2),syncPrefixMs:+syncPrefix.toFixed(2),maxLagMs:+Math.max(0,gap-2).toFixed(2)};
}

/** Repeat each size in a private installation tree; nothing is downloaded or executed. */
async function main() {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'archive-bench-'));
    try {
        for(const size of [64*1024,32*1024*1024]) {
            const input=fixture(size), runs=[];
            for(let i=0;i<3;i++) runs.push(await sample(await fs.mkdtemp(path.join(root,'stage-')),input));
            console.log(JSON.stringify({node:process.version,platform:process.platform,arch:process.arch,payloadBytes:size,gzipBytes:input.bytes.length,runs}));
        }
    } finally {await fs.rm(root,{recursive:true,force:true});}
}
main().catch(()=>{console.error('Archive benchmark failed');process.exitCode=1;});
