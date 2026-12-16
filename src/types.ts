/**
 * @file LLS CCAI 共享类型定义。
 *
 * 覆盖提供商、模型、共享提示词与 Webview 消息协议。
 */

/** 上游接口协议类型。 */
export type ApiType = 'openai-compatible' | 'anthropic' | 'v1-response';

/** 上游鉴权模式。 */
export type AuthMode = 'auth_token' | 'api_key' | 'none';

/** 模型采样模式。 */
export type SamplingMode = 'temperature' | 'top_p' | 'both' | 'none';

/** Webview 提示消息级别。 */
export type ToastLevel = 'info' | 'warn' | 'error' | 'success';

/** UI 可选语言，auto 表示跟随 VS Code 显示语言。 */
export type AppLanguage = 'auto' | 'en' | 'zh-cn' | 'zh-tw' | 'ko' | 'ja' | 'fr' | 'de';

/** 实际生效的 UI 语言，不包含 auto。 */
export type ResolvedAppLanguage = Exclude<AppLanguage, 'auto'>;

/** 自定义请求头键值对。 */
export interface CustomHeader {
    /** Header 名称。 */
    key: string;
    /** Header 值。 */
    value: string;
}

/** 额外注入到 Claude Code 的环境变量。 */
export interface ExtraEnvVar {
    /** 环境变量名。 */
    name: string;
    /** 环境变量值。 */
    value: string;
}

/**
 * 模型级缓存策略，决定 Anthropic → OpenAI 转换时如何处理 `cache_control` 断点。
 *
 * - `auto`：丢弃断点并记 warning，适用于严格按 OpenAI 规范校验请求体的上游。
 * - `passthrough`：把断点原样写入转换后的请求体，供能识别 `cache_control` 的上游命中缓存。
 * - `off`：不做任何缓存相关处理。
 */
export type ModelCacheMode = 'auto' | 'passthrough' | 'off';

/**
 * 模型级思考内容策略，决定跨协议转换时如何处理 thinking / reasoning。
 *
 * - `passthrough`（缺省）：请求侧把 Anthropic `thinking.budget_tokens` 映射为 OpenAI reasoning
 *   参数；响应侧把上游 reasoning 合成为 Anthropic thinking block（无 signature，仅供展示）。
 * - `off`：完全关闭，请求侧不下发 reasoning 参数，响应侧丢弃上游 reasoning。
 */
export type ModelReasoningMode = 'off' | 'passthrough';

/** 提供商下的单个模型配置。 */
export interface ModelConfig {
    /** 请求上游时使用的模型 ID。 */
    modelId: string;
    /** UI 显示名称。 */
    displayName: string;
    /** 上下文窗口长度。 */
    contextLength: number;
    /** 最大输出 token。 */
    maxTokens: number;
    /** 是否支持视觉输入。 */
    vision: boolean;
    /** 是否支持工具调用。 */
    toolCalling: boolean;
    /** 默认 temperature。 */
    temperature: number;
    /** 默认 top_p。 */
    topP: number;
    /** 采样参数启用模式。 */
    samplingMode: SamplingMode;
    /** 是否出现在顶部 Claude Code 当前模型下拉框中。 */
    isUserSelectable?: boolean;
    /**
     * 模型启用开关。
     *
     * - `undefined`（缺省）/ `true`：模型可用，会出现在 Chat 模型下拉、专家/方案/审查
     *   选择弹窗以及 `models/snapshot` 协议推送的列表中。
     * - `false`：模型在所有 Chat 选择入口中被隐藏，且无法通过 `selectChatModel`
     *   或 `handleModelsApplyPair` 提交选择；仍保留在配置页便于后续重新启用。
     *
     * 兼容旧数据：未显式设置时由 `ConfigManager.normalizeModel()` 补齐为 `true`。
     */
    enabled?: boolean;
    /**
     * Anthropic → OpenAI 转换时的缓存断点处理策略。
     *
     * Claude Code 用 `cache_control: { type: 'ephemeral' }` 在 tools / system / messages
     * 上显式声明缓存断点，而 OpenAI Chat / Responses 协议没有对应字段。本开关决定
     * 转换器如何处置这些断点：
     *
     * - `auto`（缺省）：丢弃断点并记 `unsupported_cache_control` warning。
     * - `passthrough`：把断点原样写入转换后的请求体，供能识别该字段的上游继续命中缓存；
     *   严格按 OpenAI 规范校验请求体的上游会因未知字段返回 400，故需用户显式开启。
     * - `off`：不做任何缓存相关处理，且不下发 `prompt_cache_key`。
     *
     * 兼容旧数据：未显式设置时由 `ConfigManager.normalizeModel()` 补齐为 `'auto'`。
     */
    cacheMode?: ModelCacheMode;
    /**
     * 是否为目标网关启用模型级显式 Prompt Cache。
     *
     * 该字段按“提供商 + 模型”持久化；仅显式保存 `true` 时开启。重新拉取模型时
     * 必须保留本地选择，旧数据或非法值由 `ConfigManager.normalizeModel()` 归一为 `false`。
     */
    explicitCache?: boolean;
    /**
     * 思考内容处理策略。
     *
     * - `passthrough`（缺省）：请求侧把 Anthropic `thinking.budget_tokens` 映射为
     *   OpenAI `reasoning_effort`；响应侧把 `delta.reasoning_content` 合成为
     *   Anthropic thinking block（无 signature，仅供展示）。
     * - `off`：完全关闭，请求侧不下发 reasoning 参数，响应侧丢弃上游 reasoning，
     *   转换器输出与未启用本特性时逐字节相同。
     *
     * 兼容旧数据：未显式设置时由 `ConfigManager.normalizeModel()` 补齐为 `'passthrough'`。
     */
    reasoningMode?: ModelReasoningMode;
}

