/**
 * @file MCP stdio JSON-RPC server 的公共实现。
 *
 * 三套 server（browser / vscode / wakeup）此前各自复制了同一份行缓冲、
 * 方法分派与 NDJSON 输出，这里收敛为一份，差异全部由 descriptor 承载。
 *
 * 约束：本文件运行在没有 `vscode` 的 MCP 子进程里，禁止静态 import 宿主模块，
 * 只允许 Node 内置模块与 `import type`；宿主实现由调用方注入或惰性 require。
 */

import { JSON_RPC_ERROR, type JsonRpcRequest, type JsonRpcResponse } from './jsonRpc';
import { MAX_BODY_BYTES } from './httpBridge';
import type { McpBridgeDescriptor } from './registry';
import { createToolNameGuard, type McpToolExecutor, type McpToolResult } from './types';

/** Distinguish an unknown RPC method from a tool execution failure. */
class MethodNotFound extends Error {}

/** MCP stdio server 启动选项。 */
export interface McpStdioServerOptions<TName extends string = string, TResult = McpToolResult> {
    /** 该套桥的静态声明。 */
    descriptor: McpBridgeDescriptor<TName>;
    /** 实际执行工具的宿主执行器；缺省时使用返回 unavailableMessage 的兜底执行器。 */
    host?: McpToolExecutor<TName, TResult>;
    /** 标准输入；缺省使用 process.stdin。 */
    stdin?: NodeJS.ReadableStream;
    /** 标准输出；缺省使用 process.stdout。 */
    stdout?: NodeJS.WritableStream;
}

/** 最小 MCP stdio JSON-RPC server：行缓冲 + 标准方法分派 + NDJSON 输出。 */
export class McpStdioServer<TName extends string = string, TResult = McpToolResult> {
    /** 该套桥的静态声明。 */
    private readonly descriptor: McpBridgeDescriptor<TName>;

    /** 实际执行工具的宿主执行器。 */
    private readonly host: McpToolExecutor<TName, TResult | McpToolResult>;

    /** 工具名守卫，由 descriptor.schemas 生成。 */
    private readonly isToolName: (value: unknown) => value is TName;

    /** 标准输入流。 */
    private readonly stdin: NodeJS.ReadableStream;

    /** 标准输出流。 */
    private readonly stdout: NodeJS.WritableStream;

    private state: 'new' | 'reading' | 'eof' | 'disposed' = 'new';
    private readonly pending = new Map<string | number | null, AbortController>();
    private buffer = Buffer.alloc(0);
    private length = 0;
    private discardUntilLF = false;

    /**
     * @param options 启动选项。
     */
    public constructor(options: McpStdioServerOptions<TName, TResult>) {
        this.descriptor = options.descriptor;
        this.host = options.host ?? createUnavailableHost(options.descriptor);
        this.isToolName = createToolNameGuard(options.descriptor.schemas);
        this.stdin = options.stdin ?? process.stdin;
        this.stdout = options.stdout ?? process.stdout;
    }

    /** Attach each listener once. A disposed server cannot take ownership of the stream again. */
    public start(): void {
        if (this.state !== 'new') return;
        this.state = 'reading';
        this.stdin.on('error', this.onInterrupted).on('close', this.onInterrupted).on('end', this.onEnd).on('data', this.onData);
        this.stdout.on?.('error', this.onInterrupted);
        this.stdout.on?.('close', this.onInterrupted);
    }

    /** Discard unfinished input and cancel still-owned calls; late completions cannot write. */
    public dispose(): void {
        if (this.state === 'disposed') return;
        this.state = 'disposed';
        this.detachInput();
        this.stdout.off?.('error', this.onInterrupted);
        this.stdout.off?.('close', this.onInterrupted);
        for (const controller of this.pending.values()) controller.abort();
        this.pending.clear();
        this.buffer = Buffer.alloc(0);
        this.length = 0;
    }

