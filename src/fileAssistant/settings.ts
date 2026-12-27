/** Shared native and in-chat file settings. The Webview receives presentation strings, never storage IDs or grants. */
import {CloudError} from '../cloudStorage/errors';
import type {FileAssistantSnapshot} from '../cloudStorage/types';
import type {FileAuthorization} from './authorization';
import {OfficeCancelled,type OfficePrompts} from '../remoteWorkspace/officeProtocol';

type Copy={title:string;on:string;off:string;enable:string;disable:string;choose:string;probe:string;missing:string;
    public:string;signed:string;cost:string;notice:string;scope:string;refresh:string;error:string;changed:string};
const translations:Record<string,Copy>={
    'zh-cn':{title:'文件助手（全局）',on:'已开启',off:'已关闭',enable:'开启文件助手',disable:'关闭文件助手',choose:'选择存储连接',probe:'测试文件上传',missing:'请先在扩展设置的云存储中测试并保存连接。',
        public:'公开读取 · 持有链接的人可访问，无固定到期时间',signed:'私有读取 · 限时链接，最长 {n} 分钟',
        cost:'测试会关闭旧授权并写入合成文件，可能产生费用。请为 file-assistant/v1/ 单独设置存储生命周期。',
        notice:'电脑附件不会自动上传。开启文件助手后，AI 可根据对话直接将工作区文件上传到所选存储，并把公网链接发回本会话。',
        scope:'适用于所有可信工作区的本地和远程会话，不再逐次确认。能查看原会话的人都能看到链接。存储和流量可能产生费用。',
        refresh:'空闲后下次发送时刷新工具。若仍不可用，请在任务结束后重启聊天 CLI。',error:'请检查工作区信任和存储连接。',changed:'设置已在其他窗口更改，请重新打开。'},
    'zh-tw':{title:'檔案助理（全域）',on:'已開啟',off:'已關閉',enable:'開啟檔案助理',disable:'關閉檔案助理',choose:'選擇儲存連線',probe:'測試檔案上傳',missing:'請先在擴充功能設定的雲端儲存中測試並儲存連線。',
        public:'公開讀取 · 持有連結者可存取，無固定到期時間',signed:'私人讀取 · 限時連結，最長 {n} 分鐘',
        cost:'測試會關閉舊授權並寫入合成檔案，可能產生費用。請為 file-assistant/v1/ 單獨設定儲存生命週期。',
        notice:'電腦附件不會自動上傳。開啟檔案助理後，AI 可根據對話直接將工作區檔案上傳至所選儲存空間，並將公開連結傳回此對話。',
        scope:'適用於所有受信任工作區的本機及遠端對話，不再逐次確認。可檢視原對話的人都能看到連結。儲存及流量可能產生費用。',
        refresh:'閒置後下次傳送時會重新整理工具。若仍無法使用，請在任務結束後重新啟動聊天 CLI。',error:'請檢查工作區信任及儲存連線。',changed:'其他視窗已變更設定，請重新開啟。'},
    en:{title:'File assistant (global)',on:'On',off:'Off',enable:'Enable file assistant',disable:'Disable file assistant',choose:'Choose storage',probe:'Test file upload',missing:'Test and save a cloud storage connection in extension settings first.',
        public:'Public read · Anyone with the link can access it. No fixed expiry.',signed:'Private read · Signed links last up to {n} minutes.',
        cost:'Testing revokes the previous grant and writes synthetic files. Charges may apply. Set a separate lifecycle for file-assistant/v1/.',
        notice:'Local attachments are not uploaded automatically. When enabled, AI can use the conversation to select a workspace file, upload it directly to the chosen storage and post the link in this chat.',
        scope:'Applies to local and remote chats in all trusted workspaces, without asking again. Everyone who can view the original chat can see the link. Storage and transfer fees may apply.',
        refresh:'Tools refresh on the next idle send. If unavailable, restart the chat CLI after the task ends.',error:'Check workspace trust and the storage connection.',changed:'Settings changed in another window. Reopen to refresh.'},
    ja:{title:'ファイルアシスタント（全体）',on:'有効',off:'無効',enable:'ファイルアシスタントを有効化',disable:'ファイルアシスタントを無効化',choose:'保存先を選択',probe:'ファイルのアップロードをテスト',missing:'先に拡張機能の設定でクラウドストレージ接続をテストして保存してください。',
        public:'公開 · リンクを知っている人は期限なしでアクセスできます。',signed:'非公開 · 署名付きリンクの有効期間は最長 {n} 分です。',
        cost:'テストでは以前の許可を取り消し、テスト用ファイルを書き込みます。料金が発生する場合があります。file-assistant/v1/ に個別の保存期間を設定してください。',
        notice:'添付ファイルは自動送信されません。有効にすると、AI が会話の内容に応じてワークスペースのファイルを選択した保存先に直接アップロードし、このチャットにリンクを投稿できます。',
        scope:'信頼された全ワークスペースのローカルとリモートのチャットで、再確認せず実行します。元のチャットを閲覧できる人にリンクが表示されます。保存・通信料金が発生する場合があります。',
        refresh:'待機中の次回送信時にツールを更新します。使えない場合はタスク終了後にチャット CLI を再起動してください。',error:'ワークスペースの信頼と接続を確認してください。',changed:'別のウィンドウで設定が変更されました。開き直してください。'},
    ko:{title:'파일 도우미(전역)',on:'켜짐',off:'꺼짐',enable:'파일 도우미 켜기',disable:'파일 도우미 끄기',choose:'저장소 선택',probe:'파일 업로드 테스트',missing:'먼저 확장 설정에서 클라우드 저장소 연결을 테스트하고 저장하세요.',
        public:'공개 읽기 · 링크를 가진 누구나 기한 없이 접근할 수 있습니다.',signed:'비공개 읽기 · 서명 링크는 최대 {n}분 동안 유효합니다.',
        cost:'테스트는 기존 권한을 취소하고 가상 파일을 저장합니다. 비용이 발생할 수 있습니다. file-assistant/v1/ 수명 주기를 별도로 설정하세요.',
        notice:'첨부 파일은 자동으로 업로드되지 않습니다. 파일 도우미를 켜면 AI가 대화에 따라 작업 영역 파일을 선택한 저장소에 바로 업로드하고 이 대화에 링크를 게시할 수 있습니다.',
        scope:'신뢰하는 모든 작업 영역의 로컬 및 원격 대화에서 다시 묻지 않고 실행합니다. 원래 대화를 볼 수 있는 사람에게 링크가 표시됩니다. 저장 및 전송 비용이 발생할 수 있습니다.',
        refresh:'대기 상태에서 다음 전송 시 도구를 새로 고칩니다. 사용할 수 없으면 작업 종료 후 대화 CLI를 다시 시작하세요.',error:'작업 영역 신뢰 및 저장소 연결을 확인하세요.',changed:'다른 창에서 설정이 변경되었습니다. 다시 여세요.'},
    fr:{title:'Assistant de fichiers (global)',on:'Activé',off:'Désactivé',enable:'Activer l’assistant',disable:'Désactiver l’assistant',choose:'Choisir le stockage',probe:'Tester le téléversement',missing:'Testez et enregistrez une connexion au stockage cloud dans les paramètres de l’extension.',
        public:'Lecture publique · Toute personne ayant le lien peut y accéder sans échéance fixe.',signed:'Lecture privée · Lien signé valable au maximum {n} minutes.',
        cost:'Le test révoque l’autorisation et écrit des fichiers fictifs. Des frais sont possibles. Configurez un cycle de vie distinct pour file-assistant/v1/.',
        notice:'Les pièces jointes ne sont pas envoyées automatiquement. Une fois activé, l’assistant IA peut choisir un fichier de l’espace de travail selon la conversation, l’envoyer au stockage choisi et publier le lien ici.',
        scope:'Sans autre confirmation dans les discussions locales et distantes de tous les espaces approuvés. Toute personne ayant accès à la discussion peut voir le lien. Des frais de stockage et de transfert sont possibles.',
        refresh:'Les outils seront actualisés au prochain envoi au repos. Si nécessaire, redémarrez la CLI après la tâche.',error:'Vérifiez la confiance accordée à l’espace et la connexion au stockage.',changed:'Paramètres modifiés ailleurs. Rouvrez pour actualiser.'},
    de:{title:'Dateiassistent (global)',on:'Ein',off:'Aus',enable:'Dateiassistent einschalten',disable:'Dateiassistent ausschalten',choose:'Speicher auswählen',probe:'Dateiupload testen',missing:'Zuerst in den Erweiterungseinstellungen eine Cloud-Verbindung testen und speichern.',
        public:'Öffentlich · Alle mit dem Link haben ohne festes Ablaufdatum Zugriff.',signed:'Privat · Signierter Link, höchstens {n} Minuten gültig.',
        cost:'Der Test widerruft die bisherige Freigabe und schreibt Testdateien. Es können Kosten entstehen. Für file-assistant/v1/ eine eigene Lebenszyklusregel festlegen.',
        notice:'Anhänge werden nicht automatisch hochgeladen. Ist der Dateiassistent aktiv, kann die KI anhand des Gesprächs eine Datei aus dem Arbeitsbereich direkt in den gewählten Speicher hochladen und den Link hier posten.',
        scope:'Gilt ohne Rückfrage für lokale und entfernte Chats in allen vertrauten Arbeitsbereichen. Wer den Chat lesen kann, sieht den Link. Speicher und Übertragung können Kosten verursachen.',
        refresh:'Die Werkzeuge werden beim nächsten Senden im Leerlauf aktualisiert. Falls nötig, die Chat-CLI nach Abschluss der Aufgabe neu starten.',error:'Vertrauen des Arbeitsbereichs und Speicherverbindung prüfen.',changed:'Einstellungen in einem anderen Fenster geändert. Bitte erneut öffnen.'}
};
export const fileLabels=(lang:string)=>translations[lang.toLowerCase()] ?? translations.en;
type Profile=FileAssistantSnapshot['profiles'][number];
const destination=(p:Profile)=>[p.name,p.kind,p.region,p.maskedBucket].filter(Boolean).join(' · ');
function evidence(view:FileAssistantSnapshot,l:Copy,lang:string) {
    const tested=view.tested;
    if (!tested) return '';
    const access=tested.access==='public' ? l.public : l.signed.replace('{n}',String(tested.ttlMinutes));
    return [access,new Date(tested.testedAt).toLocaleString(lang),tested.extensions.join(' / ')].join(' · ');
}

