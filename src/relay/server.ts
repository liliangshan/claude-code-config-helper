/**
 * @file 最小本地 HTTP 中转服务。
 *
 * 第二阶段目标：使用 Node 内置 `http` 模块零依赖启动一个 127.0.0.1 服务，
 * 仅承载 Claude Code 的 `POST /v1/messages` 转发；其他路径返回 404。
 *
 * 该模块只关心服务生命周期（启动 / 停止 / 重启）与端口占用兜底，
 * 真正的请求处理委托给注入的 {@link RelayRequestHandler}（任务 5 中实现）。
 *
 * Vendored from liliangshan.openapi-compatible-copilot@3.0.3, last-sync 2026-05-20。
 */

import * as http from 'http';
import * as vscode from 'vscode';

import { DEFAULT_RELAY_PORT } from '../constants';
import { Logger } from '../logger';
import type { RelayStatus } from '../types';

/** 本地中转服务监听的固定 host，仅允许本机访问。 */
const LISTEN_HOST = '127.0.0.1';

/**
 * Relay 请求处理函数签名。
 *
 * 后续任务（router、anthropicProxy）会提供具体实现，
 * 本模块只负责把每个进入的 HTTP 请求委派到该函数。
 */
export type RelayRequestHandler = (
    req: http.IncomingMessage,
    res: http.ServerResponse
) => void | Promise<void>;

/** 判断请求路径是否是 Relay 承载的 messages 转发路径。 */
export function isRelayMessagesPath(path: string): boolean {
    return path === '/v1/messages' || /^\/(normal|taskFlow)\/v1\/messages$/.test(path);
}

/** {@link RelayServer} 构造参数。 */
export interface RelayServerOptions {
    /**
     * 期望监听的起始端口；当被外部程序占用时会从其+1 起递增寻找。
     * 缺省使用 {@link DEFAULT_RELAY_PORT}。
     */
    desiredPort?: number;
    /** 找到空闲端口前最多尝试的次数。 */
    maxPortTries?: number;
    /** 请求处理函数；缺省使用一个返回 404 的安全实现。 */
    handler?: RelayRequestHandler;
}

/**
 * 默认请求处理器：所有路径都返回 404。
 *
 * 仅用于 RelayServer 在 router 还未接入前的安全兜底，
 * 接入任务 5 的 router 后会被替换。
 */
const defaultHandler: RelayRequestHandler = (req, res) => {
    Logger.warn(`Relay 默认 handler 未处理请求：${req.method} ${req.url}`);
    res.statusCode = 404;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: { type: 'not_found', message: 'relay router not wired yet' } }));
};

/**
 * 最小本地 HTTP 中转服务。
 *
 * 该类只关心服务的生命周期与运行状态，不参与具体请求转发逻辑。
 * 通过 {@link onStatusChange} 事件向外（状态栏、settingsWriter 等）
 * 广播当前 Relay 运行状态。
 */
export class RelayServer implements vscode.Disposable {
    /** Node http server 实例，未启动时为 undefined。 */
    private server: http.Server | undefined;

    /** Ordering barrier for all lifecycle operations, including a start not yet listening. */
    private lifecycle: Promise<void> = Promise.resolve();
    private disposed = false;
    private pendingStart?: Promise<number>;

