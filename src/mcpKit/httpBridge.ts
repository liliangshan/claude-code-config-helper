/**
 * @file MCP 子进程与扩展宿主之间的 HTTP bridge 公共实现。
 *
 * 三套桥此前各自复制了一份 postJson / readRequestBody / writeJson 与
 * relay handler 主体，这里收敛为一份，差异全部由 descriptor 承载。
 *
 * 约束：本文件同时被扩展宿主与 MCP 子进程加载，禁止静态 import 宿主模块
 * （尤其是 `vscode`），只允许 Node 内置模块与 `import type`。宿主侧实现
 * 一律通过调用方注入的 resolveHost 回调惰性获取。
 */

import * as http from 'http';

import type { McpBridgeDescriptor } from './registry';
import type { McpToolExecutor } from './types';
import { createToolNameGuard } from './types';

/** HTTP bridge 最大请求 body 大小。 */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** HTTP bridge 请求体：工具裸名 + 入参。 */
export interface McpToolHttpRequestBody<TName extends string = string> {
    /** 工具裸名。 */
    name: TName;
    /** 工具入参。 */
    arguments?: Record<string, unknown>;
}

/** Response allowance includes encoded browser screenshots; aligned with the independent editor bridge. */
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
/** Absolute deadline, including a stalled connection or a response which never reaches EOF. */
export const BRIDGE_TIMEOUT_MS = 120_000;

/** Forward once to loopback. Consume bounded raw bytes, and cancel the transport on every unfinished exit. */
async function postJson<T>(port: number, path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const payload = JSON.stringify(body);
    if (Buffer.byteLength(payload) > MAX_BODY_BYTES) throw new Error('MCP request too large');
    const controller = new AbortController();
    const cancel = () => controller.abort(new Error('MCP request cancelled'));
    if (signal?.aborted) cancel();
    controller.signal.throwIfAborted();
    signal?.addEventListener('abort', cancel, {once:true});
    const timer = setTimeout(() => controller.abort(new Error('MCP relay timeout')), BRIDGE_TIMEOUT_MS);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let complete = false;
    try {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
            method:'POST', redirect:'error', signal:controller.signal,
            headers:{'content-type':'application/json'}, body:payload
        });
        if (!response.ok) throw new Error(`MCP relay HTTP ${response.status}`);
        if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) throw new Error('MCP response too large');
        reader = response.body?.getReader();
        if (!reader) throw new Error('Empty MCP response');
        const chunks: Uint8Array[] = []; let length = 0;
        for (;;) {
            const part = await reader.read();
            if (part.done) break;
            length += part.value.length;
            if (length > MAX_RESPONSE_BYTES) throw new Error('MCP response too large');
            if (part.value.length) chunks.push(part.value);
        }
        complete = true;
        try { return JSON.parse(Buffer.concat(chunks, length).toString('utf8')) as T; }
        catch { throw new Error('Invalid MCP relay JSON'); }
    } catch (error) {
        if (controller.signal.aborted) throw controller.signal.reason;
        throw error;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        if (!complete) { controller.abort(); void reader?.cancel().catch(() => {}); }
        reader?.releaseLock();
    }
}

/**
 * 读取 HTTP 请求 body 并限制大小。
 *
 * @param req 请求对象。
 * @param tooLargeMessage 超限时抛出的错误文案。
 * @returns body 文本。
 */
function readRequestBody(req: http.IncomingMessage, tooLargeMessage: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0, settled = false;
        const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            req.off('data', data).off('end', end).off('error', failed).off('aborted', failed).off('close', failed);
            if (error) reject(error);
            else resolve(Buffer.concat(chunks, size).toString('utf8'));
            chunks.length = 0;
        };
        const stop = (message: string) => { finish(new Error(message)); req.destroy(); };
        const data = (chunk: Buffer | string) => {
            const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += part.length;
            if (size > MAX_BODY_BYTES) stop(tooLargeMessage);
            else if (part.length) chunks.push(part);
        };
        const end = () => finish();
        const failed = () => finish(new Error('MCP request interrupted'));
        const timer = setTimeout(() => stop('MCP request body timeout'), BRIDGE_TIMEOUT_MS);
        req.on('error', failed).on('aborted', failed).on('close', failed).on('end', end).on('data', data);
        if (req.destroyed || req.aborted) failed();
    });
}

