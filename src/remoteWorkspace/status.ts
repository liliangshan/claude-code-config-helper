/** @file Localized host-only remote-office status labels; no credential is exposed to chat pages. */
import type { RemoteChatArea } from "./identity";

/** Host-owned chat context; Webview-provided paths and conversation IDs are never trusted. */
export interface RemoteOfficeContext {
  /** Host-owned working directory, never a path received from the Webview. */
  cwd?: string;
  /** Explicit independent conversation to bind when invoked from its own toolbar. */
  conversationId?: string;
  /** Semantic chat area rather than a changeable left/right screen position. */
  chatArea?: RemoteChatArea;
}

/** Read status-dialog labels in the extension's resolved UI language for native or in-chat presentation. */
export function remoteOfficeLabels(language: string) {
  const rows: Record<string, string[]> = {
    en: ["Remote office", "Bound", "Not bound", "Connected", "Disconnected", "Sign in again", "Computer", "Directory", "System URL", "Target available", "Restore the bound conversation locally", "Manage binding", "Open remote website", "Bind this directory", "Open a workspace directory first", "Binding to another conversation requires confirmation"],
    "zh-cn": ["远程办公", "已绑定", "未绑定", "已连接", "未连接", "请重新登录", "电脑", "目录", "系统地址", "目标可用", "请在本地恢复已绑定会话", "管理绑定", "打开远程网站", "绑定当前目录", "请先打开工作区目录", "绑定其他会话需要明确确认"],
    "zh-tw": ["遠端辦公", "已綁定", "未綁定", "已連線", "未連線", "請重新登入", "電腦", "目錄", "系統網址", "目標可用", "請在本機恢復已綁定會話", "管理綁定", "開啟遠端網站", "綁定目前目錄", "請先開啟工作區目錄", "綁定其他會話需要明確確認"],
    ja: ["リモートワーク", "登録済み", "未登録", "接続済み", "未接続", "再ログインしてください", "コンピューター", "ディレクトリ", "システム URL", "対象が利用可能", "登録した会話をローカルで復元してください", "登録を管理", "リモートサイトを開く", "このディレクトリを登録", "ワークスペースを開いてください", "別の会話への登録には確認が必要です"],
    ko: ["원격 근무", "연결됨", "미등록", "서버 연결됨", "서버 연결 끊김", "다시 로그인하세요", "컴퓨터", "디렉터리", "시스템 URL", "대상 사용 가능", "등록된 대화를 로컬에서 복구하세요", "연결 관리", "원격 사이트 열기", "현재 디렉터리 연결", "먼저 작업 영역을 여세요", "다른 대화에 연결하려면 확인이 필요합니다"],
    fr: ["Télétravail", "Associé", "Non associé", "Connecté", "Déconnecté", "Reconnectez-vous", "Ordinateur", "Dossier", "URL du système", "Cible disponible", "Restaurez la conversation associée localement", "Gérer l’association", "Ouvrir le site distant", "Associer ce dossier", "Ouvrez d’abord un dossier de travail", "Une autre conversation nécessite une confirmation"],
    de: ["Remote-Arbeit", "Verbunden", "Nicht gebunden", "Online", "Offline", "Erneut anmelden", "Computer", "Verzeichnis", "System-URL", "Ziel verfügbar", "Gebundene Unterhaltung lokal wiederherstellen", "Bindung verwalten", "Remote-Website öffnen", "Dieses Verzeichnis binden", "Zuerst einen Arbeitsbereich öffnen", "Eine andere Unterhaltung erfordert eine Bestätigung"],
  };
  const identity: Record<string, string[]> = {
    en: ["Chat area", "Main chat", "Parallel workspace", "Conversation ID", "CLI session ID", "Not initialized", "Legacy binding"],
    "zh-cn": ["绑定区域", "主区", "并行工作区", "会话 ID", "CLI 会话 ID", "尚未初始化", "历史绑定"],
    "zh-tw": ["綁定區域", "主區", "並行工作區", "會話 ID", "CLI 會話 ID", "尚未初始化", "歷史綁定"],
    ja: ["チャット領域", "メインチャット", "並列ワークスペース", "会話 ID", "CLI セッション ID", "未初期化", "旧登録"],
    ko: ["대화 영역", "메인 대화", "병렬 작업 영역", "대화 ID", "CLI 세션 ID", "초기화되지 않음", "이전 연결"],
    fr: ["Zone de discussion", "Discussion principale", "Espace parallèle", "ID de conversation", "ID de session CLI", "Non initialisée", "Ancienne association"],
    de: ["Chat-Bereich", "Hauptchat", "Paralleler Arbeitsbereich", "Unterhaltungs-ID", "CLI-Sitzungs-ID", "Nicht initialisiert", "Alte Bindung"],
  };
  const queueAccess: Record<string, string> = {
    en: 'The linked account can view task summaries, edit or remove waiting tasks, and switch the normal chat model when idle. Local attachments stay on this computer.',
    'zh-cn': '绑定账号可以查看任务摘要、编辑或移除等待项，并在空闲时切换普通对话模型。电脑附件不会上传。',
    'zh-tw': '綁定帳號可以查看任務摘要、編輯或移除等候項目，並在閒置時切換一般對話模型。電腦附件不會上傳。',
    ja: '連携アカウントはタスクの概要を確認し、待機中のタスクを編集・削除できます。待機時には通常の会話モデルも変更できます。添付ファイルはパソコンに残ります。',
    ko: '연결된 계정은 작업 요약을 보고 대기 중인 작업을 편집하거나 삭제하며, 유휴 상태에서 일반 대화 모델을 바꿀 수 있습니다. 첨부 파일은 컴퓨터에 남습니다.',
    fr: 'Le compte associé peut voir les résumés, modifier ou retirer les tâches en attente et changer le modèle de discussion au repos. Les pièces jointes restent sur cet ordinateur.',
    de: 'Das verknüpfte Konto kann Zusammenfassungen sehen, wartende Aufgaben bearbeiten oder entfernen und im Leerlauf das Chatmodell wechseln. Anhänge bleiben auf diesem Computer.',
  };
  const info = identity[language] || identity.en;
  const value = rows[language] || rows.en;
  return {
    area: info[0], main: info[1], parallel: info[2], conversation: info[3], session: info[4], notInitialized: info[5], legacy: info[6],
    registering: ({en:'Re-registering this folder…','zh-cn':'正在重新登记此目录…','zh-tw':'正在重新登記此目錄…',ja:'このフォルダーを再登録中…',ko:'이 폴더를 다시 등록하는 중…',fr:'Réinscription de ce dossier…',de:'Dieser Ordner wird erneut registriert…'} as Record<string,string>)[language] || 'Re-registering this folder…',
    directoryAccess: ({ en: "One directory binding covers Main workspace and Parallel tasks. Select a website tab to open or create its local conversation. The linked account can view Markdown edited in the chat and browser screenshots from workspace details.", "zh-cn": "此目录只需绑定一次，包含主工作区和并行任务区；在网页切换 Tab 会打开对应本地会话，没有则新建。 绑定账号可在工作区详情查看会话中编辑的 Markdown 和浏览器截图。", "zh-tw": "此目錄只需綁定一次，包含主工作區和並行任務區；網頁切換 Tab 時會開啟對應本機會話，沒有則新建。 綁定帳號可在工作區詳情查看對話中編輯的 Markdown 和瀏覽器截圖。", ja: "1 回の登録でメインと並列タスクを利用できます。Web タブでローカル会話を開き、なければ作成します。 連携アカウントは詳細画面から編集した Markdown とブラウザーのスクリーンショットを表示できます。", ko: "디렉터리 한 번 연결로 메인 및 병렬 작업을 사용합니다. 웹 탭에서 로컬 대화를 열고 없으면 만듭니다. 연결된 계정은 작업 공간 상세에서 편집한 Markdown과 브라우저 스크린샷을 볼 수 있습니다.", fr: "Une seule association couvre les deux onglets. Le choix d’un onglet ouvre ou crée la conversation locale. Le compte associé peut consulter les Markdown modifiés et les captures du navigateur dans les détails.", de: "Eine Verzeichnisbindung gilt für beide Tabs. Die Tab-Auswahl öffnet oder erstellt die lokale Unterhaltung. Das verknüpfte Konto kann bearbeitete Markdown-Dateien und Browser-Screenshots in den Details ansehen." } as Record<string,string>)[Object.prototype.hasOwnProperty.call(queueAccess, language) ? language : 'en'] + '\n' + (queueAccess[language] || queueAccess.en),
    copyDiagnostics: ({en:'Copy connection diagnostics','zh-cn':'复制连接诊断','zh-tw':'複製連線診斷',ja:'接続診断をコピー',ko:'연결 진단 복사',fr:'Copier le diagnostic',de:'Verbindungsdiagnose kopieren'} as Record<string,string>)[language] || 'Copy connection diagnostics',
    title: value[0], bound: value[1], unbound: value[2], connected: value[3], disconnected: value[4],
    expired: value[5], computer: value[6], directory: value[7], system: value[8], ready: value[9],
    unavailable: value[10], manage: value[11], website: value[12], bind: value[13],
    noWorkspace: value[14], replace: value[15],
    untrusted: ({ en: "Trust this workspace before binding remote access", "zh-cn": "请先信任此工作区，再绑定远程访问", "zh-tw": "請先信任此工作區，再綁定遠端存取", ja: "リモート登録前にワークスペースを信頼してください", ko: "원격 연결 전에 작업 영역을 신뢰하세요", fr: "Approuvez cet espace avant l’accès distant", de: "Arbeitsbereich vor Remote-Zugriff als vertrauenswürdig bestätigen" } as Record<string, string>)[language] || "Trust this workspace before binding remote access",
  };
}
