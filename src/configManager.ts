/**
 * @file LLS CCAI 配置管理器。
 *
 * Vendored design from liliangshan.openapi-compatible-copilot configManager，
 * 负责 Provider / Model / 当前模型与共享提示词配置管理能力。
 */

import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
    CHAT_CURRENT_MODEL_KEY,
    CONFIG_NAMESPACE,
    CURRENT_MODEL_STATE_KEY,
    PROVIDER_API_KEY_SECRET_PREFIX,
    PROVIDERS_STATE_KEY,
    RELAY_DEBUG_RECORD_KEY,
    TASK_FLOW_BYPASS_PERMISSIONS_KEY,
    TASK_FLOW_TARGET_KEY,
    CHAT_CLI_PATH_KEY,
    CHAT_CACHE_TTL_STATE_KEY,
    CHAT_SUBAGENTS_ENABLED_STATE_KEY,
    CHAT_CACHE_TTL_DEFAULT,
    type ChatCacheTtl
} from './constants';
import type {
    AppLanguage,
    ConfigViewState,
    CurrentModelSelection,
    ModelConfig,
    ProviderConfig,
    ProviderConfigWithoutSecrets,
    ResolvedAppLanguage,
    SharedOpenApiCopilotSettings,
    TaskFlowTarget
} from './types';

/** 导入导出 JSON 的版本号。 */
const EXPORT_VERSION = 1;

/** Export routing information, not URL credentials. Invalid URLs can contain arbitrary pasted secrets. */
function publicEndpoint(value: string): string {
    if (!value) return '';
    try {
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol)) return '';
        const stripped = !!(url.username || url.password || url.search || url.hash);
        url.username = ''; url.password = ''; url.search = ''; url.hash = '';
        return stripped ? url.toString() : value;
    } catch { return ''; }
}

/** 与 liliangshan.openapi-compatible-copilot 保持一致的配置命名空间。 */
const OPENAPI_COPILOT_NAMESPACE = 'openapicopilot';

/** LLS CCAI 自有配置命名空间，不与 LLS OAI 的语言配置共享。 */
const CCAI_NAMESPACE = CONFIG_NAMESPACE;

/** LLS CCAI 自有语言配置字段：claudeCodeConfigHelper.language。 */
const CCAI_LANGUAGE_KEY = 'language';

/** LLS CCAI 支持的实际 UI 语言集合，不包含 auto。 */
const SUPPORTED_APP_LANGUAGES: readonly ResolvedAppLanguage[] = ['en', 'zh-cn', 'zh-tw', 'ko', 'ja', 'fr', 'de'];

/** 共享系统提示词字段名：openapicopilot.systemPrompt。 */
const SHARED_SYSTEM_PROMPT_KEY = 'systemPrompt';

/** 获取工作区或工作区文件夹层级的配置值。 */
function getWorkspaceInspectValue<T>(inspect: { workspaceValue?: T; workspaceFolderValue?: T } | undefined): T | undefined {
    return inspect?.workspaceFolderValue ?? inspect?.workspaceValue;
}

/** 获取配置检查结果中的全局层级值。 */
function getGlobalInspectValue<T>(inspect: { globalValue?: T } | undefined): T | undefined {
    return inspect?.globalValue;
}

/** 导入导出配置文件结构。 */
export interface ExportedConfig {
    /** 配置文件版本。 */
    version: number;
    /** 导出时间戳。 */
    exportedAt: number;
    /** 不含密钥的提供商配置。 */
    providers: Array<ProviderConfigWithoutSecrets & {customHeadersOmitted?: boolean}>;
    /** 当前模型选择。 */
    currentModel: CurrentModelSelection | null;
}

/** 重新拉取模型后的合并统计。 */
export interface ProviderModelsMergeStats {
    /** 本次新增的模型数量。 */
    added: number;
    /** 沿用本地已有配置的模型数量。 */
    kept: number;
    /** 上游本次未返回、已被移除的模型数量。 */
    removed: number;
    /** 合并后的模型总数。 */
    total: number;
}

/**
 * 管理 Provider、Model 与 Claude Code 顶部配置。
 *
 * 该类负责本扩展自己的 globalState / SecretStorage 数据，
 * 也不写入最终 Claude Code settings.json。
 */
export class ConfigManager implements vscode.Disposable {
    /** 配置变更事件发送器。 */
    private readonly changeEmitter = new vscode.EventEmitter<void>();

    /** 配置变更事件，供 TreeView / Webview 后续刷新使用。 */
    public readonly onDidChange = this.changeEmitter.event;

    /** Provider catalog changes invalidate model candidates, not per-conversation settings or CLI processes. */
    private readonly providersChanged = new vscode.EventEmitter<void>();
    public readonly onDidChangeProviders = this.providersChanged.event;

    /**
     * Claude settings.json 是否存在的缓存值。
     *
     * getState() 会被 Webview 频繁调用（每次配置刷新一次），而它原先用
     * fs.existsSync 同步命中磁盘，在网络盘/慢盘上会卡住扩展宿主主线程。
     * 改为构造时异步探测一次，之后靠 FileSystemWatcher 维护。
     */
    private claudeSettingsExists = false;

    /**
     * 创建配置管理器。
     *
     * @param context VS Code 扩展上下文。
     */
    public constructor(private readonly context: vscode.ExtensionContext) {
        void this.initClaudeSettingsExistence();
    }

