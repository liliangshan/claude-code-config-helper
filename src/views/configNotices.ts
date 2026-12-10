/** @file Localized host-authored settings messages. Exception details and user-supplied strings are not translation keys. */
import type {ResolvedAppLanguage} from '../types';

const en = {
    switched: 'Current model switched and settings synchronized.', cleared: 'Current model selection cleared.',
    saved: 'Provider settings saved.', bypassOn: 'Task flow permission bypass enabled. One-click setup will also write the Claude Code bypass settings.',
    bypassOff: 'Task flow permission bypass disabled. Only permission values managed by this extension are removed.',
    unsupported: 'This action is not supported.', missing: '~/.claude/settings.json was not found. Nothing to rename.',
    confirm: 'Rename {value} as a backup? VS Code must reload for this change to take effect.', rename: 'Rename and reload',
    renamed: 'Renamed to {value}.', disabled: 'Provider {value} is disabled. Skipped fetching models.',
    exported: 'Configuration exported without secrets, custom headers or URL query parameters.', imported: 'Configuration imported.'
};
export type ConfigNotice = keyof typeof en;
const labels: Record<ResolvedAppLanguage, Record<ConfigNotice,string>> = {
    en,
    'zh-cn': {
        switched:'已切换当前模型并同步配置', cleared:'已清空当前模型', saved:'已保存提供商配置',
        bypassOn:'已启用任务流 bypass permissions；一键写入时会同步 Claude Code 危险权限设置', bypassOff:'已关闭任务流 bypass permissions；只撤销本扩展托管的权限值',
        unsupported:'暂不支持的操作', missing:'未找到 ~/.claude/settings.json，无需改名', confirm:'确定把 {value} 改名备份吗？改完需要重新打开 VS Code 才会生效。',
        rename:'改名并重载', renamed:'已改名为 {value}', disabled:'提供商 {value} 已禁用，跳过模型拉取', exported:'配置已导出；不含密钥、自定义请求头及 URL 查询参数。', imported:'配置已导入'
    },
    'zh-tw': {
        switched:'已切換目前模型並同步設定', cleared:'已清除目前模型', saved:'已儲存提供者設定',
        bypassOn:'已啟用任務流程權限略過模式；一鍵設定也會寫入 Claude Code 的略過權限設定。', bypassOff:'已關閉權限略過模式，只撤銷本擴充功能管理的權限值。',
        unsupported:'暫不支援此操作', missing:'找不到 ~/.claude/settings.json，不必重新命名。', confirm:'確定要將 {value} 重新命名為備份嗎？必須重新載入 VS Code 才會生效。',
        rename:'重新命名並載入', renamed:'已重新命名為 {value}', disabled:'提供者 {value} 已停用，略過模型擷取。', exported:'已匯出設定；不含密鑰、自訂標頭及 URL 查詢參數。', imported:'已匯入設定'
    },
    ja: {
        switched:'現在のモデルを切り替え、設定を同期しました。', cleared:'モデル選択を解除しました。', saved:'プロバイダー設定を保存しました。',
        bypassOn:'タスクフローの権限チェックを無効にしました。一括設定時に Claude Code にも反映されます。', bypassOff:'タスクフローの権限チェックを有効にしました。この拡張が管理する権限値のみ取り消します。',
        unsupported:'この操作はサポートされていません。', missing:'~/.claude/settings.json が見つかりません。名前変更は不要です。', confirm:'{value} をバックアップとして名前変更しますか？反映するには VS Code の再読み込みが必要です。',
        rename:'名前を変更して再読み込み', renamed:'{value} に名前を変更しました。', disabled:'プロバイダー {value} は無効のため、モデルを取得しませんでした。', exported:'設定をエクスポートしました。機密情報、カスタムヘッダー、URL クエリは含まれていません。', imported:'設定をインポートしました。'
    },
    ko: {
        switched:'현재 모델을 전환하고 설정을 동기화했습니다.', cleared:'모델 선택을 해제했습니다.', saved:'공급자 설정을 저장했습니다.',
        bypassOn:'작업 흐름 권한 검사 생략을 켰습니다. 원클릭 설정 시 Claude Code의 권한 생략 설정도 기록합니다.', bypassOff:'권한 검사 생략을 껐습니다. 이 확장이 관리하는 권한 값만 취소합니다.',
        unsupported:'지원하지 않는 작업입니다.', missing:'~/.claude/settings.json이 없어 이름을 바꿀 필요가 없습니다.', confirm:'{value}의 이름을 변경하여 백업할까요? 적용하려면 VS Code를 다시 로드해야 합니다.',
        rename:'이름 변경 후 다시 로드', renamed:'{value}(으)로 이름을 바꿨습니다.', disabled:'공급자 {value}이(가) 비활성 상태여서 모델을 가져오지 않았습니다.', exported:'설정을 내보냈습니다. 비밀 값, 사용자 지정 헤더, URL 쿼리 매개변수는 제외했습니다.', imported:'설정을 가져왔습니다.'
    },
    fr: {
        switched:'Modèle actif modifié et configuration synchronisée.', cleared:'Sélection du modèle actif effacée.', saved:'Paramètres du fournisseur enregistrés.',
        bypassOn:'Le flux de tâches contourne les contrôles de permissions. La configuration en un clic appliquera aussi ce réglage à Claude Code.', bypassOff:'Contournement des permissions désactivé. Seules les valeurs gérées par cette extension sont retirées.',
        unsupported:'Cette action n’est pas prise en charge.', missing:'~/.claude/settings.json est introuvable. Aucun fichier à renommer.', confirm:'Renommer {value} pour en faire une sauvegarde ? Vous devrez recharger VS Code pour appliquer la modification.',
        rename:'Renommer et recharger', renamed:'Fichier renommé : {value}.', disabled:'Le fournisseur {value} est désactivé. Les modèles n’ont pas été récupérés.', exported:'Configuration exportée sans secrets, en-têtes personnalisés ni paramètres de requête des URL.', imported:'Configuration importée.'
    },
    de: {
        switched:'Aktives Modell gewechselt und Einstellungen synchronisiert.', cleared:'Aktive Modellauswahl aufgehoben.', saved:'Anbietereinstellungen gespeichert.',
        bypassOn:'Berechtigungsprüfungen für Aufgabenabläufe werden umgangen. Die Ein-Klick-Konfiguration übernimmt dies auch für Claude Code.', bypassOff:'Umgehung der Berechtigungen deaktiviert. Nur die von dieser Erweiterung verwalteten Werte werden zurückgenommen.',
        unsupported:'Diese Aktion wird nicht unterstützt.', missing:'~/.claude/settings.json nicht gefunden. Keine Datei umzubenennen.', confirm:'{value} als Sicherung umbenennen? Damit die Änderung wirksam wird, muss VS Code neu geladen werden.',
        rename:'Umbenennen und neu laden', renamed:'Umbenannt in {value}.', disabled:'Anbieter {value} ist deaktiviert. Keine Modelle abgerufen.', exported:'Konfiguration ohne Geheimnisse, eigene Header oder URL-Abfrageparameter exportiert.', imported:'Konfiguration importiert.'
    }
};

/** Resolve one UI-owned label, inserting a path or name literally (including dollar signs). */
export function configNotice(language: ResolvedAppLanguage, key: ConfigNotice, value = ''): string {
    return (labels[language]?.[key] || en[key]).replace('{value}', () => value);
}
