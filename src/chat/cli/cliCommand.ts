/** @file Build the same executable/argument boundary for CLI probing and long-lived stdio startup. */
import * as path from 'node:path';

/** Actual executable and its argv, never a shell:true spawn. */
export interface CliCommand { file: string; args: string[]; windowsVerbatimArguments?: boolean }

/** Select the executable and preserve argv for both --version and stream-json. Never interpolate arbitrary JSON or prompts into cmd.exe. */
export function buildCliCommand(file: string, args: readonly string[], platform: NodeJS.Platform, env: NodeJS.ProcessEnv): CliCommand {
    if (platform !== 'win32') return { file, args: [...args] };
    const ext = path.win32.extname(file).toLowerCase();
    if (ext === '.ps1') {
        return { file: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', file, ...args] };
    }
    if (ext === '.cmd' || ext === '.bat') {
        if (/["%\r\n\0]/.test(file)) throw new Error('Windows 批处理路径不能安全引用，请选择原生 CLI .exe。');
        // Even an innocent wrapper may reparse %*. Only simple literal arguments survive without loss across both parses.
        if (args.some(arg => !/^[a-zA-Z0-9_./:@=+,\\-]+$/u.test(arg))) {
            throw new Error('此 Windows 批处理入口不能安全传递当前参数（如 MCP JSON 或提示词）。请改选原生 CLI .exe；未启动任务。');
        }
        return { file: env.ComSpec || env.COMSPEC || 'cmd.exe', args: ['/d','/s','/v:off','/c', `""${file}" ${args.join(' ')}"`], windowsVerbatimArguments: true };
    }
    return { file, args: [...args] };
}