    /**
     * 异步初始化 settings.json 存在性缓存，并注册文件监听保持同步。
     *
     * 监听器随 context.subscriptions 释放，无需手动管理生命周期。
     */
    private async initClaudeSettingsExistence(): Promise<void> {
        const settingsPath = getClaudeSettingsPath();
        this.claudeSettingsExists = await fs.promises
            .access(settingsPath)
            .then(() => true)
            .catch(() => false);

        const watcher = vscode.workspace.createFileSystemWatcher(settingsPath);
        watcher.onDidCreate(() => {
            this.claudeSettingsExists = true;
            this.changeEmitter.fire();
        });
        watcher.onDidDelete(() => {
            this.claudeSettingsExists = false;
            this.changeEmitter.fire();
        });
        this.context.subscriptions.push(watcher);
        // 首次探测结果可能与初始值不同，通知一次让 Webview 拿到正确状态。
        this.changeEmitter.fire();
    }

    /** 读取完整配置页面状态。 */
    public getState(): ConfigViewState {
        return {
            providers: this.listProviders(),
            currentModel: this.getCurrentModel(),
            chatCliPath: this.getChatCliPath(),
            hostPlatform: process.platform,
            windowsAppDataPath: process.platform === 'win32' ? (process.env.APPDATA ?? '') : '',
            claudeSettingsPath: getClaudeSettingsPath(),
            claudeSettingsExists: this.claudeSettingsExists,
            configuredLanguage: this.getConfiguredUiLanguage(),
            resolvedLanguage: this.getResolvedUiLanguage(),
            taskFlowBypassPermissions: this.getTaskFlowBypassPermissions(),
            taskFlowTarget: this.getTaskFlowTarget()
        };
    }

    /** 主动通知配置状态已变化，供外部配置监听触发 Webview 刷新。 */
    public notifyChanged(): void {
        this.changeEmitter.fire();
    }

    /**
     * 读取用户配置的 LLS CCAI UI 语言。
     *
     * 该方法只读取 claudeCodeConfigHelper.language，不读取 openapicopilot.language，确保与 LLS OAI 完全隔离。
     */
    public getConfiguredUiLanguage(): AppLanguage {
        const value = vscode.workspace
            .getConfiguration(CCAI_NAMESPACE)
            .get<AppLanguage>(CCAI_LANGUAGE_KEY, 'auto');
        return this.normalizeUiLanguage(value);
    }

    /**
     * 解析当前实际生效的 LLS CCAI UI 语言。
     *
     * 用户选择具体语言时直接返回该语言；用户选择 auto 时根据 vscode.env.language 解析。
     */
    public getResolvedUiLanguage(): ResolvedAppLanguage {
        const configured = this.getConfiguredUiLanguage();
        if (configured !== 'auto') return configured;
        return this.resolveVsCodeLanguage(vscode.env.language);
    }

    /**
     * 写入 LLS CCAI 自有 UI 语言配置。
     *
     * 只写 claudeCodeConfigHelper.language 的全局值，不写 openapicopilot.language。
     */
    public async updateUiLanguage(language: AppLanguage): Promise<void> {
        const normalized = this.normalizeUiLanguage(language);
        await vscode.workspace
            .getConfiguration(CCAI_NAMESPACE)
            .update(CCAI_LANGUAGE_KEY, normalized, vscode.ConfigurationTarget.Global);
        this.changeEmitter.fire();
    }

    /** 仅控制额外的 Relay 诊断元数据，不影响主区和左侧并行区的请求体快照。 */
    public getRelayDebugRecordEnabled(): boolean {
        return vscode.workspace
            .getConfiguration(CCAI_NAMESPACE)
            .get<boolean>(RELAY_DEBUG_RECORD_KEY, false);
    }

    /** 读取任务流是否启用 Claude Code bypass permissions 危险权限模式。 */
    public getTaskFlowBypassPermissions(): boolean {
        return vscode.workspace
            .getConfiguration(CCAI_NAMESPACE)
            .get<boolean>(TASK_FLOW_BYPASS_PERMISSIONS_KEY, false);
    }

    /** 写入任务流是否启用 Claude Code bypass permissions 危险权限模式。 */
    public async updateTaskFlowBypassPermissions(enabled: boolean): Promise<void> {
        await vscode.workspace
            .getConfiguration(CCAI_NAMESPACE)
            .update(TASK_FLOW_BYPASS_PERMISSIONS_KEY, !!enabled, vscode.ConfigurationTarget.Global);
        this.changeEmitter.fire();
    }

    /** 读取任务流提示词发送目标，默认保留外部 Claude Code 以兼容旧链路。 */
    public getTaskFlowTarget(): TaskFlowTarget {
        const value = vscode.workspace
            .getConfiguration(CCAI_NAMESPACE)
            .get<string>(TASK_FLOW_TARGET_KEY, 'externalClaudeCode');
        return value === 'builtinChat' ? 'builtinChat' : 'externalClaudeCode';
    }

    /** 读取内置 Chat 当前配置的 Claude CLI 可执行文件路径。 */
    public getChatCliPath(): string {
        return vscode.workspace
            .getConfiguration(CCAI_NAMESPACE)
            .get<string>(CHAT_CLI_PATH_KEY, '')
            .trim();
    }