/** 不含密钥的提供商持久化配置。 */
export interface ProviderConfigWithoutSecrets {
    /** 提供商唯一 ID。 */
    id: string;
    /** 提供商显示名称。 */
    name: string;
    /** 上游 BaseURL。 */
    baseUrl: string;
    /** 上游协议类型。 */
    apiType: ApiType;
    /** 图片传输策略。workspace 表示跟随全局 URL 取图开关；inline 始终保留原始 Base64。 */
    imageTransport?: 'workspace' | 'inline';
    /** 提供商下的模型列表。 */
    models: ModelConfig[];
    /** 是否启用该提供商。 */
    enabled: boolean;
    /** 是否允许自动拉取模型列表。 */
    autoFetchModels: boolean;
    /** 创建时间戳。 */
    createdAt: number;
    /** 更新时间戳。 */
    updatedAt: number;
    /** 是否已经在 SecretStorage 中保存密钥。 */
    hasApiKey: boolean;
    /** 保存密钥时生成的脱敏展示值，例如 *ABCD；旧配置或过短密钥可不提供。 */
    maskedApiKey?: string;
    /** 中转服务调用上游时采用的鉴权模式。 */
    authMode: AuthMode;
    /** 中转服务调用上游时附加的自定义请求头。 */
    customHeaders: CustomHeader[];
}

/** 含密钥的提供商运行时配置。 */
export interface ProviderConfig extends Omit<ProviderConfigWithoutSecrets, 'hasApiKey'> {
    /** 从 SecretStorage 读取出的上游密钥。 */
    apiKey: string;
}

/** Claude Code 当前选中的模型。 */
export interface CurrentModelSelection {
    /** 当前模型所属提供商 ID。 */
    providerId: string;
    /** 当前模型 ID。 */
    modelId: string;
}

/** 第二阶段本地中转服务运行状态。 */
export type RelayStatus =
    | { kind: 'starting'; port: number }
    | { kind: 'leader'; port: number; pid: number; startedAt: number }
    | { kind: 'stopped'; port?: number }
    | { kind: 'error'; port?: number; message: string };

/** 系统提示词共享设置。 */
export interface SharedOpenApiCopilotSettings {
    /** 全局系统提示词，对应 openapicopilot.systemPrompt 的 globalValue。 */
    globalSystemPrompt: string;
    /** 工作区系统提示词，对应 openapicopilot.systemPrompt 的 workspace/workspaceFolder 值。 */
    workspaceSystemPrompt: string;
}

/** 任务流提示词发送目标。 */
export type TaskFlowTarget = 'builtinChat' | 'externalClaudeCode';

