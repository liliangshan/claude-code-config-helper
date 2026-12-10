/** @file Managed CLI installer: exact platform version, integrity, staging, verification and atomic promotion. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { OwnedFileLock } from '../sharedFiles/ownedFileLock';
import { constants } from 'node:fs';
import { verifyIntegrity, extractPlatformArchive } from './archive';
import { resolveHostPlatformPackage } from './platform';
import { downloadOfficial } from './download';
import { CLI_REGISTRIES, validateRegistryUrl, type CliInstallSource } from './sources';
import { probeCliVersion, clearCliVersionCache } from '../chat/cli/nativeCompactionProbe';

/** Validated immutable release selection shown before user approves installation. */
export interface CliRelease { version: string; packageName: string; url: string; integrity: string; source?: CliInstallSource }
/** Dependency injection keeps tests offline and never executes synthetic/untrusted downloads. */
export interface InstallerDependencies {
    download: typeof downloadOfficial;
    verify: (executable: string) => Promise<string | undefined>;
}
/** Host-private cache of digests derived from integrity-checked archives, never from an unknown destination. */
export interface CliInstallReceipts {
    get(key: string): unknown;
    update(key: string, digest: string): PromiseLike<void>;
}

/** Read and hash a regular executable without running it. Reject links, non-executables and replacement during verification. */
async function executableDigest(file: string, windows: boolean, signal: AbortSignal): Promise<string> {
    const unverified = 'Existing CLI failed file verification. Choose a different installation directory; the existing file was not replaced.';
    const before = await fs.lstat(file);
    if (!before.isFile() || !before.size) throw new Error(unverified);
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        const opened = await handle.stat();
        if (!opened.isFile() || before.dev !== opened.dev || before.ino !== opened.ino) throw new Error(unverified);
        if (!windows) await fs.access(file, constants.X_OK).catch(() => { throw new Error(unverified); });
        const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(64 * 1024);
        for (;;) {
            if (signal.aborted) throw new Error('Installation cancelled');
            const {bytesRead} = await handle.read(buffer, 0, buffer.length, null);
            if (!bytesRead) break;
            hash.update(buffer.subarray(0, bytesRead));
        }
        const after = await fs.lstat(file);
        if (!after.isFile() || after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size ||
            after.ctimeMs !== opened.ctimeMs || after.mtimeMs !== opened.mtimeMs) throw new Error(unverified);
        return hash.digest('hex');
    } finally { await handle.close(); }
}