    /**
     * 读取 Anthropic 提示词缓存时长选择（持久化于 globalState）。
     *
     * 取值 `'default'`（不改写、沿用客户端原样）、`'5m'` 或 `'1h'`；未设置或非法值
     * 时回退到 {@link CHAT_CACHE_TTL_DEFAULT}（`'default'`）。该选择由 Chat 模型
     * 选择弹窗里的下拉控制，不再暴露为 VS Code 设置项。
     *
     * @returns 规范化后的缓存时长选择。
     */
    public getChatCacheTtl(): ChatCacheTtl {
        const raw = this.context.globalState.get<string>(CHAT_CACHE_TTL_STATE_KEY, CHAT_CACHE_TTL_DEFAULT);
        return raw === '5m' || raw === '1h' || raw === 'default' ? raw : CHAT_CACHE_TTL_DEFAULT;
    }

    /**
     * 持久化 Anthropic 提示词缓存时长选择到 globalState。
     *
     * @param ttl 目标缓存时长选择；非法值回退到默认。
     */
    public async setChatCacheTtl(ttl: ChatCacheTtl): Promise<void> {
        const normalized: ChatCacheTtl = ttl === '5m' || ttl === '1h' || ttl === 'default' ? ttl : CHAT_CACHE_TTL_DEFAULT;
        await this.context.globalState.update(CHAT_CACHE_TTL_STATE_KEY, normalized);
    }

    /**
     * 实时读取工作区思考等级；auto 表示不额外下发思考等级参数。
     * @returns 经校验的思考等级。
     */
    public getChatReasoningEffort(): 'auto' | 'low' | 'medium' | 'high' | 'xhigh' {
        const value = vscode.workspace.getConfiguration(CCAI_NAMESPACE).get<string>('chat.reasoningEffort', 'auto');
        return value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh' ? value : 'auto';
    }

    /**
     * 保存思考等级到工作区配置，不重启 CLI。
     * @param effort 用户选择的思考等级。
     * @returns 配置持久化完成。
     */
    public async setChatReasoningEffort(effort: string): Promise<void> {
        if (!['auto', 'low', 'medium', 'high', 'xhigh'].includes(effort)) throw new Error('无效的思考等级');
        if (!vscode.workspace.workspaceFolders?.length) throw new Error('请先打开工作区再保存思考等级');
        await vscode.workspace.getConfiguration(CCAI_NAMESPACE).update('chat.reasoningEffort', effort, vscode.ConfigurationTarget.Workspace);
    }

    /** 读取当前工作区的子智能体开关，默认关闭，不继承旧的全局选择。 */
    public getChatSubagentsEnabled(): boolean {
        return this.context.workspaceState.get<unknown>(CHAT_SUBAGENTS_ENABLED_STATE_KEY) === true;
    }

    /** 将子智能体开关保存到当前工作区，不影响其他工作区或重启 CLI。 */
    public async setChatSubagentsEnabled(enabled: boolean): Promise<void> {
        if (typeof enabled !== 'boolean') throw new Error('子智能体开关必须是布尔值');
        await this.context.workspaceState.update(CHAT_SUBAGENTS_ENABLED_STATE_KEY, enabled);
    }

    /** 读取全部提供商配置。 */
    public listProviders(): ProviderConfigWithoutSecrets[] {
        const raw = this.context.globalState.get<ProviderConfigWithoutSecrets[]>(PROVIDERS_STATE_KEY, []);
        return raw.map((provider) => this.normalizeProvider(provider));
    }

    /** 根据 ID 查找提供商配置。 */
    public getProvider(providerId: string): ProviderConfigWithoutSecrets | undefined {
        return this.listProviders().find((provider) => provider.id === providerId);
    }

    /** 读取带密钥的提供商运行时配置。 */
    public async getProviderWithSecret(providerId: string): Promise<ProviderConfig | undefined> {
        const provider = this.getProvider(providerId);
        if (!provider) return undefined;
        const apiKey = await this.context.secrets.get(this.secretKey(providerId));
        const { hasApiKey: _hasApiKey, ...rest } = provider;
        return { ...rest, apiKey: apiKey ?? '' };
    }

    /** All catalog writers in this extension host read their baseline only after the previous commit. */
    private catalogTail: Promise<void> = Promise.resolve();
    // A model's enabled flag does not invalidate discovery; replacing the connection or catalog does.
    private readonly discoveryVersions = new Map<string, symbol>();

    /** Capture a provider-specific discovery generation, independent of unrelated row edits. */
    public discoveryVersion(providerId: string): symbol {
        let version = this.discoveryVersions.get(providerId);
        if (!version) this.discoveryVersions.set(providerId, version = Symbol());
        return version;
    }

