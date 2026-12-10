#!/usr/bin/env node
/** @file V03 controlled client. Only fixed fixture traffic to its assigned loopback relay, no output of addresses or input. */
'use strict';
const http = require('node:http');
const {createInterface} = require('node:readline');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** Only this test's working directory receives a digest of the supplied endpoint, never its path or token. */
function main() {
    if (process.argv.includes('--version')) { process.stdout.write('2.1.303\n'); return; }
    const base = new URL(process.env.ANTHROPIC_BASE_URL);
    if (process.env.V03_LOCAL_FIXTURE !== '1' || base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || !base.port || base.search || base.hash || base.username || base.password) throw Error('invalid fixture endpoint');
    fs.appendFileSync(path.join(process.cwd(), 'launches.txt'),createHash('sha256').update(base.href).digest('hex')+'\n',{mode:0o600});
    createInterface({input:process.stdin}).on('line', line=>{
        if (JSON.parse(line).type !== 'user') return;
        const req=http.request(new URL(base.href+'/v1/messages'),{method:'POST',agent:false,timeout:8000},res=>{
            res.resume();res.once('end',()=>process.stdout.write(JSON.stringify({type:'result',subtype:res.statusCode===200?'success':'error',is_error:res.statusCode!==200,result:'fixture receipt'})+'\n'));
            res.on('error',()=>{process.exitCode=2;});
        });
        req.on('error',()=>{process.exitCode=2;});req.on('timeout',()=>req.destroy());
        req.end(JSON.stringify({model:'fixture',messages:[{role:'user',content:'fixture'}],max_tokens:8}));
    });
}
try { main(); } catch { process.exitCode=2; }