/** Detect the actual extension host package, including Electron-safe Linux libc fallbacks. */
export function hostPlatformPackage(): string {
    return resolveHostPlatformPackage(process.platform, process.arch);
}
/** Side-by-side managed installation never edits an external/global npm installation. */
export class CliInstaller {
    /** @param dependencies Official transport by default, local substitutes only in tests.
     * @param receipts Optional profile-local storage, separate from the user-selected installation tree.
     */
    public constructor(private readonly dependencies: InstallerDependencies = { download: downloadOfficial, verify: executable => { clearCliVersionCache(); return probeCliVersion(executable); } },
        private readonly receipts?: CliInstallReceipts) {}
    /** Resolve the selected registry's main release and its exact matching platform package. */
    public async latest(signal: AbortSignal, packageName = hostPlatformPackage(), source: CliInstallSource = 'official'): Promise<CliRelease> {
        const registry = CLI_REGISTRIES[source];
        validateRegistryUrl(`${registry}/`, source);
        const main = JSON.parse((await this.dependencies.download(`${registry}/@anthropic-ai%2fclaude-code/latest`, signal, undefined, 4 * 1024 * 1024, 0, source)).toString());
        if (!/^\d+\.\d+\.\d+$/.test(main.version) || main.optionalDependencies?.[packageName] !== main.version) throw new Error('No matching platform release in selected registry');
        const meta = JSON.parse((await this.dependencies.download(`${registry}/${encodeURIComponent(packageName)}/${main.version}`, signal, undefined, 4 * 1024 * 1024, 0, source)).toString());
        if (meta.name !== packageName || meta.version !== main.version || typeof meta.dist?.tarball !== 'string' || typeof meta.dist?.integrity !== 'string') throw new Error('Invalid platform package metadata');
        const url = validateRegistryUrl(meta.dist.tarball, source);
        return { version: main.version, packageName, url: url.href, integrity: meta.dist.integrity, source };
    }
    /** Publish a verified version-named executable directly in the chosen root without replacing existing files. */
    public async install(release: CliRelease, root: string, signal: AbortSignal, progress: (bytes: number, total?: number) => void, onVerify: () => void = () => {}): Promise<string> {
        validateRegistryUrl(release.url, release.source ?? 'official');
        if (!/^\d+\.\d+\.\d+$/.test(release.version) || !/^@anthropic-ai\/claude-code-(darwin|linux|win32)-(arm64|x64)(-musl)?$/.test(release.packageName)) throw new Error('Invalid installation identity');
        await fs.mkdir(root, { recursive: true, mode: 0o700 });
        const canonical = await fs.realpath(root);
        const lock = new OwnedFileLock(path.join(canonical, '.install.lock'));
        const staging = path.join(canonical, `.staging-${randomUUID()}`);
        await lock.acquire();
        try {
            const folder = release.packageName.slice('@anthropic-ai/claude-code-'.length);
            const windows = folder.startsWith('win32');
            const destination = path.join(canonical, `claude-${release.version}${windows ? '.exe' : ''}`);
            const receiptKey = 'cli.verified.' + createHash('sha256').update(JSON.stringify([
                destination, release.packageName, release.version, release.source ?? 'official', release.integrity
            ])).digest('hex');
            const existing = await fs.lstat(destination).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== 'ENOENT') throw error;
                return undefined;
            });
            const mismatch = 'Existing CLI does not match the verified release. Choose a different installation directory; the existing file was not replaced.';
            if (signal.aborted) throw new Error('Installation cancelled');
            if (existing) {
                if (!existing.isFile() || !existing.size) throw new Error(mismatch);
                const known = this.receipts?.get(receiptKey);
                if (typeof known === 'string' && /^[0-9a-f]{64}$/.test(known)) {
                    onVerify();
                    if (await executableDigest(destination, windows, signal) !== known) throw new Error(mismatch);
                    if (signal.aborted) throw new Error('Installation cancelled');
                    return destination;
                }
            }
            // Legacy installs have no receipt. Compare with the verified package, not the filename or its self-reported version.
            await fs.mkdir(staging, { mode: 0o700 });
            const bytes = await this.dependencies.download(release.url, signal, progress, undefined, 0, release.source ?? 'official');
            onVerify();
            verifyIntegrity(bytes, release.integrity); if (signal.aborted) throw new Error('Installation cancelled');
            const executable = await extractPlatformArchive(bytes, staging, windows ? 'win32' : 'unix', {signal});
            if (signal.aborted) throw new Error('Installation cancelled');
            if (await this.dependencies.verify(executable) !== release.version) throw new Error('Downloaded CLI version verification failed');
            if (signal.aborted) throw new Error('Installation cancelled');
            const digest = (existing || this.receipts) ? await executableDigest(executable, windows, signal) : undefined;
            if (existing) {
                if (await executableDigest(destination, windows, signal) !== digest) throw new Error(mismatch);
            } else {
                // Publish exclusively. A file created after the initial check is never replaced.
                await fs.link(executable, destination);
            }
            // This cache is only an optimization. Without a receipt, the next install verifies the archive again.
            if (this.receipts && digest) {
                try { await this.receipts.update(receiptKey, digest); } catch { /* File already verified; no trust-on-first-use fallback. */ }
            }
            if (signal.aborted) throw new Error('Installation cancelled');
            return destination;
        } finally {
            try { await fs.rm(staging, { recursive: true, force: true }); }
            finally { await lock.release(); }
        }
    }
}
