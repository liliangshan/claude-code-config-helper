/* global acquireVsCodeApi */

/**
 * LLS CCAI Chat Webview 前端脚本。
 *
 * 聊天结果区域采用参考项目（anthropic.claude-code）的解析与渲染方式，
 * 使用 Markdown 解析和结构化 DOM 构建来展示 Assistant 回复，
 * 图标和配色保留 LLS 自定义主题。
 */
(function bootstrapChatWebview() {
    const LONG_TEXT_LIMIT = 12000;
    const LONG_LINE_LIMIT = 220;
    const DEFAULT_CHAT_LANGUAGE = 'en';
    const chatTranslations = {
        en: {
            statusInitializing: 'Initializing…', newSession: 'New chat', newSessionTitle: 'Start a new conversation', restart: 'Restart', restartTitle: 'Restart CLI', clear: 'Clear', clearTitle: 'Clear chat history', sessions: 'Sessions', sessionsTitle: 'Past conversations', sessionsLoading: 'Loading…', sessionsEmpty: 'No past conversations found.', dropFilesHere: 'Drop files here as context', contextPanelAria: 'Added context files', defaultCurrentFile: 'Current file shown by default', clearContext: 'Clear context', contextMenu: 'Context menu', composerPlaceholder: 'Ask, edit, or agent…', attachFile: 'Select context files', modelSelectTitle: 'Switch model and automatically restart Chat CLI', modelSelectAria: 'Switch model', modelLoading: 'Loading models…', permissionModeTitle: 'Switch Claude CLI permission mode and automatically restart Chat CLI', permissionModeAria: 'Switch permission mode', sendMessage: 'Send message', stopResponse: 'Stop current response', noModelConfigured: 'No model configured', selectModel: 'Select a model', permissionAcceptEdits: 'Current: acceptEdits (automatically accept edit tools)', permissionBypass: 'Current: bypassPermissions (skip permission checks, fully trust current workspace)', emptyState: 'LLS CLAUDE CHAT - Start a conversation', longTextOutput: 'Long text output', longCodeBlock: 'Long code block', longDiffOutput: 'Long diff output', copy: 'Copy', copyCode: 'Copy code', usageModel: 'Model ', usageInput: 'Input ', usageOutput: 'Output ', usageCacheWrite: 'Cache write ', usageCacheRead: 'Cache read ', usageCacheHit: 'Cache hit ', assistantNeedsConfirmation: 'Assistant needs your confirmation', askManyQuestions: 'There are {count} questions. You must reply before continuing.', askOneQuestion: 'Choose an option, or write a custom reply below (required).', noQuestionText: '(No question text)', multiSelect: 'Multiple selection', customReplyLabel: 'Other reply (optional): write your thoughts or why you did not choose an option', customReplyPlaceholder: 'For example: I want to use another implementation…', sendReply: 'Send reply', askUserReplyIntro: 'I replied to your question as follows:', askUserPicked: '   Selected: {items}', askUserNoPick: '   Selected: (no option selected)', askUserExtra: 'Additional note:', toolRunning: 'Running', toolSuccess: 'Success', toolFailed: 'Failed', toolPermissionDenied: 'Permission required', toolPending: 'Pending', toolCancelled: 'Cancelled', collapsibleSummary: '{label} ({count} characters, click to expand)', truncatedChars: '… truncated {count} characters', resendTitle: 'Resend: delete this message and following context, then send again', resendAria: 'Resend this message', loading: 'Loading', cliNotSelected: 'CLI not selected', cliStatus: 'CLI status: {status}{detail}', unknownError: 'Unknown error', copiedBodySource: 'Copied body source', copyBodySourceFailed: 'Failed to copy body source', removeAttachment: 'Remove {name}', genericFile: 'File', ccTaskFlow: 'CC task flow'
        },
        'zh-cn': {
            statusInitializing: '正在初始化…', newSession: '新建会话', newSessionTitle: '开启全新会话', restart: '重启', restartTitle: '重启 CLI', clear: '清空', clearTitle: '清空聊天内容', sessions: '历史会话', sessionsTitle: '历史对话', sessionsLoading: '加载中…', sessionsEmpty: '未找到历史会话。', dropFilesHere: '拖放文件到这里作为上下文', contextPanelAria: '已添加的上下文文件', defaultCurrentFile: '默认显示当前文件', clearContext: '清空上下文', contextMenu: '上下文菜单', composerPlaceholder: '询问、编辑或代理…', attachFile: '选择上下文文件', modelSelectTitle: '切换模型，切换后自动重启 Chat CLI', modelSelectAria: '切换模型', modelLoading: '模型加载中…', permissionModeTitle: '切换 Claude CLI 权限模式，切换后自动重启 Chat CLI', permissionModeAria: '切换权限模式', sendMessage: '发送消息', stopResponse: '停止当前响应', noModelConfigured: '未配置模型', selectModel: '请选择模型', permissionAcceptEdits: '当前：acceptEdits（自动接受编辑类工具）', permissionBypass: '当前：bypassPermissions（跳过权限检查，完全信任当前工作区）', emptyState: 'LLS CLAUDE CHAT - 开始对话', longTextOutput: '长文本输出', longCodeBlock: '长代码块', longDiffOutput: '长 diff 输出', copy: '复制', copyCode: '复制代码', usageModel: '模型 ', usageInput: '输入 ', usageOutput: '输出 ', usageCacheWrite: '缓存写 ', usageCacheRead: '缓存读 ', usageCacheHit: '缓存命中率 ', assistantNeedsConfirmation: '助手需要您的确认', askManyQuestions: '共 {count} 个问题，必须回复后才能继续', askOneQuestion: '请选择一个选项，或在下方填写自定义回复（必须回复）', noQuestionText: '(无问题文本)', multiSelect: '可多选', customReplyLabel: '其他回复（可选）：写下你的想法或不选某项的理由', customReplyPlaceholder: '例如：我想换一种实现方式…', sendReply: '发送回复', askUserReplyIntro: '我对你的问题做了如下回复：', askUserPicked: '   选择：{items}', askUserNoPick: '   选择：（未选择任何选项）', askUserExtra: '补充说明：', toolRunning: '执行中', toolSuccess: '成功', toolFailed: '失败', toolPermissionDenied: '需要授权', toolPending: '等待', toolCancelled: '已取消', collapsibleSummary: '{label}（{count} 字符，点击展开）', truncatedChars: '… 已截断 {count} 字符', resendTitle: '重发：删除此消息及其后续上下文并重新发送', resendAria: '重发此消息', loading: '加载中', cliNotSelected: 'CLI 未选择', cliStatus: 'CLI 状态：{status}{detail}', unknownError: '未知错误', copiedBodySource: '已复制 body 源码', copyBodySourceFailed: '复制 body 源码失败', removeAttachment: '移除 {name}', genericFile: '文件', ccTaskFlow: 'CC任务流'
        }
    };
    chatTranslations['zh-tw'] = {
        statusInitializing: '正在初始化…', newSession: '新增會話', newSessionTitle: '開啟全新會話', restart: '重新啟動', restartTitle: '重新啟動 CLI', clear: '清除', clearTitle: '清除聊天內容', dropFilesHere: '將檔案拖放到這裡作為上下文', contextPanelAria: '已新增的上下文檔案', defaultCurrentFile: '預設顯示目前檔案', clearContext: '清除上下文', contextMenu: '上下文選單', composerPlaceholder: '提問、編輯或代理…', attachFile: '選擇上下文檔案', modelSelectTitle: '切換模型，切換後會自動重新啟動 Chat CLI', modelSelectAria: '切換模型', modelLoading: '模型載入中…', permissionModeTitle: '切換 Claude CLI 權限模式，切換後會自動重新啟動 Chat CLI', permissionModeAria: '切換權限模式', sendMessage: '傳送訊息', stopResponse: '停止目前回應', noModelConfigured: '尚未設定模型', selectModel: '請選擇模型', permissionAcceptEdits: '目前：acceptEdits（自動接受編輯類工具）', permissionBypass: '目前：bypassPermissions（略過權限檢查，完全信任目前工作區）', emptyState: 'LLS CLAUDE CHAT - 開始對話', longTextOutput: '長文字輸出', longCodeBlock: '長程式碼區塊', longDiffOutput: '長 diff 輸出', copy: '複製', copyCode: '複製程式碼', usageModel: '模型 ', usageInput: '輸入 ', usageOutput: '輸出 ', usageCacheWrite: '快取寫入 ', usageCacheRead: '快取讀取 ', usageCacheHit: '快取命中率 ', assistantNeedsConfirmation: '助手需要您的確認', askManyQuestions: '共有 {count} 個問題，必須回覆後才能繼續', askOneQuestion: '請選擇一個選項，或在下方填寫自訂回覆（必須回覆）', noQuestionText: '(沒有問題文字)', multiSelect: '可複選', customReplyLabel: '其他回覆（選填）：寫下你的想法或未選某項的理由', customReplyPlaceholder: '例如：我想換一種實作方式…', sendReply: '傳送回覆', askUserReplyIntro: '我對你的問題做了如下回覆：', askUserPicked: '   選擇：{items}', askUserNoPick: '   選擇：（未選擇任何選項）', askUserExtra: '補充說明：', toolRunning: '執行中', toolSuccess: '成功', toolFailed: '失敗', toolPermissionDenied: '需要授權', toolPending: '等待', toolCancelled: '已取消', collapsibleSummary: '{label}（{count} 個字元，點擊展開）', truncatedChars: '… 已截斷 {count} 個字元', resendTitle: '重送：刪除此訊息及後續上下文並重新傳送', resendAria: '重送此訊息', loading: '載入中', cliNotSelected: '尚未選擇 CLI', cliStatus: 'CLI 狀態：{status}{detail}', unknownError: '未知錯誤', copiedBodySource: '已複製 body 原始碼', copyBodySourceFailed: '複製 body 原始碼失敗', removeAttachment: '移除 {name}', genericFile: '檔案'
    };
    chatTranslations.ko = {
        statusInitializing: '초기화 중…', newSession: '새 대화', newSessionTitle: '새 대화 시작', restart: '재시작', restartTitle: 'CLI 재시작', clear: '비우기', clearTitle: '채팅 내용 비우기', dropFilesHere: '파일을 여기에 끌어 놓아 컨텍스트로 추가', contextPanelAria: '추가된 컨텍스트 파일', defaultCurrentFile: '기본적으로 현재 파일 표시', clearContext: '컨텍스트 지우기', contextMenu: '컨텍스트 메뉴', composerPlaceholder: '질문, 편집 또는 에이전트…', attachFile: '컨텍스트 파일 선택', modelSelectTitle: '모델 전환, 전환 후 Chat CLI 자동 재시작', modelSelectAria: '모델 전환', modelLoading: '모델 로드 중…', permissionModeTitle: 'Claude CLI 권한 모드 전환, 전환 후 Chat CLI 자동 재시작', permissionModeAria: '권한 모드 전환', sendMessage: '메시지 보내기', stopResponse: '현재 응답 중지', noModelConfigured: '설정된 모델 없음', selectModel: '모델 선택', permissionAcceptEdits: '현재: acceptEdits(편집 도구 자동 승인)', permissionBypass: '현재: bypassPermissions(권한 확인 건너뛰기, 현재 작업 영역 완전 신뢰)', emptyState: 'LLS CLAUDE CHAT - 대화 시작', longTextOutput: '긴 텍스트 출력', longCodeBlock: '긴 코드 블록', longDiffOutput: '긴 diff 출력', copy: '복사', copyCode: '코드 복사', usageModel: '모델 ', usageInput: '입력 ', usageOutput: '출력 ', usageCacheWrite: '캐시 쓰기 ', usageCacheRead: '캐시 읽기 ', usageCacheHit: '캐시 적중률 ', assistantNeedsConfirmation: '어시스턴트가 확인을 요청합니다', askManyQuestions: '질문이 {count}개 있습니다. 계속하려면 답변해야 합니다.', askOneQuestion: '옵션을 선택하거나 아래에 사용자 지정 답변을 입력하세요(필수).', noQuestionText: '(질문 텍스트 없음)', multiSelect: '다중 선택 가능', customReplyLabel: '기타 답변(선택): 생각이나 선택하지 않은 이유를 적어 주세요', customReplyPlaceholder: '예: 다른 구현 방식으로 바꾸고 싶습니다…', sendReply: '답변 보내기', askUserReplyIntro: '질문에 대해 다음과 같이 답변했습니다:', askUserPicked: '   선택: {items}', askUserNoPick: '   선택: (선택한 옵션 없음)', askUserExtra: '추가 설명:', toolRunning: '실행 중', toolSuccess: '성공', toolFailed: '실패', toolPermissionDenied: '권한 필요', toolPending: '대기 중', toolCancelled: '취소됨', collapsibleSummary: '{label}({count}자, 클릭하여 펼치기)', truncatedChars: '… {count}자 잘림', resendTitle: '다시 보내기: 이 메시지와 이후 컨텍스트를 삭제하고 다시 전송', resendAria: '이 메시지 다시 보내기', loading: '로드 중', cliNotSelected: 'CLI가 선택되지 않음', cliStatus: 'CLI 상태: {status}{detail}', unknownError: '알 수 없는 오류', copiedBodySource: 'body 소스를 복사했습니다', copyBodySourceFailed: 'body 소스 복사 실패', removeAttachment: '{name} 제거', genericFile: '파일'
    };
    chatTranslations.ja = {
        statusInitializing: '初期化中…', newSession: '新しいチャット', newSessionTitle: '新しい会話を開始', restart: '再起動', restartTitle: 'CLI を再起動', clear: 'クリア', clearTitle: 'チャット内容をクリア', dropFilesHere: 'ファイルをここにドロップしてコンテキストに追加', contextPanelAria: '追加済みのコンテキストファイル', defaultCurrentFile: '既定で現在のファイルを表示', clearContext: 'コンテキストをクリア', contextMenu: 'コンテキストメニュー', composerPlaceholder: '質問、編集、またはエージェント…', attachFile: 'コンテキストファイルを選択', modelSelectTitle: 'モデルを切り替え、切り替え後に Chat CLI を自動再起動', modelSelectAria: 'モデルを切り替え', modelLoading: 'モデルを読み込み中…', permissionModeTitle: 'Claude CLI 権限モードを切り替え、切り替え後に Chat CLI を自動再起動', permissionModeAria: '権限モードを切り替え', sendMessage: 'メッセージを送信', stopResponse: '現在の応答を停止', noModelConfigured: 'モデルが設定されていません', selectModel: 'モデルを選択してください', permissionAcceptEdits: '現在: acceptEdits（編集系ツールを自動承認）', permissionBypass: '現在: bypassPermissions（権限チェックをスキップし、現在のワークスペースを完全に信頼）', emptyState: 'LLS CLAUDE CHAT - 会話を開始', longTextOutput: '長いテキスト出力', longCodeBlock: '長いコードブロック', longDiffOutput: '長い diff 出力', copy: 'コピー', copyCode: 'コードをコピー', usageModel: 'モデル ', usageInput: '入力 ', usageOutput: '出力 ', usageCacheWrite: 'キャッシュ書き込み ', usageCacheRead: 'キャッシュ読み取り ', usageCacheHit: 'キャッシュヒット率 ', assistantNeedsConfirmation: 'アシスタントが確認を求めています', askManyQuestions: '{count} 件の質問があります。続行するには回答が必要です。', askOneQuestion: '選択肢を選ぶか、下にカスタム返信を入力してください（必須）。', noQuestionText: '(質問テキストなし)', multiSelect: '複数選択可', customReplyLabel: 'その他の返信（任意）：考えや選択しない理由を書いてください', customReplyPlaceholder: '例：別の実装方法に変更したいです…', sendReply: '返信を送信', askUserReplyIntro: '質問に対して次のように回答しました:', askUserPicked: '   選択: {items}', askUserNoPick: '   選択:（選択された項目はありません）', askUserExtra: '補足説明:', toolRunning: '実行中', toolSuccess: '成功', toolFailed: '失敗', toolPermissionDenied: '権限が必要', toolPending: '待機中', toolCancelled: 'キャンセル', collapsibleSummary: '{label}（{count} 文字、クリックして展開）', truncatedChars: '… {count} 文字を切り詰めました', resendTitle: '再送信: このメッセージと後続のコンテキストを削除して再送信', resendAria: 'このメッセージを再送信', loading: '読み込み中', cliNotSelected: 'CLI が未選択', cliStatus: 'CLI 状態: {status}{detail}', unknownError: '不明なエラー', copiedBodySource: 'body ソースをコピーしました', copyBodySourceFailed: 'body ソースのコピーに失敗しました', removeAttachment: '{name} を削除', genericFile: 'ファイル'
    };
    chatTranslations.fr = {
        statusInitializing: 'Initialisation…', newSession: 'Nouvelle conversation', newSessionTitle: 'Démarrer une nouvelle conversation', restart: 'Redémarrer', restartTitle: 'Redémarrer le CLI', clear: 'Effacer', clearTitle: 'Effacer le contenu du chat', dropFilesHere: 'Déposez les fichiers ici comme contexte', contextPanelAria: 'Fichiers de contexte ajoutés', defaultCurrentFile: 'Afficher le fichier actuel par défaut', clearContext: 'Effacer le contexte', contextMenu: 'Menu de contexte', composerPlaceholder: 'Demander, modifier ou agent…', attachFile: 'Sélectionner des fichiers de contexte', modelSelectTitle: 'Changer de modèle et redémarrer automatiquement Chat CLI', modelSelectAria: 'Changer de modèle', modelLoading: 'Chargement des modèles…', permissionModeTitle: 'Changer le mode d’autorisation Claude CLI et redémarrer automatiquement Chat CLI', permissionModeAria: 'Changer le mode d’autorisation', sendMessage: 'Envoyer le message', stopResponse: 'Arrêter la réponse actuelle', noModelConfigured: 'Aucun modèle configuré', selectModel: 'Sélectionner un modèle', permissionAcceptEdits: 'Actuel : acceptEdits (accepter automatiquement les outils d’édition)', permissionBypass: 'Actuel : bypassPermissions (ignorer les contrôles d’autorisation, faire pleinement confiance à l’espace de travail actuel)', emptyState: 'LLS CLAUDE CHAT - Commencer une conversation', longTextOutput: 'Sortie texte longue', longCodeBlock: 'Bloc de code long', longDiffOutput: 'Sortie diff longue', copy: 'Copier', copyCode: 'Copier le code', usageModel: 'Modèle ', usageInput: 'Entrée ', usageOutput: 'Sortie ', usageCacheWrite: 'Écriture cache ', usageCacheRead: 'Lecture cache ', usageCacheHit: 'Taux de cache ', assistantNeedsConfirmation: 'L’assistant a besoin de votre confirmation', askManyQuestions: 'Il y a {count} questions. Vous devez répondre avant de continuer.', askOneQuestion: 'Choisissez une option ou saisissez une réponse personnalisée ci-dessous (obligatoire).', noQuestionText: '(Aucun texte de question)', multiSelect: 'Sélection multiple', customReplyLabel: 'Autre réponse (facultatif) : indiquez vos pensées ou pourquoi vous n’avez pas choisi une option', customReplyPlaceholder: 'Par exemple : je veux utiliser une autre implémentation…', sendReply: 'Envoyer la réponse', askUserReplyIntro: 'J’ai répondu à votre question comme suit :', askUserPicked: '   Sélection : {items}', askUserNoPick: '   Sélection : (aucune option sélectionnée)', askUserExtra: 'Note complémentaire :', toolRunning: 'En cours', toolSuccess: 'Succès', toolFailed: 'Échec', toolPermissionDenied: 'Autorisation requise', toolPending: 'En attente', toolCancelled: 'Annulé', collapsibleSummary: '{label} ({count} caractères, cliquez pour développer)', truncatedChars: '… {count} caractères tronqués', resendTitle: 'Renvoyer : supprimer ce message et le contexte suivant, puis renvoyer', resendAria: 'Renvoyer ce message', loading: 'Chargement', cliNotSelected: 'CLI non sélectionné', cliStatus: 'État CLI : {status}{detail}', unknownError: 'Erreur inconnue', copiedBodySource: 'Source body copiée', copyBodySourceFailed: 'Échec de la copie de la source body', removeAttachment: 'Supprimer {name}', genericFile: 'Fichier'
    };
    chatTranslations.de = {
        statusInitializing: 'Initialisierung…', newSession: 'Neuer Chat', newSessionTitle: 'Neue Unterhaltung starten', restart: 'Neu starten', restartTitle: 'CLI neu starten', clear: 'Leeren', clearTitle: 'Chatinhalt leeren', dropFilesHere: 'Dateien hierher ziehen, um sie als Kontext zu verwenden', contextPanelAria: 'Hinzugefügte Kontextdateien', defaultCurrentFile: 'Aktuelle Datei standardmäßig anzeigen', clearContext: 'Kontext leeren', contextMenu: 'Kontextmenü', composerPlaceholder: 'Fragen, bearbeiten oder Agent…', attachFile: 'Kontextdateien auswählen', modelSelectTitle: 'Modell wechseln und Chat CLI danach automatisch neu starten', modelSelectAria: 'Modell wechseln', modelLoading: 'Modelle werden geladen…', permissionModeTitle: 'Claude-CLI-Berechtigungsmodus wechseln und Chat CLI danach automatisch neu starten', permissionModeAria: 'Berechtigungsmodus wechseln', sendMessage: 'Nachricht senden', stopResponse: 'Aktuelle Antwort stoppen', noModelConfigured: 'Kein Modell konfiguriert', selectModel: 'Modell auswählen', permissionAcceptEdits: 'Aktuell: acceptEdits (Bearbeitungswerkzeuge automatisch akzeptieren)', permissionBypass: 'Aktuell: bypassPermissions (Berechtigungsprüfungen überspringen, aktuellen Arbeitsbereich vollständig vertrauen)', emptyState: 'LLS CLAUDE CHAT - Unterhaltung starten', longTextOutput: 'Lange Textausgabe', longCodeBlock: 'Langer Codeblock', longDiffOutput: 'Lange diff-Ausgabe', copy: 'Kopieren', copyCode: 'Code kopieren', usageModel: 'Modell ', usageInput: 'Eingabe ', usageOutput: 'Ausgabe ', usageCacheWrite: 'Cache schreiben ', usageCacheRead: 'Cache lesen ', usageCacheHit: 'Cache-Trefferquote ', assistantNeedsConfirmation: 'Der Assistent benötigt Ihre Bestätigung', askManyQuestions: 'Es gibt {count} Fragen. Sie müssen antworten, bevor es weitergeht.', askOneQuestion: 'Wählen Sie eine Option oder geben Sie unten eine eigene Antwort ein (erforderlich).', noQuestionText: '(Kein Fragetext)', multiSelect: 'Mehrfachauswahl', customReplyLabel: 'Andere Antwort (optional): Schreiben Sie Ihre Gedanken oder warum Sie eine Option nicht gewählt haben', customReplyPlaceholder: 'Zum Beispiel: Ich möchte eine andere Implementierung verwenden…', sendReply: 'Antwort senden', askUserReplyIntro: 'Ich habe auf Ihre Frage wie folgt geantwortet:', askUserPicked: '   Auswahl: {items}', askUserNoPick: '   Auswahl: (keine Option ausgewählt)', askUserExtra: 'Zusätzlicher Hinweis:', toolRunning: 'Wird ausgeführt', toolSuccess: 'Erfolgreich', toolFailed: 'Fehlgeschlagen', toolPermissionDenied: 'Berechtigung erforderlich', toolPending: 'Warten', toolCancelled: 'Abgebrochen', collapsibleSummary: '{label} ({count} Zeichen, zum Erweitern klicken)', truncatedChars: '… {count} Zeichen abgeschnitten', resendTitle: 'Erneut senden: diese Nachricht und folgenden Kontext löschen und erneut senden', resendAria: 'Diese Nachricht erneut senden', loading: 'Wird geladen', cliNotSelected: 'CLI nicht ausgewählt', cliStatus: 'CLI-Status: {status}{detail}', unknownError: 'Unbekannter Fehler', copiedBodySource: 'Body-Quelle kopiert', copyBodySourceFailed: 'Kopieren der Body-Quelle fehlgeschlagen', removeAttachment: '{name} entfernen', genericFile: 'Datei'
    };


    /** 左右会话复用历史列表及七语言状态文案，不改变各自的历史恢复协议。 */
    const sessionListTranslations = {
        en: ['Conversation list', 'Loading…', 'No conversations found.', 'Close conversation list', 'Today', 'Yesterday', 'This week', 'This month'],
        'zh-cn': ['会话列表', '加载中…', '暂无会话。', '关闭会话列表', '今天', '昨天', '本周', '本月'],
        'zh-tw': ['會話列表', '載入中…', '暫無會話。', '關閉會話列表', '今天', '昨天', '本週', '本月'],
        ja: ['会話一覧', '読み込み中…', '会話がありません。', '会話一覧を閉じる', '今日', '昨日', '今週', '今月'],
        ko: ['대화 목록', '불러오는 중…', '대화가 없습니다.', '대화 목록 닫기', '오늘', '어제', '이번 주', '이번 달'],
        fr: ['Liste des conversations', 'Chargement…', 'Aucune conversation.', 'Fermer la liste des conversations', 'Aujourd’hui', 'Hier', 'Cette semaine', 'Ce mois-ci'],
        de: ['Unterhaltungsliste', 'Wird geladen…', 'Keine Unterhaltungen gefunden.', 'Unterhaltungsliste schließen', 'Heute', 'Gestern', 'Diese Woche', 'Dieser Monat']
    };
    Object.entries(sessionListTranslations).forEach(([language, labels]) => {
        Object.assign(chatTranslations[language], { sessions: labels[0], sessionsTitle: labels[0], sessionsLoading: labels[1], sessionsEmpty: labels[2],
            sessionsClose: labels[3], sessionsToday: labels[4], sessionsYesterday: labels[5], sessionsWeek: labels[6], sessionsMonth: labels[7] });
    });

    /** 并行会话入口直接显示左侧独立会话，不展示列表或创建编辑区标签。 */
    const editorButtonTranslations = {
        en: ['＋ Parallel session', 'Task sessions', 'Reset context', 'Open the independent conversation on the left', 'View task sessions; switch to an open task or resume a saved one', 'Reset context in this task session'],
        'zh-cn': ['＋ 并行会话', '任务会话', '重置上下文', '直接打开左侧独立会话，无历史时自动新建', '查看任务会话列表，切换已打开的任务或恢复历史任务', '重置当前任务会话的上下文'],
        'zh-tw': ['＋ 並行會話', '任務會話', '重設上下文', '直接開啟左側獨立會話，沒有歷史時自動新增', '檢視任務會話列表，切換已開啟的任務或恢復歷史任務', '重設目前任務會話的上下文'],
        ja: ['＋ 並行セッション', 'タスクの会話', 'コンテキストをリセット', '左側の独立した会話を直接開き、履歴がなければ新規作成', 'タスクの会話を一覧表示し、切り替えまたは再開する', 'このタスクの会話のコンテキストをリセット'],
        ko: ['＋ 병렬 대화', '작업 대화', '컨텍스트 초기화', '왼쪽 독립 대화를 바로 열고 기록이 없으면 새로 만들기', '작업 대화 목록에서 열린 작업으로 전환하거나 이전 작업 재개', '현재 작업 대화의 컨텍스트 초기화'],
        fr: ['＋ Session parallèle', 'Sessions de tâches', 'Réinitialiser le contexte', 'Ouvrir directement la conversation indépendante à gauche, ou la créer sans historique', 'Afficher les sessions pour changer de tâche ou reprendre une tâche enregistrée', 'Réinitialiser le contexte de cette tâche'],
        de: ['＋ Parallele Sitzung', 'Aufgabensitzungen', 'Kontext zurücksetzen', 'Unabhängige Unterhaltung links direkt öffnen oder ohne Verlauf neu erstellen', 'Aufgabensitzungen anzeigen, zwischen Aufgaben wechseln oder gespeicherte Aufgaben fortsetzen', 'Kontext dieser Aufgabensitzung zurücksetzen']
    };
    Object.entries(editorButtonTranslations).forEach(([language, values]) => {
        Object.assign(chatTranslations[language], { editorNew: values[0], editorList: values[1], editorReset: values[2], editorNewTitle: values[3], editorListTitle: values[4], editorResetTitle: values[5], leftSessionList: chatTranslations[language].sessions });
    });

    /** 网页图文粘贴提示随界面语言切换，错误不暴露带签名的图片 URL。 */
    Object.assign(chatTranslations.en, { pasteImageFailed: 'Some webpage images could not be added. Copy the image itself or paste a screenshot instead.', pasteImageLimit: 'Only the first 5 webpage images are added per paste.', pasteImagePending: 'Images are still being added. Wait before sending.' });
    Object.assign(chatTranslations['zh-cn'], { pasteImageFailed: '部分网页图片无法添加，请单独复制图片或粘贴截图。', pasteImageLimit: '每次粘贴最多添加前 5 张网页图片。', pasteImagePending: '图片正在添加，请完成后再发送。' });
    Object.assign(chatTranslations['zh-tw'], { pasteImageFailed: '部分網頁圖片無法加入，請單獨複製圖片或貼上截圖。', pasteImageLimit: '每次貼上最多加入前 5 張網頁圖片。', pasteImagePending: '正在加入圖片，請完成後再傳送。' });
    Object.assign(chatTranslations.ko, { pasteImageFailed: '일부 웹 이미지를 추가할 수 없습니다. 이미지를 직접 복사하거나 스크린샷을 붙여 넣으세요.', pasteImageLimit: '한 번에 처음 5개 웹 이미지만 추가합니다.', pasteImagePending: '이미지를 추가하는 중입니다. 완료 후 보내세요.' });
    Object.assign(chatTranslations.ja, { pasteImageFailed: '一部の画像を追加できません。画像を直接コピーするか、スクリーンショットを貼り付けてください。', pasteImageLimit: '1 回の貼り付けで追加するウェブ画像は最初の 5 枚までです。', pasteImagePending: '画像を追加中です。完了してから送信してください。' });
    Object.assign(chatTranslations.fr, { pasteImageFailed: 'Certaines images ne peuvent pas être ajoutées. Copiez directement l’image ou collez une capture d’écran.', pasteImageLimit: 'Seules les 5 premières images sont ajoutées par collage.', pasteImagePending: 'Ajout des images en cours. Veuillez patienter avant d’envoyer.' });
    Object.assign(chatTranslations.de, { pasteImageFailed: 'Einige Bilder konnten nicht hinzugefügt werden. Kopieren Sie das Bild direkt oder fügen Sie einen Screenshot ein.', pasteImageLimit: 'Pro Einfügen werden höchstens 5 Webseitenbilder hinzugefügt.', pasteImagePending: 'Bilder werden hinzugefügt. Bitte vor dem Senden warten.' });

    /** 思考等级标签及说明随界面语言实时切换，协议值保持不变。 */
    Object.assign(chatTranslations.en, { reasoningTitle: 'Reasoning effort: saved to workspace; applies to the next request without restarting', reasoningAria: 'Reasoning effort', reasoningAuto: 'Reasoning: Auto', reasoningLow: 'Reasoning: Low', reasoningMedium: 'Reasoning: Medium', reasoningHigh: 'Reasoning: High', reasoningXHigh: 'Reasoning: XHigh' });
    Object.assign(chatTranslations['zh-cn'], { reasoningTitle: '思考等级：保存到工作区，下次请求生效，无需重启', reasoningAria: '思考等级', reasoningAuto: '思考：自动', reasoningLow: '思考：低', reasoningMedium: '思考：中', reasoningHigh: '思考：高', reasoningXHigh: '思考：极高' });
    Object.assign(chatTranslations['zh-tw'], { reasoningTitle: '思考等級：儲存至工作區，下次請求生效，無需重新啟動', reasoningAria: '思考等級', reasoningAuto: '思考：自動', reasoningLow: '思考：低', reasoningMedium: '思考：中', reasoningHigh: '思考：高', reasoningXHigh: '思考：極高' });
    Object.assign(chatTranslations.ko, { reasoningTitle: '추론 수준: 작업 영역에 저장되며 재시작 없이 다음 요청부터 적용', reasoningAria: '추론 수준', reasoningAuto: '추론: 자동', reasoningLow: '추론: 낮음', reasoningMedium: '추론: 중간', reasoningHigh: '추론: 높음', reasoningXHigh: '추론: 매우 높음' });
    Object.assign(chatTranslations.ja, { reasoningTitle: '推論レベル：ワークスペースに保存し、再起動せず次のリクエストから適用', reasoningAria: '推論レベル', reasoningAuto: '推論：自動', reasoningLow: '推論：低', reasoningMedium: '推論：中', reasoningHigh: '推論：高', reasoningXHigh: '推論：最高' });
    Object.assign(chatTranslations.fr, { reasoningTitle: 'Niveau de raisonnement : enregistré dans l’espace de travail, appliqué à la prochaine requête sans redémarrage', reasoningAria: 'Niveau de raisonnement', reasoningAuto: 'Raisonnement : Auto', reasoningLow: 'Raisonnement : Faible', reasoningMedium: 'Raisonnement : Moyen', reasoningHigh: 'Raisonnement : Élevé', reasoningXHigh: 'Raisonnement : Très élevé' });
    Object.assign(chatTranslations.de, { reasoningTitle: 'Denktiefe: im Arbeitsbereich gespeichert; gilt ohne Neustart ab der nächsten Anfrage', reasoningAria: 'Denktiefe', reasoningAuto: 'Denken: Auto', reasoningLow: 'Denken: Niedrig', reasoningMedium: 'Denken: Mittel', reasoningHigh: 'Denken: Hoch', reasoningXHigh: 'Denken: Sehr hoch' });

    /** 子智能体开关名称和提示随聊天界面语言切换。 */
    Object.assign(chatTranslations.en, { subagentsLabel: 'Subagents', subagentsTitle: 'Provide Agent, SendMessage and ListAgents tools to the model; takes effect on the next request' });
    Object.assign(chatTranslations['zh-cn'], { subagentsLabel: '子智能体', subagentsTitle: '是否向模型提供 Agent、SendMessage、ListAgents 工具；下一次请求生效' });
    Object.assign(chatTranslations['zh-tw'], { subagentsLabel: '子智慧體', subagentsTitle: '是否向模型提供 Agent、SendMessage、ListAgents 工具；下一次請求生效' });
    Object.assign(chatTranslations.ko, { subagentsLabel: '하위 에이전트', subagentsTitle: '모델에 Agent, SendMessage, ListAgents 도구 제공 여부; 다음 요청부터 적용' });
    Object.assign(chatTranslations.ja, { subagentsLabel: 'サブエージェント', subagentsTitle: 'モデルに Agent、SendMessage、ListAgents ツールを提供するかを設定します。次のリクエストから適用されます' });
    Object.assign(chatTranslations.fr, { subagentsLabel: 'Sous-agents', subagentsTitle: 'Fournir les outils Agent, SendMessage et ListAgents au modèle ; prend effet à la prochaine requête' });
    Object.assign(chatTranslations.de, { subagentsLabel: 'Unteragenten', subagentsTitle: 'Dem Modell die Werkzeuge Agent, SendMessage und ListAgents bereitstellen; gilt ab der nächsten Anfrage' });
    /** 原生比例策略与待应用提示；关闭仍保留手动 /compact。 */
    Object.assign(chatTranslations.en, { autoCompactLabel: 'Auto compact', autoCompactTitle: 'CLI native compaction: ≤200K uses 90%, >200K uses 80%, with additional internal reserves. Off disables automatic compaction only. Changes apply after a safe restart.', autoCompactPending: 'Pending — applies on next safe restart', autoCompactManaged: 'Native policy applied', autoCompactDisabled: 'Automatic compaction disabled; manual /compact available', autoCompactConflict: 'Not managed: native configuration conflict', autoCompactUnsupported: 'Not managed: unsupported CLI version or window', autoCompactUnknown: 'Native policy not confirmed', autoCompactEstimate: 'Estimated trigger (includes CLI reserves): {tokens}; actual trigger unknown', autoCompactWindow: 'Configured capacity: {tokens} ({source}); CLI use ratio: {ratio}%', compactWorking: 'Compacting context…', compactSameSession: 'Native summary; continues in the same session', compactFailed: 'Compaction failed: {error}. The session is preserved; check the summary model and retry manually.' });
    Object.assign(chatTranslations['zh-cn'], { autoCompactLabel: '自动压缩', autoCompactTitle: 'CLI 原生压缩：≤200K 使用 90%，>200K 使用 80%，另有内部预留。关闭只停用自动压缩，手动 /compact 保留；变更在安全重启后生效。', autoCompactPending: '待应用（下次安全重启生效）', autoCompactManaged: '已应用原生策略', autoCompactDisabled: '自动压缩已关闭，手动 /compact 仍可使用', autoCompactConflict: '未接管：原生配置冲突', autoCompactUnsupported: '未接管：CLI 版本或窗口不支持', autoCompactUnknown: '原生策略尚未确认', autoCompactEstimate: '估算触发点（含 CLI 内部预留）：{tokens}；实际触发点未知', autoCompactWindow: '配置容量：{tokens}（{source}）；CLI 使用比例：{ratio}%', compactWorking: '正在压缩上下文…', compactSameSession: '原生摘要完成后在原会话继续', compactFailed: '压缩失败：{error}。会话已保留，请检查压缩模型后手动重试。' });
    Object.assign(chatTranslations['zh-tw'], { autoCompactLabel: '自動壓縮', autoCompactTitle: 'CLI 原生壓縮：≤200K 使用 90%，>200K 使用 80%，另有內部預留。關閉僅停用自動壓縮，保留手動 /compact；安全重新啟動後生效。', autoCompactPending: '待套用（下次安全重新啟動生效）', autoCompactManaged: '已套用原生策略', autoCompactDisabled: '自動壓縮已關閉，仍可手動 /compact', autoCompactConflict: '未接管：原生設定衝突', autoCompactUnsupported: '未接管：CLI 版本或視窗不支援', autoCompactUnknown: '原生策略尚未確認', autoCompactEstimate: '估計觸發點（含 CLI 預留）：{tokens}；實際觸發點未知', autoCompactWindow: '設定容量：{tokens}（{source}）；CLI 使用比例：{ratio}%', compactWorking: '正在壓縮上下文…', compactSameSession: '原生摘要完成後在原會話繼續', compactFailed: '壓縮失敗：{error}。會話已保留，請檢查壓縮模型並手動重試。' });
    Object.assign(chatTranslations.ko, { autoCompactLabel: '자동 압축', autoCompactTitle: 'CLI 기본 압축: ≤200K는 90%, >200K는 80%, 내부 예약 추가. 끄면 자동 압축만 중지하며 안전한 재시작 후 적용됩니다.', autoCompactPending: '대기 — 다음 안전한 재시작에 적용', autoCompactManaged: '기본 정책 적용됨', autoCompactDisabled: '자동 압축 꺼짐; 수동 /compact 사용 가능', autoCompactConflict: '관리되지 않음: 기본 설정 충돌', autoCompactUnsupported: '관리되지 않음: CLI 버전 또는 창 미지원', autoCompactUnknown: '기본 정책 확인되지 않음', autoCompactEstimate: '예상 트리거(CLI 예약 포함): {tokens}; 실제 값 알 수 없음', autoCompactWindow: '설정 용량: {tokens} ({source}); CLI 사용 비율: {ratio}%', compactWorking: '컨텍스트 압축 중…', compactSameSession: '기본 요약 후 같은 세션에서 계속', compactFailed: '압축 실패: {error}. 세션은 보존됩니다. 요약 모델을 확인하고 수동으로 재시도하세요.' });
    Object.assign(chatTranslations.ja, { autoCompactLabel: '自動圧縮', autoCompactTitle: 'CLI ネイティブ圧縮：≤200K は90%、>200K は80%、内部予約あり。オフは自動圧縮のみ停止。安全な再起動後に適用。', autoCompactPending: '保留（次の安全な再起動で適用）', autoCompactManaged: 'ネイティブポリシー適用済み', autoCompactDisabled: '自動圧縮オフ；手動 /compact は有効', autoCompactConflict: '未管理：ネイティブ設定の競合', autoCompactUnsupported: '未管理：CLI バージョンまたはウィンドウ未対応', autoCompactUnknown: 'ネイティブポリシー未確認', autoCompactEstimate: '推定トリガー（CLI 予約込み）：{tokens}；実際の値は不明', autoCompactWindow: '設定容量：{tokens}（{source}）；CLI 使用率：{ratio}%', compactWorking: 'コンテキストを圧縮中…', compactSameSession: '要約後に同じセッションで続行', compactFailed: '圧縮失敗：{error}。セッションは保持されています。要約モデルを確認して手動で再試行してください。' });
    Object.assign(chatTranslations.fr, { autoCompactLabel: 'Compactage auto', autoCompactTitle: 'Compactage natif CLI : ≤200K utilise 90 %, >200K 80 %, avec réserves internes. Désactiver ne bloque que le mode automatique. Application après redémarrage sûr.', autoCompactPending: 'En attente — prochain redémarrage sûr', autoCompactManaged: 'Politique native appliquée', autoCompactDisabled: 'Automatique désactivé ; /compact manuel disponible', autoCompactConflict: 'Non géré : conflit de configuration native', autoCompactUnsupported: 'Non géré : version CLI ou fenêtre non prise en charge', autoCompactUnknown: 'Politique native non confirmée', autoCompactEstimate: 'Seuil estimé (réserves CLI incluses) : {tokens} ; seuil réel inconnu', autoCompactWindow: 'Capacité configurée : {tokens} ({source}) ; ratio CLI : {ratio} %', compactWorking: 'Compactage du contexte…', compactSameSession: 'Résumé natif puis reprise dans la même session', compactFailed: 'Échec du compactage : {error}. Session conservée ; vérifiez le modèle de résumé puis réessayez manuellement.' });
    Object.assign(chatTranslations.de, { autoCompactLabel: 'Auto-Komprimierung', autoCompactTitle: 'Native CLI-Komprimierung: ≤200K nutzt 90 %, >200K 80 %, mit internen Reserven. Aus stoppt nur Automatik. Gilt nach sicherem Neustart.', autoCompactPending: 'Ausstehend — nächster sicherer Neustart', autoCompactManaged: 'Native Richtlinie angewendet', autoCompactDisabled: 'Automatik aus; manuelles /compact verfügbar', autoCompactConflict: 'Nicht verwaltet: nativer Einstellungskonflikt', autoCompactUnsupported: 'Nicht verwaltet: CLI-Version oder Fenster nicht unterstützt', autoCompactUnknown: 'Native Richtlinie nicht bestätigt', autoCompactEstimate: 'Geschätzte Schwelle (inkl. CLI-Reserven): {tokens}; tatsächliche Schwelle unbekannt', autoCompactWindow: 'Konfigurierte Kapazität: {tokens} ({source}); CLI-Nutzungsanteil: {ratio} %', compactWorking: 'Kontext wird komprimiert…', compactSameSession: 'Native Zusammenfassung; Fortsetzung in derselben Sitzung', compactFailed: 'Komprimierung fehlgeschlagen: {error}. Sitzung bleibt erhalten; Zusammenfassungsmodell prüfen und manuell wiederholen.' });

    /** 摘要容量提示不自动切换模型，避免产生未授权费用。 */
    Object.assign(chatTranslations.en, { compactModelCapacity: 'Summary-model capacity {tokens} is smaller than the main window. Check whether it can accept the full summary input.' });
    Object.assign(chatTranslations['zh-cn'], { compactModelCapacity: '压缩模型容量 {tokens} 小于主窗口，请确认能接收完整摘要输入。' });
    Object.assign(chatTranslations['zh-tw'], { compactModelCapacity: '壓縮模型容量 {tokens} 小於主視窗，請確認可接收完整摘要輸入。' });
    Object.assign(chatTranslations.ko, { compactModelCapacity: '요약 모델 용량 {tokens}이 기본 창보다 작습니다. 전체 요약 입력 지원 여부를 확인하세요.' });
    Object.assign(chatTranslations.ja, { compactModelCapacity: '要約モデルの容量 {tokens} は主ウィンドウより小さいため、全入力を受け取れるか確認してください。' });
    Object.assign(chatTranslations.fr, { compactModelCapacity: 'La capacité du modèle de résumé ({tokens}) est inférieure à la fenêtre principale. Vérifiez la taille de l’entrée complète.' });
    Object.assign(chatTranslations.de, { compactModelCapacity: 'Kapazität des Zusammenfassungsmodells {tokens} ist kleiner als das Hauptfenster. Vollständige Eingabegröße prüfen.' });

    /** 代码预览开关标签和提示，跟随聊天界面语言实时更新。 */
    Object.assign(chatTranslations.en, { codePreviewLabel: 'Code preview', codePreviewTitle: 'Auto-open files used by Read/Edit tools. Off by default, saved to workspace; Markdown and browser tabs are unaffected. No restart needed.' });
    Object.assign(chatTranslations['zh-cn'], { codePreviewLabel: '代码预览', codePreviewTitle: '自动打开 Read、Edit 等工具操作的文件。默认关闭，保存到工作区；Markdown 和浏览器标签不受影响，无需重启。' });
    Object.assign(chatTranslations['zh-tw'], { codePreviewLabel: '程式碼預覽', codePreviewTitle: '自動開啟 Read、Edit 等工具操作的檔案。預設關閉，儲存至工作區；Markdown 與瀏覽器分頁不受影響，無需重新啟動。' });
    Object.assign(chatTranslations.ko, { codePreviewLabel: '코드 미리보기', codePreviewTitle: 'Read/Edit 도구의 파일을 자동으로 엽니다. 기본 꺼짐, 작업 영역에 저장. Markdown과 브라우저 탭은 영향받지 않으며 재시작이 필요 없습니다.' });
    Object.assign(chatTranslations.ja, { codePreviewLabel: 'コードプレビュー', codePreviewTitle: 'Read/Edit などが扱うファイルを自動表示します。既定はオフ、ワークスペースに保存。Markdown とブラウザータブには影響せず、再起動は不要です。' });
    Object.assign(chatTranslations.fr, { codePreviewLabel: 'Aperçu du code', codePreviewTitle: 'Ouvrir automatiquement les fichiers utilisés par Read/Edit. Désactivé par défaut, enregistré par espace de travail. Markdown et onglets du navigateur inchangés, sans redémarrage.' });
    Object.assign(chatTranslations.de, { codePreviewLabel: 'Codevorschau', codePreviewTitle: 'Dateien von Read/Edit automatisch öffnen. Standardmäßig aus, pro Arbeitsbereich gespeichert. Markdown und Browser-Tabs bleiben unverändert; kein Neustart nötig.' });

    /** 远程办公按钮和语音预告的名称、悬停提示及无障碍标签，两侧聊天共用。 */
    const remoteOfficeTranslations = {
        en: ['Remote office', 'View this directory’s remote binding status or sign in and bind', 'Coming to Remote office: dictate a request in the app or mini program and turn it into text.'],
        'zh-cn': ['远程办公', '查看当前目录的远程绑定状态，未绑定时登录并绑定', '远程办公即将支持语音提需求：在 App 或小程序中说出需求，即可转成文字。'],
        'zh-tw': ['遠端辦公', '檢視目前目錄的遠端綁定狀態，未綁定時登入並綁定', '遠端辦公即將支援語音輸入：在 App 或小程式中說出需求，即可轉成文字。'],
        ja: ['リモートワーク', 'このディレクトリの登録状態を確認、未登録ならログインして登録', '近日対応予定：アプリやミニプログラムで依頼を話すと、テキストに変換されます。'],
        ko: ['원격 근무', '현재 디렉터리의 원격 연결 상태 확인 또는 로그인 후 연결', '원격 근무에 추가될 기능입니다. 앱이나 미니 프로그램에서 요청을 말하면 텍스트로 변환됩니다.'],
        fr: ['Télétravail', 'Voir l’association distante de ce dossier ou se connecter pour l’associer', 'Bientôt en télétravail : dictez votre demande dans l’application ou le mini-programme pour la convertir en texte.'],
        de: ['Remote-Arbeit', 'Remote-Bindung dieses Verzeichnisses prüfen oder anmelden und binden', 'Demnächst für Remote-Arbeit: Anfragen in der App oder im Miniprogramm diktieren und in Text umwandeln.']
    };
    Object.entries(remoteOfficeTranslations).forEach(([language, labels]) => {
        Object.assign(chatTranslations[language], { remoteOfficeLabel: labels[0], remoteOfficeTitle: labels[1], remoteOfficeVoiceHint: labels[2] });
    });

    /** 缓存低命中解决方案文案，动态弹窗打开时按当前语言读取。 */
    Object.assign(chatTranslations.en, { cacheSolutionLink: 'Solution', cacheSolutionTitle: 'Improve prompt cache hits', cacheSolutionSteps: 'Cache hit rate is below 80%. In the provider list, choose View Models, find “{model}”, select Edit, enable Explicit Prompt Cache, and save.', cacheSolutionSettings: 'Open extension settings', cacheSolutionSessionHint: 'The current session_id is used automatically as the cache key; no manual value is needed.', cacheSolutionCaveat: 'The first request warms the cache. A 30-minute expiry, prefix changes, or a short static prefix can still reduce hits; enabling it does not guarantee 80%.', cacheSolutionUnknownModel: 'the model used for this response', cacheSolutionClose: 'Got it' });
    Object.assign(chatTranslations['zh-cn'], { cacheSolutionLink: '解决方案', cacheSolutionTitle: '提高提示缓存命中率', cacheSolutionSteps: '缓存命中率低于 80%。请在提供商列表中点击“查看模型”，找到“{model}”，点击“编辑”，开启“显式缓存”并保存。', cacheSolutionSettings: '打开扩展设置', cacheSolutionSessionHint: '缓存键自动使用当前会话的 session_id，无需手填。', cacheSolutionCaveat: '首次请求需要预热；30 分钟过期、前缀变化或静态前缀较短仍可能低命中，开启后不保证达到 80%。', cacheSolutionUnknownModel: '本次响应使用的模型', cacheSolutionClose: '知道了' });
    Object.assign(chatTranslations['zh-tw'], { cacheSolutionLink: '解決方案', cacheSolutionTitle: '提高提示快取命中率', cacheSolutionSteps: '快取命中率低於 80%。請在提供者清單點擊「查看模型」，找到「{model}」，點擊「編輯」，開啟「顯式快取」並儲存。', cacheSolutionSettings: '開啟擴充功能設定', cacheSolutionSessionHint: '快取鍵會自動使用目前會話的 session_id，無需手動填寫。', cacheSolutionCaveat: '首次請求需要預熱；30 分鐘過期、前綴變化或靜態前綴較短仍可能低命中，開啟後不保證達到 80%。', cacheSolutionUnknownModel: '本次回應使用的模型', cacheSolutionClose: '知道了' });
    Object.assign(chatTranslations.ko, { cacheSolutionLink: '해결 방법', cacheSolutionTitle: '프롬프트 캐시 적중률 개선', cacheSolutionSteps: '캐시 적중률이 80% 미만입니다. 공급자 목록에서 모델 보기를 누르고 “{model}”을 찾아 편집을 선택한 뒤 명시적 프롬프트 캐시를 켜고 저장하세요.', cacheSolutionSettings: '확장 설정 열기', cacheSolutionSessionHint: '현재 session_id가 캐시 키로 자동 사용되므로 직접 입력할 필요가 없습니다.', cacheSolutionCaveat: '첫 요청은 캐시를 예열합니다. 30분 만료, 접두사 변경 또는 짧은 정적 접두사로 적중률이 낮을 수 있으며 80%를 보장하지 않습니다.', cacheSolutionUnknownModel: '이 응답에 사용된 모델', cacheSolutionClose: '확인' });
    Object.assign(chatTranslations.ja, { cacheSolutionLink: '解決策', cacheSolutionTitle: 'プロンプトキャッシュのヒット率を改善', cacheSolutionSteps: 'キャッシュヒット率が 80% 未満です。プロバイダー一覧で「モデルを表示」を開き、“{model}” を編集して「明示的プロンプトキャッシュ」を有効にし、保存してください。', cacheSolutionSettings: '拡張機能の設定を開く', cacheSolutionSessionHint: '現在の session_id がキャッシュキーとして自動使用され、手入力は不要です。', cacheSolutionCaveat: '初回はキャッシュをウォームアップします。30 分の期限、プレフィックス変更、短い静的プレフィックスではヒット率が低くなり、80% は保証されません。', cacheSolutionUnknownModel: 'この応答で使用したモデル', cacheSolutionClose: '了解' });
    Object.assign(chatTranslations.fr, { cacheSolutionLink: 'Solution', cacheSolutionTitle: 'Améliorer le taux de cache', cacheSolutionSteps: 'Le taux de cache est inférieur à 80 %. Dans la liste des fournisseurs, ouvrez les modèles, trouvez « {model} », modifiez-le, activez le cache de prompt explicite et enregistrez.', cacheSolutionSettings: 'Ouvrir les paramètres de l’extension', cacheSolutionSessionHint: 'Le session_id actuel est utilisé automatiquement comme clé ; aucune saisie manuelle.', cacheSolutionCaveat: 'La première requête préchauffe le cache. Une expiration de 30 minutes, un préfixe modifié ou court peut réduire le taux ; 80 % n’est pas garanti.', cacheSolutionUnknownModel: 'le modèle utilisé pour cette réponse', cacheSolutionClose: 'Compris' });
    Object.assign(chatTranslations.de, { cacheSolutionLink: 'Lösung', cacheSolutionTitle: 'Prompt-Cache-Trefferquote verbessern', cacheSolutionSteps: 'Die Cache-Trefferquote liegt unter 80 %. Öffnen Sie in der Anbieterliste die Modelle, bearbeiten Sie „{model}“, aktivieren Sie den expliziten Prompt-Cache und speichern Sie.', cacheSolutionSettings: 'Erweiterungseinstellungen öffnen', cacheSolutionSessionHint: 'Die aktuelle session_id wird automatisch als Cache-Schlüssel verwendet; keine Eingabe nötig.', cacheSolutionCaveat: 'Die erste Anfrage wärmt den Cache auf. 30 Minuten Ablauf, Präfixänderungen oder kurze statische Präfixe können Treffer senken; 80 % sind nicht garantiert.', cacheSolutionUnknownModel: 'das für diese Antwort verwendete Modell', cacheSolutionClose: 'Verstanden' });

    // 复制成功后跟在对号图标后面的提示文案。
    Object.assign(chatTranslations.en, { copySuccess: 'Copied' });
    Object.assign(chatTranslations['zh-cn'], { copySuccess: '复制成功' });
    Object.assign(chatTranslations['zh-tw'], { copySuccess: '複製成功' });
    Object.assign(chatTranslations.ko, { copySuccess: '복사됨' });
    Object.assign(chatTranslations.ja, { copySuccess: 'コピーしました' });
    Object.assign(chatTranslations.fr, { copySuccess: 'Copié' });
    Object.assign(chatTranslations.de, { copySuccess: 'Kopiert' });

    /** 补齐重发编辑态动态文案，避免静态翻译长行继续膨胀。 */
    Object.assign(chatTranslations.en, {
        resendConfirm: 'Send edited message',
        resendCancel: 'Cancel resend editing',
        resendEditorAria: 'Edit message before resending'
    });
    Object.assign(chatTranslations['zh-cn'], {
        resendConfirm: '发送修改后的消息',
        resendCancel: '取消重发编辑',
        resendEditorAria: '编辑后重发消息'
    });
    /** Compact title actions reuse the existing conversation dialog in sidebar and editor chats. */
    const titleActionLabels = { en: 'Edit title', 'zh-cn': '编辑标题', 'zh-tw': '編輯標題', ko: '제목 편집', ja: 'タイトル編集', fr: 'Modifier le titre', de: 'Titel ändern' };
    Object.entries(titleActionLabels).forEach(([language, label]) => { chatTranslations[language].sessionTitleEditAction = label; });
    /** 左右聊天的帮助按钮、悬停提示与无障碍名称跟随现有七语言设置。 */
    const helpActionLabels = {
        en: ['Help', 'Open the help website'],
        'zh-cn': ['帮助', '直接打开帮助官网'],
        'zh-tw': ['說明', '直接開啟說明官網'],
        ja: ['ヘルプ', 'ヘルプサイトを開く'],
        ko: ['도움말', '도움말 웹사이트 열기'],
        fr: ['Aide', 'Ouvrir le site d’aide'],
        de: ['Hilfe', 'Hilfewebsite öffnen']
    };
    Object.entries(helpActionLabels).forEach(([language, labels]) => {
        Object.assign(chatTranslations[language], { helpLabel: labels[0], helpTitle: labels[1] });
    });
    /** “重启 CLI”复用现有中转与 CLI 重启流程，并在当前会话展示进度。 */
    const restartActionLabels = {
        en: ['Restart CLI', 'Restart this conversation’s relay and CLI; show progress in chat'],
        'zh-cn': ['重启 CLI', '重启当前会话的中转和 CLI，在聊天中显示进度'],
        'zh-tw': ['重啟 CLI', '重新啟動目前會話的中轉與 CLI，在聊天中顯示進度'],
        ja: ['CLI を再起動', 'この会話のリレーと CLI を再起動し、会話内に進捗を表示'],
        ko: ['CLI 재시작', '현재 대화의 릴레이와 CLI를 재시작하고 진행 상황 표시'],
        fr: ['Redémarrer le CLI', 'Redémarrer le relais et le CLI de cette conversation ; afficher la progression dans le chat'],
        de: ['CLI neu starten', 'Relay und CLI dieser Unterhaltung neu starten; Fortschritt im Chat anzeigen']
    };
    Object.entries(restartActionLabels).forEach(([language, labels]) => {
        Object.assign(chatTranslations[language], { restartCliLabel: labels[0], restartCliTitle: labels[1] });
    });
    /** 补齐会话标题编辑弹窗文案。 */
    Object.assign(chatTranslations.en, {
        sessionTitleEditLabel: 'Edit conversation title', confirm: 'OK', cancel: 'Cancel'
    });
    Object.assign(chatTranslations['zh-cn'], {
        sessionTitleEditLabel: '修改会话标题', confirm: '确定', cancel: '取消'
    });
    Object.assign(chatTranslations['zh-tw'], {
        sessionTitleEditLabel: '修改會話標題', confirm: '確定', cancel: '取消'
    });
    Object.assign(chatTranslations.ko, {
        sessionTitleEditLabel: '대화 제목 편집', confirm: '확인', cancel: '취소'
    });
    Object.assign(chatTranslations.ja, {
        sessionTitleEditLabel: '会話タイトルを編集', confirm: 'OK', cancel: 'キャンセル'
    });
    Object.assign(chatTranslations.fr, {
        sessionTitleEditLabel: 'Modifier le titre de la conversation', confirm: 'OK', cancel: 'Annuler'
    });
    Object.assign(chatTranslations.de, {
        sessionTitleEditLabel: 'Gesprächstitel bearbeiten', confirm: 'OK', cancel: 'Abbrechen'
    });
    /** 补齐任务流顶部 Todo 状态卡片文案，避免静态翻译长行继续膨胀。 */
    Object.assign(chatTranslations.en, {
        taskTodoTitle: 'Task flow',
        taskTodoToggleAria: 'Expand or collapse task flow',
        taskTodoRetry: 'Retry workflow creation',
        taskTodoStatusPending: 'Pending',
        taskTodoStatusInProgress: 'In progress',
        taskTodoStatusCompleted: 'Completed',
        taskTodoStatusBlocked: 'Blocked'
    });
    Object.assign(chatTranslations['zh-cn'], {
        taskTodoTitle: '任务流',
        taskTodoToggleAria: '展开或收起任务流',
        taskTodoRetry: '重试创建任务流',
        taskTodoStatusPending: '待执行',
        taskTodoStatusInProgress: '进行中',
        taskTodoStatusCompleted: '已完成',
        taskTodoStatusBlocked: '受阻'
    });
    Object.assign(chatTranslations['zh-tw'], {
        taskTodoTitle: '任務流程',
        taskTodoToggleAria: '展開或收合任務流程',
        taskTodoRetry: '重新建立任務流程',
        taskTodoStatusPending: '待執行',
        taskTodoStatusInProgress: '進行中',
        taskTodoStatusCompleted: '已完成',
        taskTodoStatusBlocked: '受阻'
    });
    Object.assign(chatTranslations.ko, {
        taskTodoTitle: '작업 흐름',
        taskTodoToggleAria: '작업 흐름 접기/펼치기',
        taskTodoRetry: '작업 흐름 만들기 재시도',
        taskTodoStatusPending: '대기 중',
        taskTodoStatusInProgress: '진행 중',
        taskTodoStatusCompleted: '완료',
        taskTodoStatusBlocked: '차단됨'
    });
    Object.assign(chatTranslations.ja, {
        taskTodoTitle: 'タスクフロー',
        taskTodoToggleAria: 'タスクフローを展開/折りたたみ',
        taskTodoRetry: 'タスクフローの作成を再試行',
        taskTodoStatusPending: '待機中',
        taskTodoStatusInProgress: '実行中',
        taskTodoStatusCompleted: '完了',
        taskTodoStatusBlocked: 'ブロック中'
    });
    Object.assign(chatTranslations.fr, {
        taskTodoTitle: 'Plan de tâches',
        taskTodoToggleAria: 'Déplier ou replier le plan de tâches',
        taskTodoRetry: 'Réessayer de créer le plan',
        taskTodoStatusPending: 'En attente',
        taskTodoStatusInProgress: 'En cours',
        taskTodoStatusCompleted: 'Terminée',
        taskTodoStatusBlocked: 'Bloquée'
    });
    Object.assign(chatTranslations.de, {
        taskTodoTitle: 'Aufgabenablauf',
        taskTodoToggleAria: 'Aufgabenablauf ein-/ausklappen',
        taskTodoRetry: 'Aufgabenablauf erneut erstellen',
        taskTodoStatusPending: 'Ausstehend',
        taskTodoStatusInProgress: 'In Arbeit',
        taskTodoStatusCompleted: 'Erledigt',
        taskTodoStatusBlocked: 'Blockiert'
    });

    /** 补齐 Claude 原生 TodoWrite footer 面板文案。 */
    Object.assign(chatTranslations.en, {
        claudeTodoTitle: 'Claude Todos',
        claudeTodoToggleAria: 'Toggle Claude TodoWrite todos'
    });
    Object.assign(chatTranslations['zh-cn'], {
        claudeTodoTitle: 'Claude 待办',
        claudeTodoToggleAria: '展开/折叠 Claude TodoWrite 待办'
    });
    Object.assign(chatTranslations['zh-tw'], {
        claudeTodoTitle: 'Claude 待辦',
        claudeTodoToggleAria: '展開/收合 Claude TodoWrite 待辦'
    });
    Object.assign(chatTranslations.ko, {
        claudeTodoTitle: 'Claude 할 일',
        claudeTodoToggleAria: 'Claude TodoWrite 할 일 접기/펼치기'
    });
    Object.assign(chatTranslations.ja, {
        claudeTodoTitle: 'Claude Todo',
        claudeTodoToggleAria: 'Claude TodoWrite の Todo を展開/折りたたみ'
    });
    Object.assign(chatTranslations.fr, {
        claudeTodoTitle: 'Tâches Claude',
        claudeTodoToggleAria: 'Déplier/replier les tâches TodoWrite de Claude'
    });
    Object.assign(chatTranslations.de, {
        claudeTodoTitle: 'Claude-Aufgaben',
        claudeTodoToggleAria: 'Claude TodoWrite-Todos ein-/ausklappen'
    });

    /** 浏览器自动放行提示：点击后开启 chat.tools.global.autoApprove，免去每次「Open Browser Page?」确认。 */
    Object.assign(chatTranslations.en, {
        browserAutoApproveHint: 'Skip browser confirmation',
        browserAutoApproveHintTitle: 'Enabling this turns on workbench.browser.enableChatTools and chat.tools.global.autoApprove so VS Code stops asking to confirm every browser page. Note: this auto-approves ALL agent tools (including writing files and running commands) — only enable on a trusted local machine.',
        browserAutoApproveConfirmTitle: 'Skip browser confirmation?',
        browserAutoApproveConfirmOk: 'Enable',
        browserAutoApproveConfirmCancel: 'Cancel'
    });
    Object.assign(chatTranslations['zh-cn'], {
        browserAutoApproveHint: '免去浏览器确认',
        browserAutoApproveHintTitle: '开启后会打开 workbench.browser.enableChatTools 和 chat.tools.global.autoApprove，免去每次打开浏览器页面的「Open Browser Page?」确认。注意：会自动放行所有 agent 工具（含写文件、执行命令），建议仅在信任的本机环境开启。',
        browserAutoApproveConfirmTitle: '免去浏览器确认弹窗？',
        browserAutoApproveConfirmOk: '开启',
        browserAutoApproveConfirmCancel: '取消'
    });
    Object.assign(chatTranslations['zh-tw'], {
        browserAutoApproveHint: '免去瀏覽器確認',
        browserAutoApproveHintTitle: '開啟後會打開 workbench.browser.enableChatTools 和 chat.tools.global.autoApprove，免去每次開啟瀏覽器頁面的「Open Browser Page?」確認。注意：會自動放行所有 agent 工具（含寫檔案、執行命令），建議僅在信任的本機環境開啟。',
        browserAutoApproveConfirmTitle: '免去瀏覽器確認彈窗？',
        browserAutoApproveConfirmOk: '開啟',
        browserAutoApproveConfirmCancel: '取消'
    });
    Object.assign(chatTranslations.ko, {
        browserAutoApproveHint: '브라우저 확인 생략',
        browserAutoApproveHintTitle: '활성화하면 workbench.browser.enableChatTools와 chat.tools.global.autoApprove가 켜져 VS Code가 매번 브라우저 페이지 열기를 확인하지 않습니다. 주의: 모든 에이전트 도구(파일 쓰기, 명령 실행 포함)를 자동 승인하므로 신뢰할 수 있는 로컬 환경에서만 켜세요.',
        browserAutoApproveConfirmTitle: '브라우저 확인을 생략할까요?',
        browserAutoApproveConfirmOk: '켜기',
        browserAutoApproveConfirmCancel: '취소'
    });
    Object.assign(chatTranslations.ja, {
        browserAutoApproveHint: 'ブラウザ確認を省略',
        browserAutoApproveHintTitle: '有効にすると workbench.browser.enableChatTools と chat.tools.global.autoApprove がオンになり、ブラウザページを開くたびの確認が省略されます。注意: すべてのエージェントツール（ファイル書き込みやコマンド実行を含む）が自動承認されるため、信頼できるローカル環境でのみ有効にしてください。',
        browserAutoApproveConfirmTitle: 'ブラウザ確認を省略しますか？',
        browserAutoApproveConfirmOk: '有効化',
        browserAutoApproveConfirmCancel: 'キャンセル'
    });
    Object.assign(chatTranslations.fr, {
        browserAutoApproveHint: 'Ignorer la confirmation du navigateur',
        browserAutoApproveHintTitle: 'L’activation active workbench.browser.enableChatTools et chat.tools.global.autoApprove afin que VS Code cesse de demander confirmation à chaque page du navigateur. Remarque : cela approuve automatiquement TOUS les outils agent (y compris l’écriture de fichiers et l’exécution de commandes) — à activer uniquement sur une machine locale de confiance.',
        browserAutoApproveConfirmTitle: 'Ignorer la confirmation du navigateur ?',
        browserAutoApproveConfirmOk: 'Activer',
        browserAutoApproveConfirmCancel: 'Annuler'
    });
    Object.assign(chatTranslations.de, {
        browserAutoApproveHint: 'Browser-Bestätigung überspringen',
        browserAutoApproveHintTitle: 'Beim Aktivieren werden workbench.browser.enableChatTools und chat.tools.global.autoApprove eingeschaltet, damit VS Code nicht jede Browser-Seite bestätigen lässt. Hinweis: Dadurch werden ALLE Agent-Werkzeuge automatisch genehmigt (einschließlich Dateien schreiben und Befehle ausführen) — nur auf einem vertrauenswürdigen lokalen Rechner aktivieren.',
        browserAutoApproveConfirmTitle: 'Browser-Bestätigung überspringen?',
        browserAutoApproveConfirmOk: 'Aktivieren',
        browserAutoApproveConfirmCancel: 'Abbrechen'
    });

    /** 补齐任务流恢复对话框文案：继续/清除/稍后三按钮。 */
    Object.assign(chatTranslations.en, {
        restoreTitle: 'Resume unfinished task flow?',
        restoreDesc: 'An unfinished task flow was found in this workspace. Continue it, or clear it.',
        restoreContinue: 'Continue',
        restoreClear: 'Clear',
        restoreDismiss: 'Later'
    });
    Object.assign(chatTranslations['zh-cn'], {
        restoreTitle: '恢复未完成的任务流？',
        restoreDesc: '在当前工作区发现一个未完成的任务流，可以继续推进，或清除它。',
        restoreContinue: '继续',
        restoreClear: '清除',
        restoreDismiss: '稍后'
    });
    Object.assign(chatTranslations['zh-tw'], {
        restoreTitle: '恢復未完成的任務流？',
        restoreDesc: '在目前工作區發現一個未完成的任務流，可以繼續推進，或清除它。',
        restoreContinue: '繼續',
        restoreClear: '清除',
        restoreDismiss: '稍後'
    });
    Object.assign(chatTranslations.ko, {
        restoreTitle: '완료되지 않은 작업 흐름을 재개할까요?',
        restoreDesc: '이 작업 영역에서 완료되지 않은 작업 흐름을 발견했습니다. 계속하거나 지울 수 있습니다.',
        restoreContinue: '계속',
        restoreClear: '지우기',
        restoreDismiss: '나중에'
    });
    Object.assign(chatTranslations.ja, {
        restoreTitle: '未完了のタスクフローを再開しますか？',
        restoreDesc: 'このワークスペースに未完了のタスクフローが見つかりました。続行するか、クリアできます。',
        restoreContinue: '続行',
        restoreClear: 'クリア',
        restoreDismiss: '後で'
    });
    Object.assign(chatTranslations.fr, {
        restoreTitle: 'Reprendre le flux de tâches inachevé ?',
        restoreDesc: 'Un flux de tâches inachevé a été trouvé dans cet espace de travail. Continuez-le ou effacez-le.',
        restoreContinue: 'Continuer',
        restoreClear: 'Effacer',
        restoreDismiss: 'Plus tard'
    });
    Object.assign(chatTranslations.de, {
        restoreTitle: 'Unfertigen Aufgabenfluss fortsetzen?',
        restoreDesc: 'In diesem Arbeitsbereich wurde ein unfertiger Aufgabenfluss gefunden. Fortsetzen oder löschen.',
        restoreContinue: 'Fortsetzen',
        restoreClear: 'Löschen',
        restoreDismiss: 'Später'
    });

    /** 补齐顶部模型条、模型选择弹窗 UI 文案（任务流模型方案：普通/任务流/压缩三栏）。 */
    Object.assign(chatTranslations.en, {
        modelsBarNormal: 'Normal:', modelsBarTaskFlow: 'Task flow:', openModelPicker: 'Choose models',
        pickerTitle: 'Select Chat models', pickerNormalSection: 'Normal task model', pickerTaskFlowSection: 'Task flow model', pickerCompactionSection: 'Compaction model',
        pickerCacheTtlSection: 'Prompt cache TTL', pickerCacheTtlDefault: 'Default (follow client)', pickerCacheTtl5m: '5 minutes', pickerCacheTtl1h: '1 hour', pickerCacheTtlHint: 'If requests error, switch back to Default.',
        pickerSave: 'Save and restart CLI', pickerCancel: 'Cancel',
        taskFlowNotConfigured: 'Not configured (follow normal model)', taskFlowNotConfiguredToast: 'Task flow model is not configured. Open the model picker to select one.',
        compactionNotConfigured: '(Use normal model for compaction)'
    });
    Object.assign(chatTranslations['zh-cn'], {
        modelsBarNormal: '普通：', modelsBarTaskFlow: '任务流：', openModelPicker: '选择模型',
        pickerTitle: '选择 Chat 模型', pickerNormalSection: '普通任务模型', pickerTaskFlowSection: '任务流模型', pickerCompactionSection: '压缩模型',
        pickerCacheTtlSection: '提示词缓存时长', pickerCacheTtlDefault: '默认（沿用客户端）', pickerCacheTtl5m: '5 分钟', pickerCacheTtl1h: '1 小时', pickerCacheTtlHint: '如果请求报错，切回默认。',
        pickerSave: '保存并重启 CLI', pickerCancel: '取消',
        taskFlowNotConfigured: '未配置（沿用普通模型）', taskFlowNotConfiguredToast: '尚未配置任务流模型，请在「选择模型」弹窗中选择。',
        compactionNotConfigured: '（压缩时使用普通模型）'
    });
    Object.assign(chatTranslations['zh-tw'], {
        modelsBarNormal: '一般：', modelsBarTaskFlow: '任務流：', openModelPicker: '選擇模型',
        pickerTitle: '選擇 Chat 模型', pickerNormalSection: '一般任務模型', pickerTaskFlowSection: '任務流模型', pickerCompactionSection: '壓縮模型',
        pickerCacheTtlSection: '提示詞快取時長', pickerCacheTtlDefault: '預設（沿用用戶端）', pickerCacheTtl5m: '5 分鐘', pickerCacheTtl1h: '1 小時', pickerCacheTtlHint: '若請求發生錯誤，請切回預設。',
        pickerSave: '儲存並重新啟動 CLI', pickerCancel: '取消',
        taskFlowNotConfigured: '未設定（沿用一般模型）', taskFlowNotConfiguredToast: '尚未設定任務流模型，請在「選擇模型」對話框中選擇。',
        compactionNotConfigured: '（壓縮時使用一般模型）'
    });
    Object.assign(chatTranslations.ko, {
        modelsBarNormal: '일반:', modelsBarTaskFlow: '태스크 플로우:', openModelPicker: '모델 선택',
        pickerTitle: 'Chat 모델 선택', pickerNormalSection: '일반 작업 모델', pickerTaskFlowSection: '태스크 플로우 모델', pickerCompactionSection: '압축 모델',
        pickerCacheTtlSection: '프롬프트 캐시 TTL', pickerCacheTtlDefault: '기본값(클라이언트 따름)', pickerCacheTtl5m: '5분', pickerCacheTtl1h: '1시간', pickerCacheTtlHint: '요청이 오류가 나면 기본값으로 되돌리세요.',
        pickerSave: '저장 후 CLI 재시작', pickerCancel: '취소',
        taskFlowNotConfigured: '미설정(일반 모델 따름)', taskFlowNotConfiguredToast: '태스크 플로우 모델이 설정되지 않았습니다. 모델 선택 대화 상자에서 선택하세요.',
        compactionNotConfigured: '(압축 시 일반 모델 사용)'
    });
    Object.assign(chatTranslations.ja, {
        modelsBarNormal: '通常:', modelsBarTaskFlow: 'タスクフロー:', openModelPicker: 'モデルを選択',
        pickerTitle: 'Chat モデルを選択', pickerNormalSection: '通常タスクモデル', pickerTaskFlowSection: 'タスクフローモデル', pickerCompactionSection: '圧縮モデル',
        pickerCacheTtlSection: 'プロンプトキャッシュ TTL', pickerCacheTtlDefault: 'デフォルト（クライアントに従う）', pickerCacheTtl5m: '5 分', pickerCacheTtl1h: '1 時間', pickerCacheTtlHint: 'リクエストがエラーになる場合はデフォルトに戻してください。',
        pickerSave: '保存して CLI を再起動', pickerCancel: 'キャンセル',
        taskFlowNotConfigured: '未設定（通常モデルに従う）', taskFlowNotConfiguredToast: 'タスクフローモデルが設定されていません。モデル選択ダイアログで選択してください。',
        compactionNotConfigured: '（圧縮時は通常モデルを使用）'
    });
    Object.assign(chatTranslations.fr, {
        modelsBarNormal: 'Normal :', modelsBarTaskFlow: 'Flux de tâche :', openModelPicker: 'Choisir les modèles',
        pickerTitle: 'Sélectionner les modèles Chat', pickerNormalSection: 'Modèle de tâche normal', pickerTaskFlowSection: 'Modèle de flux de tâche', pickerCompactionSection: 'Modèle de compression',
        pickerCacheTtlSection: 'TTL du cache de prompt', pickerCacheTtlDefault: 'Par défaut (suivre le client)', pickerCacheTtl5m: '5 minutes', pickerCacheTtl1h: '1 heure', pickerCacheTtlHint: 'En cas d’erreur de requête, revenez à Par défaut.',
        pickerSave: 'Enregistrer et redémarrer le CLI', pickerCancel: 'Annuler',
        taskFlowNotConfigured: 'Non configuré (suivre le modèle normal)', taskFlowNotConfiguredToast: 'Le modèle de flux de tâche n’est pas configuré. Choisissez-en un dans le sélecteur de modèles.', compactionNotConfigured: '(Utiliser le modèle normal pour la compression)'
    });
    Object.assign(chatTranslations.de, {
        modelsBarNormal: 'Normal:', modelsBarTaskFlow: 'Task-Flow:', openModelPicker: 'Modelle wählen',
        pickerTitle: 'Chat-Modelle auswählen', pickerNormalSection: 'Normales Aufgabenmodell', pickerTaskFlowSection: 'Task-Flow-Modell', pickerCompactionSection: 'Komprimierungsmodell',
        pickerCacheTtlSection: 'Prompt-Cache-TTL', pickerCacheTtlDefault: 'Standard (Client folgen)', pickerCacheTtl5m: '5 Minuten', pickerCacheTtl1h: '1 Stunde', pickerCacheTtlHint: 'Bei Anfragefehlern auf Standard zurückschalten.',
        pickerSave: 'Speichern und CLI neu starten', pickerCancel: 'Abbrechen',
        taskFlowNotConfigured: 'Nicht konfiguriert (normales Modell verwenden)', taskFlowNotConfiguredToast: 'Das Task-Flow-Modell ist nicht konfiguriert. Bitte wählen Sie eines im Modell-Auswahldialog.', compactionNotConfigured: '(Normales Modell zur Komprimierung verwenden)'
    });

    /** Localized model-picker descriptions are presentation-only; they never alter save or cache behavior. */
    const modelPickerDescriptions = {
        en: ['Choose a model for each stage of this conversation.', 'For everyday conversation and coding.', 'Optional. Follows the normal model when unset.', 'Optional. Creates context summaries during compaction.', 'Uses the client default unless you choose a duration.', 'Saving model choices restarts this chat’s CLI.', 'Close model picker'],
        'zh-cn': ['为当前会话的不同阶段选择合适的模型。', '用于日常对话与代码任务。', '可选；未配置时沿用普通模型。', '可选；用于压缩上下文时生成摘要。', '不指定时沿用客户端的缓存设置。', '保存模型选择后，将重启当前会话的 CLI。', '关闭模型选择'],
        'zh-tw': ['為目前會話的不同階段選擇合適的模型。', '用於日常對話與程式碼任務。', '選填；未設定時沿用一般模型。', '選填；用於壓縮上下文時產生摘要。', '未指定時沿用用戶端的快取設定。', '儲存模型選擇後，將重新啟動目前會話的 CLI。', '關閉模型選擇'],
        ja: ['この会話の各段階で使用するモデルを選択します。', '通常の会話とコーディングに使用します。', '任意。未設定の場合は通常モデルを使用します。', '任意。コンテキスト圧縮時の要約に使用します。', '未指定の場合はクライアントの設定を使用します。', 'モデルを保存すると、この会話の CLI が再起動します。', 'モデル選択を閉じる'],
        ko: ['현재 대화의 각 단계에 사용할 모델을 선택하세요.', '일상 대화와 코딩에 사용합니다.', '선택 사항. 미설정 시 일반 모델을 사용합니다.', '선택 사항. 컨텍스트 압축 요약에 사용합니다.', '미지정 시 클라이언트 캐시 설정을 따릅니다.', '모델 선택을 저장하면 현재 대화의 CLI가 재시작됩니다.', '모델 선택 닫기'],
        fr: ['Choisissez un modèle pour chaque étape de cette conversation.', 'Pour les échanges courants et le code.', 'Facultatif. Utilise le modèle normal si non défini.', 'Facultatif. Résume le contexte lors de la compression.', 'Utilise le réglage du client si aucune durée n’est choisie.', 'Enregistrer les modèles redémarre le CLI de ce chat.', 'Fermer le sélecteur de modèles'],
        de: ['Wählen Sie ein Modell für jede Phase dieser Unterhaltung.', 'Für normale Gespräche und Programmieraufgaben.', 'Optional. Ohne Auswahl wird das normale Modell verwendet.', 'Optional. Erstellt Zusammenfassungen bei der Komprimierung.', 'Ohne Auswahl gilt die Cache-Einstellung des Clients.', 'Das Speichern der Modelle startet die CLI dieses Chats neu.', 'Modellauswahl schließen']
    };
    Object.entries(modelPickerDescriptions).forEach(([language, values]) => {
        Object.assign(chatTranslations[language], { pickerDescription: values[0], pickerNormalHint: values[1], pickerTaskFlowHint: values[2],
            pickerCompactionHint: values[3], pickerCacheHint: values[4], pickerRestartHint: values[5], pickerClose: values[6] });
    });

    /** Localized timing labels explain existing behavior; cancelling never reverts an immediate cache update. */
    const modelPickerTimingLabels = {
        en: ['On save', 'Immediate', 'Changes apply immediately, even if you cancel this dialog.'],
        'zh-cn': ['保存后生效', '立即生效', '修改后立即生效，取消弹窗也会保留。'],
        'zh-tw': ['儲存後生效', '立即生效', '修改後立即生效，取消視窗也會保留。'],
        ja: ['保存後に適用', '即時適用', '変更はすぐに適用され、キャンセルしても保持されます。'],
        ko: ['저장 시 적용', '즉시 적용', '변경 사항은 즉시 적용되며 취소해도 유지됩니다.'],
        fr: ['Après enregistrement', 'Immédiat', 'Les changements s’appliquent immédiatement, même en cas d’annulation.'],
        de: ['Nach dem Speichern', 'Sofort', 'Änderungen gelten sofort und bleiben auch beim Abbrechen erhalten.']
    };
    Object.entries(modelPickerTimingLabels).forEach(([language, values]) => {
        Object.assign(chatTranslations[language], { pickerOnSave: values[0], pickerImmediate: values[1], pickerCacheImmediateHint: values[2] });
    });

    /** 补齐上下文窗口弹层文案。 */
    Object.assign(chatTranslations.en, {
        contextWindowTitle: 'Context window',
        contextWindowReserved: 'Reserved for response',
        contextWindowCompact: 'Compact conversation'
    });
    Object.assign(chatTranslations['zh-cn'], {
        contextWindowTitle: '上下文窗口',
        contextWindowReserved: '保留用于响应',
        contextWindowCompact: '压缩对话'
    });
    Object.assign(chatTranslations['zh-tw'], {
        contextWindowTitle: '上下文視窗',
        contextWindowReserved: '保留給回應',
        contextWindowCompact: '壓縮對話'
    });
    Object.assign(chatTranslations.ko, {
        contextWindowTitle: '컨텍스트 창',
        contextWindowReserved: '응답용 예약',
        contextWindowCompact: '대화 압축'
    });
    Object.assign(chatTranslations.ja, {
        contextWindowTitle: 'コンテキストウィンドウ',
        contextWindowReserved: '応答用に予約',
        contextWindowCompact: '会話を圧縮'
    });
    Object.assign(chatTranslations.fr, {
        contextWindowTitle: 'Fenêtre de contexte',
        contextWindowReserved: 'Réservé pour la réponse',
        contextWindowCompact: 'Compacter la conversation'
    });
    Object.assign(chatTranslations.de, {
        contextWindowTitle: 'Kontextfenster',
        contextWindowReserved: 'Für Antwort reserviert',
        contextWindowCompact: 'Konversation komprimieren'
    });

    /** 空会话远程办公卡片的标题、使用步骤和操作文案，覆盖七种界面语言。 */
    const remoteOfficeGuideCopy = {
        en: ['Remote Office is available', 'Click Remote Office below the message box, sign in, and link this folder.', 'View conversations, send tasks, and stop a running reply from the web, Android app, or WeChat mini program (mainland China route).', 'Tasks run on the linked computer. Keep VS Code open and online.', 'Dismiss', 'View the Remote Office guide →'],
        'zh-cn': ['支持远程办公', '点击输入框下方的「远程办公」，登录并绑定当前目录。', '通过网页、安卓 APP 或微信小程序（中国大陆线路）查看对话、发送任务和停止生成。', '任务在绑定的电脑上运行，请保持 VS Code 在线。', '关闭', '查看远程办公使用介绍 →'],
        'zh-tw': ['支援遠端辦公', '點擊輸入框下方的「遠端辦公」，登入並綁定目前的資料夾。', '透過網頁、Android APP 或微信小程式（中國大陸線路）查看對話、傳送任務和停止生成。', '任務在綁定的電腦上執行，請保持 VS Code 連線。', '關閉', '查看遠端辦公使用介紹 →'],
        ko: ['원격 근무 지원', '입력란 아래의 원격 근무를 클릭하고 로그인한 후 현재 폴더를 연결하세요.', '웹, Android 앱 또는 WeChat 미니 프로그램(중국 본토 경로)에서 대화를 보고 작업을 보내거나 응답을 중지할 수 있습니다.', '작업은 연결된 컴퓨터에서 실행되므로 VS Code를 열어 두고 인터넷에 연결하세요.', '닫기', '원격 근무 사용 안내 보기 →'],
        ja: ['リモートワークに対応', '入力欄の下にある「リモートワーク」をクリックし、ログインして現在のフォルダーを連携します。', 'Web、Android アプリ、または WeChat ミニプログラム（中国本土ルート）から会話の確認、タスクの送信、応答の停止ができます。', 'タスクは連携先の PC で実行されます。VS Code を起動し、オンラインにしておいてください。', '閉じる', 'リモートワークの使い方を見る →'],
        fr: ['Le télétravail est disponible', 'Cliquez sur Télétravail sous la zone de saisie, connectez-vous et associez ce dossier.', 'Consultez vos conversations, envoyez des tâches et arrêtez une réponse depuis le Web, l’application Android ou le mini-programme WeChat (accès Chine continentale).', 'Les tâches s’exécutent sur l’ordinateur associé. Gardez VS Code ouvert et connecté.', 'Fermer', 'Voir le guide du télétravail →'],
        de: ['Remote-Arbeit wird unterstützt', 'Klicken Sie unter dem Eingabefeld auf Remote-Arbeit, melden Sie sich an und verbinden Sie diesen Ordner.', 'Lesen Sie Chats, senden Sie Aufgaben und stoppen Sie Antworten im Web, in der Android-App oder im WeChat-Miniprogramm (Zugang für Festlandchina).', 'Aufgaben laufen auf dem verbundenen Computer. Lassen Sie VS Code geöffnet und online.', 'Schließen', 'Anleitung zur Remote-Arbeit ansehen →']
    };
    for (const [language, [title, step1, step2, step3, dismiss, link]] of Object.entries(remoteOfficeGuideCopy)) {
        Object.assign(chatTranslations[language], { remoteOfficeGuideTitle: title, remoteOfficeGuideStep1: step1, remoteOfficeGuideStep2: step2, remoteOfficeGuideStep3: step3, remoteOfficeGuideDismiss: dismiss, remoteOfficeGuideLink: link });
    }
    /** 请求统计文案覆盖全部现有界面语言。 */
    var usageTranslations = {
        en: ['Uncached input', 'Cache read', 'Cache write', 'Output', 'Cache hit', 'Request interrupted / usage may be incomplete'],
        'zh-cn': ['未缓存输入', '缓存读取', '缓存写入', '输出', '缓存命中率', '请求中断 / 用量可能不完整'],
        'zh-tw': ['未快取輸入', '快取讀取', '快取寫入', '輸出', '快取命中率', '請求中斷 / 用量可能不完整'],
        ja: ['未キャッシュ入力', 'キャッシュ読取', 'キャッシュ書込', '出力', 'キャッシュ命中率', 'リクエスト中断 / 使用量が不完全な可能性'],
        ko: ['비캐시 입력', '캐시 읽기', '캐시 쓰기', '출력', '캐시 적중률', '요청 중단 / 사용량이 불완전할 수 있음'],
        fr: ['Entrée hors cache', 'Lecture cache', 'Écriture cache', 'Sortie', 'Taux de cache', 'Requête interrompue / usage potentiellement incomplet'],
        de: ['Ungecachte Eingabe', 'Cache-Lesen', 'Cache-Schreiben', 'Ausgabe', 'Cache-Trefferquote', 'Anfrage unterbrochen / Verbrauch möglicherweise unvollständig']
    };
    Object.keys(usageTranslations).forEach(function (language) {
        var labels = usageTranslations[language];
        Object.assign(chatTranslations[language], { usageInput: labels[0], usageRead: labels[1], usageWrite: labels[2], usageOutput: labels[3], usageHit: labels[4], usageInterrupted: labels[5], usageUnknown: '—' });
    });
    const vscode = acquireVsCodeApi();
    const imageGenerationUi = window.createImageGenerationUi?.(post);
    const remoteOfficeUi = window.createRemoteOfficeUi?.(post, text => chatClipboard.write(text));
    let taskHistoryUi;
    const thinkingUi = window.createThinkingUi(DEFAULT_CHAT_LANGUAGE);
    let thinkingRenderMessageId = '';
    let thinkingConversationId = '';
    const messagesEl = document.querySelector('[data-role="messages"]');
    const chatClipboard = window.installChatClipboard(vscode, messagesEl, function (key) { return t(key); });
    const composerShellEl = document.querySelector('[data-role="composer-shell"]');
    const composerEl = document.querySelector('[data-role="composer"]');
    const sendEl = document.querySelector('[data-role="send"]');
    const attachFileEl = document.querySelector('[data-role="attach-file"]');
    const contextPanelEl = document.querySelector('[data-role="context-panel"]');
    const toastEl = document.querySelector('[data-role="chat-toast"]');
    const contextCountEl = document.querySelector('[data-role="context-count"]');
    const contextClearEl = document.querySelector('[data-role="context-clear"]');
    const attachmentsEl = document.querySelector('[data-role="attachments"]');
    const dropOverlayEl = document.querySelector('[data-role="drop-overlay"]');
    const modelsBarEl = document.querySelector('[data-role="models-bar"]');
    const normalModelNameEl = document.querySelector('[data-role="normal-model-name"]');
    const taskflowModelNameEl = document.querySelector('[data-role="taskflow-model-name"]');
    const openModelPickerEl = document.querySelector('[data-role="open-model-picker"]');
    const modelPickerDialogEl = document.querySelector('[data-role="model-picker"]');
    const modelPickerFormEl = document.querySelector('[data-role="model-picker-form"]');
    const modelPickerNormalSelectEl = document.querySelector('[data-role="model-picker-normal-select"]');
    const modelPickerTaskFlowSelectEl = document.querySelector('[data-role="model-picker-taskflow-select"]');
    const modelPickerCompactionSelectEl = document.querySelector('[data-role="model-picker-compaction-select"]');
    const modelPickerCacheTtlSelectEl = document.querySelector('[data-role="model-picker-cache-ttl-select"]');
    const modelPickerCancelEls = Array.prototype.slice.call(
        document.querySelectorAll('[data-role="model-picker-cancel"], [data-role="model-picker-cancel-btn"]')
    );
    const cacheSolutionDialogEl = document.querySelector('[data-role="cache-solution-dialog"]');
    const cacheSolutionStepsEl = document.querySelector('[data-role="cache-solution-steps"]');
    const cacheSolutionCloseEl = document.querySelector('[data-role="cache-solution-close"]');
    /** 打开解决方案弹窗的按钮，用于关闭后恢复键盘焦点。 */
    let cacheSolutionTriggerEl = null;
    const taskRestoreDialogEl = document.querySelector('[data-role="task-restore"]');
    const taskRestoreSummaryEl = document.querySelector('[data-role="task-restore-summary"]');
    const taskRestoreNameEl = document.querySelector('[data-role="task-restore-name"]');
    const taskRestoreProgressEl = document.querySelector('[data-role="task-restore-progress"]');
    const taskRestoreContinueEl = document.querySelector('[data-role="task-restore-continue"]');
    const taskRestoreClearEl = document.querySelector('[data-role="task-restore-clear"]');
    const taskRestoreDismissEl = document.querySelector('[data-role="task-restore-dismiss"]');
    const browserAutoApproveDialogEl = document.querySelector('[data-role="browser-auto-approve-confirm"]');
    const browserAutoApproveOkEl = document.querySelector('[data-role="browser-auto-approve-confirm-ok"]');
    const browserAutoApproveCancelEl = document.querySelector('[data-role="browser-auto-approve-cancel"]');
    const routeBadgeEl = document.querySelector('[data-role="route-badge"]');
    const routeBadgeTextEl = document.querySelector('[data-role="route-badge-text"]');
    const composerNormalChipEl = document.querySelector('[data-role="composer-normal-chip"]');
    const composerTaskflowChipEl = document.querySelector('[data-role="composer-taskflow-chip"]');
    const composerNormalChipNameEl = document.querySelector('[data-role="composer-normal-chip-name"]');
    const composerTaskflowChipNameEl = document.querySelector('[data-role="composer-taskflow-chip-name"]');
    const reasoningEffortSelectEl = document.querySelector('[data-role="reasoning-effort-select"]');
    const permissionModeSelectEl = document.querySelector('[data-role="permission-mode-select"]');
    const tokenMeterEl = document.querySelector('[data-role="token-meter"]');
    const tokenMeterWrapEl = document.querySelector('[data-role="token-meter-wrap"]');
    const tokenMeterPopoverEl = document.querySelector('[data-role="token-meter-popover"]');
    const tokenMeterCompactEl = document.querySelector('[data-role="token-meter-compact"]');
    const tokenMeterUsedEl = document.querySelector('[data-role="token-meter-used"]');
    const tokenMeterPctEl = document.querySelector('[data-role="token-meter-pct"]');
    const tokenMeterBarUsedEl = document.querySelector('[data-role="token-meter-bar-used"]');
    const tokenMeterBarReservedEl = document.querySelector('[data-role="token-meter-bar-reserved"]');
    const statusEl = document.querySelector('[data-role="cli-status"]');
    const sessionTitleEl = document.querySelector('[data-role="session-title"]');
    /** 当前会话标题的完整文本（未截断），用于内联编辑时回填。 */
    let currentSessionTitleFull = '';
    /** 当前会话 ID，内联编辑标题写回时随消息回传给扩展宿主。 */
    let currentSessionTitleId = '';
    /** 标题是否正处于内联编辑态，避免编辑期间被 session/title 推送覆盖。 */
    let sessionTitleEditing = false;
    const restartCliEl = document.querySelector('[data-role="restart-cli"]');
    const newSessionEl = document.querySelector('[data-role="new-session"]');
    const openSessionsEl = document.querySelector('[data-role="open-sessions"]');
    const sessionListDialogEl = document.querySelector('[data-role="session-list"]');
    const sessionListContentEl = document.querySelector('[data-role="session-list-content"]');
    const sessionListCloseEls = document.querySelectorAll('[data-role="session-list-close"]');
    const composerState = {
        attachments: [],
        modelOptions: [],
        currentModelKey: '',
        taskFlowModelOptions: [],
        taskFlowModelId: '',
        taskFlowEnabled: false,
        compactionModelOptions: [],
        compactionModelId: '',
        compactionEnabled: false,
        permissionMode: 'acceptEdits',
        cacheTtl: 'default',
        subagentsEnabled: false,
        autoCompactEnabled: false,
        autoCompactPending: false,
        nativeCompactionPolicy: null,
        codePreviewEnabled: false,
        defaultAttachmentPaths: new Set(),
        dragDepth: 0,
        chatRunning: false,
        backendRunning: false,
        hasHostRunningState: false,
        compacting: false,
        renderedCompactions: new Set()
    };
    // Disclosure is local to the displayed workflow and never controls its execution.
    const taskFlowTodoState = {
        snapshot: null,
        collapsed: true
    };
    const claudeTodoState = {
        todos: [],
        collapsed: false
    };
    // 浏览器自动放行提示态：宿主端在浏览器工具可用且 chat.tools.global.autoApprove
    // 关闭时推送 { supported:true, enabled:false }，前端据此在 CC 任务流按钮后展示提示。
    const browserAutoApproveState = {
        supported: false,
        enabled: false
    };
    let activeResendEditor = null;
    let toastTimer = 0;
    let currentLanguage = DEFAULT_CHAT_LANGUAGE;
    // The host supplies public guide URLs for its active route; no login state is stored in the page.
    let remoteOfficeGuideLinks;
    let currentCliPath = '';
    let currentCliStatus = '';
    let currentCliDetail = '';

    /** 读取当前语言的文案，缺失时回落英文。 */
    function t(key) {
        return (chatTranslations[currentLanguage] && chatTranslations[currentLanguage][key]) || chatTranslations.en[key] || key;
    }

    /** 使用命名值格式化翻译模板。 */
    function tf(key, values) {
        return t(key).replace(/\{(\w+)\}/g, function (_, name) { return values && values[name] != null ? String(values[name]) : ''; });
    }

    /** 对聊天页静态 DOM 应用当前语言。 */
    function applyI18n() {
        imageGenerationUi?.language(currentLanguage);
        remoteOfficeUi?.language(currentLanguage);
        taskHistoryUi?.language(currentLanguage);
        document.documentElement.lang = currentLanguage;
        document.querySelectorAll('[data-i18n]').forEach(function (el) { el.textContent = t(el.dataset.i18n); });
        document.querySelectorAll('[data-i18n-title]').forEach(function (el) { el.setAttribute('title', t(el.dataset.i18nTitle)); });
        document.querySelectorAll('[data-i18n-placeholder]').forEach(function (el) { el.setAttribute('placeholder', t(el.dataset.i18nPlaceholder)); });
        document.querySelectorAll('[data-i18n-aria-label]').forEach(function (el) { el.setAttribute('aria-label', t(el.dataset.i18nAriaLabel)); });
        updateRemoteOfficeGuideLink();
    }

    /** 更新当前聊天页语言，并按需重绘动态 DOM。 */
    function setChatLanguage(language) {
        const next = chatTranslations[language] ? language : DEFAULT_CHAT_LANGUAGE;
        if (next === currentLanguage) {
            applyI18n();
            return;
        }
        currentLanguage = next;
        applyI18n();
        rerenderLocalizedChatUi();
    }

    /** 语言变化后重新渲染所有由 JavaScript 动态生成的聊天 UI。 */
    function rerenderLocalizedChatUi() {
        updateCliStatusText();
        renderModelOptions();
        renderPermissionModeSelect();
        ensureComposerShortcutBar();
        renderNativeCompactionState();
        if (lastTokenMeterInfo) renderTokenMeter(lastTokenMeterInfo);
        renderTaskFlowModelOptions();
        renderModelPickerCompactionList();
        renderTaskFlowTodoPanel();
        renderClaudeTodoPanel();
        renderSubmission();
        setChatRunning(composerState.chatRunning);
        rerenderMessagesFromDom();
    }

    /**
     * 把任务状态映射为本地化文案。
     *
     * @param {string} status 任务流状态。
     * @returns {string} 状态展示文本。
     */
    function getTaskFlowStatusLabel(status) {
        var map = {
            pending: 'taskTodoStatusPending',
            in_progress: 'taskTodoStatusInProgress',
            completed: 'taskTodoStatusCompleted',
            blocked: 'taskTodoStatusBlocked'
        };
        return t(map[status] || 'taskTodoStatusPending');
    }

    /**
     * 获取任务流 Todo 卡片 DOM；不存在时自动创建。
     *
     * 卡片被挂载在底部 footer（composer-shell）内、context-panel 之上，
     * 这样无论消息列表是否被清空、滚动到哪里，Todo 状态卡片都会固定
     * 显示在输入框上方。
     *
     * @returns {HTMLElement | null} Todo 卡片根节点。
     */
    function ensureTaskFlowTodoPanel() {
        if (!(composerShellEl instanceof HTMLElement)) return null;
        var existing = composerShellEl.querySelector('[data-role="task-flow-todo-panel"]');
        if (existing instanceof HTMLElement) return existing;
        var panel = document.createElement('section');
        panel.className = 'taskFlowTodoPanel_07S1Yg';
        panel.dataset.role = 'task-flow-todo-panel';
        // Keep the workflow above the queue. Native TodoWrite and draft attachments remain separate.
        var card = composerShellEl.querySelector('[data-role="task-panel"]');
        if (!card) return null;
        card.prepend(panel);
        return panel;
    }

    /**
     * 判断任务流快照是否存在可展示的任务列表。
     *
     * @param {any} snapshot 扩展端推送的任务流快照。
     * @returns {boolean} 是否有可展示的任务。
     */
    function hasRenderableTaskFlowTodos(snapshot) {
        return !!snapshot && !!snapshot.workflow && Array.isArray(snapshot.workflow.tasks) && snapshot.workflow.tasks.length > 0;
    }

    /**
     * 渲染或移除 Chat 输入框上方的任务流 Todo 状态卡片。
     *
     * 卡片挂载在 footer（composer-shell）中，不会随消息列表滚动；只在
     * 任务流快照存在且至少包含一个任务时才显示，否则会从 DOM 中移除。
     */
    function renderTaskFlowTodoPanel() {
        if (!(composerShellEl instanceof HTMLElement)) return;
        var snapshot = taskFlowTodoState.snapshot;
        if (snapshot && !snapshot.workflow && typeof snapshot.lastError === 'string' && snapshot.lastError.indexOf('Workflow create failed:') === 0) {
            var errorPanel = ensureTaskFlowTodoPanel();
            if (!errorPanel) return;
            errorPanel.textContent = '';
            errorPanel.dataset.error = 'true';
            errorPanel.dataset.collapsed = 'true';
            errorPanel.setAttribute('aria-label', t('taskTodoTitle'));
            var errorText = document.createElement('span');
            errorText.textContent = snapshot.lastError + ' ';
            var retry = document.createElement('button');
            retry.type = 'button';
            retry.textContent = t('taskTodoRetry');
            retry.className = 'task-flow__retry';
            retry.addEventListener('click', function () {
                retry.disabled = true;
                post({ type: 'taskFlow/retryCreate' });
            });
            errorPanel.append(errorText, retry);
            return;
        }
        if (!hasRenderableTaskFlowTodos(snapshot)) {
            var old = composerShellEl.querySelector('[data-role="task-flow-todo-panel"]');
            if (old) old.remove();
            return;
        }

        const tasks = snapshot.workflow.tasks;
        const completed = tasks.filter(task => task.status === 'completed').length;
        const current = tasks.find(task => task.status === 'in_progress') || tasks.find(task => task.status === 'blocked');
        const count = `${completed}/${tasks.length}`;
        const panel = ensureTaskFlowTodoPanel();
        if (!panel) return;
        const oldList = panel.querySelector('.taskFlowTodoList_07S1Yg');
        const scrollTop = oldList?.scrollTop || 0;
        const listFocused = oldList && document.activeElement === oldList;
        const headerFocused = document.activeElement === panel.querySelector('.taskFlowTodoHeader_07S1Yg');
        delete panel.dataset.error;
        panel.dataset.collapsed = String(taskFlowTodoState.collapsed);
        panel.setAttribute('aria-label', t('taskTodoTitle'));

        const header = document.createElement('button');
        header.type = 'button';
        header.className = 'taskFlowTodoHeader_07S1Yg task-panel__toggle';
        header.setAttribute('aria-expanded', String(!taskFlowTodoState.collapsed));
        header.title = t('taskTodoToggleAria');
        header.addEventListener('click', function () {
            taskFlowTodoState.collapsed = !taskFlowTodoState.collapsed;
            renderTaskFlowTodoPanel();
        });
        const chevron = document.createElement('span');
        chevron.className = 'task-panel__chevron';
        chevron.setAttribute('aria-hidden', 'true');
        const title = document.createElement('span');
        title.className = 'task-panel__heading';
        title.textContent = t('taskTodoTitle');
        const badge = document.createElement('span');
        badge.className = 'task-panel__count';
        badge.textContent = count;
        header.append(chevron, title, badge);
        if (taskFlowTodoState.collapsed && current?.title) {
            const summary = document.createElement('span');
            summary.className = 'task-flow__current';
            summary.textContent = current.title;
            summary.title = `${getTaskFlowStatusLabel(current.status)} · ${current.title}`;
            header.append(summary);
        }
        const meter = document.createElement('progress');
        meter.className = 'task-flow__meter';
        meter.max = tasks.length;
        meter.value = completed;
        meter.title = `${t('taskTodoStatusCompleted')} · ${count}`;
        meter.setAttribute('aria-label', t('taskTodoStatusCompleted'));
        panel.replaceChildren(header, meter);
        if (headerFocused) header.focus({preventScroll:true});
        if (taskFlowTodoState.collapsed) return;

        const list = document.createElement('div');
        list.className = 'taskFlowTodoList_07S1Yg';
        list.setAttribute('role', 'list');
        list.tabIndex = 0;
        tasks.forEach(function (task, index) {
            const item = document.createElement('div');
            item.className = 'taskFlowTodoItem_07S1Yg taskFlowTodoItem_07S1Yg--' + (task.status || 'pending');
            item.setAttribute('role', 'listitem');
            const status = document.createElement('span');
            status.className = 'task-flow__status';
            const dot = document.createElement('span');
            dot.className = 'taskFlowTodoStatusDot_07S1Yg';
            dot.setAttribute('aria-hidden', 'true');
            dot.textContent = task.status === 'completed' ? '✓' : task.status === 'blocked' ? '!' : '';
            status.append(dot, getTaskFlowStatusLabel(task.status));
            const textWrap = document.createElement('span');
            textWrap.className = 'taskFlowTodoText_07S1Yg';
            const text = document.createElement('span');
            text.className = 'taskFlowTodoItemTitle_07S1Yg';
            text.textContent = `${index + 1}. ${task.title || task.id || ''}`;
            textWrap.appendChild(text);
            if (task.description) {
                const desc = document.createElement('span');
                desc.className = 'taskFlowTodoItemDesc_07S1Yg';
                desc.textContent = task.description;
                textWrap.appendChild(desc);
            }
            item.append(status, textWrap);
            list.appendChild(item);
        });
        panel.appendChild(list);
        list.scrollTop = scrollTop;
        if (listFocused) list.focus({preventScroll:true});
    }

    /** Refresh progress without reopening a folded list or carrying an old choice into a different plan.
     * @param {any} snapshot The current conversation's host-owned workflow snapshot, or null after a clear.
     */
    function updateTaskFlowTodoStatus(snapshot) {
        const previous = taskFlowTodoState.snapshot?.workflow;
        const next = snapshot?.workflow;
        if (!previous || !next?.tasks?.length || previous.title !== next.title ||
            previous.tasks.length !== next.tasks.length || previous.tasks.some((task, i) => task.id !== next.tasks[i].id)) {
            taskFlowTodoState.collapsed = true;
        }
        taskFlowTodoState.snapshot = snapshot || null;
        renderTaskFlowTodoPanel();
    }

    /**
     * 获取 Claude TodoWrite footer 面板 DOM；不存在时自动创建。
     *
     * 面板独立于 CC 任务流 Todo 面板，允许两者同时展示。存在 CC 面板时插在其后，
     * 否则插在 context-panel 之前。
     *
     * @returns {HTMLElement | null} Claude Todo 面板根节点。
     */
    function ensureClaudeTodoPanel() {
        if (!(composerShellEl instanceof HTMLElement)) return null;
        var existing = composerShellEl.querySelector('[data-role="claude-todo-panel"]');
        if (existing instanceof HTMLElement) return existing;
        var panel = document.createElement('section');
        panel.className = 'claudeTodoPanel_07S1Yg';
        panel.dataset.role = 'claude-todo-panel';
        // Keep native TodoWrite outside the combined task card, even when the flow arrives later.
        var anchor = composerShellEl.querySelector('[data-role="context-panel"]');
        if (anchor && anchor.parentNode === composerShellEl) {
            composerShellEl.insertBefore(panel, anchor);
        } else {
            composerShellEl.insertBefore(panel, composerShellEl.firstChild);
        }
        return panel;
    }

    /**
     * 判断 Claude TodoWrite 列表是否有可展示项。
     *
     * @param {any[]} todos TodoWrite 输入中的 todos 数组。
     * @returns {boolean} 是否可展示。
     */
    function hasRenderableClaudeTodos(todos) {
        return Array.isArray(todos) && todos.length > 0;
    }

    /**
     * 渲染或移除 Claude TodoWrite footer 面板。
     */
    function renderClaudeTodoPanel() {
        if (!(composerShellEl instanceof HTMLElement)) return;
        var todos = claudeTodoState.todos || [];
        if (!hasRenderableClaudeTodos(todos)) {
            var old = composerShellEl.querySelector('[data-role="claude-todo-panel"]');
            if (old) old.remove();
            return;
        }
        var completed = todos.filter(function (todo) { return todo && todo.status === 'completed'; }).length;
        var panel = ensureClaudeTodoPanel();
        if (!panel) return;
        panel.textContent = '';
        panel.dataset.collapsed = claudeTodoState.collapsed ? 'true' : 'false';

        var header = document.createElement('button');
        header.type = 'button';
        header.className = 'claudeTodoHeader_07S1Yg';
        header.setAttribute('aria-expanded', String(!claudeTodoState.collapsed));
        header.setAttribute('aria-label', t('claudeTodoToggleAria'));
        header.addEventListener('click', function () {
            claudeTodoState.collapsed = !claudeTodoState.collapsed;
            renderClaudeTodoPanel();
        });

        var chevron = document.createElement('span');
        chevron.className = 'claudeTodoChevron_07S1Yg';
        chevron.textContent = '›';
        var title = document.createElement('span');
        title.className = 'claudeTodoTitle_07S1Yg';
        title.textContent = t('claudeTodoTitle') + '(' + completed + '/' + todos.length + ')';
        var spacer = document.createElement('span');
        spacer.className = 'claudeTodoHeaderSpacer_07S1Yg';
        var icon = document.createElement('span');
        icon.className = 'claudeTodoOpenIcon_07S1Yg';
        icon.textContent = '☑';
        header.append(chevron, title, spacer, icon);
        panel.appendChild(header);

        if (claudeTodoState.collapsed) return;

        var list = document.createElement('div');
        list.className = 'claudeTodoList_07S1Yg';
        todos.forEach(function (todo) {
            var item = document.createElement('div');
            var status = (todo && todo.status) || 'pending';
            item.className = 'claudeTodoItem_07S1Yg claudeTodoItem_07S1Yg--' + status;
            var dot = document.createElement('span');
            dot.className = 'claudeTodoStatusDot_07S1Yg';
            dot.setAttribute('aria-label', getTaskFlowStatusLabel(status));
            dot.textContent = status === 'completed' ? '✓' : '';
            var textWrap = document.createElement('span');
            textWrap.className = 'claudeTodoText_07S1Yg';
            var text = document.createElement('span');
            text.className = 'claudeTodoItemTitle_07S1Yg';
            text.textContent = status === 'in_progress'
                ? ((todo && (todo.activeForm || todo.content)) || '')
                : ((todo && (todo.content || todo.activeForm)) || '');
            textWrap.appendChild(text);
            item.append(dot, textWrap);
            list.appendChild(item);
        });
        panel.appendChild(list);
    }

    /**
     * 保存最新 TodoWrite todos 并刷新 Claude TodoWrite footer 面板。
     *
     * @param {any[]} todos TodoWrite 工具输入中的 todos 数组。
     */
    function updateClaudeTodoStatus(todos) {
        claudeTodoState.todos = Array.isArray(todos) ? todos.map(function (todo) { return Object.assign({}, todo); }) : [];
        renderClaudeTodoPanel();
    }

    /**
     * 从消息列表中提取最后一次 TodoWrite 工具输入并同步到 Claude TodoWrite footer。
     *
     * @param {any[]} messages 当前可见/缓存消息。
     */
    function syncClaudeTodoFromMessages(messages, keepIfAbsent = false) {
        var latest;
        function visitSegment(segment) {
            if (segment && segment.kind === 'tool' && segment.tool && segment.tool.name === 'TodoWrite') {
                var input = segment.tool.input || tryParseJSON(segment.tool.detail);
                if (input && Array.isArray(input.todos)) latest = input.todos;
            }
        }
        (messages || []).forEach(function (message) {
            (message.segments || []).forEach(visitSegment);
        });
        if (latest !== undefined || !keepIfAbsent) updateClaudeTodoStatus(latest || []);
    }

    /** 根据当前缓存的 CLI 状态刷新状态栏文案。 */
    function updateCliStatusText() {
        if (!statusEl) return;
        if (currentCliPath) {
            statusEl.textContent = 'CLI: ' + currentCliPath;
            return;
        }
        if (currentCliStatus) {
            statusEl.textContent = tf('cliStatus', {
                status: currentCliStatus,
                detail: currentCliDetail ? ' · ' + currentCliDetail : ''
            });
            return;
        }
        statusEl.textContent = t('cliNotSelected');
    }

    /**
     * 发送消息给扩展宿主。
     *
     * @param {unknown} message WebviewToExtension 消息对象。
     */
    function post(message) {
        if ((message.type?.startsWith('queue/') || message.type === 'user/cancel') && mainHistory?.active) {
            message = {...message, viewGeneration:mainHistory.generation};
        } else if (message.type === 'queue/continueItem' || message.type === 'queue/forceContinue' || message.type === 'queue/forceNext') {
            message = {...message, viewGeneration:independentGeneration};
        }
        vscode.postMessage(message);
    }

    /**
     * 创建一个输入框下方快捷操作按钮。
     *
     * @param {string} i18nKey 按钮文案与标题使用的翻译键。
     * @param {() => void} onClick 点击后的处理函数。
     * @returns {HTMLButtonElement} 已绑定事件的按钮元素。
     */
    function createComposerShortcutButton(i18nKey, onClick) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'composer-shortcut-button';
        button.dataset.i18n = i18nKey;
        button.dataset.i18nTitle = i18nKey;
        button.textContent = t(i18nKey);
        button.title = t(i18nKey);
        button.addEventListener('click', onClick);
        return button;
    }

    /**
     * 创建两边聊天共享的快捷操作栏；远程办公按钮与只读语音预告一起换行。
     *
     * 该区域通过运行时脚本动态注入，避免直接修改静态 index.html 结构。
     */
    function ensureComposerShortcutBar() {
        const composerBox = document.querySelector('.composer-box');
        if (!composerBox || document.querySelector('[data-role="composer-shortcut-bar"]')) return;

        const shortcutBar = document.createElement('div');
        shortcutBar.className = 'composer-shortcut-bar';
        shortcutBar.dataset.role = 'composer-shortcut-bar';

        shortcutBar.append(
            createComposerShortcutButton('ccTaskFlow', () => post({ type: 'taskFlow/open' }))
        );
        if (tokenMeterWrapEl instanceof HTMLElement) {
            shortcutBar.appendChild(tokenMeterWrapEl);
        }

        const subagentsLabel = document.createElement('label');
        subagentsLabel.className = 'composer-subagents-toggle';
        subagentsLabel.dataset.i18nTitle = 'subagentsTitle';
        subagentsLabel.title = t('subagentsTitle');
        const subagentsInput = document.createElement('input');
        subagentsInput.type = 'checkbox';
        subagentsInput.dataset.role = 'subagents-toggle';
        subagentsInput.setAttribute('role', 'switch');
        subagentsInput.checked = composerState.subagentsEnabled;
        subagentsInput.addEventListener('change', () => {
            subagentsInput.disabled = true;
            post({ type: 'subagents/select', enabled: subagentsInput.checked });
        });
        const subagentsText = document.createElement('span');
        subagentsText.dataset.i18n = 'subagentsLabel';
        subagentsText.textContent = t('subagentsLabel');
        subagentsLabel.append(subagentsInput, subagentsText);
        shortcutBar.appendChild(subagentsLabel);

        // 阈值自动压缩开关：与子智能体开关同款样式，写入 chat.autoCompact.enabled。
        const autoCompactLabel = document.createElement('label');
        autoCompactLabel.className = 'composer-subagents-toggle';
        autoCompactLabel.dataset.i18nTitle = 'autoCompactTitle';
        autoCompactLabel.title = t('autoCompactTitle');
        const autoCompactInput = document.createElement('input');
        autoCompactInput.type = 'checkbox';
        autoCompactInput.dataset.role = 'auto-compact-toggle';
        autoCompactInput.setAttribute('role', 'switch');
        autoCompactInput.checked = composerState.autoCompactEnabled;
        autoCompactInput.addEventListener('change', () => {
            autoCompactInput.disabled = true;
            post({ type: 'autoCompact/select', enabled: autoCompactInput.checked });
        });
        const autoCompactText = document.createElement('span');
        autoCompactText.dataset.i18n = 'autoCompactLabel';
        autoCompactText.textContent = t('autoCompactLabel');
        autoCompactLabel.append(autoCompactInput, autoCompactText);
        shortcutBar.appendChild(autoCompactLabel);

        const codePreviewLabel = document.createElement('label');
        codePreviewLabel.className = 'composer-subagents-toggle';
        codePreviewLabel.dataset.i18nTitle = 'codePreviewTitle';
        codePreviewLabel.title = t('codePreviewTitle');
        const codePreviewInput = document.createElement('input');
        codePreviewInput.type = 'checkbox';
        codePreviewInput.dataset.role = 'code-preview-toggle';
        codePreviewInput.setAttribute('role', 'switch');
        codePreviewInput.checked = composerState.codePreviewEnabled;
        codePreviewInput.addEventListener('change', () => {
            codePreviewInput.disabled = true;
            post({ type: 'codePreview/select', enabled: codePreviewInput.checked });
        });
        const codePreviewText = document.createElement('span');
        codePreviewText.dataset.i18n = 'codePreviewLabel';
        codePreviewText.textContent = t('codePreviewLabel');
        codePreviewLabel.append(codePreviewInput, codePreviewText);
        shortcutBar.appendChild(codePreviewLabel);

        const remoteOfficeButton = createComposerShortcutButton('remoteOfficeLabel', () => remoteOfficeUi?.open());
        remoteOfficeButton.dataset.role = 'remote-office-open';
        remoteOfficeButton.dataset.i18nTitle = 'remoteOfficeTitle';
        remoteOfficeButton.dataset.i18nAriaLabel = 'remoteOfficeLabel';
        remoteOfficeButton.title = t('remoteOfficeTitle');
        remoteOfficeButton.setAttribute('aria-label', t('remoteOfficeLabel'));
        const voiceHint = document.createElement('span');
        voiceHint.className = 'composer-remote-voice-hint';
        voiceHint.setAttribute('role', 'img');
        voiceHint.dataset.i18nTitle = 'remoteOfficeVoiceHint';
        voiceHint.dataset.i18nAriaLabel = 'remoteOfficeVoiceHint';
        voiceHint.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true" focusable="false"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8"/></svg>';
        const officeTools = document.createElement('span');
        officeTools.className = 'composer-remote-office-tools';
        officeTools.append(remoteOfficeButton, voiceHint);
        shortcutBar.appendChild(officeTools);

        composerBox.insertAdjacentElement('afterend', shortcutBar);
        renderBrowserAutoApproveHint();
        applyI18n();
        // 如果在运行中创建/重建此栏，立刻同步禁用态。
        applyRunningDisabledControls(composerState.chatRunning);
    }

    /**
     * 在 CC 任务流按钮之后渲染/移除「免去浏览器确认」提示按钮。
     *
     * 仅在宿主端报告浏览器工具可用（supported）且 chat.tools.global.autoApprove
     * 关闭（!enabled）时显示；点击后请求宿主开启该设置。
     */
    function renderBrowserAutoApproveHint() {
        const shortcutBar = document.querySelector('[data-role="composer-shortcut-bar"]');
        if (!(shortcutBar instanceof HTMLElement)) return;
        const ccButton = shortcutBar.querySelector('[data-i18n="ccTaskFlow"]');
        let hint = shortcutBar.querySelector('[data-role="browser-auto-approve-hint"]');
        const shouldShow = browserAutoApproveState.supported && !browserAutoApproveState.enabled;
        if (!shouldShow) {
            if (hint) hint.remove();
            return;
        }
        if (!(hint instanceof HTMLElement)) {
            hint = document.createElement('button');
            hint.type = 'button';
            hint.className = 'composer-shortcut-button composer-shortcut-button--hint';
            hint.dataset.role = 'browser-auto-approve-hint';
            hint.dataset.i18n = 'browserAutoApproveHint';
            hint.dataset.i18nTitle = 'browserAutoApproveHintTitle';
            hint.addEventListener('click', openBrowserAutoApproveConfirm);
            if (ccButton && ccButton.parentNode === shortcutBar) {
                ccButton.insertAdjacentElement('afterend', hint);
            } else {
                shortcutBar.insertBefore(hint, shortcutBar.firstChild);
            }
        }
        hint.textContent = t('browserAutoApproveHint');
        hint.title = t('browserAutoApproveHintTitle');
    }

    /** 弹出「免去浏览器确认」二次确认对话框，说明开启原因后再由用户确认。 */
    function openBrowserAutoApproveConfirm() {
        if (!(browserAutoApproveDialogEl instanceof HTMLDialogElement)) {
            // No confirmation surface: leave the global setting unchanged.
            showToast('warn', t('browserAutoApproveConfirmTitle'));
            return;
        }
        applyI18n();
        if (!browserAutoApproveDialogEl.open) browserAutoApproveDialogEl.showModal();
    }

    /** 关闭「免去浏览器确认」对话框；confirmed 为真时请求宿主开启相关设置。 */
    function closeBrowserAutoApproveConfirm(confirmed) {
        if (browserAutoApproveDialogEl instanceof HTMLDialogElement && browserAutoApproveDialogEl.open) {
            browserAutoApproveDialogEl.close();
        }
        if (confirmed) post({ type: 'browser/enableAutoApprove' });
    }

    /**
     * 生成适合前端状态使用的轻量随机 ID。
     *
     * @returns {string} 前端附件 ID。
     */
    function createClientId() {
        return 'att-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    }

    /**
     * 从文件路径中提取展示名称。
     *
     * @param {string} filePath 文件绝对路径、相对路径或 URI。
     * @returns {string} 文件名。
     */
    function basename(filePath) {
        const normalized = String(filePath || '').replace(/\\/g, '/').replace(/\/$/, '');
        return normalized.split('/').pop() || normalized || t('genericFile');
    }

    /**
     * 根据文件名生成短类型标识，模拟 VS Code Chat 附件 pill 左侧的语言标签。
     *
     * @param {string} fileName 文件名。
     * @returns {string} 两到四个字符的文件类型标签。
     */
    function fileBadge(fileName) {
        const name = String(fileName || '').toLowerCase();
        const ext = name.includes('.') ? name.split('.').pop() : '';
        const aliases = {
            ts: 'TS',
            tsx: 'TSX',
            js: 'JS',
            jsx: 'JSX',
            json: '{}',
            md: 'MD',
            css: 'CSS',
            html: 'HTML',
            py: 'PY'
        };
        return aliases[ext] || (ext ? ext.slice(0, 4).toUpperCase() : 'FILE');
    }

    /**
     * 将 file:// URI 或 VS Code 资源 URI 尽量转换为本地路径。
     *
     * @param {string} value 拖放数据中的原始路径或 URI。
     * @returns {string} 可作为上下文引用的本地路径或原始值。
     */
    function normalizeDroppedPath(value) {
        const text = String(value || '').trim();
        if (!text) return '';
        if (text.startsWith('file://')) {
            try {
                return decodeURIComponent(new URL(text).pathname);
            } catch {
                return decodeURIComponent(text.replace(/^file:\/\//, ''));
            }
        }
        return text;
    }

    /**
     * 从 VS Code 拖放 JSON 数据中递归提取 URI 或路径字段。
     *
     * @param {unknown} value 拖放 JSON 解析后的任意值。
     * @param {string[]} paths 输出路径数组。
     */
    function collectPathsFromJson(value, paths) {
        if (!value) return;
        if (typeof value === 'string') {
            const normalized = normalizeDroppedPath(value);
            if (normalized) paths.push(normalized);
            return;
        }
        if (Array.isArray(value)) {
            for (const item of value) collectPathsFromJson(item, paths);
            return;
        }
        if (typeof value === 'object') {
            const record = value;
            for (const key of ['resourceUri', 'uri', 'fsPath', 'path', 'external']) {
                if (typeof record[key] === 'string') {
                    const normalized = normalizeDroppedPath(record[key]);
                    if (normalized) paths.push(normalized);
                }
            }
            for (const nestedKey of ['resources', 'files', 'items']) collectPathsFromJson(record[nestedKey], paths);
        }
    }

    /**
     * 从 DataTransfer 的文本/自定义格式中解析 VS Code 拖放文件 URI。
     *
     * VS Code 资源管理器拖拽时通常会带上 `application/vnd.code.uri-list`、
     * `text/uri-list` 或形如 `application/vnd.code.tree.*` 的 JSON 列表。
     *
     * @param {DataTransfer} transfer 浏览器拖放数据对象。
     * @returns {{ paths: string[]; debug: Record<string, string> }} 解析出的路径以及原始数据快照。
     */
    function extractDroppedTextPaths(transfer) {
        const paths = [];
        const debug = {};
        const seenTypes = new Set();
        const candidateTypes = [
            'application/vnd.code.uri-list',
            'text/uri-list',
            'text/plain',
            'CodeFiles',
            'application/vnd.code.copy-metadata',
            'application/vnd.code.tree.explorerResourceUrl'
        ];
        for (const type of Array.from(transfer.types || [])) candidateTypes.push(type);
        for (const type of candidateTypes) {
            if (!type || seenTypes.has(type)) continue;
            seenTypes.add(type);
            let data = '';
            try {
                data = transfer.getData(type);
            } catch {
                continue;
            }
            if (!data) continue;
            debug[type] = data.length > 500 ? data.slice(0, 500) + '…' : data;
            let parsedJson = false;
            try {
                const parsed = JSON.parse(data);
                if (parsed && (typeof parsed === 'object' || Array.isArray(parsed))) {
                    collectPathsFromJson(parsed, paths);
                    parsedJson = true;
                }
            } catch {
                // 非 JSON 数据，跳过。
            }
            if (parsedJson) continue;
            for (const line of data.split(/\r?\n/)) {
                const value = line.trim();
                if (!value || value.startsWith('#')) continue;
                const normalized = normalizeDroppedPath(value);
                if (normalized) paths.push(normalized);
            }
        }
        return { paths, debug };
    }

    /**
     * 尝试从拖拽 DataTransfer 中提取本地文件路径。
     *
     * @param {DataTransferItem} item 拖拽条目。
     * @param {File | undefined} file 浏览器 File 对象。
     * @returns {string} 可发送给扩展宿主的路径。
     */
    function extractDroppedFilePath(item, file) {
        // A browser File.name is just a label. A file without a host path gets exactly one upload placeholder.
        return file?.path || item?.getAsFile?.()?.path || '';
    }

    /**
     * 规范化扩展宿主或前端传入的附件对象。
     *
     * @param {string | Record<string, unknown>} value 文件路径或附件对象。
    * @param {{ source?: 'default' | 'manual' | 'drop' | 'paste' }} options 附件来源选项。
     * @returns {Record<string, unknown> | undefined} 可渲染和发送的附件对象。
     */
    function normalizeAttachment(value, options = {}) {
        const record = typeof value === 'object' && value ? value : { path: value };
        const filePath = String(record.path || '').trim();
        if (!filePath) return undefined;
        return {
            id: createClientId(),
            path: filePath,
            name: String(record.name || basename(filePath)),
            source: options.source || record.source || 'manual',
            startLine: typeof record.startLine === 'number' ? record.startLine : undefined,
            endLine: typeof record.endLine === 'number' ? record.endLine : undefined,
            startColumn: typeof record.startColumn === 'number' ? record.startColumn : undefined,
            endColumn: typeof record.endColumn === 'number' ? record.endColumn : undefined,
            selectedText: typeof record.selectedText === 'string' ? record.selectedText : undefined
        };
    }

    /**
     * 生成附件行号或选区展示后缀。
     *
     * @param {Record<string, unknown>} item 附件对象。
     * @returns {string} 展示用的行号文本。
     */
    function attachmentRangeLabel(item) {
        if (typeof item.startLine !== 'number') return '';
        if (typeof item.endLine === 'number' && item.endLine !== item.startLine) return ':' + item.startLine + '-' + item.endLine;
        return ':' + item.startLine;
    }

    /**
     * 根据路径数组或附件对象数组添加上下文附件并刷新展示。
     *
     * @param {Array<string | Record<string, unknown>>} attachments 待添加附件列表。
    * @param {{ source?: 'default' | 'manual' | 'drop' | 'paste' }} options 附件来源选项。
     */
    function addAttachments(attachments, options = {}) {
        const existing = new Set(composerState.attachments.map((item) => item.path));
        for (const rawItem of attachments || []) {
            const item = normalizeAttachment(rawItem, options);
            if (!item || existing.has(item.path)) continue;
            composerState.attachments.push(item);
            existing.add(item.path);
            if (item.source === 'default') composerState.defaultAttachmentPaths.add(item.path);
        }
        renderAttachments();
    }

    /**
     * 用扩展宿主传来的当前活动编辑器文件刷新默认上下文附件。
     *
     * @param {string | Record<string, unknown> | undefined} attachment 当前活动编辑器文件或选区附件。
     */
    function setDefaultAttachment(attachment) {
        composerState.attachments = composerState.attachments.filter((item) => item.source !== 'default');
        composerState.defaultAttachmentPaths.clear();
        if (attachment) addAttachments([attachment], { source: 'default' });
        else renderAttachments();
    }

    /**
     * 用扩展宿主保存后的真实文件路径替换上传中的附件占位。
     *
     * @param {string} clientId 前端生成的 pending 附件 ID。
     * @param {Record<string, unknown>} attachment 扩展宿主返回的真实附件。
     */
    function replaceAttachment(clientId, attachment) {
        const next = normalizeAttachment(attachment, { source: 'manual' });
        if (!next) return;
        next.id = clientId || next.id;
        const index = composerState.attachments.findIndex((item) => item.id === clientId);
        if (index >= 0) composerState.attachments[index] = next;
        else addAttachments([next], { source: 'manual' });
        renderAttachments();
    }

    /**
     * 删除指定上下文附件。
     *
     * @param {string} id 附件 ID。
     */
    function removeAttachment(id) {
        composerState.attachments = composerState.attachments.filter((item) => item.id !== id);
        renderAttachments();
    }

    /**
     * 清空当前输入框中的所有上下文附件。
     */
    function clearAttachments() {
        composerState.attachments = [];
        composerState.defaultAttachmentPaths.clear();
        renderAttachments();
    }

    /**
     * 将默认上下文附件（仅展示、不实际发送）转换为已激活的真实附件。
     *
     * 默认（source === 'default'）的当前活动编辑器附件以虚线 + 加号 pill 形式预览，
     * 不会进入发送 payload。用户点击该 pill 后调用本函数，把它提升为 manual，
     * 此时 pill 转为实线、显示移除按钮，并随下一次 user/send 一起发送。
     *
     * @param {string} id 附件 ID。
     */
    function activateDefaultAttachment(id) {
        const item = composerState.attachments.find((entry) => entry.id === id);
        if (!item || item.source !== 'default') return;
        item.source = 'manual';
        composerState.defaultAttachmentPaths.delete(item.path);
        renderAttachments();
    }

    /**
     * 渲染 Copilot Chat 风格的附件 pill 列表。
     *
     * 视觉规则：
     * - source === 'default'：虚线边框 + 前置 “+” 图标，整体手型光标，
     *   不渲染右侧 × 按钮，点击/Enter/Space 触发 activateDefaultAttachment。
     * - 其它来源（manual / drop / paste）：实线 pill，显示 × 移除按钮。
     */
    function renderAttachments(changed=true) {
        const files = activeFiles();
        if (changed && desktopQueueView && (files.length!==previousFiles.length || files.some((item,i)=>item!==previousFiles[i]))) {
            composerRevision++;
            syncComposerDraft();
        }
        previousFiles=files;
        updateComposerAction();
        if (!attachmentsEl) return;
        attachmentsEl.innerHTML = '';
        attachmentsEl.classList.toggle('attachment-bar--empty', composerState.attachments.length === 0);
        contextPanelEl?.classList.toggle('context-panel--empty', composerState.attachments.length === 0);
        if (contextCountEl) contextCountEl.textContent = composerState.attachments.length ? '(' + composerState.attachments.length + '/5)' : '';
        for (const item of composerState.attachments) {
            const pill = document.createElement('span');
            pill.className = 'attachment-pill';
            pill.title = item.path;
            const isDefault = item.source === 'default';
            if (isDefault) {
                pill.classList.add('attachment-pill--pending');
                pill.setAttribute('role', 'button');
                pill.tabIndex = 0;
            }

            if (isDefault) {
                const prefix = document.createElement('span');
                prefix.className = 'attachment-pill__prefix';
                prefix.textContent = '+';
                prefix.setAttribute('aria-hidden', 'true');
                pill.appendChild(prefix);
            }

            const icon = document.createElement('span');
            icon.className = 'attachment-pill__icon';
            icon.textContent = fileBadge(item.name || item.path);
            pill.appendChild(icon);

            const label = document.createElement('span');
            label.className = 'attachment-pill__label';
            label.textContent = item.name + attachmentRangeLabel(item);
            pill.appendChild(label);

            if (isDefault) {
                const activate = () => activateDefaultAttachment(item.id);
                pill.addEventListener('click', () => {
                    activate();
                });
                pill.addEventListener('keydown', (event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        activate();
                    }
                });
            } else {
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'attachment-pill__remove';
                remove.textContent = '×';
                remove.title = tf('removeAttachment', { name: item.name });
                remove.addEventListener('click', (event) => {
                    event.stopPropagation();
                    removeAttachment(item.id);
                });
                pill.appendChild(remove);
            }

            attachmentsEl.appendChild(pill);
        }
    }

    /**
     * 在普通 / 专家模型可选项列表中查找指定 key（providerId/modelId）的显示名称。
     *
     * 顶部模型条只展示 displayName 一栏，没有 provider 名前缀，避免顶部信息条太挤。
     *
     * @param {{ providerId: string; modelId: string; displayName: string }[]} list 模型列表。
     * @param {string} key 形如 `providerId/modelId` 的 key。
     * @returns {string} 显示名称；未匹配到时返回 key 本身。
     */
    function findModelDisplayNameByKey(list, key) {
        if (!key) return '';
        for (const m of list || []) {
            if (m.providerId + '/' + m.modelId === key) return m.displayName || key;
        }
        return key;
    }

    /**
     * 渲染顶部模型条上的「普通：xxx · 任务流：yyy」名称。
     *
     * 数据来自 composerState.modelOptions / taskFlowModelOptions 与 currentModelKey /
     * taskFlowEnabled+taskFlowModelId；任何一项变化时都应调用本函数刷新展示。
     * 任务流模型未配置时显示「—」占位，鼠标悬停提示去模型选择弹窗配置。
     */
    function renderModelsBar() {
        const normalName = findModelDisplayNameByKey(composerState.modelOptions, composerState.currentModelKey) || t('noModelConfigured');
        const normalTitle = composerState.currentModelKey || '';
        if (normalModelNameEl instanceof HTMLElement) {
            normalModelNameEl.textContent = normalName;
            normalModelNameEl.title = normalTitle;
        }
        if (composerNormalChipNameEl instanceof HTMLElement) {
            composerNormalChipNameEl.textContent = normalName;
        }
        if (composerNormalChipEl instanceof HTMLElement) {
            composerNormalChipEl.title = normalTitle || t('openModelPicker');
        }

        let taskFlowLabel = '—';
        let taskFlowTitle = '';
        let taskFlowOff = true;
        if (composerState.taskFlowEnabled && composerState.taskFlowModelId) {
            taskFlowLabel = findModelDisplayNameByKey(composerState.taskFlowModelOptions, composerState.taskFlowModelId);
            taskFlowTitle = composerState.taskFlowModelId;
            taskFlowOff = false;
        }
        if (taskFlowOff) {
            // 任务流模型未配置：显示「—」占位，标题给出引导文案。
            taskFlowLabel = '—';
            taskFlowTitle = t('taskFlowNotConfiguredToast');
        }
        if (taskflowModelNameEl instanceof HTMLElement) {
            taskflowModelNameEl.textContent = taskFlowLabel;
            taskflowModelNameEl.title = taskFlowTitle;
            taskflowModelNameEl.classList.toggle('chat-models__name--off', taskFlowOff);
        }
        if (composerTaskflowChipNameEl instanceof HTMLElement) {
            composerTaskflowChipNameEl.textContent = taskFlowLabel;
            composerTaskflowChipNameEl.classList.toggle('composer-model-chip__name--off', taskFlowOff);
        }
        if (composerTaskflowChipEl instanceof HTMLElement) {
            composerTaskflowChipEl.title = taskFlowTitle || t('openModelPicker');
        }
    }

    /**
     * Refresh only the selected model's readable identifier and native hover text.
     * Values remain text, never markup; optional/empty selections have no invented identifier.
     * This presentation helper never changes composer state, sends messages or restarts a CLI.
     *
     * @param {HTMLSelectElement} select The existing native model selector.
     */
    function renderModelPickerSelectionDetail(select) {
        if (!(select instanceof HTMLSelectElement)) return;
        const option = select.selectedOptions[0];
        const key = option && !option.disabled ? select.value : '';
        const label = option?.textContent || '';
        select.title = key ? label + ' — ' + key : label;
        const detail = select.parentElement?.querySelector('.model-picker__detail');
        if (detail) {
            detail.textContent = key;
            detail.hidden = !key;
        }
    }

    /**
     * Return a presentation-only copy ordered by provider name, provider identity and model ID.
     * Natural numeric ordering keeps model-2 before model-10; display aliases never affect order.
     * Exact ID tie-breaks keep identically named providers grouped and ordering deterministic.
     *
     * @param {{ providerId: string; providerName: string; modelId: string }[]} models Available models.
     * @returns {{ providerId: string; providerName: string; modelId: string }[]} Sorted copy; input is unchanged.
     */
    function sortModelPickerOptions(models) {
        const collator = new Intl.Collator(currentLanguage, { numeric: true, sensitivity: 'base' });
        /** Compare one key naturally, then by exact spelling when collation considers it equal. */
        function compareKey(left, right) {
            return collator.compare(left, right) || (left < right ? -1 : left > right ? 1 : 0);
        }
        return [...(models || [])].sort((left, right) =>
            compareKey(left.providerName || left.providerId, right.providerName || right.providerId)
            || compareKey(left.providerId, right.providerId)
            || compareKey(left.modelId, right.modelId));
    }

    /**
     * Render provider/model-ID ordered options and full identifiers without changing the saved selection.
     * Called by model snapshots and option updates; native select behavior is retained.
     */
    function renderModelPickerNormalList() {
        if (!(modelPickerNormalSelectEl instanceof HTMLSelectElement)) return;
        modelPickerNormalSelectEl.innerHTML = '';
        const models = sortModelPickerOptions(composerState.modelOptions);
        if (models.length === 0) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = t('noModelConfigured');
            opt.disabled = true;
            opt.selected = true;
            modelPickerNormalSelectEl.appendChild(opt);
            renderModelPickerSelectionDetail(modelPickerNormalSelectEl);
            return;
        }
        for (const model of models) {
            const key = model.providerId + '/' + model.modelId;
            const opt = document.createElement('option');
            opt.value = key;
            opt.textContent = model.providerName + ': ' + model.displayName;
            opt.title = key;
            if (key === composerState.currentModelKey) opt.selected = true;
            modelPickerNormalSelectEl.appendChild(opt);
        }
        renderModelPickerSelectionDetail(modelPickerNormalSelectEl);
    }

    /** Render sorted compaction choices with the empty fallback first, without saving or enabling a model. */
    function renderModelPickerCompactionList() {
        if (!(modelPickerCompactionSelectEl instanceof HTMLSelectElement)) return;
        modelPickerCompactionSelectEl.innerHTML = '';

        const closeOpt = document.createElement('option');
        closeOpt.value = '';
        closeOpt.textContent = t('compactionNotConfigured');
        if (!composerState.compactionEnabled || !composerState.compactionModelId) closeOpt.selected = true;
        modelPickerCompactionSelectEl.appendChild(closeOpt);

        for (const model of sortModelPickerOptions(composerState.compactionModelOptions)) {
            const key = model.providerId + '/' + model.modelId;
            const opt = document.createElement('option');
            opt.value = key;
            opt.textContent = model.providerName + ': ' + model.displayName;
            opt.title = key;
            if (composerState.compactionEnabled && key === composerState.compactionModelId) {
                opt.selected = true;
            }
            modelPickerCompactionSelectEl.appendChild(opt);
        }
        renderModelPickerSelectionDetail(modelPickerCompactionSelectEl);
    }

    /**
     * Render provider/model-ID ordered task-flow choices without applying unsaved changes.
     * The empty first option retains its existing fallback-to-normal-model meaning.
     */
    function renderModelPickerTaskFlowList() {
        if (!(modelPickerTaskFlowSelectEl instanceof HTMLSelectElement)) return;
        modelPickerTaskFlowSelectEl.innerHTML = '';

        const closeOpt = document.createElement('option');
        closeOpt.value = '';
        closeOpt.textContent = t('taskFlowNotConfigured');
        if (!composerState.taskFlowEnabled || !composerState.taskFlowModelId) closeOpt.selected = true;
        modelPickerTaskFlowSelectEl.appendChild(closeOpt);

        for (const model of sortModelPickerOptions(composerState.taskFlowModelOptions)) {
            const key = model.providerId + '/' + model.modelId;
            const opt = document.createElement('option');
            opt.value = key;
            opt.textContent = model.providerName + ': ' + model.displayName;
            opt.title = key;
            if (composerState.taskFlowEnabled && key === composerState.taskFlowModelId) {
                opt.selected = true;
            }
            modelPickerTaskFlowSelectEl.appendChild(opt);
        }
        renderModelPickerSelectionDetail(modelPickerTaskFlowSelectEl);
    }

    /**
     * 顶部模型条与模型选择弹窗的统一刷新入口。
     */
    function renderModelOptions() {
        renderModelsBar();
        renderModelPickerNormalList();
    }

    /**
     * 顶部模型条与模型选择弹窗的任务流栏刷新入口。
     */
    function renderTaskFlowModelOptions() {
        renderModelsBar();
        renderModelPickerTaskFlowList();
    }

    /**
     * 解析弹窗中已选中的普通 + 专家 radio，提取要下发的 providerId/modelId 对。
     *
     * 任务流/压缩 value 为空字符串时返回 null（语义为「未配置」）。
     *
     * @returns {{ normal: { providerId: string; modelId: string } | null; taskFlow: { providerId: string; modelId: string } | null; compaction: { providerId: string; modelId: string } | null }}
     */
    function readModelPickerSelection() {
        let normal = null;
        if (modelPickerNormalSelectEl instanceof HTMLSelectElement && modelPickerNormalSelectEl.value) {
            const value = modelPickerNormalSelectEl.value;
            const separator = value.indexOf('/');
            if (separator > 0) {
                normal = { providerId: value.slice(0, separator), modelId: value.slice(separator + 1) };
            }
        }
        let taskFlow = null;
        if (modelPickerTaskFlowSelectEl instanceof HTMLSelectElement && modelPickerTaskFlowSelectEl.value) {
            const value = modelPickerTaskFlowSelectEl.value;
            const separator = value.indexOf('/');
            if (separator > 0) {
                taskFlow = { providerId: value.slice(0, separator), modelId: value.slice(separator + 1) };
            }
        }
        let compaction = null;
        if (modelPickerCompactionSelectEl instanceof HTMLSelectElement && modelPickerCompactionSelectEl.value) {
            const value = modelPickerCompactionSelectEl.value;
            const separator = value.indexOf('/');
            if (separator > 0) {
                compaction = { providerId: value.slice(0, separator), modelId: value.slice(separator + 1) };
            }
        }
        return { normal, taskFlow, compaction };
    }

    /**
     * 打开模型选择弹窗：先刷新普通/任务流/压缩三栏列表，再调用原生 dialog.showModal。
     */
    function openModelPicker() {
        document.querySelector('[data-role="image-picker"]')?.close();
        if (!(modelPickerDialogEl instanceof HTMLDialogElement)) return;
        renderModelPickerNormalList();
        renderModelPickerTaskFlowList();
        renderModelPickerCompactionList();
        if (!modelPickerDialogEl.open) modelPickerDialogEl.showModal();
    }

    /**
     * 打开低命中率解决方案弹窗。
     *
     * 模型名来自当前 usage 片段并通过 textContent 写入，不拼接 HTML。原生 dialog
     * 负责 Escape 关闭；close 事件统一恢复触发按钮焦点。
     *
     * @param {string|undefined} modelName 响应使用的模型名。
     * @param {HTMLElement} trigger 打开弹窗的按钮。
     */
    function showCacheSolutionDialog(modelName, trigger) {
        if (!(cacheSolutionDialogEl instanceof HTMLDialogElement)) return;
        const displayModel = modelName ? String(modelName) : t('cacheSolutionUnknownModel');
        if (cacheSolutionStepsEl) cacheSolutionStepsEl.textContent = tf('cacheSolutionSteps', { model: displayModel });
        cacheSolutionTriggerEl = trigger;
        applyI18n();
        // applyI18n 不处理动态模型占位符，静态翻译更新后再恢复步骤文本。
        if (cacheSolutionStepsEl) cacheSolutionStepsEl.textContent = tf('cacheSolutionSteps', { model: displayModel });
        if (!cacheSolutionDialogEl.open) cacheSolutionDialogEl.showModal();
        if (cacheSolutionCloseEl instanceof HTMLElement) cacheSolutionCloseEl.focus();
    }

    /** 关闭解决方案弹窗；焦点由 close 事件统一恢复。 */
    function closeCacheSolutionDialog() {
        if (cacheSolutionDialogEl instanceof HTMLDialogElement && cacheSolutionDialogEl.open) {
            cacheSolutionDialogEl.close();
        }
    }

    var TASK_RESTORE_COUNTDOWN_SECONDS = 10;

    /** 恢复对话框倒计时 setInterval 句柄；无倒计时进行中时为 null。 */
    var taskRestoreCountdownTimer = null;

    /**
     * 停止恢复对话框倒计时并把「继续」按钮文案还原。
     *
     * 用户手动三选一、或倒计时自然结束后都必须调用，避免残留定时器再触发一次
     * resolveTaskRestore。
     */
    function stopTaskRestoreCountdown() {
        if (taskRestoreCountdownTimer !== null) {
            clearInterval(taskRestoreCountdownTimer);
            taskRestoreCountdownTimer = null;
        }
        if (taskRestoreContinueEl) taskRestoreContinueEl.textContent = t('restoreContinue');
    }

    /**
     * 弹出任务流恢复对话框，展示恢复出的标题/摘要/进度。
     *
     * 由扩展端在 webview/ready 后下发 taskFlow/restorePrompt 触发；用户三选一
     * （继续 / 清除 / 稍后）后通过 taskFlow/restoreChoice 回传扩展。
     *
     * 弹出同时启动 {@link TASK_RESTORE_COUNTDOWN_SECONDS} 秒倒计时：无人处理时
     * 自动按「继续」提交。这样即使弹窗在任务流推进途中被误弹，也不会把任务流
     * 卡在模态框后面，用户无人值守时能自愈。
     *
     * @param {{title?: string, summary?: string, progress?: string}} payload 恢复出的任务流信息。
     */
    function showTaskRestoreDialog(payload) {
        if (!(taskRestoreDialogEl instanceof HTMLDialogElement)) return;
        var info = payload || {};
        if (taskRestoreSummaryEl) taskRestoreSummaryEl.textContent = info.summary || t('restoreDesc');
        if (taskRestoreNameEl) taskRestoreNameEl.textContent = info.title || '';
        if (taskRestoreProgressEl) taskRestoreProgressEl.textContent = info.progress || '';
        if (!taskRestoreDialogEl.open) taskRestoreDialogEl.showModal();
        stopTaskRestoreCountdown();
        var remain = TASK_RESTORE_COUNTDOWN_SECONDS;
        if (taskRestoreContinueEl) taskRestoreContinueEl.textContent = t('restoreContinue') + ' (' + remain + 's)';
        taskRestoreCountdownTimer = setInterval(function () {
            remain -= 1;
            if (remain > 0) {
                if (taskRestoreContinueEl) taskRestoreContinueEl.textContent = t('restoreContinue') + ' (' + remain + 's)';
                return;
            }
            resolveTaskRestore('continue');
        }, 1000);
    }

    /**
     * 关闭任务流恢复对话框并回传用户选择。
     *
     * @param {'continue' | 'clear' | 'dismiss'} choice 用户选择。
     */
    function resolveTaskRestore(choice) {
        stopTaskRestoreCountdown();
        if (taskRestoreDialogEl instanceof HTMLDialogElement && taskRestoreDialogEl.open) {
            taskRestoreDialogEl.close();
        }
        post({ type: 'taskFlow/restoreChoice', choice: choice });
    }

    /**
     * 关闭模型选择弹窗。原生 dialog.close 同时会处理键盘焦点归还。
     */
    function closeModelPicker() {
        if (modelPickerDialogEl instanceof HTMLDialogElement && modelPickerDialogEl.open) {
            modelPickerDialogEl.close();
        }
    }

    /** Open this Webview's native CLI history and request a fresh list without switching either chat. */
    function openSessions() {
        if (!(sessionListDialogEl instanceof HTMLElement)) return;
        if (sessionListContentEl) {
            sessionListContentEl.innerHTML = '<p class="session-panel__loading" data-i18n="sessionsLoading">' + escapeHtml(t('sessionsLoading')) + '</p>';
        }
        sessionListDialogEl.inert = false;
        sessionListDialogEl.setAttribute('aria-hidden', 'false');
        openSessionsEl?.setAttribute('aria-expanded', 'true');
        sessionListDialogEl.querySelector('button[data-role="session-list-close"]')?.focus();
        post({ type: 'sessions/list' });
    }

    /** Close the history drawer and restore focus without resetting history, models or the current CLI. */
    function closeSessionList() {
        if (sessionListDialogEl instanceof HTMLElement) {
            sessionListDialogEl.setAttribute('aria-hidden', 'true');
            sessionListDialogEl.inert = true;
            openSessionsEl?.setAttribute('aria-expanded', 'false');
            openSessionsEl?.focus();
        }
    }

    /** Render escaped native-history entries and resume only the selected history in this originating Webview. */
    function renderSessionList(sessions) {
        if (!sessionListContentEl) return;
        if (!sessions || sessions.length === 0) {
            sessionListContentEl.innerHTML = '<p class="session-panel__empty" data-i18n="sessionsEmpty">' + escapeHtml(t('sessionsEmpty')) + '</p>';
            return;
        }
        var now = Date.now();
        var groups = [];
        var groupMap = {};
        sessions.forEach(function (s) {
            var label = getSessionDateGroup(s.lastModified, now);
            if (!groupMap[label]) {
                groupMap[label] = [];
                groups.push(label);
            }
            groupMap[label].push(s);
        });
        var html = '';
        groups.forEach(function (label) {
            html += '<div class="session-list__group"><div class="session-list__group-label">' + escapeHtml(label) + '</div>';
            groupMap[label].forEach(function (s) {
                var timeAgo = formatTimeAgo(s.lastModified, now);
                var branch = s.gitBranch ? '<span class="session-list__branch">' + escapeHtml(s.gitBranch) + '</span>' : '';
                html += '<button type="button" class="session-list__item" data-session-id="' + escapeHtml(s.sessionId) + '">'
                    + '<span class="session-list__dot"></span>'
                    + '<span class="session-list__summary">' + escapeHtml(s.summary) + '</span>'
                    + '<span class="session-list__meta">' + branch + '<span class="session-list__time">' + escapeHtml(timeAgo) + '</span></span>'
                    + '</button>';
            });
            html += '</div>';
        });
        sessionListContentEl.innerHTML = html;
        sessionListContentEl.querySelectorAll('.session-list__item').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var sid = btn.getAttribute('data-session-id');
                if (sid) {
                    post({ type: 'session/resume', sessionId: sid });
                    closeSessionList();
                }
            });
        });
    }

    /** Group histories in the active UI language using local calendar days, including daylight-saving changes. */
    function getSessionDateGroup(ts, now) {
        var d = new Date(ts);
        var n = new Date(now);
        var dDay = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
        var nDay = Date.UTC(n.getFullYear(), n.getMonth(), n.getDate());
        var diff = nDay - dDay;
        if (diff === 0) return t('sessionsToday');
        if (diff === 86400000) return t('sessionsYesterday');
        if (diff < 7 * 86400000) return t('sessionsWeek');
        if (diff < 30 * 86400000) return t('sessionsMonth');
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    }

    /** Format relative history timestamps with the current chat language rather than hard-coded English suffixes. */
    function formatTimeAgo(ts, now) {
        var diff = Math.max(0, Math.floor((now - ts) / 1000));
        var value = diff < 60 ? diff : diff < 3600 ? Math.floor(diff / 60) : diff < 86400 ? Math.floor(diff / 3600) : Math.floor(diff / 86400);
        var unit = diff < 60 ? 'second' : diff < 3600 ? 'minute' : diff < 86400 ? 'hour' : 'day';
        return new Intl.RelativeTimeFormat(currentLanguage, { numeric: 'always', style: 'short' }).format(value === 0 ? 0 : -value, unit);
    }

    function escapeHtml(str) {
        return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    /**
     * 提交模型选择弹窗：把普通 / 任务流 / 压缩三栏的选择写回 composerState，
     * 通过 models/applyPair 下发宿主，并刷新顶部模型条。
     */
    function submitModelPicker() {
        const selection = readModelPickerSelection();
        if (selection.normal) {
            composerState.currentModelKey = selection.normal.providerId + '/' + selection.normal.modelId;
        }
        composerState.taskFlowEnabled = !!selection.taskFlow;
        composerState.taskFlowModelId = selection.taskFlow ? (selection.taskFlow.providerId + '/' + selection.taskFlow.modelId) : '';
        composerState.compactionEnabled = !!selection.compaction;
        composerState.compactionModelId = selection.compaction ? (selection.compaction.providerId + '/' + selection.compaction.modelId) : '';
        renderModelsBar();
        post({ type: 'models/applyPair', normal: selection.normal, taskFlow: selection.taskFlow, compaction: selection.compaction });
        closeModelPicker();
    }

    /**
     * 渲染输入框工具栏中的 Claude CLI 权限模式下拉框。
     *
     * 当前只暴露常用的 `acceptEdits` 与 `bypassPermissions` 两项，避免把 CLI 的
     * default/auto/plan 等高级模式放到聊天快捷入口里造成误选。
     */
    function renderPermissionModeSelect() {
        if (!(permissionModeSelectEl instanceof HTMLButtonElement)) return;
        window.llsAccessPicker.bind(permissionModeSelectEl, currentLanguage, composerState.permissionMode, mode => {
            if (!composerState.chatRunning) post({ type: 'permissionMode/select', mode });
        });
    }

    /**
     * 将模型弹窗里的缓存时长下拉框同步为 composerState.cacheTtl 当前值。
     */
    function renderCacheTtlSelect() {
        if (!(modelPickerCacheTtlSelectEl instanceof HTMLSelectElement)) return;
        const ttl = composerState.cacheTtl === '5m' || composerState.cacheTtl === '1h' ? composerState.cacheTtl : 'default';
        modelPickerCacheTtlSelectEl.value = ttl;
    }

    /**
     * 在 Chat Webview 内展示轻量提示，不触发 VS Code 系统通知。
     *
     * @param {'info' | 'success' | 'warn' | 'error'} level 提示级别。
     * @param {string} text 提示文本。
     */
    function hideChatToast() {
        if (!toastEl) return;
        window.clearTimeout(toastTimer);
        toastEl.classList.remove('chat-toast--visible');
        toastEl.setAttribute('aria-hidden', 'true');
        toastEl.textContent = '';
        delete toastEl.dataset.viewGeneration;
    }

    function showToast(level, text, viewGeneration) {
        if (!toastEl) return;
        if (toastTimer) window.clearTimeout(toastTimer);
        if (viewGeneration) toastEl.dataset.viewGeneration = viewGeneration;
        else delete toastEl.dataset.viewGeneration;
        toastEl.textContent = text || '';
        toastEl.dataset.level = level || 'info';
        toastEl.classList.add('chat-toast--visible');
        toastEl.setAttribute('aria-hidden', 'false');
        toastTimer = window.setTimeout(hideChatToast, 5000);
    }

    /**
     * 根据真实生成状态更新边框流光、思考折叠状态和输入框控件。
     * 输入框上方不再显示三点等待指示器，也不为其保留空间。
     *
     * @param {boolean} running 当前聊天是否正在生成响应。
     */
    function setChatRunning(running) {
        composerState.chatRunning = !!running;
        if (typeof thinkingUi !== 'undefined' && thinkingUi && messagesEl) {
            if (running) {
                messagesEl.querySelectorAll('.message_07S1Yg[data-role="assistant"][data-pending="true"]').forEach(function (item) { thinkingUi.settle(item, true); });
            } else if (!chatClipboard.defer('thinking-settle', messagesEl, function () { if (!composerState.chatRunning) thinkingUi.settle(messagesEl, false); })) {
                thinkingUi.settle(messagesEl, false);
            }
        }
        const composerBox = document.querySelector('.composer-box');
        if (composerShellEl instanceof HTMLElement) {
            composerShellEl.classList.toggle('chat-input--running', composerState.chatRunning);
            composerShellEl.dataset.running = composerState.chatRunning ? 'true' : 'false';
        }
        if (composerBox instanceof HTMLElement) {
            composerBox.classList.toggle('composer-box--running', composerState.chatRunning);
            composerBox.dataset.running = composerState.chatRunning ? 'true' : 'false';
        }
        // 运行中禁用：顶部模型选择 / 权限模式选择，以及输入框下方的专家模型
        // 选择和 CC 任务流按钮，避免在响应过程中误触发切换/重启或弹出面板。
        applyRunningDisabledControls(composerState.chatRunning);
        if (tokenMeterWrapEl instanceof HTMLElement) {
            tokenMeterWrapEl.classList.toggle('is-disabled', composerState.chatRunning || composerState.compacting);
            if (composerState.chatRunning || composerState.compacting) closeTokenMeterPopover();
        }
        updateComposerAction();
    }

    /** Keep task activity decoration separate from the action available in the composer. */
    function updateComposerAction() {
        if (!(sendEl instanceof HTMLButtonElement)) return;
        const stop = !desktopQueueView && composerState.chatRunning;
        const hasDraft = !!composerEl?.value.trim() || composerState.attachments.some(item => item.source !== 'default');
        const label = t(stop ? 'stopResponse' : 'sendMessage');
        sendEl.textContent = stop ? '■' : '↑';
        sendEl.title = composerState.compacting ? '正在压缩上下文…' : label;
        sendEl.setAttribute('aria-label', label);
        sendEl.dataset.mode = stop ? 'stop' : 'send';
        sendEl.disabled = composerState.compacting || (desktopQueueView && (!hasDraft || !!pendingSidebarSend || !!composerEl?.readOnly || !!composerEl?.hasAttribute?.('data-native-history')));
        queuePanel?.controls(desktopQueueView && composerState.chatRunning);
    }

    /** Message cards own their pending decoration, not the host's confirmed send/stop state. */
    function setChatPendingFromMessage(pending) {
        if (!composerState.hasHostRunningState) setChatRunning(composerState.backendRunning || !!pending);
    }

    /**
     * 运行中禁用会改变任务的控件；远程办公仅查看/明确管理绑定，保持可点击。
     *
     * 通过原生 `disabled` 属性禁止点击和聚焦，同时给容器加 `is-running-disabled`
     * 标记，便于 CSS 在需要时进一步降低视觉强度。
     *
     * @param {boolean} running 是否运行中。
     */
    function applyRunningDisabledControls(running) {
        if (running) window.llsAccessPicker.close(false);
        const selectors = [
            '[data-role="model-select"]',
            '[data-role="permission-mode-select"]',
            '[data-role="composer-shortcut-bar"] .composer-shortcut-button:not([data-role="remote-office-open"]):not([data-role="task-history-open"])'
        ];
        for (const sel of selectors) {
            const nodes = document.querySelectorAll(sel);
            nodes.forEach(node => {
                if (node instanceof HTMLButtonElement || node instanceof HTMLSelectElement || node instanceof HTMLInputElement) {
                    node.disabled = !!running;
                }
                if (node instanceof HTMLElement) {
                    node.classList.toggle('is-running-disabled', !!running);
                }
            });
        }
    }

    /**
     * 回车发送；合成中的回车只确认候选词。Mac 拼音有时提前结束合成，
     * 仅在刚结束合成、方向键没有移动光标时保留一次候选词确认保护。
     * @param {Element|null} el 输入框或重发编辑框。
     * @param {() => void} onSend 与发送按钮共用的提交逻辑。
     */
    function installImeEnterGuard(el, onSend) {
        let composing = false;
        let committedAt = -Infinity;
        let candidate;
        const mac = /Mac/i.test(navigator.platform);
        function reset() {
            composing = false;
            committedAt = -Infinity;
            candidate = undefined;
        }
        el?.addEventListener('compositionstart', () => { reset(); composing = true; });
        el?.addEventListener('compositionend', event => {
            composing = false;
            committedAt = event.timeStamp;
        });
        el?.addEventListener('blur', reset);
        el?.addEventListener('pointerdown', () => { candidate = undefined; committedAt = -Infinity; });
        return (event) => {
            if (event.defaultPrevented || composing || event.isComposing || event.keyCode === 229) {
                candidate = undefined;
                return;
            }
            if (mac && event.key.startsWith('Arrow') && event.timeStamp - committedAt < 1000) {
                candidate = { start: el.selectionStart, end: el.selectionEnd, at: event.timeStamp };
                return;
            }
            const confirming = candidate && event.timeStamp - candidate.at < 1000 &&
                el.selectionStart === candidate.start && el.selectionEnd === candidate.end;
            reset();
            if (event.key !== 'Enter' || event.shiftKey) return;
            event.preventDefault();
            if (!confirming && !event.repeat) onSend();
        };
    }

    /**
     * 根据 textarea 内容自动调整输入框高度。
     */
    /** Reflow the draft and synchronize the send button after user input or host-driven draft changes. */
    function autoResizeComposer() {
        if (!(composerEl instanceof HTMLTextAreaElement)) return;
        composerEl.style.height = 'auto';
        composerEl.style.height = Math.min(Math.max(composerEl.scrollHeight, 72), 260) + 'px';
        updateComposerAction();
    }

    /**
     * 设置拖拽文件进入/离开输入区的视觉反馈。
     *
     * @param {boolean} active 是否显示拖放覆盖层。
     */
    function setDropActive(active) {
        composerShellEl?.classList.toggle('chat-input--dragging', active);
        dropOverlayEl?.setAttribute('aria-hidden', active ? 'false' : 'true');
    }

    /**
     * 从 drop 事件中收集文件路径并添加为上下文。
     *
     * 兼容三种来源：
     *   1. VS Code 内部拖拽：从 text/uri-list 等 MIME 解析 URI。
     *   2. OS 文件管理器拖拽（Electron < 32）：file.path 直接可用。
     *   3. OS 文件管理器拖拽（Electron >= 32 或 Web）：file.path 为空，
     *      读取 ArrayBuffer 转 base64 发送给扩展宿主，由宿主写到临时目录。
     *
     * @param {DragEvent} event 浏览器拖放事件。
     */
    async function handleDrop(event) {
        event.preventDefault();
        event.stopPropagation();
        composerState.dragDepth = 0;
        setDropActive(false);
        if (composerEl?.readOnly) return;
        const paths = [];
        const transfer = event.dataTransfer;
        if (!transfer) {
            post({ type: 'log', level: 'warn', message: '[drop] 没有 dataTransfer' });
            return;
        }
        const { paths: textPaths, debug } = extractDroppedTextPaths(transfer);
        paths.push(...textPaths);
        const itemSnapshot = [];
        for (const item of Array.from(transfer.items || [])) {
            itemSnapshot.push({ kind: item.kind, type: item.type });
            if (item.kind === 'file') {
                const file = item.getAsFile();
                const filePath = extractDroppedFilePath(item, file || undefined);
                if (filePath) paths.push(filePath);
            }
        }
        const fileSnapshot = [];
        /** @type {File[]} 没有 path 的真实 File 对象，需要走 ArrayBuffer 上传通道。 */
        const filesNeedingUpload = [];
        for (const file of Array.from(transfer.files || [])) {
            fileSnapshot.push({ name: file.name, path: file.path || '', type: file.type, size: file.size });
            const filePath = file.path || '';
            if (filePath) {
                if (!paths.includes(filePath)) paths.push(filePath);
            } else if (file.name) {
                filesNeedingUpload.push(file);
            }
        }
        const types = Array.from(transfer.types || []);
        post({
            type: 'log',
            level: 'info',
            message: '[drop] types=' + JSON.stringify(types)
                + ' items=' + JSON.stringify(itemSnapshot)
                + ' files=' + JSON.stringify(fileSnapshot)
                + ' parsedPaths=' + JSON.stringify(paths)
                + ' needUpload=' + JSON.stringify(filesNeedingUpload.map((f) => f.name))
                + ' rawData=' + JSON.stringify(debug)
        });
        if (paths.length > 0) addAttachments(paths);
        if (filesNeedingUpload.length > 0) {
            await uploadDroppedFiles(filesNeedingUpload);
        }
        if (paths.length === 0 && filesNeedingUpload.length === 0) {
            post({ type: 'log', level: 'warn', message: '[drop] 未解析到任何文件，请反馈 rawData 给开发者' });
            return;
        }
        composerEl?.focus();
    }

    /**
     * 将拖入的浏览器 File 列表通过 ArrayBuffer 上传给扩展宿主，
     * 宿主负责写入临时目录后返回真实路径。
     *
     * @param {File[]} files 浏览器 File 对象列表。
     */
    async function uploadDroppedFiles(files) {
        await uploadBlobFiles(files, 'drop');
    }

    /**
     * 根据剪贴板图片 MIME 和当前时间生成稳定可读的临时文件名。
     *
     * @param {File} file 剪贴板中的图片 File 对象。
     * @param {number} index 当前粘贴批次内的图片序号。
     * @returns {string} 用于上传和展示的图片文件名。
     */
    function createPastedImageName(file, index) {
        const mime = String(file?.type || '').toLowerCase();
        const name = String(file?.name || '').trim();
        if (name && name !== 'image.png') return name;
        const extensionMap = {
            'image/png': 'png',
            'image/jpeg': 'jpg',
            'image/jpg': 'jpg',
            'image/gif': 'gif',
            'image/webp': 'webp',
            'image/bmp': 'bmp',
            'image/tiff': 'tiff'
        };
        const extension = extensionMap[mime] || 'png';
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        return 'pasted-image-' + stamp + '-' + (index + 1) + '.' + extension;
    }

    /**
     * 生成粘贴图片在附件栏里的展示名，只显示文件类型，不暴露临时文件名。
     *
     * @param {File} file 剪贴板中的图片 File 对象。
     * @returns {string} 文件类型展示名。
     */
    function pastedImageDisplayName(file) {
        const mime = String(file?.type || '').trim();
        if (mime) return mime.replace(/^image\//i, '').toUpperCase();
        return 'IMAGE';
    }

    /**
     * 将粘贴或拖放得到的浏览器 File 上传给扩展宿主，并先插入 pending 附件占位。
     *
     * @param {File[]} files 浏览器 File 对象列表。
     * @param {'drop' | 'paste'} source 文件来源。
     */
    async function uploadBlobFiles(files, source) {
        let index = 0;
        for (const file of files) {
            const placeholderId = createClientId();
            try {
                const uploadName = source === 'paste' ? createPastedImageName(file, index) : (file.name || createPastedImageName(file, index));
                index += 1;
                composerState.attachments.push({ id: placeholderId, path: '__pending__/' + uploadName, name: source === 'paste' ? pastedImageDisplayName(file) : uploadName, source });
                renderAttachments();
                const buffer = await file.arrayBuffer();
                const bytes = new Uint8Array(buffer);
                let binary = '';
                for (let byteIndex = 0; byteIndex < bytes.length; byteIndex += 1) binary += String.fromCharCode(bytes[byteIndex]);
                const base64 = btoa(binary);
                post({
                    type: 'file/uploadBlob',
                    clientId: placeholderId,
                    name: uploadName,
                    displayName: source === 'paste' ? pastedImageDisplayName(file) : undefined,
                    size: file.size,
                    mime: file.type || 'application/octet-stream',
                    base64
                });
            } catch (err) {
                removeAttachment(placeholderId);
                showToast('warn', t('pasteImageFailed'));
                post({ type: 'log', level: 'error', message: '[' + source + '] 读取文件失败：' + (err instanceof Error ? err.message : String(err)) });
            }
        }
    }

    /**
     * 从惰性的 HTML 模板提取图片来源；不把剪贴板 HTML 插入文档或执行脚本。
     * @param {string} html 剪贴板 text/html。
     * @returns {{ sources: string[], skipped: boolean, limited: boolean }} 可交宿主读取的图片及省略状态。
     */
    function collectPastedHtmlImages(html) {
        const template = document.createElement('template');
        template.innerHTML = html;
        const sourceMatch = /^SourceURL:\s*(https?:\/\/[^\r\n]+)/im.exec(html);
        const baseHref = template.content.querySelector('base[href]')?.getAttribute('href');
        let base = sourceMatch?.[1];
        try {
            if (baseHref) base = new URL(baseHref, base).href;
            if (base && !/^https?:/i.test(base)) base = undefined;
        } catch { base = undefined; }
        const sources = [];
        const seen = new Set();
        let skipped = false;
        let limited = false;
        for (const image of template.content.querySelectorAll('img')) {
            const src = (image.getAttribute('src') || '').trim();
            const lazy = (image.getAttribute('data-src') || image.getAttribute('data-original') || '').trim();
            const candidate = (!src || /^(?:about:blank|data:image\/gif)/i.test(src)) && lazy ? lazy : src || lazy;
            if (!candidate) { skipped = true; continue; }
            let url;
            try { url = new URL(candidate, base); } catch { skipped = true; continue; }
            if (!['http:', 'https:', 'data:'].includes(url.protocol) || url.username || url.password) { skipped = true; continue; }
            if (url.protocol === 'data:' && !/^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|tiff);base64,/i.test(url.href)) { skipped = true; continue; }
            url.hash = '';
            if (seen.has(url.href)) continue;
            seen.add(url.href);
            if (sources.length >= 5) { limited = true; continue; }
            sources.push(url.href);
        }
        return { sources, skipped, limited };
    }

    /**
     * 为 HTML 图片创建上传占位并交宿主下载，绕开 Webview 的 CORS/CSP 限制。
     * @param {string[]} sources 图片来源，限本次用户粘贴的前五张。
     * @returns {void}
     */
    function importPastedHtmlImages(sources) {
        const images = sources.map((src) => {
            const clientId = createClientId();
            composerState.attachments.push({ id: clientId, path: '__pending__/' + clientId, name: 'IMAGE', source: 'paste' });
            return { clientId, src };
        });
        if (images.length === 0) return;
        renderAttachments();
        post({ type: 'file/importClipboardImages', images });
    }

    /**
     * 区分聊天输入框中的文本与图片粘贴，支持 Cmd/Ctrl+V 和右键粘贴。
     *
     * 文字交给 textarea 原生粘贴，保留光标、选区替换和撤销记录；图片单独上传。
     * items 与 files 是同一剪贴板的两种视图，优先 items，缺失时才回退 files。
     * 有原生图片文件时优先使用，否则提取 HTML img 并交宿主读取。
     * @param {ClipboardEvent} event 浏览器剪贴板粘贴事件。
     * @returns {Promise<void>} 当前批次图片读取与上传消息发送完成。
     */
    async function handlePaste(event) {
        if (event.defaultPrevented || event.target !== composerEl || !(composerEl instanceof HTMLTextAreaElement)) return;
        if (composerEl.disabled || composerEl.readOnly) return;
        const transfer = event.clipboardData;
        if (!transfer) return;
        const imageFiles = [];
        for (const item of Array.from(transfer.items || [])) {
            if (item.kind !== 'file' || !String(item.type || '').toLowerCase().startsWith('image/')) continue;
            const file = item.getAsFile();
            if (file && !imageFiles.includes(file)) imageFiles.push(file);
        }
        if (imageFiles.length === 0) {
            for (const file of Array.from(transfer.files || [])) {
                if (!String(file.type || '').toLowerCase().startsWith('image/')) continue;
                if (!imageFiles.includes(file)) imageFiles.push(file);
            }
        }
        const plainText = transfer.getData('text/plain');
        const html = transfer.getData('text/html');
        const htmlImages = imageFiles.length === 0 && html ? collectPastedHtmlImages(html) : { sources: [], skipped: false, limited: false };
        if (htmlImages.skipped) showToast('warn', t('pasteImageFailed'));
        if (htmlImages.limited) showToast('warn', t('pasteImageLimit'));
        if (imageFiles.length === 0 && htmlImages.sources.length === 0) return;
        // 图文混合时不能阻止默认行为，否则同批文本会被吞掉。
        if (plainText.length === 0 && !html) event.preventDefault();
        event.stopPropagation();
        importPastedHtmlImages(htmlImages.sources);
        await uploadBlobFiles(imageFiles, 'paste');
    }

    /** 线路或语言变化时更新现有卡片链接，不重绘聊天；未收到宿主链接时不展示入口。 */
    function updateRemoteOfficeGuideLink(link = messagesEl?.querySelector('[data-role="remote-office-guide-link"]')) {
        if (!link) return;
        const url = remoteOfficeGuideLinks?.[currentLanguage];
        link.hidden = typeof url !== 'string' || !/^https:\/\/(?:work\.hlwidc\.com|www\.zhineng\.dev)\/(?:en|zh-cn|zh-tw|ja|ko|fr|de)\/remote\.html$/.test(url);
        if (!link.hidden) {
            link.href = url;
            link.title = url;
        } else {
            link.removeAttribute('href');
            link.removeAttribute('title');
        }
    }

    /**
     * 构造空会话的远程办公卡片。文案随 Webview 语言更新，教程在浏览器中打开。
     * @returns {HTMLElement} 远程办公卡片根节点。
     */
    function buildRemoteOfficeGuideCard() {
        const card = document.createElement('div');
        card.className = 'remoteOfficeGuide_07S1Yg';
        card.dataset.role = 'remote-office-guide';

        const head = document.createElement('div');
        head.className = 'remoteOfficeGuideHead_07S1Yg';

        const badge = document.createElement('span');
        badge.className = 'remoteOfficeGuideBadge_07S1Yg';
        badge.textContent = '🌐';
        badge.setAttribute('aria-hidden', 'true');
        head.appendChild(badge);

        const title = document.createElement('div');
        title.className = 'remoteOfficeGuideTitle_07S1Yg';
        title.textContent = t('remoteOfficeGuideTitle');
        title.dataset.i18n = 'remoteOfficeGuideTitle';
        head.appendChild(title);
        card.appendChild(head);

        const steps = document.createElement('ul');
        steps.className = 'remoteOfficeGuideSteps_07S1Yg';
        for (let i = 1; i <= 3; i += 1) {
            const li = document.createElement('li');
            li.className = 'remoteOfficeGuideStep_07S1Yg';
            li.dataset.i18n = 'remoteOfficeGuideStep' + i;
            li.textContent = t(li.dataset.i18n);
            steps.appendChild(li);
        }
        card.appendChild(steps);

        const link = document.createElement('a');
        link.className = 'remoteOfficeGuideLink_07S1Yg';
        link.dataset.role = 'remote-office-guide-link';
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = t('remoteOfficeGuideLink');
        link.dataset.i18n = 'remoteOfficeGuideLink';
        updateRemoteOfficeGuideLink(link);
        card.appendChild(link);

        const dismiss = document.createElement('button');
        dismiss.type = 'button';
        dismiss.className = 'remoteOfficeGuideDismiss_07S1Yg';
        dismiss.textContent = '×';
        dismiss.dataset.i18nTitle = 'remoteOfficeGuideDismiss';
        dismiss.dataset.i18nAriaLabel = 'remoteOfficeGuideDismiss';
        dismiss.title = t('remoteOfficeGuideDismiss');
        dismiss.setAttribute('aria-label', dismiss.title);
        dismiss.addEventListener('click', () => {
            // 使用独立状态键，曾关闭任务流卡片的用户仍能看到新的远程办公入口。
            try { vscode.setState(Object.assign({}, vscode.getState() || {}, { remoteOfficeGuideDismissed: true })); } catch (_) { /* ignore */ }
            card.remove();
        });
        card.appendChild(dismiss);
        return card;
    }

    /** 清空消息列表并显示空状态；仅在当前 Webview 未关闭远程办公卡片时附上该卡片。 */
    function renderEmptyState() {
        if (!messagesEl) return;
        messagesEl.innerHTML = '';
        let dismissed = false;
        try { dismissed = !!vscode.getState()?.remoteOfficeGuideDismissed; } catch (_) { /* ignore */ }
        const empty = document.createElement('div');
        empty.className = 'emptyState_07S1Yg';
        const content = document.createElement('div');
        content.className = 'emptyStateContent_07S1Yg';
        const text = document.createElement('p');
        text.className = 'emptyStateText_07S1Yg';
        text.textContent = t('emptyState');
        text.setAttribute('data-i18n', 'emptyState');
        content.appendChild(text);
        if (!dismissed) {
            content.appendChild(buildRemoteOfficeGuideCard());
        }
        empty.appendChild(content);
        messagesEl.appendChild(empty);
        renderTaskFlowTodoPanel();
    }

    /**
     * 判断消息列表当前是否处于"已经看到底部"的状态。
     *
     * 用户主动向上滚动查看历史时不应被新消息强行拉回底部；只有用户已经
     * 在底部附近（与底部距离小于阈值）才"跟随滚动"。
     *
     * @returns {boolean} 是否应该跟随滚动到底部。
     */
    function isScrolledNearBottom() {
        if (!messagesEl) return true;
        var threshold = 80;
        return (messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight) <= threshold;
    }

    /**
     * 一次性"强制下次渲染时滚到底部"标志。
     *
     * 在用户主动触发"重发"等动作时由扩展端发送的 `messages/truncate` 设置，
     * 紧随其后的第一次 append/patch 会消费它并把视图拉到底部，之后恢复
     * "智能跟随"逻辑。
     */
    var forceScrollToBottomOnce = false;

    /**
     * 是否等待下一条 pending assistant 消息渲染完成后再强制滚动到底部。
     *
     * 用户点击发送时，扩展端会先 append user 消息，再创建 pending assistant 占位。
     * 如果在 user 消息渲染后立即滚到底部，随后 pending 动画追加会把底部再次撑高，
     * 视觉上就像没有真正贴到底。因此这里由发送动作设置标记，等 pending indicator
     * 实际进入 DOM 后再滚动一次，保证最终停在加载动画下方。
     */
    var scrollAfterNextPendingAssistant = false;

    /**
     * 智能滚动到底部：仅当用户视图已经接近底部时才跟随，否则保留当前位置，
     * 避免向上查看历史时被新到达的 patch 强行拉到底部。
     *
     * 若 {@link forceScrollToBottomOnce} 为真，则无论当前位置如何都强制
     * 拉到底，并在消费后复位。
     *
     * @param {boolean} wasAtBottom 调用渲染逻辑**之前**是否已在底部。
     */
    function scrollToBottomIfNeeded(wasAtBottom) {
        if (!messagesEl) return;
        if (forceScrollToBottomOnce) {
            forceScrollToBottomOnce = false;
            messagesEl.scrollTop = messagesEl.scrollHeight;
            return;
        }
        if (!wasAtBottom) return;
        messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    /**
     * 判断任意可滚动元素当前是否处于"贴近自身底部"状态。
     *
     * 用于工具卡片内部的滚动容器（例如 .toolResultMarkdown_ZUQaOA、
     * .toolResultPre_ZUQaOA），它们各自有独立的 max-height + overflow:auto。
     * 在追加新内容前调用，
     * 记录用户当前是否在跟随；追加后再据此决定是否把 scrollTop 写到 scrollHeight。
     *
     * 若元素未启用滚动（scrollHeight 不超出 clientHeight），同样视为"在底部"，
     * 这样后续追加超出范围时自然进入跟随模式。
     *
     * @param {HTMLElement | null | undefined} el 目标可滚动容器。
     * @param {number} [threshold] 距离底部的像素阈值，默认 32px。
     * @returns {boolean} 是否处于贴近底部状态；元素为空时返回 true（默认跟随）。
     */
    function isElementScrolledNearBottom(el, threshold) {
        if (!(el instanceof HTMLElement)) return true;
        var th = typeof threshold === 'number' ? threshold : 32;
        return (el.scrollHeight - el.scrollTop - el.clientHeight) <= th;
    }

    /**
     * 仅在用户原本就贴近底部时，将容器的 scrollTop 拉到 scrollHeight，
     * 实现"跟随尾部"的滚动体验，避免向上回看时被新内容打断。
     *
     * @param {HTMLElement | null | undefined} el 目标可滚动容器。
     * @param {boolean} wasAtBottom 追加内容**之前**该容器是否贴近底部。
     */
    function scrollElementToBottomIfNeeded(el, wasAtBottom) {
        if (!(el instanceof HTMLElement)) return;
        if (!wasAtBottom) return;
        el.scrollTop = el.scrollHeight;
    }

    /**
     * 局部截断消息：从指定 index 起（含自身）的所有 .message_07S1Yg 节点一并移除。
     *
     * 不动 messages 容器本身、不动 scrollTop，避免触发"先到顶再到底"闪滚。
     * 若目标节点不存在则静默忽略。
     *
     * 这里按 `data-index`（在 {@link appendMessage} 中写入的消息位置坐标）寻址，
     * 比按消息 id 更稳定：扩展端只需传一个简单的整数索引，前端按位置直接命中。
     *
     * @param {number} fromIndex 起始消息索引（基于扩展端 chatMessages 数组的下标）。
     */
    function truncateMessagesFromIndex(fromIndex) {
        if (!messagesEl) return;
        if (typeof fromIndex !== 'number' || !isFinite(fromIndex) || fromIndex < 0) return;
        var startNode = messagesEl.querySelector('.message_07S1Yg[data-index="' + String(fromIndex) + '"]');
        if (!(startNode instanceof HTMLElement)) {
            // 兜底：找不到精确 index 时，删除所有 data-index >= fromIndex 的节点。
            var allNodes = messagesEl.querySelectorAll('.message_07S1Yg[data-index]');
            for (var n = 0; n < allNodes.length; n++) {
                var node = allNodes[n];
                var idx = parseInt(node.dataset.index || '-1', 10);
                if (isFinite(idx) && idx >= fromIndex) node.remove();
            }
            return;
        }
        // 一次性收集起始节点及其所有后续兄弟，避免边删边遍历。
        var toRemove = [];
        var cur = startNode;
        while (cur) {
            toRemove.push(cur);
            cur = cur.nextElementSibling instanceof HTMLElement ? cur.nextElementSibling : null;
        }
        for (var i = 0; i < toRemove.length; i++) toRemove[i].remove();
    }

    /**
     * 判断一行是否为 Markdown 引用行。
     *
     * 同时接受 "> 内容" 与表示空引用行的裸 ">"。
     *
     * @param {string} trimmedLine 已 trim 的行文本。
     * @returns {boolean} 是引用行时返回 true。
     */
    function isQuoteLine(trimmedLine) {
        return trimmedLine === '>' || trimmedLine.startsWith('> ');
    }

    /**
     * 去掉引用行的 ">" 标记，返回其内容。
     *
     * @param {string} trimmedLine 已 trim 的引用行文本。
     * @returns {string} 去掉标记后的内容；裸 ">" 返回空串。
     */
    function stripQuoteMarker(trimmedLine) {
        return trimmedLine === '>' ? '' : trimmedLine.substring(2);
    }

    /**
     * 参考项目风格的 Markdown 渲染器。
     * 将 Markdown 文本解析为 DOM 节点并追加到容器中，使用参考项目的 CSS 类名。
     *
     * @param {HTMLElement} container 消息内容容器。
     * @param {string} markdownText 原始 Markdown 文本。
     * @returns {HTMLElement|undefined} 本次渲染产生的根节点。
     */
    // Read the attribute, not anchor.href: relative paths belong to the workspace, not the Webview.
    function openMarkdownFileLink(event) {
        const link = event.target.closest('a[href]');
        if (!link) return;
        const href = link.getAttribute('href').trim();
        if (!href || /^(?:[#?]|\/\/)/.test(href)) return;
        if (/^[a-z][a-z\d+.-]*:/i.test(href) && !/^(?:file:\/\/|[a-z]:[\\/])/i.test(href)) return;
        const lines = href.match(/#L(\d+)(?:-L?(\d+))?$/);
        event.preventDefault();
        post({ type: 'file/open', markdown: true, path: lines ? href.slice(0, lines.index) : href,
            line: lines ? Number(lines[1]) : undefined, endLine: lines && lines[2] ? Number(lines[2]) : undefined });
    }

    function renderMarkdown(container, markdownText) {
        if (!markdownText) return undefined;
        if (isLongOutput(markdownText)) {
            return appendCollapsibleText(container, markdownText, t('longTextOutput'));
        }
        const wrapper = document.createElement('div');
        wrapper.className = 'root_-a7MRw markdownRoot_07S1Yg';
        wrapper.addEventListener('click', openMarkdownFileLink);
        // 按行分割，执行简易 Markdown 解析
        const lines = markdownText.split('\n');
        let i = 0;
        let inCodeBlock = false;
        let codeBlockLang = '';
        let codeBlockLines = [];
        let inTable = false;
        let tableData = [];
        let listStack = []; // 用于嵌套列表

        /**
         * 追加带独立语言工具条和复制按钮的代码块，不把按钮锚定到整段 Markdown。
         *
         * @param {string} text 代码文本。
         * @param {string} lang 语言标识，无则传空串。
         */
        function appendCodeBlock(text, lang) {
            const codeWrapper = document.createElement('div');
            codeWrapper.className = 'codeBlockWrapper_-a7MRw chat-code-block';
            codeWrapper.dataset.codeLanguage = lang || 'code';
            const pre = document.createElement('pre');
            const code = document.createElement('code');
            if (lang) code.dataset.language = lang;
            code.textContent = text;
            pre.appendChild(code);
            codeWrapper.appendChild(pre);
            // 添加复制按钮（参考项目风格）
            const copyBtn = createCopyButton(text);
            copyBtn.className = 'copyButton_CEmTFw copyButton_-a7MRw';
            codeWrapper.appendChild(copyBtn);
            wrapper.appendChild(codeWrapper);
        }

        function flushCodeBlock() {
            if (codeBlockLines.length === 0) return;
            appendCodeBlock(codeBlockLines.join('\n'), codeBlockLang);
            codeBlockLang = '';
            codeBlockLines = [];
        }

        function flushTable() {
            if (tableData.length === 0) return;
            const table = document.createElement('table');
            const thead = document.createElement('thead');
            const tbody = document.createElement('tbody');
            // 表头（第一行）
            if (tableData.length > 0) {
                const headerRow = document.createElement('tr');
                const headerCells = tableData[0].map(function (cell) {
                    const th = document.createElement('th');
                    th.textContent = cell.trim();
                    return th;
                });
                headerCells.forEach(function (th) { headerRow.appendChild(th); });
                thead.appendChild(headerRow);
            }
            // 数据行（从第三行开始，第二行是分隔符）
            for (var t = 2; t < tableData.length; t++) {
                var dataRow = document.createElement('tr');
                var dataCells = tableData[t].map(function (cell) {
                    var td = document.createElement('td');
                    td.textContent = cell.trim();
                    return td;
                });
                dataCells.forEach(function (td) { dataRow.appendChild(td); });
                tbody.appendChild(dataRow);
            }
            table.appendChild(thead);
            table.appendChild(tbody);
            wrapper.appendChild(table);
            tableData = [];
        }

        function closeLists(untilDepth) {
            var depth = typeof untilDepth === 'number' ? untilDepth : 0;
            while (listStack.length > depth) {
                var entry = listStack.pop();
                wrapper.appendChild(entry.list);
            }
        }

        function getListItemPrefix(line) {
            var m = line.match(/^(\s*)([-*+]\s|(\d+)[.)]\s)/);
            if (m) {
                var indent = m[1].length;
                var ordered = !!m[3];
                return { indent: indent, ordered: ordered, prefix: m[2], match: m[0] };
            }
            return null;
        }

        while (i < lines.length) {
            var line = lines[i];
            var trimmed = line.trim();

            // 处理代码块结束
            if (inCodeBlock) {
                if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
                    flushCodeBlock();
                    inCodeBlock = false;
                    i++;
                    continue;
                }
                codeBlockLines.push(line);
                i++;
                continue;
            }

            // 处理代码块开始
            if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
                flushTable();
                closeLists(0);
                var langMatch = trimmed.match(/^```(\w*)/);
                codeBlockLang = langMatch ? langMatch[1] : '';
                inCodeBlock = true;
                i++;
                continue;
            }

            // 空行
            if (!trimmed) {
                closeLists(0);
                flushTable();
                i++;
                continue;
            }

            // 表格行
            if (trimmed.startsWith('|')) {
                var cells = trimmed.split('|').filter(Boolean);
                if (cells.length > 0) {
                    tableData.push(cells);
                    inTable = true;
                    i++;
                    continue;
                }
            } else if (inTable) {
                flushTable();
            }

            // 水平线
            if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(trimmed)) {
                closeLists(0);
                var hr = document.createElement('hr');
                wrapper.appendChild(hr);
                i++;
                continue;
            }

            // 标题
            var headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
            if (headingMatch) {
                closeLists(0);
                var level = headingMatch[1].length;
                var h = document.createElement('h' + Math.min(level, 6));
                h.textContent = headingMatch[2];
                wrapper.appendChild(h);
                i++;
                continue;
            }

            // 引用块
            // 思考块的空行会产出裸 ">"（"> " 经 trim 后丢掉尾空格），必须与 "> xxx"
            // 一并视为引用行，否则空行会把同一个思考块劈成两个 blockquote。
            if (isQuoteLine(trimmed)) {
                closeLists(0);
                var blockquote = document.createElement('blockquote');
                var quoteLines = [stripQuoteMarker(trimmed)];
                i++;
                while (i < lines.length && isQuoteLine(lines[i].trim())) {
                    quoteLines.push(stripQuoteMarker(lines[i].trim()));
                    i++;
                }
                var bp = document.createElement('p');
                bp.textContent = quoteLines.join('\n');
                blockquote.appendChild(bp);
                wrapper.appendChild(blockquote);
                continue;
            }

            // 列表项
            var listPrefix = getListItemPrefix(line);
            if (listPrefix) {
                var indentLevel = Math.floor(listPrefix.indent / 2);
                closeLists(indentLevel + 1);
                // 确保列表容器存在
                while (listStack.length < indentLevel + 1) {
                    var newList = document.createElement(listPrefix.ordered ? 'ol' : 'ul');
                    listStack.push({ list: newList, ordered: listPrefix.ordered });
                }
                // 修正有序列表的 start 属性
                var listEntry = listStack[listStack.length - 1];
                // 收集列表项内容（支持多行）
                var itemText = line.substring(listPrefix.match.length);
                i++;
                while (i < lines.length) {
                    var nextLine = lines[i];
                    var trimmedNext = nextLine.trim();
                    var nextPrefix = getListItemPrefix(nextLine);
                    if (!trimmedNext || nextPrefix) break;
                    if (trimmedNext.startsWith('```')) break;
                    itemText += '\n' + nextLine;
                    i++;
                }
                // 使用内联渲染来处理加粗、斜体、行内代码等
                var li = createListItem(itemText.trim());
                listEntry.list.appendChild(li);
                continue;
            }

            // 普通段落
            closeLists(0);
            var p = document.createElement('p');
            p.innerHTML = inlineMarkdownToHtml(trimmed);
            wrapper.appendChild(p);
            i++;
        }

        // 清理未关闭的块
        if (inCodeBlock) { flushCodeBlock(); }
        closeLists(0);
        if (inTable) { flushTable(); }

        container.appendChild(wrapper);
        return wrapper;
    }

    /**
     * 将行内 Markdown（加粗、斜体、行内代码、链接等）转换为 HTML。
     * 参考项目使用 marked 库，这里用轻量级正则实现核心功能。
     *
     * @param {string} text 行内 Markdown 文本。
     * @returns {string} 转换后的 HTML 字符串。
     */
    function inlineMarkdownToHtml(text) {
        // 转义 HTML 特殊字符（先处理）
        var escaped = text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');

        // 占位符保护：行内代码、Markdown 链接/图片、纯文本 URL 都先抽出来，
        // 避免随后强调/斜体等正则吞掉 URL 里的下划线、星号等字符。
        var placeholders = [];
        function stash(html) {
            var key = ' PH' + placeholders.length + ' ';
            placeholders.push(html);
            return key;
        }

        // 行内代码 `code`
        // 若整段 code 就是一个 URL，则外层再包一层 <a>，保留 code 样式同时支持点击。
        escaped = escaped.replace(/`([^`]+)`/g, function (_, code) {
            var trimmed = code.trim();
            var m = trimmed.match(/^(https?:\/\/[^\s<]+|www\.[^\s<]+)$/i);
            if (m) {
                var raw = m[1];
                var href = /^https?:\/\//i.test(raw) ? raw : 'http://' + raw;
                return stash('<a href="' + href + '" target="_blank" rel="noopener noreferrer"><code>' + code + '</code></a>');
            }
            return stash('<code class="inlineCode_-a7MRw" data-copy="1" title="' + t('copy') + '">' + code
                + '<span class="inlineCopyIcon_-a7MRw" aria-hidden="true">' + COPY_ICON_SVG + '</span></code>');
        });
        // Use the same balanced destinations as host-side file tags, before parsing bare URLs.
        const links = globalThis.llsScanMarkdownLinks(escaped);
        if (links.length) {
            let from = 0, rendered = '';
            for (const link of links) {
                const url = link.href.replace(/"/g, '&quot;');
                rendered += escaped.slice(from, link.start) + stash(link.image
                    ? '<img src="' + url + '" alt="' + link.label.replace(/"/g, '&quot;') + '">'
                    : '<a href="' + url + '">' + link.label + '</a>');
                from = link.end;
            }
            escaped = rendered + escaped.slice(from);
        }
        // 纯文本 URL 自动识别（http/https 以及裸 www.）
        escaped = escaped.replace(/(\bhttps?:\/\/[^\s<]+|\bwww\.[^\s<]+)/gi, function (raw) {
            var url = raw;
            var trail = '';
            // 句末常见标点不应是 URL 的一部分；) 仅在不成对时剥离，兼容 Wikipedia 式链接
            while (url.length > 0) {
                var last = url.charAt(url.length - 1);
                if (last === '.' || last === ',' || last === '!' || last === '?') {
                    trail = last + trail;
                    url = url.slice(0, -1);
                    continue;
                }
                if (last === ')') {
                    var opens = (url.match(/\(/g) || []).length;
                    var closes = (url.match(/\)/g) || []).length;
                    if (closes > opens) {
                        trail = last + trail;
                        url = url.slice(0, -1);
                        continue;
                    }
                }
                break;
            }
            var href = /^https?:\/\//i.test(url) ? url : 'http://' + url;
            return stash('<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + url + '</a>') + trail;
        });

        // 加粗 **text** 或 __text__
        // 注意：__ 仅在两侧非单词字符时才识别为强调，避免吞掉 snake_case 等标识符里的下划线
        escaped = escaped.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
        escaped = escaped.replace(/(^|[^A-Za-z0-9_])__(?=\S)([\s\S]+?\S)__(?![A-Za-z0-9_])/g, '$1<strong>$2</strong>');
        // 斜体 *text* 或 _text_
        escaped = escaped.replace(/\*(.+?)\*/g, '<em>$1</em>');
        escaped = escaped.replace(/(^|[^A-Za-z0-9_])_(?=\S)([\s\S]+?\S)_(?![A-Za-z0-9_])/g, '$1<em>$2</em>');
        // 删除线 ~~text~~
        escaped = escaped.replace(/~~(.+?)~~/g, '<del>$1</del>');

        // 还原占位符
        escaped = escaped.replace(/ PH(\d+) /g, function (_, idx) {
            return placeholders[Number(idx)];
        });
        return escaped;
    }

    /**
     * 创建带内联格式支持的列表项。
     *
     * @param {string} itemText 列表项文本（可能含内联 Markdown）。
     * @returns {HTMLLIElement} 列表项 DOM 元素。
     */
    function createListItem(itemText) {
        var li = document.createElement('li');
        li.innerHTML = inlineMarkdownToHtml(itemText);
        return li;
    }

    /**
     * 复制按钮使用的 SVG 图标标记，代码块按钮与行内代码图标共用。
     *
     * @type {string}
     */
    var COPY_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4 4L12 4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><path d="M4 7L10 7" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><path d="M4 10L8 10" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><rect x="2" y="1" width="11" height="13" rx="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/></svg>';

    /**
     * 复制成功后替换上去的对号图标，颜色跟随 CSS 的成功色。
     *
     * @type {string}
     */
    var COPIED_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M3 8.5L6.2 11.8L13 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    /**
     * Copy through the host without focusing a hidden textarea or disturbing the selection.
     * @param {string} textContent Text explicitly requested by the user.
     * @param {Function} onDone Called only after the host confirms a successful write.
     */
    function copyTextWithFallback(textContent, onDone) {
        chatClipboard.write(textContent).then(onDone).catch(function () {
            showToast('error', t('copyBodySourceFailed'));
        });
    }

    /**
     * 构造“对号 + 复制成功文案”的反馈内容。
     *
     * 文案取自语言包，随 UI 语言切换；用 textContent 转义，避免翻译串里的
     * 特殊字符被当成 HTML。
     *
     * @returns {string} 反馈用的 HTML 片段。
     */
    function buildCopiedFeedbackHtml() {
        var label = document.createElement('span');
        label.className = 'copyFeedbackText_-a7MRw';
        label.textContent = t('copySuccess');
        return COPIED_ICON_SVG + label.outerHTML;
    }

    /**
     * 创建复制按钮（参考项目风格）。
     *
     * @param {string} textContent 要复制的文本内容。
     * @returns {HTMLElement} 复制按钮 DOM 元素。
     */
    function createCopyButton(textContent) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'copyButton_CEmTFw';
        btn.title = t('copy');
        btn.setAttribute('aria-label', t('copyCode'));
        btn.innerHTML = COPY_ICON_SVG;
        btn.addEventListener('click', function () {
            copyTextWithFallback(textContent, function () {
                btn.innerHTML = buildCopiedFeedbackHtml();
                btn.classList.add('copyButtonCopied_-a7MRw');
                setTimeout(function () {
                    btn.innerHTML = COPY_ICON_SVG;
                    btn.classList.remove('copyButtonCopied_-a7MRw');
                }, 1500);
            });
        });
        return btn;
    }

    /**
     * 将文本作为安全文本节点追加到消息容器，内容会经过 Markdown 渲染。
     *
     * @param {HTMLElement} container 消息内容容器。
     * @param {string} text 待追加文本。
     * @returns {HTMLElement|undefined} 本次追加产生的根节点，供调用方标记 segment id。
     */
    function appendText(container, text) {
        if (isLongOutput(text)) {
            // 必须把折叠块节点回传：流式长文本每次 patch 都携带同一个 segment.id，
            // 拿不到节点就无法写 data-segment-id，patchMessage 会退化成不断追加
            // 新的「长文本输出」折叠块。
            return appendCollapsibleText(container, text, t('longTextOutput'));
        }
        return renderMarkdown(container, text);
    }

    function isHiddenChatToolSegment(segment) {
        if (!segment || segment.kind !== 'tool') return false;
        var name = (segment.tool && segment.tool.name) || segment.text || '';
        return name === 'Agent' || name === 'Task' || name === 'EnterPlanMode' || name === 'ExitPlanMode';
    }

    /** Render shared segments and visible-thinking disclosures; do not alter tool execution or usage data.
     *
     * @param {HTMLElement} container 消息内容容器。
     * @param {any} segment ChatSegment 对象。
     */
    function appendSegment(container, segment) {
        if (!segment || isHiddenChatToolSegment(segment)) return;
        if (typeof thinkingUi !== 'undefined' && thinkingUi && thinkingUi.visible(segment)) {
            thinkingUi.render(container, segment, thinkingRenderMessageId);
            return;
        }
        if (segment.kind === 'code') {
            appendCode(container, segment);
            return;
        }
        if (segment.kind === 'fileRef') {
            appendFileRef(container, segment);
            return;
        }
        if (segment.kind === 'diff') {
            appendDiff(container, segment);
            return;
        }
        if (segment.kind === 'image') {
            appendImageSegment(container, segment);
            return;
        }
        if (segment.kind === 'tool') {
            // AskUserQuestion 的弹窗改由授权通道消息 askUser/request 驱动
            // （见 enqueueAskUserRequest），流式 tool_use 只渲染普通工具卡片，
            // 避免双通道各弹一次。
            appendToolCard(container, segment);
            return;
        }
        if (segment.kind === 'usage') {
            if (segment.requestUsage && segment.requestUsage.context
                && segment.requestUsage.context.apiType === 'anthropic') {
                appendUsageFooter(container, segment);
            }
            return;
        }
        if (segment.kind === 'task') {
            appendTaskCard(container, segment);
            return;
        }
        // 文本内容走 Markdown 渲染（参考项目方式）
        // 带稳定 id 的文本段（思考块打字机）需要在 DOM 上留下 data-segment-id，
        // patchMessage 才能按 id 原地替换而不是不断追加新块。加法式：现有文本段
        // 不带 id，行为逐字节不变。
        var textNode = appendText(container, segment.text || segment.sourceText || '');
        if (textNode && segment.id) textNode.dataset.segmentId = segment.id;
    }

    /**
     * 渲染上游 CLI 任务事件（taskstarted / tasknotification）为一行紧凑卡片。
     *
     * 通过 segment.id（task:<taskid>）在 patchMessage 中合并同任务的两条事件，
     * 状态在 started → completed/failed/cancelled 间切换。
     *
     * @param {HTMLElement} container 消息内容容器。
     * @param {any} segment kind === 'task' 的 ChatSegment。
     */
    function appendTaskCard(container, segment) {
        var task = (segment && segment.task) || {};
        var status = task.status || 'unknown';
        var description = task.description || '';
        var taskType = task.taskType || '';

        var root = document.createElement('div');
        root.className = 'taskCard_07S1Yg taskCard-status-' + status;
        if (segment.id) root.dataset.segmentId = segment.id;
        root.dataset.taskStatus = status;

        var icon = document.createElement('span');
        icon.className = 'taskCardIcon_07S1Yg';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = pickTaskStatusIcon(status);

        var text = document.createElement('span');
        text.className = 'taskCardText_07S1Yg';
        text.textContent = description;

        var badge = document.createElement('span');
        badge.className = 'taskCardBadge_07S1Yg taskCardBadge-' + status;
        badge.textContent = pickTaskStatusLabel(status);

        root.appendChild(icon);
        root.appendChild(text);
        if (taskType) {
            var typeTag = document.createElement('span');
            typeTag.className = 'taskCardType_07S1Yg';
            typeTag.textContent = taskType;
            root.appendChild(typeTag);
        }
        root.appendChild(badge);

        container.appendChild(root);
    }

    /**
     * 选择任务状态对应的视觉图标。
     *
     * @param {string} status 任务状态。
     * @returns {string} 单字符图标。
     */
    function pickTaskStatusIcon(status) {
        switch (status) {
            case 'started': return '⏳';
            case 'completed': return '✓';
            case 'failed': return '✗';
            case 'cancelled': return '⊘';
            default: return '•';
        }
    }

    /**
     * 选择任务状态对应的可读标签。
     *
     * @param {string} status 任务状态。
     * @returns {string} 显示文本。
     */
    function pickTaskStatusLabel(status) {
        switch (status) {
            case 'started': return t('toolRunning');
            case 'completed': return t('toolSuccess');
            case 'failed': return t('toolFailed');
            case 'cancelled': return t('toolCancelled') || 'cancelled';
            default: return status;
        }
    }

    /**
     * 把数字格式化为千分位字符串；未提供时返回 '-'。
     *
     * @param {number|undefined} value token 数值。
     * @returns {string} 显示文本。
     */
    function formatUsageNumber(value) {
        if (typeof value !== 'number' || !isFinite(value) || value < 0) return '-';
        try {
            return value.toLocaleString();
        } catch (_err) {
            return String(value);
        }
    }

    /**
     * 连续多帧强制滚动到底部。
     *
     * 历史会话打开时，消息 DOM 虽然已经 append 完成，但 Markdown、代码块、图片、
     * 字体度量与 VS Code Webview 布局可能还会在后续几个 frame 内继续改变高度。
     * 如果只滚一次，scrollHeight 后续变大就会留下"距离底部还有一点"的空隙。
     * 因此这里用 requestAnimationFrame + 少量 setTimeout 兜底，多次按最新
     * scrollHeight 写入 scrollTop，确保最终贴到真实底部。
     */
    function forceScrollToBottomSettled() {
        if (!messagesEl) return;
        if (mainHistory?.active) return mainHistory.settleBottom();
        // A localization redraw may schedule legacy corrections before session/init.
        // Once the paged window owns scrolling, those must not undo a user's scroll.
        const scroll = function () {
            if (messagesEl && !mainHistory?.active) messagesEl.scrollTop = messagesEl.scrollHeight;
        };
        scroll();
        requestAnimationFrame(function () {
            scroll();
            requestAnimationFrame(scroll);
        });
        setTimeout(scroll, 50);
        setTimeout(scroll, 150);
        setTimeout(scroll, 300);
    }

    /**
     * 在 assistant 消息底部渲染一行 token usage 摘要。
     *
     * 字段顺序：模型 · 输入 · 输出 · 缓存写 · 缓存读。每项前缀为简短中文标签，
     * 数字使用千分位；缺失字段显示 '-'。
     *
     * 节点带 `data-segment-id`，外层 patch 逻辑会按 id 做原地替换，因此同一条
     * assistant 消息上的 usage 不会重复追加。
     *
     * @param {HTMLElement} container 消息内容容器。
     * @param {any} segment usage 片段，包含 segment.usage。
     */
    function appendUsageFooter(container, segment) {
        var usage = segment && segment.usage ? segment.usage : {};
        var footer = document.createElement('div');
        footer.className = 'assistantUsageFooter_07S1Yg';
        if (segment && segment.id) footer.dataset.segmentId = segment.id;
        var parts = [];
        if (usage.model) parts.push(t('usageModel') + String(usage.model));
        parts.push(t('usageInput') + formatUsageNumber(usage.inputTokens));
        parts.push(t('usageOutput') + formatUsageNumber(usage.outputTokens));
        parts.push(t('usageCacheWrite') + formatUsageNumber(usage.cacheCreationInputTokens));
        parts.push(t('usageCacheRead') + formatUsageNumber(usage.cacheReadInputTokens));
        var hitRate = computeCacheHitRate(usage);
        if (hitRate !== null) parts.push(t('usageCacheHit') + hitRate + '%');
        footer.appendChild(document.createTextNode(parts.join(' · ')));
        if (window.LlsCacheSolution?.shouldShowCacheSolution(usage)) {
            footer.appendChild(document.createTextNode(' · '));
            const solutionButton = document.createElement('button');
            solutionButton.type = 'button';
            solutionButton.className = 'assistantUsageFooter_07S1Yg__solution';
            solutionButton.textContent = t('cacheSolutionLink');
            solutionButton.addEventListener('click', () => showCacheSolutionDialog(usage.model, solutionButton));
            footer.appendChild(solutionButton);
        }
        container.appendChild(footer);
    }

    /**
     * 计算本轮 prompt 的缓存命中率（百分比，保留一位小数）。
     *
     * 分母为全部输入侧 token：新输入 + 缓存写 + 缓存读；命中即缓存读占比。
     * 分母为 0 或字段缺失时返回 null，前端据此不渲染该项。
     *
     * @param {any} usage segment.usage 对象。
     * @returns {number | null} 命中率数值（如 99.3），无法计算时 null。
     */
    function computeCacheHitRate(usage) {
        var input = Number(usage.inputTokens) || 0;
        var cacheWrite = Number(usage.cacheCreationInputTokens) || 0;
        var cacheRead = Number(usage.cacheReadInputTokens) || 0;
        var total = input + cacheWrite + cacheRead;
        if (total <= 0) return null;
        return Math.round((cacheRead / total) * 1000) / 10;
    }

    /**
     * 渲染用户发送的图片片段。
     *
     * @param {HTMLElement} container 消息内容容器。
     * @param {any} segment image 片段，包含 imageUrl/mediaType/alt/filePath。
     */
    function appendImageSegment(container, segment) {
        if (!segment || !segment.imageUrl) return;
        var wrap = document.createElement('figure');
        wrap.className = 'chatImageSegment_07S1Yg';
        var img = document.createElement('img');
        img.className = 'chatImageSegment__img_07S1Yg';
        img.src = String(segment.imageUrl);
        img.alt = segment.alt || segment.filePath || 'image';
        img.loading = 'lazy';
        wrap.appendChild(img);
        var captionText = segment.alt || segment.filePath || segment.mediaType || '';
        if (captionText) {
            var caption = document.createElement('figcaption');
            caption.className = 'chatImageSegment__caption_07S1Yg';
            caption.textContent = captionText;
            wrap.appendChild(caption);
        }
        container.appendChild(wrap);
    }

    /**
     * 渲染独立代码块与实际语言工具条，保留现有复制通道。
     *
     * @param {HTMLElement} container 消息内容容器。
     * @param {any} segment code 片段。
     */
    function appendCode(container, segment) {
        if (isLongOutput(segment.text || '')) {
            appendCollapsibleText(container, segment.text || '', segment.language ? t('longCodeBlock') + ' · ' + segment.language : t('longCodeBlock'));
            return;
        }
        var codeWrapper = document.createElement('div');
        codeWrapper.className = 'codeBlockWrapper_-a7MRw chat-code-block';
        codeWrapper.dataset.codeLanguage = segment.language || 'code';
        var pre = document.createElement('pre');
        var code = document.createElement('code');
        if (segment.language) code.dataset.language = segment.language;
        code.textContent = segment.text || '';
        pre.appendChild(code);
        codeWrapper.appendChild(pre);
        // 添加参考项目风格的复制按钮
        var copyBtn = createCopyButton(code.textContent);
        copyBtn.className += ' copyButton_CEmTFw copyButton_-a7MRw';
        codeWrapper.appendChild(copyBtn);
        container.appendChild(codeWrapper);
    }

    /** Render ordinary file links or ownership-checked generated-image actions without loading remote image URLs. */
    function appendFileRef(container, segment) {
        if (!segment.filePath) {
            if (segment.text) {
                const label = document.createElement('span');
                label.className = 'file-ref managed-file-label';
                label.textContent = segment.text;
                container.appendChild(label);
            }
            return;
        }
        const link = document.createElement('button');
        link.type = 'button';
        link.className = 'file-ref';
        link.textContent = segment.generatedImage ? (segment.text || '') + ' · ' + segment.filePath : segment.text || segment.filePath;
        link.addEventListener('click', () => {
            if (segment.generatedImage) {
                post({ type: 'imageGeneration/imageOpen', requestId: crypto.randomUUID(), taskId: segment.generatedImage.taskId,
                    imageId: segment.generatedImage.imageId, scopeId: segment.generatedImage.scopeId }); return;
            }
            post({
                type: 'file/open',
                path: segment.filePath,
                markdown: /^!?\[/.test(segment.sourceText || ''),
                line: segment.startLine,
                endLine: segment.endLine
            });
        });
        container.appendChild(link);
    }

    /**
     * 渲染 unified diff 片段（使用 diff 编辑器的 CSS 变量）。
     *
     * @param {HTMLElement} container 消息内容容器。
     * @param {any} segment diff 片段。
     */
    function appendDiff(container, segment) {
        if (isLongOutput(segment.text || '')) {
            appendCollapsibleText(container, segment.text || '', t('longDiffOutput'));
            return;
        }
        var pre = document.createElement('pre');
        pre.style.cssText = 'overflow-x: auto; white-space: pre; box-sizing: border-box; border-radius: 4px; max-width: 100%; margin: 8px 0; padding: 8px; background-color: var(--vscode-textCodeBlock-background, #1e1e1e);';
        for (var _i = 0, _lines = String(segment.text || '').split('\n'); _i < _lines.length; _i++) {
            var line = _lines[_i];
            var row = document.createElement('span');
            row.style.display = 'block';
            if (line.startsWith('+') && !line.startsWith('+++')) {
                row.style.cssText += 'background-color: var(--vscode-diffEditor-insertedLineBackground, rgba(155,185,85,0.2)); color: var(--vscode-diffEditor-insertedTextBorder, #89D185);';
            }
            if (line.startsWith('-') && !line.startsWith('---')) {
                row.style.cssText += 'background-color: var(--vscode-diffEditor-removedLineBackground, rgba(255,0,0,0.2)); color: var(--vscode-diffEditor-removedTextBorder, #f14c4c);';
            }
            if (line.startsWith('@@')) {
                row.style.cssText += 'color: var(--vscode-editorInfo-foreground, #3794FF);';
            }
            row.textContent = line + '\n';
            pre.appendChild(row);
        }
        container.appendChild(pre);
    }

    // =========================================================================
    // AskUserQuestion 模态弹窗（授权通道模式）
    // =========================================================================

    /** 记录已经入队/处理过的 askUser/request requestId，防止宿主重复推送重复弹窗。 */
    var askUserQuestionShown = Object.create(null);

    /**
     * 待弹出的 askUser/request FIFO 队列。
     *
     * 同一时刻只显示一个弹窗（{@link activeAskUserRequest}）；上一个提交回包后
     * 由 {@link showNextAskUserRequest} 弹出下一个，避免多弹窗互相叠加。
     */
    var askUserQueue = [];

    /** 当前正在展示弹窗的 askUser/request；无弹窗时为 null。 */
    var activeAskUserRequest = null;
    /** Cleanup callback for exactly the active question, including a remotely consumed request. */
    var closeActiveAskUserRequest = null;

    /** Remove one host-invalidated question without submitting it or disturbing another pending dialog. */
    function closeAskUserRequest(requestId) {
        askUserQueue = askUserQueue.filter(function (request) { return request.requestId !== requestId; });
        if (activeAskUserRequest && activeAskUserRequest.requestId === requestId && closeActiveAskUserRequest) closeActiveAskUserRequest();
    }

    /**
     * 接收宿主转发的 AskUserQuestion 授权提问，入队并按序弹窗。
     *
     * @param {{ requestId: string, route: string, questions: any[] }} message askUser/request 消息。
     */
    function enqueueAskUserRequest(message) {
        if (!message || !message.requestId) return;
        if (askUserQuestionShown[message.requestId]) return;
        askUserQuestionShown[message.requestId] = true;
        askUserQueue.push(message);
        showNextAskUserRequest();
    }

    /**
     * 若当前没有活动弹窗，则取出队首请求并展示。
     */
    function showNextAskUserRequest() {
        if (activeAskUserRequest) return;
        var next = askUserQueue.shift();
        if (!next) return;
        activeAskUserRequest = next;
        showAskUserQuestionModal(next);
    }

    /**
     * 历史回放模式标志：当 `session/init` 在批量渲染历史消息时为 true。
     * 授权通道模式下答案已写进 tool_result，历史回放不再需要补弹旧问询；
     * 该标志仅用于渲染路径的兼容复位。
     */
    var historyReplayMode = false;

    /**
     * 最近一次 session/init 的消息指纹。
     *
     * 扩展宿主在 Webview ready、选择 CLI、清空会话等场景会发送 session/init。
     * 但 Webview ready 可能因为焦点/可见性变化被重复触发，如果每次都清空
     * messagesEl 再全量 append，用户会看到滚动条先跳到顶部再回到底部。
     * 这里记录消息 ID 序列，收到完全相同的 init 时只更新状态，不重绘消息列表。
     */
    var lastSessionInitSignature = '';
    /** 最近一次宿主同步后的消息缓存，用于语言切换时重绘动态文案。 */
    var renderedMessagesCache = [];

    /** 深拷贝消息数组，避免重绘缓存被后续增量修改污染。 */
    function cloneMessagesForCache(messages) {
        try {
            return JSON.parse(JSON.stringify(messages || []));
        } catch (_err) {
            return (messages || []).slice();
        }
    }

    /** 将新追加消息写入本地缓存。 */
    function cacheAppendedMessage(message) {
        if (!message) return;
        var cachedMessage = cloneMessagesForCache([message])[0];
        if (cachedMessage && Array.isArray(cachedMessage.segments)) {
            cachedMessage.segments = cachedMessage.segments.filter(function (segment) { return !isHiddenChatToolSegment(segment); });
        }
        renderedMessagesCache.push(cachedMessage);
    }

    /** 将 patch 片段合并进本地缓存，确保语言切换可重绘最新内容。 */
    function cachePatchedMessage(id, segments, pending) {
        var target = renderedMessagesCache.find(function (item) { return item && item.id === id; });
        if (!target) return;
        if (typeof pending === 'boolean') target.pending = pending;
        var visibleSegments = Array.isArray(segments)
            ? segments.filter(function (segment) { return !isHiddenChatToolSegment(segment); })
            : [];
        if (!Array.isArray(visibleSegments) || visibleSegments.length === 0) return;
        target.segments = Array.isArray(target.segments) ? target.segments : [];
        visibleSegments.forEach(function (segment) {
            if (segment && segment.id) {
                var index = target.segments.findIndex(function (item) { return item && item.id === segment.id && item.requestId === segment.requestId; });
                if (index >= 0) {
                    target.segments[index] = cloneMessagesForCache([segment])[0];
                    return;
                }
            }
            target.segments.push(cloneMessagesForCache([segment])[0]);
        });
    }

    /** 从指定位置截断本地消息缓存。 */
    function cacheTruncatedMessages(fromIndex) {
        if (typeof fromIndex !== 'number' || !isFinite(fromIndex) || fromIndex < 0) return;
        renderedMessagesCache = renderedMessagesCache.slice(0, fromIndex);
    }

    /** Redraw localized cached content while retaining manual thinking disclosure choices and scroll intent. */
    function rerenderMessagesFromDom() {
        if (!messagesEl) return;
        if (chatClipboard.defer('messages', messagesEl, rerenderMessagesFromDom)) return;
        if (activeResendEditor && (mainHistory?.active || activeResendEditor.managed)) {
            activeResendEditor.redraw = true;
            return;
        }
        thinkingUi.language(currentLanguage);
        var messages = cloneMessagesForCache(renderedMessagesCache);
        var wasAtBottom = mainHistory?.active ? mainHistory.following() : isScrolledNearBottom();
        var anchor = !wasAtBottom && mainHistory?.active && mainHistory.capture();
        var previousScrollTop = messagesEl.scrollTop;
        if (mainHistory?.active) closeActiveResendEditor();
        var expandedTools = new Set(Array.from(messagesEl.querySelectorAll('[data-segment-id].root_ZUQaOA:not(.is-collapsed)')).map(function (node) { return node.dataset.segmentId; }));
        var openDetails = new Set(Array.from(messagesEl.querySelectorAll('details[open][data-segment-id]')).map(function (node) { return node.dataset.segmentId; }));
        renderEmptyState();
        historyReplayMode = true;
        try {
            messages.forEach(function (message) { appendMessage(message); });
        } finally {
            finalizeHistoryReplayAskUser();
        }
        for (let index = 0; index < messages.length; index++) {
            var cached = messages[index];
            if (cached.role === 'assistant') {
                var rendered = messagesEl.querySelector('.message_07S1Yg[data-id="' + CSS.escape(cached.id) + '"]');
                if (rendered) thinkingUi.settle(rendered, !!cached.pending && composerState.backendRunning);
            }
        }
        lastSessionInitSignature = buildSessionInitSignature(messages);
        messagesEl.querySelectorAll('[data-segment-id]').forEach(function (node) {
            if (expandedTools.has(node.dataset.segmentId)) {
                node.classList.remove('is-collapsed');
                if (node.ensureToolBody) node.ensureToolBody();
                var button = node.querySelector(':scope > .toolSummary_ZUQaOA');
                if (button) button.setAttribute('aria-expanded', 'true');
            }
            if (node instanceof HTMLDetailsElement && !node.classList.contains('thinking-disclosure') && openDetails.has(node.dataset.segmentId)) node.open = true;
        });
        mainHistory?.observeRows();
        if (wasAtBottom) forceScrollToBottomSettled();
        else if (anchor) mainHistory.restore(anchor);
        else messagesEl.scrollTop = previousScrollTop;
    }

    /**
     * 在历史回放阶段，每收到一条用户消息时调用。
     * 授权通道模式下无需处理，仅保留调用点兼容。
     */
    function notifyHistoryUserMessage() {
        // noop：弹窗改由 askUser/request 驱动，历史回放不再补弹。
    }

    /** Finish a history batch with a single header reconciliation, never once per restored message. */
    function finalizeHistoryReplayAskUser() {
        historyReplayMode = false;
        reconcileRequestUsageHeaders();
    }

    /**
     * 构造 session/init 消息列表指纹。
     *
    * 只使用消息 id 与角色，避免把完整消息内容 stringify 导致大会话卡顿。
    * 实时内容更新走 message/append 或 message/patch，不应该依赖重复
    * session/init 来刷新；因此只要消息队列身份没变，就跳过全量重绘。
     *
     * @param {any[]} messages session/init 携带的消息数组。
     * @returns 可比较的轻量指纹字符串。
     */
    function buildSessionInitSignature(messages) {
        return (messages || []).map(function (item) {
            return [item && item.id, item && item.role].join(':');
        }).join('|');
    }

    /**
     * 根据当前 DOM 中已渲染的消息节点重建 session/init 指纹。
     *
     * message/append 与 messages/truncate 都是增量 DOM 操作；操作完成后同步指纹，
     * 后续若宿主再次发送内容相同的 session/init，就能正确识别为重复初始化而跳过
     * 清空重绘，避免滚动条跳顶。
     *
     * @returns 当前 DOM 消息队列指纹。
     */
    function buildRenderedMessagesSignatureFromDom() {
        if (!messagesEl) return '';
        return Array.from(messagesEl.querySelectorAll('.message_07S1Yg')).map(function (item) {
            return [item.getAttribute('data-id') || '', item.getAttribute('data-role') || ''].join(':');
        }).join('|');
    }

    /**
     * 同步当前 DOM 消息队列指纹到 session/init 去重缓存。
     */
    function syncSessionInitSignatureFromDom() {
        lastSessionInitSignature = buildRenderedMessagesSignatureFromDom();
    }

    /**
     * 丢弃消息区头部最早的 count 条消息节点，并重写剩余节点的 data-index。
     *
     * 对应扩展端 `messages/dropHead`：扩展端内存消息窗口裁剪后，Webview 必须同步
     * 移除同样数量的头部节点，否则双方 id 序列失配，下一次 session/init 会被当成
     * 新会话而全量清空重绘。不动 scrollTop 之外的滚动状态：头部节点被移除后浏览器
     * 会自动保持视口相对内容位置（scroll anchoring）。
     *
     * @param {number} count 需要移除的头部消息条数。
     */
    function dropHeadMessages(count) {
        if (!messagesEl) return;
        if (typeof count !== 'number' || !isFinite(count) || count <= 0) return;
        var nodes = Array.from(messagesEl.querySelectorAll('.message_07S1Yg'));
        var removeCount = Math.min(count, nodes.length);
        for (var i = 0; i < removeCount; i++) nodes[i].remove();
        for (var j = removeCount; j < nodes.length; j++) nodes[j].dataset.index = String(j - removeCount);
        renderedMessagesCache = renderedMessagesCache.slice(Math.min(count, renderedMessagesCache.length));
        syncSessionInitSignatureFromDom();
    }

    /**
     * 判断 session/init 携带的消息序列能否在当前 DOM 基础上增量追加。
     *
     * 当 DOM 中已渲染的消息 id 序列恰好是 incoming 的前缀时，只需追加缺失的尾部
     * 消息，不必清空重绘；返回需要追加的起始下标。若 DOM 为空、或序列不是前缀
     * 关系（例如切换了会话、重发截断），返回 -1 表示需要全量重绘。
     *
     * @param {any[]} messages session/init 携带的消息数组。
     * @returns {number} 增量追加起点下标；-1 表示需要全量重绘。
     */
    function findIncrementalInitStart(messages) {
        if (!messagesEl) return -1;
        var nodes = messagesEl.querySelectorAll('.message_07S1Yg');
        if (nodes.length === 0 || nodes.length > (messages || []).length) return -1;
        for (var i = 0; i < nodes.length; i++) {
            var m = messages[i];
            var id = (m && m.id) || '';
            var role = (m && m.role) || '';
            if (nodes[i].getAttribute('data-id') !== String(id) || nodes[i].getAttribute('data-role') !== String(role)) return -1;
        }
        return nodes.length;
    }

    /**
     * 展示 AskUserQuestion 授权提问弹窗。
     *
     * 行为说明：
     * 1. 入参为 askUser/request 消息（{ requestId, route, questions }），
     *    由 {@link showNextAskUserRequest} 保证同一时刻只弹一个。
     * 2. 每个 question 渲染为一组选项按钮（multiSelect=true 时为多选，否则单选）。
     * 3. 弹窗底部固定提供一个"自定义回复"多行输入框，可填补充说明。
     * 4. 提交时通过 `askUser/answers` 协议把答案回传扩展宿主，由宿主写回
     *    CLI 授权通道（updatedInput.answers）；CLI 在回包前保持阻塞，
     *    上游请求不会继续。
     *
     * @param {{ requestId: string, route: string, questions: any[] }} request askUser/request 消息。
     */
    function showAskUserQuestionModal(request) {
        var requestId = request.requestId;
        var route = request.route || 'normal';
        var questions = Array.isArray(request.questions) ? request.questions : [];
        if (questions.length === 0) {
            // 宿主已做过校验，这里兜底：无问题可渲染时直接结束该请求，弹下一个。
            activeAskUserRequest = null;
            showNextAskUserRequest();
            return;
        }

        // ---------- 构造遮罩 + 弹窗 ----------
        var overlay = document.createElement('div');
        overlay.className = 'ask-modal-overlay';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');

        var modal = document.createElement('div');
        modal.className = 'ask-modal';
        overlay.appendChild(modal);

        var header = document.createElement('div');
        header.className = 'ask-modal__header';
        var title = document.createElement('h2');
        title.className = 'ask-modal__title';
        title.textContent = t('assistantNeedsConfirmation');
        header.appendChild(title);
        var subtitle = document.createElement('p');
        subtitle.className = 'ask-modal__subtitle';
        subtitle.textContent = questions.length > 1
            ? tf('askManyQuestions', { count: questions.length })
            : t('askOneQuestion');
        header.appendChild(subtitle);
        modal.appendChild(header);

        var body = document.createElement('div');
        body.className = 'ask-modal__body';
        modal.appendChild(body);

        /** 每个 question 的当前用户选择：{ questionIndex: Set<optionLabel> } */
        var selections = Object.create(null);

        questions.forEach(function (q, idx) {
            selections[idx] = new Set();
            var qWrap = document.createElement('section');
            qWrap.className = 'ask-modal__question';
            qWrap.dataset.qIndex = String(idx);

            var qHeader = document.createElement('div');
            qHeader.className = 'ask-modal__question-header';

            if (q.header) {
                var chip = document.createElement('span');
                chip.className = 'ask-modal__chip';
                chip.textContent = String(q.header);
                qHeader.appendChild(chip);
            }

            var qText = document.createElement('div');
            qText.className = 'ask-modal__question-text';
            qText.textContent = String(q.question || t('noQuestionText'));
            qHeader.appendChild(qText);
            qWrap.appendChild(qHeader);

            if (q.multiSelect) {
                var hint = document.createElement('p');
                hint.className = 'ask-modal__hint';
                hint.textContent = t('multiSelect');
                qWrap.appendChild(hint);
            }

            var optsList = document.createElement('div');
            optsList.className = 'ask-modal__options';
            var options = Array.isArray(q.options) ? q.options : [];
            options.forEach(function (opt) {
                if (!opt || !opt.label) return;
                var btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'ask-modal__option';
                btn.dataset.label = String(opt.label);

                var labelEl = document.createElement('div');
                labelEl.className = 'ask-modal__option-label';
                labelEl.textContent = String(opt.label);
                btn.appendChild(labelEl);

                if (opt.description) {
                    var descEl = document.createElement('div');
                    descEl.className = 'ask-modal__option-desc';
                    descEl.textContent = String(opt.description);
                    btn.appendChild(descEl);
                }

                btn.addEventListener('click', function () {
                    var set = selections[idx];
                    if (q.multiSelect) {
                        if (set.has(opt.label)) {
                            set.delete(opt.label);
                            btn.classList.remove('is-selected');
                        } else {
                            set.add(opt.label);
                            btn.classList.add('is-selected');
                        }
                    } else {
                        // 单选：清空其他按钮高亮
                        optsList.querySelectorAll('.ask-modal__option').forEach(function (b) {
                            b.classList.remove('is-selected');
                        });
                        set.clear();
                        set.add(opt.label);
                        btn.classList.add('is-selected');
                    }
                    updateSubmitState();
                });

                optsList.appendChild(btn);
            });
            qWrap.appendChild(optsList);

            body.appendChild(qWrap);
        });

        // ---------- 底部自定义输入区 ----------
        var customWrap = document.createElement('div');
        customWrap.className = 'ask-modal__custom';
        var customLabel = document.createElement('label');
        customLabel.className = 'ask-modal__custom-label';
        customLabel.textContent = t('customReplyLabel');
        customWrap.appendChild(customLabel);
        var customInput = document.createElement('textarea');
        customInput.className = 'ask-modal__custom-input';
        customInput.rows = 3;
        customInput.placeholder = t('customReplyPlaceholder');
        customWrap.appendChild(customInput);
        modal.appendChild(customWrap);

        // ---------- 底部操作按钮 ----------
        // 注意：AskUserQuestion 是助手的强问询，必须回复，因此不提供"取消"按钮。
        var footer = document.createElement('div');
        footer.className = 'ask-modal__footer';

        var submitBtn = document.createElement('button');
        submitBtn.type = 'button';
        submitBtn.className = 'ask-modal__btn ask-modal__btn--primary';
        submitBtn.textContent = t('sendReply');
        footer.appendChild(submitBtn);

        modal.appendChild(footer);

        /**
         * 校验"至少有一个问题选了选项 或 自定义输入非空"才允许提交。
         */
        function updateSubmitState() {
            var anySelected = false;
            for (var k in selections) {
                if (selections[k] && selections[k].size > 0) {
                    anySelected = true;
                    break;
                }
            }
            var hasCustom = customInput.value.trim().length > 0;
            submitBtn.disabled = !(anySelected || hasCustom);
        }
        customInput.addEventListener('input', updateSubmitState);

        /**
         * 关闭并清理弹窗 DOM，并推进 FIFO 队列展示下一个提问。
         * 提交或宿主通知已回答/已失效时调用；关闭本身不会回传答案。
         */
        function closeModal() {
            if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
            document.removeEventListener('keydown', onKeydown);
            closeActiveAskUserRequest = null;
            activeAskUserRequest = null;
            showNextAskUserRequest();
        }

        /**
         * 键盘事件：
         * - Ctrl/⌘+Enter 提交（如可提交）
         * - Esc 被显式屏蔽，因为本弹窗为强问询，不允许取消
         */
        function onKeydown(ev) {
            if (ev.key === 'Escape') {
                // 屏蔽 Esc，防止误关
                ev.preventDefault();
                ev.stopPropagation();
                return;
            }
            if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
                if (!submitBtn.disabled) submitBtn.click();
            }
        }

        // 屏蔽遮罩点击关闭：必须回复
        overlay.addEventListener('mousedown', function (ev) {
            if (ev.target === overlay) {
                ev.preventDefault();
                ev.stopPropagation();
            }
        });

        submitBtn.addEventListener('click', function () {
            if (submitBtn.disabled) return;
            // 组装授权通道答案：问题文本 → 选项 label（多选逗号分隔）。
            // 未选任何选项但填了自定义输入时，按 CLI 约定填 '(notes only)'。
            var answers = {};
            var custom = customInput.value.trim();
            questions.forEach(function (q, idx) {
                var picked = selections[idx] ? Array.from(selections[idx]) : [];
                var qText = String(q.question || '').trim();
                if (!qText) return;
                if (picked.length > 0) {
                    answers[qText] = picked.join(', ');
                } else if (custom) {
                    answers[qText] = '(notes only)';
                }
            });
            post({
                type: 'askUser/answers',
                requestId: requestId,
                route: route,
                answers: answers,
                notes: custom || undefined
            });
            closeModal();
        });

        closeActiveAskUserRequest = closeModal;
        updateSubmitState();
        document.addEventListener('keydown', onKeydown);
        document.body.appendChild(overlay);

        // 自动聚焦自定义输入框，避免用户被迫先点
        setTimeout(function () { customInput.focus(); }, 30);
    }

    /**
     * 渲染工具调用卡片（参考项目风格 + 按工具名差异化展示）。
     *
     * 渲染流程：
     * 1. 构造摘要行：图标 + 工具名 + 按工具名定制的摘要文本（如 Bash 显示命令、Read 显示路径）
     * 2. 主体延迟到首次展开时才创建；已展开卡片的结果补丁继续原位展示。
     * 3. Todo状态独立同步，不以展开为前提。
     *
     * @param {HTMLElement} container 消息内容容器。
     * @param {any} segment tool 片段。
     */
    function appendToolCard(container, segment) {
        var tool = segment.tool || {};
        var name = tool.name || 'Tool';
        var status = tool.status || 'pending';
        var input = tool.input || tryParseJSON(tool.detail);
        var resultText = tool.resultText || '';
        var isError = !!tool.isError;

        var root = document.createElement('div');
        // 默认折叠：通过 is-collapsed class 控制
        root.className = 'root_ZUQaOA tool-status-' + status + ' tool-name-' + sanitizeToolClassName(name) + ' is-collapsed';
        if (segment.id) root.dataset.segmentId = segment.id;
        root.dataset.toolStatus = status;
        root.dataset.toolName = name;

        // 摘要行：作为按钮，点击切换展开/折叠
        var summary = document.createElement('button');
        summary.type = 'button';
        summary.className = 'toolSummary_ZUQaOA';
        summary.setAttribute('aria-expanded', 'false');

        var iconSpan = document.createElement('span');
        iconSpan.className = 'toolStatusIcon_ZUQaOA';
        iconSpan.textContent = pickToolStatusIcon(status);
        iconSpan.setAttribute('aria-hidden', 'true');
        summary.appendChild(iconSpan);

        var toolIcon = document.createElement('span');
        toolIcon.className = 'toolKindIcon_ZUQaOA';
        toolIcon.appendChild(createChatToolIcon(name));
        toolIcon.setAttribute('aria-hidden', 'true');
        summary.appendChild(toolIcon);

        var nameSpan = document.createElement('span');
        nameSpan.className = 'toolNameText_ZUQaOA';
        nameSpan.textContent = buildToolSummaryText(name, input) || name;
        summary.appendChild(nameSpan);

        var badge = document.createElement('span');
        badge.className = 'toolStatusBadge_ZUQaOA toolStatusBadge-' + status;
        badge.textContent = pickToolStatusLabel(status);
        summary.appendChild(badge);

        // 展开/折叠指示箭头
        var chevron = document.createElement('span');
        chevron.className = 'toolChevron_ZUQaOA';
        chevron.textContent = '▸';
        chevron.setAttribute('aria-hidden', 'true');
        summary.appendChild(chevron);

        root.appendChild(summary);

        // Build the body only on explicit expansion; collapsed history never parses Markdown/output.
        var body = document.createElement('div');
        body.className = 'toolBody_ZUQaOA';
        var bodyRendered = false;
        /** Render this exact call once, including when an expanded card is replaced by a result patch. */
        root.ensureToolBody = function () {
            if (bodyRendered) return;
            bodyRendered = true;
            renderToolBody(body, name, input, resultText, isError, tool, segment);
        };
        if (!historyReplayMode && name === 'TodoWrite' && input && Array.isArray(input.todos) && !mainHistory?.tracksContent) {
            updateClaudeTodoStatus(input.todos);
        }
        root.appendChild(body);

        // 点击摘要行切换展开/折叠
        summary.addEventListener('click', function () {
            var collapsed = root.classList.toggle('is-collapsed');
            if (!collapsed) root.ensureToolBody();
            summary.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        });

        container.appendChild(root);
    }

    /** Build local monochrome tool icons from fixed paths; provider input never becomes SVG markup. */
    function createChatToolIcon(name) {
        var paths = {
            terminal: 'm5 6 6 6-6 6m9 0h6',
            file: 'M14 3H5v18h14V8Zm0 0v6h5M8 13h8M8 17h5',
            edit: 'm4 16 11-11 4 4-11 11-5 1Zm9-9 4 4',
            search: 'M17 17l5 5M19 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
            globe: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M3 12h18M12 3c5 6 5 12 0 18-5-6-5-12 0-18',
            list: 'm3 6 1 1 2-3m3 2h12M3 12h3m3 0h12M3 18h3m3 0h12',
            clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0m-9-5v5l3 2',
            tool: 'm8 3 1 5-5-1a6 6 0 0 0 7 7l7 7 3-3-7-7a6 6 0 0 0-6-8'
        };
        var kind = name === 'Bash' ? 'terminal' : ['Read', 'Write', 'NotebookEdit'].includes(name) ? 'file'
            : name === 'Edit' ? 'edit' : /Search/.test(name) ? 'search' : /Fetch|http_fetch|browser/.test(name) ? 'globe'
                : /Todo|Task/.test(name) ? 'list' : /Cron|Wakeup/.test(name) ? 'clock' : 'tool';
        var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
        var path = document.createElementNS('http://www.w3.org/2000/svg', 'path'); path.setAttribute('d', paths[kind]);
        svg.appendChild(path); return svg;
    }

    /**
     * 把工具名转换为安全的 CSS class 后缀（去除空格 / 非字母数字字符）。
     *
     * @param {string} name 工具名。
     * @returns {string} 安全的 class 片段。
     */
    function sanitizeToolClassName(name) {
        return String(name || 'tool').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    }

    /**
     * 选择工具名对应的视觉图标。仅作装饰，渲染失败可降级为通用图标。
     *
     * @param {string} name 工具名。
     * @returns {string} Unicode 图标字符。
     */
    function pickToolKindIcon(name) {
        switch (name) {
            case 'Bash': return '$_';
            case 'Read': return '📖';
            case 'Edit': return '✏️';
            case 'Write': return '📝';
            case 'NotebookEdit': return '📓';
            case 'TodoWrite': return '📋';
            case 'WebFetch': return '🌐';
            case 'WebSearch': return '🔎';
            case 'Agent': return '🤖';
            case 'Skill': return '🧩';
            case 'AskUserQuestion': return '❓';
            case 'EnterPlanMode':
            case 'ExitPlanMode': return '🗺️';
            case 'EnterWorktree':
            case 'ExitWorktree': return '🌳';
            case 'CronCreate':
            case 'CronDelete':
            case 'CronList':
            case 'ScheduleWakeup': return '⏰';
            case 'TaskOutput':
            case 'TaskStop': return '🛠️';
            default: return '🔧';
        }
    }

    /**
     * 根据工具名与输入参数构造摘要行的紧凑文案。
     *
     * 例如：
     * - Bash → `$ npm install`
     * - Read → `Read src/foo.ts:1-200`
     * - Edit → `Edit src/foo.ts`
     * - Write → `Write src/foo.ts`
     * - TodoWrite → `TodoWrite · 5 todos`
     * - WebFetch → `WebFetch https://example.com`
     * - WebSearch → `WebSearch "latest react"`
     * - Agent → `Agent (general-purpose) · description`
     *
     * 工具名未识别或 input 缺失时返回原始工具名。
     *
     * @param {string} name 工具名。
     * @param {any} input 工具入参对象。
     * @returns {string} 摘要文案。
     */
    function buildToolSummaryText(name, input) {
        if (!input || typeof input !== 'object') return name;
        try {
            switch (name) {
                case 'Bash': {
                    var cmd = String(input.command || '').replace(/\s+/g, ' ').trim();
                    if (input.run_in_background) return 'Bash (bg) · ' + truncateInline(cmd, 80);
                    return 'Bash · ' + truncateInline(cmd, 80);
                }
                case 'Read': {
                    var p = input.file_path || '';
                    var range = '';
                    if (input.offset || input.limit) {
                        var start = input.offset || 1;
                        var end = (input.offset || 1) + (input.limit || 0) - 1;
                        range = ':' + start + (input.limit ? '-' + end : '');
                    }
                    if (input.pages) range = ' pages=' + input.pages;
                    return 'Read · ' + shortenPath(p) + range;
                }
                case 'Edit': {
                    var label = input.replace_all ? 'Edit (all)' : 'Edit';
                    return label + ' · ' + shortenPath(input.file_path || '');
                }
                case 'Write':
                    return 'Write · ' + shortenPath(input.file_path || '');
                case 'NotebookEdit': {
                    var mode = input.edit_mode || 'replace';
                    return 'Notebook ' + mode + ' · ' + shortenPath(input.notebook_path || '');
                }
                case 'TodoWrite': {
                    var todos = Array.isArray(input.todos) ? input.todos : [];
                    return 'TodoWrite · ' + todos.length + ' todos';
                }
                case 'WebFetch':
                    return 'WebFetch · ' + truncateInline(String(input.url || ''), 80);
                case 'WebSearch':
                    return 'WebSearch · "' + truncateInline(String(input.query || ''), 80) + '"';
                case 'Agent': {
                    var sub = input.subagent_type ? '(' + input.subagent_type + ') ' : '';
                    return 'Agent ' + sub + '· ' + truncateInline(String(input.description || input.prompt || ''), 80);
                }
                case 'Skill':
                    return 'Skill · /' + (input.skill || '');
                case 'AskUserQuestion': {
                    var qs = Array.isArray(input.questions) ? input.questions : [];
                    return 'AskUserQuestion · ' + qs.length + ' question' + (qs.length === 1 ? '' : 's');
                }
                case 'CronCreate':
                    return 'CronCreate · ' + (input.cron || '') + (input.recurring === false ? ' (once)' : '');
                case 'CronDelete':
                    return 'CronDelete · ' + (input.id || '');
                case 'CronList':
                    return 'CronList';
                case 'ScheduleWakeup':
                    return 'ScheduleWakeup · ' + (input.delaySeconds || '?') + 's';
                case 'EnterPlanMode': return 'EnterPlanMode';
                case 'ExitPlanMode': return 'ExitPlanMode';
                case 'EnterWorktree': return 'EnterWorktree' + (input.name ? ' · ' + input.name : '');
                case 'ExitWorktree': return 'ExitWorktree · ' + (input.action || '');
                case 'TaskOutput': return 'TaskOutput · ' + (input.task_id || '');
                case 'TaskStop': return 'TaskStop · ' + (input.task_id || input.shell_id || '');
                case 'System':
                    return 'System · ' + (input.subtype || 'event');
                default:
                    return name;
            }
        } catch (_e) {
            return name;
        }
    }

    /**
     * 按工具名分派详情渲染逻辑。
     *
     * 注意：每个分支自行决定是否展示 input、是否展示 result，以及它们的呈现方式。
     * 例如 Read 只展示 output（因为参数已在摘要中体现），Edit 用 unified diff 展示
     * old → new，TodoWrite 用列表渲染 todos。
     *
     * @param {HTMLElement} body 工具卡片主体容器。
     * @param {string} name 工具名。
     * @param {any} input 工具入参。
     * @param {string} resultText 工具结果文本。
     * @param {boolean} isError 是否错误结果。
     * @param {any} tool 原始 tool 对象（用于回退展示）。
     * @param {any} segment 原始 segment（用于回退展示）。
     */
    function renderToolBody(body, name, input, resultText, isError, tool, segment) {
        switch (name) {
            case 'Bash':
                return renderBashTool(body, input, resultText, isError);
            case 'Read':
                return renderReadTool(body, input, resultText, isError);
            case 'Edit':
                return renderEditTool(body, input, resultText, isError);
            case 'Write':
                return renderWriteTool(body, input, resultText, isError);
            case 'NotebookEdit':
                return renderNotebookEditTool(body, input, resultText, isError);
            case 'TodoWrite':
                return renderTodoWriteTool(body, input, resultText, isError);
            case 'WebFetch':
            case 'WebSearch':
                return renderWebTool(body, name, input, resultText, isError);
            case 'Agent':
                return renderAgentTool(body, input, resultText, isError);
            case 'AskUserQuestion':
                return renderAskUserQuestionTool(body, input, resultText, isError);
            default:
                return renderGenericTool(body, input, resultText, isError, tool, segment);
        }
    }

    /**
     * 渲染 Bash 工具：上方展示 `$ command`，下方展示输出（已折叠长文本）。
     */
    function renderBashTool(body, input, resultText, isError) {
        if (input) {
            var inputWrap = makeToolGrid();
            appendToolRow(inputWrap, '$', String(input.command || ''));
            if (input.description) appendToolRow(inputWrap, 'desc', String(input.description));
            if (input.timeout) appendToolRow(inputWrap, 'timeout', String(input.timeout) + 'ms');
            if (input.run_in_background) appendToolRow(inputWrap, 'mode', 'background');
            body.appendChild(inputWrap);
        }
        if (resultText) appendToolResult(body, resultText, isError);
    }

    /**
     * 渲染 Read 工具：摘要里已经展示路径，因此主体只显示输出。
     */
    function renderReadTool(body, input, resultText, isError) {
        if (input && input.file_path) {
            var inputWrap = makeToolGrid();
            appendToolFileRow(inputWrap, 'file', String(input.file_path), input.offset);
            body.appendChild(inputWrap);
        }
        if (resultText) appendToolResult(body, resultText, isError);
    }

    /**
     * 渲染 Edit 工具：上方展示路径，中部展示 unified diff（old vs new）。
     */
    function renderEditTool(body, input, resultText, isError) {
        if (input) {
            var inputWrap = makeToolGrid();
            if (input.file_path) appendToolFileRow(inputWrap, 'file', String(input.file_path));
            if (input.replace_all) appendToolRow(inputWrap, 'mode', 'replace_all');
            body.appendChild(inputWrap);

            if (input.old_string || input.new_string) {
                var diffWrap = document.createElement('div');
                diffWrap.className = 'toolDiffWrap_ZUQaOA';
                diffWrap.appendChild(buildDiffBlock('-', String(input.old_string || ''), 'removed'));
                diffWrap.appendChild(buildDiffBlock('+', String(input.new_string || ''), 'inserted'));
                body.appendChild(diffWrap);
            }
        }
        if (resultText) appendToolResult(body, resultText, isError);
    }

    /**
     * 渲染 Write 工具：路径 + 写入内容预览（折叠长文本）。
     */
    function renderWriteTool(body, input, resultText, isError) {
        if (input) {
            var inputWrap = makeToolGrid();
            if (input.file_path) appendToolFileRow(inputWrap, 'file', String(input.file_path));
            if (typeof input.content === 'string') {
                var lines = input.content.split('\n').length;
                appendToolRow(inputWrap, 'size', lines + ' line' + (lines === 1 ? '' : 's'));
                appendToolRow(inputWrap, 'preview', truncateLongText(input.content));
            }
            body.appendChild(inputWrap);
        }
        if (resultText) appendToolResult(body, resultText, isError);
    }

    /**
     * 渲染 NotebookEdit 工具：notebook 路径 + cell 信息 + 新源码预览。
     */
    function renderNotebookEditTool(body, input, resultText, isError) {
        if (input) {
            var inputWrap = makeToolGrid();
            if (input.notebook_path) appendToolFileRow(inputWrap, 'notebook', String(input.notebook_path));
            if (input.cell_id) appendToolRow(inputWrap, 'cell_id', String(input.cell_id));
            if (input.cell_type) appendToolRow(inputWrap, 'cell_type', String(input.cell_type));
            if (input.edit_mode) appendToolRow(inputWrap, 'edit_mode', String(input.edit_mode));
            if (typeof input.new_source === 'string') appendToolRow(inputWrap, 'new_source', truncateLongText(input.new_source));
            body.appendChild(inputWrap);
        }
        if (resultText) appendToolResult(body, resultText, isError);
    }

    /**
     * 渲染 TodoWrite 工具：以列表形式显示每条 todo 的 status / content / activeForm。
     */
    function renderTodoWriteTool(body, input, resultText, isError) {
        var todos = input && Array.isArray(input.todos) ? input.todos : [];
        if (todos.length > 0) {
            var list = document.createElement('ul');
            list.className = 'toolTodoList_ZUQaOA';
            for (var i = 0; i < todos.length; i++) {
                var t = todos[i] || {};
                var li = document.createElement('li');
                li.className = 'toolTodoItem_ZUQaOA toolTodo-' + (t.status || 'pending');
                var icon = document.createElement('span');
                icon.className = 'toolTodoIcon_ZUQaOA';
                icon.textContent = pickTodoIcon(t.status);
                li.appendChild(icon);
                var text = document.createElement('span');
                text.className = 'toolTodoText_ZUQaOA';
                text.textContent = t.status === 'in_progress' ? (t.activeForm || t.content || '') : (t.content || t.activeForm || '');
                li.appendChild(text);
                list.appendChild(li);
            }
            body.appendChild(list);
        }
        if (resultText) appendToolResult(body, resultText, isError);
    }

    /**
     * 渲染 WebFetch / WebSearch 工具：URL/query + prompt + 结果摘要。
     */
    function renderWebTool(body, name, input, resultText, isError) {
        if (input) {
            var inputWrap = makeToolGrid();
            if (input.url) appendToolRow(inputWrap, 'url', String(input.url));
            if (input.query) appendToolRow(inputWrap, 'query', String(input.query));
            if (input.prompt) appendToolRow(inputWrap, 'prompt', truncateLongText(String(input.prompt)));
            if (Array.isArray(input.allowed_domains) && input.allowed_domains.length) {
                appendToolRow(inputWrap, 'allowed', input.allowed_domains.join(', '));
            }
            if (Array.isArray(input.blocked_domains) && input.blocked_domains.length) {
                appendToolRow(inputWrap, 'blocked', input.blocked_domains.join(', '));
            }
            body.appendChild(inputWrap);
        }
        if (resultText) appendToolResult(body, resultText, isError);
    }

    /**
     * 渲染 Agent 工具：subagent_type + description + prompt + 结果。
     */
    function renderAgentTool(body, input, resultText, isError) {
        if (input) {
            var inputWrap = makeToolGrid();
            if (input.subagent_type) appendToolRow(inputWrap, 'agent', String(input.subagent_type));
            if (input.description) appendToolRow(inputWrap, 'desc', String(input.description));
            if (input.model) appendToolRow(inputWrap, 'model', String(input.model));
            if (input.run_in_background) appendToolRow(inputWrap, 'mode', 'background');
            if (input.isolation) appendToolRow(inputWrap, 'isolation', String(input.isolation));
            if (input.prompt) appendToolRow(inputWrap, 'prompt', truncateLongText(String(input.prompt)));
            body.appendChild(inputWrap);
        }
        if (resultText) appendToolResult(body, resultText, isError);
    }

    /**
     * 渲染 AskUserQuestion 工具：以列表形式渲染问题。
     */
    function renderAskUserQuestionTool(body, input, resultText, isError) {
        var qs = input && Array.isArray(input.questions) ? input.questions : [];
        if (qs.length) {
            var list = document.createElement('ol');
            list.className = 'toolAskQuestionList_ZUQaOA';
            for (var i = 0; i < qs.length; i++) {
                var q = qs[i] || {};
                var li = document.createElement('li');
                var qHeader = document.createElement('div');
                qHeader.className = 'toolAskQuestionHeader_ZUQaOA';
                qHeader.textContent = q.question || q.header || ('Q' + (i + 1));
                li.appendChild(qHeader);
                if (Array.isArray(q.options) && q.options.length) {
                    var optList = document.createElement('ul');
                    optList.className = 'toolAskQuestionOptions_ZUQaOA';
                    for (var j = 0; j < q.options.length; j++) {
                        var opt = q.options[j] || {};
                        var oli = document.createElement('li');
                        oli.textContent = '• ' + (opt.label || '');
                        optList.appendChild(oli);
                    }
                    li.appendChild(optList);
                }
                list.appendChild(li);
            }
            body.appendChild(list);
        }
        if (resultText) appendToolResult(body, resultText, isError);
    }

    /**
     * 通用渲染：input pretty JSON + result。未识别工具的兜底显示。
     */
    function renderGenericTool(body, input, resultText, isError, tool, segment) {
        var detailText = '';
        var fileRows = collectToolFileRows(input);
        if (fileRows.length > 0) {
            var fileGrid = makeToolGrid();
            for (var i = 0; i < fileRows.length; i++) {
                appendToolFileRow(fileGrid, fileRows[i].label, fileRows[i].path);
            }
            body.appendChild(fileGrid);
        }
        if (input && typeof input === 'object') {
            try { detailText = JSON.stringify(input, null, 2); } catch (_e) { detailText = String(tool && tool.detail || ''); }
        } else {
            detailText = String(tool && tool.detail || segment && segment.sourceText || '');
        }
        if (detailText) {
            var grid = makeToolGrid();
            appendToolRow(grid, 'input', detailText);
            body.appendChild(grid);
        }
        if (resultText) appendToolResult(body, resultText, isError);
    }

    /**
     * 创建一个工具主体的 grid 容器。
     *
     * @returns {HTMLElement} grid 容器。
     */
    function makeToolGrid() {
        var grid = document.createElement('div');
        grid.className = 'toolBodyGrid_ZUQaOA';
        return grid;
    }

    /**
     * 在工具主体 grid 中追加一行 `label : value`。长 value 会自动折叠。
     *
     * @param {HTMLElement} grid grid 容器。
     * @param {string} labelText 行左侧标签。
     * @param {string} valueText 行右侧内容。
     */
    function appendToolRow(grid, labelText, valueText) {
        var row = document.createElement('div');
        row.className = 'toolBodyRow_ZUQaOA';
        var label = document.createElement('div');
        label.className = 'toolBodyRowLabel_ZUQaOA';
        label.textContent = labelText;
        var content = document.createElement('div');
        content.className = 'toolBodyRowContent_ZUQaOA';
        var pre = document.createElement('pre');
        pre.textContent = truncateLongText(valueText || '');
        content.appendChild(pre);
        row.appendChild(label);
        row.appendChild(content);
        grid.appendChild(row);
    }

    /**
     * 在工具主体 grid 中追加文件字段行，右侧渲染为可点击链接。
     * 点击后通过 `file/open` 协议请求扩展宿主在编辑区打开文件。
     *
     * @param {HTMLElement} grid grid 容器。
     * @param {string} labelText 行左侧标签。
     * @param {string} filePath 原始文件路径。
     * @param {unknown} lineLike 可选行号或 Read.offset。
     */
    function appendToolFileRow(grid, labelText, filePath, lineLike) {
        var row = document.createElement('div');
        row.className = 'toolBodyRow_ZUQaOA toolBodyFileRow_ZUQaOA';
        var label = document.createElement('div');
        label.className = 'toolBodyRowLabel_ZUQaOA';
        label.textContent = labelText;
        var content = document.createElement('div');
        content.className = 'toolBodyRowContent_ZUQaOA';
        content.appendChild(createToolFileLink(filePath, lineLike));
        row.appendChild(label);
        row.appendChild(content);
        grid.appendChild(row);
    }

    /**
     * 创建工具文件路径链接元素。
     *
     * @param {string} filePath 原始文件路径。
     * @param {unknown} lineLike 可选行号或 Read.offset。
     * @returns {HTMLAnchorElement} 文件链接节点。
     */
    function createToolFileLink(filePath, lineLike) {
        var pathText = String(filePath || '');
        var link = document.createElement('a');
        link.className = 'toolFileLink_ZUQaOA';
        link.href = '#';
        link.title = pathText;
        link.textContent = shortenPath(pathText);
        link.dataset.path = pathText;
        var line = normalizeToolLine(lineLike);
        if (line) link.dataset.line = String(line);
        link.addEventListener('click', function (event) {
            event.preventDefault();
            event.stopPropagation();
            post({ type: 'file/open', path: pathText, line: line || undefined });
        });
        return link;
    }

    /**
     * 从工具 input 中收集明显的文件路径字段，用于通用工具兜底展示。
     *
     * @param {unknown} input 工具输入。
     * @returns {Array<{ label: string; path: string }>} 文件字段列表。
     */
    function collectToolFileRows(input) {
        if (!input || typeof input !== 'object') return [];
        var rows = [];
        var record = input;
        var fileFieldNames = ['file_path', 'notebook_path', 'path', 'file', 'filename'];
        for (var i = 0; i < fileFieldNames.length; i++) {
            var key = fileFieldNames[i];
            if (typeof record[key] === 'string' && isLikelyLocalFilePath(record[key])) {
                rows.push({ label: key, path: record[key] });
            }
        }
        return rows;
    }

    /**
     * 判断字符串是否看起来像本地文件路径，避免把 URL / 普通描述误渲染为文件链接。
     *
     * @param {string} value 待判断字符串。
     * @returns {boolean} 看起来像本地文件路径时返回 true。
     */
    function isLikelyLocalFilePath(value) {
        var text = String(value || '').trim();
        if (!text || /^https?:\/\//i.test(text)) return false;
        return text.startsWith('/') || text.startsWith('~') || /^\.{1,2}[\\/]/.test(text) || /^[A-Za-z]:[\\/]/.test(text);
    }

    /**
     * 归一化工具里传来的行号，支持 Read.offset 这类数值字段。
     *
     * @param {unknown} value 行号候选值。
     * @returns {number | undefined} 有效 1-based 行号。
     */
    function normalizeToolLine(value) {
        var n = typeof value === 'number' ? value : Number(value);
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
    }

    /**
     * 追加工具输出区。
     *
     * @param {HTMLElement} body 工具卡片主体容器。
     * @param {string} resultText 输出文本。
     * @param {boolean} isError 是否错误结果。
     */
    function appendToolResult(body, resultText, isError) {
        var wrap = document.createElement('div');
        wrap.className = 'toolResultWrap_ZUQaOA' + (isError ? ' toolResult-error' : '');
        var label = document.createElement('div');
        label.className = 'toolResultLabel_ZUQaOA';
        label.textContent = isError ? 'Error' : 'Output';
        wrap.appendChild(label);
        appendToolResultContent(wrap, resultText, isError);
        body.appendChild(wrap);
    }

    /**
     * 追加工具输出内容。
     *
     * 普通输出优先按 Markdown 渲染，让专家工具返回的标题、列表、表格、代码块等
     * 能和助手正文保持一致；错误输出仍保留纯文本 `pre`，避免错误栈或 XML 风格
     * 错误消息被 Markdown 规则误解析。
     *
     * 滚动行为：`.toolResultMarkdown_ZUQaOA` 自身有 `max-height + overflow:auto`，
     * 在流式 patch 阶段每次都会被整段 replaceChild 重建（新节点 scrollTop 默认 0，
     * 即"停在最顶"）。这里在挂载后将其 scrollTop 直接拉到 scrollHeight，让用户
     * 始终先看到最新输出，与终端 / 控制台跟随尾部的体验一致。
     *
     * @param {HTMLElement} wrap 工具输出外层容器。
     * @param {string} resultText 工具输出文本。
     * @param {boolean} isError 是否错误输出。
     */
    function appendToolResultContent(wrap, resultText, isError) {
        var text = String(resultText || '');
        if (isError) {
            appendToolResultPre(wrap, text);
            return;
        }
        var content = document.createElement('div');
        content.className = 'toolResultMarkdown_ZUQaOA';
        renderMarkdown(content, truncateLongText(text));
        wrap.appendChild(content);
        // 新节点默认 scrollTop=0；这里同步 + 下一帧再各拉一次到底，覆盖
        // Markdown 内异步内容（高亮、图片等）撑高布局后的二次跟随。
        content.scrollTop = content.scrollHeight;
        if (typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(function () {
                content.scrollTop = content.scrollHeight;
            });
        }
    }

    /**
     * 以纯文本 `pre` 追加工具输出，主要用于错误结果。
     *
     * 滚动行为：与 {@link appendToolResultContent} 相同——`.toolResultPre_ZUQaOA`
     * 有独立 `max-height + overflow:auto`，新建后跟随尾部更贴合用户期望
     * （错误日志最关键的一般是最后几行）。
     *
     * @param {HTMLElement} wrap 工具输出外层容器。
     * @param {string} text 待展示文本。
     */
    function appendToolResultPre(wrap, text) {
        var pre = document.createElement('pre');
        pre.className = 'toolResultPre_ZUQaOA';
        pre.textContent = truncateLongText(text);
        wrap.appendChild(pre);
        pre.scrollTop = pre.scrollHeight;
        if (typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(function () {
                pre.scrollTop = pre.scrollHeight;
            });
        }
    }

    /**
     * 构造 unified diff 风格的 +/- 块。
     *
     * @param {string} prefix `+` 或 `-`。
     * @param {string} text 内容文本。
     * @param {'removed' | 'inserted'} kind 块类型。
     * @returns {HTMLElement} diff 块。
     */
    function buildDiffBlock(prefix, text, kind) {
        var pre = document.createElement('pre');
        pre.className = 'toolDiffBlock_ZUQaOA toolDiff-' + kind;
        var lines = String(text || '').split('\n');
        var rendered = lines.map(function (line) { return prefix + ' ' + line; }).join('\n');
        pre.textContent = truncateLongText(rendered);
        return pre;
    }

    /**
     * 根据 todo 的 status 选择前缀图标。
     *
     * @param {string} status TodoWrite 中的状态值。
     * @returns {string} 图标字符。
     */
    function pickTodoIcon(status) {
        switch (status) {
            case 'completed': return '☑';
            case 'in_progress': return '▶';
            case 'pending':
            default: return '☐';
        }
    }

    /**
     * 在保持原始字符串语义的前提下做单行截断。
     *
     * @param {string} text 待截断字符串。
     * @param {number} max 最大长度。
     * @returns {string} 截断后的字符串。
     */
    function truncateInline(text, max) {
        var s = String(text || '').replace(/\s+/g, ' ').trim();
        if (s.length <= max) return s;
        return s.slice(0, Math.max(0, max - 1)) + '…';
    }

    /**
     * 把长路径以省略号方式缩短显示（保留头部目录和文件名）。
     *
     * @param {string} path 文件路径。
     * @param {number} [max] 最大长度，默认 64。
     * @returns {string} 缩短后的路径。
     */
    function shortenPath(path, max) {
        var limit = max || 64;
        var s = String(path || '');
        if (s.length <= limit) return s;
        var parts = s.split('/');
        if (parts.length <= 3) return s;
        return parts[0] + '/.../' + parts.slice(-2).join('/');
    }

    /**
     * 尝试把字符串解析为 JSON 对象；失败时返回 undefined。
     *
     * @param {string} raw 待解析字符串。
     * @returns {any} 解析结果或 undefined。
     */
    function tryParseJSON(raw) {
        if (!raw || typeof raw !== 'string') return undefined;
        try { return JSON.parse(raw); } catch (_e) { return undefined; }
    }

    /**
     * 根据工具状态选择前缀图标。
     *
     * @param {string} status 工具状态。`permission_denied` 使用 🔒 表示权限拦截。
     * @returns {string} 图标字符。
     */
    function pickToolStatusIcon(status) {
        switch (status) {
            // running 用空字符串：实际的旋转 spinner 由 CSS 在
            // .tool-status-running .toolStatusIcon_ZUQaOA::before 上画
            case 'running': return '';
            case 'success': return '✓';
            case 'failed': return '✗';
            case 'interrupted': return 'Ⅱ';
            case 'permission_denied': return '🔒';
            case 'pending':
            default: return '○';
        }
    }

    /**
     * 根据工具状态选择中文标签文字。
     *
     * @param {string} status 工具状态。`permission_denied` 显示"需要授权"提醒用户调整 permissionMode 配置。
     * @returns {string} 状态标签。
     */
    function pickToolStatusLabel(status) {
        switch (status) {
            case 'running': return t('toolRunning');
            case 'success': return t('toolSuccess');
            case 'failed': return t('toolFailed');
            case 'interrupted': return t('toolInterrupted');
            case 'permission_denied': return t('toolPermissionDenied');
            case 'pending':
            default: return t('toolPending');
        }
    }

    /**
     * 判断文本是否超过折叠阈值。
     *
     * @param {string} text 待判断文本。
     * @returns 文本过长时返回 true。
     */
    function isLongOutput(text) {
        return String(text || '').length > LONG_TEXT_LIMIT || String(text || '').split('\n').length > LONG_LINE_LIMIT;
    }

    /**
     * 渲染可折叠长文本，默认仅展示截断预览。
     *
     * @param {HTMLElement} container 消息内容容器。
     * @param {string} text 完整文本。
     * @param {string} label 折叠摘要标题。
     * @returns {HTMLElement} 新建的 details 节点，供调用方回写 data-segment-id。
     */
    function appendCollapsibleText(container, text, label) {
        const details = document.createElement('details');
        details.className = 'long-output';
        const summary = document.createElement('summary');
        summary.textContent = tf('collapsibleSummary', { label: label, count: text.length });
        const pre = document.createElement('pre');
        pre.textContent = text;
        details.appendChild(summary);
        details.appendChild(pre);
        container.appendChild(details);
        return details;
    }

    /**
     * 对工具详情做保护性截断，避免卡片展开时渲染超大 JSON。
     *
     * @param {string} text 原始详情文本。
     * @returns 截断后的详情文本。
     */
    function truncateLongText(text) {
        const value = String(text || '');
        if (value.length <= LONG_TEXT_LIMIT) return value;
        return value.slice(0, LONG_TEXT_LIMIT) + '\n\n' + tf('truncatedChars', { count: value.length - LONG_TEXT_LIMIT });
    }

    /**
     * 将用户输入的纯文本以"普通 div"方式追加到容器中：
     * - 不依赖 CSS 的 white-space: pre-wrap
     * - 段内换行（`\n`）转为 `<br>` 元素以保留视觉换行
     * - 连续空白由浏览器默认行为自动塌缩
     *
     * @param {HTMLElement} container 用户气泡容器。
     * @param {string} text 原始用户文本。
     */
    function appendUserText(container, text) {
        if (!text) return;
        var lines = String(text).split('\n');
        while (lines.length > 1 && lines[lines.length - 1] === '') {
            lines.pop();
        }
        for (var i = 0; i < lines.length; i++) {
            if (i > 0) container.appendChild(document.createElement('br'));
            if (lines[i].length > 0) {
                appendLineWithLinks(container, lines[i]);
            }
        }
    }

    /**
     * 把一行用户原文按"纯文本 + 自动链接"的方式追加到容器里。
     * 仅识别 URL，不做其他 markdown 渲染，避免破坏用户输入的可视格式；
     * 全程通过 DOM API 设置 href / textContent，避免 HTML 注入。
     *
     * @param {HTMLElement} container 目标容器。
     * @param {string} line 单行文本（不含换行符）。
     */
    function appendLineWithLinks(container, line) {
        var urlRe = /(\bhttps?:\/\/[^\s<]+|\bwww\.[^\s<]+)/gi;
        var lastIndex = 0;
        var match;
        while ((match = urlRe.exec(line)) !== null) {
            var raw = match[0];
            var trail = '';
            // 句末标点不应是 URL 的一部分；) 仅在不成对时剥离，兼容 Wikipedia 式链接
            while (raw.length > 0) {
                var last = raw.charAt(raw.length - 1);
                if (last === '.' || last === ',' || last === '!' || last === '?' || last === '；' || last === '，' || last === '。') {
                    trail = last + trail;
                    raw = raw.slice(0, -1);
                    continue;
                }
                if (last === ')') {
                    var opens = (raw.match(/\(/g) || []).length;
                    var closes = (raw.match(/\)/g) || []).length;
                    if (closes > opens) {
                        trail = last + trail;
                        raw = raw.slice(0, -1);
                        continue;
                    }
                }
                break;
            }
            if (match.index > lastIndex) {
                container.appendChild(document.createTextNode(line.slice(lastIndex, match.index)));
            }
            var a = document.createElement('a');
            a.href = /^https?:\/\//i.test(raw) ? raw : 'http://' + raw;
            a.textContent = raw;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            container.appendChild(a);
            if (trail) container.appendChild(document.createTextNode(trail));
            lastIndex = match.index + match[0].length;
        }
        if (lastIndex < line.length) {
            container.appendChild(document.createTextNode(line.slice(lastIndex)));
        }
    }

    /**
     * 从 user 消息对象中提取可编辑的原始文本。
     *
     * 重发编辑框应尽量使用 `message.text` 中保存的完整 prompt；如果历史数据缺少
     * 该字段，则回退到 segments 内的文本内容，保证旧会话也能进入编辑态。
     *
     * @param {any} message 对应的 ChatMessage 对象。
     * @returns {string} 可放入 textarea 的原始文本。
     */
    function getUserMessageEditableText(message) {
        if (!message) return '';
        if (message.privateAttachmentPrompt) return typeof message.text === 'string' ? message.text : '';
        if (typeof message.text === 'string') return message.text;
        if (!Array.isArray(message.segments)) return '';
        var parts = [];
        for (var i = 0; i < message.segments.length; i++) {
            var segment = message.segments[i];
            var text = segment && (typeof segment.text === 'string' ? segment.text : segment.sourceText);
            if (typeof text === 'string' && text) parts.push(text);
        }
        return parts.join('\n');
    }

    /**
     * 调整重发编辑 textarea 高度，使多行文本直接展开显示。
     *
     * @param {HTMLTextAreaElement} textarea 重发编辑框。
     */
    function autoResizeResendEditor(textarea) {
        textarea.style.height = 'auto';
        textarea.style.height = Math.min(Math.max(textarea.scrollHeight, 88), 320) + 'px';
    }

    /**
     * 退出当前重发编辑态并恢复原消息气泡。
     */
    function closeActiveResendEditor() {
        if (!activeResendEditor) return;
        if (activeResendEditor.warning && toastEl?.textContent === activeResendEditor.warning) hideChatToast();
        activeResendEditor.item.classList.remove('userMessageContainer_07S1Yg--editing');
        activeResendEditor.editor.remove();
        activeResendEditor.messageBubble.hidden = false;
        activeResendEditor.actions.hidden = false;
        const {redraw, item} = activeResendEditor;
        activeResendEditor = null;
        mainHistory?.scheduleFeedback();
        if (redraw) queueMicrotask(() => { if (item.isConnected) rerenderMessagesFromDom(); });
    }

    /** Missing copies cannot be replaced by editing the message body. */
    function attachmentWarning() {
        return ({'zh-cn':'附件不可用，请重新选择。','zh-tw':'附件無法使用，請重新選擇。',
            ja:'添付ファイルを選び直してください。',ko:'첨부 파일을 다시 선택하세요.',
            de:'Anhänge nicht verfügbar. Bitte erneut auswählen.',fr:'Pièces jointes indisponibles. Sélectionnez-les à nouveau.'})[currentLanguage]
            || 'Attachments unavailable. Please select them again.';
    }

    function submitResendEditor(message, textarea) {
        var text = textarea.value.trim();
        if (!message || !message.id || (!text && !message.privateAttachmentPrompt)) return;
        if (message.attachmentUnavailable) { showToast('warn', attachmentWarning()); return; }
        if (mainHistory?.active || message.privateAttachmentPrompt) {
            const edit = activeResendEditor;
            if (edit?.editor.contains(textarea) && !edit.requestId && !edit.review && generationForSend() && (!mainHistory?.active || mainHistory.canResend(message.id))) {
                edit.requestId = crypto.randomUUID();
                edit.generation = generationForSend();
                edit.selection = [textarea.selectionStart, textarea.selectionEnd, textarea.selectionDirection];
                textarea.readOnly = true;
                edit.sendBtn.disabled = edit.cancelBtn.disabled = true;
                edit.editor.setAttribute('aria-busy', 'true');
                post({ type: 'user/resend', requestId: edit.requestId, id: message.id, text, generation: edit.generation,
                    ...(message.privateAttachmentPrompt ? {managed:true} : {}) });
            }
            return;
        }
        scrollAfterNextPendingAssistant = true;
        setChatRunning(true);
        closeActiveResendEditor();
        post({ type: 'user/resend', id: message.id, text: text });
    }

    /**
     * 打开 user 消息的就地重发编辑框。
     *
     * 点击原「重发」图标后，不再立即发送，而是把原气泡替换成多行 textarea；
     * 用户可修改文本，下方通过「发送」或「取消」图标完成操作。快捷键规则：
     * Enter 或 Ctrl+Enter / Cmd+Enter 提交，Shift+Enter 保留换行。
     *
     * @param {any} message 待重发的 user 消息。
     * @param {HTMLElement} item 当前消息外层容器。
     * @param {HTMLElement} messageBubble 原 user 气泡。
     * @param {HTMLElement} actions 原操作按钮栏。
     */
    function openResendEditor(message, item, messageBubble, actions) {
        if (!message || !message.id || !(item instanceof HTMLElement) || activeResendEditor?.requestId) return;
        closeActiveResendEditor();

        var editor = document.createElement('div');
        editor.className = 'userMessageResendEditor_07S1Yg';

        var textarea = document.createElement('textarea');
        textarea.className = 'userMessageResendTextarea_07S1Yg';
        textarea.value = getUserMessageEditableText(message);
        textarea.setAttribute('aria-label', t('resendEditorAria'));
        textarea.spellcheck = false;

        var toolbar = document.createElement('div');
        toolbar.className = 'userMessageResendToolbar_07S1Yg';

        var sendBtn = document.createElement('button');
        sendBtn.type = 'button';
        sendBtn.className = 'userMessageActionBtn_07S1Yg userMessageResendIcon_07S1Yg userMessageResendIcon_07S1Yg--send';
        sendBtn.title = t('resendConfirm');
        sendBtn.setAttribute('aria-label', t('resendConfirm'));
        sendBtn.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M6.4 10.8 3.2 7.6 2.1 8.7l4.3 4.3 7.5-7.5-1.1-1.1z"/></svg>';

        var cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'userMessageActionBtn_07S1Yg userMessageResendIcon_07S1Yg';
        cancelBtn.title = t('resendCancel');
        cancelBtn.setAttribute('aria-label', t('resendCancel'));
        cancelBtn.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M4.3 3.3 8 7l3.7-3.7 1 1L9 8l3.7 3.7-1 1L8 9l-3.7 3.7-1-1L7 8 3.3 4.3z"/></svg>';

        sendBtn.addEventListener('click', function () { submitResendEditor(message, textarea); });
        cancelBtn.addEventListener('click', closeActiveResendEditor);
        textarea.addEventListener('input', function () { autoResizeResendEditor(textarea); });
        const resendImeGuard = installImeEnterGuard(textarea, function () {
            submitResendEditor(message, textarea);
        });
        textarea.addEventListener('keydown', function (event) {
            if (event.key === 'Escape') {
                event.preventDefault();
                if (!activeResendEditor?.requestId) closeActiveResendEditor();
                return;
            }
            resendImeGuard(event);
        });

        toolbar.append(sendBtn, cancelBtn);
        editor.append(textarea, toolbar);
        messageBubble.hidden = true;
        actions.hidden = true;
        item.classList.add('userMessageContainer_07S1Yg--editing');
        item.insertBefore(editor, actions);
        activeResendEditor = { item, editor, messageBubble, actions, textarea, sendBtn, cancelBtn, managed:!!message.privateAttachmentPrompt };
        if (message.attachmentUnavailable) {
            sendBtn.disabled = true;
            sendBtn.title = activeResendEditor.warning = attachmentWarning();
            showToast('warn', activeResendEditor.warning);
        }
        mainHistory?.scheduleFeedback();
        autoResizeResendEditor(textarea);
        textarea.focus();
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    }

    /**
     * 构建 user 消息下方的操作按钮栏。
     *
    * 目前只包含一个"重发"按钮：点击时进入就地编辑态，由用户确认后再通过
    * `user/resend` 协议提交编辑后的文本。
     *
     * @param {any} message 对应的 ChatMessage 对象（需要其 id）。
    * @param {HTMLElement} item 当前消息外层容器。
    * @param {HTMLElement} messageBubble 当前 user 消息气泡。
     * @returns {HTMLElement} 操作按钮栏 DOM。
     */
    function buildUserActionsBar(message, item, messageBubble) {
        var actions = document.createElement('div');
        actions.className = 'userMessageActions_07S1Yg';

        var resendBtn = document.createElement('button');
        resendBtn.type = 'button';
        resendBtn.className = 'userMessageActionBtn_07S1Yg';
        resendBtn.title = t('resendTitle');
        resendBtn.setAttribute('aria-label', t('resendAria'));
        // 使用 VS Code Codicon 风格的 inline SVG（"refresh" 形状），保证在 WebView 中
        // 即使未加载 codicon 字体也能正常显示。
        resendBtn.innerHTML = ''
            + '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">'
            + '<path fill="currentColor" d="M13.5 2.5v4h-4l1.45-1.45a4 4 0 1 0 1.27 4.2l1.4.5A5.5 5.5 0 1 1 11.95 4l1.55-1.5z"/>'
            + '</svg>';
        resendBtn.addEventListener('click', function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            if (!message || !message.id) return;
            openResendEditor(message, item, messageBubble, actions);
        });
        actions.appendChild(resendBtn);

        return actions;
    }

    /**
     * 把 ChatRoute 枚举值转成徽标展示文案（normal / taskFlow 两路）。
     *
     * @param {string} route 路由标识。
     * @returns {string} 大写徽标文案。
     */
    function assistantRouteLabel(route) {
        switch (route) {
            case 'taskFlow': return 'TASK FLOW';
            case 'normal':
            default: return 'NORMAL';
        }
    }

    function assistantSourcePrefixText(message) {
        if (!message || message.role !== 'assistant') return '';
        var modelLabel = String(message.modelLabel || '').trim();
        if (!modelLabel) return '';
        return '[' + assistantRouteLabel(message.route || 'normal') + '][' + modelLabel + ']';
    }

    function assistantSourcePrefixTextFromItem(item) {
        if (!(item instanceof HTMLElement) || item.dataset.role !== 'assistant') return '';
        var modelLabel = String(item.dataset.modelLabel || '').trim();
        if (!modelLabel) return '';
        return '[' + assistantRouteLabel(item.dataset.route || 'normal') + '][' + modelLabel + ']';
    }

    function createAssistantSourceLabel(text) {
        if (!text) return null;
        var label = document.createElement('div');
        label.className = 'assistantSourcePrefix_07S1Yg';
        label.textContent = text;
        return label;
    }

    function prependAssistantSourceLabel(target, text) {
        if (!target || !text) return;
        var label = createAssistantSourceLabel(text);
        if (!label) return;
        target.insertBefore(label, target.firstChild);
    }

    /** 按请求缓存统计，兼容统计先于正文到达。 */
    var requestUsageCache = new Map();

    /** 将请求五项用量格式化为直接可见文案；不显示总输入。 */
    function formatRequestUsage(summary) {
        var s = summary || {};
        var number = function (value) {
            return typeof value === 'number' && Number.isFinite(value) && value >= 0
                ? value.toLocaleString(currentLanguage) : t('usageUnknown');
        };
        var text = t('usageInput') + ' ' + number(s.inputTokens)
            + ' · ' + t('usageRead') + ' ' + number(s.cacheReadInputTokens)
            + ' · ' + t('usageWrite') + ' ' + number(s.cacheCreationInputTokens)
            + ' · ' + t('usageOutput') + ' ' + number(s.outputTokens)
            + ' · ' + t('usageHit') + ' ' + (typeof s.cacheHitRate === 'number' && Number.isFinite(s.cacheHitRate)
                ? s.cacheHitRate.toFixed(2) + '%' : t('usageUnknown'));
        if (s.status === 'error' || s.status === 'timeout' || s.status === 'aborted') text += ' · ' + t('usageInterrupted');
        return text;
    }

    /** 分字段建立文本节点，允许字段之间换行且不截断数字。 */
    function renderRequestUsageFields(fields, summary) {
        fields.textContent = '';
        formatRequestUsage(summary).split(' · ').forEach(function (text) {
            var field = document.createElement('span');
            field.className = 'requestUsageField';
            field.textContent = text;
            fields.appendChild(field);
        });
    }

    /** 创建请求标题，来源和用量均通过 textContent 写入。 */
    function buildRequestUsageHeader(requestId, sourceText) {
        var header = document.createElement('div');
        header.className = 'assistantSourcePrefix_07S1Yg requestUsageHeader';
        header.dataset.usageRequestId = requestId;
        var source = document.createElement('span');
        source.textContent = sourceText;
        var fields = document.createElement('span');
        fields.className = 'requestUsageFields';
        renderRequestUsageFields(fields, requestUsageCache.get(requestId));
        header.append(source, fields);
        return header;
    }

    /** 保存最终统计并定点更新标题及历史缓存，不触发滚动或列表重建。 */
    function updateRequestUsageHeader(requestId, summary) {
        if (!requestId || !summary || summary.context?.compactCommandTriggered) return;
        requestUsageCache.set(requestId, summary);
        renderedMessagesCache.forEach(function (message) {
            (message.segments || []).forEach(function (segment) {
                if (segment.requestId === requestId) segment.requestUsage = summary;
            });
        });
        if (!messagesEl) return;
        messagesEl.querySelectorAll('[data-usage-request-id="' + CSS.escape(requestId) + '"] .requestUsageFields').forEach(function (fields) {
            renderRequestUsageFields(fields, summary);
        });
    }

    /** 在已挂载节点中保证每个请求只在第一个可见片段显示一次标题。 */
    function reconcileRequestUsageHeaders() {
        if (!messagesEl) return;
        var seen = new Set();
        messagesEl.querySelectorAll('[data-output-request-id]').forEach(function (node) {
            var requestId = node.dataset.outputRequestId;
            var header = node.querySelector(':scope > .requestUsageHeader');
            if (seen.has(requestId)) {
                if (header) header.remove();
                return;
            }
            seen.add(requestId);
            if (!header) node.insertBefore(buildRequestUsageHeader(requestId, node.dataset.requestSource || ''), node.firstChild);
        });
    }

    /** 渲染片段并标记请求归属，标题去重在挂载完成后进行。 */
    function appendSegmentWithInlinePrefix(container, segment, prefixState) {
        var previous = container.lastElementChild;
        appendSegment(container, segment);
        var rendered = container.lastElementChild;
        if (segment && segment.requestId && segment.kind !== 'usage' && !isHiddenChatToolSegment(segment)
            && rendered instanceof HTMLElement && rendered !== previous) {
            rendered.dataset.outputRequestId = segment.requestId;
            rendered.dataset.requestSource = prefixState && prefixState.text || '';
            if (segment.requestUsage) requestUsageCache.set(segment.requestId, segment.requestUsage);
            return;
        }
        if (!prefixState || prefixState.used || !prefixState.text || !segment || isHiddenChatToolSegment(segment)) return;
        if (segment.kind === 'usage' || segment.kind === 'task' || segment.kind === 'image') return;
        var target = container.lastElementChild;
        if (!(target instanceof HTMLElement)) return;
        prependAssistantSourceLabel(target, prefixState.text);
        prefixState.used = true;
    }

    function contentAlreadyHasAssistantSourceLabel(content) {
        return !!(content && content.querySelector && content.querySelector('.assistantSourcePrefix_07S1Yg'));
    }

    function appendSegmentWithPatchPrefix(item, content, segment, forcePrefix) {
        var prefixText = '';
        if (forcePrefix || (segment && segment.requestId)) {
            prefixText = assistantSourcePrefixTextFromItem(item);
        } else if (!contentAlreadyHasAssistantSourceLabel(content)) {
            prefixText = assistantSourcePrefixTextFromItem(item);
        }
        appendSegmentWithInlinePrefix(content, segment, { text: prefixText, used: false });
    }

    /**
     * Render the shared layout; history batches defer scrolling and header reconciliation until completion.
     *
     * @param {any} message ChatMessage 对象。
     */
    function appendMessage(message, destination = messagesEl, index) {
        if (!messagesEl) return;
        var empty = messagesEl.querySelector('.emptyState_07S1Yg');
        if (empty) empty.remove();

        // 历史回放期间：每出现一条 user 消息，意味着之前的 AskUserQuestion
        // 已被回答，无需补弹
        if (historyReplayMode && message && message.role === 'user') {
            notifyHistoryUserMessage();
        }

        thinkingRenderMessageId = String(message.id || '');
        var item = document.createElement('div');
        item.className = 'message_07S1Yg' + (message.role === 'user' ? ' userMessageContainer_07S1Yg' : '');
        item.dataset.id = message.id;
        item.dataset.role = message.role;
        // 把 pending 状态同步到 DOM，便于 CSS 在助手"消息流式完成"时为最后一段
        // 加上时间线结束点（见 style.css 末尾 [data-pending] 选择器）。
        if (message.role === 'assistant') {
            item.dataset.pending = message.pending ? 'true' : 'false';
            item.dataset.route = message.route || 'normal';
            if (message.modelLabel) item.dataset.modelLabel = String(message.modelLabel);
        }
        // Paged main chat addresses rows by ID. Only legacy views use the local index for truncation.
        item.dataset.index = String(index ?? messagesEl.querySelectorAll('.message_07S1Yg').length);

        // 用户消息使用气泡样式
        if (message.role === 'user') {
            var userMsg = document.createElement('div');
            userMsg.className = 'userMessage_07S1Yg';
            if (message.privateAttachmentPrompt) {
                // Private rows contain only the authored body and inert attachment labels.
                if (message.text) appendUserText(userMsg, message.text);
                else appendUserText(userMsg, '〔附件〕');
                for (const part of message.segments || []) {
                    if (part.kind === 'image' || part.kind === 'fileRef') appendSegment(userMsg, part);
                }
            } else if (message.text && !String(message.id || '').startsWith('image-result-')) {
                // 直接按原文渲染，不做 trim 过滤
                appendUserText(userMsg, String(message.text));
            } else if (message.segments) {
                for (var _s = 0; _s < message.segments.length; _s++) {
                    var seg = message.segments[_s];
                    if (seg.kind === 'text' || !seg.kind) {
                        // 原样保留每段文本内容，不做尾部空白裁剪
                        var rawText = seg.text || seg.sourceText || '';
                        appendUserText(userMsg, rawText);
                    } else {
                        appendSegment(userMsg, seg);
                    }
                }
            }
            item.appendChild(userMsg);
            // 在 user 消息下方追加"重发"操作按钮：点击后扩展端会截断该消息
            // 及其之后所有上下文，再以同样文本作为新一轮 user 消息重新发送。
            if (!String(message.id || '').startsWith('image-result-') && (!mainHistory?.active || mainHistory.canResend(message.id))) {
                item.appendChild(buildUserActionsBar(message, item, userMsg));
            }
            destination.appendChild(item);
            // 若当前发送动作正在等待 pending assistant 占位，则不要在 user 消息阶段
            // 抢先滚动；最终滚动交给 pending 动画渲染后的 assistant 分支处理。
            if (!historyReplayMode && !scrollAfterNextPendingAssistant && !mainHistory?.active) {
                // user 消息是用户刚刚发出的：无论之前在哪儿，都强制滚到底让用户
                // 立即看到自己刚发的内容（重发场景也走这条路径，因此不需要额外
                // 依赖 forceScrollToBottomOnce flag）。
                messagesEl.scrollTop = messagesEl.scrollHeight;
            }
            if (message.role === 'assistant') setChatPendingFromMessage(!!message.pending);
            return;
        }

        // Assistant 消息内容
        var content = document.createElement('div');
        content.className = 'assistantMessage_07S1Yg';
        var prefixState = { text: assistantSourcePrefixText(message), used: false };
        if (message.segments) {
            for (var _s2 = 0; _s2 < message.segments.length; _s2++) {
                var _seg = message.segments[_s2];
                appendSegmentWithInlinePrefix(content, _seg, prefixState);
            }
        }
        renderPendingIndicator(content, message);
        item.appendChild(content);
        ensureAssistantMessageContainer(item);
        var _wasAtBottomAsst = historyReplayMode ? false : isScrolledNearBottom();
        destination.appendChild(item);
        if (thinkingUi) thinkingUi.settle(content, !!message.pending && !historyReplayMode);
        if (historyReplayMode) return;
        reconcileRequestUsageHeaders();
        if (message.role === 'assistant' && message.pending && scrollAfterNextPendingAssistant) {
            scrollAfterNextPendingAssistant = false;
            messagesEl.scrollTop = messagesEl.scrollHeight;
        } else {
            scrollToBottomIfNeeded(_wasAtBottomAsst);
        }
        if (message.role === 'assistant') setChatPendingFromMessage(!!message.pending);
    }

    /**
     * 清理旧版本可能残留在消息内的等待指示器，不再创建任何占位节点。
     * 当前运行反馈由输入框边框流光和发送/停止按钮承担。
     *
     * @param {HTMLElement} content 消息内容容器。
     * @param {any} _message 兼容旧签名，未使用。
     */
    function renderPendingIndicator(content, _message) {
        const existing = content && content.querySelector ? content.querySelector('.chat-pending-indicator') : null;
        if (existing) existing.remove();
    }

    /**
     * Compare visible payload and thinking completion state to skip redundant card rebuilding.
     *
     * 只纳入会影响 DOM 的字段：工具卡片取名称/状态/入参/结果，其余类型取文本。
     * 模型响应很快时同一 segment 会被高频重投，签名相同即可跳过整卡重建。
     *
     * @param {any} segment ChatSegment 对象。
     * @returns {string} 内容签名；无法计算时返回空串。
     */
    function buildSegmentSignature(segment) {
        if (!segment) return '';
        try {
            if (segment.kind === 'tool') {
                var tool = segment.tool || {};
                return JSON.stringify([
                    'tool',
                    tool.name || '',
                    tool.status || '',
                    tool.detail || '',
                    tool.resultText || '',
                    !!tool.isError
                ]);
            }
            return JSON.stringify([segment.kind || '', segment.text || segment.sourceText || '', segment.thinking || null]);
        } catch (_sigErr) {
            return '';
        }
    }

    /**
     * 把内容签名写到刚渲染出的节点上，供下一次 patch 比对。
     *
     * @param {Element | null} node 刚追加的 DOM 节点。
     * @param {any} segment 对应的 ChatSegment。
     */
    function stampSegmentSignature(node, segment) {
        if (!(node instanceof HTMLElement) || !segment || !segment.id) return;
        var signature = buildSegmentSignature(segment);
        if (signature) node.dataset.segmentSig = signature;
    }

    /**
     * Apply incremental segments, updating grouped thinking members in place without resetting manual choices.
     * Request-specific anchors remain direct children so usage ownership and tool positions do not move.
     *
     * @param {string} id 消息 ID。
     * @param {any[]} segments 需要追加的 ChatSegment 数组。
     * @param {boolean | undefined} pending 最新 pending 状态。
     * @param {boolean | undefined} historyOnly Historical-page patches must not reset the actual running state.
     */
    function patchMessage(id, segments, pending, historyOnly) {
        if (!messagesEl) return;
        var item = messagesEl.querySelector('.message_07S1Yg[data-id="' + CSS.escape(id) + '"]');
        if (!(item instanceof HTMLElement)) {
            post({
                type: 'log',
                level: 'warn',
                message: '[chat] patch target missing id=' + id + ', segments=' + (segments?.length || 0)
            });
            return;
        }
        // Keep selected nodes alive during streaming; replay from the complete cache on deselection.
        if (chatClipboard.defer('messages', item, rerenderMessagesFromDom)) return;
        // 记录渲染前的滚动状态：只有用户已经在底部附近时才跟随。
        var wasAtBottom = mainHistory?.active ? mainHistory.following() : isScrolledNearBottom();
        // 更新 pending 状态
        if (item.dataset.role === 'assistant') {
            if (!historyOnly) setChatPendingFromMessage(!!pending);
            item.dataset.pending = pending ? 'true' : 'false';
        }
        // 获取内容容器（如果是用户消息，不更新）
        if (item.dataset.role === 'user') return;
        thinkingRenderMessageId = String(id);
        var content = ensureAssistantMessageContainer(item);
        var pendingIndicator = content.querySelector('.chat-pending-indicator');
        if (pendingIndicator) pendingIndicator.remove();
        for (var _idx = 0; _idx < (segments || []).length; _idx++) {
            var segment = segments[_idx];
            // 如果 segment 带稳定 id 且已有对应 DOM，则原地替换（典型场景：工具卡片在
            // tool_use 启动、input_json_delta 累积、tool_result 回填等时机被反复更新）
            if (segment && segment.id) {
                var existing = Array.from(content.querySelectorAll('[data-segment-id="' + CSS.escape(segment.id) + '"]')).find(function (node) {
                    return (node.dataset.outputRequestId || '') === (segment.requestId || '');
                });
                if (existing && existing.parentNode === content) {
                    // 模型响应很快时，同一 segment 会在极短时间内被反复投递。内容签名
                    // 一致说明这次 patch 没有带来任何可见变化，跳过重建避免闪烁。
                    if (thinkingUi && existing.classList.contains('thinking-disclosure__anchor') && thinkingUi.visible(segment)) {
                        thinkingUi.update(existing, segment, item.dataset.pending === 'true');
                        stampSegmentSignature(existing, segment);
                        continue;
                    }
                    var signature = buildSegmentSignature(segment);
                    if (signature && existing.dataset.segmentSig === signature) continue;
                    // 在替换前记录工具卡片的展开/折叠状态，避免状态刷新时折叠状态被重置。
                    var wasToolExpanded = existing.classList && existing.classList.contains('root_ZUQaOA')
                        && !existing.classList.contains('is-collapsed');
                    // 长文本折叠块（<details class="long-output">）同理：流式增量下每次
                    // patch 都会重建节点，不记住 open 就会在用户展开后被反复折回去。
                    var wasDetailsOpen = existing instanceof HTMLDetailsElement && existing.open;
                    var replacement = document.createElement('div');
                    replacement.style.display = 'contents';
                    var hadSourceLabel = !!(existing.querySelector && existing.querySelector('.assistantSourcePrefix_07S1Yg'));
                    appendSegmentWithPatchPrefix(item, replacement, segment, hadSourceLabel);
                    var newNode = replacement.firstChild;
                    if (newNode) {
                        if (wasToolExpanded && newNode instanceof HTMLElement && newNode.classList.contains('root_ZUQaOA')) {
                            newNode.classList.remove('is-collapsed');
                            if (newNode.ensureToolBody) newNode.ensureToolBody();
                            var sumBtn = newNode.querySelector(':scope > .toolSummary_ZUQaOA');
                            if (sumBtn) sumBtn.setAttribute('aria-expanded', 'true');
                        }
                        if (wasDetailsOpen && newNode instanceof HTMLDetailsElement) newNode.open = true;
                        if (signature && newNode instanceof HTMLElement) newNode.dataset.segmentSig = signature;
                        content.replaceChild(newNode, existing);
                        continue;
                    }
                }
            }
            appendSegmentWithPatchPrefix(item, content, segment);
            stampSegmentSignature(content.lastElementChild, segment);
        }
        if (thinkingUi) thinkingUi.settle(content, item.dataset.pending === 'true');
        renderPendingIndicator(content, {
            role: item.dataset.role || 'assistant',
            pending: pending,
            segments: Array.from(content.childNodes).filter(function (node) {
                return !(node instanceof HTMLElement && node.classList.contains('chat-pending-indicator'));
            })
        });
        reconcileRequestUsageHeaders();
        scrollToBottomIfNeeded(wasAtBottom);
    }

    /**
     * 确保 assistant 消息的所有可渲染子节点都归入 .assistantMessage_07S1Yg 容器。
     *
     * 早期实时 patch 曾把 markdown/tool 节点直接追加到 .message_07S1Yg 下，导致
     * `.assistantMessage_07S1Yg > .markdownRoot_07S1Yg` 等样式无法命中。这里在每次
     * patch 前做一次归一化，把旧结构搬回正确容器，同时避免重复创建空容器。
     *
     * @param {HTMLElement} item assistant 消息根节点。
     * @returns {HTMLElement} assistant 内容容器。
     */
    function ensureAssistantMessageContainer(item) {
        var content = item.querySelector(':scope > .assistantMessage_07S1Yg');
        if (!(content instanceof HTMLElement)) {
            content = document.createElement('div');
            content.className = 'assistantMessage_07S1Yg';
            item.insertBefore(content, item.firstChild);
        }
        var siblings = Array.from(item.childNodes);
        for (var _i = 0; _i < siblings.length; _i++) {
            var node = siblings[_i];
            if (node === content) continue;
            if (node instanceof HTMLElement && node.classList.contains('assistantMessage_07S1Yg')) {
                while (node.firstChild) content.appendChild(node.firstChild);
                node.remove();
                continue;
            }
            if (node.nodeType === Node.TEXT_NODE && !node.textContent?.trim()) {
                node.remove();
                continue;
            }
            content.appendChild(node);
        }
        return content;
    }

    /**
     * 归一化当前消息列表里的所有 assistant 消息 DOM。
     *
     * 该函数用于修复历史 DOM 或隐藏插入路径造成的结构漂移，确保每条 assistant 消息
     * 都满足：`.message_07S1Yg[data-role="assistant"] > .assistantMessage_07S1Yg > 可渲染节点`。
     */
    function normalizeAllAssistantMessages() {
        if (!messagesEl) return;
        messagesEl.querySelectorAll('.message_07S1Yg[data-role="assistant"]').forEach(function (item) {
            if (item instanceof HTMLElement) ensureAssistantMessageContainer(item);
        });
    }

    /**
     * 安装 assistant 消息 DOM 归一化观察器。
     *
     * 如果后续还有未覆盖的渲染路径把 markdown/tool 节点直接插到 `.message_07S1Yg`
     * 下面，观察器会在下一帧统一搬回 `.assistantMessage_07S1Yg`，避免新生成 DOM
     * 再出现空 assistantMessage 容器 + 外层 markdownRoot 的结构。
     */
    function installAssistantMessageNormalizer() {
        if (!messagesEl || typeof MutationObserver !== 'function') return;
        var scheduled = false;
        var observer = new MutationObserver(function () {
            if (scheduled) return;
            scheduled = true;
            requestAnimationFrame(function () {
                scheduled = false;
                normalizeAllAssistantMessages();
            });
        });
        observer.observe(messagesEl, { childList: true, subtree: true });
        normalizeAllAssistantMessages();
    }

    /**
    * 从输入框读取文本并发送 user/send 消息。
    *
    * 点击发送后会立即把输入框切到运行中状态，这样蓝色边框动画不必等到
    * 扩展宿主回传第一条 assistant pending 消息才出现；如果发送后宿主返回
    * error 或完成消息，后续 message/patch、message/error 会再关闭该状态。
     *
     * 仅发送用户已点击激活（source !== 'default'）的附件；
     * 默认显示的当前文件附件以虚线 pill 形式预览，不会真正进入 prompt，
     * 用户点击对应 pill 后才会被提升为 manual 并参与本次发送。
     */
    const desktopQueueView = document.body.matches('.sidebar-chat, .left-chat, [data-independent-queue]');
    const queuePanel = window.createChatQueuePanel?.(document.querySelector('[data-role="task-queue"]'), post, () => currentLanguage,
        () => t('stopResponse'), text => copyTextWithFallback(text, () => showToast('success', t('copySuccess'))), {
            badge: fileBadge, pickLabel: () => t('attachFile'), removeLabel: name => tf('removeAttachment', {name}),
            renderImage: appendImageSegment
        }, (...args) => taskHistoryUi?.openResult(...args));
    let pendingSidebarSend;
    let composerRevision = 0;
    let independentGeneration, receiptNotice, receiptTimer, noticeTimer, parkedDraft, previousFiles=[], restoredOriginal;
    const submissionLabels = {
        'zh-cn':['正在核对发送状态…','发送结果待核对，请勿重复发送。','重新核对','保留原稿并另写','已保存到队列','命令已写入','未发送，草稿已保留。','正在处理，请稍后核对。','查看原稿','返回新稿','请先核对原稿，再发送新消息。'],
        'zh-tw':['正在核對傳送狀態…','傳送結果待核對，請勿重複傳送。','重新核對','保留原稿並另寫','已儲存至佇列','指令已寫入','未傳送，已保留草稿。','正在處理，請稍後核對。','查看原稿','返回新稿','請先核對原稿，再傳送新訊息。'],
        en:['Checking submission…','Delivery unconfirmed. Do not resend.','Check again','Keep draft and start another','Saved to queue','Command sent','Not sent. Draft retained.','Still processing. Check again shortly.','View original','Back to new draft','Check the original before sending a new message.'],
        ja:['送信状態を確認中…','送信結果は不明です。再送しないでください。','再確認','下書きを残して新規作成','キューに保存しました','コマンド送信済み','未送信。下書きを保持しました。','処理中です。後でもう一度確認してください。','元の下書き','新しい下書きに戻る','新規送信の前に元の送信状態を確認してください。'],
        ko:['전송 확인 중…','전송 여부가 불분명합니다. 재전송하지 마세요.','다시 확인','초안 유지 후 새로 작성','대기열에 저장됨','명령 전송됨','전송되지 않아 초안을 보관했습니다.','처리 중입니다. 잠시 후 확인하세요.','원본 보기','새 초안으로','새 메시지를 보내기 전에 원본을 확인하세요.'],
        fr:['Vérification de l’envoi…','Envoi incertain. Ne renvoyez pas le message.','Revérifier','Garder le brouillon et en créer un autre','Ajouté à la file','Commande envoyée','Non envoyé. Brouillon conservé.','En cours. Revérifiez plus tard.','Voir l’original','Revenir au brouillon','Vérifiez le premier envoi avant de poursuivre.'],
        de:['Sendevorgang wird geprüft…','Versand unklar. Nicht erneut senden.','Erneut prüfen','Entwurf behalten und neu schreiben','In der Warteschlange gespeichert','Befehl gesendet','Nicht gesendet. Entwurf behalten.','In Bearbeitung. Später erneut prüfen.','Original ansehen','Zurück zum Entwurf','Vor dem Senden zuerst das Original prüfen.']
    };
    const submissionBar = document.createElement('div');
    submissionBar.className = 'requestRecoveryStatus submission-status';
    submissionBar.hidden = true;
    submissionBar.dataset.role = 'submission-status';
    if (desktopQueueView) contextPanelEl?.before(submissionBar);
    const generationForSend = () => mainHistory?.generation || independentGeneration;
    const activeFiles = () => composerState.attachments.filter(item => item.source !== 'default');
    function originalDraft(sent) {
        if (!sent || sent.value === undefined) return false;
        const files = activeFiles();
        return composerEl.value === sent.value && files.length === sent.attachments.length && files.every((item,i) => item === sent.attachments[i]);
    }
    function rememberSubmission(sent) {
        // VS Code page state holds only correlation, never text, paths or attachment data.
        try {
            const state = {...vscode.getState()};
            if (sent) state.pendingSubmission = {queueId:sent.queueId, id:sent.id, revision:sent.revision, receiptKey:sent.receiptKey, direct:sent.direct};
            else delete state.pendingSubmission;
            vscode.setState(state);
        } catch (_) { /* The live receipt can still settle the current page. */ }
    }
    function renderSubmission() {
        const words = submissionLabels[currentLanguage] || submissionLabels.en;
        const sent = pendingSidebarSend;
        const phase = sent?.phase || receiptNotice;
        submissionBar.replaceChildren();
        submissionBar.hidden = !phase && !parkedDraft;
        if (submissionBar.hidden) return;
        submissionBar.dataset.state = phase || 'parked';
        const button = (name,index,click,disabled=false) => {
            const el = document.createElement('button');el.type='button';el.dataset.submissionAction=name;
            el.textContent = words[index];el.disabled = disabled;
            if(disabled)el.title=words[10];
            el.addEventListener('click',click);submissionBar.appendChild(el);
        };
        if (phase) {
            const label = document.createElement('span');label.setAttribute('role','status');
            label.textContent = words[{checking:0,unknown:1,saved:4,written:5,rejected:6,processing:7}[phase]];
            submissionBar.appendChild(label);
        }
        if (sent && (phase==='unknown' || phase==='processing')) {
            button('check',2,()=>querySubmission(sent,true));
            button('another',3,()=>startAnother(sent),!sent.canStartNew || !!parkedDraft);
        }
        if (parkedDraft && !sent) button('original',parkedDraft.showing?9:8,swapDraft);
    }
    function mainDraft(sent,type,draft) {
        if (!mainHistory?.active || sent.view!==generationForSend()) return;
        post({type,queueId:sent.queueId,viewGeneration:sent.view,submissionId:sent.id,receiptKey:sent.receiptKey,draft});
    }
    function clearSubmission() {
        window.clearTimeout(receiptTimer);window.clearTimeout(noticeTimer);
        if(pendingSidebarSend)mainDraft(pendingSidebarSend,'composer/pendingDraft');
        pendingSidebarSend=undefined;receiptNotice=undefined;rememberSubmission();
    }
    function armCheck(sent,delay) {
        window.clearTimeout(receiptTimer);
        receiptTimer=window.setTimeout(()=>{
            if (pendingSidebarSend!==sent) return;
            if (sent.attempts<3) querySubmission(sent);
            else {sent.phase='unknown';renderSubmission();}
        },delay);
    }
    function querySubmission(sent,manual=false) {
        if (pendingSidebarSend!==sent || queuePanel?.state?.queueId!==sent.queueId || sent.view!==generationForSend()) return;
        sent.query=crypto.randomUUID();sent.phase='checking';sent.canStartNew=false;
        sent.attempts=manual?3:sent.attempts+1;
        renderSubmission();armCheck(sent,[0,10000,20000,5000][sent.attempts]);
        post({type:'queue/submissionStatus',queueId:sent.queueId,requestId:sent.query,submissionId:sent.id,
            draftRevision:sent.revision,receiptKey:sent.receiptKey,viewGeneration:generationForSend()});
    }
    function recoverSubmission(snapshot) {
        if (!desktopQueueView) return;
        if (!snapshot) {
            window.clearTimeout(receiptTimer);
            if (pendingSidebarSend) {
                pendingSidebarSend.query=undefined;pendingSidebarSend.phase='unknown';pendingSidebarSend.canStartNew=false;
            }
            renderSubmission();return;
        }
        if (pendingSidebarSend) {
            if (pendingSidebarSend.queueId!==snapshot.queueId) clearSubmission();
            else if (pendingSidebarSend.view!==generationForSend()) {
                pendingSidebarSend.view=generationForSend();pendingSidebarSend.query=undefined;
                pendingSidebarSend.canStartNew=false;
                pendingSidebarSend.generation=undefined;pendingSidebarSend.attempts=0;armCheck(pendingSidebarSend,0);
            } else if (snapshot.paused || snapshot.version!==pendingSidebarSend.freeVersion) pendingSidebarSend.canStartNew=false;
        }
        if(parkedDraft && parkedDraft.queueId!==snapshot.queueId){
            if(parkedDraft.showing && composerEl.readOnly){
                // Do not expose a read-only original as an editable draft in a different conversation.
                composerEl.value=parkedDraft.value;
                composerState.attachments=[...composerState.attachments.filter(item=>item.source==='default'),...parkedDraft.attachments];
                composerEl.readOnly=false;renderAttachments(false);autoResizeComposer();
            }
            if(contextPanelEl)contextPanelEl.inert=false;
            if(attachFileEl)attachFileEl.disabled=composerState.compacting;
            parkedDraft=undefined;
        }
        if(!pendingSidebarSend){
            let saved;
            try {saved=vscode.getState()?.pendingSubmission;}catch(_){/* optional */}
            if(saved && saved.queueId===snapshot.queueId && typeof saved.id==='string' && typeof saved.receiptKey==='string'
                && Number.isSafeInteger(saved.revision)){
                // Only the volatile draft owner can attest to an unchanged original after remount.
                const sent=pendingSidebarSend={...saved,attempts:0,view:generationForSend(),remounted:true};
                if(mainHistory)mainDraft(sent,'composer/recoverDraft');
                else if(restoredOriginal===sent.id && !composerRevision)attachOriginal(sent);
                querySubmission(sent);
            }else if(saved)rememberSubmission();
        }
        renderSubmission();
    }
    function startAnother(sent) {
        if(pendingSidebarSend!==sent || !sent.canStartNew || parkedDraft || queuePanel?.state?.queueId!==sent.queueId)return;
        const same=originalDraft(sent) || sent.remounted;
        parkedDraft={queueId:sent.queueId,value:sent.value ?? composerEl.value,attachments:sent.attachments ?? activeFiles(),showing:false};
        clearSubmission();
        if(same){composerEl.value='';composerState.attachments=composerState.attachments.filter(item=>item.source==='default');}
        composerRevision++;renderAttachments(false);autoResizeComposer();renderSubmission();syncComposerDraft();composerEl.focus();
    }
    function swapDraft() {
        if(!parkedDraft || pendingSidebarSend || parkedDraft.queueId!==queuePanel?.state?.queueId)return;
        if (!parkedDraft.showing && activeFiles().some(item=>item.path.startsWith('__pending__/'))) {
            showToast('info',t('pasteImagePending'));return;
        }
        const current={value:composerEl.value,attachments:activeFiles()};
        composerEl.value=parkedDraft.value;
        composerState.attachments=[...composerState.attachments.filter(item=>item.source==='default'),...parkedDraft.attachments];
        parkedDraft={...parkedDraft,...current,showing:!parkedDraft.showing};
        composerEl.readOnly=parkedDraft.showing;
        if(contextPanelEl)contextPanelEl.inert=parkedDraft.showing;
        if(attachFileEl)attachFileEl.disabled=parkedDraft.showing || composerState.compacting;
        composerRevision++;renderAttachments(false);autoResizeComposer();renderSubmission();composerEl.focus();
    }
    function attachOriginal(sent) {
        sent.value=composerEl.value;sent.attachments=activeFiles();
        composerRevision=sent.revision;
        sent.remounted=false;
    }
    function syncComposerDraft() {
        if (parkedDraft?.showing) return;
        const sent=pendingSidebarSend;
        const original=!!sent && composerRevision===sent.revision && originalDraft(sent);
        if(editorConversationId)post({type:'editorSession/draft',text:composerEl.value,attachments:composerState.attachments,
            queueId:queuePanel?.state?.queueId,viewGeneration:independentGeneration,originalSubmissionId:original?sent.id:undefined});
        else if(sent)mainDraft(sent,'composer/pendingDraft',{text:composerEl.value,attachments:activeFiles(),original});
    }
    /** Consume a matching receipt or read-only lookup once. No timer can approve a send. */
    function settleSidebarSend(message) {
        const sent = pendingSidebarSend;
        if(!sent || message.submissionId!==sent.id || message.queueId!==sent.queueId || message.draftRevision!==sent.revision
            || queuePanel?.state?.queueId!==sent.queueId || sent.view!==generationForSend() || message.viewGeneration!==sent.view)return;
        const lookup=message.type==='queue/submissionState';
        if(lookup ? !sent.query || message.requestId!==sent.query : message.receiptKey!==sent.receiptKey)return;
        const status=lookup?message.state:message.state==='unknown'?'unknown':message.accepted===true?message.kind:message.accepted===false?'rejected':undefined;
        if(status==='unknown' || status==='processing'){
            sent.phase=status;
            sent.freeVersion=message.version;
            sent.canStartNew=lookup && status==='unknown' && message.canStartNew===true
                && !queuePanel.state.paused && message.version===queuePanel.state.version;
            if(lookup)sent.query=undefined;
            if(lookup && (sent.canStartNew || sent.attempts===3))window.clearTimeout(receiptTimer);
            renderSubmission();return;
        }
        if(status!=='rejected' && status!==(sent.direct?'written':'saved'))return;
        clearSubmission();
        if(status==='saved' && sent.generation)mainHistory.accepted(sent.generation);
        if(status!=='rejected' && composerRevision===sent.revision && originalDraft(sent)){
            composerEl.value='';composerState.attachments=composerState.attachments.filter(item=>!sent.attachments.includes(item));
            composerRevision++;renderAttachments(false);autoResizeComposer();syncComposerDraft();
        }
        if(lookup || sent.phase){
            receiptNotice=status;
            noticeTimer=window.setTimeout(()=>{receiptNotice=undefined;renderSubmission();},3000);
        }
        renderSubmission();updateComposerAction();
    }
    /** Submit the current composer once; the sidebar keeps the original input until the host replies. */
    function sendComposerText() {
        if (!(composerEl instanceof HTMLTextAreaElement) || composerEl.readOnly || mainHistory?.readOnly || composerState.compacting || pendingSidebarSend || (!desktopQueueView && composerState.chatRunning)) return;
        const text = composerEl.value.trim();
        const activeItems = activeFiles();
        if (activeItems.some(item => item.path.startsWith('__pending__/'))) {
            showToast('info', t('pasteImagePending'));
            return;
        }
        const attachments = activeItems.map(({path,name,startLine,endLine,startColumn,endColumn,selectedText}) =>
            ({path,name,startLine,endLine,startColumn,endColumn,selectedText}));
        if (!text && attachments.length === 0) return;
        if (desktopQueueView) {
            const q = queuePanel?.state;
            if (!q) { post({type:'queue/read'}); showToast('info','本地队列尚未就绪，草稿已保留。'); return; }
            // Same command grammar as requiresDirectQueueSend; absolute file paths are ordinary text.
            const sent = pendingSidebarSend = { id:crypto.randomUUID(), queueId:q.queueId, receiptKey:crypto.randomUUID(),
                value:composerEl.value, revision:composerRevision, attachments:activeItems, attempts:0,
                direct:/^\s*\/[a-z0-9_-]+(?::[a-z0-9_-]+)*(?=\s|$)/i.test(text),
                view:generationForSend(), generation:mainHistory?.generation };
            window.clearTimeout(noticeTimer);receiptNotice=undefined;
            rememberSubmission(sent);syncComposerDraft();armCheck(sent,5000);renderSubmission();updateComposerAction();
            post({type:'queue/submit',queueId:sent.queueId,submissionId:sent.id,draftRevision:sent.revision,
                receiptKey:sent.receiptKey,viewGeneration:sent.view,text,attachments});
            return;
        }
        scrollAfterNextPendingAssistant = true;
        setChatRunning(true);
        post({ type: 'user/send', text, attachments });
        composerEl.value = '';
        composerState.attachments = [];
        renderAttachments();
        autoResizeComposer();
    }

    /** Queue-enabled chats always submit; legacy views retain their original stop button. */
    function handleComposerAction() {
        if (!desktopQueueView && composerState.chatRunning) {
            post({ type: 'user/cancel' });
            return;
        }
        sendComposerText();
    }

    /** Main-only display adapter. It owns no CLI, task-flow, queue or conversation state. */
    function createMainHistory() {
        const PAGE = 100, CAP = 500;
        const labels = {
            'zh-cn': ['聊天记录', '加载较新消息', '回到最新', '有新消息', '加载中…', '加载失败', '重试', '无法衔接历史，请从会话列表重新加载。'],
            'zh-tw': ['聊天記錄', '載入較新訊息', '回到最新', '有新訊息', '載入中…', '載入失敗', '重試', '無法銜接記錄，請從會話清單重新載入。'],
            en: ['Chat history', 'Load newer messages', 'Back to latest', 'New messages', 'Loading…', 'Could not load messages', 'Retry', 'History changed. Reload it from the conversation list.'],
            ja: ['チャット履歴', '新しいメッセージ', '最新に戻る', '新着あり', '読み込み中…', '読み込めませんでした', '再試行', '会話一覧から履歴を再読み込みしてください。'],
            ko: ['채팅 기록', '다음 메시지', '최신으로', '새 메시지', '불러오는 중…', '불러오기 실패', '다시 시도', '대화 목록에서 기록을 다시 불러오세요.'],
            fr: ['Historique', 'Messages suivants', 'Derniers messages', 'Nouveaux messages', 'Chargement…', 'Échec du chargement', 'Réessayer', 'Rechargez l’historique depuis la liste des conversations.'],
            de: ['Chatverlauf', 'Neuere Nachrichten', 'Zu den neuesten', 'Neue Nachrichten', 'Laden…', 'Laden fehlgeschlagen', 'Erneut versuchen', 'Verlauf über die Unterhaltungsliste neu laden.']
        };
        const archiveLabels={
            'zh-cn':['暂时无法与当前消息对齐，已保留当前对话。','查看原生历史','原生历史（只读）','返回实时会话'],
            'zh-tw':['暫時無法與目前訊息對齊，已保留目前對話。','查看原生記錄','原生記錄（唯讀）','返回即時對話'],
            en:['Could not match the history. Your current chat is intact.','View native history','Native history (read only)','Return to live chat'],
            ja:['履歴と照合できません。現在の会話は保持されています。','元の履歴を表示','元の履歴（読み取り専用）','現在の会話に戻る'],
            ko:['기록을 일치시킬 수 없습니다. 현재 대화는 유지됩니다.','원본 기록 보기','원본 기록 (읽기 전용)','현재 대화로 돌아가기'],
            fr:['Impossible de relier cet historique. La conversation en cours est conservée.','Voir l’historique natif','Historique natif (lecture seule)','Revenir à la conversation'],
            de:['Der Verlauf lässt sich nicht zuordnen. Der aktuelle Chat bleibt erhalten.','Originalverlauf anzeigen','Originalverlauf (schreibgeschützt)','Zurück zum aktuellen Chat']
        };
        const boundaryLabels = {
            'zh-cn':'请先移到要加载的一端，或回到最新。', 'zh-tw':'請先移到要載入的一端，或回到最新。',
            en:'Scroll to the edge you want to load, or go back to latest.',
            ja:'読み込みたい端までスクロールするか、最新に戻ってください。', ko:'불러올 쪽 끝으로 스크롤하거나 최신으로 돌아가세요.',
            fr:'Faites défiler jusqu’au bord à charger ou revenez aux derniers messages.',
            de:'Zum gewünschten Rand scrollen oder zu den neuesten Nachrichten zurückkehren.'
        };
        let state, pending, timeout, retry, queuedLatest = false, unread = false;
        let restoreExpected = false, blocked = false, catchingUp = false;
        let previousTop = 0, anchored, pinned = false, layoutFrame = 0, feedbackFrame = 0;
        let sequence = 0, reported, disposed = false;
        // A late microbatch must not replay a segment already present in a page.
        // Keep only per-row numbers, and let eviction release them with the cache.
        let patchRevisions = new WeakMap();
        let appliedContent = 0, appliedTodo = 0, readThrough = 0, unreadThrough = 0;
        let readFrame = 0, reportedContent = 0;
        function syncNativeTodo(snapshot) {
            if (!snapshot || !Number.isSafeInteger(snapshot.revision) || snapshot.revision <= appliedTodo || !Array.isArray(snapshot.items)) return;
            appliedTodo = snapshot.revision;
            updateClaudeTodoStatus(snapshot.items);
        }
        function resetContent(next) {
            // First CLI binding can reuse cached rows, but the new history starts its own revision sequence.
            patchRevisions = new WeakMap();
            appliedContent = appliedTodo = readThrough = unreadThrough = reportedContent = 0;
            cancelAnimationFrame(readFrame); readFrame = 0;
            if (next.nativeTodo) syncNativeTodo(next.nativeTodo);
            else if (next.readRevision !== undefined) updateClaudeTodoStatus([]);
        }
        const sizes = new ResizeObserver(layoutChanged);
        let resend = new Set();
        const nav = document.createElement('nav');
        nav.className = 'editor-history-nav main-history-nav';
        nav.dataset.role = 'main-history';
        nav.hidden = true;
        const status = document.createElement('span');
        status.setAttribute('role', 'status');
        status.setAttribute('aria-atomic', 'true');
        const controls = {};
        for (const action of ['older', 'newer', 'retry', 'native', 'latest']) {
            const button = document.createElement('button');
            button.type = 'button';
            button.dataset.action = 'mainHistory/' + action;
            button.addEventListener('click', () => request(action === 'retry' ? retry : action));
            if (action === 'retry') nav.append(status);
            nav.append(button);
            controls[action] = button;
        }

        function render() {
            if (!state) return;
            const [name, newer, latest, fresh, loading, failure, again, changed] = labels[currentLanguage] || labels.en;
            nav.setAttribute('aria-label', name);
            nav.setAttribute('aria-busy', String(!!pending));
            const [unaligned, native, readOnly, back]=archiveLabels[currentLanguage] || archiveLabels.en;
            const openingArchive=pending?.direction==='native';
            if (composerEl.hasAttribute('data-native-history')!==!!(state.readOnly || openingArchive)) {
                composerEl.toggleAttribute('data-native-history',!!(state.readOnly || openingArchive));
                updateComposerAction();
            }
            const notice = blocked ? (boundaryLabels[currentLanguage] || boundaryLabels.en) : retry ? failure : state.readOnly ? readOnly : state.native ? unaligned : state.reload ? changed : '';
            if (status.textContent !== notice) status.textContent = notice;
            const unseen = (state.readRevision === undefined ? !!state.unseen : unreadThrough > readThrough) || unread;
            const names = { older: t('historyEarlier'), newer, native, latest: state.readOnly ? back : unseen ? fresh + ' · ' + latest : latest, retry: again };
            const enabled = { older: state.older, newer: state.newer, native:state.native, latest: state.readOnly || state.newer || unseen || blocked || !atBottom(), retry };
            const focused = document.activeElement;
            controls.latest.dataset.unseen = String(unseen);
            for (const [action, button] of Object.entries(controls)) {
                const busy = pending?.direction === action;
                const text = busy ? loading : names[action];
                if (button.textContent !== text) button.textContent = text;
                button.hidden = !busy && (!enabled[action] || action === retry);
                button.setAttribute('aria-disabled', String(!!pending));
            }
            nav.hidden = !notice && Object.values(controls).every(b => b.hidden);
            if (focused?.parentNode === nav && focused.hidden) {
                (Object.values(controls).find(b => !b.hidden) || messagesEl).focus({ preventScroll: true });
            }
        }

        const nodes = () => Array.from(messagesEl.querySelectorAll(':scope > .message_07S1Yg[data-id]'));
        const current = m => !!state && m?.generation === state.generation;
        const atBottom = () => messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight <= 1;
        const selected = () => {
            const selection = getSelection();
            return !!selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(messagesEl);
        };
        const following = () => !state?.readOnly && (!state?.newer || catchingUp) && !activeResendEditor && !selected() && atBottom();
        // Pixel offsets never leave this renderer. A single local sequence covers both
        // explicit acknowledgements and coalesced changes of reading intent.
        function scheduleRead() {
            if (readFrame || disposed || appliedContent <= reportedContent) return;
            const generation = state?.generation, revision = state?.revision;
            readFrame = requestAnimationFrame(() => {
                readFrame = 0;
                if (state?.generation !== generation || state?.revision !== revision) { scheduleRead(); return; }
                if (!pending && !retry && !state?.newer && following()) report(true,undefined,true);
            });
        }
        function report(force = false, rejectedRevision, painted = false) {
            if (disposed || !Number.isSafeInteger(state?.revision) || state.readOnly) return;
            const follow = !pending && following();
            if (follow && !painted && !state.newer && rejectedRevision === undefined) scheduleRead();
            if (!force && reported === follow) return;
            reported = follow;
            if (painted) reportedContent = appliedContent;
            const anchorId = capture()?.id || renderedMessagesCache.at(-1)?.id;
            post({type:'mainHistory/viewport',generation:state.generation,revision:state.revision,
                sequence:++sequence, following:follow, ...(anchorId ? {anchorId} : {}),
                ...(painted ? {contentRevision:appliedContent} : {}),
                ...(rejectedRevision !== undefined ? {rejectedRevision} : {})});
        }
        function scheduleFeedback() {
            if (feedbackFrame || disposed) return;
            feedbackFrame = requestAnimationFrame(() => { feedbackFrame = 0; report(); });
        }
        function update(next) {
            if (toastEl?.dataset.viewGeneration && toastEl.dataset.viewGeneration !== next.generation) hideChatToast();
            if (!current(next)) resetContent(next);
            // State-only notifications can arrive after a newer page. They never
            // certify a payload as rendered, or roll either watermark backwards.
            readThrough = Math.max(readThrough, next.readRevision || 0);
            unreadThrough = Math.max(unreadThrough, next.unreadRevision || 0);
            state = next;
            resend = new Set(next.resendIds || []);
            if (activeResendEditor && !resend.has(activeResendEditor.item.dataset.id)) {
                // Losing live ownership disables submission, not editing/copying the draft.
                activeResendEditor.sendBtn.disabled = true;
            }
            messagesEl.querySelectorAll('.userMessageActions_07S1Yg').forEach(actions => {
                if (resend.has(actions.parentElement.dataset.id)) return;
                // Preserve the height of retired controls: removing 80 bars at the tail
                // can otherwise clamp scrollTop even with a perfectly valid anchor.
                const spacer = document.createElement('div');
                spacer.style.height = (actions.getBoundingClientRect().height + parseFloat(getComputedStyle(actions).marginTop || 0)) + 'px';
                spacer.setAttribute('aria-hidden','true');
                actions.replaceWith(spacer);
            });
        }

        // Keep the first visible ID and its signed offset, including a partially clipped long message.
        function capture() {
            const top = messagesEl.getBoundingClientRect().top;
            const rows = nodes();
            let lo = 0, hi = rows.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (rows[mid].getBoundingClientRect().bottom <= top) lo = mid + 1;
                else hi = mid;
            }
            const row = rows[lo];
            return row && { id: row.dataset.id, offset: row.getBoundingClientRect().top - top };
        }
        function restore(anchor) {
            if (!anchor) return;
            const row = messagesEl.querySelector('.message_07S1Yg[data-id="' + CSS.escape(anchor.id) + '"]');
            if (!row) return;
            const offset = row.getBoundingClientRect().top - messagesEl.getBoundingClientRect().top;
            messagesEl.scrollTop += offset - anchor.offset;
            previousTop = messagesEl.scrollTop;
            pinned = false;
            anchored = anchor;
        }
        function cancelFollow() {
            pinned = catchingUp = false;
            anchored = undefined;
            cancelAnimationFrame(layoutFrame); layoutFrame = 0;
        }
        function observeRows() {
            sizes.disconnect();
            if (disposed) return;
            sizes.observe(messagesEl);
            for (const row of nodes()) sizes.observe(row, {box:'border-box'});
        }
        function pin() {
            messagesEl.scrollTop = messagesEl.scrollHeight;
            previousTop = messagesEl.scrollTop;
            pinned = true;
        }
        function layoutChanged() {
            if (disposed || !state || layoutFrame || (!pinned && !anchored)) return;
            layoutFrame = requestAnimationFrame(() => {
                layoutFrame = 0;
                // User scroll can precede its DOM event. Never repair across that intent.
                if (Math.abs(messagesEl.scrollTop - previousTop) > 0.5) return;
                if (anchored) restore(anchored);
                else if (pinned && !activeResendEditor && !selected() && !state.readOnly) pin();
                report();
            });
        }
        function settleBottom(more = false) {
            cancelFollow();
            catchingUp = more;
            pin(); render(); pin();
            layoutChanged();
        }
        function stopRequest() {
            clearTimeout(timeout);
            pending = undefined;
        }
        function request(direction) {
            if (activeResendEditor?.requestId || !state || !direction || pending || (direction !== 'latest' && !state[direction])) return;
            if (direction==='native' && (pendingSidebarSend || activeResendEditor)) return;
            restoreExpected = blocked = false;
            cancelFollow();
            retry = undefined;
            const requestId = crypto.randomUUID();
            pending = { requestId, direction };
            report(true);
            render();
            timeout = setTimeout(() => {
                if (pending?.requestId !== requestId) return;
                stopRequest();
                // A lost reply might already have consumed the page handle. Resync instead of replaying it.
                retry = 'latest'; render();
                if (queuedLatest) { queuedLatest = false; request('latest'); }
            }, 30000);
            post({ type: 'mainHistory/' + direction, generation: state.generation, requestId,
                ...(direction === 'latest' ? {} : { pageId: state[direction] }) });
        }

        function scroll() {
            if (!state) return;
            const top = messagesEl.scrollTop;
            if (Math.abs(top - previousTop) < 0.5) return;
            cancelFollow();
            const up = top < previousTop;
            previousTop = top;
            blocked = false;
            if (following()) unread = false;
            render();
            if (following()) pinned = true;
            else anchored = capture();
            scheduleFeedback();
            if (pending || retry || state.readOnly || selected() || activeResendEditor) return;
            if (up && top <= 90) request('older');
            if (!up && isScrolledNearBottom()) request('newer');
        }
        messagesEl.addEventListener('scroll', scroll, { passive: true });
        messagesEl.addEventListener('wheel', event => {
            if (!state || event.ctrlKey || !event.deltaY) return;
            cancelFollow();
            if (pending || retry || state.readOnly || selected() || activeResendEditor || event.target.closest('pre,textarea,.toolContent_ZUQaOA')) return;
            if (event.deltaY < 0 && messagesEl.scrollTop <= 1) request('older');
            if (event.deltaY > 0 && isScrolledNearBottom()) request('newer');
        }, { passive: true });
        for (const type of ['pointerdown', 'keydown', 'touchstart']) messagesEl.addEventListener(type, cancelFollow, { passive: true });
        document.addEventListener('selectionchange', scheduleFeedback);
        messagesEl.addEventListener('load', layoutChanged, true);
        document.fonts?.addEventListener('loadingdone', layoutChanged);
        // Don't let focusing a paging button discard a multi-row selection before preflight.
        nav.addEventListener('mousedown', e => { if (selected() && e.target !== controls.latest) e.preventDefault(); });
        function dispose() {
            disposed = true;
            cancelFollow(); stopRequest(); sizes.disconnect();
            cancelAnimationFrame(feedbackFrame); cancelAnimationFrame(readFrame);
            document.removeEventListener('selectionchange', scheduleFeedback);
            document.fonts?.removeEventListener('loadingdone', layoutChanged);
            messagesEl.removeEventListener('load', layoutChanged, true);
            chatClipboard.reset();
        }

        // Compaction notices are transient UI, not ChatMessages. Attach them only to the
        // live edge and retire them with their owner instead of counting them as history.
        function notice(card) {
            const bottom = following();
            if (!state.newer && !state.readOnly) {
                card.classList.remove('message_07S1Yg');
                card.dataset.afterMessage = renderedMessagesCache.at(-1)?.id || '';
                messagesEl.append(card);
            }
            if (bottom) settleBottom();
            else { unread = true; render(); }
        }

        /** Remove both copies before mounting anything. Detached controls retain no global listeners. */
        function remove(ids) {
            if (!ids.size) return;
            if (activeResendEditor && ids.has(activeResendEditor.item.dataset.id)) closeActiveResendEditor();
            for (const node of nodes()) if (ids.has(node.dataset.id)) {
                sizes.unobserve(node);
                node.remove();
            }
            for (const card of messagesEl.querySelectorAll(':scope > [data-after-message]')) {
                if (!card.dataset.afterMessage || ids.has(card.dataset.afterMessage)) card.remove();
            }
            renderedMessagesCache = renderedMessagesCache.filter(row => !ids.has(row.id));
            const retained = new Set();
            for (const row of renderedMessagesCache) for (const segment of row.segments || []) {
                if (segment.requestId) retained.add(segment.requestId);
            }
            for (const id of requestUsageCache.keys()) if (!retained.has(id)) requestUsageCache.delete(id);
        }
        function replaceRows() {
            closeActiveResendEditor();
            chatClipboard.reset();
            messagesEl.replaceChildren();
            requestUsageCache.clear();
            renderedMessagesCache = [];
        }
        // Refuse the entire offer before touching either copy of the list. In
        // particular a delayed viewport report is never authority to evict a node.
        function safeChange(message, rows, prepend, automatic, anchor) {
            const {baseRevision, nextRevision, dropIds = []} = message;
            if (nextRevision !== undefined && (baseRevision !== state.revision || nextRevision !== message.mainHistory.revision
                || !Number.isSafeInteger(nextRevision) || nextRevision <= baseRevision)) return false;
            if (automatic && (pending || !following())) return false;
            const cached = renderedMessagesCache, overflow = Math.max(0, cached.length + rows.length - CAP);
            if (rows.length > PAGE || dropIds.length !== overflow ||
                dropIds.some((id,i) => id !== cached[(prepend ? cached.length - overflow : 0) + i]?.id)) return false;
            const ids = new Set(cached.map(m => m.id));
            for (const row of rows) {
                if (!row?.id || ids.has(row.id)) return false;
                ids.add(row.id);
            }
            if (!overflow) return true;
            if (!anchor || dropIds.includes(anchor.id) || dropIds.includes(activeResendEditor?.item.dataset.id)) return false;
            const selection = getSelection(), list = nodes();
            const victims = prepend ? list.slice(-overflow) : list.slice(0, overflow);
            for (let i=0; i<(selection?.rangeCount || 0); i++) {
                const range = selection.getRangeAt(i);
                if (!range.collapsed && victims.some(row => range.intersectsNode(row))) return false;
            }
            // Even when the anchor survives, removing the visible bottom edge
            // would clamp scrollTop and silently displace the reader.
            const box = messagesEl.getBoundingClientRect();
            return !prepend || victims[0].getBoundingClientRect().top >= box.bottom;
        }
        function refuse(message, manual) {
            const anchor = capture();
            cancelFollow();
            if (manual) blocked = true;
            else unread = true;
            render(); restore(anchor);
            report(true, message.nextRevision);
        }

        function insert(rows, prepend, dropIds) {
            const dropped = new Set(dropIds || []);
            const ids = renderedMessagesCache.map(row => row.id).filter(id => !dropped.has(id));
            const known = new Set(ids);
            const added = rows.filter(row => {
                if (!row?.id || known.has(row.id)) return false;
                known.add(row.id); return true;
            });
            const overflow = ids.length + added.length - CAP;
            if (overflow > 0) for (const id of (prepend ? ids.slice(-overflow) : ids.slice(0, overflow))) dropped.add(id);
            remove(dropped);
            const fragment = document.createDocumentFragment();
            historyReplayMode = true;
            try {
                added.forEach((row, i) => appendMessage(row, fragment, i));
                const cached = cloneMessagesForCache(added);
                if (prepend) { renderedMessagesCache.unshift(...cached); messagesEl.prepend(fragment); }
                else { renderedMessagesCache.push(...cached); messagesEl.append(fragment); }
            } finally { finalizeHistoryReplayAskUser(); }
            if (!renderedMessagesCache.length) renderEmptyState();
            nodes().forEach((node, i) => { if (node.dataset.index !== String(i)) node.dataset.index = String(i); });
            observeRows();
            syncSessionInitSignatureFromDom();
        }

        function initialize(message) {
            if (!message.mainHistory?.generation) return false;
            if (!message.replace && current(message.mainHistory)) return true;
            cancelFollow(); stopRequest();
            sequence = 0; reported = undefined; blocked = false;
            const generation = message.mainHistory.generation;
            queueMicrotask(() => {
                if (!disposed && state?.generation === generation) { observeRows(); report(true); }
            });
            retry = undefined; queuedLatest = unread = false;
            if (!nav.isConnected) messagesEl.before(nav);
            messagesEl.dataset.paged = 'true';
            messagesEl.tabIndex = 0;
            update(message.mainHistory);
            render();
            message.messages = (message.messages || []).slice(-PAGE);
            // Only a short first screen can receive an unsolicited cache prefix. The host
            // withholds the older cursor during that read; navigation retires the prefix.
            restoreExpected = message.messages.length > 0 && message.messages.length < PAGE && !state.older;
            // Full initialization still owns CLI and current todo state, not the page response path.
            if (message.replace || buildSessionInitSignature(message.messages) !== lastSessionInitSignature) {
                closeActiveResendEditor(); requestUsageCache.clear();
                message.replace = true;
            }
            return false;
        }

        function page(message) {
            const { direction, mainHistory: next } = message;
            if (!current(message) || !current(next)) return;
            const restoring = direction === 'restore', automatic = direction === 'follow';
            if (message.nextRevision <= state.revision || (automatic && message.error && next.revision !== state.revision)) return;
            if (restoring) {
                if (!restoreExpected || pending || message.requestId) {
                    if (message.baseRevision === state.revision) report(true, message.nextRevision);
                    return;
                }
                restoreExpected = false;
            } else if (!automatic && (!pending || pending.requestId !== message.requestId || pending.direction !== direction)) return;
            if (!automatic) stopRequest();
            const latest = direction === 'latest';
            const bottom = restoring && following();
            const anchor = capture();
            const separate = !!next.readOnly, prepend = restoring || direction === 'older';
            if (!message.error && !latest && !separate && !safeChange(message, message.messages || [], prepend, automatic, anchor)) {
                if (message.nextRevision > state.revision) refuse(message, !automatic);
                if (queuedLatest) { queuedLatest = false; request('latest'); }
                return;
            }
            cancelFollow();
            update(next);
            if (message.error) {
                retry = message.error === 'retry' ? (automatic ? 'newer' : restoring ? 'older' : direction) : undefined;
                render(); restore(anchor);
            } else {
                retry = undefined;
                if (latest || separate) { unread = false; replaceRows(); }
                const rows = message.messages || [];
                insert(prepend || latest || separate ? rows.slice(-PAGE) : rows.slice(0, PAGE), prepend, message.dropIds);
                if (!separate && !prepend && !next.newer) {
                    appliedContent = Math.max(appliedContent, next.contentRevision || 0);
                    // Delayed patches already represented in a full row must not append
                    // a second anonymous segment or roll back a newer tool result.
                    if (next.contentRevision) {
                        const addedIds = new Set(rows.map(row => row.id));
                        for (const row of renderedMessagesCache) if (addedIds.has(row.id)) patchRevisions.set(row, next.contentRevision);
                    }
                    if (next.nativeTodo) syncNativeTodo(next.nativeTodo);
                    else if (next.readRevision === undefined) syncClaudeTodoFromMessages(rows, true);
                }
                if (separate) {
                    render();
                    messagesEl.scrollTop=direction==='newer'?0:messagesEl.scrollHeight;
                    previousTop=messagesEl.scrollTop;
                } else if (bottom || latest || automatic) settleBottom(automatic && !!next.newer);
                else { render(); restore(anchor); }
            }
            report(true);
            if (queuedLatest) { queuedLatest = false; request('latest'); }
        }

        function append(message) {
            if (!current(message.mainHistory) || !message.message?.id) return;
            if (message.nextRevision <= state.revision) return;
            if (!safeChange(message, [message.message], false, true, capture())) {
                refuse(message, false); return;
            }
            update(message.mainHistory);
            remove(new Set(message.dropIds || []));
            cacheAppendedMessage(message.message);
            appendMessage(message.message);
            appliedContent = Math.max(appliedContent, message.mainHistory.contentRevision || 0);
            syncNativeTodo(message.mainHistory.nativeTodo);
            const added = messagesEl.lastElementChild;
            if (added?.dataset.id === message.message.id) sizes.observe(added, {box:'border-box'});
            syncSessionInitSignatureFromDom();
            settleBottom(); report(true);
        }

        function truncate(message) {
            if (!current(message) || !message.mainHistory?.generation) return;
            if (message.resendRequestId && activeResendEditor?.requestId &&
                (message.resendRequestId !== activeResendEditor.requestId || message.fromId !== activeResendEditor.item.dataset.id)) return;
            stopRequest(); cancelFollow();
            restoreExpected = false;
            retry = undefined; queuedLatest = unread = false;
            update(message.mainHistory);
            if (Array.isArray(message.replacement)) {
                replaceRows(); insert(message.replacement.slice(-PAGE), false);
            } else {
                const cut = renderedMessagesCache.findIndex(row => row.id === message.fromId);
                if (cut < 0) { request('latest'); return; }
                insert([], false, renderedMessagesCache.slice(cut).map(row => row.id));
            }
            blocked = false; sequence = 0; reported = undefined;
            settleBottom(); report(true);
        }
        return {
            dispose, observeRows, scheduleFeedback,
            get active() { return !!state; }, get generation() { return state?.generation; },
            get tracksContent() { return state?.readRevision !== undefined; },
            get readOnly() { return !!state?.readOnly || pending?.direction==='native'; },
            canResend: id => resend.has(id), following, settleBottom, render, capture, restore, notice,
            accepted(generation) {
                if (!state || generation !== state.generation) return;
                if (pending) queuedLatest = pending.direction !== 'latest';
                else request('latest');
            },
            handle(message) {
                if (message.type==='message/patch' && state?.readOnly) return true;
                if (message.type==='message/append' && state?.readOnly) return true;
                if (message.type === 'session/init') return initialize(message);
                if (!state) return false;
                if (message.type === 'mainHistory/page') {
                    page(message);
                } else if (message.type === 'mainHistory/state' || message.type === 'messages/dropHead') {
                    if (!current(message.mainHistory) || message.mainHistory.revision !== state.revision) return true;
                    const bottom = following() && !message.mainHistory.newer;
                    const anchor = !bottom && capture();
                    update(message.mainHistory);
                    render();
                    if (bottom) pin(); else restore(anchor);
                    scheduleFeedback();
                } else if (message.type === 'messages/truncate') {
                    truncate(message);
                } else if (message.type === 'message/append') {
                    append(message);
                } else if (message.type === 'message/patch') {
                    if (!current(message)) return true;
                    const row = renderedMessagesCache.find(row => row.id === message.id);
                    const revision = message.contentRevision;
                    if (!row || (revision && revision <= (patchRevisions.get(row) || 0))) return true;
                    const anchor = !following() && capture();
                    cachePatchedMessage(message.id, message.segments || [], message.pending);
                    patchMessage(message.id, message.segments || [], message.pending, message.historyOnly);
                    if (revision) {
                        patchRevisions.set(row, revision);
                        if (!state.newer) {
                            appliedContent = Math.max(appliedContent, revision);
                            syncNativeTodo(message.nativeTodo);
                        }
                    }
                    if (anchor) {
                        // A scroll can beat the host's viewport feedback. A local hint
                        // is not a host watermark: it must also clear on returning to the edge.
                        if (revision && revision > readThrough || (state.readRevision === undefined && message.pending)) unread = true;
                        render();
                        restore(anchor);
                    } else if (revision) {
                        pin();
                        scheduleRead();
                    }
                } else return false;
                return true;
            }
        };
    }
    const mainHistory = document.body.classList.contains('sidebar-chat') && messagesEl ? createMainHistory() : null;

    /** Render bounded-history navigation for independent chats without changing execution or draft state. */
    function updateEditorHistory(state) {
        var bar = document.querySelector('[data-role="editor-history"]');
        if (!bar && messagesEl) {
            bar = document.createElement('nav');
            bar.dataset.role = 'editor-history';
            bar.className = 'editor-history-nav';
            [['historyEarlier', 'editorHistory/older'], ['historyLatest', 'editorHistory/latest']].forEach(function (entry) {
                var button = document.createElement('button');
                button.type = 'button'; button.dataset.i18n = entry[0]; button.dataset.action = entry[1];
                button.textContent = t(entry[0]);
                button.addEventListener('click', function () { post({ type: entry[1] }); });
                bar.appendChild(button);
            });
            messagesEl.parentNode.insertBefore(bar, messagesEl);
        }
        if (!bar) return;
        bar.hidden = !state.older && !state.latest;
        bar.querySelector('[data-action="editorHistory/older"]').disabled = !state.older;
        bar.querySelector('[data-action="editorHistory/latest"]').disabled = !state.latest;
    }

    /**
     * 处理扩展宿主发来的消息。
     *
     * 协议解包说明：
     * 出于与参考项目（React 前端）协议对齐的需要，宿主 `ChatViewHost.postMessage`
     * 会把真实消息包装为 `{ type: 'from-extension', message: <real> }` 后再投递。
     * 本前端虽然是 vanilla JS，但消息通道沿用了同一份契约，因此入口处需要先
     * 解包出真实消息，再走 switch 分发；同时保留对未包装消息（旧路径或调试
     * 注入）的兼容。
     *
     * @param {MessageEvent} event 浏览器 message 事件。
     */
    var recoveryViewState = null;
    var recoveryViewTimer = null;
    var recoveryTranslations = {
        'en': ['CLI retrying', 'Automatic recovery in', 'Recovering', 'Automatic recovery exhausted', 'Manual retry required', 'Retry', 's'],
        'zh-cn': ['CLI 正在重试', '自动恢复倒计时', '正在恢复', '自动恢复次数已用完', '需要手动重试', '重试', '秒'],
        'zh-tw': ['CLI 正在重試', '自動恢復倒數', '正在恢復', '自動恢復次數已用完', '需要手動重試', '重試', '秒'],
        'ja': ['CLI 再試行中', '自動復旧まで', '復旧中', '自動復旧の上限に到達', '手動再試行が必要', '再試行', '秒'],
        'ko': ['CLI 재시도 중', '자동 복구까지', '복구 중', '자동 복구 횟수 소진', '수동 재시도 필요', '재시도', '초'],
        'fr': ['CLI en réessai', 'Rétablissement dans', 'Rétablissement', 'Réessais automatiques épuisés', 'Réessai manuel requis', 'Réessayer', 's'],
        'de': ['CLI versucht erneut', 'Wiederherstellung in', 'Wiederherstellung läuft', 'Automatische Versuche aufgebraucht', 'Manueller Versuch erforderlich', 'Erneut versuchen', 's']
    };

    /** 格式化倒计时只负责显示，绝不触发请求。 */
    function formatRecoveryStatus(state, language, now) {
        var words = recoveryTranslations[language] || recoveryTranslations.en;
        if (!state) return '';
        var attempt = Math.min(5, state.attemptsUsed + (state.state === 'waiting_recovery' ? 1 : 0));
        var suffix = ' (' + attempt + '/5)';
        if (state.state === 'native_retry') return words[0];
        if (state.state === 'waiting_recovery') return words[1] + ' ' + Math.max(0, Math.ceil(((state.nextRetryAt || now) - now) / 1000)) + ' ' + words[6] + suffix;
        if (state.state === 'recovering') return words[2] + suffix;
        if (state.state === 'exhausted') return words[3] + suffix;
        if (state.state === 'non_retryable') return words[4];
        return '';
    }

    /** 原地更新独立状态行，不改变消息历史或滚动位置。 */
    function renderRequestRecoveryStatus() {
        var node = document.getElementById('requestRecoveryStatus');
        var text = formatRecoveryStatus(recoveryViewState, currentLanguage, Date.now());
        if (!text) { if (node) node.remove(); return; }
        if (!node) {
            node = document.createElement('div');
            node.id = 'requestRecoveryStatus';
            node.className = 'requestRecoveryStatus';
            node.setAttribute('role', 'status');
            if (messagesEl && messagesEl.parentNode) messagesEl.parentNode.insertBefore(node, messagesEl.nextSibling);
        }
        node.textContent = text;
        if (['exhausted', 'non_retryable'].includes(recoveryViewState.state)) {
            var button = document.createElement('button');
            button.textContent = (recoveryTranslations[currentLanguage] || recoveryTranslations.en)[5];
            var state = recoveryViewState;
            button.addEventListener('click', function () {
                button.disabled = true;
                post({ type: 'request/retry', identity: { generation: state.generation, turnId: state.turnId, sessionId: state.sessionId, cliInstanceId: state.cliInstanceId, cycle: state.cycle } });
            });
            node.appendChild(button);
        }
    }

    /** 仅宿主实时状态可以创建显示计时器，历史消息不参与恢复。 */
    function updateRequestRecoveryStatus(state) {
        if (recoveryViewTimer) clearInterval(recoveryViewTimer);
        recoveryViewTimer = null;
        recoveryViewState = state;
        renderRequestRecoveryStatus();
        if (state && state.state === 'waiting_recovery') recoveryViewTimer = setInterval(renderRequestRecoveryStatus, 1000);
    }

    /** Paint the public header only after the image loads; an invalid or absent link is not interactive. */
    function renderTopAd(ad) {
        const slot = document.querySelector('[data-top-ad]');
        if (!slot || !ad || typeof ad.image !== 'string') return;
        let src;
        try { src = new URL(ad.image); } catch { return; }
        if (src.origin !== 'https://www.zhineng.dev' || src.username || src.password || !/\.(?:gif|png|jpe?g|webp)$/i.test(src.pathname)) return;
        const img = document.createElement('img');
        const labels = { en:'Advertisement', 'zh-cn':'广告', 'zh-tw':'廣告', ja:'広告', ko:'광고', de:'Anzeige', fr:'Publicité' };
        img.alt = labels[currentLanguage] || labels.en;
        img.decoding = 'async'; img.referrerPolicy = 'no-referrer';
        let child = img;
        if (typeof ad.link === 'string') {
            try { const url = new URL(ad.link); if (/^https?:$/.test(url.protocol) && !url.username && !url.password) {
                const anchor = document.createElement('a'); anchor.href = url.href; anchor.target = '_blank'; anchor.rel = 'sponsored noopener noreferrer';
                anchor.appendChild(img); child = anchor;
            } } catch { /* Invalid destination: show artwork only. */ }
        }
        img.onload = () => { slot.replaceChildren(child); slot.hidden = false; };
        img.onerror = () => { slot.replaceChildren(); slot.hidden = true; };
        img.src = src.href;
    }

    /** Apply host state, including public route-specific guide links, without rebuilding the transcript on link updates. */
    const fileResultsUi = window.createFileResultsUi?.({root: messagesEl, post, language: () => currentLanguage,
        icon: () => COPY_ICON_SVG, copied: () => COPIED_ICON_SVG, toast: showToast,
        following: () => mainHistory?.active ? mainHistory.following() : isScrolledNearBottom(),
        follow: () => mainHistory?.active ? mainHistory.settleBottom() : scrollToBottomIfNeeded(true)});
    function handleExtensionMessage(event) {
        let message = event.data;
        if (!message || typeof message !== 'object') return;
        // 解包参考项目协议 { type: 'from-extension', message: <real> }
        if (message.type === 'from-extension' && message.message && typeof message.message === 'object') {
            message = message.message;
        }
        if (typeof message.type !== 'string') return;
        if (message.type.startsWith('queue/') && message.viewGeneration) {
            if (mainHistory && message.viewGeneration !== mainHistory.generation) return;
            if (!mainHistory && independentGeneration && message.viewGeneration !== independentGeneration) return;
        }
        if (message.type.startsWith('fileAssistant/')) { fileResultsUi?.receive(message); return; }
        if (message.type === 'queue/modelResponse') { queuePanel?.modelResponse(message); return; }
        if (message.type==='session/init' || message.type==='messages/truncate') {
            queueMicrotask(() => {
                if (!message.mainHistory || message.mainHistory.generation===mainHistory?.generation) fileResultsUi?.reset(message.fileView);
            });
        }
        if (mainHistory?.handle(message)) return;
        if (message.type === 'topAd/data') { renderTopAd(message.ad); return; }
        if (message.type === 'remoteOffice/guideLinks') {
            remoteOfficeGuideLinks = message.links;
            updateRemoteOfficeGuideLink();
            return;
        }
        if (message.type.startsWith('remoteOffice/')) { remoteOfficeUi?.receive(message); return; }
        imageGenerationUi?.receive(message);
        if (message.type.startsWith('imageGeneration/')) return;
        // 调试日志：在浏览器开发者工具中追踪每一条到达 Webview 的扩展消息。
        // 出现"宿主发了消息但聊天区不渲染"时，可立刻定位是消息根本没到、type 不识别、
        // 还是 segments 列表为空。
        try {
            // eslint-disable-next-line no-console
            console.log('[chat] handleExtensionMessage', message.type);
        } catch (_logErr) { /* noop */ }
        switch (message.type) {
            case 'queue/historyPage':
            case 'queue/resultDetail':
                taskHistoryUi?.receive(message);
                break;
            case 'queue/snapshot':
                if (queuePanel?.state && queuePanel.state.queueId !== message.snapshot?.queueId) taskHistoryUi?.reset();
                // The same Webview can follow a different host conversation. Its disclosure choice stays local.
                if (queuePanel?.state && queuePanel.state.queueId !== message.snapshot?.queueId && !taskFlowTodoState.collapsed) {
                    taskFlowTodoState.collapsed = true;
                    renderTaskFlowTodoPanel();
                }
                if (!mainHistory && message.viewGeneration) independentGeneration = message.viewGeneration;
                queuePanel?.update(message.snapshot);
                taskHistoryUi?.queueChanged(queuePanel?.state);
                recoverSubmission(queuePanel?.state);
                updateComposerAction();
                break;
            case 'user/resendResult': {
                const edit = activeResendEditor;
                if (!edit || !edit.requestId || message.requestId !== edit.requestId || edit.generation !== message.generation
                    || message.id !== edit.item.dataset.id) break;
                if (message.status === 'confirmed') {
                    if (mainHistory?.active ? message.nextGeneration === mainHistory.generation : generationForSend() === edit.generation) closeActiveResendEditor();
                    break;
                }
                if (generationForSend() !== edit.generation || !['unknown','rejected'].includes(message.status)) break;
                edit.requestId = undefined;
                edit.review = message.status === 'unknown';
                edit.editor.removeAttribute('aria-busy');
                edit.sendBtn.disabled = edit.review || (mainHistory?.active && !mainHistory.canResend(edit.item.dataset.id));
                if (message.attachmentUnavailable) {
                    edit.warning = attachmentWarning();
                    showToast('warn', edit.warning);
                }
                edit.cancelBtn.disabled = false;
                edit.textarea.readOnly = false;
                edit.textarea.focus({preventScroll:true});
                edit.textarea.setSelectionRange(...edit.selection);
                break;
            }
            case 'queue/picked':
            case 'queue/previewResult':
                queuePanel?.attachmentResult(message);
                break;
            case 'queue/submissionState':
            case 'queue/receipt':
                settleSidebarSend(message);
                break;
            case 'composer/recoveredDraft': {
                const sent=pendingSidebarSend;
                if (!sent?.remounted || sent.id!==message.submissionId || sent.queueId!==message.queueId
                    || sent.view!==message.viewGeneration || generationForSend()!==sent.view || composerRevision || composerEl.value || activeFiles().length) break;
                composerEl.value=message.draft.text;
                composerState.attachments.push(...message.draft.attachments);
                if(message.draft.original)attachOriginal(sent);
                renderAttachments(false);autoResizeComposer();
                break;
            }
            case 'editorHistory/state':
                updateEditorHistory(message);
                break;
            case 'editorSession/mode':
                if (thinkingConversationId && thinkingConversationId !== message.conversationId) thinkingUi.reset();
                thinkingConversationId = message.conversationId;
                editorConversationId = message.conversationId;
                document.body.classList.add('editor-chat');
                if (message.viewGeneration) independentGeneration=message.viewGeneration;
                vscode.setState({ ...vscode.getState(), editorConversationId: message.conversationId, cwd: message.cwd });
                if (message.draft && composerEl instanceof HTMLTextAreaElement) {
                    restoredOriginal=message.draft.originalSubmissionId;
                    composerEl.value = message.draft.text || '';
                    composerEl.readOnly = false;
                    if (Array.isArray(message.draft.attachments)) { composerState.attachments = message.draft.attachments; renderAttachments(false); }
                    autoResizeComposer();
                }
                break;
            case 'request/recovery':
                updateRequestRecoveryStatus(message.state);
                break;
            case 'i18n/update':
                if (thinkingUi) thinkingUi.language(message.language || DEFAULT_CHAT_LANGUAGE);
                setChatLanguage(message.language || DEFAULT_CHAT_LANGUAGE);
                fileResultsUi?.render();
                mainHistory?.render();
                renderRequestRecoveryStatus();
                break;
            case 'browser/autoApproveState':
                browserAutoApproveState.supported = message.supported === true;
                browserAutoApproveState.enabled = message.enabled === true;
                renderBrowserAutoApproveHint();
                break;
            case 'session/init':
                if (!message.historyOnly) {
                    updateRequestRecoveryStatus(null);
                    // A transcript refresh is not a turn-completion event.
                    if (!composerState.hasHostRunningState) setChatRunning(false);
                    currentCliPath = message.cliPath || '';
                    currentCliStatus = '';
                    currentCliDetail = '';
                    updateCliStatusText();
                }
                var initMessages = message.messages || [];
                var initSignature = buildSessionInitSignature(initMessages);
                if (!message.replace && initSignature === lastSessionInitSignature && messagesEl && messagesEl.querySelector('.message_07S1Yg')) {
                    // 重复 init 不清空、不重绘。其它伴随状态（model/options、权限、默认附件）
                    // 会由独立 postMessage 更新，这里只跳过消息列表重建，避免滚动闪跳。
                    break;
                }
                renderedMessagesCache = cloneMessagesForCache(initMessages);
                lastSessionInitSignature = initSignature;
                var incrementalStart = message.replace ? -1 : findIncrementalInitStart(initMessages);
                if (incrementalStart >= 0) {
                    // DOM 已是 incoming 的前缀：只追加缺失的尾部消息，避免清空重绘
                    // 导致滚动条先跳顶再回底。
                    if (!message.historyOnly && message.mainHistory?.readRevision === undefined) syncClaudeTodoFromMessages(initMessages);
                    historyReplayMode = true;
                    try {
                        for (var _incIdx = incrementalStart; _incIdx < initMessages.length; _incIdx++) {
                            appendMessage(initMessages[_incIdx]);
                        }
                    } finally {
                        finalizeHistoryReplayAskUser();
                    }
                    syncSessionInitSignatureFromDom();
                    break;
                }
                chatClipboard.reset();
                renderEmptyState();
                if (!message.historyOnly && message.mainHistory?.readRevision === undefined) syncClaudeTodoFromMessages(initMessages);
                // 批量渲染历史消息——进入历史回放模式；授权通道模式下
                // 历史问询不再补弹，回放结束仅复位标志。
                historyReplayMode = true;
                try {
                    var historyMessages = initMessages;
                    for (var _mIdx = 0; _mIdx < historyMessages.length; _mIdx++) {
                        appendMessage(historyMessages[_mIdx]);
                    }
                } finally {
                    finalizeHistoryReplayAskUser();
                }
                // 历史会话载入完成后需要以完整 DOM 高度为准滚到底部。
                // 不能依赖 appendMessage 内部的滚动逻辑：历史中最后一条 user 消息
                // 会在渲染时先滚一次，但随后 assistant 消息可能因为 wasAtBottom
                // 判定失败而不再跟随，导致打开时停在最后一条用户消息附近。
                if (message.historyPosition === 'older') messagesEl.scrollTop = 0;
                else forceScrollToBottomSettled();
                break;
            case 'request/usage':
                if (message.summary && message.summary.context) {
                    updateRequestUsageHeader(message.summary.context.requestId, message.summary);
                }
                break;
            case 'message/append':
                if (String(message.message?.id || '').startsWith('image-result-')
                    && renderedMessagesCache.some(function (item) { return item.id === message.message.id && item.role === message.message.role; })) break;
                cacheAppendedMessage(message.message);
                appendMessage(message.message);
                syncSessionInitSignatureFromDom();
                break;
            case 'message/patch':
                cachePatchedMessage(message.id, message.segments || [], message.pending);
                patchMessage(message.id, message.segments || [], message.pending, message.historyOnly);
                break;
            case 'messages/truncate':
                // 局部截断：只移除从 fromIndex 起的消息节点，不重建容器。
                // 处理完成后立即把 scrollTop 拉到底（此时 DOM 已经少了被删的
                // 那一段，scrollHeight 也对应缩小），并设置一次性 flag 让紧随
                // 而来的 message/append（重发的新 user 消息）保持在底部。
                cacheTruncatedMessages(message.fromIndex);
                syncClaudeTodoFromMessages(renderedMessagesCache);
                truncateMessagesFromIndex(message.fromIndex);
                if (messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
                forceScrollToBottomOnce = true;
                syncSessionInitSignatureFromDom();
                break;
            case 'messages/dropHead':
                dropHeadMessages(message.count);
                break;
            case 'cli/status':
                currentCliPath = '';
                currentCliStatus = message.status || '';
                currentCliDetail = message.detail || '';
                updateCliStatusText();
                break;
            case 'toast':
                if (!message.viewGeneration || message.viewGeneration === mainHistory?.generation) {
                    showToast(message.level || 'info', message.text || '', message.viewGeneration);
                }
                break;
            case 'composer/fill':
                if (composerEl instanceof HTMLTextAreaElement) {
                    composerEl.value = message.text || '';
                    if (message.focus) composerEl.focus();
                    autoResizeComposer();
                }
                break;
            case 'composer/defaultAttachment':
                setDefaultAttachment(message.attachment || (message.path ? { path: message.path, name: message.name } : undefined));
                break;
            case 'composer/addAttachments':
                addAttachments(message.attachments || [], { source: 'manual' });
                if (composerEl instanceof HTMLTextAreaElement && message.focus) composerEl.focus();
                break;
            case 'composer/clipboardImagesResult': {
                let failed = false;
                for (const result of message.results || []) {
                    // 用户已移除占位或已清空输入框时，不重新添加迟到的附件。
                    if (!composerState.attachments.some(item => item.id === result.clientId)) continue;
                    if (result.attachment) replaceAttachment(result.clientId, result.attachment);
                    else { removeAttachment(result.clientId); failed = true; }
                }
                if (failed) showToast('warn', t('pasteImageFailed'));
                break;
            }
            case 'composer/replaceAttachment':
                replaceAttachment(message.clientId, message.attachment);
                if (composerEl instanceof HTMLTextAreaElement && message.focus) composerEl.focus();
                break;
            case 'model/options':
                composerState.modelOptions = message.models || [];
                composerState.currentModelKey = message.current ? message.current.providerId + '/' + message.current.modelId : '';
                renderModelOptions();
                break;
            case 'taskFlow/model/options':
                composerState.taskFlowModelOptions = message.models || [];
                composerState.taskFlowEnabled = !!message.current?.enabled;
                composerState.taskFlowModelId = message.current?.modelId || '';
                renderTaskFlowModelOptions();
                break;
            case 'models/snapshot':
                composerState.modelOptions = message.normalModels || [];
                composerState.taskFlowModelOptions = message.taskFlowModels || [];
                composerState.compactionModelOptions = message.compactionModels || [];
                composerState.currentModelKey = message.currentNormal
                    ? message.currentNormal.providerId + '/' + message.currentNormal.modelId
                    : '';
                composerState.taskFlowEnabled = !!(message.currentTaskFlow && message.currentTaskFlow.enabled);
                composerState.taskFlowModelId = message.currentTaskFlow ? (message.currentTaskFlow.modelId || '') : '';
                composerState.compactionEnabled = !!(message.currentCompaction && message.currentCompaction.enabled);
                composerState.compactionModelId = message.currentCompaction ? (message.currentCompaction.modelId || '') : '';
                renderModelOptions();
                renderTaskFlowModelOptions();
                renderModelPickerCompactionList();
                break;
            case 'chat/running':
                composerState.hasHostRunningState = true;
                composerState.backendRunning = !!message.running;
                setChatRunning(composerState.backendRunning);
                break;
            case 'route/changed':
                // legacy noop：按需专家方案已退役 route/changed 协议，旧版缓存的 webview
                // 仍��能订阅此消息，这里显式吞掉，避免控制台报 warn。
                break;
            case 'reasoningEffort/current':
                if (reasoningEffortSelectEl instanceof HTMLSelectElement) {
                    reasoningEffortSelectEl.value = ['low', 'medium', 'high', 'xhigh'].includes(message.effort) ? message.effort : 'auto';
                    reasoningEffortSelectEl.disabled = false;
                }
                break;
            case 'permissionMode/applied': {
                const words = window.llsAccessPicker.labels(currentLanguage);
                showToast('success', words[0] + ': ' + words[message.mode === 'bypassPermissions' ? 3 : 1]);
                break;
            }
            case 'permissionMode/current':
                composerState.permissionMode = message.mode || 'acceptEdits';
                renderPermissionModeSelect();
                break;
            case 'askUser/closed':
                closeAskUserRequest(message.requestId);
                break;
            case 'askUser/request':
                // AskUserQuestion 授权提问：入队后按序弹出选择弹窗，
                // 提交答案前 CLI 保持阻塞（不会继续发上游请求）。
                enqueueAskUserRequest(message);
                break;
            case 'subagents/current': {
                composerState.subagentsEnabled = message.enabled === true;
                const input = document.querySelector('[data-role="subagents-toggle"]');
                if (input instanceof HTMLInputElement) {
                    input.checked = composerState.subagentsEnabled;
                    input.disabled = false;
                }
                break;
            }
            case 'codePreview/current': {
                composerState.codePreviewEnabled = message.enabled === true;
                const input = document.querySelector('[data-role="code-preview-toggle"]');
                if (input instanceof HTMLInputElement) {
                    input.checked = composerState.codePreviewEnabled;
                    input.disabled = false;
                }
                break;
            }
            case 'autoCompact/current': {
                composerState.autoCompactEnabled = message.enabled === true;
                composerState.autoCompactPending = message.pending === true;
                composerState.nativeCompactionPolicy = message.policy || null;
                renderNativeCompactionState();
                if (lastTokenMeterInfo) renderTokenMeter(lastTokenMeterInfo);
                const autoCompactToggle = document.querySelector('[data-role="auto-compact-toggle"]');
                if (autoCompactToggle instanceof HTMLInputElement) {
                    autoCompactToggle.checked = composerState.autoCompactEnabled;
                    autoCompactToggle.disabled = false;
                }
                break;
            }
            case 'cacheTtl/current':
                composerState.cacheTtl = message.ttl === '5m' || message.ttl === '1h' ? message.ttl : 'default';
                renderCacheTtlSelect();
                break;
            case 'taskFlow/status':
                updateTaskFlowTodoStatus(message.snapshot);
                break;
            case 'taskFlow/restorePrompt':
                showTaskRestoreDialog({
                    title: message.title,
                    summary: message.summary,
                    progress: message.progress
                });
                break;
            case 'message/error':
                setChatRunning(false);
                showToast('error', message.detail ? (message.error || t('unknownError')) + ': ' + message.detail : (message.error || t('unknownError')));
                break;
            case 'tokenBudget/usage':
                renderTokenMeter({
                    used: Number(message.used) || 0,
                    limit: Number(message.limit) || 0,
                    threshold: Number(message.threshold) || 0,
                    source: message.source === 'api' ? 'api' : 'estimated'
                });
                break;
            case 'compaction/started':
                setComposerCompacting(true);
                setTokenMeterCompacting(true);
                showToast('info', t('compactWorking'));
                break;
            case 'compaction/finished':
                setComposerCompacting(false);
                setTokenMeterCompacting(false);
                if (Number(message.beforeTokens) > 0 || Number(message.afterTokens) > 0 || message.summary) {
                    renderCompactionCard({
                        oldSessionId: message.oldSessionId,
                        newSessionId: message.newSessionId,
                        beforeTokens: Number(message.beforeTokens) || 0,
                        afterTokens: Number(message.afterTokens) || 0,
                        summary: message.summary || ''
                    });
                }
                break;
            case 'compaction/failed':
                setComposerCompacting(false);
                setTokenMeterCompacting(false);
                showToast('error', tf('compactFailed', { error: message.error || t('unknownError') }));
                break;
            case 'sessions/list/result':
                renderSessionList(message.sessions || []);
                break;
            case 'session/edit-title':
                applySessionTitle(message.title || '', message.sessionId || '');
                beginSessionTitleEdit();
                break;
            case 'session/title':
                if (thinkingConversationId && thinkingConversationId !== message.sessionId) thinkingUi.reset();
                thinkingConversationId = message.sessionId || '';
                applySessionTitle(message.title || '', message.sessionId || '');
                break;
            default:
                break;
        }
    }

    /**
     * 把会话标题应用到顶部 H1。
     *
     * 标题为空时回退到默认标题（data-default-title）。显示时截断到 25 个字符并追加
     * 省略号，完整标题写入 title 属性与内部状态，便于悬停查看与编辑回填。
     * 编辑期间仍更新真实会话身份，但不改写当前标题节点，避免切换会话后误改其他记录。
     *
     * @param {string} title 会话标题，空字符串表示无标题。
     * @param {string} [sessionId] 该标题所属会话 ID，用于编辑写回。
     */
    function applySessionTitle(title, sessionId) {
        if (!sessionTitleEl) return;
        if (typeof sessionId === 'string') {
            currentSessionTitleId = sessionId;
        }
        const fallback = sessionTitleEl.getAttribute('data-default-title') || 'LLS CLAUDE CHAT';
        const text = (title || '').trim();
        currentSessionTitleFull = text;
        if (sessionTitleEditing) return;
        const display = text || fallback;
        const truncated = display.length > 25 ? display.slice(0, 25) + '…' : display;
        sessionTitleEl.textContent = truncated;
        sessionTitleEl.title = display;
    }

    /**
     * 弹出会话标题编辑对话框。
     *
     * 用一个临时创建的原生 <dialog> 承载输入框与确定/取消按钮，回填完整标题并
     * 全选。回车或点确定提交，Esc 或点取消放弃。提交时把新标题通过
     * session/set-title 回传给扩展宿主写回 JSONL，并乐观地本地应用截断显示。
     * 无活动会话 ID 时不弹出。对话框关闭后从 DOM 移除，避免堆积。
     */
    function beginSessionTitleEdit() {
        if (!sessionTitleEl || sessionTitleEditing) return;
        if (!currentSessionTitleId) return;
        if (typeof HTMLDialogElement === 'undefined') return;
        sessionTitleEditing = true;
        const editingSessionId = currentSessionTitleId;
        const originalTitle = currentSessionTitleFull;

        const dialog = document.createElement('dialog');
        dialog.className = 'session-title-dialog';

        const titleLabel = document.createElement('label');
        titleLabel.id = 'session-title-edit-label';
        titleLabel.htmlFor = 'session-title-edit-input';
        dialog.setAttribute('aria-labelledby', titleLabel.id);
        titleLabel.className = 'session-title-dialog__label';
        titleLabel.textContent = t('sessionTitleEditLabel');

        const input = document.createElement('input');
        input.type = 'text';
        input.id = titleLabel.htmlFor;
        input.className = 'session-title-dialog__input';
        input.value = originalTitle;
        input.maxLength = 120;

        const actions = document.createElement('div');
        actions.className = 'session-title-dialog__actions';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'session-title-dialog__btn';
        cancelBtn.textContent = t('cancel');
        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = 'session-title-dialog__btn session-title-dialog__btn--primary';
        okBtn.textContent = t('confirm');
        actions.appendChild(cancelBtn);
        actions.appendChild(okBtn);

        dialog.appendChild(titleLabel);
        dialog.appendChild(input);
        dialog.appendChild(actions);
        document.body.appendChild(dialog);

        let settled = false;
        const cleanup = () => {
            sessionTitleEditing = false;
            if (dialog.open) dialog.close();
            dialog.remove();
        };
        const finish = (commit) => {
            if (settled) return;
            settled = true;
            const next = (input.value || '').trim();
            if (commit && editingSessionId === currentSessionTitleId && next !== originalTitle) {
                post({ type: 'session/set-title', title: next, sessionId: editingSessionId });
                currentSessionTitleFull = next;
            }
            cleanup();
            applySessionTitle(currentSessionTitleFull, currentSessionTitleId);
        };

        okBtn.addEventListener('click', () => finish(true));
        cancelBtn.addEventListener('click', () => finish(false));
        input.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
        });
        // 原生 dialog 的 Esc / 取消由 cancel 事件统一处理为放弃。
        dialog.addEventListener('cancel', (ev) => { ev.preventDefault(); finish(false); });
        dialog.addEventListener('close', () => finish(false));

        dialog.showModal();
        input.focus();
        input.select();
    }

    /**
     * 切换 webview 输入框 / 发送按钮 / 附件按钮的「压缩中」禁用状态。
     *
     * 与 setChatRunning 互不冲突：compacting=true 时强制禁用并加 hover 提示；
     * compacting=false 时恢复，由 setChatRunning 当前状态决定按钮形态。
     *
     * @param {boolean} compacting 是否处于自动压缩流程中。
     */
    function setComposerCompacting(compacting) {
        var disabled = !!compacting;
        composerState.compacting = disabled;
        if (composerEl instanceof HTMLTextAreaElement) {
            composerEl.disabled = disabled;
            if (disabled) {
                composerEl.dataset.compacting = 'true';
                composerEl.title = '正在压缩上下文…';
            } else {
                delete composerEl.dataset.compacting;
                composerEl.removeAttribute('title');
            }
        }
        updateComposerAction();
        if (attachFileEl instanceof HTMLButtonElement) attachFileEl.disabled = disabled || !!composerEl?.readOnly;
        if (composerShellEl instanceof HTMLElement) {
            composerShellEl.classList.toggle('chat-input--compacting', disabled);
        }
        if (tokenMeterWrapEl instanceof HTMLElement) {
            tokenMeterWrapEl.classList.toggle('is-disabled', disabled || composerState.chatRunning);
            if (disabled || composerState.chatRunning) closeTokenMeterPopover();
        }
    }

    /**
     * 把整数 token 数格式化为紧凑形式：1234 → "1.2k"，1234567 → "1.23m"。
     *
     * @param {number} n token 数。
     * @returns {string} 紧凑展示文本。
     */
    function formatTokenCount(n) {
        if (!Number.isFinite(n) || n <= 0) return '0';
        if (n < 1000) return String(Math.round(n));
        if (n < 1_000_000) return (n / 1000).toFixed(n < 10_000 ? 2 : 1).replace(/\.0+$/, '') + 'k';
        return (n / 1_000_000).toFixed(2).replace(/\.0+$/, '') + 'm';
    }

    /** 关闭 token meter 的上下文窗口弹层。 */
    function closeTokenMeterPopover() {
        if (!(tokenMeterWrapEl instanceof HTMLElement)) return;
        tokenMeterWrapEl.classList.remove('is-popover-open');
        if (tokenMeterEl instanceof HTMLElement) tokenMeterEl.setAttribute('aria-expanded', 'false');
        if (tokenMeterPopoverEl instanceof HTMLElement) tokenMeterPopoverEl.setAttribute('aria-hidden', 'true');
    }

    /** 切换 token meter 的上下文窗口弹层。 */
    function toggleTokenMeterPopover() {
        if (!(tokenMeterWrapEl instanceof HTMLElement)) return;
        if (composerState.chatRunning || composerState.compacting || tokenMeterWrapEl.hidden) return;
        var open = !tokenMeterWrapEl.classList.contains('is-popover-open');
        tokenMeterWrapEl.classList.toggle('is-popover-open', open);
        if (tokenMeterEl instanceof HTMLElement) tokenMeterEl.setAttribute('aria-expanded', String(open));
        if (tokenMeterPopoverEl instanceof HTMLElement) tokenMeterPopoverEl.setAttribute('aria-hidden', String(!open));
    }

    /**
     * 渲染 bypass 下拉右侧的 token meter 芯片，以及点击展开的上下文窗口弹层。
     *
     * 阈值配色：
     *  - < 70%       默��；
     *  - 70% – 90%   黄色；
     *  - ≥ 90%       红色；
     *  - 触达 threshold（约 limit-60k）额外加 `is-over-threshold` 类，
     *    提示即将触发自动压缩。
     *
     * @param {{used:number,limit:number,threshold:number,source:'api'|'estimated'}} info usage 快照。
     */
    /** 缓存最后一次成功渲染的 usage 快照，用于压缩失败时恢复芯片文本。 */
    let lastTokenMeterInfo = null;

    /** 读取已应用状态文案；待应用不会误标为新策略已经生效。 */
    function nativeCompactionStatusText() {
        if (composerState.autoCompactPending) return t('autoCompactPending');
        var policy = composerState.nativeCompactionPolicy;
        var labels = { managed: 'autoCompactManaged', disabled: 'autoCompactDisabled', conflict: 'autoCompactConflict', unsupported: 'autoCompactUnsupported' };
        return t(policy && labels[policy.status] || 'autoCompactUnknown');
    }

    /** 回填原生状态标签及键名诊断，内容通过 textContent 输出。 */
    function renderNativeCompactionState() {
        var input = document.querySelector('[data-role="auto-compact-toggle"]');
        if (!(input instanceof HTMLInputElement) || !input.parentElement) return;
        var label = input.parentElement;
        var status = label.querySelector('[data-role="auto-compact-status"]');
        if (!status) {
            status = document.createElement('span');
            status.dataset.role = 'auto-compact-status';
            label.appendChild(status);
        }
        var policy = composerState.nativeCompactionPolicy;
        var text = nativeCompactionStatusText();
        status.textContent = composerState.autoCompactPending || policy && ['conflict', 'unsupported'].includes(policy.status) ? ' · ' + text : '';
        status.setAttribute('aria-live', 'polite');
        label.title = t('autoCompactTitle') + '\n' + text + (policy && policy.conflicts.length ? '\n' + policy.conflicts.join(', ') : '');
        if (policy && policy.summaryContextLimit) {
            var warning = tf('compactModelCapacity', { tokens: policy.summaryContextLimit.toLocaleString() });
            label.title += '\n' + warning;
            if (!status.textContent) status.textContent = ' ⚠';
        }
    }

    /** 渲染容量和估算阈值；不把扩展用量等同于 CLI 的精确触发计量。 */
    function renderTokenMeter(info) {
        if (!(tokenMeterEl instanceof HTMLElement) || !(tokenMeterWrapEl instanceof HTMLElement)) return;
        if (!info || !info.limit || info.limit <= 0) {
            tokenMeterWrapEl.hidden = true;
            closeTokenMeterPopover();
            return;
        }
        lastTokenMeterInfo = {
            used: Number(info.used) || 0,
            limit: Number(info.limit) || 0,
            threshold: Number(info.threshold) || 0,
            source: info.source === 'api' ? 'api' : 'estimated'
        };
        var used = Math.max(0, Number(info.used) || 0);
        var limit = Math.max(1, Number(info.limit) || 0);
        var pct = Math.round((used / limit) * 1000) / 10;
        if (!Number.isFinite(pct) || pct < 0) pct = 0;
        if (pct > 999) pct = 999;
        tokenMeterWrapEl.hidden = false;
        tokenMeterEl.textContent = formatTokenCount(used) + '/' + formatTokenCount(limit) + ' · ' + pct.toFixed(1) + '%';
        tokenMeterEl.classList.remove('is-warn', 'is-danger', 'is-over-threshold', 'is-estimated', 'is-compacting');
        if (pct >= 90) tokenMeterEl.classList.add('is-danger');
        else if (pct >= 70) tokenMeterEl.classList.add('is-warn');
        var policy = composerState.nativeCompactionPolicy;
        var estimatedThreshold = policy ? policy.estimatedThreshold : info.threshold;
        if (policy && policy.status === 'managed' && estimatedThreshold > 0 && used >= estimatedThreshold) tokenMeterEl.classList.add('is-over-threshold');
        if (info.source === 'estimated') tokenMeterEl.classList.add('is-estimated');
        var hint = used.toLocaleString() + ' / ' + limit.toLocaleString() + ' tokens · ' + pct.toFixed(1) + '%';
        hint += '\n' + nativeCompactionStatusText();
        if (policy) {
            hint += '\n' + tf('autoCompactWindow', { tokens: policy.contextLimit.toLocaleString(), source: policy.source, ratio: policy.percentage });
            hint += '\n' + tf('autoCompactEstimate', { tokens: estimatedThreshold.toLocaleString() });
        }
        tokenMeterEl.title = hint;
        if (tokenMeterUsedEl instanceof HTMLElement) {
            var tokensSuffix = currentLanguage && currentLanguage.indexOf('zh') === 0 ? ' 个令牌' : ' tokens';
            tokenMeterUsedEl.textContent = formatTokenCount(used) + '/' + formatTokenCount(limit) + tokensSuffix;
        }
        if (tokenMeterPctEl instanceof HTMLElement) tokenMeterPctEl.textContent = pct.toFixed(0) + '%';
        var usedPctClamped = Math.max(0, Math.min(100, (used / limit) * 100));
        if (tokenMeterBarUsedEl instanceof HTMLElement) tokenMeterBarUsedEl.style.width = usedPctClamped.toFixed(2) + '%';
        if (tokenMeterBarReservedEl instanceof HTMLElement) {
            var reservedRaw = policy && policy.status === 'managed' && estimatedThreshold > 0
                ? Math.max(0, limit - estimatedThreshold)
                : 0;
            var reservedPct = Math.max(0, Math.min(100 - usedPctClamped, (reservedRaw / limit) * 100));
            tokenMeterBarReservedEl.style.width = reservedPct.toFixed(2) + '%';
        }
    }

    /**
     * 切换 token meter 的「压缩中…」临时态。
     *
     * @param {boolean} compacting 是否处于自动压缩流程中。
     */
    function setTokenMeterCompacting(compacting) {
        if (!(tokenMeterEl instanceof HTMLElement) || !(tokenMeterWrapEl instanceof HTMLElement)) return;
        if (compacting) {
            tokenMeterWrapEl.hidden = false;
            tokenMeterEl.classList.add('is-compacting');
            tokenMeterEl.textContent = t('compactWorking');
            tokenMeterEl.title = t('compactSameSession');
            closeTokenMeterPopover();
        } else {
            tokenMeterEl.classList.remove('is-compacting');
            // 立刻恢复到上一次已知的 usage 渲染，避免在 tokenBudget/usage
            // 下一次推送之前，芯片一直停留在「压缩中…」文案。
            if (lastTokenMeterInfo) {
                renderTokenMeter(lastTokenMeterInfo);
            }
        }
    }

    /**
     * 在消息列表底部插入「上下文已压缩」卡片，视觉对齐"任务完成"卡片风格。
     *
     * @param {{oldSessionId:string,newSessionId:string,beforeTokens:number,afterTokens:number,summary:string}} info 压缩结果。
     */
    function renderCompactionCard(info) {
        if (!(messagesEl instanceof HTMLElement)) return;
        var compactionKey = [info.oldSessionId || '', info.newSessionId || '', String(info.beforeTokens || 0), String(info.afterTokens || 0)].join('|');
        if (composerState.renderedCompactions.has(compactionKey)) {
            post({ type: 'log', level: 'warn', message: '[tokenBudget] duplicate compaction card ignored: ' + compactionKey });
            return;
        }
        composerState.renderedCompactions.add(compactionKey);
        var card = document.createElement('div');
        card.className = 'message_07S1Yg compaction-card_07S1Yg';
        card.setAttribute('data-role', 'compaction-card');
        var ratio = info.beforeTokens > 0
            ? Math.round((1 - info.afterTokens / info.beforeTokens) * 1000) / 10
            : 0;
        var header = document.createElement('div');
        header.className = 'compaction-card-header';
        header.textContent = '🗜 上下文已压缩';
        var body = document.createElement('div');
        body.className = 'compaction-card-body';
        body.innerHTML =
            '<div>已开启新会话，原会话历史已被压缩为摘要。</div>'
            + '<div class="compaction-card-stats">'
            +   '<span>压缩前：' + info.beforeTokens.toLocaleString() + ' tokens</span>'
            +   '<span>压缩后：' + info.afterTokens.toLocaleString() + ' tokens</span>'
            +   '<span>节省：' + (ratio > 0 ? ratio.toFixed(1) : '0') + '%</span>'
            + '</div>';
        var toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'compaction-card-toggle';
        toggle.textContent = '▾ 展开摘要';
        var summaryEl = document.createElement('pre');
        summaryEl.className = 'compaction-card-summary';
        summaryEl.style.display = 'none';
        summaryEl.style.whiteSpace = 'pre-wrap';
        summaryEl.textContent = info.summary || '';
        toggle.addEventListener('click', function () {
            var open = summaryEl.style.display === 'none';
            summaryEl.style.display = open ? 'block' : 'none';
            toggle.textContent = open ? '▴ 收起摘要' : '▾ 展开摘要';
        });
        card.append(header, body, toggle, summaryEl);
        if (mainHistory?.active) return mainHistory.notice(card);
        messagesEl.appendChild(card);
        if (typeof messagesEl.scrollTo === 'function') {
            messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: 'smooth' });
        } else {
            messagesEl.scrollTop = messagesEl.scrollHeight;
        }
    }

    ensureComposerShortcutBar();
    if (desktopQueueView) taskHistoryUi = window.createTaskHistory?.(post, text => chatClipboard.write(text), currentLanguage);
    applyI18n();
    setChatRunning(false);

    sendEl?.addEventListener('click', handleComposerAction);
    attachFileEl?.addEventListener('click', () => post({ type: 'file/pick' }));
    openModelPickerEl?.addEventListener('click', openModelPicker);
    composerNormalChipEl?.addEventListener('click', openModelPicker);
    composerTaskflowChipEl?.addEventListener('click', openModelPicker);
    modelPickerCancelEls.forEach((el) => {
        if (el instanceof HTMLElement) el.addEventListener('click', closeModelPicker);
    });
    /** 关闭说明弹窗并请求宿主打开扩展配置页，不修改模型配置。 */
    function openCacheSolutionSettings() {
        closeCacheSolutionDialog();
        post({ type: 'config/open' });
    }

    cacheSolutionCloseEl?.addEventListener('click', closeCacheSolutionDialog);
    document.querySelector('[data-role="cache-solution-settings"]')?.addEventListener('click', openCacheSolutionSettings);
    cacheSolutionDialogEl?.addEventListener('close', () => {
        if (cacheSolutionTriggerEl instanceof HTMLElement && cacheSolutionTriggerEl.isConnected) {
            cacheSolutionTriggerEl.focus();
        }
        cacheSolutionTriggerEl = null;
    });
    taskRestoreContinueEl?.addEventListener('click', () => resolveTaskRestore('continue'));
    taskRestoreClearEl?.addEventListener('click', () => resolveTaskRestore('clear'));
    taskRestoreDismissEl?.addEventListener('click', () => resolveTaskRestore('dismiss'));
    taskRestoreDialogEl?.addEventListener('cancel', (event) => {
        event.preventDefault();
        resolveTaskRestore('dismiss');
    });
    browserAutoApproveOkEl?.addEventListener('click', () => closeBrowserAutoApproveConfirm(true));
    browserAutoApproveCancelEl?.addEventListener('click', () => closeBrowserAutoApproveConfirm(false));
    browserAutoApproveDialogEl?.addEventListener('cancel', (event) => {
        event.preventDefault();
        closeBrowserAutoApproveConfirm(false);
    });
    /** Keep unsaved native selections readable without posting any model-save or cache-TTL messages. */
    [modelPickerNormalSelectEl, modelPickerTaskFlowSelectEl, modelPickerCompactionSelectEl].forEach((select) => {
        select?.addEventListener('change', () => renderModelPickerSelectionDetail(select));
    });
    modelPickerFormEl?.addEventListener('submit', (event) => {
        event.preventDefault();
        submitModelPicker();
    });
    if (modelPickerDialogEl instanceof HTMLDialogElement) {
        modelPickerDialogEl.addEventListener('cancel', (event) => {
            event.preventDefault();
            closeModelPicker();
        });
    }
    /** 保存思考等级期间禁止重复选择，等待宿主回填，不触发 CLI 重启。 */
    reasoningEffortSelectEl?.addEventListener('change', () => {
        if (!(reasoningEffortSelectEl instanceof HTMLSelectElement)) return;
        const effort = reasoningEffortSelectEl.value;
        reasoningEffortSelectEl.disabled = true;
        post({ type: 'reasoningEffort/select', effort });
    });
    renderPermissionModeSelect();
    modelPickerCacheTtlSelectEl?.addEventListener('change', () => {
        if (!(modelPickerCacheTtlSelectEl instanceof HTMLSelectElement)) return;
        const ttl = modelPickerCacheTtlSelectEl.value === '5m' || modelPickerCacheTtlSelectEl.value === '1h' ? modelPickerCacheTtlSelectEl.value : 'default';
        composerState.cacheTtl = ttl;
        renderCacheTtlSelect();
        post({ type: 'cacheTtl/select', ttl });
    });
    tokenMeterEl?.addEventListener('click', (event) => {
        event.stopPropagation();
        toggleTokenMeterPopover();
    });
    tokenMeterCompactEl?.addEventListener('click', (event) => {
        event.stopPropagation();
        post({ type: 'log', level: 'info', message: '[tokenBudget] compact button clicked' });
        if (composerState.chatRunning || composerState.compacting) {
            post({ type: 'log', level: 'warn', message: '[tokenBudget] compact button ignored: chatRunning=' + composerState.chatRunning + ', compacting=' + composerState.compacting });
            return;
        }
        closeTokenMeterPopover();
        setComposerCompacting(true);
        setTokenMeterCompacting(true);
        showToast('info', '已发送压缩会话指令…');
        post({ type: 'tokenBudget/compactNow' });
    });
    document.addEventListener('click', (event) => {
        if (!(tokenMeterWrapEl instanceof HTMLElement)) return;
        if (event.target instanceof Node && tokenMeterWrapEl.contains(event.target)) return;
        closeTokenMeterPopover();
    });
    // 行内代码点击即复制：委托到 document，覆盖流式追加出来的新节点。
    // 复制的是整段代码文本，需要先剔除末尾那个装饰用的复制图标。
    document.addEventListener('click', (event) => {
        if (!(event.target instanceof Element)) return;
        const codeEl = event.target.closest('code[data-copy="1"]');
        if (!(codeEl instanceof HTMLElement)) return;
        if (chatClipboard.selectedText()) return;
        const clone = codeEl.cloneNode(true);
        clone.querySelectorAll('.inlineCopyIcon_-a7MRw').forEach((el) => el.remove());
        const text = clone.textContent || '';
        copyTextWithFallback(text, () => {
            const iconEl = codeEl.querySelector('.inlineCopyIcon_-a7MRw');
            codeEl.classList.add('inlineCodeCopied_-a7MRw');
            if (iconEl) iconEl.innerHTML = buildCopiedFeedbackHtml();
            setTimeout(() => {
                codeEl.classList.remove('inlineCodeCopied_-a7MRw');
                if (iconEl) iconEl.innerHTML = COPY_ICON_SVG;
            }, 1200);
        });
    });
    /** Independent-history navigation shares the existing seven-language UI catalogue. */
    const historyLabels = { en: ['Load earlier messages', 'Back to latest'], 'zh-cn': ['加载更早消息', '返回最新消息'], 'zh-tw': ['載入更早訊息', '返回最新訊息'], ja: ['以前のメッセージ', '最新に戻る'], ko: ['이전 메시지', '최신으로 돌아가기'], fr: ['Messages précédents', 'Revenir aux derniers'], de: ['Ältere Nachrichten', 'Zu den neuesten'] };
    const interruptedLabels = { en: 'Interrupted', 'zh-cn': '已中断', 'zh-tw': '已中斷', ja: '中断', ko: '중단됨', fr: 'Interrompu', de: 'Unterbrochen' };
    Object.entries(historyLabels).forEach(([language, labels]) => { Object.assign(chatTranslations[language], { historyEarlier: labels[0], historyLatest: labels[1], toolInterrupted: interruptedLabels[language] }); });
    const settingsLabels = { en: 'Settings', 'zh-cn': '扩展设置', 'zh-tw': '擴充設定', ja: '拡張設定', ko: '확장 설정', fr: 'Paramètres', de: 'Einstellungen' };
    Object.entries(settingsLabels).forEach(([language, label]) => { chatTranslations[language].extensionSettings = label; });
    document.querySelector('[data-role="extension-settings"]')?.addEventListener('click', () => post({ type: 'config/open' }));
    document.querySelector('[data-role="help-open"]')?.addEventListener('click', () => post({ type: 'help/open' }));
    let editorConversationId = '';
    document.querySelector('[data-role="editor-session-new"]')?.addEventListener('click', () => post({ type: 'leftSessions/show' }));
    document.querySelector('[data-role="editor-session-list"]')?.addEventListener('click', () => post({ type: 'editorSession/list' }));
    document.addEventListener('chat-copy-error', function () { showToast('error', t('copyBodySourceFailed')); });
    restartCliEl?.addEventListener('click', () => post({ type: 'cli/restart' }));
    newSessionEl?.addEventListener('click', () => { applySessionTitle('', ''); post({ type: 'session/clear' }); });
    document.querySelector('[data-role="session-title-edit"]')?.addEventListener('click', beginSessionTitleEdit);
    sessionTitleEl?.addEventListener('click', beginSessionTitleEdit);
    openSessionsEl?.addEventListener('click', openSessions);
    sessionListCloseEls.forEach((el) => {
        if (el instanceof HTMLElement) el.addEventListener('click', closeSessionList);
    });
    if (sessionListDialogEl instanceof HTMLElement) {
        sessionListDialogEl.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') closeSessionList();
        });
    }
    contextClearEl?.addEventListener('click', clearAttachments);
    installAssistantMessageNormalizer();
    composerEl?.addEventListener('keydown', installImeEnterGuard(composerEl, sendComposerText));
    composerEl?.addEventListener('input', autoResizeComposer);
    composerEl?.addEventListener('input', function () {
        composerRevision++;
        syncComposerDraft();
    });
    document.addEventListener('paste', (event) => {
        void handlePaste(event);
    }, true);

    // 拖放监听挂在 document.body 上：在整个 webview 区域里都能接收文件拖入，
    // 同时整片区域都给出"可投放"的视觉提示，避免目标元素过小造成事件丢失。
    /**
     * dragenter / dragover 通用处理：阻止默认行为并把 dropEffect 设为 copy。
     *
     * @param {DragEvent} event 浏览器拖放事件。
     */
    function onBodyDragOver(event) {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
        setDropActive(true);
    }

    /**
     * 离开 body 视口时关闭视觉提示。
     *
     * @param {DragEvent} event 浏览器拖放事件。
     */
    function onBodyDragLeave(event) {
        event.preventDefault();
        // 只有当离开点真正落在 webview 外部（relatedTarget 为空）时才关掉提示。
        if (!event.relatedTarget) setDropActive(false);
    }

    /**
     * body 收到的 drop 事件，记录调试日志并交给 handleDrop 解析。
     *
     * @param {DragEvent} event 浏览器拖放事件。
     */
    function onBodyDrop(event) {
        post({ type: 'log', level: 'info', message: '[drag] body drop fired' });
        handleDrop(event);
    }

    let dragEnterLogged = false;
    /**
     * 仅记录一次 dragenter 调试信息，便于查看拖入时 DataTransfer 携带的 MIME 类型。
     *
     * @param {DragEvent} event 浏览器拖放事件。
     */
    function onBodyDragEnter(event) {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
        setDropActive(true);
        if (!dragEnterLogged) {
            dragEnterLogged = true;
            const types = event.dataTransfer ? Array.from(event.dataTransfer.types || []) : [];
            post({ type: 'log', level: 'info', message: '[drag] body dragenter types=' + JSON.stringify(types) });
        }
    }

    document.body.addEventListener('dragenter', onBodyDragEnter);
    document.body.addEventListener('dragover', onBodyDragOver);
    document.body.addEventListener('dragleave', onBodyDragLeave);
    document.body.addEventListener('drop', onBodyDrop);

    window.addEventListener('pagehide', () => {
        mainHistory?.dispose();
        window.clearTimeout(receiptTimer);window.clearTimeout(noticeTimer);
        if(pendingSidebarSend)pendingSidebarSend.query=undefined;
        remoteOfficeUi?.close();
    });
    window.addEventListener('message', handleExtensionMessage);
    renderAttachments();
    renderModelOptions();
    renderTaskFlowModelOptions();
    autoResizeComposer();
    renderEmptyState();
    post({ type: 'webview/ready', rendererId: crypto.randomUUID() });
    post({ type: 'topAd/load' });
    post({ type: 'log', level: 'info', message: '[boot] chat webview script loaded, drop handlers attached (v2)' });
}());
