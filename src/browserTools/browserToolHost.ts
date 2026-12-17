/** @file 浏览器工具宿主侧执行器（基于 vscode.lm.invokeTool 调用内置浏览器工具）。 */

import type * as vscode from 'vscode';

import { Logger } from '../logger';
import { revealBrowserPage } from './revealBrowserPage';
import { EXPORT_SCRIPT, NAVIGATION_ORIGIN_SCRIPT, buildImportScript, parseExportResult, parseNavigationOrigin } from './sessionBridge';
import { toOrigin, isExpired, type BrowserSessionStore } from './sessionStore';
import { LM_BROWSER_TOOLS, isBrowserToolName, type BrowserToolName } from './tools';

/** 执行浏览器工具的统一接口（真实宿主与 HTTP 转发宿主都实现）。 */
export interface BrowserToolExecutor {
    /** 执行一个浏览器工具并返回 MCP 结果。 */
    execute(name: BrowserToolName, args?: Record<string, unknown>, signal?: AbortSignal): Promise<BrowserToolResult>;
}

const VS_CODE_DESKTOP_UI_KIND = 1;
const PAGE_ID_RE = /Page ID:\s*([0-9a-fA-F-]{36})/;
/** 「已有相似页面」响应里的列表项 id，形如 `  - [uuid] title (url)`。 */
const SIMILAR_PAGE_ID_RE = /^\s*-\s*\[([0-9a-fA-F-]{36})\]/m;
const NO_PAGE_MESSAGE = 'No browser page is open. Call browser_open first.';

/** MCP tool result 文本内容块。 */
export interface BrowserTextContent {
    /** 内容类型。 */
    type: 'text';
    /** 文本内容。 */
    text: string;
}

/** MCP tool result 图片内容块。 */
export interface BrowserImageContent {
    /** 内容类型。 */
    type: 'image';
    /** base64 图片数据。 */
    data: string;
    /** 图片 MIME 类型。 */
    mimeType: string;
}

/** MCP tool result 内容块。 */
export type BrowserToolContent = BrowserTextContent | BrowserImageContent;

/** 浏览器 MCP 工具执行结果。 */
export interface BrowserToolResult {
    /** 是否为工具执行错误。 */
    isError?: boolean;
    /** 返回给模型的内容块。 */
    content: BrowserToolContent[];
}

/** 一次性 cancellation token 的最小形态。 */
export interface DisposableToken {
    /** 传给 invokeTool 的 token。 */
    token: unknown;
    /** Cancel a still-running VS Code invocation before its final disposal. */
    cancel?(): void;
    /** 释放底层资源。 */
    dispose(): void;
}

/** 调用 VS Code Language Model 工具的最小接口。 */
export interface LmToolInvoker {
    /** 调用内置/已注册的 LM 工具。 */
    invokeTool(
        name: string,
        options: { input: Record<string, unknown>; toolInvocationToken?: unknown },
        token?: unknown
    ): Thenable<unknown>;
}

/** 宿主侧读取 VS Code UI kind 的最小接口。 */
export interface BrowserEnvironment {
    /** 当前 VS Code UI kind。 */
    uiKind: vscode.UIKind;
}

/** BrowserToolHost 构造参数。 */
export interface BrowserToolHostOptions {
    /** LM 工具调用器。 */
    lm?: LmToolInvoker;
    /** VS Code 环境信息。 */
    env?: BrowserEnvironment;
    /** 创建一次性 cancellation token。 */
    createCancellation?: () => DisposableToken;
    /** 显示 pageId 对应的编辑器标签；测试可注入无副作用实现。 */
    revealPage?: (pageId: string) => Promise<void>;
    /** 登录态快照存储；缺省时整套持久化静默禁用。 */
    sessionStore?: BrowserSessionStore;
}

/** 在扩展宿主进程通过 vscode.lm.invokeTool 执行浏览器工具并序列化为 MCP tool result。 */
export class BrowserToolHost implements BrowserToolExecutor {
    /** LM 工具调用器。 */
    private readonly lm: LmToolInvoker;

    /** VS Code 环境信息。 */
    private readonly env: BrowserEnvironment;

    /** 创建一次性 cancellation token。 */
    private readonly createCancellation: () => DisposableToken;

    /** 页面显示器，失败不阻止浏览器工具实际执行。 */
    private readonly revealPage: (pageId: string) => Promise<void>;

    /** 当前跟踪的浏览器页面 id（最近一次 open 的结果）。 */
    private currentPageId?: string;