    /** Serialize read/modify/write, including key and selection changes; a rejected edit never poisons the queue. */
    private catalogWrite<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.catalogTail.then(operation);
        this.catalogTail = result.then(() => {}, () => {});
        return result;
    }

    /** Save provider settings. A view edit applies only changed fields to the current row, not its old catalog. */
    public saveProvider(provider: ProviderConfigWithoutSecrets, apiKey?: string, original?: Partial<ProviderConfigWithoutSecrets>): Promise<void> {
        return this.catalogWrite(() => this.commitProvider(provider, apiKey, original));
    }

    /** Merge connection fields and update SecretStorage while holding the catalog write slot. */
    private async commitProvider(provider: ProviderConfigWithoutSecrets, apiKey?: string, original?: Partial<ProviderConfigWithoutSecrets>): Promise<void> {
        const now = Date.now();
        const providers = this.listProviders();
        const previous = providers.find((item) => item.id === provider.id);
        if (original && !previous) throw new Error('提供商已删除，请重新打开编辑器。');
        if (previous && original) {
            if (apiKey !== undefined && original.baseUrl !== previous.baseUrl && provider.baseUrl !== previous.baseUrl) {
                throw new Error('提供商地址已变更，请重新核对地址后再保存密钥。');
            }
            const patch = Object.fromEntries((['name','baseUrl','apiType','authMode','enabled','autoFetchModels','imageTransport'] as const)
                .filter(key => original[key] !== provider[key] && (key!=='imageTransport' || provider[key]!==undefined))
                .map(key => [key,provider[key]]));
            provider = { ...previous, ...patch };
        }
        const normalized = this.normalizeProvider({
            ...provider,
            models: previous?.models ?? provider.models,
            updatedAt: Math.max(now, (previous?.updatedAt ?? 0) + 1),
            createdAt: previous?.createdAt || provider.createdAt || now,
            hasApiKey: previous?.hasApiKey || !!apiKey,
            maskedApiKey: previous?.maskedApiKey
        });
        const index = providers.findIndex((item) => item.id === normalized.id);
        if (index >= 0) {
            providers[index] = normalized;
        } else {
            providers.push(normalized);
        }
        this.discoveryVersions.delete(provider.id);
        if (apiKey !== undefined) {
            normalized.maskedApiKey = await this.saveProviderApiKey(normalized.id, apiKey);
            normalized.hasApiKey = apiKey.trim().length > 0;
        }
        await this.updateProviders(providers);
    }

    /** Apply a single switch to the latest catalog rather than replacing a Webview snapshot. */
    public setCatalogEnabled(providerId: string, modelId: string | undefined, enabled: boolean): Promise<void> {
        return this.catalogWrite(async () => {
            if (typeof enabled !== 'boolean') throw new Error('无效的开关值');
            const providers = this.listProviders(), provider = providers.find(p => p.id === providerId);
            const row = modelId === undefined ? provider : provider?.models.find(m => m.modelId === modelId);
            if (!row || !provider) throw new Error('目标已删除，请重新选择。');
            if (row.enabled === enabled) return;
            if (modelId === undefined) this.discoveryVersions.delete(providerId);
            row.enabled = enabled;
            provider.updatedAt = Math.max(Date.now(), provider.updatedAt + 1);
            await this.updateProviders(providers);
        });
    }

    /** Remove only matching current-model references, retaining independent workspace/global defaults. */
    private async clearRemovedSelection(removed: (value: CurrentModelSelection) => boolean): Promise<void> {
        const matches = (raw: unknown) => { const value = this.normalizeCurrentModelSelection(raw); return !!value && removed(value); };
        const config = vscode.workspace.getConfiguration(CCAI_NAMESPACE);
        const scopes = config.inspect<CurrentModelSelection | null>(CHAT_CURRENT_MODEL_KEY);
        for (const folder of vscode.workspace.workspaceFolders ?? []) {
            const local = vscode.workspace.getConfiguration(CCAI_NAMESPACE, folder.uri);
            if (matches(local.inspect<CurrentModelSelection | null>(CHAT_CURRENT_MODEL_KEY)?.workspaceFolderValue)) {
                await local.update(CHAT_CURRENT_MODEL_KEY, undefined, vscode.ConfigurationTarget.WorkspaceFolder);
            }
        }
        if (matches(scopes?.workspaceValue)) await config.update(CHAT_CURRENT_MODEL_KEY, undefined, vscode.ConfigurationTarget.Workspace);
        if (matches(scopes?.globalValue)) await config.update(CHAT_CURRENT_MODEL_KEY, undefined, vscode.ConfigurationTarget.Global);
        if (matches(this.context.globalState.get(CURRENT_MODEL_STATE_KEY))) await this.context.globalState.update(CURRENT_MODEL_STATE_KEY, null);
    }

    /** Delete only the reviewed provider revision. Check before touching the key or selection. */
    public deleteProvider(providerId: string, expectedRevision: number): Promise<void> {
        return this.catalogWrite(async () => {
            const providers = this.listProviders(), target = providers.find(p => p.id === providerId);
            if (!target || expectedRevision !== target.updatedAt) throw new Error('提供商已变更，请取消并重新确认删除范围。');
            this.discoveryVersions.delete(providerId);
            await this.context.secrets.delete(this.secretKey(providerId));
            await this.clearRemovedSelection(value => value.providerId === providerId);
            await this.updateProviders(providers.filter(p => p.id !== providerId));
        });
    }

    /** Merge an edited model into the latest provider, retaining fields unchanged since the form opened. */
    public saveModel(providerId: string, model: ModelConfig, create?: boolean, original?: ModelConfig): Promise<void> {
        return this.catalogWrite(async () => {
            const providers = this.listProviders(), provider = providers.find(p => p.id === providerId);
            if (!provider) throw new Error('提供商已删除。');
            const index = provider.models.findIndex(item => item.modelId === model.modelId);
            if (create !== undefined && create === (index >= 0)) throw new Error('模型列表已变更，请重新打开编辑器。');
            const patch = original && index >= 0 ? Object.fromEntries(Object.entries(model).filter(([k,v]) => v !== original[k as keyof ModelConfig])) : model;
            const normalized = this.normalizeModel({...provider.models[index], ...patch, modelId:model.modelId});
            if (index >= 0) provider.models[index] = normalized;
            else {
                this.discoveryVersions.delete(providerId); // An older list must not erase a newly added model.
                provider.models.push(normalized);
            }
            provider.updatedAt = Math.max(Date.now(), provider.updatedAt + 1);
            await this.updateProviders(providers);
        });
    }

    /** Remove one model, never the similarly named model of a different provider. */
    public deleteModel(providerId: string, modelId: string): Promise<void> {
        return this.catalogWrite(async () => {
            const providers = this.listProviders(), provider = providers.find(p => p.id === providerId);
            if (!provider?.models.some(m => m.modelId === modelId)) return;
            this.discoveryVersions.delete(providerId); // Do not restore a manually removed model from an earlier response.
            provider.models = provider.models.filter(m => m.modelId !== modelId);
            provider.updatedAt = Math.max(Date.now(), provider.updatedAt + 1);
            await this.clearRemovedSelection(value => value.providerId === providerId && value.modelId === modelId);
            await this.updateProviders(providers);
        });
    }

    /**
     * 用重新拉取的模型列表更新某个提供商的模型。
     *
     * 合并策略「以上游列表为准，但保留本地配置」：
     * - 上游仍返回的旧模型按原顺序保留，逐条交给 {@link mergeFetchedModel} 合并，
     *   用户手工调过的参数不会被上游默认值冲掉；
     * - 上游本次未返回的旧模型视为下线，直接移除；若它正是当前选中模型，则清空选择；
     * - 上游新出现的模型按 id 升序追加到末尾。
     *
     * @param providerId 提供商 id。
     * @param models 本次从上游拉取到的模型列表。
     * @returns 合并统计：added 新增数量，kept 沿用旧配置的数量，removed 移除数量，total 合并后总数。
     */
    public replaceProviderModels(providerId: string, models: ModelConfig[]): Promise<ProviderModelsMergeStats>;
    public replaceProviderModels(providerId: string, models: ModelConfig[], current: () => boolean): Promise<ProviderModelsMergeStats | undefined>;
    public replaceProviderModels(providerId: string, models: ModelConfig[], current?: () => boolean): Promise<ProviderModelsMergeStats | undefined> {
        return this.catalogWrite(async () => current && !current() ? undefined : this.commitDiscovery(providerId, models));
    }

    /** Merge only after earlier writes and the discovery's final ownership check. */
    private async commitDiscovery(providerId: string, models: ModelConfig[]): Promise<ProviderModelsMergeStats> {
        const providers = this.listProviders();
        const provider = providers.find((item) => item.id === providerId);
        if (!provider) throw new Error(`提供商不存在：${providerId}`);

        const fetchedById = new Map(models.map((model) => [model.modelId, model]));
        const merged = provider.models
            .filter((previous) => fetchedById.has(previous.modelId))
            .map((previous) => this.mergeFetchedModel(previous, fetchedById.get(previous.modelId)!));
        const kept = merged.length;
        const removed = provider.models.length - kept;

        const existingIds = new Set(merged.map((model) => model.modelId));
        const appended = models
            .filter((model) => !existingIds.has(model.modelId))
            .sort((a, b) => a.modelId.localeCompare(b.modelId))
            .map((model) => this.mergeFetchedModel(undefined, model));

        provider.models = [...merged, ...appended];
        provider.updatedAt = Math.max(Date.now(), provider.updatedAt + 1);
        await this.updateProviders(providers);

        if (removed) await this.clearRemovedSelection(value => value.providerId === providerId && !fetchedById.has(value.modelId));
        return { added: appended.length, kept, removed, total: provider.models.length };
    }

    /**
     * 读取当前模型选择。
     *
     * 优先读取项目/工作区配置，其次读取全局配置；如果新配置不存在，则兼容读取旧版 globalState。
     */
    public getCurrentModel(): CurrentModelSelection | null {
        const config = vscode.workspace.getConfiguration(CCAI_NAMESPACE);
        const inspected = config.inspect<CurrentModelSelection | null>(CHAT_CURRENT_MODEL_KEY);
        return this.normalizeCurrentModelSelection(
            getWorkspaceInspectValue(inspected) ??
                getGlobalInspectValue(inspected) ??
                this.context.globalState.get<CurrentModelSelection | null>(CURRENT_MODEL_STATE_KEY, null)
        );
    }

    /**
     * 同时保存项目级和全局级当前模型选择。
     *
     * 项目级配置用于当前仓库优先命中，全局配置用于其它仓库兜底；旧版 globalState 也同步更新以兼容配置页导入导出。
     */
    public setCurrentModel(selection: CurrentModelSelection | null): Promise<void> {
        return this.catalogWrite(async () => {
            if (selection && !this.getProviderModel(selection.providerId, selection.modelId)) throw new Error('所选模型已不存在。');
            await this.writeCurrentModel(selection);
        });
    }

    /** Save a phone-selected normal model to this workspace only. Never update the global fallback.
     * The host validates the current owner and picker again after any queued catalog changes. */
    public setWorkspaceChatModel(selection: CurrentModelSelection, check: () => void): Promise<void> {
        return this.catalogWrite(async () => {
            const config = vscode.workspace.getConfiguration(CCAI_NAMESPACE);
            const provider = this.getProvider(selection.providerId);
            const model = provider?.models.find(m => m.modelId === selection.modelId);
            if (!vscode.workspace.workspaceFolders?.length || !vscode.workspace.isTrusted || !provider || !model
                || provider.enabled === false || model.enabled === false || model.isUserSelectable === false
                || config.inspect(CHAT_CURRENT_MODEL_KEY)?.workspaceFolderValue != null) throw Error('STALE_TARGET');
            check();
            await config.update(CHAT_CURRENT_MODEL_KEY, {providerId:selection.providerId,modelId:selection.modelId}, vscode.ConfigurationTarget.Workspace);
            this.changeEmitter.fire();
        });
    }

    /** Write the selection within an admitted catalog operation, without queuing a nested write. */
    private async writeCurrentModel(selection: CurrentModelSelection | null): Promise<void> {
        const normalized = this.normalizeCurrentModelSelection(selection);
        const config = vscode.workspace.getConfiguration(CCAI_NAMESPACE);
        if (vscode.workspace.workspaceFolders?.length || vscode.workspace.workspaceFile) {
            await config.update(CHAT_CURRENT_MODEL_KEY, normalized, vscode.ConfigurationTarget.Workspace);
        }
        await config.update(CHAT_CURRENT_MODEL_KEY, normalized, vscode.ConfigurationTarget.Global);
        await this.context.globalState.update(CURRENT_MODEL_STATE_KEY, selection);
        this.changeEmitter.fire();
    }

    /**
     * 校验并规范化当前模型选择对象。
     *
     * @param selection 原始配置值。
     * @returns 合法模型选择；否则为 null。
     */
    private normalizeCurrentModelSelection(selection: unknown): CurrentModelSelection | null {
        if (!selection || typeof selection !== 'object') return null;
        const record = selection as Record<string, unknown>;
        const providerId = typeof record.providerId === 'string' ? record.providerId.trim() : '';
        const modelId = typeof record.modelId === 'string' ? record.modelId.trim() : '';
        if (!providerId || !modelId) return null;
        return { providerId, modelId };
    }

    /** 读取设置快照：系统提示词继续共享。 */
    public getSharedOpenApiCopilotSettings(): SharedOpenApiCopilotSettings {
        return {
            globalSystemPrompt: this.getGlobalSystemPrompt(),
            workspaceSystemPrompt: this.getWorkspaceSystemPrompt()
        };
    }

    /** 读取 openapicopilot.systemPrompt 的全局值。 */
    public getGlobalSystemPrompt(): string {
        const config = vscode.workspace.getConfiguration(OPENAPI_COPILOT_NAMESPACE);
        return config.inspect<string>(SHARED_SYSTEM_PROMPT_KEY)?.globalValue ?? '';
    }

    /** 读取 openapicopilot.systemPrompt 的工作区值。 */
    public getWorkspaceSystemPrompt(): string {
        const config = vscode.workspace.getConfiguration(OPENAPI_COPILOT_NAMESPACE);
        return getWorkspaceInspectValue(config.inspect<string>(SHARED_SYSTEM_PROMPT_KEY)) ?? '';
    }

    /** 写入 openapicopilot.systemPrompt 的全局值。 */
    public async updateGlobalSystemPrompt(prompt: string): Promise<void> {
        await vscode.workspace
            .getConfiguration(OPENAPI_COPILOT_NAMESPACE)
            .update(SHARED_SYSTEM_PROMPT_KEY, prompt, vscode.ConfigurationTarget.Global);
        this.changeEmitter.fire();
    }

    /** Save a workspace prompt only to an actual workspace; never fall back to global configuration. */
    public async updateWorkspaceSystemPrompt(prompt: string): Promise<void> {
        if (!vscode.workspace.workspaceFile && !vscode.workspace.workspaceFolders?.length) throw new Error('请先打开工作区，再保存工作区提示词。');
        await vscode.workspace
            .getConfiguration(OPENAPI_COPILOT_NAMESPACE)
            .update(SHARED_SYSTEM_PROMPT_KEY, prompt, vscode.ConfigurationTarget.Workspace);
        this.changeEmitter.fire();
    }

    /** 导出不含密钥的配置 JSON。 */
    public exportConfig(): ExportedConfig {
        return {
            version: EXPORT_VERSION,
            exportedAt: Date.now(),
            providers: this.listProviders().map(p => ({...p, baseUrl:publicEndpoint(p.baseUrl),
                hasApiKey:false, maskedApiKey:undefined, customHeaders:[], customHeadersOmitted:true})),
            currentModel: this.getCurrentModel()
        };
    }

    /** 导入不含密钥的配置 JSON。 */
    public importConfig(config: ExportedConfig): Promise<void> {
        return this.catalogWrite(() => this.commitImport(config));
    }

    /** Perform an explicitly requested full import under the same write slot as editor mutations. */
    private async commitImport(config: ExportedConfig): Promise<void> {
        if (!config || !Array.isArray(config.providers)) {
            throw new Error('配置文件格式不正确');
        }
        const local = new Map(this.listProviders().map(p => [p.id,p]));
        const providers = await Promise.all(config.providers.map(async item => {
            const provider = this.normalizeProvider(item);
            const current = local.get(provider.id);
            const key = await this.context.secrets.get(this.secretKey(provider.id));
            const localEndpoint = current && publicEndpoint(current.baseUrl);
            const sameEndpoint = current && localEndpoint && ((!item.customHeadersOmitted && current.baseUrl === provider.baseUrl) ||
                (item.customHeadersOmitted === true && localEndpoint === provider.baseUrl));
            // An imported file cannot redirect credentials already held here. Resolve intentional endpoint changes in the editor.
            if (key && !sameEndpoint) throw new Error('导入未应用：该提供商已有本地密钥，地址不匹配。请在提供商编辑器核对地址。');
            if (item.customHeadersOmitted === true) {
                provider.customHeaders = sameEndpoint ? current.customHeaders : [];
                if (sameEndpoint) provider.baseUrl = current.baseUrl;
            }
            provider.updatedAt = Math.max(Date.now(), (current?.updatedAt ?? 0) + 1);
            provider.hasApiKey = !!key;
            provider.maskedApiKey = key && key.length > 4 ? `*${key.slice(-4)}` : undefined;
            return provider;
        }));
        this.discoveryVersions.clear();
        await this.context.globalState.update(PROVIDERS_STATE_KEY, providers);
        await this.writeCurrentModel(config.currentModel ?? null);
        this.providersChanged.fire();
    }

    /** 批量替换提供商；未更新密钥时保留宿主已有脱敏值，不采信 Webview 提交的展示值。 */
    public replaceProviders(providers: ProviderConfigWithoutSecrets[], providerApiKeys?: Record<string, string>): Promise<void> {
        return this.catalogWrite(() => this.commitReplacement(providers, providerApiKeys));
    }

    /** Apply an explicit bulk replacement, never a stale Webview action. */
    private async commitReplacement(
        providers: ProviderConfigWithoutSecrets[],
        providerApiKeys?: Record<string, string>
    ): Promise<void> {
        const previous = new Map(this.listProviders().map((provider) => [provider.id, provider]));
        const previousProviderIds = new Set(previous.keys());
        this.discoveryVersions.clear();
        const normalizedProviders = providers.map((provider) => this.normalizeProvider({ ...provider,
            updatedAt: Math.max(Date.now(), (previous.get(provider.id)?.updatedAt ?? 0) + 1),
            maskedApiKey: previous.get(provider.id)?.maskedApiKey }));
        const nextProviderIds = new Set(normalizedProviders.map((provider) => provider.id));
        for (const providerId of previousProviderIds) {
            if (!nextProviderIds.has(providerId)) {
                await this.context.secrets.delete(this.secretKey(providerId));
            }
        }
        if (providerApiKeys) {
            for (const provider of normalizedProviders) {
                if (!Object.prototype.hasOwnProperty.call(providerApiKeys, provider.id)) {
                    continue;
                }
                const apiKey = providerApiKeys[provider.id];
                provider.maskedApiKey = await this.saveProviderApiKey(provider.id, apiKey ?? '');
                provider.hasApiKey = !!apiKey?.trim();
            }
        }
        const currentModel = this.getCurrentModel();
        if (currentModel && !nextProviderIds.has(currentModel.providerId)) {
            await this.writeCurrentModel(null);
        }
        await this.updateProviders(normalizedProviders);
    }

    /** 释放事件资源。 */
    public dispose(): void {
        this.providersChanged.dispose();
        this.changeEmitter.dispose();
    }

    /** 保存完整密钥到 SecretStorage，返回仅含星号及末四位的展示值；短密钥不暴露全文。 */
    private async saveProviderApiKey(providerId: string, apiKey: string): Promise<string | undefined> {
        const normalized = apiKey.trim();
        if (normalized) {
            await this.context.secrets.store(this.secretKey(providerId), normalized);
            return normalized.length > 4 ? `*${normalized.slice(-4)}` : undefined;
        }
        await this.context.secrets.delete(this.secretKey(providerId));
        return undefined;
    }

    /** 更新提供商列表并触发变更事件。 */
    private async updateProviders(providers: ProviderConfigWithoutSecrets[]): Promise<void> {
        await this.context.globalState.update(PROVIDERS_STATE_KEY, providers);
        this.providersChanged.fire();
        this.changeEmitter.fire();
    }

    /** 构造某个提供商密钥在 SecretStorage 中的 key。 */
    private secretKey(providerId: string): string {
        return `${PROVIDER_API_KEY_SECRET_PREFIX}${providerId}`;
    }

    /** 规范化 UI 语言配置，非法值统一回退为 auto。 */
    private normalizeUiLanguage(language: AppLanguage | string | undefined): AppLanguage {
        if (language === 'auto') return 'auto';
        return SUPPORTED_APP_LANGUAGES.includes(language as ResolvedAppLanguage)
            ? language as ResolvedAppLanguage
            : 'auto';
    }

    /** 将 VS Code locale 解析为 LLS CCAI 支持的 UI 语言。 */
    private resolveVsCodeLanguage(language: string | undefined): ResolvedAppLanguage {
        const normalized = (language || '').toLowerCase();
        if (
            normalized.startsWith('zh-tw') ||
            normalized.startsWith('zh-hk') ||
            normalized.startsWith('zh-mo') ||
            normalized.startsWith('zh-hant')
        ) {
            return 'zh-tw';
        }
        if (normalized.startsWith('zh')) return 'zh-cn';
        if (normalized.startsWith('ko')) return 'ko';
        if (normalized.startsWith('ja')) return 'ja';
        if (normalized.startsWith('fr')) return 'fr';
        if (normalized.startsWith('de')) return 'de';
        return 'en';
    }

    /** 规范化提供商配置，补齐旧数据或导入数据中缺失的字段。 */
    private normalizeProvider(provider: ProviderConfigWithoutSecrets): ProviderConfigWithoutSecrets {
        const now = Date.now();
        return {
            id: provider.id || `provider-${now}`,
            name: provider.name || '未命名提供商',
            baseUrl: provider.baseUrl || '',
            apiType: provider.apiType || 'openai-compatible',
            // Missing legacy values still require separate approval of the actual model.
            // Unknown policy values must not silently enable uploads.
            ...(provider.imageTransport===undefined ? {} : {
                imageTransport: provider.imageTransport==='workspace' ? 'workspace' as const : 'inline' as const
            }),
            models: Array.isArray(provider.models)
                ? provider.models.map((model) => this.normalizeModel(model))
                : [],
            enabled: provider.enabled !== false,
            autoFetchModels: provider.autoFetchModels !== false,
            createdAt: provider.createdAt || now,
            updatedAt: provider.updatedAt || now,
            hasApiKey: !!provider.hasApiKey,
            maskedApiKey: provider.hasApiKey && typeof provider.maskedApiKey === 'string' && /^\*[^\s<>"'&]{4}$/u.test(provider.maskedApiKey) ? provider.maskedApiKey : undefined,
            authMode: provider.authMode || (provider.apiType === 'anthropic' ? 'api_key' : 'auth_token'),
            customHeaders: Array.isArray(provider.customHeaders) ? provider.customHeaders : []
        };
    }

    /** 规范化模型配置，补齐高级参数默认值。 */
    private normalizeModel(model: ModelConfig): ModelConfig {
        return {
            modelId: model.modelId,
            displayName: model.displayName || model.modelId,
            contextLength: model.contextLength || 0,
            maxTokens: model.maxTokens || 0,
            vision: !!model.vision,
            toolCalling: model.toolCalling !== false,
            temperature: model.temperature ?? 1,
            topP: model.topP ?? 1,
            samplingMode: model.samplingMode || 'temperature',
            isUserSelectable: model.isUserSelectable !== false,
            enabled: model.enabled !== false,
            cacheMode: model.cacheMode === 'passthrough' || model.cacheMode === 'off' ? model.cacheMode : 'auto',
            // 显式缓存只有布尔 true 才开启；旧数据和导入的非法值一律安全回退为关闭。
            explicitCache: model.explicitCache === true,
            // 缺省即开启：思考内容默认透传，只有显式选择 off 才关闭。
            reasoningMode: model.reasoningMode === 'off' ? 'off' : 'passthrough'
        };
    }

    /**
     * 合并「重新拉取」得到的模型与本地已有模型配置。
     *
     * 上游 `/models` 只返回 id 与显示名，其余高级参数都是占位默认值，直接落库会把
     * 用户手工调过的 maxTokens / temperature / vision 等设置冲掉。因此已存在的模型
     * 一律以本地配置为基底，只有当本地显示名仍是 modelId（说明从未改过）时，才采纳
     * 上游给出的更友好的显示名。
     *
     * @param previous 本地已有的模型配置；不存在时为 undefined。
     * @param fetched 本次从上游拉取并补齐默认值后的模型配置。
     * @returns 规范化后的模型配置。
     */
    private mergeFetchedModel(previous: ModelConfig | undefined, fetched: ModelConfig): ModelConfig {
        if (!previous) {
            // 拉取端没有该扩展私有字段的控制权；新模型始终采用安全默认值关闭。
            return this.normalizeModel({ ...fetched, explicitCache: false });
        }
        const keepsDefaultName = !previous.displayName || previous.displayName === previous.modelId;
        return this.normalizeModel({
            ...previous,
            displayName: keepsDefaultName ? fetched.displayName || previous.displayName : previous.displayName
        });
    }

    /**
     * 判断指定模型是否处于启用状态。
     *
     * 兼容旧数据：未显式设置 enabled 字段时视为启用。
     *
     * @param model 模型配置。
     * @returns 模型启用返回 true，被禁用返回 false。
     */
    public isModelEnabled(model: ModelConfig | undefined | null): boolean {
        if (!model) return false;
        return model.enabled !== false;
    }

    /**
     * 取指定 provider 下的指定 model 配置（不含密钥）。
     *
     * 供 TokenBudgetService 等需要按 provider+model 读取 contextWindow 的子系统使用。
     *
     * @param providerId 提供商 id。
     * @param modelId    模型 id。
     * @returns 命中的 ModelConfig，未命中返回 undefined。
     */
    public getProviderModel(providerId: string, modelId: string): ModelConfig | undefined {
        const provider = this.getProvider(providerId);
        if (!provider) return undefined;
        return provider.models.find((model) => model.modelId === modelId);
    }

}

/**
 * 拼出用户级 Claude CLI 配置文件路径 `~/.claude/settings.json`。
 *
 * 该文件里的 model / env 会盖过本扩展注入给 CLI 的同名配置，导致配置页选的
 * 模型不生效，所以配置页需要提示用户把它改名。
 *
 * @returns settings.json 绝对路径。
 */
export function getClaudeSettingsPath(): string {
    return path.join(os.homedir(), '.claude', 'settings.json');
}
