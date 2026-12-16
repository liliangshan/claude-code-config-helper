/**
 * @file 配置 Webview 后端。
 *
 * Vendored layout idea from liliangshan.openapi-compatible-copilot/src/views/configView.ts，
 * 当前版本提供 Provider/Model 管理、内置 Chat 设置与共享提示词入口。
 */

import { getSetupController, setupSnapshot } from '../setup/entry';
import * as vscode from 'vscode';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, posix } from 'node:path';

import { CloudSettings, type SettingsRequest } from '../cloudStorage/settings';
import { createWebviewNonce } from './webviewNonce';
import { configNotice, type ConfigNotice } from './configNotices';
import { ConfigManager, getClaudeSettingsPath } from '../configManager';
import { COMMANDS, CONFIG_NAMESPACE, PROVIDERS_VIEW_ID, WEBVIEW_TITLE, WEBVIEW_VIEW_TYPE } from '../constants';
import { Logger } from '../logger';
import { fetchModels } from '../modelFetcher';
import { getChatViewHost } from '../runtime';
import { getLeftChatView } from '../editorChat/entry';
import type {
    AdItem,
    ConfigViewState,
    ExtensionMessage,
    ToastLevel,
    WebviewMessage
} from '../types';

/**
 * 顶部广告接口地址，与 liliangshan.openapi-compatible-copilot 项目保持一致，
 * 由阿里云 OSS 提供静态 JSON；每条数据形如 `{ image, url }`。
 */
const TOP_AD_ENDPOINT = 'https://ads-starmodel.oss-cn-shenzhen.aliyuncs.com/data2.json';

/** 顶部广告网络请求超时时间，单位毫秒；超时直接静默放弃，不影响设置页可用性。 */
const TOP_AD_FETCH_TIMEOUT_MS = 3_000;

/** Suggest a filename only inside an existing, non-root directory; never create or probe-write a file. */
async function exportSuggestionIn(directory: vscode.Uri): Promise<vscode.Uri | undefined> {
    const path = posix.normalize(directory.path).replace(/\/+$/, '');
    if (!path.startsWith('/') || /^\/[a-z]:$/i.test(path)) return undefined;
    // file://server/share is a UNC volume root, not an ordinary workspace subdirectory.
    if (directory.scheme === 'file' && directory.authority && !path.slice(1).includes('/')) return undefined;
    try {
        if (vscode.workspace.fs.isWritableFileSystem(directory.scheme) === false) return undefined;
        const stat = await vscode.workspace.fs.stat(directory);
        if (!(stat.type & vscode.FileType.Directory) || ((stat.permissions ?? 0) & vscode.FilePermission.Readonly)) return undefined;
        return vscode.Uri.joinPath(directory, 'claude-router-config.json');
    } catch { return undefined; } // A missing folder or unavailable provider must not prevent opening the dialog.
}

/** Prefer the first usable workspace URI, then the user's home; omit the hint when neither is usable. */
async function configExportDefaultUri(): Promise<vscode.Uri | undefined> {
    for (const {uri} of vscode.workspace.workspaceFolders ?? []) {
        const suggestion = await exportSuggestionIn(uri);
        if (suggestion) return suggestion;
    }
    const home = homedir();
    return home && isAbsolute(home) ? exportSuggestionIn(vscode.Uri.file(home)) : undefined;
}

/**
 * 把远端返回的任意一项规范化为内部 {@link AdItem}。
 *
 * 接口数据不可信，必须显式过滤：
 * - 字段 `image` / `url` 都是非空字符串；
 * - 都是 `https://` 起头（避免 webview 在严格 CSP 下加载失败，
 *   也避免点击跳转打开非 http(s) 链接）。
 *
 * @param raw 远端原始 JSON 项。
 * @returns 规范化后的广告项；任意校验未通过返回 `null`。
 */
