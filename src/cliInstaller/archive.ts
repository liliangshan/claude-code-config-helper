/** @file Official npm platform resolution and bounded, script-free tar extraction. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { addAbortSignal } from 'node:stream';
import { createGunzip } from 'node:zlib';

/** Resolve the official package for the extension host, not the UI client machine. */
export function platformPackage(platform: string, arch: string, musl = false): string {
    if (!['darwin', 'linux', 'win32'].includes(platform) || !['arm64', 'x64'].includes(arch)) throw new Error(`Unsupported CLI platform: ${platform}/${arch}`);
    return `@anthropic-ai/claude-code-${platform}-${arch}${platform === 'linux' && musl ? '-musl' : ''}`;
}
/** Verify npm SRI without claiming it is an independent publisher signature. */
export function verifyIntegrity(bytes: Buffer, integrity: string): void {
    const entry = integrity.split(/\s+/).find(value => value.startsWith('sha512-'));
    if (!entry) throw new Error('Official package has no SHA512 integrity');
    const expected = Buffer.from(entry.slice(7), 'base64'), actual = createHash('sha512').update(bytes).digest();
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error('CLI package integrity mismatch');
}
/** Decode a bounded POSIX tar integer, rejecting base-256 and malformed size fields. */
function octal(block: Buffer, offset: number, length: number): number {
    const text = block.subarray(offset, offset + length).toString('ascii').replace(/\0/g, '').trim();
    if (!/^[0-7]*$/.test(text)) throw new Error('Unsupported tar integer');
    const value = parseInt(text || '0', 8); if (!Number.isSafeInteger(value)) throw new Error('Tar size overflow'); return value;
}

/** Pull only as much as the tar parser needs; account for every expanded byte, including padding and trailer. */
class TarReader {
    private chunk: Buffer = Buffer.alloc(0);
    private total = 0;

    /** Read from one backpressured inflater; the caller owns its lifecycle. */
    constructor(private readonly source: AsyncIterator<Buffer>, private readonly limit: number, private readonly signal?: AbortSignal) {}

    /** Return up to `max` bytes, or undefined only when gzip has validated its footer and ended. */
    async take(max: number): Promise<Buffer | undefined> {
        this.signal?.throwIfAborted();
        if (!this.chunk.length) {
            const next = await this.source.next();
            if (next.done) return undefined;
            this.total += next.value.length;
            if (this.total > this.limit) throw new Error('Expanded archive exceeds byte limit');
            this.chunk = next.value;
        }
        const part = this.chunk.subarray(0, max);
        this.chunk = this.chunk.subarray(part.length);
        return part;
    }

    /** Assemble a single fixed-size header even when it straddles inflater chunks. */
    async header(): Promise<Buffer> {
        const block = Buffer.allocUnsafe(512);
        for (let offset = 0; offset < block.length;) {
            const part = await this.take(block.length - offset);
            if (!part) throw new Error('Truncated tar header or trailer');
            offset += part.copy(block, offset);
        }
        return block;
    }

    /** Copy member bytes to a staged file, or consume its alignment padding without retaining it. */
    async consume(size: number, file?: fs.FileHandle): Promise<void> {
        while (size > 0) {
            const part = await this.take(size);
            if (!part) throw new Error('Truncated tar member');
            if (file) await file.writeFile(part);
            size -= part.length;
        }
    }

    /** After the first zero block, require the second, allow whole zero padding blocks and drain gzip to EOF. */
    async finish(): Promise<void> {
        let remaining = 0;
        for (;;) {
            const part = await this.take(Number.MAX_SAFE_INTEGER);
            if (!part) break;
            if (!part.every(byte => byte === 0)) throw new Error('Invalid tar trailer');
            remaining += part.length;
        }
        if (remaining < 512 || remaining % 512 !== 0) throw new Error('Truncated tar trailer');
    }
}

const MAX_OUTPUT_BYTES = 768 * 1024 * 1024;

/** Extract regular npm members into a fresh private staging tree; do not expose an executable until EOF is verified. */
export async function extractPlatformArchive(bytes: Buffer, directory: string, platform: string,
    { signal, maxOutputBytes = MAX_OUTPUT_BYTES }: { signal?: AbortSignal; maxOutputBytes?: number } = {}): Promise<string> {
    if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0 || maxOutputBytes > MAX_OUTPUT_BYTES) throw new Error('Invalid archive byte limit');
    signal?.throwIfAborted();
    const inflater = createGunzip({ chunkSize: 128 * 1024 });
    if (signal) addAbortSignal(signal, inflater);
    const reader = new TarReader(inflater[Symbol.asyncIterator](), maxOutputBytes, signal);
    try {
        inflater.end(bytes);
        return await extractMembers(reader, directory, platform);
    } finally { inflater.destroy(); }
}

/** Validate each header before opening a file; close every handle before installer cleanup runs. */
async function extractMembers(reader: TarReader, directory: string, platform: string): Promise<string> {
    const paths = new Set<string>();
    const binaries: string[] = [];
    for (;;) {
        const block = await reader.header();
        if (block.every(byte => byte === 0)) { await reader.finish(); break; }
        let checksum = 0; for (let i = 0; i < 512; i++) checksum += i >= 148 && i < 156 ? 32 : block[i];
        if (checksum !== octal(block, 148, 8)) throw new Error('Invalid tar checksum');
        const field = (start: number, size: number) => block.subarray(start, start + size).toString('utf8').split('\0')[0];
        const name = [field(345, 155), field(0, 100)].filter(Boolean).join('/').replace(/\/$/, '');
        const size = octal(block, 124, 12), type = block[156];
        if (paths.size >= 2048) throw new Error('Archive entry limit exceeded');
        if (!name.startsWith('package/') && name !== 'package') throw new Error('Unexpected npm archive root');
        if (name.includes('\\') || name.includes(':') || name.split('/').some(part => !part || part === '.' || part === '..') || paths.has(name.toLowerCase())) throw new Error('Unsafe archive path');
        paths.add(name.toLowerCase());
        if (![0, 48, 53].includes(type)) throw new Error('Archive links and special entries are not allowed');
        const target = path.join(directory, ...name.split('/'));
        if (type === 53) { if (size) throw new Error('Invalid directory entry'); await fs.mkdir(target, { recursive: true, mode: 0o700 }); }
        else {
            await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
            const file = await fs.open(target, 'wx', 0o600);
            try { await reader.consume(size, file); }
            finally { await file.close(); }
            if (path.basename(target) === (platform === 'win32' ? 'claude.exe' : 'claude')) binaries.push(target);
        }
        await reader.consume((512 - size % 512) % 512);
    }
    if (binaries.length !== 1) throw new Error('Platform archive must contain exactly one Claude executable');
    if (platform !== 'win32') await fs.chmod(binaries[0], 0o700);
    return binaries[0];
}