    /** Run one transition after its predecessor, without poisoning the queue on a bind failure. */
    private enqueue<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.lifecycle.then(operation);
        this.lifecycle = result.then(() => {}, () => {});
        return result;
    }

    /** 当前实际监听的端口号；未启动时为 undefined。 */
    private listeningPort: number | undefined;

    /** 当前请求处理函数。 */
    private handler: RelayRequestHandler;

    /** 期望监听的起始端口。 */
    private desiredPort: number;

    /** 最大端口探测尝试次数。 */
    private readonly maxPortTries: number;

    /** Relay 状态变更事件发送器。 */
    private readonly statusEmitter = new vscode.EventEmitter<RelayStatus>();

    /** Relay 状态变更事件，供状态栏与配置写入闭环订阅。 */
    public readonly onStatusChange = this.statusEmitter.event;

    /** 内部缓存的最近一次状态，便于查询。 */
    private currentStatus: RelayStatus = { kind: 'stopped' };

    /**
     * Relay 收到 `POST /v1/messages` 命中后触发的回调。
     *
     * 由外部（例如 extension.ts 中的 Relay 命中看门狗）通过 {@link setOnHit}
     * 注入；未注入时为 undefined，本类不触发任何额外行为。
     */
    private onHit: (() => void) | undefined;

    /**
     * 创建 RelayServer 实例。
     *
     * @param options 服务构造参数。
     */
    public constructor(options: RelayServerOptions = {}) {
        this.desiredPort = options.desiredPort ?? DEFAULT_RELAY_PORT;
        this.maxPortTries = options.maxPortTries ?? 64;
        this.handler = options.handler ?? defaultHandler;
    }

    /** 读取当前 Relay 状态快照。 */
    public getStatus(): RelayStatus {
        return this.currentStatus;
    }

    /** 读取当前实际监听端口；未启动时返回 undefined。 */
    public getActualPort(): number | undefined {
        return this.listeningPort;
    }

    /**
     * 动态替换请求处理函数。
     *
     * 用于后续任务把 router/anthropicProxy 注入到已构造的 RelayServer 中。
     *
     * @param handler 新的请求处理函数。
     */
    public setHandler(handler: RelayRequestHandler): void {
        this.handler = handler;
    }

    /**
     * 注入"Relay 命中"回调。
     *
     * 收到的请求路径为 `POST /v1/messages` 或四路 CLI 使用的
     * `POST /{normal|expert|plan|review}/v1/messages` 时触发一次回调；其它路径
     * （如未知探测、`GET /` 等）不触发，避免误清除外部计时器。回调内部异常
     * 会被吞掉，不会影响 Relay 本身的请求处理。
     *
     * @param cb 命中回调；传 undefined 可取消注册。
     */
    public setOnHit(cb: (() => void) | undefined): void {
        this.onHit = cb;
    }

    /**
     * 启动本地 HTTP 中转服务。
     *
     * 若期望端口被占用则从其+1 起递增寻找空闲端口；找到端口后实际监听。
     * 若服务已处于运行状态，此调用为 no-op。
     *
     * @returns 实际监听到的端口号。
     */
    public start(): Promise<number> {
        if (this.disposed) return Promise.reject(new Error('Relay 已释放'));
        if (this.pendingStart) return this.pendingStart;
        const result = this.enqueue(() => this.startOwned());
        this.pendingStart = result;
        const clear = () => { if (this.pendingStart === result) this.pendingStart = undefined; };
        void result.then(clear, clear);
        return result;
    }

    /** Bind the actual listener directly, retrying only occupied fixed ports. Called only inside lifecycle. */
    private async startOwned(): Promise<number> {
        if (this.disposed) throw new Error('Relay 已释放');
        if (this.listeningPort !== undefined) return this.listeningPort;
        this.setStatus({ kind: 'starting', port: this.desiredPort });
        try {
            const server = http.createServer((req, res) => this.handleRequest(req, res));
            let port = this.desiredPort;
            for (let attempt = 0; ; attempt++) {
                if (this.disposed) throw new Error('Relay 已释放');
                try { await this.listenServer(server, port); break; }
                catch (err) {
                    if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port === 0 || port >= 65535 || attempt >= this.maxPortTries) throw err;
                    port++;
                }
            }
            this.server = server;
            if (this.disposed) { await this.stopOwned(); throw new Error('Relay 已释放'); }
            const address = server.address();
            const actualPort = typeof address === 'object' && address ? address.port : port;
            this.listeningPort = actualPort;
            this.setStatus({
                kind: 'leader',
                port: actualPort,
                pid: process.pid,
                startedAt: Date.now()
            });
            Logger.info(`本地中转服务已启动：http://${LISTEN_HOST}:${actualPort}`);
            return actualPort;
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.setStatus({ kind: 'error', port: this.desiredPort, message });
            Logger.error(`本地中转服务启动失败：${message}`);
            throw err;
        }
    }

    /**
     * 停止本地 HTTP 中转服务。
     *
     * `server.close()` 只停止接受新连接，已建立的连接会继续挂着；relay 的常态负载
     * 就是长时间不结束的 SSE 流，只等 close 回调会一直卡到 240s 空闲超时，
     * 表现为重启 relay「假死」。因此必须再调 `closeAllConnections()` 主动掐断。
     *
     * 若服务未运行，此调用为 no-op。
     */
    public stop(): Promise<void> {
        this.pendingStart = undefined;
        return this.enqueue(() => this.stopOwned());
    }

    /** Drain the listener owned by the current transition, including any long-lived SSE connections. */
    private async stopOwned(): Promise<void> {
        const server = this.server;
        if (!server) {
            this.setStatus({ kind: 'stopped' });
            return;
        }
        this.server = undefined;
        const port = this.listeningPort;
        this.listeningPort = undefined;
        await new Promise<void>((resolve) => {
            server.close(() => resolve());
            // close() 之后立即断开存量连接，否则挂着的 SSE 会让上面的 Promise 等到空闲超时。
            server.closeAllConnections();
        });
        this.setStatus({ kind: 'stopped', port });
        Logger.info('本地中转服务已停止');
    }

    /**
     * 重启本地 HTTP 中转服务。
     *
     * 内部按顺序执行 stop -> start，便于端口或配置变化时整体刷新。
     *
     * @param desiredPort 可选新起始端口；缺省沿用上一次配置。
     * @returns 重启后的实际端口号。
     */
    public restart(desiredPort?: number): Promise<number> {
        this.pendingStart = undefined;
        return this.enqueue(async () => {
            if (this.disposed) throw new Error('Relay 已释放');
            if (typeof desiredPort === 'number' && Number.isFinite(desiredPort)) this.desiredPort = desiredPort;
            await this.stopOwned();
            return this.startOwned();
        });
    }

    /**
     * 释放服务与事件资源，供 deactivate 调用。
     */
    public dispose(): Promise<void> {
        if (!this.disposed) {
            this.disposed = true;
            this.statusEmitter.dispose();
            return this.stop();
        }
        return this.lifecycle;
    }

    /**
     * 把 server.listen 包装成 Promise，统一处理 EADDRINUSE 等监听错误。
     *
     * @param server 待监听的 http server。
     * @param port 监听端口。
     */
    private listenServer(server: http.Server, port: number): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const onError = (err: Error) => {
                server.off('listening', onListening);
                reject(err);
            };
            const onListening = () => {
                server.off('error', onError);
                resolve();
            };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen({ port, host: LISTEN_HOST, exclusive: true });
        });
    }

    /**
     * 将每个进入的 HTTP 请求交给当前 handler 处理，并对未捕获错误兜底。
     *
     * @param req 进入的 HTTP 请求。
     * @param res HTTP 响应对象。
     */
    private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        try {
            if (this.disposed) { res.destroy(); return; }
            this.notifyHitIfRelevant(req);
            await this.handler(req, res);
        } catch {
            Logger.error('Relay 请求处理异常');
            if (res.destroyed || res.writableEnded) return;
            if (res.headersSent) { res.end(); return; }
            res.statusCode = 500;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ error: { type: 'internal_error', message: 'Relay request handler failed.' } }));
        }
    }

    /**
     * 若请求是 `POST /v1/messages` 或带本地 CLI route 前缀的同等路径，触发已注册的命中回调。
     *
     * 仅匹配主转发路径，避免 404 探测、健康检查等噪声请求误清除外部计时器；
     * 回调内部异常会被吞掉并写入日志。
     *
     * @param req 进入的 HTTP 请求。
     */
    private notifyHitIfRelevant(req: http.IncomingMessage): void {
        if (!this.onHit) return;
        const method = (req.method ?? '').toUpperCase();
        if (method !== 'POST') return;
        const url = req.url ?? '';
        const path = url.split('?', 1)[0];
        if (!isRelayMessagesPath(path)) return;
        try {
            this.onHit();
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            Logger.warn(`Relay 命中回调执行失败：${message}`);
        }
    }

    /**
     * 更新内部状态缓存并触发 onStatusChange 事件。
     *
     * @param status 新的 Relay 运行状态。
     */
    private setStatus(status: RelayStatus): void {
        this.currentStatus = status;
        if (!this.disposed) this.statusEmitter.fire(status);
    }
}