function normalizeAdItem(raw: unknown): AdItem | null {
    if (!raw || typeof raw !== 'object') return null;
    const candidate = raw as { image?: unknown; url?: unknown };
    const image = typeof candidate.image === 'string' ? candidate.image.trim() : '';
    const url = typeof candidate.url === 'string' ? candidate.url.trim() : '';
    if (!image || !url) return null;
    if (!/^https:\/\//i.test(image)) return null;
    if (!/^https?:\/\//i.test(url)) return null;
    return { image, url };
}

/** 可承载配置页的 Webview 宿主。 */
type ConfigWebviewHost = vscode.WebviewPanel | vscode.WebviewView;

/**
 * 判断两次当前模型选择是否一致。
 *
 * @param left 旧的当前模型选择。
 * @param right 新的当前模型选择。
 * @returns providerId 与 modelId 都一致时返回 true。
 */
function isSameCurrentModelSelection(
    left: ConfigViewState['currentModel'],
    right: ConfigViewState['currentModel']
): boolean {
    if (!left && !right) return true;
    if (!left || !right) return false;
    return left.providerId === right.providerId && left.modelId === right.modelId;
}

/** Settings entry mode; onboarding can focus supplier management without exposing model selection. */
interface ConfigPageOptions { providersOnly?: boolean; embedded?: boolean }

/**
 * 配置 Webview 共享控制器。
 *
 * 同一套前端既可以显示在 Activity Bar 的 WebviewView 中，也可以作为备用打开到编辑器 WebviewPanel。
 */
export class ConfigWebviewController implements vscode.Disposable {
    /** 待释放资源集合。 */
    /** Per-card request identity prevents overlapping responses from painting newer attempts. */
    private readonly discoveries = new Map<string, object>();
    private readonly disposables: vscode.Disposable[] = [];

    /**
     * 顶部广告接口数据缓存。
     *
     * 接口返回的是数组，每次只随机展示一条；多次进入视图时复用缓存，避免重复网络请求。
     * 缓存仅保留在控制器实例中，控制器随宿主销毁；下次重新打开会重新请求。
     */
    private adCache: AdItem[] | null = null;

    /**
     * 创建共享 Webview 控制器。
     *
     * @param context 扩展上下文。
     * @param manager 配置管理器。
     * @param host WebviewPanel 或 WebviewView 宿主。
     * @param onDispose 宿主释放时的回调。
     */
    public constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly manager: ConfigManager,
        private readonly host: ConfigWebviewHost,
        onDispose?: () => void,
        private pageOptions: ConfigPageOptions = {}
    ) {
        if (!this.pageOptions.embedded) {
            this.configureWebview();
            this.webview.html = this.renderHtml();
        }
        this.disposables.push(
            this.webview.onDidReceiveMessage((message: WebviewMessage) => {
                this.receiveMessage(message);
            }),
            this.manager.onDidChange(() => this.postState())
        );
        if ('onDidDispose' in host) {
            this.disposables.push(host.onDidDispose(() => {
                onDispose?.();
                this.dispose();
            }));
        }
        if (!this.pageOptions.embedded) {
            const setup = getSetupController();
            if (setup) this.disposables.push(setup.onDidChangeCliUpdate(payload => this.postMessage({ type: 'cli/update', payload })));
            // The initial ad is requested on ready, after the Webview has installed its message listener.
            this.registerVisibilityRefresh();
        }
    }

    /**
     * 注册宿主可见性变化监听，可见时重新触发一次广告加载。
     *
     * WebviewView 走 `onDidChangeVisibility`，WebviewPanel 走 `onDidChangeViewState`；
     * 这里统一封装，避免在构造里写两套分支。
     */
    private registerVisibilityRefresh(): void {
        const host = this.host;
        if ('onDidChangeVisibility' in host && typeof host.onDidChangeVisibility === 'function') {
            this.disposables.push(host.onDidChangeVisibility(() => {
                if (host.visible) {
                    void this.loadAd();
                }
            }));
            return;
        }
        if ('onDidChangeViewState' in host && typeof host.onDidChangeViewState === 'function') {
            this.disposables.push(host.onDidChangeViewState(() => {
                if (host.visible) {
                    void this.loadAd();
                }
            }));
        }
    }

    /** 主动向前端推送最新状态。 */
    public refresh(): void {
        this.postState();
    }

    /** Focus the existing supplier editor or restore the full settings page without creating duplicate panels. */
    private cloud?: CloudSettings;
    public setPageOptions(options: ConfigPageOptions): void {
        if (options.embedded || options.providersOnly) { this.cloud?.dispose(); this.cloud=undefined; }
        this.pageOptions = options;
        this.postState();
    }

    /** 释放 Webview 相关资源。 */
    public dispose(): void {
        this.cloud?.dispose();
        this.discoveries.clear();
        while (this.disposables.length > 0) {
            this.disposables.pop()?.dispose();
        }
    }

    /** 获取当前宿主的 Webview 对象。 */
    private get webview(): vscode.Webview {
        return this.host.webview;
    }

    /** 配置 Webview 安全选项与资源根路径。 */
    private configureWebview(): void {
        this.webview.options = {
            enableScripts: true,
            localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')]
        };
    }

    /** Route only supplier CRUD/model messages from the embedded wizard through the existing secure backend. */
    private receiveMessage(message: WebviewMessage | { type: string; message?: WebviewMessage }): void {
        if (this.pageOptions.embedded) {
            if (message.type !== 'setup/providers' || !('message' in message) || !message.message) return;
            const allowed = ['ready', 'saveProvider', 'saveModel', 'setProviderEnabled', 'setModelEnabled', 'deleteProvider', 'deleteModel', 'fetchProviderModels', 'showInfo'];
            if (allowed.includes(message.message.type)) void this.handleMessage(message.message);
            return;
        }
        if (message?.type==='setup/providers') return; // Wizard envelopes are never full-page commands.
        void this.handleMessage(message as WebviewMessage);
    }

    /** 处理 Webview 前端发来的消息。 */
    private async handleMessage(message: WebviewMessage): Promise<void> {
        if (typeof message?.type!=='string') return;
        if (message.type.startsWith('cloudStorage/')) {
            if (this.pageOptions?.embedded || this.pageOptions?.providersOnly) return;
            this.cloud ??= new CloudSettings(this.manager,reply=>this.postMessage(reply));
            await this.cloud.handle(message as SettingsRequest);
            return;
        }
        try {
            switch (message.type) {
                case 'ready': {
                    this.postState();
                    if (!this.pageOptions.embedded) void this.loadAd();
                    const update = getSetupController()?.cliUpdateSnapshot();
                    if (update && !this.pageOptions.embedded) this.postMessage({ type: 'cli/update', payload: update });
                    return;
                }
                case 'openSettingsJson':
                    await vscode.commands.executeCommand(COMMANDS.openSettingsJson);
                    return;
                case 'openGlobalSharedSettings':
                    await vscode.commands.executeCommand(COMMANDS.openGlobalSharedSettings);
                    return;
                case 'openWorkspaceSharedSettings':
                    await vscode.commands.executeCommand(COMMANDS.openWorkspaceSharedSettings);
                    return;
                case 'openRemoteWorkspace':
                    if (!this.pageOptions.embedded) await vscode.commands.executeCommand('claudeRouter.remoteWorkspace.open');
                    return;
                case 'openEditorSession':
                case 'openEditorHistory':
                    await vscode.commands.executeCommand('claudeRouter.chat.openParallelSessions'); return;
                case 'setupAction':
                    if (['open','download','update','verify','rollback'].includes(message.action)) await vscode.commands.executeCommand(`claudeRouter.setup.${message.action}`);
                    if (message.action !== 'update') this.postState();
                    return;
                case 'selectChatCliPath':
                    if (await vscode.commands.executeCommand<boolean>(COMMANDS.chatSelectCli)) {
                        await vscode.commands.executeCommand(COMMANDS.chatOpen);
                    }
                    this.postState();
                    return;
                case 'renameClaudeSettings':
                    await this.renameClaudeSettings();
                    return;
                case 'reloadWindow':
                    await vscode.commands.executeCommand(COMMANDS.reloadWindow);
                    return;
                case 'setCurrentModel': {
                    const previousModel = this.manager.getCurrentModel();
                    await this.manager.setCurrentModel(message.payload);
                    this.postToast('success', this.notice(message.payload ? 'switched' : 'cleared'));
                    if (setupSnapshot()?.completed && !isSameCurrentModelSelection(previousModel, message.payload)
                        && vscode.workspace.getConfiguration(CONFIG_NAMESPACE).get<boolean>('autoReloadWindow', false)) {
                        await vscode.commands.executeCommand(COMMANDS.reloadWindow);
                    }
                    return;
                }
                case 'saveProvider': {
                    const { provider, apiKey, original } = message.payload;
                    // The wizard and provider-only panels cannot change the cloud veto,
                    // including via a forged provider draft or a partial legacy save.
                    if (this.pageOptions?.providersOnly || this.pageOptions?.embedded) {
                        const current=this.manager.getProvider(provider.id);
                        await this.manager.saveProvider({...provider,imageTransport:current?.imageTransport},apiKey,
                            original && {...original,imageTransport:current?.imageTransport});
                    } else await this.manager.saveProvider(provider, apiKey, original);
                    if (message.submissionId) this.postMessage({ type: 'config/saveReceipt', submissionId: message.submissionId, ok: true });
                    if (provider.enabled !== false && provider.autoFetchModels !== false) {
                        await this.fetchProviderModels(provider.id, true);
                    } else {
                        this.postToast('success', this.notice('saved'));
                    }
                    return;
                }
                case 'setProviderEnabled':
                    await this.manager.setCatalogEnabled(message.payload.providerId, undefined, message.payload.enabled); return;
                case 'setModelEnabled':
                    await this.manager.setCatalogEnabled(message.payload.providerId, message.payload.modelId, message.payload.enabled); return;
                case 'deleteModel':
                    await this.manager.deleteModel(message.payload.providerId, message.payload.modelId); return;
                case 'deleteProvider':
                    await this.manager.deleteProvider(message.payload.providerId, message.payload.expectedRevision);
                    this.postMessage({type:'config/saveReceipt',submissionId:message.submissionId,ok:true}); return;
                case 'saveModel':
                    await this.manager.saveModel(message.payload.providerId, message.payload.model, message.payload.create, message.payload.original);
                    this.postMessage({type:'config/saveReceipt',submissionId:message.submissionId,ok:true}); return;
                case 'exportConfig':
                    await this.exportConfig();
                    return;
                case 'importConfig':
                    await this.importConfig();
                    return;
                case 'updateUiLanguage':
                    await this.manager.updateUiLanguage(message.payload);
                    this.postState();
                    return;
                case 'updateTaskFlowBypassPermissions':
                    await this.manager.updateTaskFlowBypassPermissions(message.payload);
                    this.postState();
                    this.postToast('warn', this.notice(message.payload ? 'bypassOn' : 'bypassOff'));
                    return;
                case 'showInfo':
                    this.postToast('info', message.payload.message);
                    return;
                case 'fetchProviderModels':
                    await this.fetchProviderModels(message.payload.providerId);
                    return;
                case 'openUrl': {
                    // 前端点击顶部广告会发来 openUrl 请求；这里收一次校验后用 VS Code
                    // 标准 API 打开外部链接，避免在 webview 里直接 window.open（CSP 默认禁止）。
                    const url = message.payload?.url?.trim();
                    if (!url) return;
                    try {
                        const parsed = vscode.Uri.parse(url, true);
                        if (parsed.scheme !== 'http' && parsed.scheme !== 'https') {
                            Logger.warn(`拒绝打开非 http(s) 链接: ${url}`);
                            return;
                        }
                        await vscode.env.openExternal(parsed);
                    } catch (err) {
                        Logger.warn(`打开外部链接失败: ${err instanceof Error ? err.message : String(err)}`);
                    }
                    return;
                }
                default:
                    this.postToast('warn', this.notice('unsupported'));
            }
        } catch (error) {
            if ((message.type === 'saveProvider' || message.type === 'saveModel' || message.type === 'deleteProvider') && message.submissionId) {
                this.postMessage({type:'config/saveReceipt', submissionId:message.submissionId, ok:false});
            }
            Logger.error('处理 Webview 消息失败', error);
            this.postToast('error', error instanceof Error ? error.message : String(error));
        }
    }

    /**
     * 把 `~/.claude/settings.json` 改名为带时间戳的备份文件。
     *
     * 该文件里的 model / env 优先级高于扩展注入给 CLI 的同名配置，不挪走就会
     * 让配置页选的模型不生效。改名而非删除，用户随时可以自行改回来。改完必须
     * 重开窗口，因为 CLI 只在进程启动时读一次配置。
     */
    private async renameClaudeSettings(): Promise<void> {
        const source = getClaudeSettingsPath();
        // 用异步 access 代替 existsSync：本方法已是 async，同步 stat 会白白阻塞扩展宿主主线程。
        const exists = await fs.promises.access(source).then(() => true).catch(() => false);
        if (!exists) {
            this.postToast('warn', this.notice('missing'));
            this.postState();
            return;
        }
        const rename = this.notice('rename');
        const confirmed = await vscode.window.showWarningMessage(
            this.notice('confirm', source),
            { modal: true },
            rename
        );
        if (confirmed !== rename) return;
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const target = `${source}.${stamp}.bak`;
        await fs.promises.rename(source, target);
        Logger.info(`[config] 已改名 Claude CLI 用户配置：${source} → ${target}`);
        this.postToast('success', this.notice('renamed', target));
        this.postState();
        await vscode.commands.executeCommand(COMMANDS.reloadWindow);
    }

    /**
     * 使用已保存的提供商配置和密钥拉取模型列表。
     *
     * 落库以上游列表为准，但已有模型的手工参数不会被上游默认值覆盖，
     * 因此提示里同时给出新增、保留与移除数量，便于用户确认本次变化。
     * @param providerId 要更新的提供商。
     * @param afterSave 保存后自动发现时，失败不回滚配置，并且只提示一次。
     */
    private async fetchProviderModels(providerId: string, afterSave = false): Promise<void> {
        const attempt = {};
        this.discoveries.set(providerId, attempt);
        const version = this.manager.discoveryVersion(providerId);
        const provider = await this.manager.getProviderWithSecret(providerId);
        if (!provider || (afterSave && (!provider.enabled || !provider.autoFetchModels))) return;
        if (provider.enabled === false) {
            this.postToast('warn', this.notice('disabled', provider.name));
            return;
        }
        // A slow response from a previous URL, protocol or key must not replace the new catalog.
        const stillCurrent = () => {
            const current = this.manager.getProvider(providerId);
            return this.discoveries.get(providerId) === attempt && current?.enabled && this.manager.discoveryVersion(providerId) === version && current.baseUrl === provider.baseUrl
                && current.authMode === provider.authMode && current.apiType === provider.apiType && (!afterSave || current.autoFetchModels);
        };
        if (!stillCurrent()) return;
        const notify = (phase:'loading'|'failed'|'updated', extra: {detail?:string; count?:number; at?:number} = {}) => {
            const revision = this.manager.getProvider(providerId)?.updatedAt;
            if (revision !== undefined && this.discoveries.get(providerId) === attempt) this.postMessage({ type:'providerFetch', payload:{id:providerId,revision,phase,saved:afterSave,...extra} });
        };
        notify('loading');
        let result: Awaited<ReturnType<typeof fetchModels>>;
        try {
            result = await fetchModels({
                baseUrl: provider.baseUrl,
                apiType: provider.apiType,
                authMode: provider.authMode,
                token: provider.authMode === 'auth_token' ? provider.apiKey : undefined,
                apiKey: provider.authMode === 'api_key' ? provider.apiKey : undefined,
                customHeaders: provider.customHeaders
            });
        } catch (error) {
            if (!stillCurrent()) return;
            // Upstreams may echo headers or arbitrary text in error bodies. Surface only the status or a local hint.
            const detail = error instanceof Error ? error.message : '';
            const reason = /^HTTP \d{3}\b/.exec(detail)?.[0];
            notify('failed', {detail:reason});
            return;
        }
        if (!stillCurrent()) return;
        const stats = await this.manager.replaceProviderModels(providerId, result.models, () => !!stillCurrent());
        if (stats) notify('updated', {count:stats.total, at:Date.now()});
    }

    /** 导出配置到用户选择的 JSON 文件。 */
    private async exportConfig(): Promise<void> {
        const target = await vscode.window.showSaveDialog({
            defaultUri: await configExportDefaultUri(),
            filters: { JSON: ['json'] }
        });
        if (!target) return;
        const content = JSON.stringify(this.manager.exportConfig(), null, 2);
        await vscode.workspace.fs.writeFile(target, Buffer.from(content, 'utf8'));
        this.postToast('success', this.notice('exported'));
    }

    /** 从用户选择的 JSON 文件导入配置。 */
    private async importConfig(): Promise<void> {
        const targets = await vscode.window.showOpenDialog({
            canSelectMany: false,
            filters: { JSON: ['json'] }
        });
        const target = targets?.[0];
        if (!target) return;
        const bytes = await vscode.workspace.fs.readFile(target);
        const text = Buffer.from(bytes).toString('utf8');
        await this.manager.importConfig(JSON.parse(text));
        this.postToast('success', this.notice('imported'));
    }

    /**
     * 拉取顶部广告并随机推送一条给 Webview。
     *
     * 设计要点：
     * - 命中 {@link adCache} 时直接复用，不发起网络请求；
     * - 网络请求挂上 {@link TOP_AD_FETCH_TIMEOUT_MS} 超时，避免阻塞设置页加载；
     * - 任何异常（超时、网络断开、CORS、空数组、JSON 解析失败等）都吞掉，
     *   只在日志里 info/warn，**绝对不**通过 toast 或抛出影响主流程；
     * - 接口数据不可信，使用 {@link normalizeAdItem} 严格筛选有效字段后才推送给前端。
     */
    private async loadAd(): Promise<void> {
        try {
            let pool = this.adCache;
            if (!pool) {
                pool = await this.fetchAdList();
                if (!pool || pool.length === 0) {
                    this.postMessage({ type: 'ad', payload: null });
                    return;
                }
                this.adCache = pool;
            }
            const picked = pool[Math.floor(Math.random() * pool.length)] ?? null;
            this.postMessage({ type: 'ad', payload: picked });
        } catch (error) {
            Logger.info(`顶部广告加载失败（已忽略）: ${error instanceof Error ? error.message : String(error)}`);
            this.postMessage({ type: 'ad', payload: null });
        }
    }

    /**
     * 调用远端广告接口并返回规范化后的列表。
     *
     * 与参考项目使用同一个接口地址 {@link TOP_AD_ENDPOINT}，请求超时使用
     * {@link AbortController} 控制，便于在 Node.js / Electron 内置 fetch 上稳定生效。
     *
     * @returns 规范化的广告列表；接口异常或数据非数组时返回空数组。
     */
    private async fetchAdList(): Promise<AdItem[]> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), TOP_AD_FETCH_TIMEOUT_MS);
        try {
            const response = await fetch(TOP_AD_ENDPOINT, { signal: controller.signal });
            if (!response.ok) {
                return [];
            }
            const data = await response.json();
            if (!Array.isArray(data)) {
                return [];
            }
            const normalized: AdItem[] = [];
            for (const raw of data) {
                const item = normalizeAdItem(raw);
                if (item) normalized.push(item);
            }
            return normalized;
        } finally {
            clearTimeout(timer);
        }
    }

    /** 向 Webview 推送完整状态。 */
    private postState(): void {
        const message = { type: 'state', payload: { ...this.manager.getState(), setup: setupSnapshot() }, providersOnly: this.pageOptions.providersOnly === true };
        void this.webview.postMessage(this.pageOptions.embedded ? { type: 'setup/providers', message } : message);
    }

    /** Resolve host-authored copy at action time so an open panel follows language changes. */
    private notice(key: ConfigNotice, value?: string): string {
        return configNotice(this.manager.getResolvedUiLanguage?.() ?? 'en', key, value);
    }

    /** 向 Webview 推送提示消息。 */
    private postToast(level: ToastLevel, message: string): void {
        this.postMessage({ type: 'toast', payload: { level, message } });
    }

    /** 向 Webview 发送强类型消息。 */
    private postMessage(message: ExtensionMessage): void {
        void this.webview.postMessage(this.pageOptions.embedded ? { type: 'setup/providers', message } : message);
    }

    /** 渲染 Webview HTML 壳。 */
    private renderHtml(): string {
        const webview = this.webview;
        const cloudUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'cloudStorageSettings.js'));
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'configView.js'));
        const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'configView.css'));
        const nonce = createWebviewNonce();
        return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} https: data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="stylesheet" href="${styleUri}" />
    <title>${WEBVIEW_TITLE}</title>