/** 配置页面需要的完整状态快照。 */
export interface ConfigViewState {
    /** Non-secret CLI installation/onboarding state for the settings card. */
    setup?: import('./setup/state').SetupState;
    /** 所有提供商配置。 */
    providers: ProviderConfigWithoutSecrets[];
    /** 当前 Claude Code 模型选择。 */
    currentModel: CurrentModelSelection | null;
    /** 内置 Chat 当前配置的 Claude CLI 可执行文件路径。 */
    chatCliPath: string;
    /** 当前宿主系统平台，用于 Webview 按系统展示安装提示。 */
    hostPlatform: NodeJS.Platform;
    /** Windows APPDATA 环境变量路径，非 Windows 或读取不到时为空。 */
    windowsAppDataPath: string;
    /** 用户级 Claude CLI settings.json 绝对路径，用于展示改名提示。 */
    claudeSettingsPath: string;
    /** 该 settings.json 当前是否存在；不存在时无需提示改名。 */
    claudeSettingsExists: boolean;
    /** 用户配置的 UI 语言，可能为 auto。 */
    configuredLanguage: AppLanguage;
    /** 解析后实际生效的 UI 语言。 */
    resolvedLanguage: ResolvedAppLanguage;
    /** 是否为任务流启用 Claude Code bypass permissions 危险权限模式。 */
    taskFlowBypassPermissions: boolean;
    /** 任务流提示词发送目标。 */
    taskFlowTarget: TaskFlowTarget;
}

/** Webview 发给扩展宿主的消息。 */
export type WebviewMessage =
    | import('./cloudStorage/settings').SettingsRequest
    | { type: 'ready' }
    | { type: 'openSettingsJson' }
    | { type: 'openGlobalSharedSettings' }
    | { type: 'openWorkspaceSharedSettings' }
    | { type: 'reloadWindow' }
    | { type: 'openEditorSession' }
    | { type: 'openEditorHistory' }
    | { type: 'openRemoteWorkspace' }
    | { type: 'setupAction'; action: 'open' | 'download' | 'update' | 'verify' | 'rollback' }
    | { type: 'selectChatCliPath' }
    | { type: 'renameClaudeSettings' }
    | { type: 'exportConfig' }
    | { type: 'importConfig' }
    | { type: 'updateUiLanguage'; payload: AppLanguage }
    | { type: 'updateTaskFlowBypassPermissions'; payload: boolean }
    | { type: 'setCurrentModel'; payload: CurrentModelSelection | null }
    | { type: 'setProviderEnabled'; payload: { providerId: string; enabled: boolean } }
    | { type: 'setModelEnabled'; payload: { providerId: string; modelId: string; enabled: boolean } }
    | { type: 'deleteProvider'; submissionId: string; payload: { providerId: string; expectedRevision: number } }
    | { type: 'deleteModel'; payload: { providerId: string; modelId: string } }
    | { type: 'saveModel'; submissionId: string; payload: { providerId: string; model: ModelConfig; create: boolean; original?: ModelConfig } }
    /** Connection fields only; catalog edits never submit a provider-list snapshot. */
    | { type: 'saveProvider'; submissionId?: string; payload: { provider: ProviderConfigWithoutSecrets; apiKey?: string; original?: Partial<ProviderConfigWithoutSecrets> } }
    | { type: 'fetchProviderModels'; payload: { providerId: string } }
    | { type: 'showInfo'; payload: { message: string } }
    | { type: 'openUrl'; payload: { url: string } };

/** 顶部广告项的数据结构，对应 ads-starmodel 接口返回的数组元素。 */
export interface AdItem {
    /** 广告图片 URL，必须 https。 */
    image: string;
    /** 点击跳转的外部地址。 */
    url: string;
}

/** 扩展宿主发给 Webview 的消息。 */
export type ExtensionMessage =
    | import('./cloudStorage/settings').SettingsReply
    | { type: 'config/saveReceipt'; submissionId: string; ok: boolean }
    | { type: 'state'; payload: ConfigViewState }
    | { type: 'providerFetch'; payload: { id:string; revision:number; phase:'loading'|'failed'|'updated'; saved:boolean; detail?:string; count?:number; at?:number } }
    | { type: 'toast'; payload: { level: ToastLevel; message: string } }
    | { type: 'ad'; payload: AdItem | null }
    | { type: 'cli/update'; payload: import('./setup/controller').CliUpdateState };
