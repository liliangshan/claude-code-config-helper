/** @file Fixed labels for CLI permission dialogs and receipts; dynamic tool names, reasons and input stay literal. */
import type {ResolvedAppLanguage} from '../types';

const en = {
    title:'Permission required', reason:'Claude CLI is requesting permission to run this tool.', tool:'Tool', why:'Reason', path:'Path', input:'Arguments',
    allow:'Allow once', deny:'Deny', allowed:'Allowed for this run', denied:'Denied for this run',
    blocked:'Claude CLI blocked a tool call. The non-interactive permission policy may not allow this action.',
    hint:'Review claudeCodeConfigHelper.chat.permissionMode in Settings. acceptEdits permits edits; bypassPermissions skips all permission checks.', open:'Open Settings', ignore:'Dismiss'
};
const labels:Record<ResolvedAppLanguage, typeof en> = {
    en,
    'zh-cn':{title:'需要授权',reason:'Claude CLI 请求确认是否允许执行该工具。',tool:'工具',why:'原因',path:'路径',input:'参数',allow:'允许本次执行',deny:'拒绝',allowed:'本次已允许',denied:'本次已拒绝',blocked:'Claude CLI 拦截了一次工具调用（可能因为非交互模式下默认权限策略不允许该操作）：',hint:'可在设置中将 “claudeCodeConfigHelper.chat.permissionMode” 调整为 “acceptEdits”（放行编辑）或 “bypassPermissions”（完全放行）。',open:'打开设置',ignore:'忽略'},
    'zh-tw':{title:'需要授權',reason:'Claude CLI 要求確認是否允許執行這個工具。',tool:'工具',why:'原因',path:'路徑',input:'參數',allow:'允許本次執行',deny:'拒絕',allowed:'本次已允許',denied:'本次已拒絕',blocked:'Claude CLI 已攔截工具呼叫。非互動模式的權限原則可能不允許這項操作。',hint:'請檢查 claudeCodeConfigHelper.chat.permissionMode 設定。acceptEdits 允許編輯；bypassPermissions 略過所有權限檢查。',open:'開啟設定',ignore:'忽略'},
    ja:{title:'許可が必要です',reason:'Claude CLI がこのツールの実行許可を求めています。',tool:'ツール',why:'理由',path:'パス',input:'引数',allow:'今回のみ許可',deny:'拒否',allowed:'今回のみ許可しました',denied:'今回は拒否しました',blocked:'Claude CLI がツール呼び出しをブロックしました。非対話モードの権限設定では許可されない操作かもしれません。',hint:'設定の claudeCodeConfigHelper.chat.permissionMode を確認してください。acceptEdits は編集を許可し、bypassPermissions はすべての権限チェックを省略します。',open:'設定を開く',ignore:'閉じる'},
    ko:{title:'권한 필요',reason:'Claude CLI에서 이 도구의 실행 승인을 요청합니다.',tool:'도구',why:'이유',path:'경로',input:'인수',allow:'이번만 허용',deny:'거부',allowed:'이번 실행 허용',denied:'이번 실행 거부',blocked:'Claude CLI가 도구 호출을 차단했습니다. 비대화형 권한 정책에서 허용하지 않는 작업일 수 있습니다.',hint:'설정에서 claudeCodeConfigHelper.chat.permissionMode를 확인하세요. acceptEdits는 편집을 허용하고 bypassPermissions는 모든 권한 검사를 건너뜁니다.',open:'설정 열기',ignore:'닫기'},
    fr:{title:'Autorisation requise',reason:'Le CLI Claude demande l’autorisation d’exécuter cet outil.',tool:'Outil',why:'Motif',path:'Chemin',input:'Arguments',allow:'Autoriser cette fois',deny:'Refuser',allowed:'Autorisé pour cette exécution',denied:'Refusé pour cette exécution',blocked:'Le CLI Claude a bloqué un appel d’outil. La politique en mode non interactif peut interdire cette action.',hint:'Vérifiez claudeCodeConfigHelper.chat.permissionMode dans les paramètres. acceptEdits autorise les modifications ; bypassPermissions ignore tous les contrôles de permission.',open:'Ouvrir les paramètres',ignore:'Fermer'},
    de:{title:'Berechtigung erforderlich',reason:'Die Claude CLI bittet um Erlaubnis für dieses Tool.',tool:'Tool',why:'Grund',path:'Pfad',input:'Argumente',allow:'Einmal erlauben',deny:'Ablehnen',allowed:'Für diese Ausführung erlaubt',denied:'Für diese Ausführung abgelehnt',blocked:'Die Claude CLI hat einen Tool-Aufruf blockiert. Möglicherweise verbietet die Berechtigungsrichtlinie für den nicht interaktiven Modus diese Aktion.',hint:'Prüfen Sie claudeCodeConfigHelper.chat.permissionMode in den Einstellungen. acceptEdits erlaubt Änderungen; bypassPermissions überspringt alle Berechtigungsprüfungen.',open:'Einstellungen öffnen',ignore:'Schließen'}
};

/** Resolve dialog labels once per prompt so a locale change cannot reinterpret the selected button. */
export function permissionLabels(language: ResolvedAppLanguage = 'en'): typeof en {
    return labels[language] ?? en;
}
