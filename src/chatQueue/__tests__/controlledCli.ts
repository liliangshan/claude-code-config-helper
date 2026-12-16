/** @file Offline CLI fixture for recording real stream-json stdin frames and referenced file bytes. */
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { CliWriteObserver } from '../../chat/cli/types';
import type { StreamJsonCliAdapter } from '../../chat/cli/cliAdapter';

/** Stop exactly one write at a named boundary, without waiting an arbitrary number of ms. */
export function writeBarrier() {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    return {entered, release, async hold() { enter(); await wait; }};
}

interface WritePlan {
    before?: ReturnType<typeof writeBarrier>;
    attempted?: ReturnType<typeof writeBarrier>;
    callback?: ReturnType<typeof writeBarrier>;
    outcome?: 'reject' | 'confirm' | 'callbackError' | 'exit';
}

/** Run an offline child with the real adapter's JSON line; capture bytes as they existed at stdin. */
export function controlledCli(Adapter: typeof StreamJsonCliAdapter) {
    const writes: string[] = [], inputs: Array<{prompt:string; files:string[]}> = [];
    const phases: Array<Parameters<CliWriteObserver>[0]> = [];
    const plans: WritePlan[] = [];
    let exits = 0, errors = 0;
    // Do not import vscode before the caller installs its test stub.
    const {CliProcess} = require('../../chat/cli/cliProcess') as typeof import('../../chat/cli/cliProcess');
    const transport = new CliProcess();
    function receive(line: string) {
        const child = spawnSync(process.execPath,['-e',String.raw`
            const fs = require('node:fs');
            const message = JSON.parse(fs.readFileSync(0,'utf8'));
            if (message.type !== 'user' || message.message.role !== 'user') process.exit(2);
            const prompt = message.message.content[0].text;
            const files = [];
            for (const match of prompt.split('\n')[0].matchAll(/@("(?:[^"\\]|\\.)*"|\S+)/g)) {
                const ref = match[1][0] === '"' ? JSON.parse(match[1]) : match[1];
                files.push(fs.readFileSync(ref.replace(/#\d+(?:-\d+)?$/, '')).toString('base64'));
            }
            process.stdout.write(JSON.stringify({prompt,files}));
        `], {input:line+'\n',encoding:'utf8',timeout:5000});
        if (child.status !== 0) throw new Error('Controlled CLI rejected input');
        const record = JSON.parse(child.stdout) as typeof inputs[number];
        writes.push(record.prompt); inputs.push(record);
    }
    // Use the real send/writeLine observer and close/error race. Only the pipe and its
    // callback are synthetic; the frame ledger is populated by the independent child above.
    const cli = {
        onChunk: transport.onChunk.bind(transport), onExit: transport.onExit.bind(transport),
        async send(line: string, observe?: CliWriteObserver) {
            const plan = plans.shift() ?? {};
            if (plan.before) await plan.before.hold();
            const child = new EventEmitter();
            const stdin = Object.assign(new EventEmitter(), {
                writable: plan.outcome !== 'reject',
                write(data: string, done: (error?: Error) => void) {
                    const deliver = async () => {
                        if (plan.attempted) await plan.attempted.hold();
                        receive(data);
                        if (plan.callback) await plan.callback.hold();
                        if (plan.outcome === 'exit') {
                            exits++;
                            child.emit('exit', 1, null);
                            transport['emitter'].emit('exit', {code:1,signal:null,exitedAt:Date.now()});
                            done(); // Late success must not turn an unknown write into a confirmation.
                        } else if (plan.outcome === 'callbackError') {
                            errors++; done(new Error('Fixture pipe callback failed'));
                        } else done();
                    };
                    void deliver().catch(done);
                    return false; // Backpressure must not cause a second write.
                }
            });
            Object.assign(child,{stdin});
            Object.assign(transport,{child,status:'running'});
            try {
                await transport.send(line,phase=>{ phases.push(phase); observe?.(phase); });
            } finally {
                if (transport['child'] === child) Object.assign(transport,{child:undefined,status:'idle'});
            }
        }
    };
    const adapter = new Adapter(cli as never);
    return {adapter,writes,inputs,phases,plan:(plan: WritePlan)=>{plans.push(plan);},
        counts:()=>({attempted:phases.filter(p=>p==='attempted').length,confirmed:phases.filter(p=>p==='confirmed').length,
            stdin:inputs.length,callbackErrors:errors,exits})};
}