/**
 * 写出 JSON HTTP 响应。
 *
 * @param res 响应对象。
 * @param statusCode HTTP 状态码。
 * @param body 响应体。
 */
function writeJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
    if (res.destroyed || res.writableEnded || res.headersSent) return;
    res.statusCode = statusCode;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
}

/** Stop waiting on disconnect or deadline, even for hosts which cannot cancel their operation. Never replay it. */
export async function runWhileConnected<T>(res: http.ServerResponse, run: (signal: AbortSignal) => Promise<T>,
    controller = new AbortController()): Promise<T> {
    const closed = () => controller.abort(new Error('MCP response disconnected'));
    const timer = setTimeout(() => controller.abort(new Error('MCP host timeout')), BRIDGE_TIMEOUT_MS);
    let interrupted!: () => void;
    const stop = new Promise<never>((_, reject) => {
        interrupted = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', interrupted, {once:true});
    });
    try {
        res.on?.('close', closed); res.on?.('error', closed);
        if (res.destroyed || res.writableEnded) closed();
        return await Promise.race([stop, Promise.resolve().then(() => {
            controller.signal.throwIfAborted(); return run(controller.signal);
        })]);
    } finally {
        clearTimeout(timer); controller.signal.removeEventListener('abort', interrupted);
        res.off?.('close', closed); res.off?.('error', closed);
    }
}

/**
 * 创建子进程侧 HTTP 转发执行器：把 execute 转成 POST 给扩展宿主 relay。
 *
 * @param descriptor 该套桥的静态声明，提供 relay HTTP 路径。
 * @param port 扩展宿主 relay 服务端口。
 * @returns 与宿主侧同接口的执行器。
 */
export function createHttpForwardingHost<TName extends string, TResult>(
    descriptor: McpBridgeDescriptor<TName>,
    port: number
): McpToolExecutor<TName, TResult> {
    return {
        execute: (name: TName, args: Record<string, unknown> = {}, signal?: AbortSignal) =>
            postJson<TResult>(port, descriptor.httpPath, { name, arguments: args }, signal)
    };
}

/**
 * 创建扩展宿主侧 relay handler。
 *
 * `resolveHost` 用惰性回调统一两种形态：browser / vscode 在未注入 host 时
 * 回调内 require 默认宿主，wakeup 直接返回外部注入的实例（其 timer 必须活在
 * 扩展宿主的同一个 WakeupScheduler 上）。回调只在首次请求时求值一次。
 *
 * @param descriptor 该套桥的静态声明。
 * @param resolveHost 宿主执行器的惰性解析回调。
 * @returns handler，路径不匹配时返回 false 让后续 handler 继续处理。
 */
export function createToolRelayHandler<TName extends string>(
    descriptor: McpBridgeDescriptor<TName>,
    resolveHost: () => McpToolExecutor<TName, unknown>
): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean> {
    const isToolName = createToolNameGuard(descriptor.schemas);
    let host: McpToolExecutor<TName, unknown> | undefined;
    return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> => {
        const path = (req.url ?? '').split('?', 1)[0];
        if (path !== descriptor.httpPath) return false;
        if ((req.method ?? 'GET').toUpperCase() !== 'POST') {
            writeJson(res, 405, { error: 'method_not_allowed' });
            return true;
        }
        try {
            const rawBody = await readRequestBody(req, descriptor.bodyTooLargeMessage);
            const body = JSON.parse(rawBody) as { name?: unknown; arguments?: unknown };
            if (!isToolName(body.name)) {
                writeJson(res, 400, { error: `unknown_tool: ${String(body.name)}` });
                return true;
            }
            const args = (body.arguments && typeof body.arguments === 'object')
                ? body.arguments as Record<string, unknown>
                : {};
            const executor = host ??= resolveHost();
            writeJson(res, 200, await runWhileConnected(res, signal => executor.execute(body.name as TName, args, signal)));
        } catch (err) {
            writeJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
        return true;
    };
}