    /** Remove only this instance's input listeners. Normal EOF leaves pending replies alive. */
    private detachInput(): void {
        this.stdin.off('data', this.onData).off('end', this.onEnd).off('close', this.onInterrupted).off('error', this.onInterrupted);
    }
    /** Interruption is not EOF: never parse a partially delivered frame. */
    private readonly onInterrupted = () => this.dispose();
    /** Parse at most one complete trailing JSON value on normal EOF, then drain admitted calls. */
    private readonly onEnd = () => {
        if (this.state !== 'reading') return;
        this.state = 'eof';
        this.detachInput();
        this.finishLine();
        this.buffer = Buffer.alloc(0);
        if (!this.pending.size) this.dispose();
    };
    /** Split bytes at LF before decoding UTF-8. Discard oversized frames through the next LF. */
    private readonly onData = (chunk: string | Buffer) => {
        if (this.state !== 'reading') return;
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        for (let start = 0; start < bytes.length && this.state === 'reading';) {
            const lf = bytes.indexOf(10, start), end = lf < 0 ? bytes.length : lf;
            if (!this.discardUntilLF) {
                const needed = this.length + end - start;
                if (needed > MAX_BODY_BYTES) {
                    this.discardUntilLF = true; this.length = 0; this.buffer = Buffer.alloc(0);
                    this.writeError(null, JSON_RPC_ERROR.INVALID_REQUEST, 'MCP frame too large');
                } else if (end > start) {
                    if (needed > this.buffer.length) {
                        const next = Buffer.allocUnsafe(Math.min(MAX_BODY_BYTES, Math.max(needed, 512, this.buffer.length * 2)));
                        this.buffer.copy(next, 0, 0, this.length); this.buffer = next;
                    }
                    bytes.copy(this.buffer, this.length, start, end); this.length = needed;
                }
            }
            if (lf < 0) break;
            this.finishLine(); start = lf + 1;
        }
    };
    /** Dispatch a nonempty frame only after a delimiter or a clean end-of-input. */
    private finishLine(): void {
        const line = this.discardUntilLF ? '' : this.buffer.toString('utf8', 0, this.length).trim();
        this.discardUntilLF = false; this.length = 0;
        if (line) void this.handleLine(line);
    }
    /** Write a protocol error without copying malformed input into the response. */
    private writeError(id: string | number | null, code: number, message: string): void {
        this.write({jsonrpc:'2.0', id, error:{code,message}});
    }
    /** Classify a JSON-RPC envelope before touching a tool or allocating an in-flight request ID. */
    private async handleLine(line: string): Promise<void> {
        let request: JsonRpcRequest;
        try { request = JSON.parse(line) as JsonRpcRequest; }
        catch { this.writeError(null, JSON_RPC_ERROR.PARSE_ERROR, 'Parse error'); return; }
        if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
            (request.id !== undefined && request.id !== null && typeof request.id !== 'string' && !Number.isFinite(request.id))) {
            this.writeError(null, JSON_RPC_ERROR.INVALID_REQUEST, 'Invalid request'); return;
        }
        const id = request.id;
        if (id === undefined) {
            if (request.method === 'notifications/cancelled') {
                const target = (request.params as {requestId?: unknown} | null)?.requestId;
                if (typeof target === 'number' || typeof target === 'string') {
                    const call = this.pending.get(target);
                    this.pending.delete(target); call?.abort();
                }
            }
            return; // No method reply (including errors) to a well-formed notification.
        }
        if (this.pending.has(id)) { this.writeError(id, JSON_RPC_ERROR.INVALID_REQUEST, 'Request ID already in use'); return; }
        const controller = new AbortController(); this.pending.set(id, controller);
        try {
            const result = await this.dispatch(request, controller.signal);
            if (!controller.signal.aborted) this.write({ jsonrpc: '2.0', id, result });
        } catch (err) {
            if (!controller.signal.aborted) this.writeError(id, err instanceof MethodNotFound ? JSON_RPC_ERROR.METHOD_NOT_FOUND : JSON_RPC_ERROR.INTERNAL_ERROR,
                err instanceof Error ? err.message : String(err));
        } finally {
            if (this.pending.get(id) === controller) this.pending.delete(id);
            if (this.state === 'eof' && !this.pending.size) this.dispose();
        }
    }

    /**
     * 按 method 分派 JSON-RPC 请求。
     *
     * @param request JSON-RPC 请求。
     * @returns 方法结果。
     */
    private async dispatch(request: JsonRpcRequest, signal: AbortSignal): Promise<unknown> {
        switch (request.method) {
            case 'ping': return {};
            case 'initialize':
                return {
                    protocolVersion: '2024-11-05',
                    capabilities: { tools: {} },
                    serverInfo: { name: this.descriptor.serverInfoName, version: readExtensionVersion() }
                };
            case 'tools/list':
                return { tools: this.descriptor.schemas };
            case 'tools/call':
                return this.handleToolCall(request, signal);
            default:
                throw new MethodNotFound(`Method not found: ${request.method}`);
        }
    }

    /**
     * 处理 tools/call 请求并转发给宿主执行器。
     *
     * @param request JSON-RPC 请求。
     * @returns 工具结果。
     */
    private async handleToolCall(request: JsonRpcRequest, signal: AbortSignal): Promise<TResult | McpToolResult> {
        const params = (request.params && typeof request.params === 'object')
            ? request.params as Record<string, unknown>
            : {};
        const name = params.name;
        const args = (params.arguments && typeof params.arguments === 'object')
            ? params.arguments as Record<string, unknown>
            : {};

        if (!this.isToolName(name)) {
            return {
                isError: true,
                content: [{ type: 'text', text: `Unknown tool: ${String(name)}` }]
            };
        }
        return this.host.execute(name, args, signal);
    }

    /**
     * 把一条 JSON-RPC 响应以 NDJSON 形式写入 stdout。
     *
     * @param response 响应对象。
     */
    private write(response: JsonRpcResponse): void {
        this.stdout.write(`${JSON.stringify(response)}\n`);
    }
}

