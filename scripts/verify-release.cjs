/** @file Offline release gate: run compiled tests and all three audit matrices in an isolated project copy. */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const project = path.resolve(__dirname, '..');

/** Copy only build and test inputs, never user settings, logs, credentials, Git state or old packages. */
function prepare(root) {
    const work = path.join(root, 'work');
    fs.mkdirSync(work);
    for (const item of ['out','src','media','resources','fixtures','scripts','node_modules','package.json','README.md',
        ...fs.readdirSync(project).filter(n => /^package\.nls(?:\.[\w-]+)?\.json$/.test(n))]) {
        fs.cpSync(path.join(project,item), path.join(work,item), {recursive:true, verbatimSymlinks:true});
    }
    const home = path.join(root,'home'), tmp = path.join(root,'tmp'), cli = path.join(root,'cli');
    for (const dir of [home,tmp,cli]) fs.mkdirSync(dir);
    const env = {PATH:process.env.PATH, HOME:home, USERPROFILE:home, TMPDIR:tmp, TMP:tmp, TEMP:tmp, CLAUDE_CONFIG_DIR:cli, CI:'1'};
    for (const key of ['SystemRoot','ComSpec','PATHEXT','CHROME_BIN']) if (process.env[key]) env[key] = process.env[key];
    if (process.platform === 'win32') {
        env.APPDATA = path.join(home,'Roaming'); env.LOCALAPPDATA = path.join(home,'Local');
        fs.mkdirSync(env.APPDATA); fs.mkdirSync(env.LOCALAPPDATA);
    }
    return {cwd:work,env};
}

/** All stages must run and produce their own complete summary. Never relay raw test output. */
function check(options, name, args, count) {
    const result = spawnSync(process.execPath,args,{...options,encoding:'utf8',maxBuffer:32*1024*1024,timeout:300000});
    const output = result.stdout || '';
    let total, passed, skipped = 0;
    if (name === 'node') {
        const field = key => Number(output.match(new RegExp('^# '+key+' (\\d+)$','m'))?.[1]);
        total=field('tests'); passed=field('pass'); skipped=field('skipped');
    } else {
        let row; try { row=JSON.parse(output.trimEnd().split('\n').pop()); } catch { /* Missing summary fails closed. */ }
        total=row?.total; passed=row?.passed ?? (row?.observed - row?.failed);
    }
    const ok=result.status===0 && Number.isInteger(total) && total>0 && passed>0 && passed+skipped===total && (!count || total===count);
    const locations = ok || name !== 'node' ? [] : [...new Set([...output.matchAll(/\blocation: [^\n]*?\/out\/([\w/.-]+\.test\.js:\d+):\d+/g)].map(match=>match[1]))];
    console.log(JSON.stringify({stage:name,ok,total,passed,skipped,...(locations.length ? {locations} : {})}));
    if (!ok) process.exitCode=1;
}

/** Run unit tests even when optional native CLI integrations are unavailable; a missing browser fails V04. */
function main() {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'ccai-release-'));
    try {
        const options=prepare(root);
        check(options,'node',['--test','--test-reporter=tap','out/**/*.test.js']);
        check(options,'V02',['scripts/verify-relay-matrix.cjs'],21);
        check(options,'V04',['scripts/check-browser-origins.cjs'],21);
        check(options,'V06',['scripts/verify-remote-compat.cjs'],32);
    } finally { fs.rmSync(root,{recursive:true,force:true,maxRetries:4}); }
}
try { main(); } catch { console.error('Offline release gate could not prepare or close its isolated workspace.'); process.exitCode=1; }
