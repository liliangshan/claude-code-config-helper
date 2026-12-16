/*
 * Vendored from liliangshan.openapi-compatible-copilot assets/configView/configView.js,
 * first-stage migration trimmed for Claude Code Provider/Model configuration.
 */

(function () {
    const embedded = !!window.llsSetupApi;
    const vscode = embedded ? { postMessage: message => window.llsSetupApi.postMessage({ type: 'setup/providers', message }) } : acquireVsCodeApi();

    /** @type {import('../src/types').ConfigViewState | null} */
    let state = null;
    let providersOnly = false;
    let cliUpdateState = { busy: false };

    /** 用户配置的语言，auto 表示跟随 VS Code 显示语言。 */
    let configuredLanguage = 'auto';

    /** 当前实际生效的 UI 语言。 */
    let currentLanguage = 'en';

    /** @type {{ type: 'provider' | 'model', providerId?: string, provider?: any, model?: any } | null} */
    let modalState = null;

    /** @type {Set<string>} 默认隐藏模型列表，用户点击查看模型后记录展开的 provider id。 */
    const providerFetch = new Map();
    const expandedProviderIds = new Set();

    /**
     * 当前待展示的顶部广告数据。
     *
     * 由扩展宿主通过 `ad` 类型消息推送；首次推送之前为 `null`，每次 `render()`
     * 重建 DOM 后通过 {@link applyPendingAd} 把数据塞回新 DOM 节点。
     *
     * @type {{ image: string, url: string } | null}
     */
    let pendingAd = null;

    /** 发送消息到扩展宿主。 */
    function post(type, payload) {
        vscode.postMessage({ type, payload });
    }

    /** LLS CCAI 设置页首版多语言字典，缺失语言会回落英文。 */
    const translations = {
        en: {
            loading: 'Loading configuration...',
            appTitle: 'LLS CCAI Setting',
            appSubtitle: 'Manage Claude Code relay, upstream providers, models, prompts and task flow settings.',
            languageLabel: 'Language',
            languageAuto: 'Auto (VS Code)',
            languageEnglish: 'English',
            languageChinese: '简体中文',
            languageTraditionalChinese: '繁體中文',
            languageKorean: '한국어',
            languageJapanese: '日本語',
            languageFrench: 'Français',
            languageGerman: 'Deutsch',
            import: 'Import',
            export: 'Export',
            globalPromptTask: 'Global Prompt',
            workspacePrompt: 'Workspace Prompt',
            openSettingsJson: 'Open settings.json',
            relaySetting: 'Claude Code Relay Setting',
            relayDescription: 'Current model, port and environment variables are synced to Claude Code runtime configuration.',
            currentModel: 'Current Model',
            notSelected: 'Not selected',
            relayStatus: 'Relay Status',
            cliPath: 'Claude CLI Path',
            cliPathPlaceholder: 'No CLI path selected',
            selectCliPath: 'Select Path',
            port: 'Port',
            autoStartRelay: 'Auto-start local relay when extension activates',
            taskFlowBypassPermissions: 'Task flow bypass permissions mode',
            taskFlowBypassPermissionsHint: 'Writes both bypass permission settings. Use only in trusted sandboxes.',
            extraEnvVars: 'Extra environment variables (NAME=VALUE per line)',
            operation: 'Operation',
            apply: 'Apply',
            writeClaudeCodeSettings: 'Write Claude Code Settings',
            providerManagement: 'Provider Management',
            providerDescription: 'Configure upstream providers and models for Claude Code Relay. After fetching models or changing provider/model settings, changes take effect immediately in the current workspace. Other workspaces must reload their window or close and reopen it.',
            newProvider: '+ New Provider',
            noProviders: 'No providers yet. Click “New Provider” to start.',
            sectionCliEyebrow: 'Runtime',
            sectionCliTitle: 'Claude CLI',
            sectionCliDescription: 'Verified executable, installation source and update entry for this VS Code environment.',
            cliStatusMetaLabel: 'Status',
            sectionProvidersEyebrow: 'Models',
            providerCountLabel: 'providers',
            brandTag: 'Enterprise Console',
            appSubtitle: 'Unified operations console for the local Claude Code relay, upstream providers, model routing, prompts and task flow.',
            enableProvider: 'Enable provider',
            enableModel: 'Enable model',
            baseUrlNotConfigured: 'BaseURL not configured',
            savedApiKey: 'Saved key',
            unsavedApiKey: 'No saved key',
            edit: 'Edit',
            hideModels: 'Hide models',
            viewModels: 'View Models ({count})',
            fetchModels: 'Fetch Models',
            addModel: 'Add Model',
            delete: 'Delete',
            noModels: 'No models yet. Click “Add Model” to add one manually.',
            displayName: 'Display Name',
            switch: 'Switch',
            showInModelDropdown: 'Show in top model dropdown',
            editProvider: 'Edit Provider',
            newProviderModal: 'New Provider',
            providerName: 'Name',
            apiKeyKeepSaved: 'API key (leave empty to keep the saved key)',
            apiKeySavedPlaceholder: 'Saved key; leave empty to keep it unchanged',
            apiKeyPlaceholder: 'Enter API Key / Token',
            apiType: 'API Type',
            authMode: 'Auth Mode',
            enabled: 'Enabled',
            autoFetchModels: 'Auto fetch models',
            cancel: 'Cancel',
            save: 'Save',
            editModel: 'Edit Model',
            modelId: 'Model ID',
            contextLength: 'Context Length',
            maxOutputTokens: 'Max Output Tokens',
            samplingMode: 'Sampling Mode',
            cacheMode: 'Prompt Cache Mode',
            cacheModeAuto: 'Auto (drop cache breakpoints)',
            cacheModePassthrough: 'Passthrough (upstream must support cache_control, otherwise 400)',
            cacheModeOff: 'Off (no cache handling)',
            explicitCacheLabel: 'Explicit Prompt Cache',
            explicitCacheHelp: 'Use a stable session ID as the cache key. Supported for OpenAI Chat and Responses providers.',
            explicitCacheUnsupported: 'Anthropic providers do not support this gateway-specific option. The saved value is preserved but inactive.',
            explicitCacheOverridesMode: 'Explicit cache takes priority; Prompt Cache Mode is preserved but inactive while enabled.',
            reasoningMode: 'Thinking Mode',
            reasoningModeOff: 'Off (keep current behavior)',
            reasoningModePassthrough: 'Passthrough (read back upstream reasoning as thinking; changes content block order)',
            vision: 'Vision',
            toolCalling: 'Tool Calling',
            providerNotFound: 'Provider not found',
            modelIdRequired: 'Model ID is required',
            confirmDeleteProvider: 'Delete this provider?',
            adLabel: 'AD',
            cliInstallHint: 'Tip: If you have not installed Claude CLI or do not know its path, ask an AI assistant or search engine:',
            cliInstallQuery: 'How to install Claude CLI and where is the Claude CLI installation path?',
            windowsCliInstallHint: 'Windows install command:',
            windowsCliPathHint: 'Windows executable path after npm global install:',
            copyWindowsCliInstall: 'Copy Windows install command',
            copyWindowsCliPath: 'Copy Windows executable path',
            windowsCliInstallCopied: 'Windows install command copied',
            windowsCliPathCopied: 'Windows executable path copied',
            unixCliInstallHint: 'Install command:',
            unixCliPathHint: 'Executable path under the install directory:',
            copyUnixCliInstall: 'Copy install command',
            copyUnixCliPath: 'Copy executable path',
            unixCliInstallCopied: 'Install command copied',
            unixCliPathCopied: 'Executable path copied',
            claudeSettingsRenameHint: 'Note: this Claude CLI config file overrides the model and env injected by this extension. Rename it and reopen VS Code for your settings to take effect:',
            renameClaudeSettings: 'Rename and reload',
            copyCliInstallQuery: 'Copy search text',
            cliInstallQueryCopied: 'Search text copied'
        },
        'zh-cn': {
            loading: '正在加载配置...',
            appTitle: 'LLS CCAI Setting',
            appSubtitle: '管理 Claude Code 本地中转、上游提供商、模型、提示词与任务流设置。',
            languageLabel: '语言',
            languageAuto: '跟随 VS Code',
            languageEnglish: 'English',
            languageChinese: '简体中文',
            languageTraditionalChinese: '繁體中文',
            languageKorean: '한국어',
            languageJapanese: '日本語',
            languageFrench: 'Français',
            languageGerman: 'Deutsch',
            import: '导入',
            export: '导出',
            globalPromptTask: '全局提示词',
            workspacePrompt: '工作区提示词',
            openSettingsJson: '打开 settings.json',
            relaySetting: 'Claude Code Relay Setting',
            relayDescription: '当前模型、端口和环境变量会同步到 Claude Code 运行配置。',
            currentModel: '当前使用模型',
            notSelected: '未选择',
            relayStatus: '中转服务状态',
            cliPath: 'Claude CLI 路径',
            cliPathPlaceholder: '尚未选择 CLI 路径',
            selectCliPath: '选择路径',
            port: '端口',
            autoStartRelay: '扩展启动时自动启动本地中转',
            taskFlowBypassPermissions: '任务流启用 bypass permissions 模式',
            taskFlowBypassPermissionsHint: '写入两个 bypass 权限设置，仅限可信沙箱。',
            extraEnvVars: '额外环境变量（每行 NAME=VALUE）',
            operation: '操作',
            apply: '应用',
            writeClaudeCodeSettings: '一键写入 Claude Code 配置',
            providerManagement: 'Provider Management',
            providerDescription: '配置可供 Claude Code Relay 使用的上游提供商与模型。拉取模型、修改提供商或修改模型配置后，当前工作区立即生效；其它工作区需重载窗口，或关闭窗口后重新打开才生效。',
            newProvider: '+ 新建提供商',
            noProviders: '暂无提供商，点击“新建提供商”开始。',
            sectionCliEyebrow: '运行环境',
            sectionCliTitle: 'Claude CLI',
            sectionCliDescription: '当前 VS Code 环境使用的 CLI、安装来源与更新入口。',
            cliStatusMetaLabel: '状态',
            sectionProvidersEyebrow: '模型',
            providerCountLabel: '个提供商',
            brandTag: '企业版控制台',
            appSubtitle: '统一管理中心：本地 Claude Code 中转、上游提供商、模型路由、提示词与任务流。',
            enableProvider: '启用厂商',
            enableModel: '启用模型',
            baseUrlNotConfigured: '未配置 BaseURL',
            savedApiKey: '已保存密钥',
            unsavedApiKey: '未保存密钥',
            edit: '编辑',
            hideModels: '隐藏模型',
            viewModels: '查看模型({count})',
            fetchModels: '拉取模型',
            addModel: '添加模型',
            delete: '删除',
            noModels: '暂无模型，可点击“添加模型”手动添加。',
            displayName: '显示名称',
            switch: '开关',
            showInModelDropdown: '显示在顶部模型下拉',
            editProvider: '编辑提供商',
            newProviderModal: '新建提供商',
            providerName: '名称',
            apiKeyKeepSaved: '密钥（留空则继续使用已保存密钥）',
            apiKeySavedPlaceholder: '已保存密钥，留空不修改',
            apiKeyPlaceholder: '请输入 API Key / Token',
            apiType: 'API 类型',
            authMode: '鉴权模式',
            enabled: '启用',
            autoFetchModels: '自动拉取模型',
            cancel: '取消',
            save: '保存',
            editModel: '编辑模型',
            modelId: '模型 ID',
            contextLength: '上下文长度',
            maxOutputTokens: '最大输出 Tokens',
            samplingMode: '采样模式',
            cacheMode: '提示缓存模式',
            cacheModeAuto: '自动（丢弃缓存断点）',
            cacheModePassthrough: '透传（上游需支持 cache_control，否则可能 400）',
            cacheModeOff: '关闭（不做缓存处理）',
            explicitCacheLabel: '显式缓存',
            explicitCacheHelp: '使用稳定的会话 ID 作为缓存键，支持 OpenAI Chat 与 Responses 提供商。',
            explicitCacheUnsupported: 'Anthropic 提供商不支持此网关专用选项；已保存值会保留但不生效。',
            explicitCacheOverridesMode: '显式缓存优先；开启时保留但不使用原提示缓存模式。',
            reasoningMode: '思考模式',
            reasoningModeOff: '关闭（保持现状）',
            reasoningModePassthrough: '透传（读回上游思考内容；会改变 content block 顺序）',
            vision: '视觉',
            toolCalling: '工具调用',
            providerNotFound: '提供商不存在',
            modelIdRequired: '模型 ID 必填',
            confirmDeleteProvider: '确定删除该提供商吗？',
            adLabel: '广告',
            cliInstallHint: '提示：如果你还没安装 Claude CLI，或不知道安装路径在哪，请用 AI 或搜索引擎搜索：',
            cliInstallQuery: '如何安装 Claude CLI 及 Claude CLI的安装路径在哪？',
            windowsCliInstallHint: 'Windows 安装方法：',
            windowsCliPathHint: 'Windows npm 全局安装后的可执行文件路径：',
            copyWindowsCliInstall: '复制 Windows 安装命令',
            copyWindowsCliPath: '复制 Windows 可执行文件路径',
            windowsCliInstallCopied: '已复制 Windows 安装命令',
            windowsCliPathCopied: '已复制 Windows 可执行文件路径',
            unixCliInstallHint: '安装方法：',
            unixCliPathHint: '安装目录下的可执行文件路径：',
            copyUnixCliInstall: '复制安装命令',
            copyUnixCliPath: '复制可执行文件路径',
            unixCliInstallCopied: '已复制安装命令',
            unixCliPathCopied: '已复制可执行文件路径',
            claudeSettingsRenameHint: '注意：该 Claude CLI 配置文件会覆盖本扩展注入的模型和环境变量，必须改名并重新打开 VS Code 才会生效：',
            renameClaudeSettings: '改名并重载',
            copyCliInstallQuery: '复制搜索文本',
            cliInstallQueryCopied: '已复制搜索文本'
        }
    };

    translations['zh-tw'] = {
        loading: '正在載入設定...',
        appTitle: 'LLS CCAI Setting',
        appSubtitle: '管理 Claude Code 本機中轉、上游提供商、模型、提示詞與任務流設定。',
        languageLabel: '語言',
        languageAuto: '跟隨 VS Code',
        languageEnglish: 'English',
        languageChinese: '简体中文',
        languageTraditionalChinese: '繁體中文',
        languageKorean: '한국어',
        languageJapanese: '日本語',
        languageFrench: 'Français',
        languageGerman: 'Deutsch',
        import: '匯入',
        export: '匯出',
        globalPromptTask: '全域提示詞',
        workspacePrompt: '工作區提示詞',
        openSettingsJson: '開啟 settings.json',
        relaySetting: 'Claude Code 中轉設定',
        relayDescription: '目前模型、連接埠和環境變數會同步到 Claude Code 執行設定。',
        currentModel: '目前使用模型',
        notSelected: '未選擇',
        relayStatus: '中轉服務狀態',
        cliPath: 'Claude CLI 路徑',
        cliPathPlaceholder: '尚未選擇 CLI 路徑',
        selectCliPath: '選擇路徑',
        port: '連接埠',
        autoStartRelay: '擴充功能啟動時自動啟動本機中轉',
        taskFlowBypassPermissions: 'Task flow bypass permissions mode',
        taskFlowBypassPermissionsHint: 'Writes both bypass permission settings. Use only in trusted sandboxes.',
        extraEnvVars: '額外環境變數（每行 NAME=VALUE）',
        operation: '操作',
        apply: '套用',
        writeClaudeCodeSettings: '一鍵寫入 Claude Code 設定',
        providerManagement: '提供商管理',
        providerDescription: '設定可供 Claude Code Relay 使用的上游提供商與模型。擷取模型、修改提供商或模型設定後，目前工作區立即生效；其他工作區需重新載入視窗，或關閉視窗後重新開啟才生效。',
        newProvider: '+ 新增提供商',
        noProviders: '尚無提供商，點擊「新增提供商」開始。',
        sectionCliEyebrow: '執行環境',
        sectionCliTitle: 'Claude CLI',
        sectionCliDescription: '目前 VS Code 環境使用的 CLI、安裝來源與更新入口。',
        cliStatusMetaLabel: '狀態',
        sectionProvidersEyebrow: '模型',
        providerCountLabel: '個提供商',
        brandTag: '企業版控制台',
        appSubtitle: '統一管理中心：本機 Claude Code 中轉、上游提供商、模型路由、提示詞與任務流。',
        enableProvider: '啟用提供商',
        enableModel: '啟用模型',
        baseUrlNotConfigured: '未設定 BaseURL',
        savedApiKey: '已儲存金鑰',
        unsavedApiKey: '未儲存金鑰',
        edit: '編輯',
        hideModels: '隱藏模型',
        viewModels: '查看模型（{count}）',
        fetchModels: '拉取模型',
        addModel: '新增模型',
        delete: '刪除',
        noModels: '尚無模型，可點擊「新增模型」手動新增。',
        displayName: '顯示名稱',
        switch: '開關',
        showInModelDropdown: '顯示在頂部模型下拉選單',
        editProvider: '編輯提供商',
        newProviderModal: '新增提供商',
        providerName: '名稱',
        apiKeyKeepSaved: '金鑰（留空則繼續使用已儲存金鑰）',
        apiKeySavedPlaceholder: '已儲存金鑰，留空不修改',
        apiKeyPlaceholder: '請輸入 API Key / Token',
        apiType: 'API 類型',
        authMode: '鑑權模式',
        enabled: '啟用',
        autoFetchModels: '自動拉取模型',
        cancel: '取消',
        save: '儲存',
        editModel: '編輯模型',
        modelId: '模型 ID',
        contextLength: '上下文長度',
        maxOutputTokens: '最大輸出 Tokens',
        samplingMode: '取樣模式',
        cacheMode: '提示快取模式',
        cacheModeAuto: '自動（丟棄快取斷點）',
        cacheModePassthrough: '透傳（上游需支援 cache_control，否則可能 400）',
        cacheModeOff: '關閉（不做快取處理）',
        reasoningMode: '思考模式',
        reasoningModeOff: '關閉（保持現狀）',
        reasoningModePassthrough: '透傳（讀回上游思考內容；會改變 content block 順序）',
        vision: '視覺',
        toolCalling: '工具呼叫',
        providerNotFound: '提供商不存在',
        modelIdRequired: '模型 ID 必填',
        confirmDeleteProvider: '確定刪除此提供商嗎？',
        adLabel: '廣告'
    };
    translations.ko = {
        loading: '설정을 불러오는 중...',
        appTitle: 'LLS CCAI Setting',
        appSubtitle: 'Claude Code 로컬 릴레이, 업스트림 공급자, 모델, 프롬프트 및 작업 흐름 설정을 관리합니다.',
        languageLabel: '언어',
        languageAuto: 'VS Code 따르기',
        languageEnglish: 'English',
        languageChinese: '简体中文',
        languageTraditionalChinese: '繁體中文',
        languageKorean: '한국어',
        languageJapanese: '日本語',
        languageFrench: 'Français',
        languageGerman: 'Deutsch',
        import: '가져오기',
        export: '내보내기',
        globalPromptTask: '전역 프롬프트',
        workspacePrompt: '작업 영역 프롬프트',
        openSettingsJson: 'settings.json 열기',
        relaySetting: 'Claude Code 릴레이 설정',
        relayDescription: '현재 모델, 포트 및 환경 변수가 Claude Code 실행 설정에 동기화됩니다.',
        currentModel: '현재 모델',
        notSelected: '선택되지 않음',
        relayStatus: '릴레이 상태',
        cliPath: 'Claude CLI 경로',
        cliPathPlaceholder: 'CLI 경로가 선택되지 않았습니다',
        selectCliPath: '경로 선택',
        port: '포트',
        autoStartRelay: '확장이 활성화될 때 로컬 릴레이 자동 시작',
        taskFlowBypassPermissions: 'Task flow bypass permissions mode',
        taskFlowBypassPermissionsHint: 'Writes both bypass permission settings. Use only in trusted sandboxes.',
        extraEnvVars: '추가 환경 변수(줄마다 NAME=VALUE)',
        operation: '작업',
        apply: '적용',
        writeClaudeCodeSettings: 'Claude Code 설정 한 번에 쓰기',
        providerManagement: '공급자 관리',
        providerDescription: 'Claude Code Relay에서 사용할 업스트림 공급자와 모델을 구성합니다. 모델을 가져오거나 공급자 또는 모델 설정을 변경하면 현재 작업 영역에 즉시 적용됩니다. 다른 작업 영역은 창을 다시 로드하거나 닫았다가 다시 열어야 적용됩니다.',
        newProvider: '+ 새 공급자',
        noProviders: '아직 공급자가 없습니다. “새 공급자”를 클릭하여 시작하세요.',
        sectionCliEyebrow: '실행 환경',
        sectionCliTitle: 'Claude CLI',
        sectionCliDescription: '현재 VS Code 환경에서 사용하는 CLI, 설치 소스 및 업데이트 진입점입니다.',
        cliStatusMetaLabel: '상태',
        sectionProvidersEyebrow: '모델',
        providerCountLabel: '개 공급자',
        brandTag: '엔터프라이즈 콘솔',
        appSubtitle: '로컬 Claude Code 릴레이, 업스트림 공급자, 모델 라우팅, 프롬프트 및 작업 흐름을 관리하는 통합 콘솔입니다.',
        enableProvider: '공급자 활성화',
        enableModel: '모델 활성화',
        baseUrlNotConfigured: 'BaseURL이 구성되지 않음',
        savedApiKey: '저장된 키',
        unsavedApiKey: '저장된 키 없음',
        edit: '편집',
        hideModels: '모델 숨기기',
        viewModels: '모델 보기({count})',
        fetchModels: '모델 가져오기',
        addModel: '모델 추가',
        delete: '삭제',
        noModels: '아직 모델이 없습니다. “모델 추가”를 클릭하여 수동으로 추가하세요.',
        displayName: '표시 이름',
        switch: '스위치',
        showInModelDropdown: '상단 모델 드롭다운에 표시',
        editProvider: '공급자 편집',
        newProviderModal: '새 공급자',
        providerName: '이름',
        apiKeyKeepSaved: 'API 키(비워 두면 저장된 키 유지)',
        apiKeySavedPlaceholder: '저장된 키가 있습니다. 비워 두면 변경하지 않습니다',
        apiKeyPlaceholder: 'API Key / Token 입력',
        apiType: 'API 유형',
        authMode: '인증 모드',
        enabled: '활성화',
        autoFetchModels: '모델 자동 가져오기',
        cancel: '취소',
        save: '저장',
        editModel: '모델 편집',
        modelId: '모델 ID',
        contextLength: '컨텍스트 길이',
        maxOutputTokens: '최대 출력 Tokens',
        samplingMode: '샘플링 모드',
        cacheMode: '프롬프트 캐시 모드',
        cacheModeAuto: '자동 (캐시 중단점 제거)',
        cacheModePassthrough: '전달 (업스트림이 cache_control을 지원해야 하며, 아니면 400 발생 가능)',
        cacheModeOff: '끄기 (캐시 처리 안 함)',
        reasoningMode: '사고 모드',
        reasoningModeOff: '끄기 (현재 동작 유지)',
        reasoningModePassthrough: '전달 (상류 reasoning을 thinking으로 회독; content block 순서 변경)',
        vision: '비전',
        toolCalling: '도구 호출',
        providerNotFound: '공급자를 찾을 수 없습니다',
        modelIdRequired: '모델 ID는 필수입니다',
        confirmDeleteProvider: '이 공급자를 삭제하시겠습니까?',
        adLabel: '광고'
    };
    translations.ja = {
        loading: '設定を読み込んでいます...',
        appTitle: 'LLS CCAI Setting',
        appSubtitle: 'Claude Code のローカルリレー、上流プロバイダー、モデル、プロンプト、タスクフロー設定を管理します。',
        languageLabel: '言語',
        languageAuto: 'VS Code に従う',
        languageEnglish: 'English',
        languageChinese: '简体中文',
        languageTraditionalChinese: '繁體中文',
        languageKorean: '한국어',
        languageJapanese: '日本語',
        languageFrench: 'Français',
        languageGerman: 'Deutsch',
        import: 'インポート',
        export: 'エクスポート',
        globalPromptTask: 'グローバルプロンプト',
        workspacePrompt: 'ワークスペースプロンプト',
        openSettingsJson: 'settings.json を開く',
        relaySetting: 'Claude Code リレー設定',
        relayDescription: '現在のモデル、ポート、環境変数は Claude Code の実行設定に同期されます。',
        currentModel: '現在のモデル',
        notSelected: '未選択',
        relayStatus: 'リレー状態',
        cliPath: 'Claude CLI パス',
        cliPathPlaceholder: 'CLI パス未選択',
        selectCliPath: 'パスを選択',
        port: 'ポート',
        autoStartRelay: '拡張機能の起動時にローカルリレーを自動起動',
        taskFlowBypassPermissions: 'Task flow bypass permissions mode',
        taskFlowBypassPermissionsHint: 'Writes both bypass permission settings. Use only in trusted sandboxes.',
        extraEnvVars: '追加の環境変数（1 行に NAME=VALUE）',
        operation: '操作',
        apply: '適用',
        writeClaudeCodeSettings: 'Claude Code 設定を一括書き込み',
        providerManagement: 'プロバイダー管理',
        providerDescription: 'Claude Code Relay で使用する上流プロバイダーとモデルを設定します。モデルの取得、プロバイダーまたはモデル設定の変更は、現在のワークスペースにすぐ反映されます。他のワークスペースでは、ウィンドウを再読み込みするか、閉じてから開き直してください。',
        newProvider: '+ 新しいプロバイダー',
        noProviders: 'プロバイダーはまだありません。「新しいプロバイダー」をクリックして開始してください。',
        sectionCliEyebrow: '実行環境',
        sectionCliTitle: 'Claude CLI',
        sectionCliDescription: 'この VS Code 環境で使用する CLI、インストール元、更新の入口です。',
        cliStatusMetaLabel: '状態',
        sectionProvidersEyebrow: 'モデル',
        providerCountLabel: '件のプロバイダー',
        brandTag: 'エンタープライズコンソール',
        appSubtitle: 'ローカル Claude Code リレー、上流プロバイダー、モデルルーティング、プロンプト、タスクフローを一元管理します。',
        enableProvider: 'プロバイダーを有効化',
        enableModel: 'モデルを有効化',
        baseUrlNotConfigured: 'BaseURL が未設定',
        savedApiKey: '保存済みキー',
        unsavedApiKey: '保存済みキーなし',
        edit: '編集',
        hideModels: 'モデルを非表示',
        viewModels: 'モデルを表示（{count}）',
        fetchModels: 'モデルを取得',
        addModel: 'モデルを追加',
        delete: '削除',
        noModels: 'モデルはまだありません。「モデルを追加」をクリックして手動で追加できます。',
        displayName: '表示名',
        switch: '切り替え',
        showInModelDropdown: '上部のモデルドロップダウンに表示',
        editProvider: 'プロバイダーを編集',
        newProviderModal: '新しいプロバイダー',
        providerName: '名前',
        apiKeyKeepSaved: 'API キー（空欄なら保存済みキーを維持）',
        apiKeySavedPlaceholder: '保存済みキーがあります。空欄なら変更しません',
        apiKeyPlaceholder: 'API Key / Token を入力',
        apiType: 'API タイプ',
        authMode: '認証モード',
        enabled: '有効',
        autoFetchModels: 'モデルを自動取得',
        cancel: 'キャンセル',
        save: '保存',
        editModel: 'モデルを編集',
        modelId: 'モデル ID',
        contextLength: 'コンテキスト長',
        maxOutputTokens: '最大出力 Tokens',
        samplingMode: 'サンプリングモード',
        cacheMode: 'プロンプトキャッシュモード',
        cacheModeAuto: '自動（キャッシュ断点を破棄）',
        cacheModePassthrough: 'パススルー（上流が cache_control 対応必須、非対応なら 400 の可能性）',
        cacheModeOff: 'オフ（キャッシュ処理なし）',
        reasoningMode: '思考モード',
        reasoningModeOff: 'オフ（現在の動作を維持）',
        reasoningModePassthrough: 'パススルー（上流の思考内容を thinking として読み戻す；content block の順序が変化）',
        vision: 'ビジョン',
        toolCalling: 'ツール呼び出し',
        providerNotFound: 'プロバイダーが見つかりません',
        modelIdRequired: 'モデル ID は必須です',
        confirmDeleteProvider: 'このプロバイダーを削除しますか？',
        adLabel: '広告'
    };
    translations.fr = {
        loading: 'Chargement de la configuration...',
        appTitle: 'LLS CCAI Setting',
        appSubtitle: 'Gérez le relais local Claude Code, les fournisseurs amont, les modèles, les prompts et le flux de tâches.',
        languageLabel: 'Langue',
        languageAuto: 'Suivre VS Code',
        languageEnglish: 'English',
        languageChinese: '简体中文',
        languageTraditionalChinese: '繁體中文',
        languageKorean: '한국어',
        languageJapanese: '日本語',
        languageFrench: 'Français',
        languageGerman: 'Deutsch',
        import: 'Importer',
        export: 'Exporter',
        globalPromptTask: 'Prompt global',
        workspacePrompt: 'Prompt de l’espace de travail',
        openSettingsJson: 'Ouvrir settings.json',
        relaySetting: 'Paramètres du relais Claude Code',
        relayDescription: 'Le modèle courant, le port et les variables d’environnement sont synchronisés avec la configuration d’exécution de Claude Code.',
        currentModel: 'Modèle courant',
        notSelected: 'Non sélectionné',
        relayStatus: 'État du relais',
        cliPath: 'Chemin Claude CLI',
        cliPathPlaceholder: 'Aucun chemin CLI sélectionné',
        selectCliPath: 'Choisir un chemin',
        port: 'Port',
        autoStartRelay: 'Démarrer automatiquement le relais local à l’activation de l’extension',
        taskFlowBypassPermissions: 'Task flow bypass permissions mode',
        taskFlowBypassPermissionsHint: 'Writes both bypass permission settings. Use only in trusted sandboxes.',
        extraEnvVars: 'Variables d’environnement supplémentaires (NAME=VALUE par ligne)',
        operation: 'Opération',
        apply: 'Appliquer',
        writeClaudeCodeSettings: 'Écrire les paramètres Claude Code en un clic',
        providerManagement: 'Gestion des fournisseurs',
        providerDescription: 'Configurez les fournisseurs amont et les modèles utilisables par Claude Code Relay. Après la récupération des modèles ou la modification des paramètres du fournisseur ou du modèle, les changements prennent effet immédiatement dans cet espace de travail. Dans les autres espaces de travail, rechargez la fenêtre ou fermez-la puis rouvrez-la.',
        newProvider: '+ Nouveau fournisseur',
        noProviders: 'Aucun fournisseur pour le moment. Cliquez sur « Nouveau fournisseur » pour commencer.',
        sectionCliEyebrow: 'Environnement',
        sectionCliTitle: 'Claude CLI',
        sectionCliDescription: 'CLI utilisé dans cet environnement VS Code, source d’installation et accès aux mises à jour.',
        cliStatusMetaLabel: 'État',
        sectionProvidersEyebrow: 'Modèles',
        providerCountLabel: 'fournisseurs',
        brandTag: 'Console entreprise',
        appSubtitle: 'Console unifiée du relais local Claude Code : fournisseurs amont, routage des modèles, prompts et flux de tâches.',
        enableProvider: 'Activer le fournisseur',
        enableModel: 'Activer le modèle',
        baseUrlNotConfigured: 'BaseURL non configurée',
        savedApiKey: 'Clé enregistrée',
        unsavedApiKey: 'Aucune clé enregistrée',
        edit: 'Modifier',
        hideModels: 'Masquer les modèles',
        viewModels: 'Voir les modèles ({count})',
        fetchModels: 'Récupérer les modèles',
        addModel: 'Ajouter un modèle',
        delete: 'Supprimer',
        noModels: 'Aucun modèle pour le moment. Cliquez sur « Ajouter un modèle » pour en ajouter un manuellement.',
        displayName: 'Nom d’affichage',
        switch: 'Interrupteur',
        showInModelDropdown: 'Afficher dans la liste des modèles en haut',
        editProvider: 'Modifier le fournisseur',
        newProviderModal: 'Nouveau fournisseur',
        providerName: 'Nom',
        apiKeyKeepSaved: 'Clé API (laisser vide pour conserver la clé enregistrée)',
        apiKeySavedPlaceholder: 'Clé enregistrée ; laissez vide pour ne pas la modifier',
        apiKeyPlaceholder: 'Saisir API Key / Token',
        apiType: 'Type d’API',
        authMode: 'Mode d’authentification',
        enabled: 'Activé',
        autoFetchModels: 'Récupérer automatiquement les modèles',
        cancel: 'Annuler',
        save: 'Enregistrer',
        editModel: 'Modifier le modèle',
        modelId: 'ID du modèle',
        contextLength: 'Longueur du contexte',
        maxOutputTokens: 'Tokens de sortie max.',
        samplingMode: 'Mode d’échantillonnage',
        cacheMode: 'Cache du prompt', cacheModeAuto: 'Automatique (ignorer les points de cache)',
        cacheModePassthrough: 'Transmettre (le service doit accepter cache_control, sinon erreur 400)', cacheModeOff: 'Désactivé (aucun traitement du cache)',
        reasoningMode: 'Mode de raisonnement', reasoningModeOff: 'Désactivé (comportement actuel)',
        reasoningModePassthrough: 'Transmettre le raisonnement du service comme réflexion (modifie l’ordre des blocs)',
        vision: 'Vision',
        toolCalling: 'Appel d’outils',
        providerNotFound: 'Fournisseur introuvable',
        modelIdRequired: 'L’ID du modèle est obligatoire',
        confirmDeleteProvider: 'Supprimer ce fournisseur ?',
        adLabel: 'PUB'
    };
    translations.de = {
        loading: 'Konfiguration wird geladen...',
        appTitle: 'LLS CCAI Setting',
        appSubtitle: 'Verwalten Sie Claude Code Local Relay, Upstream-Anbieter, Modelle, Prompts und Task-Flow-Einstellungen.',
        languageLabel: 'Sprache',
        languageAuto: 'VS Code folgen',
        languageEnglish: 'English',
        languageChinese: '简体中文',
        languageTraditionalChinese: '繁體中文',
        languageKorean: '한국어',
        languageJapanese: '日本語',
        languageFrench: 'Français',
        languageGerman: 'Deutsch',
        import: 'Importieren',
        export: 'Exportieren',
        globalPromptTask: 'Globaler Prompt',
        workspacePrompt: 'Workspace-Prompt',
        openSettingsJson: 'settings.json öffnen',
        relaySetting: 'Claude Code Relay-Einstellungen',
        relayDescription: 'Aktuelles Modell, Port und Umgebungsvariablen werden mit der Claude Code Laufzeitkonfiguration synchronisiert.',
        currentModel: 'Aktuelles Modell',
        notSelected: 'Nicht ausgewählt',
        relayStatus: 'Relay-Status',
        cliPath: 'Claude CLI-Pfad',
        cliPathPlaceholder: 'Kein CLI-Pfad ausgewählt',
        selectCliPath: 'Pfad auswählen',
        port: 'Port',
        autoStartRelay: 'Lokales Relay beim Aktivieren der Erweiterung automatisch starten',
        taskFlowBypassPermissions: 'Task flow bypass permissions mode',
        taskFlowBypassPermissionsHint: 'Writes both bypass permission settings. Use only in trusted sandboxes.',
        extraEnvVars: 'Zusätzliche Umgebungsvariablen (NAME=VALUE pro Zeile)',
        operation: 'Aktion',
        apply: 'Anwenden',
        writeClaudeCodeSettings: 'Claude Code Einstellungen mit einem Klick schreiben',
        providerManagement: 'Anbieterverwaltung',
        providerDescription: 'Konfigurieren Sie Upstream-Anbieter und Modelle für Claude Code Relay. Nach dem Abrufen von Modellen oder dem Ändern von Anbieter- oder Modelleinstellungen werden Änderungen im aktuellen Arbeitsbereich sofort wirksam. In anderen Arbeitsbereichen müssen Sie das Fenster neu laden oder schließen und erneut öffnen.',
        newProvider: '+ Neuer Anbieter',
        noProviders: 'Noch keine Anbieter. Klicken Sie auf „Neuer Anbieter“, um zu beginnen.',
        sectionCliEyebrow: 'Laufzeit',
        sectionCliTitle: 'Claude CLI',
        sectionCliDescription: 'CLI, Installationsquelle und Update-Einstieg dieser VS Code-Umgebung.',
        cliStatusMetaLabel: 'Status',
        sectionProvidersEyebrow: 'Modelle',
        providerCountLabel: 'Anbieter',
        brandTag: 'Enterprise-Konsole',
        appSubtitle: 'Zentrale Konsole für lokales Claude Code Relay, Upstream-Anbieter, Modell-Routing, Prompts und Task-Flow.',
        enableProvider: 'Anbieter aktivieren',
        enableModel: 'Modell aktivieren',
        baseUrlNotConfigured: 'BaseURL nicht konfiguriert',
        savedApiKey: 'Gespeicherter Schlüssel',
        unsavedApiKey: 'Kein gespeicherter Schlüssel',
        edit: 'Bearbeiten',
        hideModels: 'Modelle ausblenden',
        viewModels: 'Modelle anzeigen ({count})',
        fetchModels: 'Modelle abrufen',
        addModel: 'Modell hinzufügen',
        delete: 'Löschen',
        noModels: 'Noch keine Modelle. Klicken Sie auf „Modell hinzufügen“, um eines manuell hinzuzufügen.',
        displayName: 'Anzeigename',
        switch: 'Schalter',
        showInModelDropdown: 'Im oberen Modell-Dropdown anzeigen',
        editProvider: 'Anbieter bearbeiten',
        newProviderModal: 'Neuer Anbieter',
        providerName: 'Name',
        apiKeyKeepSaved: 'API-Schlüssel (leer lassen, um den gespeicherten Schlüssel beizubehalten)',
        apiKeySavedPlaceholder: 'Schlüssel gespeichert; leer lassen, um ihn nicht zu ändern',
        apiKeyPlaceholder: 'API Key / Token eingeben',
        apiType: 'API-Typ',
        authMode: 'Authentifizierungsmodus',
        enabled: 'Aktiviert',
        autoFetchModels: 'Modelle automatisch abrufen',
        cancel: 'Abbrechen',
        save: 'Speichern',
        editModel: 'Modell bearbeiten',
        modelId: 'Modell-ID',
        contextLength: 'Kontextlänge',
        maxOutputTokens: 'Max. Ausgabe-Tokens',
        samplingMode: 'Sampling-Modus',
        cacheMode: 'Prompt-Cache-Modus', cacheModeAuto: 'Automatisch (Cache-Markierungen verwerfen)',
        cacheModePassthrough: 'Durchreichen (Dienst muss cache_control unterstützen, sonst Fehler 400)', cacheModeOff: 'Aus (keine Cache-Verarbeitung)',
        reasoningMode: 'Denkmodus', reasoningModeOff: 'Aus (bisheriges Verhalten)',
        reasoningModePassthrough: 'Überlegungen des Dienstes als Denkblöcke übernehmen (ändert die Blockreihenfolge)',
        vision: 'Vision',
        toolCalling: 'Tool-Aufruf',
        providerNotFound: 'Anbieter nicht gefunden',
        modelIdRequired: 'Modell-ID ist erforderlich',
        confirmDeleteProvider: 'Diesen Anbieter löschen?',
        adLabel: 'ANZEIGE'
    };

    /** 为显式缓存模型选项补齐七种界面语言。 */
    Object.assign(translations['zh-tw'], { explicitCacheLabel: '顯式快取', explicitCacheHelp: '使用穩定的會話 ID 作為快取鍵，支援 OpenAI Chat 與 Responses 提供者。', explicitCacheUnsupported: 'Anthropic 提供者不支援此閘道專用選項；已儲存值會保留但不生效。', explicitCacheOverridesMode: '顯式快取優先；開啟時保留但不使用原提示快取模式。' });
    Object.assign(translations.ko, { explicitCacheLabel: '명시적 프롬프트 캐시', explicitCacheHelp: '안정적인 세션 ID를 캐시 키로 사용합니다. OpenAI Chat 및 Responses 공급자를 지원합니다.', explicitCacheUnsupported: 'Anthropic 공급자는 이 게이트웨이 전용 옵션을 지원하지 않습니다. 저장된 값은 유지되지만 적용되지 않습니다.', explicitCacheOverridesMode: '명시적 캐시가 우선합니다. 활성화 시 기존 프롬프트 캐시 모드는 유지되지만 사용되지 않습니다.' });
    Object.assign(translations.ja, { explicitCacheLabel: '明示的プロンプトキャッシュ', explicitCacheHelp: '安定したセッション ID をキャッシュキーに使用します。OpenAI Chat と Responses プロバイダーに対応します。', explicitCacheUnsupported: 'Anthropic プロバイダーはこのゲートウェイ専用オプションに対応していません。保存値は保持されますが適用されません。', explicitCacheOverridesMode: '明示的キャッシュが優先されます。有効時も元のキャッシュモードは保持されますが使用されません。' });
    Object.assign(translations.fr, { explicitCacheLabel: 'Cache de prompt explicite', explicitCacheHelp: 'Utilise un ID de session stable comme clé de cache. Compatible avec les fournisseurs OpenAI Chat et Responses.', explicitCacheUnsupported: 'Les fournisseurs Anthropic ne prennent pas en charge cette option propre à la passerelle. La valeur est conservée mais inactive.', explicitCacheOverridesMode: 'Le cache explicite est prioritaire ; le mode de cache existant est conservé mais inactif.' });
    Object.assign(translations.de, { explicitCacheLabel: 'Expliziter Prompt-Cache', explicitCacheHelp: 'Verwendet eine stabile Sitzungs-ID als Cache-Schlüssel. Unterstützt OpenAI-Chat- und Responses-Anbieter.', explicitCacheUnsupported: 'Anthropic-Anbieter unterstützen diese Gateway-spezifische Option nicht. Der gespeicherte Wert bleibt erhalten, ist aber inaktiv.', explicitCacheOverridesMode: 'Der explizite Cache hat Vorrang; der vorhandene Cache-Modus bleibt gespeichert, ist aber inaktiv.' });

    /** Claude CLI 路径提示文案补丁：多语言统一维护，避免静态翻译对象长行继续膨胀。 */
    Object.assign(translations['zh-tw'], {
        cliInstallHint: '提示：如果你尚未安裝 Claude CLI，或不知道安裝路徑在哪，請用 AI 或搜尋引擎搜尋：',
        cliInstallQuery: '如何安裝 Claude CLI 及 Claude CLI 的安裝路徑在哪？',
        copyCliInstallQuery: '複製搜尋文字',
        cliInstallQueryCopied: '已複製搜尋文字',
        unixCliInstallHint: '安裝方法：',
        unixCliPathHint: '安裝目錄下的可執行檔路徑：',
        copyUnixCliInstall: '複製安裝命令',
        copyUnixCliPath: '複製可執行檔路徑',
        unixCliInstallCopied: '已複製安裝命令',
        unixCliPathCopied: '已複製可執行檔路徑',
        claudeSettingsRenameHint: '注意：該 Claude CLI 設定檔會覆蓋本擴充功能注入的模型與環境變數，必須改名並重新開啟 VS Code 才會生效：',
        renameClaudeSettings: '改名並重新載入'
    });
    Object.assign(translations.ko, {
        cliInstallHint: '팁: Claude CLI를 아직 설치하지 않았거나 설치 경로를 모른다면 AI 또는 검색 엔진에서 검색하세요:',
        cliInstallQuery: 'Claude CLI 설치 방법 및 Claude CLI 설치 경로는 어디인가요?',
        copyCliInstallQuery: '검색 문구 복사',
        cliInstallQueryCopied: '검색 문구를 복사했습니다',
        unixCliInstallHint: '설치 명령:',
        unixCliPathHint: '설치 디렉터리 기준 실행 파일 경로:',
        copyUnixCliInstall: '설치 명령 복사',
        copyUnixCliPath: '실행 파일 경로 복사',
        unixCliInstallCopied: '설치 명령을 복사했습니다',
        unixCliPathCopied: '실행 파일 경로를 복사했습니다',
        claudeSettingsRenameHint: '참고: 이 Claude CLI 설정 파일은 확장이 주입한 모델과 환경 변수를 덮어씁니다. 이름을 바꾸고 VS Code를 다시 열어야 적용됩니다:',
        renameClaudeSettings: '이름 변경 후 다시 로드'
    });
    Object.assign(translations.ja, {
        cliInstallHint: 'ヒント: Claude CLI をまだインストールしていない、またはインストール先が分からない場合は、AI か検索エンジンで検索してください:',
        cliInstallQuery: 'Claude CLI のインストール方法と Claude CLI のインストールパスはどこですか？',
        copyCliInstallQuery: '検索文をコピー',
        cliInstallQueryCopied: '検索文をコピーしました',
        unixCliInstallHint: 'インストールコマンド:',
        unixCliPathHint: 'インストール先ディレクトリ配下の実行ファイルパス:',
        copyUnixCliInstall: 'インストールコマンドをコピー',
        copyUnixCliPath: '実行ファイルパスをコピー',
        unixCliInstallCopied: 'インストールコマンドをコピーしました',
        unixCliPathCopied: '実行ファイルパスをコピーしました',
        claudeSettingsRenameHint: '注意: この Claude CLI 設定ファイルは拡張機能が注入するモデルと環境変数を上書きします。名前を変更して VS Code を開き直すと反映されます:',
        renameClaudeSettings: '名前を変更して再読み込み'
    });
    Object.assign(translations.fr, {
        cliInstallHint: 'Astuce : si vous n’avez pas encore installé Claude CLI ou si vous ne connaissez pas son chemin, demandez à une IA ou recherchez :',
        cliInstallQuery: 'Comment installer Claude CLI et où se trouve le chemin d’installation de Claude CLI ?',
        copyCliInstallQuery: 'Copier le texte de recherche',
        cliInstallQueryCopied: 'Texte de recherche copié',
        unixCliInstallHint: 'Commande d’installation :',
        unixCliPathHint: 'Chemin de l’exécutable dans le dossier d’installation :',
        copyUnixCliInstall: 'Copier la commande d’installation',
        copyUnixCliPath: 'Copier le chemin de l’exécutable',
        unixCliInstallCopied: 'Commande d’installation copiée',
        unixCliPathCopied: 'Chemin de l’exécutable copié',
        claudeSettingsRenameHint: 'Remarque : ce fichier de configuration Claude CLI remplace le modèle et les variables d’environnement injectés par cette extension. Renommez-le et rouvrez VS Code pour appliquer vos réglages :',
        renameClaudeSettings: 'Renommer et recharger'
    });
    Object.assign(translations.de, {
        cliInstallHint: 'Tipp: Wenn Claude CLI noch nicht installiert ist oder Sie den Pfad nicht kennen, fragen Sie eine KI oder suchen Sie nach:',
        cliInstallQuery: 'Wie installiert man Claude CLI und wo befindet sich der Installationspfad von Claude CLI?',
        copyCliInstallQuery: 'Suchtext kopieren',
        cliInstallQueryCopied: 'Suchtext kopiert',
        unixCliInstallHint: 'Installationsbefehl:',
        unixCliPathHint: 'Pfad der ausführbaren Datei im Installationsverzeichnis:',
        copyUnixCliInstall: 'Installationsbefehl kopieren',
        copyUnixCliPath: 'Pfad der ausführbaren Datei kopieren',
        unixCliInstallCopied: 'Installationsbefehl kopiert',
        unixCliPathCopied: 'Pfad der ausführbaren Datei kopiert',
        claudeSettingsRenameHint: 'Hinweis: Diese Claude-CLI-Konfigurationsdatei überschreibt das von dieser Erweiterung injizierte Modell und die Umgebungsvariablen. Benennen Sie sie um und öffnen Sie VS Code erneut, damit Ihre Einstellungen wirken:',
        renameClaudeSettings: 'Umbenennen und neu laden'
    });

    /** Claude CLI 安装、路径与配置文件提示文案补丁，未单独翻译的语言回落英文。 */
    Object.keys(translations).forEach((language) => {
        [
            'windowsCliInstallHint',
            'windowsCliPathHint',
            'copyWindowsCliInstall',
            'copyWindowsCliPath',
            'windowsCliInstallCopied',
            'windowsCliPathCopied',
            'unixCliInstallHint',
            'unixCliPathHint',
            'copyUnixCliInstall',
            'copyUnixCliPath',
            'unixCliInstallCopied',
            'unixCliPathCopied',
            'claudeSettingsRenameHint',
            'renameClaudeSettings'
        ].forEach((key) => {
            translations[language][key] = translations[language][key] || translations.en[key];
        });
    });

    /** 设置页切回并行会话的七语言文案；沿用现有独立聊天入口，不新建编辑器标签。 */
    const parallelSessionLabels = {
        en: ['Switch to parallel session', 'Return to the independent chat without restarting the current session.'],
        'zh-cn': ['切到并行会话', '返回左侧独立聊天，不重启当前会话。'],
        'zh-tw': ['切到並行會話', '返回左側獨立聊天，不重新啟動目前會話。'],
        ja: ['並行セッションに切替', '現在のセッションを再起動せず、独立したチャットに戻ります。'],
        ko: ['병렬 대화로 전환', '현재 세션을 재시작하지 않고 독립 대화로 돌아갑니다.'],
        fr: ['Passer à la session parallèle', 'Revenir au chat indépendant sans redémarrer la session actuelle.'],
        de: ['Zur parallelen Sitzung', 'Zum unabhängigen Chat zurückkehren, ohne die aktuelle Sitzung neu zu starten.']
    };
    Object.entries(parallelSessionLabels).forEach(([language, labels]) => {
        Object.assign(translations[language], { switchParallelSession: labels[0], switchParallelSessionTitle: labels[1] });
    });

    Object.entries({en:'Remote workspace','zh-cn':'远程工作区','zh-tw':'遠端工作區',ja:'リモートワークスペース',ko:'원격 작업 공간',fr:'Espace distant',de:'Remote-Arbeitsbereich'}).forEach(([language,label]) => { translations[language].remoteWorkspace = label; });

    Object.entries({
    "zh-cn": {
        "fetchSaved": "配置已保存",
        "fetchBusy": "正在获取模型…",
        "fetchFailed": "模型列表未更新，已保留原列表",
        "fetchUpdated": "已更新 {count} 个模型",
        "fetchRetry": "重试获取"
    },
    "zh-tw": {
        "fetchSaved": "設定已儲存",
        "fetchBusy": "正在取得模型…",
        "fetchFailed": "模型清單未更新，已保留原清單",
        "fetchUpdated": "已更新 {count} 個模型",
        "fetchRetry": "重新取得"
    },
    "en": {
        "fetchSaved": "Configuration saved",
        "fetchBusy": "Fetching models…",
        "fetchFailed": "Could not update models. Previous list retained.",
        "fetchUpdated": "Updated {count} models",
        "fetchRetry": "Retry fetch"
    },
    "ja": {
        "fetchSaved": "設定を保存しました",
        "fetchBusy": "モデルを取得中…",
        "fetchFailed": "更新できません。以前の一覧を保持しました",
        "fetchUpdated": "{count} 件のモデルを更新",
        "fetchRetry": "再取得"
    },
    "ko": {
        "fetchSaved": "설정 저장됨",
        "fetchBusy": "모델 가져오는 중…",
        "fetchFailed": "업데이트 실패. 이전 목록을 유지합니다.",
        "fetchUpdated": "모델 {count}개 업데이트",
        "fetchRetry": "다시 가져오기"
    },
    "fr": {
        "fetchSaved": "Configuration enregistrée",
        "fetchBusy": "Récupération des modèles…",
        "fetchFailed": "Échec de la mise à jour. Liste précédente conservée.",
        "fetchUpdated": "{count} modèles à jour",
        "fetchRetry": "Réessayer"
    },
    "de": {
        "fetchSaved": "Konfiguration gespeichert",
        "fetchBusy": "Modelle werden geladen…",
        "fetchFailed": "Aktualisierung fehlgeschlagen. Alte Liste beibehalten.",
        "fetchUpdated": "{count} Modelle aktualisiert",
        "fetchRetry": "Erneut abrufen"
    }
}).forEach(([lang,labels])=>Object.assign(translations[lang],labels));

    /** 读取翻译文案，缺失时回落英文，再回落 key 本身。 */
    function t(key) {
        return translations[currentLanguage]?.[key] || translations.en[key] || key;
    }

    /** Windows npm 全局安装 Claude CLI 的命令。 */
    const WINDOWS_CLI_INSTALL_COMMAND = 'npm install -g @anthropic-ai/claude-code --registry=https://registry.npmmirror.com/';

    /** 非 Windows 系统安装 Claude CLI 的命令；不带 -g，装到当前目录避免权限问题。 */
    const UNIX_CLI_INSTALL_COMMAND = 'npm install @anthropic-ai/claude-code --registry=https://registry.npmmirror.com/';

    /** 非 Windows npm 本地安装后 Claude CLI 可执行文件相对安装目录的路径片段。 */
    const UNIX_CLI_EXECUTABLE_SUFFIX = 'node_modules/@anthropic-ai/claude-code/bin/claude';

    /** 无法从宿主环境读取 APPDATA 时展示的 Windows APPDATA 示例路径。 */
    const FALLBACK_WINDOWS_APP_DATA_PATH = 'C:/Users/用户名/AppData/Roaming';

    /** Windows npm 全局安装后 Claude CLI 可执行文件相对 APPDATA 的路径片段。 */
    const WINDOWS_CLI_EXECUTABLE_SUFFIX = 'npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe';

    /** 使用命名值格式化翻译模板。 */
    function tf(key, values) {
        return t(key).replace(/\{(\w+)\}/g, (_, name) => values?.[name] ?? '');
    }

    /** 判断当前扩展宿主系统是否为 Windows。 */
    function isWindowsHost() {
        return state?.hostPlatform === 'win32';
    }

    /** 读取宿主进程 APPDATA 环境变量；读取不到时回落示例路径。 */
    function getWindowsAppDataPath() {
        return state?.windowsAppDataPath || FALLBACK_WINDOWS_APP_DATA_PATH;
    }

    /**
     * 拼接 Windows 路径并统一为单反斜杠内部格式。
     *
     * @param {...string} parts 路径片段。
     * @returns {string} 单反斜杠 Windows 路径。
     */
    function joinWindowsPath(...parts) {
        return parts
            .filter(Boolean)
            .map((part) => String(part).replace(/[\\/]+$/g, '').replace(/^[\\/]+/g, ''))
            .join('\\')
            .replace(/[\\/]+/g, '\\');
    }

    /** 获取 Windows Claude CLI 可执行文件路径，展示和复制时保持单反斜杠。 */
    function getWindowsCliExecutablePath() {
        return joinWindowsPath(getWindowsAppDataPath(), WINDOWS_CLI_EXECUTABLE_SUFFIX);
    }

    /**
     * 渲染 `~/.claude/settings.json` 改名提示与一键改名按钮。
     *
     * 该文件里的 model / env 会盖过扩展注入给 CLI 的配置，导致配置页选的模型不
     * 生效；文件不存在时不渲染，避免无意义的告警。
     */
    function renderClaudeSettingsHint() {
        if (!state?.claudeSettingsExists) return '';
        const settingsPath = state.claudeSettingsPath || '';
        return `
                            <div class="cli-install-windows" role="note">
                                <div class="cli-install-windows-row">
                                    <span data-i18n="claudeSettingsRenameHint">${t('claudeSettingsRenameHint')}</span>
                                    <code>${text(settingsPath)}</code>
                                    <button id="btn-rename-claude-settings" type="button" class="secondary" data-i18n="renameClaudeSettings">${text(t('renameClaudeSettings'))}</button>
                                </div>
                            </div>`;
    }

    /** 渲染非 Windows 系统的 Claude CLI npm 安装命令与可执行文件路径提示。 */
    function renderUnixCliInstallHint() {
        const copyIcon = '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M4 4.5A1.5 1.5 0 0 1 5.5 3H12a1 1 0 0 1 1 1v8.5A1.5 1.5 0 0 1 11.5 14h-6A1.5 1.5 0 0 1 4 12.5zM5.5 4a.5.5 0 0 0-.5.5v8a.5.5 0 0 0 .5.5h6a.5.5 0 0 0 .5-.5V4zM3 11H2.5A1.5 1.5 0 0 1 1 9.5v-6A1.5 1.5 0 0 1 2.5 2H9v1H2.5a.5.5 0 0 0-.5.5v6a.5.5 0 0 0 .5.5H3z"/></svg>';
        return `
                            <div class="cli-install-windows" role="note">
                                <div class="cli-install-windows-row">
                                    <span data-i18n="unixCliInstallHint">${t('unixCliInstallHint')}</span>
                                    <code>${text(UNIX_CLI_INSTALL_COMMAND)}</code>
                                    <button id="btn-copy-unix-cli-install" type="button" class="icon-copy-button" data-i18n-title="copyUnixCliInstall" data-i18n-aria-label="copyUnixCliInstall" title="${text(t('copyUnixCliInstall'))}">
                                        ${copyIcon}
                                    </button>
                                </div>
                                <div class="cli-install-windows-row">
                                    <span data-i18n="unixCliPathHint">${t('unixCliPathHint')}</span>
                                    <code>${text(UNIX_CLI_EXECUTABLE_SUFFIX)}</code>
                                    <button id="btn-copy-unix-cli-path" type="button" class="icon-copy-button" data-i18n-title="copyUnixCliPath" data-i18n-aria-label="copyUnixCliPath" title="${text(t('copyUnixCliPath'))}">
                                        ${copyIcon}
                                    </button>
                                </div>
                            </div>`;
    }

    /** 渲染仅 Windows 系统显示的 Claude CLI npm 安装命令与可执行文件路径提示。 */
    function renderWindowsCliInstallHint() {
        if (!isWindowsHost()) return renderUnixCliInstallHint();
        const executablePath = getWindowsCliExecutablePath();
        return `
                            <div class="cli-install-windows" role="note">
                                <div class="cli-install-windows-row">
                                    <span data-i18n="windowsCliInstallHint">${t('windowsCliInstallHint')}</span>
                                    <code>${text(WINDOWS_CLI_INSTALL_COMMAND)}</code>
                                    <button id="btn-copy-windows-cli-install" type="button" class="icon-copy-button" data-i18n-title="copyWindowsCliInstall" data-i18n-aria-label="copyWindowsCliInstall" title="${text(t('copyWindowsCliInstall'))}">
                                        <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M4 4.5A1.5 1.5 0 0 1 5.5 3H12a1 1 0 0 1 1 1v8.5A1.5 1.5 0 0 1 11.5 14h-6A1.5 1.5 0 0 1 4 12.5zM5.5 4a.5.5 0 0 0-.5.5v8a.5.5 0 0 0 .5.5h6a.5.5 0 0 0 .5-.5V4zM3 11H2.5A1.5 1.5 0 0 1 1 9.5v-6A1.5 1.5 0 0 1 2.5 2H9v1H2.5a.5.5 0 0 0-.5.5v6a.5.5 0 0 0 .5.5H3z"/></svg>
                                    </button>
                                </div>
                                <div class="cli-install-windows-row">
                                    <span data-i18n="windowsCliPathHint">${t('windowsCliPathHint')}</span>
                                    <code>${text(executablePath)}</code>
                                    <button id="btn-copy-windows-cli-path" type="button" class="icon-copy-button" data-i18n-title="copyWindowsCliPath" data-i18n-aria-label="copyWindowsCliPath" title="${text(t('copyWindowsCliPath'))}">
                                        <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M4 4.5A1.5 1.5 0 0 1 5.5 3H12a1 1 0 0 1 1 1v8.5A1.5 1.5 0 0 1 11.5 14h-6A1.5 1.5 0 0 1 4 12.5zM5.5 4a.5.5 0 0 0-.5.5v8a.5.5 0 0 0 .5.5h6a.5.5 0 0 0 .5-.5V4zM3 11H2.5A1.5 1.5 0 0 1 1 9.5v-6A1.5 1.5 0 0 1 2.5 2H9v1H2.5a.5.5 0 0 0-.5.5v6a.5.5 0 0 0 .5.5H3z"/></svg>
                                    </button>
                                </div>
                            </div>`;
    }

    /** 对当前 DOM 应用 i18n 文案。 */
    function applyI18n() {
        document.documentElement.lang = currentLanguage;
        document.querySelectorAll('[data-i18n]').forEach((el) => {
            el.textContent = t(el.dataset.i18n);
        });
        document.querySelectorAll('[data-i18n-title]').forEach((el) => {
            el.setAttribute('title', t(el.dataset.i18nTitle));
        });
        document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
            el.setAttribute('placeholder', t(el.dataset.i18nPlaceholder));
        });
        document.querySelectorAll('[data-i18n-aria-label]').forEach((el) => {
            el.setAttribute('aria-label', t(el.dataset.i18nAriaLabel));
        });
    }

    /** Escape config values used in HTML text or quoted attributes; preserve the original ID in the parsed DOM. */
    function text(value) {
        return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    /** 生成轻量随机 ID。 */
    function createId(prefix) {
        return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    }



    const cloud = !embedded && window.createCloudSettings?.({
        text, t, createId, translations, renderSectionHead, renderSwitch,
        post: message=>vscode.postMessage(message), language:()=>currentLanguage,
        enabled:()=>!!state && !providersOnly,
        openModal:()=>{ modalState={type:'cloud'}; render(); }, closeModal,
        editing:()=>modalState?.type==='cloud'
    });

    /** 渲染整个应用。 */
    function render() {
        const app = document.getElementById(embedded ? 'setup-providers' : 'app');
        if (!app) return;
        if (!state) {
            app.innerHTML = '<div class="app-shell"><div class="empty" data-i18n="loading">正在加载配置...</div></div>';
            applyI18n();
            return;
        }
        // A loaded banner must not be removed and re-decoded on every catalog or modal refresh.
        let shell = app.querySelector(':scope > main.app-shell');
        if (!shell) {
            app.innerHTML = '<main class="app-shell"><div class="config-content"></div></main><div class="config-modal-slot"></div>';
            shell = app.querySelector('main.app-shell');
        }
        const banner = shell.querySelector('#adBanner');
        if (providersOnly) banner?.remove();
        else if (!banner) shell.insertAdjacentHTML('afterbegin', renderAdBanner());
        shell.querySelector('.config-content').innerHTML = `
            ${providersOnly ? '' : renderHeader()}
            ${providersOnly ? '' : renderClaudeCard()}
            ${renderProvidersCard()}
            ${cloud && !providersOnly ? cloud.card() : ''}
        `;
        app.querySelector('.config-modal-slot').innerHTML = renderModal();
        shell.inert = !!modalState;
        bindEvents();
        if (cloud && !providersOnly) cloud.bind();
        applyI18n();
        renderCliUpdate();
        applyPendingAd();
    }

    /**
     * 顶部广告槽位 HTML。
     *
     * 槽位 DOM 始终渲染，初始隐藏；当扩展宿主推送 `ad` 消息且数据合法时，
     * {@link applyPendingAd} 会把图片/链接填进来并显示。这样可以在 render()
     * 重建 DOM 后立刻恢复广告显示，不需要重新请求接口。
     *
     * @returns 广告槽位 HTML 片段。
     */
    function renderAdBanner() {
        return `
            <a id="adBanner" class="ad-banner" style="display:none;" rel="noopener" target="_blank">
                <span class="ad-label" data-i18n="adLabel">AD</span>
                <img id="adBannerImg" class="ad-banner-img" alt="advertisement" />
            </a>
        `;
    }

    /**
     * 把 {@link pendingAd} 的内容写入当前 DOM 中的广告槽位。
     *
     * 设计要点：
     * - 没有数据时槽位保持 `display:none`，避免在设置页留出空白条；
     * - 图片 `onerror` 走 {@link hideAdBanner}，远端图片 404 / 阻断时不显示；
     * - 点击不直接走 `window.open`（webview CSP 默认禁止），改为 `post('openUrl')`
     *   让扩展宿主用 `vscode.env.openExternal` 处理，安全且能弹"在外部打开?"提示。
     */
    function applyPendingAd() {
        const banner = document.getElementById('adBanner');
        const img = document.getElementById('adBannerImg');
        if (!banner || !img) return;
        if (!pendingAd || !pendingAd.image || !pendingAd.url) {
            hideAdBanner();
            return;
        }
        const ad = pendingAd;
        img.onerror = () => hideAdBanner();
        img.onload = () => { banner.style.display = 'block'; };
        // 设置 src 之前先准备好 onload/onerror，避免缓存图片直接命中后未触发显示。
        if (img.getAttribute('src') !== ad.image) img.src = ad.image;
        // 兜底：3 秒后图片还没 onload 也不挡视图，强制按当前状态决定显示。
        // （onload/onerror 已经处理大多数情况，这里只是防止极少数浏览器实现差异。）
        banner.onclick = (event) => {
            event.preventDefault();
            post('openUrl', { url: ad.url });
        };
    }

    /** 把广告槽位重置为隐藏状态，清空图片避免下次切换闪烁。 */
    function hideAdBanner() {
        const banner = document.getElementById('adBanner');
        const img = document.getElementById('adBannerImg');
        if (banner) banner.style.display = 'none';
        if (img) img.removeAttribute('src');
    }

    /** 渲染精简页头：包含并行会话切换、品牌、语言与工具栏；嵌入引导不调用此方法。 */
    function renderHeader() {
        return `
            <section class="header">
                <div class="brand-row">
                    <span class="brand-mark" aria-hidden="true">
                        <svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 1.6 22 7v10L12 22.4 2 17V7z" opacity=".18"/><path fill="currentColor" d="M12 4.2 19.4 8.3v7.4L12 19.8 4.6 15.7V8.3zM12 1.6 22 7v10L12 22.4 2 17V7z" opacity=".45"/><path fill="currentColor" d="M10.9 8.4h2.2v5.3h3.2v2.1H7.7v-2.1h3.2z"/></svg>
                    </span>
                    <span class="brand-name">${BRAND_NAME}</span>
                    <span class="brand-tag" data-i18n="brandTag">企业版控制台</span>
                </div>
                <div class="header-main">
                    <div class="language-row">
                        <label for="language-select" data-i18n="languageLabel">语言</label>
                        <select id="language-select" class="language-select" data-i18n-aria-label="languageLabel">
                            <option value="auto" data-i18n="languageAuto">跟随 VS Code</option>
                            <option value="en" data-i18n="languageEnglish">English</option>
                            <option value="zh-cn" data-i18n="languageChinese">简体中文</option>
                            <option value="zh-tw" data-i18n="languageTraditionalChinese">繁體中文</option>
                            <option value="ko" data-i18n="languageKorean">한국어</option>
                            <option value="ja" data-i18n="languageJapanese">日本語</option>
                            <option value="fr" data-i18n="languageFrench">Français</option>
                            <option value="de" data-i18n="languageGerman">Deutsch</option>
                        </select>
                    </div>
                </div>
                <div class="toolbar toolbar-actions">
                    <button id="btn-remote-workspace" type="button" class="toolbar-btn" data-i18n="remoteWorkspace">Remote workspace</button>
                    <button id="btn-editor-chat" type="button" class="toolbar-btn toolbar-btn-accent" data-i18n-title="switchParallelSessionTitle" data-i18n-aria-label="switchParallelSession" title="Return to the independent chat without restarting the current session." aria-label="Switch to parallel session">
                        <svg class="toolbar-btn-icon" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M2 2h12a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm0 1v10h5V3zm6 0v10h6V3z"/></svg>
                        <span class="toolbar-btn-label" data-i18n="switchParallelSession">Switch to parallel session</span>
                    </button>
                    <button id="btn-import" class="toolbar-btn" data-i18n-title="import" title="导入">
                        <svg class="toolbar-btn-icon" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 1.5a.5.5 0 0 1 .5.5v7.293l2.146-2.147a.5.5 0 0 1 .708.708l-3 3a.5.5 0 0 1-.708 0l-3-3a.5.5 0 1 1 .708-.708L7.5 9.293V2a.5.5 0 0 1 .5-.5zM2.5 11a.5.5 0 0 1 .5.5V13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1.5a.5.5 0 0 1 1 0V13a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-1.5a.5.5 0 0 1 .5-.5z"/></svg>
                        <span class="toolbar-btn-label" data-i18n="import">导入</span>
                    </button>
                    <button id="btn-export" class="toolbar-btn" data-i18n-title="export" title="导出">
                        <svg class="toolbar-btn-icon" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 14.5a.5.5 0 0 1-.5-.5V6.707L5.354 8.854a.5.5 0 1 1-.708-.708l3-3a.5.5 0 0 1 .708 0l3 3a.5.5 0 0 1-.708.708L8.5 6.707V14a.5.5 0 0 1-.5.5zM2.5 11a.5.5 0 0 1 .5.5V13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1.5a.5.5 0 0 1 1 0V13a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-1.5a.5.5 0 0 1 .5-.5z"/></svg>
                        <span class="toolbar-btn-label" data-i18n="export">导出</span>
                    </button>
                    <span class="toolbar-divider" aria-hidden="true"></span>
                    <button id="btn-open-global-shared" class="toolbar-btn toolbar-btn-accent" data-i18n-title="globalPromptTask" title="全局提示词">
                        <svg class="toolbar-btn-icon" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zM2 8a6 6 0 0 1 1.05-3.39c.32.43.86 1.05 1.62 1.5.16.1.27.27.27.46v1.07c0 .27.11.53.3.72l1.4 1.4a.5.5 0 0 1 .15.35V12a.5.5 0 0 0 .85.35l.9-.9a.5.5 0 0 0 .15-.36V9.5a.5.5 0 0 1 .5-.5h1.2a.5.5 0 0 0 .35-.85L9.5 7.5h1.2a.5.5 0 0 0 .35-.15l1.05-1.05A6 6 0 0 1 14 8a6 6 0 1 1-12 0z"/></svg>
                        <span class="toolbar-btn-label" data-i18n="globalPromptTask">全局提示词</span>
                    </button>
                    <button id="btn-open-workspace-shared" class="toolbar-btn toolbar-btn-accent" data-i18n-title="workspacePrompt" title="工作区提示词">
                        <svg class="toolbar-btn-icon" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M14.5 3h-5.79L7.6 1.89A1.5 1.5 0 0 0 6.54 1.5H1.5A1.5 1.5 0 0 0 0 3v10a1.5 1.5 0 0 0 1.5 1.5h13A1.5 1.5 0 0 0 16 13V4.5A1.5 1.5 0 0 0 14.5 3zM1.5 2.5h5.04a.5.5 0 0 1 .35.15L8.1 3.85a.5.5 0 0 0 .35.15h6.05a.5.5 0 0 1 .5.5V6H1V3a.5.5 0 0 1 .5-.5zM14.5 13.5h-13A.5.5 0 0 1 1 13V7h14v6a.5.5 0 0 1-.5.5z"/></svg>
                        <span class="toolbar-btn-label" data-i18n="workspacePrompt">工作区提示词</span>
                    </button>
                </div>
            </section>
        `;
    }

    /** 当前版本卡片的七语言文案，检查更新仍沿用原有 setupAction 消息。 */
    const setupLabels = {
        en: ['Current version', 'Check for updates'],
        'zh-cn': ['当前版本', '检查更新'],
        'zh-tw': ['目前版本', '檢查更新'],
        ja: ['現在のバージョン', '更新を確認'],
        ko: ['현재 버전', '업데이트 확인'],
        fr: ['Version actuelle', 'Vérifier les mises à jour'],
        de: ['Aktuelle Version', 'Nach Updates suchen']
    };
    /** 品牌名保持固定大小写，不进入翻译，避免各语言把它改写成普通词组。 */
    const BRAND_NAME = 'Claude Code Config Helper';

    /**
     * 渲染提供商分区标题及右侧操作，不再展示冗长说明。
     * @param {string} titleKey 标题文案键。
     * @param {string} eyebrowKey 分区标签文案键。
     * @param {string} iconPath 徽标内 SVG path。
     * @param {string} action 原有操作按钮的 HTML，事件绑定保持不变。
     * @returns {string} 标题行 HTML。
     */
    function renderSectionHead(titleKey, eyebrowKey, iconPath, action) {
        return `
                <div class="section-head providers-heading">
                    <span class="section-icon" aria-hidden="true">
                        <svg viewBox="0 0 16 16"><path fill="currentColor" d="${iconPath}"/></svg>
                    </span>
                    <div class="section-head-text">
                        <span class="section-eyebrow" data-i18n="${eyebrowKey}">${text(t(eyebrowKey))}</span>
                        <h2 data-i18n="${titleKey}">${text(t(titleKey))}</h2>
                    </div>
                    ${action}
                </div>`;
    }

    /** 分区徽标图标：终端、以及堆叠的模型提供商。 */
    const SECTION_ICON_CLI = 'M2 2.5A1.5 1.5 0 0 1 3.5 1h9A1.5 1.5 0 0 1 14 2.5v11A1.5 1.5 0 0 1 12.5 15h-9A1.5 1.5 0 0 1 2 13.5zM3.5 2a.5.5 0 0 0-.5.5v11a.5.5 0 0 0 .5.5h9a.5.5 0 0 0 .5-.5v-11a.5.5 0 0 0-.5-.5zM5 4.6l2.6 2.4L5 9.4l.7.7 3.3-3.1L5.7 3.9zM8.3 11h3v1h-3z';
    const SECTION_ICON_PROVIDERS = 'M1.5 2A1.5 1.5 0 0 1 3 .5h10A1.5 1.5 0 0 1 14.5 2v2A1.5 1.5 0 0 1 13 5.5H3A1.5 1.5 0 0 1 1.5 4zM1.5 7A1.5 1.5 0 0 1 3 5.5h10A1.5 1.5 0 0 1 14.5 7v2a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 9zM1.5 12a1.5 1.5 0 0 1 1.5-1.5h10A1.5 1.5 0 0 1 14.5 12v2a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 14z';

    /** 渲染精简 CLI 卡片，仅显示当前版本并保留原有检查更新事件。 */
    function renderClaudeCard() {
        const labels = setupLabels[currentLanguage] || setupLabels.en;
        return `<section class="card claude-card cli-version-card">
            <div class="cli-version-info">
                <h2>Claude CLI</h2>
                <div class="cli-version-line">
                    <span>${text(labels[0])}</span>
                    <strong data-role="cli-version">${text(state.setup?.cli?.version || '—')}</strong>
                </div>
            </div>
            <button type="button" data-setup="update">${text(labels[1])}</button>
            <p class="cli-update-status" data-role="cli-update-status" role="status" hidden></p>
        </section>`;
    }

    /** 原位更新版本卡片；不重建设置表单、供应商列表或当前弹窗。 */
    function renderCliUpdate() {
        const labels = {
            en: ['Checking…', 'Waiting for update confirmation…', 'Downloading…', 'Verifying and installing…', 'Restarting active sessions…', 'CLI updated', 'Update cancelled', 'Could not check or update CLI', 'Already up to date'],
            'zh-cn': ['正在检查…', '等待确认更新…', '正在下载…', '正在校验和安装…', '正在重启活动会话…', 'CLI 更新完成', '已取消更新', 'CLI 检查或更新失败', '已是最新版本'],
            'zh-tw': ['正在檢查…', '等待確認更新…', '正在下載…', '正在校驗與安裝…', '正在重新啟動活動會話…', 'CLI 更新完成', '已取消更新', 'CLI 檢查或更新失敗', '已是最新版本'],
            ja: ['確認中…', '更新の確認待ち…', 'ダウンロード中…', '検証とインストール中…', 'セッションを再起動中…', 'CLI 更新完了', '更新キャンセル', 'CLI の確認または更新に失敗', '最新バージョンです'],
            ko: ['확인 중…', '업데이트 확인 대기 중…', '다운로드 중…', '검증 및 설치 중…', '세션 재시작 중…', 'CLI 업데이트 완료', '업데이트 취소', 'CLI 확인 또는 업데이트 실패', '최신 버전입니다'],
            fr: ['Vérification…', 'Confirmation de mise à jour en attente…', 'Téléchargement…', 'Vérification et installation…', 'Redémarrage des sessions…', 'CLI mis à jour', 'Mise à jour annulée', 'Échec de vérification ou de mise à jour', 'Déjà à jour'],
            de: ['Wird geprüft…', 'Warte auf Update-Bestätigung…', 'Download läuft…', 'Prüfung und Installation…', 'Sitzungen werden neu gestartet…', 'CLI aktualisiert', 'Update abgebrochen', 'CLI-Prüfung oder Update fehlgeschlagen', 'Bereits aktuell']
        };
        const localized = labels[currentLanguage] || labels.en;
        const button = document.querySelector('[data-setup="update"]');
        if (!button) return;
        button.disabled = cliUpdateState.busy === true;
        button.textContent = cliUpdateState.busy ? localized[0] : (setupLabels[currentLanguage] || setupLabels.en)[1];
        const version = document.querySelector('[data-role="cli-version"]');
        if (version && cliUpdateState.version) version.textContent = cliUpdateState.version;
        const status = document.querySelector('[data-role="cli-update-status"]');
        if (!status) return;
        const progress = cliUpdateState.progress;
        status.hidden = !progress;
        if (!progress) { status.textContent = ''; return; }
        const phases = { checking: 0, confirming: 1, downloading: 2, verifying: 3, switching: 4, complete: 5, cancelled: 6, error: 7, current: 8 };
        let caption = localized[phases[progress.phase] ?? 0];
        if (progress.version) caption += ` · ${progress.version}`;
        if (progress.phase === 'downloading') {
            const size = bytes => `${((bytes || 0) / 1048576).toFixed(1)} MB`;
            caption += ` · ${size(progress.bytes)}${progress.total ? ` / ${size(progress.total)}` : ''}`;
        }
        if (progress.error) caption += `: ${progress.error}`;
        status.textContent = caption; status.dataset.phase = progress.phase;
    }

    /** 渲染提供商管理卡片，新增按钮置于标题右侧，保留原有事件和模型操作。 */
    function renderProvidersCard() {
        return `
            <section class="card providers-card">
                ${renderSectionHead('providerManagement', 'sectionProvidersEyebrow', SECTION_ICON_PROVIDERS, '<button id="btn-new-provider" data-i18n="newProvider">+ 新建提供商</button>')}
                <div class="provider-count providers-total">
                    <span class="provider-count-value">${state.providers.length}</span>
                    <span data-i18n="providerCountLabel">个提供商</span>
                </div>
                <div class="provider-list">
                    ${state.providers.length === 0 ? `<div class="empty" data-i18n="noProviders">${t('noProviders')}</div>` : state.providers.map(renderProvider).join('')}
                </div>
            </section>
        `;
    }

    /**
     * 显示宿主保存的密钥脱敏值；旧配置、短密钥或非法展示值回退至原有状态文案。
     * @param {object} provider 不含完整密钥的提供商快照。
     * @returns {string} 已脱敏的展示值或本地化状态。
     */
    function providerKeyLabel(provider) {
        if (!provider.hasApiKey) return t('unsavedApiKey');
        const masked = provider.maskedApiKey;
        return typeof masked === 'string' && /^\*[^\s<>"'&]{4}$/u.test(masked) ? masked : t('savedApiKey');
    }

    /** 渲染单个提供商卡片，密钥仅展示宿主提供的脱敏值。 */
    function renderProvider(provider) {
        const last = providerFetch.get(provider.id);
        const status = last?.revision === provider.updatedAt && provider.enabled && provider.autoFetchModels ? last : null;
        const fetching = status?.phase === 'loading';
        const note = !status ? '' : (status.saved ? t('fetchSaved') + ' · ' : '') + (fetching ? t('fetchBusy') : status.phase === 'failed' ? t('fetchFailed') + (status.detail ? ' · ' + status.detail : '') : tf('fetchUpdated',{count:String(status.count)}) + ' · ' + new Date(status.at).toLocaleTimeString(currentLanguage));
        return `
            <article class="provider-card" data-provider-id="${text(provider.id)}">
                <div class="provider-head">
                    <div>
                        <div class="title-with-switch">
                            <h3>${text(provider.name)}</h3>
                            ${renderSwitch('js-provider-enabled', provider.enabled, t('enableProvider'))}
                        </div>
                        <div class="provider-meta">${text(provider.baseUrl || t('baseUrlNotConfigured'))} · ${text(provider.apiType)} · ${text(providerKeyLabel(provider))}</div>
                        <div class="provider-meta" role="status">${text(note)}</div>
                    </div>
                    <div class="card-actions">
                        <button class="secondary js-edit-provider">${t('edit')}</button>
                        <button class="secondary js-toggle-models">${expandedProviderIds.has(provider.id) ? t('hideModels') : tf('viewModels', { count: String((provider.models || []).length) })}</button>
                        <button class="secondary ${provider.autoFetchModels ? 'js-fetch-models' : 'js-add-model'}" ${fetching ? 'disabled' : ''}>${provider.autoFetchModels ? t(status?.phase === 'failed' ? 'fetchRetry' : 'fetchModels') : t('addModel')}</button>
                        <button class="danger js-delete-provider">${t('delete')}</button>
                    </div>
                </div>
                ${renderModels(provider)}
            </article>
        `;
    }

    /** Render every manageable model by natural ID order without changing its saved order or hiding disabled rows. */
    function renderModels(provider) {
        if (!expandedProviderIds.has(provider.id)) {
            return '';
        }
        if (!provider.models || provider.models.length === 0) {
            return `<div class="empty">${t('noModels')}</div>`;
        }
        const collator = new Intl.Collator(currentLanguage, { numeric: true, sensitivity: 'base' });
        const rows = [...provider.models].sort((a, b) => collator.compare(a.modelId, b.modelId)
            || (a.modelId < b.modelId ? -1 : a.modelId > b.modelId ? 1 : 0));
        return `
            <table class="model-table">
                <thead><tr><th>${t('modelId')}</th><th>${t('enableModel')}</th><th>${t('operation')}</th></tr></thead>
                <tbody>
                    ${rows.map((model) => `
                        <tr data-model-id="${text(model.modelId)}">
                            <td>${text(model.modelId)}${model.displayName && model.displayName !== model.modelId ? `<small class="model-alias">${text(model.displayName)}</small>` : ''}</td>
                            <td>${renderSwitch('js-model-enabled', model.enabled !== false, t('enableModel'))}</td>
                            <td class="row-actions">
                                <button class="secondary js-edit-model">${t('edit')}</button>
                                <button class="danger js-delete-model">${t('delete')}</button>
                            </td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>
        `;
    }

    /** 渲染参考扩展风格的开关。 */
    function renderSwitch(className, checked, title) {
        return `
            <label class="switch" title="${text(title)}">
                <input class="${className}" type="checkbox" ${checked ? 'checked' : ''} />
                <span class="switch-slider"></span>
            </label>
        `;
    }

    /** 渲染编辑模态框。 */
    function renderModal() {
        if (!modalState) return '';
        if (modalState.type === 'cloud') return cloud.modal();
        if (modalState.type === 'deleteProvider') return renderProviderRemoval();
        if (modalState.type === 'provider') return renderProviderModal();
        return renderModelModal();
    }

    /** 渲染提供商编辑模态框。 */
    function renderProviderModal() {
        const provider = modalState.provider || createDefaultProvider();
        return `
            <div class="modal-backdrop">
                <form class="modal" role="dialog" aria-modal="true" aria-labelledby="provider-editor-title">
                    <h2 id="provider-editor-title">${modalState.provider ? t('editProvider') : t('newProviderModal')}</h2>
                    <div class="grid">
                        <div class="field"><label for="provider-name">${t('providerName')}</label><input id="provider-name" value="${text(provider.name)}" /></div>
                        <div class="field full"><label for="provider-base-url">BaseURL</label><input type="url" id="provider-base-url" value="${text(provider.baseUrl)}" /></div>
                        <div class="field full"><label for="provider-api-key">${t('apiKeyKeepSaved')}</label><input id="provider-api-key" type="password" placeholder="${provider.hasApiKey ? t('apiKeySavedPlaceholder') : t('apiKeyPlaceholder')}" /></div>
                        <div class="field"><label for="provider-api-type">${t('apiType')}</label><select id="provider-api-type">
                            ${[['openai-compatible', 'Chat Completions'], ['anthropic', 'Messages'], ['v1-response', 'Responses']].map(([value, label]) => `<option value="${value}" ${provider.apiType === value ? 'selected' : ''}>${label} (${value})</option>`).join('')}
                        </select></div>
                        <div class="field"><label for="provider-auth-mode">${t('authMode')}</label><select id="provider-auth-mode">
                            ${['api_key', 'auth_token', 'none'].map((item) => `<option value="${item}" ${provider.authMode === item ? 'selected' : ''}>${item}</option>`).join('')}
                        </select></div>
                        ${cloud && !providersOnly ? cloud.policy(provider) : ''}
                        <div class="checkbox-row"><input id="provider-enabled" type="checkbox" ${provider.enabled ? 'checked' : ''} /><label for="provider-enabled">${t('enabled')}</label></div>
                        <div class="checkbox-row"><input id="provider-autofetch" type="checkbox" ${provider.autoFetchModels ? 'checked' : ''} /><label for="provider-autofetch">${t('autoFetchModels')}</label></div>
                    </div>
                    <div class="modal-footer">
                        <button id="btn-cancel-modal" type="button" class="secondary">${t('cancel')}</button>
                        <button id="btn-save-provider" type="submit">${t('save')}</button>
                    </div>
                </form>
            </div>
        `;
    }

    /** 返回当前模型弹窗对应的提供商；状态无效时返回 null。 */
    function getModalModelProvider() {
        return modalState?.providerId ? findProvider(modalState.providerId) : null;
    }

    /**
     * 同步显式缓存与原缓存模式控件状态。
     *
     * Anthropic 仅禁用复选框并保留值；其它协议开启显式缓存后禁用原 cacheMode，
     * 防止两个策略同时声称生效，关闭时恢复。
     */
    function syncExplicitCacheControls() {
        const provider = getModalModelProvider();
        const explicitInput = document.getElementById('model-explicit-cache');
        const cacheModeSelect = document.getElementById('model-cache-mode');
        const hint = document.getElementById('model-explicit-cache-hint');
        if (!provider || !explicitInput || !cacheModeSelect || !hint) return;
        const unsupported = provider.apiType === 'anthropic';
        explicitInput.disabled = unsupported;
        cacheModeSelect.disabled = !unsupported && explicitInput.checked;
        hint.textContent = t(unsupported
            ? 'explicitCacheUnsupported'
            : explicitInput.checked ? 'explicitCacheOverridesMode' : 'explicitCacheHelp');
    }

    /** 渲染模型编辑模态框。 */
    function renderModelModal() {
        const model = modalState.model || createDefaultModel();
        return `
            <div class="modal-backdrop">
                <form class="modal" role="dialog" aria-modal="true" aria-labelledby="model-editor-title">
                    <h2 id="model-editor-title">${modalState.model ? t('editModel') : t('addModel')}</h2>
                    <div class="grid">
                        <div class="field"><label for="model-id">${t('modelId')}</label><input id="model-id" required value="${text(model.modelId)}" ${modalState.model ? 'disabled' : ''} /></div>
                        <div class="field"><label for="model-display">${t('displayName')}</label><input id="model-display" value="${text(model.displayName)}" /></div>
                        <div class="field"><label for="model-context">${t('contextLength')}</label><input id="model-context" type="number" min="0" value="${text(model.contextLength || 0)}" /></div>
                        <div class="field"><label for="model-max">${t('maxOutputTokens')}</label><input id="model-max" type="number" min="0" value="${text(model.maxTokens || 0)}" /></div>
                        <div class="field"><label for="model-temperature">Temperature</label><input id="model-temperature" type="number" min="0" max="2" step="any" value="${text(model.temperature ?? 1)}" /></div>
                        <div class="field"><label for="model-top-p">Top P</label><input id="model-top-p" type="number" min="0" max="1" step="any" value="${text(model.topP ?? 1)}" /></div>
                        <div class="field full"><label for="model-sampling-mode">${t('samplingMode')}</label><select id="model-sampling-mode">
                            ${[
                                ['both', 'Both (temperature + top_p)'],
                                ['temperature', 'Temperature only'],
                                ['top_p', 'Top P only'],
                                ['none', 'None (do not pass)']
                            ].map(([value, label]) => `<option value="${value}" ${model.samplingMode === value ? 'selected' : ''}>${label}</option>`).join('')}
                        </select></div>
                        <div class="checkbox-row"><input id="model-enabled" type="checkbox" ${model.enabled !== false ? 'checked' : ''} /><label for="model-enabled">${t('enableModel')}</label></div>
                        <div class="checkbox-row"><input id="model-user-selectable" type="checkbox" ${model.isUserSelectable !== false ? 'checked' : ''} /><label for="model-user-selectable">${t('showInModelDropdown')}</label></div>
                        <div class="checkbox-row"><input id="model-vision" type="checkbox" ${model.vision ? 'checked' : ''} /><label for="model-vision">${t('vision')}</label></div>
                        <div class="checkbox-row"><input id="model-tool" type="checkbox" ${model.toolCalling !== false ? 'checked' : ''} /><label for="model-tool">${t('toolCalling')}</label></div>
                        <div class="field full"><label for="model-cache-mode">${t('cacheMode')}</label><select id="model-cache-mode">
                            ${[
                                ['auto', t('cacheModeAuto')],
                                ['passthrough', t('cacheModePassthrough')],
                                ['off', t('cacheModeOff')]
                            ].map(([value, label]) => `<option value="${value}" ${(model.cacheMode || 'auto') === value ? 'selected' : ''}>${text(label)}</option>`).join('')}
                        </select></div>
                        <div class="checkbox-row checkbox-row-full explicit-cache-row">
                            <input id="model-explicit-cache" type="checkbox" ${model.explicitCache === true ? 'checked' : ''} />
                            <label for="model-explicit-cache">${t('explicitCacheLabel')}</label>
                            <span id="model-explicit-cache-hint" class="explicit-cache-hint" role="note"></span>
                        </div>
                        <div class="field full"><label for="model-reasoning-mode">${t('reasoningMode')}</label><select id="model-reasoning-mode">
                            ${[
                                ['passthrough', t('reasoningModePassthrough')],
                                ['off', t('reasoningModeOff')]
                            ].map(([value, label]) => `<option value="${value}" ${(model.reasoningMode || 'passthrough') === value ? 'selected' : ''}>${text(label)}</option>`).join('')}
                        </select></div>
                    </div>
                    <div class="modal-footer">
                        <button id="btn-cancel-modal" type="button" class="secondary">${t('cancel')}</button>
                        <button id="btn-save-model" type="submit">${t('save')}</button>
                    </div>
                </form>
            </div>
        `;
    }

    /** 绑定设置页操作；并行会话按钮复用现有消息，不在前端保存配置或重建会话。 */
    function bindEvents() {
        byId('btn-import', (el) => el.addEventListener('click', () => post('importConfig')));
        byId('btn-export', (el) => el.addEventListener('click', () => post('exportConfig')));
        byId('btn-open-global-shared', (el) => el.addEventListener('click', () => post('openGlobalSharedSettings')));
        byId('btn-open-workspace-shared', (el) => el.addEventListener('click', () => post('openWorkspaceSharedSettings')));
        byId('btn-open-settings', (el) => el.addEventListener('click', () => post('openSettingsJson')));
        byId('language-select', (el) => {
            el.value = configuredLanguage;
            el.addEventListener('change', () => {
                configuredLanguage = el.value || 'auto';
                post('updateUiLanguage', configuredLanguage);
            });
        });
        byId('btn-remote-workspace', (el) => el.addEventListener('click', () => post('openRemoteWorkspace')));
        byId('btn-editor-chat', (el) => el.addEventListener('click', () => post('openEditorSession')));
        byId('btn-editor-history', (el) => el.addEventListener('click', () => post('openEditorHistory')));
        document.querySelectorAll('[data-setup]').forEach(button => button.addEventListener('click', () => vscode.postMessage({ type: 'setupAction', action: button.dataset.setup })));
        byId('btn-select-chat-cli', (el) => el.addEventListener('click', () => post('selectChatCliPath')));
        byId('btn-copy-cli-install-query', (el) => el.addEventListener('click', copyCliInstallQuery));
        byId('btn-copy-windows-cli-install', (el) => el.addEventListener('click', copyWindowsCliInstallCommand));
        byId('btn-copy-windows-cli-path', (el) => el.addEventListener('click', copyWindowsCliExecutablePath));
        byId('btn-copy-unix-cli-install', (el) => el.addEventListener('click', copyUnixCliInstallCommand));
        byId('btn-copy-unix-cli-path', (el) => el.addEventListener('click', copyUnixCliExecutablePath));
        byId('btn-rename-claude-settings', (el) => el.addEventListener('click', requestRenameClaudeSettings));
        byId('btn-new-provider', (el) => el.addEventListener('click', () => openProviderModal()));
        byId('btn-cancel-modal', (el) => el.addEventListener('click', closeModal));
        byId('provider-api-type', (el) => el.addEventListener('change', () => {
            // Apply the protocol default only on an explicit protocol change. Opening the editor preserves saved overrides.
            document.getElementById('provider-auth-mode').value = defaultAuthMode(el.value);
        }));
        byId('btn-save-provider', el => bindEditorForm(el, saveProviderFromModal));
        byId('btn-confirm-removal', el => {
            el.addEventListener('click', () => {
                const {providerId, expectedRevision} = modalState;
                submitModal('deleteProvider', {providerId, expectedRevision});
            });
            el.closest('.modal').addEventListener('keydown', event => {
                if (event.key === 'Escape' && !modalState?.submissionId) { event.preventDefault(); closeModal(); }
            });
        });
        byId('btn-save-model', el => bindEditorForm(el, saveModelFromModal));
        byId('model-explicit-cache', (el) => {
            el.addEventListener('change', syncExplicitCacheControls);
            syncExplicitCacheControls();
        });

        document.querySelectorAll('.provider-card').forEach((card) => {
            const providerId = card.getAttribute('data-provider-id');
            card.querySelector('.js-provider-enabled')?.addEventListener('change', e => post('setProviderEnabled', {providerId, enabled:e.currentTarget.checked}));
            card.querySelector('.js-edit-provider')?.addEventListener('click', () => openProviderModal(findProvider(providerId)));
            card.querySelector('.js-toggle-models')?.addEventListener('click', () => toggleModels(providerId));
            card.querySelector('.js-add-model')?.addEventListener('click', () => openModelModal(providerId));
            card.querySelector('.js-fetch-models')?.addEventListener('click', () => fetchProviderModels(providerId));
            card.querySelector('.js-delete-provider')?.addEventListener('click', () => deleteProvider(providerId));
            card.querySelectorAll('tr[data-model-id]').forEach((row) => {
                const modelId = row.getAttribute('data-model-id');
                row.querySelector('.js-edit-model')?.addEventListener('click', () => openModelModal(providerId, findModel(providerId, modelId)));
                row.querySelector('.js-delete-model')?.addEventListener('click', () => deleteModel(providerId, modelId));
                row.querySelector('.js-model-enabled')?.addEventListener('change', e => post('setModelEnabled', {providerId, modelId, enabled:e.currentTarget.checked}));
            });
        });
    }

    /**
     * 复制 Claude CLI 安装路径查询文本。
     *
     * 用户可以把该问题直接粘贴到 AI 助手或搜索引擎中，快速了解 Claude CLI 的
     * 安装方式以及 macOS / Windows / Linux 下常见可执行文件路径。
     */
    function copyCliInstallQuery() {
        copyTextWithToast(t('cliInstallQuery'), 'cliInstallQueryCopied');
    }

    /** 复制 Windows Claude CLI npm 安装命令。 */
    function copyWindowsCliInstallCommand() {
        copyTextWithToast(WINDOWS_CLI_INSTALL_COMMAND, 'windowsCliInstallCopied');
    }

    /** 复制 Windows Claude CLI 可执行文件路径，路径中的反斜杠保持 Windows 单反斜杠格式。 */
    function copyWindowsCliExecutablePath() {
        copyTextWithToast(getWindowsCliExecutablePath(), 'windowsCliPathCopied');
    }

    /** 复制非 Windows Claude CLI npm 安装命令。 */
    function copyUnixCliInstallCommand() {
        copyTextWithToast(UNIX_CLI_INSTALL_COMMAND, 'unixCliInstallCopied');
    }

    /** 复制非 Windows Claude CLI 可执行文件相对路径。 */
    function copyUnixCliExecutablePath() {
        copyTextWithToast(UNIX_CLI_EXECUTABLE_SUFFIX, 'unixCliPathCopied');
    }

    /** 请求扩展宿主把 `~/.claude/settings.json` 改名备份，确认与重载由宿主侧处理。 */
    function requestRenameClaudeSettings() {
        vscode.postMessage({ type: 'renameClaudeSettings' });
    }

    /**
     * 复制指定文本并显示对应成功提示。
     *
     * @param {string} value 待复制文本。
     * @param {string} successKey 成功提示 i18n key。
     */
    function copyTextWithToast(value, successKey) {
        if (navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(value).then(
                () => showToast('success', t(successKey)),
                () => fallbackCopyText(value, successKey)
            );
            return;
        }
        fallbackCopyText(value, successKey);
    }

    /**
     * 使用临时 textarea 复制文本，作为 Clipboard API 不可用时的回退方案。
     *
     * @param {string} value 待复制文本。
     * @param {string} successKey 成功提示 i18n key。
     */
    function fallbackCopyText(value, successKey) {
        const textarea = document.createElement('textarea');
        textarea.value = value;
        textarea.setAttribute('readonly', 'readonly');
        textarea.style.position = 'fixed';
        textarea.style.left = '-9999px';
        document.body.appendChild(textarea);
        textarea.select();
        try {
            document.execCommand('copy');
            showToast('success', t(successKey));
        } finally {
            textarea.remove();
        }
    }

    /** 按 ID 查找元素并执行回调。 */
    function byId(id, fn) {
        const el = document.getElementById(id);
        if (el) fn(el);
    }

    /** 打开提供商模态框。 */
    function openProviderModal(provider) {
        modalState = { type: 'provider', provider: provider ? clone(provider) : null };
        render();
    }

    /** 打开模型模态框。 */
    function openModelModal(providerId, model) {
        modalState = { type: 'model', providerId, model: model ? clone(model) : null };
        render();
    }

    /** Bind a single native submit path for keyboard and pointer. Leave selection, IME and textarea keys to the browser. */
    function bindEditorForm(saveButton, save) {
        const form = saveButton.form;
        form.addEventListener('submit', event => {
            event.preventDefault();
            if (modalState && !modalState.submissionId) save();
        });
        form.addEventListener('keydown', event => {
            if (event.isComposing || event.keyCode === 229 || modalState?.submissionId) return;
            if (event.key === 'Escape') {
                event.preventDefault(); event.stopPropagation(); closeModal();
            } else if (event.key === 'Tab') {
                const fields = form.querySelectorAll('input:not(:disabled), select:not(:disabled), button:not(:disabled)');
                const first = fields[0], last = fields[fields.length - 1];
                if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
                else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
            }
        });
        form.querySelector('input:not(:disabled)')?.focus();
    }

    /** Find the original action after a list rebuild; never return focus to a same-named model on another provider. */
    function focusAfterEditor(editor) {
        if (editor.type === 'cloud') { cloud.restoreFocus(); return; }
        const id = editor.type === 'model' || editor.type === 'deleteProvider' ? editor.providerId : editor.provider?.id;
        const card = id && document.querySelector(`[data-provider-id="${CSS.escape(id)}"]`);
        const row = editor.model && card?.querySelector(`[data-model-id="${CSS.escape(editor.model.modelId)}"]`);
        const trigger = editor.type === 'model'
            ? row?.querySelector('.js-edit-model') || card?.querySelector(editor.model ? '.js-toggle-models' : '.js-add-model')
            : card?.querySelector(editor.type === 'deleteProvider' ? '.js-delete-provider' : '.js-edit-provider');
        (trigger || document.getElementById('btn-new-provider'))?.focus();
    }

    /** Close after cancellation or the matching save receipt; the wizard may now redraw its surrounding step. */
    function closeModal() {
        if (!modalState || modalState.submissionId) return;
        const editor = modalState;
        const keyInput = document.getElementById('provider-api-key');
        if (keyInput) keyInput.value = '';
        modalState = null;
        render();
        if (embedded) window.dispatchEvent(new Event('setup/providerEditorClosed'));
        focusAfterEditor(editor);
    }

    /** Freeze only the submitted form until its matching persistence receipt, without rerendering its draft. */
    function submitModal(type, payload) {
        if (!modalState || modalState.submissionId) return;
        modalState.submissionId = createId('save');
        const modal = document.getElementById('btn-cancel-modal').closest('.modal-backdrop');
        modal.inert = true;
        modal.setAttribute('aria-busy', 'true');
        vscode.postMessage({type, payload, submissionId:modalState.submissionId});
    }

    /** 从模态框保存提供商。 */
    function saveProviderFromModal() {
        if (modalState?.type !== 'provider' || modalState.submissionId) return;
        const existing = modalState.provider;
        const id = existing?.id || createId('provider');
        const provider = createDefaultProvider(id);
        provider.name = document.getElementById('provider-name').value.trim() || id;
        provider.baseUrl = document.getElementById('provider-base-url').value.trim();
        provider.apiType = document.getElementById('provider-api-type').value;
        provider.authMode = document.getElementById('provider-auth-mode').value;
        provider.enabled = document.getElementById('provider-enabled').checked;
        provider.autoFetchModels = document.getElementById('provider-autofetch').checked;
        provider.updatedAt = Date.now();
        const apiKey = document.getElementById('provider-api-key').value.trim();
        if (provider.enabled && provider.autoFetchModels) expandedProviderIds.add(id);
        const transport = document.getElementById('provider-image-transport');
        if (transport && !providersOnly && !embedded) provider.imageTransport = transport.value;
        const original = existing && Object.fromEntries(['name','baseUrl','apiType','authMode','enabled','autoFetchModels'].map(key => [key, existing[key]]));
        if (original && provider.imageTransport) original.imageTransport = existing.imageTransport || 'workspace';
        submitModal('saveProvider', { provider, original, ...(apiKey ? { apiKey } : {}) });
    }

    /** 从模态框保存模型。 */
    function saveModelFromModal() {
        if (modalState?.type !== 'model' || modalState.submissionId) return;
        const provider = findProvider(modalState.providerId);
        if (!provider) return showToast('error', t('providerNotFound'));
        const modelId = document.getElementById('model-id').value.trim();
        if (!modelId) return showToast('error', t('modelIdRequired'));
        const original = modalState.model;
        const model = original ? clone(original) : createDefaultModel(modelId);
        model.displayName = document.getElementById('model-display').value.trim() || modelId;
        model.contextLength = Number(document.getElementById('model-context').value || 0);
        model.maxTokens = Number(document.getElementById('model-max').value || 0);
        model.temperature = Number(document.getElementById('model-temperature').value || 1);
        model.topP = Number(document.getElementById('model-top-p').value || 1);
        model.samplingMode = document.getElementById('model-sampling-mode').value;
        model.isUserSelectable = document.getElementById('model-user-selectable').checked;
        model.enabled = document.getElementById('model-enabled').checked;
        model.vision = document.getElementById('model-vision').checked;
        model.toolCalling = document.getElementById('model-tool').checked;
        model.cacheMode = document.getElementById('model-cache-mode').value || 'auto';
        const explicitCacheInput = document.getElementById('model-explicit-cache');
        // Anthropic 中控件只读：保存时保留已存值，避免一次无关编辑把配置清掉。
        model.explicitCache = provider.apiType === 'anthropic'
            ? modalState.model?.explicitCache === true
            : explicitCacheInput.checked;
        model.reasoningMode = document.getElementById('model-reasoning-mode').value || 'passthrough';
        submitModal('saveModel', {providerId:provider.id, model, create:!original, original});
    }


    /** 展开或隐藏某个提供商的模型列表。 */
    function toggleModels(providerId) {
        if (!providerId) return;
        if (expandedProviderIds.has(providerId)) {
            expandedProviderIds.delete(providerId);
        } else {
            expandedProviderIds.add(providerId);
        }
        render();
    }

    /** 触发扩展宿主用已保存密钥拉取模型列表。 */
    function fetchProviderModels(providerId) {
        if (!providerId) return;
        expandedProviderIds.add(providerId);
        post('fetchProviderModels', { providerId });
    }

    /** Render only the reviewed provider name and model IDs. Never include its URL, headers or key. */
    function renderProviderRemoval() {
        const {name, models} = modalState;
        const impact = ({en:'Models and saved key to be removed', 'zh-cn':'将删除下列模型及此提供商的已存密钥', 'zh-tw':'將刪除下列模型及此供應商的已存金鑰', ja:'削除されるモデルと保存済みキー', ko:'삭제할 모델 및 저장된 키', fr:'Modèles et clé enregistrée à supprimer', de:'Zu löschende Modelle und gespeicherter Schlüssel'})[currentLanguage] || 'Models and saved key to be removed';
        return `<div class="modal-backdrop"><section class="modal provider-removal" role="alertdialog" aria-modal="true" aria-labelledby="removal-title" aria-describedby="removal-impact">
            <h2 id="removal-title">${t('confirmDeleteProvider')}</h2><strong>${text(name)}</strong>
            <p id="removal-impact">${text(impact)} (${models.length})</p>
            ${models.length ? `<ul>${models.map(id => `<li>${text(id)}</li>`).join('')}</ul>` : ''}
            <div class="modal-footer"><button id="btn-cancel-modal" type="button" class="secondary">${t('cancel')}</button><button id="btn-confirm-removal" class="danger">${t('delete')}</button></div>
        </section></div>`;
    }

    /** Open the review dialog without posting a mutation or copying any credentials. */
    function deleteProvider(providerId) {
        const p = findProvider(providerId);
        if (!p) return;
        modalState = {type:'deleteProvider', providerId, name:p.name, models:p.models.map(m=>m.modelId), expectedRevision:p.updatedAt};
        render();
        document.getElementById('btn-cancel-modal').focus();
    }

    /** Remove just the addressed model; sibling edits are not part of the message. */
    function deleteModel(providerId, modelId) {
        post('deleteModel', {providerId, modelId});
    }

    /** 查找提供商。 */
    function findProvider(providerId) {
        return state.providers.find((item) => item.id === providerId);
    }

    /** 查找模型。 */
    function findModel(providerId, modelId) {
        return findProvider(providerId)?.models?.find((item) => item.modelId === modelId);
    }

    /** Choose the suggested credential header without changing an already saved explicit selection. */
    function defaultAuthMode(apiType) {
        return apiType === 'anthropic' ? 'api_key' : 'auth_token';
    }

    /** 创建默认提供商配置。 */
    function createDefaultProvider(id) {
        const now = Date.now();
        const apiType = 'openai-compatible';
        return {
            id: id || createId('provider'),
            name: '',
            baseUrl: '',
            apiType,
            models: [],
            enabled: true,
            autoFetchModels: true,
            createdAt: now,
            updatedAt: now,
            hasApiKey: false,
            authMode: defaultAuthMode(apiType),
            customHeaders: []
        };
    }

    /** 创建默认模型配置。 */
    function createDefaultModel(modelId) {
        return {
            modelId: modelId || '',
            displayName: modelId || '',
            contextLength: 0,
            maxTokens: 0,
            vision: false,
            toolCalling: true,
            temperature: 1,
            topP: 1,
            samplingMode: 'temperature',
            isUserSelectable: true,
            enabled: true,
            cacheMode: 'auto',
            explicitCache: false,
            reasoningMode: 'passthrough'
        };
    }

    /** 深拷贝简单 JSON 数据。 */
    function clone(value) {
        return JSON.parse(JSON.stringify(value));
    }

    /** 显示前端本地 toast。 */
    function showToast(level, message) {
        const old = document.querySelector('.toast');
        old?.remove();
        const el = document.createElement('div');
        el.className = `toast toast-${level}`;
        el.textContent = message;
        document.body.appendChild(el);
        setTimeout(() => el.remove(), 2600);
    }

    window.addEventListener('message', (event) => {
        const message = embedded ? event.data?.type === 'setup/providers' ? event.data.message : null : event.data;
        if (!message) return;
        if (message.type === 'cloudStorage/result') {
            if (cloud && !providersOnly) cloud.receive(message);
            return;
        }
        if (message.type === 'cli/update') {
            cliUpdateState = message.payload || { busy: false };
            renderCliUpdate();
        } else if (message.type === 'state') {
            const modeChanged = providersOnly !== (message.providersOnly === true);
            state = message.payload;
            providersOnly = message.providersOnly === true;
            if (modeChanged) {
                if (modalState?.type==='cloud') cloud.clearCredentials();
                modalState = null;
            }
            configuredLanguage = state.configuredLanguage || 'auto';
            currentLanguage = state.resolvedLanguage || 'en';
            // A background model refresh may finish while another form is open. Keep unsaved fields intact.
            if (!modalState) render();
            if (cloud) cloud.refresh();
        } else if (message.type === 'config/saveReceipt') {
            if (!modalState?.submissionId || modalState.submissionId !== message.submissionId) return;
            delete modalState.submissionId;
            if (message.ok) closeModal();
            else {
                const modal = document.getElementById('btn-cancel-modal')?.closest('.modal-backdrop');
                if (modal) { modal.inert = false; modal.removeAttribute('aria-busy'); }
                const focusId = modalState.type === 'deleteProvider' ? 'btn-cancel-modal' : modalState.type === 'provider' ? 'btn-save-provider' : 'btn-save-model';
                document.getElementById(focusId)?.focus();
            }
        } else if (message.type === 'providerFetch') {
            providerFetch.set(message.payload.id,message.payload);
            if (state && !modalState) render();
        } else if (message.type === 'toast') {
            showToast(message.payload.level, message.payload.message);
        } else if (message.type === 'ad') {
            // 扩展宿主已经把数据清洗过；这里只做"是否填充 + 是否显示"的 DOM 操作。
            pendingAd = message.payload || null;
            applyPendingAd();
        }
    });

    if (embedded) window.addEventListener('setup/providersMount', render);
    render();
    post('ready');
}());
