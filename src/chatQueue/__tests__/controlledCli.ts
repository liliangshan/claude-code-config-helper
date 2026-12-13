/** @file Offline CLI fixture for recording real stream-json stdin frames and referenced file bytes. */
import { spawnSync } from 'node:child_process';
import type { StreamJsonCliAdapter } from '../../chat/cli/cliAdapter';

/** Run an offline child with the real adapter's JSON line; capture bytes as they existed at stdin. */
export function controlledCli(Adapter: typeof StreamJsonCliAdapter) {
    const writes: string[] = [], inputs: Array<{prompt:string; files:string[]}> = [];
    const noop = () => ({dispose(){}});
    const adapter = new Adapter({onChunk:noop,onExit:noop,send:async (line: string) => {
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
    }} as never);
    return {adapter,writes,inputs};
}