</head>
<body>
    <div id="app"></div>
    <script nonce="${nonce}" src="${cloudUri}"></script>
    <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
    }
}

/**
 * Activity Bar 内嵌设置视图 Provider。
 *
 * 用户点击左侧 LLS CCAI 图标后，设置页面会直接显示在该 WebviewView 中。
 */
export class ConfigWebviewViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
    /** 当前侧栏 Webview 控制器。 */
    private controller: ConfigWebviewController | undefined;
    private view?: vscode.WebviewView;
    private wizard?: vscode.Disposable;
    private pageSubscription?: vscode.Disposable;
    private visibilitySubscription?: vscode.Disposable;
    private mode?: 'wizard' | 'settings' | 'sessions';
    private sessionsRequested = false;

    /**
     * Create the left provider, retaining its last selected page without starting a conversation.
     * @param context Extension state and subscriptions.
     * @param manager Shared provider configuration.
     */
    public constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly manager: ConfigManager
    ) { this.sessionsRequested = context.workspaceState?.get<boolean>('claudeRouter.leftPage.sessions', false) ?? false; }

    /** Resolve the shared settings/parallel view without revealing a different conversation after a sidebar move. */
    public resolveWebviewView(webviewView: vscode.WebviewView): void {
        this.releasePage();
        this.pageSubscription?.dispose(); this.visibilitySubscription?.dispose();
        this.view = webviewView;
        this.pageSubscription = getSetupController()?.onDidChangePage(() => this.renderPage());
        this.visibilitySubscription = webviewView.onDidChangeVisibility(() => {
            if (webviewView.visible) { this.renderPage(); this.activateWizardIfNeeded(); }
        });
        webviewView.onDidDispose(() => {
            if (this.view !== webviewView) return;
            this.releasePage(); this.view = undefined;
            this.pageSubscription?.dispose(); this.visibilitySubscription?.dispose();
        });
        this.renderPage();
        if (webviewView.visible) this.activateWizardIfNeeded();
    }

    /** Focus onboarding when an uninstalled environment opens the left view, without launching a CLI or download. */
    private activateWizardIfNeeded(): void {
        const setup = getSetupController();
        if (setup && !setup.completed()) void setup.show();
    }

    /** Route the left view to onboarding, settings or the independent conversation without a list page. */
    private renderPage(): void {
        if (!this.view) return;
        const setup = getSetupController();
        const mode = setup?.needsWizard() ? 'wizard' : this.sessionsRequested ? 'sessions' : 'settings';
        if (mode === this.mode) { this.controller?.refresh(); return; }
        this.releasePage(); this.mode = mode;
        this.updateToolbarContext(mode === 'sessions');
        if (mode === 'wizard' && setup) this.wizard = setup.attach(this.view);
        else if (mode === 'sessions') this.wizard = getLeftChatView()?.mount(this.view);
        else {
            this.view.title = 'LLS CCAI Setting';
            this.controller = new ConfigWebviewController(this.context, this.manager, this.view);
            this.controller.refresh();
        }
    }

    /** Publish left-page context so native chat icons appear only while the left conversation is mounted. */
    private updateToolbarContext(active: boolean): void {
        void vscode.commands.executeCommand('setContext', 'claudeRouter.leftChatActive', active)
            .then(undefined, error => Logger.warn(`更新左侧聊天工具栏失败：${String(error)}`));
    }

    /** Release only page controllers; switching modes never closes the view or discards setup progress. */
    private releasePage(): void {
        if (this.mode === 'sessions') this.updateToolbarContext(false);
        this.controller?.dispose(); this.controller = undefined;
        this.wizard?.dispose(); this.wizard = undefined; this.mode = undefined;
    }

    /** Expand the right main view without starting a session; a display failure must not block settings. */
    private async revealMainChat(): Promise<void> {
        if (getSetupController()?.needsWizard()) return;
        try { await getChatViewHost()?.ensureVisible(true); }
        catch (error) { Logger.warn(`显示主聊天视图失败：${String(error)}`); }
    }

    /** Reveal the independent conversation at its current location without activating the main chat or a default container. */
    public async showSessions(): Promise<void> {
        this.sessionsRequested = true;
        await this.context.workspaceState?.update('claudeRouter.leftPage.sessions', true);
        this.renderPage();
        await this.revealCurrentView();
    }

    /** Reveal settings deliberately, returning to its current view even if both conversations now share a sidebar. */
    public async focus(): Promise<void> {
        this.sessionsRequested = false;
        await this.context.workspaceState?.update('claudeRouter.leftPage.sessions', false);
        await this.revealMainChat();
        this.renderPage();
        await this.revealCurrentView();
    }

    /** Address the registered view, never its original container, so drag-and-drop placement remains authoritative. */
    private async revealCurrentView(): Promise<void> {
        if (this.view) { this.view.show(false); return; }
        await vscode.commands.executeCommand(`${PROVIDERS_VIEW_ID}.focus`);
    }

    /** Release the shared view controllers and mode/visibility subscriptions. */
    public dispose(): void {
        this.releasePage(); this.pageSubscription?.dispose(); this.visibilitySubscription?.dispose();
        this.pageSubscription = undefined; this.visibilitySubscription = undefined; this.view = undefined;
    }
}

