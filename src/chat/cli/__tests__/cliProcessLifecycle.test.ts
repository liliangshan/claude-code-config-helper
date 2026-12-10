/**
 * @file CliProcess 子进程存活判断与强制终止回归测试。
 *
 * 覆盖 B1：此前 `disposeRunningChild()` 用 `child.killed` 判断进程是否退出，
 * 而 `killed` 只表示信号已发送，导致「SIGTERM 1500ms 未退出则 SIGKILL」的兜底
 * 永远不会触发；忽略 SIGTERM 的 CLI 会永远留在系统里。
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { test } from 'node:test';
import { once, EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChatCliConfig } from '../types';

import { installVscodeStub } from '../../__tests__/testUtils/vscodeStub';

installVscodeStub({ values: { claudeCodeConfigHelper: {} } });

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { CliProcess } = require('../cliProcess') as typeof import('../cliProcess');

/**
 * 忽略 SIGTERM 并保持存活的测试子进程脚本。
 *
 * 装好信号处理器后立刻打印 ready，测试必须等到这一行再发信号：
 * Node 启动期（约几十毫秒）还没注册 handler，此时 SIGTERM 会走默认行为直接杀掉进程，
 * 那样就测不到 SIGKILL 兜底了。
 */
const IGNORE_SIGTERM_SCRIPT =
    "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);";

/**
 * 等待子进程 stdout 打印 ready。
 *
 * @param child 目标子进程。
 */
function waitForReady(child: ChildProcessWithoutNullStreams): Promise<void> {
    return new Promise<void>((resolve) => {
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (text: string) => {
            if (text.includes('ready')) resolve();
        });
    });
}

/**
 * 把一个真实子进程塞进 CliProcess 实例，跳过需要真实 CLI 路径的 start()。
 *
 * @param instance 目标 CliProcess 实例。
 * @param child    已 spawn 的子进程。
 */
function attachChild(instance: InstanceType<typeof CliProcess>, child: ChildProcessWithoutNullStreams): void {
    const internal = instance as unknown as {
        child: ChildProcessWithoutNullStreams;
        childExited: boolean;
        status: string;
        bindChildEvents: (c: ChildProcessWithoutNullStreams) => void;
    };
    internal.status = 'running';
    internal.childExited = false;
    internal.child = child;
    internal.bindChildEvents(child);
}

/** Switching workspace permission mode must replace, not reuse, a child launched under the other policy. */
test('CLI reuse respects permission changes in either direction', () => {
    const cli = new CliProcess() as any;
    const config = { cwd: '/fixture', cliPath: 'fixture', transport: 'streamJsonStdio', cliEnv: {}, cliArgs: [] };
    for (const mode of ['acceptEdits', 'bypassPermissions']) {
        cli.currentConfig = { ...config, permissionMode: mode }; cli.isRunning = () => true;
        assert.equal(cli.isRunningWithConfig({ ...config, permissionMode: mode }), true);
        assert.equal(cli.isRunningWithConfig({ ...config, permissionMode: mode === 'acceptEdits' ? 'bypassPermissions' : 'acceptEdits' }), false);
        const args: string[] = cli.buildStreamJsonArgs([]);
        assert.equal(args.includes('--dangerously-skip-permissions'), mode === 'bypassPermissions');
    }
});

test('stop(): waits for an owned child ignoring SIGTERM and escalates on POSIX', {skip:process.platform==='win32'}, async () => {
    const proc = new CliProcess();
    const child = spawn(process.execPath, ['-e', IGNORE_SIGTERM_SCRIPT], { stdio: 'pipe' });
    await waitForReady(child);
    attachChild(proc, child);

    const started = Date.now();
    const stopping = proc.stop();
    await assert.rejects(proc.send('not-admitted'), /关闭/);
    assert.equal(proc.isRunning(),true);
    await stopping;
    // Assert the exit evidence, not just that SIGTERM was delivered.
    assert.ok(Date.now() - started < 3000, 'stop() 不应长时间挂起');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.notEqual(child.exitCode === null && child.signalCode === null, true, '子进程应已被强制终止');
    assert.equal(child.signalCode, 'SIGKILL');
});

test('send(): 进程已退出时返回 reject 而非抛未捕获的 EPIPE', async () => {
    const proc = new CliProcess();
    const child = spawn(process.execPath, ['-e', 'process.exit(0);'], { stdio: 'pipe' });
    attachChild(proc, child);
    await new Promise((resolve) => child.once('exit', resolve));

    await assert.rejects(() => proc.send('{"type":"user"}'), /进程未运行/);
});