/**
 * 读取扩展版本号用于 initialize 的 serverInfo。
 *
 * 走惰性 require 而非静态 import：编译产物在 out/ 下，package.json 的相对位置
 * 依赖构建布局，读不到时退回占位版本，不能让 server 起不来。
 *
 * @returns package.json 中的版本号，读取失败时返回 '0.0.0'。
 */
export function readExtensionVersion(): string {
    try {
        return (require('../../package.json') as { version?: string }).version ?? '0.0.0';
    } catch {
        return '0.0.0';
    }
}

/**
 * 按 descriptor 与 env 中的 relay 端口装配并启动一个 stdio server。
 *
 * relay 端口缺失时使用返回 descriptor.unavailableMessage 的兜底执行器——
 * 工具仍会出现在 tools/list 中，但调用时明确报错，好过整组工具静默消失。
 *
 * @param descriptor 该套桥的静态声明。
 * @param options 启动选项；host 缺省时按 relay 端口决定。
 * @returns 已启动的 server 实例。
 */
export function startStdioServerFromEnv<TName extends string, TResult = McpToolResult>(
    descriptor: McpBridgeDescriptor<TName>,
    options: {
        /** 宿主执行器；缺省时按 relay 端口走 HTTP 转发。 */
        host?: McpToolExecutor<TName, TResult>;
        /** 标准输入；缺省使用 process.stdin。 */
        stdin?: NodeJS.ReadableStream;
        /** 标准输出；缺省使用 process.stdout。 */
        stdout?: NodeJS.WritableStream;
        /** relay 端口可用时创建转发执行器的工厂。 */
        createRelayHost?: (port: number) => McpToolExecutor<TName, TResult>;
    } = {}
): McpStdioServer<TName, TResult> {
    const port = Number(process.env[descriptor.relayPortEnv] || 0);
    const relayHost = port > 0 ? options.createRelayHost?.(port) : undefined;
    const server = new McpStdioServer<TName, TResult>({
        descriptor,
        host: options.host ?? relayHost,
        stdin: options.stdin,
        stdout: options.stdout
    });
    server.start();
    return server;
}

/**
 * 构造未接通 relay 时的兜底执行器。
 *
 * @param descriptor 该套桥的静态声明，提供说明文案。
 */
function createUnavailableHost<TName extends string>(
    descriptor: McpBridgeDescriptor<TName>
): McpToolExecutor<TName, McpToolResult> {
    return {
        execute: () => Promise.resolve({
            isError: true,
            content: [{ type: 'text' as const, text: descriptor.unavailableMessage }]
        })
    };
}