export function fileChoices(view:FileAssistantSnapshot,lang:string) {
    const l=fileLabels(lang),target=view.profiles.find(p=>p.id===view.defaultId);
    const choices=[{key:'choose',label:l.choose,description:target && destination(target),detail:evidence(view,l,lang)}];
    if (target) choices.push({key:'probe',label:l.probe,description:undefined,detail:l.cost});
    if (view.enabled || (view.tested && target)) choices.unshift({key:'switch',label:view.enabled ? l.disable : l.enable,
        description:undefined,detail:view.enabled ? '' : l.notice});
    return choices;
}

type Settings=Pick<FileAuthorization,'fileAssistantSnapshot'|'selectFileTarget'|'probeFileTarget'|'setFileAssistant'>;
export async function manageFiles(ui:OfficePrompts,lang:string,auth:Settings|undefined) {
    const l=fileLabels(lang);
    const live=()=>{try {ui.assertActive();return !ui.signal?.aborted;} catch {return false;}};
    try {
        if (!auth) throw new CloudError('CONFIG_UNAVAILABLE');
        while (live()) {
            const view=await auth.fileAssistantSnapshot();ui.assertActive();
            if (!view.profiles.length && !view.enabled) {await ui.showInformationMessage(l.missing,{modal:true});return;}
            const choice=await ui.showQuickPick(fileChoices(view,lang),{title:`${l.title} · ${view.enabled ? l.on : l.off}`});
            if (!choice) return;
            ui.assertActive();
            const {revision,defaultId:id}=view;
            if (choice.key==='choose') {
                const selected=await ui.showQuickPick(view.profiles.map(p=>({label:p.name,description:p.kind,
                    detail:[p.region,p.maskedBucket].filter(Boolean).join(' · '),id:p.id})),{title:l.choose});
                if (!selected) return;
                if (selected.id!==view.storageId) await auth.selectFileTarget(revision,selected.id,live);
            } else if (choice.key==='probe' && id) {
                const target=view.profiles.find(p=>p.id===id)!;
                if (await ui.showWarningMessage(`${destination(target)}\n${l.cost}`,{modal:true},l.probe)!==l.probe) return;
                await auth.probeFileTarget(revision,id,live,ui.signal ?? new AbortController().signal);
            } else if (choice.key==='switch') {
                await auth.setFileAssistant(revision,!view.enabled,live,async checked=>{
                    const target=checked.profiles.find(p=>p.id===checked.storageId);
                    if (!target || !checked.tested || !live()) return false;
                    const message=[destination(target),evidence(checked,l,lang),l.notice,l.scope,l.refresh].join('\n\n');
                    return await ui.showWarningMessage(message,{modal:true},l.enable)===l.enable;
                });
            } else return;
        }
    } catch (err) {
        if (!live() || err instanceof OfficeCancelled || (err instanceof CloudError && err.code==='NOT_CONFIRMED')) return;
        const code=err instanceof CloudError ? err.code : 'CONFIG_UNAVAILABLE';
        await ui.showErrorMessage(`${l.title} · ${code==='CONFIG_CONFLICT'?l.changed:l.error} (${code})`);
    }
}
