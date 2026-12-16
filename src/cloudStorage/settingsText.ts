/** @file Localized native confirmation prompts. Saved credentials never return to the Webview. */
import type { ResolvedAppLanguage } from '../types';
const languages:ResolvedAppLanguage[]=['en','zh-cn','zh-tw','ja','ko','fr','de'];
const prompts={
    publicRead:[
        'Public read: anyone with the URL can view the image. Signed link expiry does not limit access.',
        '公有读：任何拿到链接的人都能查看图片，签名有效期不会限制访问。',
        '公有讀取：任何取得連結的人都能檢視圖片，簽署連結的期限不會限制存取。',
        '公開読み取り：URL を知る人は誰でも画像を表示できます。署名の有効期限は適用されません。',
        '공개 읽기: 링크를 가진 누구나 이미지를 볼 수 있습니다. 서명 만료 시간은 적용되지 않습니다.',
        'Lecture publique : toute personne ayant le lien peut voir l’image, même après expiration de la signature.',
        'Öffentlicher Lesezugriff: Jeder mit dem Link kann das Bild auch nach Ablauf der Signatur ansehen.'
    ],
    enable:['Use this connection for image links?','使用此连接发送图片链接？','使用此連線傳送圖片連結？','この接続で画像リンクを送信しますか？','이 연결로 이미지 링크를 보낼까요?','Utiliser cette connexion pour les liens d’images ?','Diese Verbindung für Bildlinks verwenden?'],
    global:['All trusted workspaces on this host, including those opened later.','适用于此宿主上所有受信任的工作区，包括以后打开的工作区。','適用於此主機上所有受信任的工作區，包括之後開啟的工作區。','このホスト上の今後開くものを含むすべての信頼済みワークスペースに適用します。','이 호스트에서 나중에 여는 작업 공간을 포함한 모든 신뢰할 수 있는 작업 공간에 적용됩니다.','Tous les espaces de travail approuvés sur cet hôte, y compris ceux ouverts plus tard.','Alle vertrauenswürdigen Arbeitsbereiche dieses Hosts, auch künftig geöffnete.'],
    scope:[
        'New requests may upload images from history, screenshots, the clipboard, tool results and images without a file path. Storage fees may apply.',
        '新请求可能上传历史图片、截图、剪贴板图片、工具返回图片及无文件路径的图片。可能产生存储费用。',
        '新請求可能上傳歷史圖片、螢幕截圖、剪貼簿圖片、工具回傳圖片與無檔案路徑的圖片。可能產生儲存費用。',
        '新しいリクエストには履歴、スクリーンショット、クリップボード、ツールの結果、パスのない画像も含まれます。保存費用が発生する場合があります。',
        '새 요청에 포함된 기록, 스크린샷, 클립보드, 도구 결과 및 경로 없는 이미지도 업로드될 수 있습니다. 저장 요금이 발생할 수 있습니다.',
        'Les nouvelles requêtes peuvent envoyer les images de l’historique, les captures, le presse-papiers, les résultats des outils et les images sans chemin. Frais possibles.',
        'Neue Anfragen können Bilder aus Verlauf, Screenshots, Zwischenablage, Werkzeugergebnissen und Bilder ohne Dateipfad hochladen. Speichergebühren sind möglich.'
    ],
    signedRead:['Anyone with a signed link can reuse it until expiry.','持有签名链接的人可在到期前转用。','持有簽署連結的人可在到期前轉用。','有効期限まではリンクを知る人が再利用できます。','만료 전에는 링크를 가진 누구나 재사용할 수 있습니다.','Toute personne ayant le lien peut le réutiliser avant expiration.','Jeder mit dem Link kann ihn bis zum Ablauf nutzen.'],
    host:['Host','运行宿主','執行主機','ホスト','호스트','Hôte','Host'],
    local:['Local','本地','本機','ローカル','로컬','Local','Lokal'],
    expiry:['Link lifetime (min)','链接有效期（分钟）','連結有效期（分鐘）','リンク有効期間（分）','링크 유효 시간(분)','Validité du lien (min)','Linkgültigkeit (Min.)'],
    inline:['On failure: send Base64','失败时发送 Base64','失敗時傳送 Base64','失敗時は Base64 で送信','실패 시 Base64 전송','Si échec : envoyer en Base64','Bei Fehler Base64 senden'],
    stop:['On failure: do not send','失败时停止发送','失敗時停止傳送','失敗時は送信しない','실패 시 전송 중지','Si échec : ne pas envoyer','Bei Fehler nicht senden'],
    remove:['Delete this connection and its credentials?','删除此连接及其凭据？','刪除此連線與憑證？','接続と認証情報を削除しますか？','연결과 자격 증명을 삭제할까요?','Supprimer la connexion et ses identifiants ?','Verbindung und Zugangsdaten löschen?'],
    affected:['This turns off URL fetching and cleanup globally.','将同时关闭全局 URL 取图和自动清理。','將同時關閉全域 URL 取圖及自動清理。','URL からの画像取得と自動削除を全体で無効にします。','전역 URL 이미지 가져오기와 자동 삭제가 꺼집니다.','Le chargement par URL et la suppression automatique seront désactivés partout.','URL-Abruf und automatische Bereinigung werden global deaktiviert.'],
    keep:['Local images, indexes and cloud objects are not deleted.','不会删除本地图片、索引或云端对象。','不會刪除本機圖片、索引或雲端物件。','ローカル画像、索引、クラウドのオブジェクトは削除しません。','로컬 이미지, 색인 및 클라우드 객체는 삭제되지 않습니다.','Les images locales, index et objets distants sont conservés.','Lokale Bilder, Indizes und Cloud-Objekte bleiben erhalten.'],
    cleanup:['Allow irreversible deletion of expired cloud copies?', '允许永久删除到期的云端副本？','允許永久刪除到期的雲端副本？','期限切れのクラウドコピーを完全に削除しますか？','만료된 클라우드 사본을 영구 삭제할까요?','Autoriser la suppression définitive des copies expirées ?','Abgelaufene Cloud-Kopien unwiderruflich löschen?'],
    days:['Days from upload','从上传起保存天数','從上傳起保留天數','アップロードからの日数','업로드 후 보관 일수','Jours après envoi','Tage ab Upload'],
    impact:['Expired / tracked copies','已到期 / 已记录副本','已到期 / 已記錄副本','期限切れ / 記録済み','만료 / 기록된 사본','Copies expirées / suivies','Abgelaufene / erfasste Kopien'],
    irreversible:['Applies to existing and future uploads by this extension. Local files are not deleted.','适用于扩展已上传和今后上传的图片，不删除本地文件。','適用於擴充功能已上傳及以後上傳的圖片，不刪除本機檔案。','この拡張機能の既存および今後のアップロードが対象です。ローカルファイルは削除しません。','이 확장이 업로드한 기존 및 향후 이미지에 적용됩니다. 로컬 파일은 삭제하지 않습니다.','Concerne les envois passés et futurs de cette extension. Les fichiers locaux sont conservés.','Gilt für bisherige und künftige Uploads dieser Erweiterung. Lokale Dateien bleiben erhalten.'],
    confirm:['Confirm','确认','確認','確認','확인','Confirmer','Bestätigen'],
} as const satisfies Record<string,readonly [string,string,string,string,string,string,string]>;
export function promptText(language:ResolvedAppLanguage,key:keyof typeof prompts):string {
    return prompts[key][languages.indexOf(language)] ?? prompts[key][0];
}
