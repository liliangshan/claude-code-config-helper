/** Host-local ownership evidence. Never store hardware IDs or assume a PID identifies a different boot. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { uptime } from 'node:os';

export interface LockHost {
    /** Original, boot-bound v1 scope. */
    scope: string;
    /** Separate digests; the host digest includes the PID namespace. */
    host?: string;
    boot?: string;
    /** Only an extra condition for explicit legacy recovery, never proof of death. */
    started?: number;
}

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const hash = (value:string) => createHash('sha256').update(value).digest('hex');
const short = (value:string) => hash(value).slice(0,32);
const command = async (file:string, args:string[]) => (await promisify(execFile)(file,args,
    {timeout:3500,maxBuffer:65536,windowsHide:true})).stdout.trim();

/** Keep the original scope compatible. Neither a hostname nor the UI client's machine ID identifies a remote host. */
async function detect(chat:boolean):Promise<LockHost> {
    let boot='', namespace='', machine='', started=0;
    if (process.platform==='linux') {
        boot=(await fs.readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
        namespace=await fs.readlink('/proc/self/ns/pid');
        if (!/^pid:\[\d+\]$/.test(namespace)) return {scope:'unknown'};
        if (chat) {
            const id=await fs.readFile('/etc/machine-id','utf8').catch(()=> '');
            if (/^[a-f0-9]{32}$/i.test(id.trim())) machine=id.trim();
            const stat=await fs.readFile('/proc/stat','utf8').catch(()=> '');
            started=Number(/^btime (\d+)$/m.exec(stat)?.[1])*1000;
        }
    } else if (process.platform==='darwin') {
        boot=await command('/usr/sbin/sysctl',['-n','kern.bootsessionuuid']);
        namespace='darwin';
        if (chat) {
            const device=await command('/usr/sbin/ioreg',['-rd1','-c','IOPlatformExpertDevice']).catch(()=> '');
            machine=/"IOPlatformUUID"\s*=\s*"([\da-f-]{36})"/i.exec(device)?.[1] ?? '';
            const time=await command('/usr/sbin/sysctl',['-n','kern.boottime']).catch(()=> '');
            started=Number(/\bsec\s*=\s*(\d+)/.exec(time)?.[1])*1000;
        }
    } else if (chat && process.platform==='win32') {
        // Use the immutable Kernel-General startup event, not Date.now() - uptime (clock adjustments).
        const root=process.env.SystemRoot;
        if (!root || !path.win32.isAbsolute(root)) return {scope:'unknown'};
        const script = ["$ErrorActionPreference='Stop'",
            "$machine=(Get-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography' -Name MachineGuid).MachineGuid",
            "$boot=Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-Kernel-General'; Id=12} -MaxEvents 1",
            "[Console]::WriteLine($machine + '|' + $boot.TimeCreated.ToUniversalTime().Ticks + '|' + $boot.RecordId)"].join(';');
        const result=await command(path.win32.join(root,'System32','WindowsPowerShell','v1.0','powershell.exe'),
            ['-NoLogo','-NonInteractive','-NoProfile','-Command',script]);
        const [id,ticks,record,...rest]=result.split('|');
        if (rest.length || !uuid.test(id) || !/^\d{18}$/.test(ticks) || !/^[1-9]\d*$/.test(record)) return {scope:'unknown'};
        machine=id; namespace='win32'; boot=`${ticks}:${record}`;
        started=Number((BigInt(ticks)-621355968000000000n)/10000n);
        // A stale event log or a late startup entry cannot establish the current boot.
        if (Math.abs(Date.now()-uptime()*1000-started)>120000) return {scope:'unknown'};
    } else return {scope:'unknown'};
    if (process.platform!=='win32' && !uuid.test(boot)) return {scope:'unknown'};
    const scope=hash(`${namespace}:${boot.toLowerCase()}`);
    if (!(/^[a-f0-9]{32}$/i.test(machine) || uuid.test(machine)) || /^(0+|f+)$/i.test(machine.replace(/-/g,''))) return {scope};
    return {scope, host:short(`chat-lock-v2:${namespace}:${machine.toLowerCase()}`), boot:short(scope),
        started:Number.isSafeInteger(started) && started>0 && started<=Date.now() ? started : undefined};
}

let ordinary:Promise<LockHost>|undefined;
let chatEvidence:Promise<LockHost>|undefined;
/** Ordinary locks retain the original boot/namespace-only probe; only chat requests machine identity. */
export function lockHost(chat:boolean):Promise<LockHost> {
    if (!chat) return ordinary ??= detect(false).catch(()=>({scope:'unknown'}));
    // A transient startup probe failure must not disable legacy recovery until the next reload.
    return chatEvidence ??= detect(true).catch(():LockHost=>({scope:'unknown'})).then(result=>{
        if (!result.host || !result.boot || !result.started) chatEvidence=undefined;
        return result;
    });
}

/** Bind both digests to this acquisition so a truncated or damaged boot field never implies a reboot. */
export function stamp(host:LockHost, acquisition:string):string | undefined {
    if (!host.host || !host.boot) return;
    const pair=`${host.host}.${host.boot}`;
    return `${pair}.${short(`${pair}:${acquisition}`)}`;
}

/** Check the machine AND namespace before interpreting the PID. PID reuse across boots is harmless. */
export function compareStamp(host:LockHost, value:unknown, acquisition:string):'previous'|'current'|'unknown' {
    if (typeof value!=='string' || !/^[a-f0-9]{32}\.[a-f0-9]{32}\.[a-f0-9]{32}$/.test(value)) return 'unknown';
    const [machine,boot]=value.split('.');
    if (!host.boot || machine!==host.host || value!==stamp({...host,boot},acquisition)) return 'unknown';
    return boot===host.boot ? 'current' : 'previous';
}

/** Only a successful liveness probe is a retryable owner conflict. */
export class SessionOwnerRunningError extends Error {
    constructor() { super('Session owner is still running'); }
}

/** A denied/unsupported process query is not evidence of death. */
export function assertExited(pid:number):void {
    if (!Number.isSafeInteger(pid) || pid<=0 || pid>0x7fffffff) throw Error('Invalid lock PID');
    try { process.kill(pid,0); }
    catch(error) { if ((error as NodeJS.ErrnoException).code==='ESRCH') return; throw error; }
    throw new SessionOwnerRunningError();
}