    /** 登录态快照存储；未注入时不做任何持久化。 */
    private readonly sessionStore?: BrowserSessionStore;

    /** 当前页 origin，用于搭车快照时校验状态是否落定。 */
    private currentOrigin?: string;
    /** Fence asynchronous origin probes, restores and exports across overlapping navigations. */
    private navigationGeneration = 0;

    /**
     * 创建浏览器工具宿主。
     * @param options LM 调用器、页面显示器及可选登录态存储。
     */
    public constructor(options: BrowserToolHostOptions = {}) {
        this.lm = options.lm ?? loadVscodeLm();
        this.env = options.env ?? loadVscodeEnv();
        this.createCancellation = options.createCancellation ?? loadVscodeCancellation();
        this.sessionStore = options.sessionStore;
        this.revealPage = options.revealPage ?? revealBrowserPage;
    }

    /** 按浏览器工具名分派到底层 VS Code 内置 LM 浏览器工具。 */
    public async execute(name: BrowserToolName, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<BrowserToolResult> {
        if (!isBrowserToolName(name)) {
            return this.error(`Unknown tool: ${String(name)}`);
        }
        if (this.env.uiKind !== VS_CODE_DESKTOP_UI_KIND) {
            return this.error('Browser tools are only available in VS Code desktop.');
        }
        if (typeof this.lm?.invokeTool !== 'function') {
            return this.error('vscode.lm.invokeTool is unavailable. Update VS Code to 1.110+ and enable workbench.browser.enableChatTools.');
        }
        try {
            signal?.throwIfAborted();
            return await this.dispatch(name, args, signal);
        } catch (err) {
            return this.error(describeInvokeFailure(err instanceof Error ? err.message : String(err)));
        } finally {
            // browser_open 自身已在 runOpen 内处理恢复，且此刻页面刚导航完，交由下次调用搭车更稳。
            if (name !== 'browser_open' && !signal?.aborted) {
                await this.safeCapture(signal);
            }
        }
    }

    /** 按工具名分派到对应的执行方法。 */
    private async dispatch(name: BrowserToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<BrowserToolResult> {
        switch (name) {
            case 'browser_open':
                return this.runOpen(args, signal);
            case 'browser_navigate':
                return this.runNavigate(args, signal);
            case 'browser_get_content':
                return this.runReadPage(signal);
            case 'browser_console':
                return this.runConsole(signal);
            case 'browser_screenshot':
                return this.runScreenshot(signal);
            case 'browser_eval':
                return this.runEval(args, signal);
        }
    }

    /**
     * 打开目标 URL。
     *
     * 内置 open_browser_page 有两种返回形态：
     * - 真正新开了页面 → `Page ID: <uuid>`，此时页面已停在目标 URL；
     * - 命中「已有相似页面」→ 只列出候选页 id 并要求调用方自行处理，**不会导航**，
     *   被复用的页面常常还停在 about:blank。
     *
     * 因此复用分支必须由本方法补一次 navigate，否则表现为「打开总是卡在 about:blank」。
     * 另外注入过登录态时也要重新导航，让 cookie 先于目标页首屏请求生效。
     * @param args 目标 URL 与可选强制新开标志。
     * @returns 打开或复用页面后的工具结果。
     */
    private async runOpen(args: Record<string, unknown>, signal?: AbortSignal): Promise<BrowserToolResult> {
        const url = typeof args.url === 'string' ? args.url.trim() : '';
        if (!url) {
            return this.error('`url` is required and must be a non-empty string.');
        }
        const input: Record<string, unknown> = { url };
        if (args.forceNew === true) {
            input.forceNew = true;
        }
        const generation = ++this.navigationGeneration;
        const text = await this.invokeText(LM_BROWSER_TOOLS.open, input, signal);
        signal?.throwIfAborted();
        if (generation !== this.navigationGeneration) return { content: [{ type: 'text', text }] };
        const openedPageId = PAGE_ID_RE.exec(text)?.[1];
        const reusedPageId = openedPageId ? undefined : SIMILAR_PAGE_ID_RE.exec(text)?.[1];
        const pageId = openedPageId ?? reusedPageId;
        if (pageId) {
            this.currentPageId = pageId;
            await this.safeRevealPage(pageId);
        }
        signal?.throwIfAborted();
        if (!pageId || generation !== this.navigationGeneration) return { content: [{ type: 'text', text }] };
        this.currentOrigin = toOrigin(url);

        const restored = await this.restoreSession(url, pageId, generation, signal);
        let result = text;
        if (generation === this.navigationGeneration && (restored || reusedPageId)) {
            result = await this.invokeText(LM_BROWSER_TOOLS.navigate, { pageId, type: 'url', url }, signal);
        }
        await this.rememberNavigationOrigin(pageId, generation, url, signal);
        return { content: [{ type: 'text', text: result }] };
    }

    /**
     * 显示当前浏览器标签并导航。
     * @param args 目标 URL。
     * @returns 导航结果或参数错误。
     */
    private async runNavigate(args: Record<string, unknown>, signal?: AbortSignal): Promise<BrowserToolResult> {
        const url = typeof args.url === 'string' ? args.url.trim() : '';
        if (!url) {
            return this.error('`url` is required and must be a non-empty string.');
        }
        const pageId = this.requirePageId();
        if (!pageId) {
            return this.error(NO_PAGE_MESSAGE);
        }
        const generation = ++this.navigationGeneration;
        await this.safeRevealPage(pageId);
        if (generation !== this.navigationGeneration || this.currentPageId !== pageId) return this.error('Navigation superseded.');
        const text = await this.invokeText(LM_BROWSER_TOOLS.navigate, { pageId, type: 'url', url }, signal);
        await this.rememberNavigationOrigin(pageId, generation, url, signal);
        return { content: [{ type: 'text', text }] };
    }

    /** Bind future exports to the committed top-level origin, only for the still-current navigation. */
    private async rememberNavigationOrigin(pageId: string, generation: number, requested: string, signal?: AbortSignal): Promise<void> {
        signal?.throwIfAborted();
        if (generation !== this.navigationGeneration || pageId !== this.currentPageId) return;
        this.currentOrigin = toOrigin(requested);
        if (!this.sessionStore || !this.currentOrigin) return;
        try {
            const raw = await this.invokeText(LM_BROWSER_TOOLS.eval, { pageId, code: NAVIGATION_ORIGIN_SCRIPT }, signal);
            const origin = parseNavigationOrigin(raw);
            if (!signal?.aborted && origin && generation === this.navigationGeneration && pageId === this.currentPageId) this.currentOrigin = origin;
        } catch { /* Failed observation keeps the requested origin; never trust page content instead. */ }
    }

    /** 显示并读取当前页面；@returns 页面文本快照或未打开页面错误。 */
    private async runReadPage(signal?: AbortSignal): Promise<BrowserToolResult> {
        const pageId = this.requirePageId();
        if (!pageId) {
            return this.error(NO_PAGE_MESSAGE);
        }
        await this.safeRevealPage(pageId);
        const text = await this.invokeText(LM_BROWSER_TOOLS.read, { pageId }, signal);
        return { content: [{ type: 'text', text }] };
    }

    /** 显示当前页面并提取控制台事件；@returns 控制台文本或未打开页面错误。 */
    private async runConsole(signal?: AbortSignal): Promise<BrowserToolResult> {
        const pageId = this.requirePageId();
        if (!pageId) {
            return this.error(NO_PAGE_MESSAGE);
        }
        await this.safeRevealPage(pageId);
        const text = await this.invokeText(LM_BROWSER_TOOLS.read, { pageId }, signal);
        return { content: [{ type: 'text', text: extractRecentEvents(text) }] };
    }

    /** 显示当前页面并截图；@returns 图片内容或截图失败说明。 */
    private async runScreenshot(signal?: AbortSignal): Promise<BrowserToolResult> {
        const pageId = this.requirePageId();
        if (!pageId) {
            return this.error(NO_PAGE_MESSAGE);
        }
        await this.safeRevealPage(pageId);
        const raw = await this.invoke(LM_BROWSER_TOOLS.screenshot, { pageId }, signal);
        const image = extractImage(raw);
        if (image) {
            return { content: [{ type: 'image', data: image.data, mimeType: image.mimeType }] };
        }
        const text = extractText(raw).trim();
        return this.error(text || 'Screenshot returned no image data.');
    }

    /**
     * 在当前页面执行 Playwright 脚本前显示对应标签。
     * @param args 待执行脚本。
     * @returns 脚本结果或参数错误。
     */
    private async runEval(args: Record<string, unknown>, signal?: AbortSignal): Promise<BrowserToolResult> {
        const code = typeof args.script === 'string' ? args.script.trim() : '';
        if (!code) {
            return this.error('`script` is required and must be a non-empty string.');
        }
        const pageId = this.requirePageId();
        if (!pageId) {
            return this.error(NO_PAGE_MESSAGE);
        }
        await this.safeRevealPage(pageId);
        const text = await this.invokeText(LM_BROWSER_TOOLS.eval, { pageId, code }, signal);
        return { content: [{ type: 'text', text }] };
    }

    /**
     * 在页面工具调用前显示目标标签；后台登录态导入导出不额外抢占标签。
     * @param pageId 本次实际操作的页面 ID。
     * @returns 尝试显示完成；显示失败仅记录日志。
     */
    private async safeRevealPage(pageId: string): Promise<void> {
        try {
            await this.revealPage(pageId);
        } catch (err) {
            Logger.warn(`显示浏览器标签失败，继续执行工具：${pageId}`, err);
        }
    }

    /** 返回当前 pageId，不存在时返回 undefined。 */
    private requirePageId(): string | undefined {
        return this.currentPageId;
    }

    /**
     * 按目标 url 的 origin 查快照并注入页面。
     *
     * 返回是否实际注入过；未配置存储、无快照或注入失败均返回 false。
     */
    private async restoreSession(url: string, pageId: string, generation: number, signal?: AbortSignal): Promise<boolean> {
        const origin = toOrigin(url);
        if (!this.sessionStore || !origin || !this.currentPageId) {
            return false;
        }
        try {
            const snapshot = await this.sessionStore.load(origin);
            if (signal?.aborted || !snapshot || snapshot.origin !== origin || this.currentPageId !== pageId || this.navigationGeneration !== generation) {
                return false;
            }
            const now = Date.now();
            const cookies = snapshot.cookies.filter((cookie) => !isExpired(cookie, now));
            if (cookies.length === 0 && snapshot.localStorage.length === 0 && snapshot.sessionStorage.length === 0) {
                return false;
            }
            await this.invoke(LM_BROWSER_TOOLS.eval, {
                pageId: this.currentPageId,
                code: buildImportScript({ ...snapshot, cookies })
            }, signal);
            return true;
        } catch (err) {
            if (!signal?.aborted) Logger.warn(`浏览器登录态恢复失败：${origin}`, err);
            return false;
        }
    }

    /**
     * 导出当前页登录态并按 origin 落盘。
     *
     * 仅在状态落定时写入：origin 为 http(s)、页面已加载完成、且与当前 origin 一致。
     * 任一不满足则跳过本次快照（不写入也不清除）。
     * 注意此处不做非空守卫——用户主动登出时空 cookie 即正确状态，须如实覆盖。
     */
    private async captureSession(signal?: AbortSignal): Promise<void> {
        if (!this.sessionStore || !this.currentPageId) {
            return;
        }
        const pageId = this.currentPageId, generation = this.navigationGeneration;
        const raw = await this.invokeText(LM_BROWSER_TOOLS.eval, { pageId, code: EXPORT_SCRIPT }, signal);
        if (signal?.aborted || this.currentPageId !== pageId || generation !== this.navigationGeneration) return;
        const payload = parseExportResult(raw);
        if (!payload) {
            return;
        }
        const origin = toOrigin(payload.url);
        if (!origin || (this.currentOrigin && origin !== this.currentOrigin)) {
            return;
        }
        this.currentOrigin = origin;
        await this.sessionStore.save({
            origin,
            savedAt: new Date().toISOString(),
            cookies: payload.cookies,
            localStorage: payload.localStorage,
            sessionStorage: payload.sessionStorage
        });
    }

    /** 包裹 captureSession，吞掉全部异常——持久化失败绝不能影响主工具返回值。 */
    private async safeCapture(signal?: AbortSignal): Promise<void> {
        if (!this.sessionStore) {
            return;
        }
        try {
            await this.captureSession(signal);
        } catch (err) {
            if (!signal?.aborted) Logger.warn('浏览器登录态保存失败，已忽略。', err);
        }
    }

    /** 调用 LM 工具并把结果内容拼成文本。 */
    private async invokeText(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
        return extractText(await this.invoke(name, input, signal));
    }

    /** Cancel only this invocation and discard stale results even if the host ignores its token. */
    private async invoke(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
        signal?.throwIfAborted();
        const cancellation = this.createCancellation();
        const cancel = () => cancellation.cancel?.();
        signal?.addEventListener('abort', cancel, { once: true });
        try {
            const result = await this.lm.invokeTool(name, { input, toolInvocationToken: undefined }, cancellation.token);
            signal?.throwIfAborted();
            return result;
        } finally {
            signal?.removeEventListener('abort', cancel);
            cancellation.dispose();
        }
    }

    /** 构造统一 MCP isError 结果。 */
    private error(text: string): BrowserToolResult {
        return { isError: true, content: [{ type: 'text', text }] };
    }
}

/** Chromium 未能创建浏览器上下文时的内部报错特征（Linux 上最常见）。 */
const BROKEN_CONTEXT_RE = /newPage[\s\S]*reading '_page'|Target page, context or browser has been closed/;

/**
 * 给内置浏览器的底层报错补一段可操作的定位提示。
 *
 * VS Code 内置浏览器在 Linux 上常因缺少 Chromium 运行库、无可用显示或沙箱受限而
 * 创建不出浏览器上下文，抛出的原始信息（读取 `_page` 失败）无法指向真实原因。
 */
function describeInvokeFailure(message: string): string {
    if (!BROKEN_CONTEXT_RE.test(message)) {
        return message;
    }
    return `${message}\n\nVS Code 内置浏览器未能创建页面（常见于 Linux）。请检查：`
        + '\n1. 安装 Chromium 运行依赖（libnss3、libatk-1.0、libgbm、libasound2 等）；'
        + '\n2. 无桌面环境时提供显示，如 xvfb-run 启动 VS Code；'
        + '\n3. root 账户下需允许沙箱或以非 root 用户运行；'
        + '\n4. 在命令面板执行 "Developer: Reload Window" 后重试 browser_open。';
}

/** 从 LanguageModelToolResult 抽取全部文本内容块拼接成字符串。 */
function extractText(raw: unknown): string {
    if (typeof raw === 'string') {
        return raw;
    }
    const parts = toContentArray(raw);
    const texts: string[] = [];
    for (const part of parts) {
        if (typeof part === 'string') {
            texts.push(part);
            continue;
        }
        if (part && typeof part === 'object') {
            const value = (part as { value?: unknown }).value;
            if (typeof value === 'string') {
                texts.push(value);
            }
        }
    }
    return texts.join('\n');
}

/** 从 LanguageModelToolResult 抽取第一个二进制图片部件并 base64 编码。 */
function extractImage(raw: unknown): { data: string; mimeType: string } | undefined {
    for (const part of toContentArray(raw)) {
        if (!part || typeof part !== 'object') {
            continue;
        }
        const source = part as { data?: unknown; mimeType?: unknown };
        const base64 = toBase64(source.data);
        if (!base64) {
            continue;
        }
        const mimeType = typeof source.mimeType === 'string' && source.mimeType.trim().length > 0
            ? source.mimeType.trim()
            : 'image/jpeg';
        return { data: base64, mimeType };
    }
    return undefined;
}

/** 把 LanguageModelToolResult / 数组 / 单值统一成内容块数组。 */
function toContentArray(raw: unknown): unknown[] {
    if (Array.isArray(raw)) {
        return raw;
    }
    if (raw && typeof raw === 'object') {
        const content = (raw as { content?: unknown }).content;
        if (Array.isArray(content)) {
            return content;
        }
    }
    return raw === undefined || raw === null ? [] : [raw];
}

/** 把多种二进制形态（Uint8Array / Buffer / {type:'Buffer',data} / VSBuffer.buffer）转成 base64，非二进制返回空。 */
function toBase64(data: unknown): string {
    if (!data) {
        return '';
    }
    if (data instanceof Uint8Array) {
        return data.byteLength > 0 ? Buffer.from(data).toString('base64') : '';
    }
    if (typeof data === 'object') {
        const obj = data as { data?: unknown; buffer?: unknown };
        if (Array.isArray(obj.data) && obj.data.length > 0) {
            return Buffer.from(obj.data as number[]).toString('base64');
        }
        if (obj.buffer instanceof Uint8Array && obj.buffer.byteLength > 0) {
            return Buffer.from(obj.buffer).toString('base64');
        }
    }
    return '';
}

/** 从 read_page 文本里截取 `Recent events:` 段，没有则给出占位说明。 */
function extractRecentEvents(text: string): string {
    const idx = text.indexOf('Recent events:');
    if (idx < 0) {
        return 'No console events recorded for the current page.';
    }
    const rest = text.slice(idx);
    const snapshotIdx = rest.indexOf('\nSnapshot:');
    return (snapshotIdx >= 0 ? rest.slice(0, snapshotIdx) : rest).trim();
}

function loadVscodeLm(): LmToolInvoker {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('vscode').lm as LmToolInvoker;
}

function loadVscodeEnv(): BrowserEnvironment {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('vscode').env as BrowserEnvironment;
}

function loadVscodeCancellation(): () => DisposableToken {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const vscodeApi = require('vscode') as { CancellationTokenSource: new () => { token: unknown; dispose(): void } };
    return () => new vscodeApi.CancellationTokenSource();
}