/**
 * 配置面板 Webview 控制器。
 *
 * 作为备用入口：如果用户从命令面板希望打开编辑器大面板，可复用同一套页面。
 */
export class ConfigView implements vscode.Disposable {
    /** 当前打开的单例面板。 */
    private static currentPanel: ConfigView | undefined;

    /** WebviewPanel 实例。 */
    private readonly panel: vscode.WebviewPanel;

    /** 共享 Webview 控制器。 */
    private readonly controller: ConfigWebviewController;

    /** 待释放资源集合。 */
    private readonly disposables: vscode.Disposable[] = [];

    /**
     * 打开或聚焦配置面板。
     *
     * @param context 扩展上下文。
     * @param manager 配置管理器。
     */
    public static show(context: vscode.ExtensionContext, manager: ConfigManager, options: ConfigPageOptions = {}): void {
        if (ConfigView.currentPanel) {
            ConfigView.currentPanel.panel.reveal(vscode.ViewColumn.One);
            ConfigView.currentPanel.controller.setPageOptions(options);
            return;
        }
        ConfigView.currentPanel = new ConfigView(context, manager, options);
    }

    /**
     * 创建配置面板控制器。
     *
     * @param context 扩展上下文。
     * @param manager 配置管理器。
     */
    private constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly manager: ConfigManager,
        options: ConfigPageOptions
    ) {
        this.panel = vscode.window.createWebviewPanel(
            WEBVIEW_VIEW_TYPE,
            WEBVIEW_TITLE,
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')]
            }
        );
        this.controller = new ConfigWebviewController(context, manager, this.panel, () => {
            ConfigView.currentPanel = undefined;
        }, options);
        this.disposables.push(
            this.controller
        );
    }

    /** 释放面板相关资源。 */
    public dispose(): void {
        ConfigView.currentPanel = undefined;
        while (this.disposables.length > 0) {
            this.disposables.pop()?.dispose();
        }
    }
}