/** Exercise the write callback contract, including backpressure and early closure, without a CLI. */
test('backpressure writes once; close rejects unknown delivery and cleans listeners', async () => {
    for (const interrupted of [true, false]) {
        const proc = new CliProcess();
        const child = new EventEmitter(), stdin = new EventEmitter();
        let writes = 0, callback!: (err?: Error) => void;
        Object.assign(stdin, { writable: true, write: (_:string, cb:typeof callback) => { writes++; callback=cb; return false; } });
        Object.assign(child, {stdin}); Object.assign(proc, {child,status:'running'});
        const phases: string[] = [];
        const pending = proc.send('fixture', phase => phases.push(phase)); stdin.emit('drain');
        assert.deepEqual(phases, ['attempted']);
        if (interrupted) {stdin.emit('close'); await assert.rejects(pending,/结果未知/);} else {callback();await pending;}
        callback();assert.equal(writes,1);assert.equal(child.listenerCount('exit'),0);
        assert.deepEqual(phases, interrupted ? ['attempted'] : ['attempted', 'confirmed']);
        for (const event of ['close','error','writable','drain']) assert.equal(stdin.listenerCount(event),0);
    }
});

test('closed stdin rejects without a timer, write or waiting listener', async () => {
    const proc = new CliProcess(); const stdin = Object.assign(new EventEmitter(), { writable:false,write:()=>assert.fail('unexpected write') });
    Object.assign(proc, {child:{stdin},status:'running'});
    const phases: string[] = [];
    await assert.rejects(proc.send('fixture', phase => phases.push(phase)),/stdin 已关闭/);
    assert.deepEqual(phases, []); assert.deepEqual(stdin.eventNames(),[]);
});

/** Use a temporary fake executable; the user's selected CLI/settings and upstream are never used. */
test('local and guarded launches reject before running; a corrected path can start with first-frame delivery', {skip:process.platform==='win32'}, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(),'ccai-spawn-'));
    const proc = new CliProcess(), states:string[]=[];
    const cfg:ChatCliConfig={enabled:true,cwd:dir,cliPath:path.join(dir,'not-yet-present'),cliArgs:[],cliEnv:{},transport:'streamJsonStdio'};
    proc.onStatus(status=>states.push(status));
    try {
        for (const guard of [undefined,()=>true]) {
            states.length=0;await assert.rejects(proc.start(cfg,guard),{code:'ENOENT'});
            assert.deepEqual(states,['starting','error']);assert.equal(proc.isRunning(),false);await proc.stop();
        }
        await fs.writeFile(cfg.cliPath,'#!/bin/sh\nprintf "ready\\n"\nwhile read -r line; do printf "ack\\n"; done\n',{mode:0o700});
        let resolveReady!:()=>void; const ready=new Promise<void>(r=>{resolveReady=r;});
        states.length=0; await proc.start(cfg,undefined,()=>{proc.onChunk(chunk=>{if(chunk.text.includes('ready'))resolveReady();});});
        await ready;assert.deepEqual(states,['starting','running']);assert.ok(proc.isRunning());
        const a=proc.close();assert.equal(a,proc.close());await a;assert.equal(proc.getStatus(),'idle');
        await assert.rejects(proc.start(cfg),/已释放/);
    } finally {await proc.close();await fs.rm(dir,{recursive:true,force:true});}
});

/** A handled Ctrl-C does not prove exit or justify suppressing a later crash of the same instance. */
test('SIGINT survivor stays live; a subsequent nonzero exit is not cancellation', {skip:process.platform==='win32'}, async () => {
    const proc=new CliProcess(); const child=spawn(process.execPath,['-e',"process.on('SIGINT',()=>console.log('handled'));process.stdin.once('data',()=>process.exit(17));console.log('ready');"],{stdio:'pipe'});
    try {
        await waitForReady(child);attachChild(proc,child);
        const handled=once(child.stdout,'data');proc.cancel();await handled;
        assert.equal(child.killed,true);assert.equal(proc.isRunning(),true);
        const exit=new Promise<import('../types').CliExitEvent>(resolve=>proc.onExit(resolve));
        await proc.send('end');const result=await exit;assert.equal(result.code,17);assert.equal(result.cancelled,false);assert.equal(proc.isRunning(),false);
    } finally {await proc.close();}
});

test('重启后旧进程迟到的退出事件不会污染新进程的存活状态', async () => {
    const proc = new CliProcess();
    const oldChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'pipe' });
    attachChild(proc, oldChild);

    // 杀掉旧进程但不同步等待；随后立刻换成新进程（模拟重启），
    // 旧进程的退出事件晚于新进程 spawn 才到达。
    oldChild.kill('SIGKILL');
    const newChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'pipe' });
    attachChild(proc, newChild);

    // 等旧进程的退出事件派发完，再确认新进程状态未被污染。
    await new Promise((resolve) => oldChild.once('exit', resolve));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const internal = proc as unknown as { childExited: boolean };
    assert.equal(internal.childExited, false, '旧进程的退出事件不应把新进程标记为已退出');
    await proc.send('{"type":"user"}');
    newChild.kill('SIGKILL');
});
