/** Full settings only. Submit new credentials to the host only on explicit test or save. No browser storage. */
(function () {
    'use strict';
    const languages=['en','zh-cn','zh-tw','ja','ko','fr','de'];
    const words={
        cleanup:['Auto-delete cloud images','自动清理云端图片','自動清理雲端圖片','クラウド画像を自動削除','클라우드 이미지 자동 삭제','Suppression automatique des images','Cloud-Bilder automatisch löschen'],
        days:['Days to keep (1–365)','保存天数（1～365）','保留天數（1～365）','保存日数（1～365）','보관 일수(1~365)','Conservation (1 à 365 jours)','Aufbewahrung (1–365 Tage)'],
        cleanupHelp:[
            'Applies to all trusted workspaces. Only this extension’s cloud copies expire, counting from upload, not reuse. Local originals are kept. Checks resume when the workspace reopens.',
            '适用于所有受信任的工作区。只清理扩展上传的云端副本，保留本地原图。保存期从上传时算起，重复使用不延期，重新打开工作区后补查。',
            '適用於所有受信任的工作區。只清理擴充功能上傳的雲端副本，保留本機原圖。期限從上傳時計算，重複使用不延期，重新開啟工作區後補查。',
            'すべての信頼済みワークスペースが対象です。この拡張機能のクラウドコピーのみを削除し、原本は残します。保存期間はアップロード時から計算し、再利用で延長しません。再度開くと確認を再開します。',
            '신뢰할 수 있는 모든 작업 공간에서 이 확장이 올린 클라우드 사본만 삭제하며 원본은 유지합니다. 보관 기간은 업로드 시점부터 계산하고 재사용해도 늘어나지 않습니다. 작업 공간을 다시 열면 확인을 재개합니다.',
            'Dans tous les espaces approuvés, seules les copies en ligne de cette extension expirent, à partir de l’envoi et non de la réutilisation. Les originaux sont conservés. Vérification à la réouverture.',
            'Für alle vertrauenswürdigen Arbeitsbereiche. Nur Cloud-Kopien dieser Erweiterung werden entfernt. Die Frist läuft ab Upload, nicht ab Wiederverwendung. Lokale Originale bleiben erhalten. Prüfung beim erneuten Öffnen.'
        ],
        unsupported:[
            'Exact version deletion is not verified. Uploads still work. Use a bucket lifecycle rule for the dedicated prefix.',
            '未验证精确版本删除，已禁用自动清理。上传仍可用，可为专用前缀设置云端生命周期规则。',
            '未驗證精確版本刪除，已停用自動清理。仍可上傳，可為專用前綴設定雲端生命週期規則。',
            '特定バージョンの削除を確認できません。アップロードは可能です。専用プレフィックスにライフサイクルを設定してください。',
            '지정 버전 삭제를 확인할 수 없습니다. 업로드는 가능합니다. 전용 접두사에 수명 주기 규칙을 설정하세요.',
            'Suppression par version non vérifiée. Envoi possible. Utilisez une règle de cycle de vie pour le préfixe dédié.',
            'Versionsgenaues Löschen nicht bestätigt. Uploads bleiben möglich. Eine Lebenszyklusregel für das eigene Präfix verwenden.'
        ],
        preview:['Preview impact','预览影响','預覽影響','影響を確認','영향 미리 보기','Aperçu des effets','Auswirkungen prüfen'],
        impact:['Expired / tracked copies','已到期 / 已记录副本','已到期 / 已記錄副本','期限切れ / 記録済み','만료 / 기록된 사본','Copies expirées / suivies','Abgelaufene / erfasste Kopien'],
        lastScan:['Last check','最近检查','最近檢查','前回の確認','마지막 확인','Dernière vérification','Letzte Prüfung'],
        nextScan:['Next check','下次检查','下次檢查','次回の確認','다음 확인','Prochaine vérification','Nächste Prüfung'],
        deleted:['Deleted','已清理','已清理','削除済み','삭제됨','Supprimées','Gelöscht'],
        missingCopy:['Already absent','已不存在','已不存在','存在しない','이미 없음','Déjà absentes','Nicht mehr vorhanden'],
        deferred:['Deferred','暂缓','暫緩','保留','보류','Reportées','Zurückgestellt'],
        failures:['Failed','失败','失敗','失敗','실패','Échecs','Fehlgeschlagen'],
        unsafe:['Unverified records skipped.','无法核验的记录已跳过。','已略過無法核驗的記錄。','未確認の記録はスキップしました。','확인할 수 없는 기록을 건너뛰었습니다.','Enregistrements non vérifiés ignorés.','Unbestätigte Einträge übersprungen.'],
        paused:['Paused. Check version permissions and system time, then turn cleanup off and on again.','已暂停。请检查版本读删权限和系统时间，再关闭并重新开启清理。','已暫停。請檢查版本讀刪權限和系統時間，再關閉並重新開啟清理。','一時停止中。バージョンの権限と時刻を確認してから再度有効にしてください。','일시 중지됨. 버전 권한과 시각을 확인한 후 껐다가 다시 켜세요.','En pause. Vérifiez les droits de version et l’heure, puis désactivez et réactivez le nettoyage.','Pausiert. Versionsrechte und Systemzeit prüfen, dann Bereinigung aus- und wieder einschalten.'],
        cloudTitle:['Image storage','图片云存储','圖片雲端儲存','画像ストレージ','이미지 클라우드 저장소','Stockage des images','Bildspeicher'],
        cloudKicker:['Cloud','云服务','雲端服務','クラウド','클라우드','Cloud','Cloud'],
        add:['Add connection','新增连接','新增連線','接続を追加','연결 추가','Ajouter une connexion','Verbindung hinzufügen'],
        change:['Edit connection','编辑连接','編輯連線','接続を編集','연결 편집','Modifier la connexion','Verbindung bearbeiten'],
        privacy:['Uses your own storage, not the remote workspace server.','使用你自己的存储，不经过远程工作区服务器。','使用你自己的儲存空間，不經過遠端工作區伺服器。','リモートワークスペースのサーバーを経由せず、ご自身のストレージを使用します。','원격 작업 공간 서버를 거치지 않고 내 저장소를 사용합니다.','Utilise votre stockage sans passer par le serveur de l’espace distant.','Nutzt Ihren eigenen Speicher, nicht den Remote-Arbeitsbereichsserver.'],
        empty:['No connections. Images are sent as Base64.','尚无连接，图片仍以 Base64 发送。','尚無連線，圖片仍以 Base64 傳送。','接続なし。画像は Base64 で送信されます。','연결 없음. 이미지는 Base64로 전송됩니다.','Aucune connexion. Envoi des images en Base64.','Keine Verbindungen. Bilder werden als Base64 gesendet.'],
        reload:['Refresh','刷新','重新整理','更新','새로 고침','Actualiser','Aktualisieren'],
        destination:['Global storage connection','全局存储连接','全域儲存連線','共通ストレージ接続','전역 스토리지 연결','Connexion de stockage globale','Globale Speicherverbindung'],
        choose:['Choose a verified connection','选择已验证的连接','選擇已驗證的連線','確認済みの接続を選択','확인된 연결 선택','Choisir une connexion vérifiée','Geprüfte Verbindung wählen'],
        needTest:['Test and save a connection before enabling.','请先测试并保存一个连接，再开启。','請先測試並儲存連線，再啟用。','接続をテストして保存してから有効にしてください。','연결을 테스트하고 저장한 후 켜세요.','Testez et enregistrez une connexion avant l’activation.','Vor dem Einschalten eine Verbindung testen und speichern.'],
        active:['In use globally','全局使用中','全域使用中','全体で使用中','전역 사용 중','Utilisée partout','Global aktiv'],
        selected:['Default connection','默认连接','預設連線','既定の接続','기본 연결','Connexion par défaut','Standardverbindung'],
        test:['Test connection','测试连接','測試連線','接続をテスト','연결 테스트','Tester la connexion','Verbindung testen'],
        cancelTest:['Cancel test','取消测试','取消測試','テストを中止','테스트 취소','Annuler le test','Test abbrechen'],
        testing:['Testing…','正在测试…','測試中…','テスト中…','테스트 중…','Test en cours…','Test läuft…'],
        testPassed:['Test passed. Save to apply.','测试通过，请点击保存。','測試通過，請點選儲存。','テスト成功。保存して適用してください。','테스트 성공. 저장을 눌러 적용하세요.','Test réussi. Enregistrez pour appliquer.','Test erfolgreich. Zum Übernehmen speichern.'],
        retest:['Test the current settings again.','请重新测试当前配置。','請重新測試目前的設定。','現在の設定を再テストしてください。','현재 설정을 다시 테스트하세요.','Testez à nouveau les paramètres actuels.','Aktuelle Einstellungen erneut testen.'],
        tested:['Verified','已验证','已驗證','確認済み','확인됨','Vérifiée','Geprüft'],
        untested:['Unverified','未验证','未驗證','未確認','미확인','Non vérifiée','Nicht geprüft'],
        missing:['No credentials','未保存凭据','未儲存憑證','認証情報なし','자격 증명 없음','Sans identifiants','Keine Zugangsdaten'],
        name:['Connection name','连接名称','連線名稱','接続名','연결 이름','Nom de connexion','Verbindungsname'],
        kind:['Storage service','存储类型','儲存類型','ストレージの種類','저장소 유형','Service de stockage','Speicherdienst'],
        customS3:['Custom S3 compatible','自定义 S3 兼容存储','自訂 S3 相容儲存','カスタム S3 互換','사용자 지정 S3 호환','Compatible S3 personnalisé','Eigener S3-kompatibler Speicher'],
        bucket:['Bucket','存储桶','儲存桶','バケット','버킷','Bucket','Bucket'],
        region:['Region','区域','區域','リージョン','리전','Région','Region'],
        prefix:['Object prefix','对象前缀','物件前綴','オブジェクト接頭辞','객체 접두사','Préfixe des objets','Objektpräfix'],
        endpoint:['HTTPS endpoint','HTTPS 端点','HTTPS 端點','HTTPS エンドポイント','HTTPS 엔드포인트','Point de terminaison HTTPS','HTTPS-Endpunkt'],
        addressing:['Addressing style','寻址方式','定址方式','アドレス形式','주소 지정 방식','Adressage','Adressierung'],
        path:['Path style','路径式','路徑式','パス形式','경로 형식','Par chemin','Pfadbasiert'],
        virtual:['Virtual host','虚拟主机式','虛擬主機式','仮想ホスト形式','가상 호스트','Hôte virtuel','Virtueller Host'],
        testHint:['Testing uploads a sample image to _probe/ and may incur charges.','测试会上传一张合成图片到 _probe/，可能产生费用。','測試會上傳一張合成圖片至 _probe/，可能產生費用。','テスト画像を _probe/ にアップロードします。料金が発生する場合があります。','테스트 시 _probe/에 샘플 이미지를 업로드하며 요금이 발생할 수 있습니다.','Le test envoie une image dans _probe/ et peut entraîner des frais.','Der Test lädt ein Beispielbild nach _probe/ hoch. Es können Kosten anfallen.'],
        publicRead:['Public read','公有读','公有讀取','公開読み取り','공개 읽기','Lecture publique','Öffentlich lesbar'],
        publicHint:['Anyone with the link can view the image. The link does not expire automatically.','任何拿到链接的人都能查看图片，公开链接不会自动过期。','任何取得連結的人都能檢視圖片，公開連結不會自動過期。','リンクを知る人は誰でも画像を表示できます。公開リンクに有効期限はありません。','링크가 있는 누구나 이미지를 볼 수 있습니다. 공개 링크는 자동으로 만료되지 않습니다.','Toute personne disposant du lien peut voir l’image. Le lien public n’expire pas automatiquement.','Jeder mit dem Link kann das Bild ansehen. Öffentliche Links laufen nicht automatisch ab.'],
        ttl:['Signed link lifetime (minutes)','签名链接有效期（分钟）','簽署連結有效期（分鐘）','署名付きリンクの有効期間（分）','서명 링크 유효 시간(분)','Validité du lien signé (minutes)','Gültigkeit signierter Links (Minuten)'],
        custom:['Custom','自定义','自訂','カスタム','사용자 지정','Personnalisée','Benutzerdefiniert'],
        minutes:['Minutes (10–1440)','分钟数（10～1440）','分鐘數（10～1440）','分数（10～1440）','분(10~1440)','Minutes (10–1440)','Minuten (10–1440)'],
        failure:['If image preparation fails','图片准备失败时','圖片準備失敗時','画像の準備失敗時','이미지 준비 실패 시','Si la préparation échoue','Bei Fehler der Bildvorbereitung'],
        inline:['Send all as Base64','全部回退至 Base64','全部改用 Base64','すべて Base64 で送信','모두 Base64로 전송','Tout envoyer en Base64','Alle als Base64 senden'],
        stop:['Stop before sending','停止发送','停止傳送','送信を中止','전송 중지','Ne pas envoyer','Nicht senden'],
        credentials:['Credentials','凭据','憑證','認証情報','자격 증명','Identifiants','Zugangsdaten'],
        keep:['Keep saved credentials','保留已存凭据','保留已存憑證','保存済みの情報を保持','기존 자격 증명 유지','Conserver les identifiants','Gespeicherte Daten behalten'],
        clear:['Clear credentials','清除凭据','清除憑證','認証情報を消去','자격 증명 삭제','Effacer les identifiants','Zugangsdaten löschen'],
        long:['Enter long-term keys','输入长期密钥','輸入長期金鑰','長期キーを入力','장기 키 입력','Saisir des clés permanentes','Langzeitschlüssel eingeben'],
        temp:['Enter temporary keys (STS)','输入临时凭据（STS）','輸入臨時憑證（STS）','一時キーを入力（STS）','임시 키 입력(STS)','Saisir des clés temporaires (STS)','Temporäre Schlüssel eingeben (STS)'],
        expires:['Expires (local time)','到期时间（本地时间）','到期時間（本機時間）','有効期限（現地時間）','만료 시간(현지 시간)','Expiration (heure locale)','Ablauf (Ortszeit)'],
        secure:['VS Code protects saved keys and never displays them. After changing keys or storage, test and enable again.','密钥由 VS Code 安全保存，不会回显。更换密钥或存储目标后，请重新测试并开启取图。','金鑰由 VS Code 安全儲存，不會回顯。更換金鑰或儲存目標後，請重新測試並啟用取圖。','保存したキーは VS Code が保護し、再表示しません。キーや保存先の変更後は再テストして有効にしてください。','저장된 키는 VS Code가 보호하며 다시 표시하지 않습니다. 키 또는 저장소 변경 후 다시 테스트하고 켜세요.','VS Code protège les clés sans les réafficher. Après modification des clés ou du stockage, testez et réactivez.','VS Code schützt gespeicherte Schlüssel und zeigt sie nicht wieder an. Nach Schlüssel- oder Zielwechsel erneut testen und aktivieren.'],
        policy:['Image transfer','图片传输方式','圖片傳送方式','画像の送信方法','이미지 전송 방식','Transfert des images','Bildübertragung'],
        workspace:['Follow global setting','跟随全局设置','跟隨全域設定','全体設定に従う','전역 설정 따르기','Suivre le réglage global','Globale Einstellung verwenden'],
        force:['Force Base64','强制 Base64','強制 Base64','常に Base64','항상 Base64 사용','Forcer Base64','Base64 erzwingen'],
        modelHint:['Force Base64 to ignore the URL switch for this provider.','选择「强制 Base64」后，此提供商不使用图片链接。','選擇「強制 Base64」後，此提供商不使用圖片連結。','「常に Base64」を選ぶと、このプロバイダーに画像リンクは送信されません。','Base64를 강제하면 이 공급자에 이미지 링크를 보내지 않습니다.','Le mode Base64 forcé désactive les liens pour ce fournisseur.','Bei erzwungenem Base64 erhält dieser Anbieter keine Bildlinks.'],
        urlFetch:['Fetch images by URL','启用网络 URL 取图','啟用網路 URL 取圖','URL からの画像取得を有効にする','URL로 이미지 가져오기','Charger les images par URL','Bilder per URL laden'],
        urlHelp:[
            'All trusted workspaces use image links unless a provider forces Base64. Turn off to send images as Base64.',
            '开启后，所有受信任的工作区都使用图片链接，强制 Base64 的提供商除外。关闭后统一发送 Base64。',
            '啟用後，所有受信任的工作區都使用圖片連結，強制 Base64 的供應商除外。關閉後統一傳送 Base64。',
            '信頼済みの全ワークスペースで画像リンクを使用します。Base64 固定のプロバイダーは対象外です。オフにすると Base64 で送信します。',
            '신뢰할 수 있는 모든 작업 공간에서 이미지 링크를 사용합니다. Base64 강제 공급자는 제외됩니다. 끄면 Base64로 보냅니다.',
            'Tous les espaces approuvés utilisent des liens, sauf si le fournisseur impose Base64. Désactivez pour tout envoyer en Base64.',
            'Alle vertrauenswürdigen Arbeitsbereiche verwenden Bildlinks, außer wenn ein Anbieter Base64 erzwingt. Ausgeschaltet werden alle Bilder als Base64 gesendet.'
        ],
        saved:['Connection saved.','连接已保存。','連線已儲存。','接続を保存しました。','연결을 저장했습니다.','Connexion enregistrée.','Verbindung gespeichert.'],
        updated:['Settings updated.','设置已更新。','設定已更新。','設定を更新しました。','설정을 업데이트했습니다.','Paramètres mis à jour.','Einstellungen aktualisiert.'],
        cancelled:['Cancelled.','已取消。','已取消。','キャンセルしました。','취소했습니다.','Annulé.','Abgebrochen.'],
        conflict:['Settings changed in another window. Refresh before saving.','其他窗口已修改设置，请刷新后再保存。','其他視窗已修改設定，請重新整理後再儲存。','別のウィンドウで設定が変更されました。更新してください。','다른 창에서 변경했습니다. 새로 고침 후 저장하세요.','Paramètres modifiés ailleurs. Actualisez avant d’enregistrer.','Einstellungen wurden in einem anderen Fenster geändert. Vor dem Speichern aktualisieren.'],
        invalid:['Check the bucket, region, prefix and HTTPS endpoint.','请检查存储桶、区域、前缀及 HTTPS 端点。','請檢查儲存桶、區域、前綴和 HTTPS 端點。','バケット、リージョン、接頭辞と HTTPS 接続先を確認してください。','버킷, 리전, 접두사 및 HTTPS 엔드포인트를 확인하세요.','Vérifiez le bucket, la région, le préfixe et l’adresse HTTPS.','Bucket, Region, Präfix und HTTPS-Endpunkt prüfen.'],
        keysError:['Check credentials and expiry. Enter new keys for a new endpoint.','请检查凭据和到期时间。更换端点须重新输入密钥。','請檢查憑證與到期時間。更換端點須重新輸入金鑰。','認証情報と有効期限を確認し、新しい接続先にはキーを再入力してください。','자격 증명과 만료 시간을 확인하고 새 엔드포인트에 키를 다시 입력하세요.','Vérifiez les identifiants et leur expiration. Ressaisissez les clés si l’adresse change.','Zugangsdaten und Ablaufzeit prüfen. Bei neuem Endpunkt Schlüssel erneut eingeben.'],
        failed:['Operation failed. Refresh and try again.','操作失败，请刷新后重试。','操作失敗，請重新整理後重試。','操作に失敗しました。更新して再試行してください。','실패했습니다. 새로 고침 후 다시 시도하세요.','Échec. Actualisez et réessayez.','Vorgang fehlgeschlagen. Aktualisieren und erneut versuchen.'],
        permissionError:['Access denied. Check read and write permissions for the prefix.','访问被拒绝，请检查该前缀的读写权限。','存取遭拒，請檢查此前綴的讀寫權限。','アクセス拒否。プレフィックスの読み書き権限を確認してください。','접근이 거부되었습니다. 접두사의 읽기 및 쓰기 권한을 확인하세요.','Accès refusé. Vérifiez les droits de lecture et d’écriture du préfixe.','Zugriff verweigert. Lese- und Schreibrechte für das Präfix prüfen.'],
        regionError:['Check the bucket region and endpoint.','请核对存储桶所在区域和端点。','請核對儲存桶所在區域與端點。','バケットのリージョンとエンドポイントを確認してください。','버킷 리전과 엔드포인트를 확인하세요.','Vérifiez la région et l’adresse du bucket.','Region und Endpunkt des Buckets prüfen.'],
        bucketError:['Bucket not found. Check its name.','找不到存储桶，请核对桶名。','找不到儲存桶，請核對桶名。','バケットが見つかりません。名前を確認してください。','버킷을 찾을 수 없습니다. 이름을 확인하세요.','Bucket introuvable. Vérifiez son nom.','Bucket nicht gefunden. Namen prüfen.'],
        timeoutError:['Test timed out. Check the network and retry.','测试超时，请检查网络后重试。','測試逾時，請檢查網路後重試。','テストがタイムアウトしました。ネットワークを確認してください。','테스트 시간이 초과되었습니다. 네트워크를 확인하세요.','Délai dépassé. Vérifiez le réseau et réessayez.','Zeitüberschreitung. Netzwerk prüfen und erneut testen.'],
        targetError:['Check the endpoint and support for conditional writes.','请检查端点及存储桶是否支持禁止覆盖写入。','請檢查端點及儲存桶是否支援禁止覆寫。','エンドポイントと上書き禁止の対応を確認してください。','엔드포인트 및 덮어쓰기 방지 지원 여부를 확인하세요.','Vérifiez l’adresse et la prise en charge des écritures conditionnelles.','Endpunkt und Unterstützung für bedingte Schreibvorgänge prüfen.'],
        probeError:['Could not verify the uploaded test image.','未能验证上传的测试图片，请检查对象内容和读取策略。','無法驗證上傳的測試圖片，請檢查物件內容和讀取策略。','アップロードしたテスト画像を確認できませんでした。','업로드한 테스트 이미지를 확인할 수 없습니다.','Impossible de vérifier l’image de test envoyée.','Das hochgeladene Testbild konnte nicht verifiziert werden.']
    };
    const cloudIcon='M5 13a4 4 0 0 1-.7-7.94A4.5 4.5 0 0 1 13 6a3.5 3.5 0 0 1-.5 7H5Zm0-1.4h7.5a2.1 2.1 0 1 0-.8-4.05A3.1 3.1 0 0 0 5.38 6.5H5a2.55 2.55 0 0 0 0 5.1Z';
    window.createCloudSettings=function ({text,t,translations,createId,renderSectionHead,renderSwitch,post,language,enabled,openModal,closeModal,editing}) {
        languages.forEach((lang,i)=>{for (const key of ['cloudTitle','cloudKicker']) translations[lang][key]=words[key][i];});
        const label=key=>words[key]?.[languages.indexOf(language())] || words[key]?.[0] || t(key);
        const by=id=>document.getElementById(id);
        const options=(items,value)=>items.map(([id,name])=>`<option value="${text(id)}" ${String(value)===String(id)?'selected':''}>${text(name)}</option>`).join('');
        const kinds=()=>[['aws-s3','AWS S3'],['tencent-cos',language().startsWith('zh')?(language()==='zh-tw'?'騰訊雲 COS':'腾讯云 COS'):'Tencent Cloud COS'],['aliyun-oss',language().startsWith('zh')?(language()==='zh-tw'?'阿里雲 OSS':'阿里云 OSS'):'Alibaba Cloud OSS'],['s3-compatible',label('customS3')]];
        let data, pending, draft, focusId, notice='', error=false;
        const verified=()=>data?.profiles.filter(p=>p.tested && p.hasCredentials) || [];
        const chosen=()=>{const list=verified();return data?.storageId || (list.length===1 ? list[0].id : '');};
        const button=(id,action,title,disabled=false,cls='secondary')=>`<button type="button" id="${text(id)}" data-action="${action}" class="${cls}" ${disabled?'disabled':''}>${text(label(title))}</button>`;
        const field=(key,html,full=false)=>`<div class="field${full?' full':''}"><label for="cloud-${key}">${text(label(key))}</label>${html}</div>`;
        const select=(key,items,value)=>`<select id="cloud-${key}">${options(items,value)}</select>`;
        function policy(p) {
            if (!enabled()) return '';
            return `<div class="field full cloud-policy"><label for="provider-image-transport">${label('policy')}</label>
                <select id="provider-image-transport">${options([['workspace',label('workspace')],['inline',label('force')]],p.imageTransport||'workspace')}</select>
                <small>${label('modelHint')}</small></div>`;
        }
        const busy=()=>!!pending;
        let cleanupDraft;
        function retentionControls(policy) {
            if(!policy) return '';
            const on=cleanupDraft?.enabled ?? policy.enabled;
            const days=cleanupDraft?.days ?? String(policy.days);
            const r=policy.report,impact=cleanupDraft?.impact;
            const when=ms=>ms?text(new Date(ms).toLocaleString(language())):'—';
            const stats=r?[['deleted',r.deleted],['missingCopy',r.missing],['deferred',r.deferred],['failures',r.failed]]
                .map(([key,n])=>`${label(key)}: ${n}`).join(' · '):'';
            const note=key=>`<p class="cloud-note">${text(label(key))}</p>`;
            return `<div class="cloud-model cloud-retention">
                <div class="cloud-toggle">${renderSwitch('cloud-cleanup',on,label('cleanup'))}<span id="cloud-cleanup-label">${label('cleanup')}</span></div>
                ${policy.unsafe?note('unsafe'):''}${policy.capable?note('cleanupHelp'):policy.unsafe?'':note('unsupported')}
                ${on && policy.capable?`<div class="cloud-days-row">
                    ${field('days',`<input id="cloud-days" type="number" min="1" max="365" step="1" list="cloud-day-options" required value="${text(days)}" ${busy()?'disabled':''}>
                        <datalist id="cloud-day-options">${[1,3,7,15,30,90].map(n=>`<option value="${n}"></option>`).join('')}</datalist>`)}
                    <div class="card-actions">${button('cloud-preview','previewRetention','preview',!!busy())}
                    ${button('cloud-apply','saveRetention','save',true,'')}${button('cloud-reset','resetRetention','cancel',!!busy())}</div></div>
                    <p class="cloud-note" id="cloud-impact" role="status">${impact?`${label('impact')}: ${impact.count} / ${impact.total} (${impact.bytes} B)`:''}</p>`:''}
                ${policy.enabled?`<div class="cloud-report"><div class="cloud-note">${label('lastScan')}: ${when(r?.last)} · ${label('nextScan')}: ${when(r?.paused?0:r?.next)}
                    ${stats?`<br>${stats}`:''}${r?.paused?`<br>${label('paused')}`:''}</div>
                    ${button('cloud-status-refresh','retentionStatus','reload',!!busy())}</div>`:''}
            </div>`;
        }
        function bindRetention(root) {
            const toggle=root.querySelector('.cloud-cleanup'),policy=data?.retention;
            if(!toggle || !policy) return;
            toggle.id='cloud-cleanup';toggle.setAttribute('aria-labelledby','cloud-cleanup-label');
            toggle.disabled=!!busy() || !(policy.capable || policy.enabled);
            toggle.onchange=()=>{
                cancelTest();notice='';cleanupDraft=undefined;
                if(toggle.checked) cleanupDraft={enabled:true,days:String(policy.days)};
                else if(policy.enabled) return request('saveRetention',{storageId:data.storageId,enabled:false,days:policy.days},toggle.id);
                redraw(toggle.checked?'cloud-days':toggle.id);
            };
            const days=by('cloud-days');
            if (!days) return;
            const sync=()=>{
                const valid=days.validity.valid && /^\d+$/.test(days.value);
                const extension=policy.enabled && +days.value>policy.days;
                by('cloud-preview').disabled=!!busy() || !valid;
                by('cloud-apply').disabled=!!busy() || !valid || (policy.enabled && +days.value===policy.days)
                    || (!extension && !cleanupDraft?.impact);
                by('cloud-reset').hidden=!cleanupDraft;
            };
            days.oninput=()=>{
                cleanupDraft={enabled:true,days:days.value};by('cloud-impact').textContent='';sync();
            };
            sync();
        }
        function row(p) {
            const active=chosen()===p.id;
            const kind=kinds().find(([id])=>id===p.kind)?.[1];
            const action=(a,key,disabled=false,cls)=>button(`cloud-${a}-${p.id}`,a,key,disabled || !!busy(),cls);
            const status=!p.hasCredentials?'missing':p.tested?'tested':'untested';
            return `<article class="provider-card cloud-row" data-storage="${text(p.id)}">
                <div class="provider-head"><div class="cloud-info">
                    <div class="title-with-switch"><h3>${text(p.name)}</h3></div>
                    <div class="provider-meta">${text([kind,p.bucket,p.region,p.endpoint].filter(Boolean).join(' · '))}</div>
                    <div class="provider-meta">${text(label(status))}${active?` · ${text(label(data.urlFetchEnabled?'active':'selected'))}`:''} · ${p.publicRead?text(label('publicRead')):`${p.signedUrlTtlMinutes} min`}</div>
                    ${p.publicRead?`<p class="cloud-note cloud-public-note">${text(label('publicHint'))}</p>`:''}
                </div><div class="card-actions">
                    ${action('edit','edit')}
                    ${action('remove','delete',false,'danger')}
                </div></div>${active?retentionControls(data.retention):''}</article>`;
        }
        function urlFetchControls() {
            return `<div class="cloud-model cloud-url-fetch">
                <div class="cloud-toggle">${renderSwitch('cloud-allowed',data.urlFetchEnabled===true,label('urlFetch'))}<span id="cloud-permission">${label('urlFetch')}</span></div>
                <p id="cloud-url-help" class="cloud-note">${chosen()?label('urlHelp'):label(verified().length?'choose':'needTest')}</p>
            </div>`;
        }
        function card() {
            const head=renderSectionHead('cloudTitle','cloudKicker',cloudIcon,button('cloud-add','add','add',!data || !!busy(),''));
            const list=verified(),id=chosen();
            const destination=list.length>1 ? field('destination',select('destination',[
                ...(!id ? [['',label('choose')]] : []),...list.map(p=>[p.id,`${p.name} · ${p.bucket}`])
            ],id)) : `<div class="field cloud-note">${data?label('privacy'):notice?'':t('loading')}</div>`;
            return `<section id="cloud-settings" class="card providers-card cloud-settings">
                ${head}${list.length>1?`<p class="cloud-note">${label('privacy')}</p>`:''}
                <div class="cloud-controls">${destination}${button('cloud-reload','list','reload',!!busy())}</div>
                <div role="status" class="cloud-status" ${error?'data-error':''}>${text(notice)}</div>
                ${data?`<div class="provider-list">${data.profiles.length?data.profiles.map(row).join(''):`<div class="empty">${label('empty')}</div>`}</div>${urlFetchControls()}`:''}
            </section>`;
        }
        const presets=[15,30,60,360,1440];
        function modal() {
            const p=draft.profile;
            const ttl=p.signedUrlTtlMinutes??60;
            const input=(key,attrs='',full=false)=>field(key,`<input required id="cloud-${key}" value="${text(p[key])}" ${attrs}>`,full);
            return `<div class="modal-backdrop"><form id="cloud-form" class="modal cloud-modal" role="dialog" aria-modal="true" aria-labelledby="cloud-editor-title" autocomplete="off">
                <h2 id="cloud-editor-title">${label(p.id?'change':'add')}</h2>
                <div class="cloud-fields"><div class="grid">
                    ${input('name','maxlength="64"')}
                    ${field('kind',select('kind',kinds(),p.kind))}
                    <p class="field full cloud-note">${label('privacy')}</p>
                    ${input('bucket','minlength="3" maxlength="63" spellcheck="false"')}
                    ${input('region','maxlength="64" spellcheck="false"')}
                    ${input('endpoint','type="url" maxlength="512" placeholder="https://storage.example.com" spellcheck="false"',true)}
                    ${field('addressing',select('addressing',[['virtual-hosted',label('virtual')],['path-style',label('path')]],p.addressingStyle))}
                    ${input('prefix','maxlength="256" spellcheck="false"')}
                    ${field('ttl',select('ttl',[...presets.map(n=>[n,n]),['custom',label('custom')]],presets.includes(ttl)?ttl:'custom'))}
                    ${field('minutes',`<input required type="number" min="10" max="1440" step="1" id="cloud-minutes" value="${text(ttl)}">`)}
                    <p id="cloud-access-note" class="field full cloud-note cloud-public-note" hidden>${text(label('publicRead'))} · ${text(label('publicHint'))}</p>
                    ${field('failure',select('failure',[['inline',label('inline')],['stop',label('stop')]],p.onFailure))}
                    ${field('credentials',select('credentials',[...(p.hasCredentials?[['keep',label('keep')]]:[]),['long-term',label('long')],['temporary',label('temp')],...(p.hasCredentials?[['clear',label('clear')]]:[])],p.hasCredentials?'keep':'long-term'),true)}
                    <div id="cloud-key-fields" class="grid cloud-key-fields" hidden></div>
                    <p class="field full cloud-note">${label('secure')}</p>
                </div></div>
                <div class="modal-footer"><div id="cloud-feedback" role="status" aria-live="polite" class="cloud-status" data-hint>${text(label('testHint'))}</div>
                    <div class="cloud-actions">
                        <button type="button" class="secondary" id="cloud-cancel">${t('cancel')}</button>
                        <button type="button" class="secondary" id="cloud-test">${label('test')}</button>
                        <button type="submit" id="cloud-save">${t('save')}</button>
                    </div>
                </div></form></div>`;
        }

        function redraw(target) {
            const root=by('cloud-settings');
            if (!root || !enabled()) return;
            root.outerHTML=card();
            bindCard();
            if (target && !editing()) (by(target)||by('cloud-add'))?.focus({preventScroll:true});
        }
        function cancelTest() {
            if (pending?.action!=='test') return;
            const {requestId}=pending;
            pending=undefined;
            post({type:'cloudStorage/cancelTest',requestId});
        }
        function request(action,fields={},target) {
            if (!enabled() || busy()) return;
            cancelTest();
            const requestId=createId('cloud');
            pending={requestId,action,target};
            notice='';error=false;
            if (action!=='save' && action!=='test') redraw(target);
            post({type:'cloudStorage/'+action,requestId,revision:data?.revision,...fields});
        }
        function bindCard() {
            const root=by('cloud-settings');
            if (!root) return;
            root.onclick=event=>{
                const trigger=event.target.closest('button[data-action]');
                if (!trigger || trigger.disabled || busy()) return;
                const action=trigger.dataset.action;
                const storageId=trigger.closest('[data-storage]')?.dataset.storage;
                if (action==='edit'||action==='add') {
                    notice='';error=false;
                    focusId=trigger.id;
                    const profile=storageId?data.profiles.find(p=>p.id===storageId):{kind:'aws-s3',prefix:'llsoai/images/',onFailure:'inline'};
                    if (!profile) return;
                    draft={profile,revision:data.revision};openModal();return;
                }
                if (action==='resetRetention') {
                    cleanupDraft=undefined;notice='';redraw('cloud-cleanup');return;
                }
                if(action==='previewRetention' || action==='saveRetention') {
                    const field=by('cloud-days');
                    if(!field?.reportValidity() || !/^\d+$/.test(field.value)) return;
                    const days=Number(field.value);
                    if (action==='previewRetention') {
                        cleanupDraft={enabled:true,days:field.value};
                        return request(action,{storageId,days},trigger.id);
                    }
                    return request(action,{storageId,days,enabled:true,previewId:cleanupDraft?.impact?.previewId},'cloud-cleanup');
                }
                request(action,{storageId},trigger.id);
            };
            bindRetention(root);
            const destination=by('cloud-destination');
            if (destination) {
                destination.disabled=busy();
                destination.onchange=()=>{
                    if (!destination.value || destination.value===chosen()) return;
                    cleanupDraft=undefined;
                    request('select',{storageId:destination.value},destination.id);
                };
            }
            const toggle=root.querySelector('.cloud-allowed');
            if (!toggle) return;
            toggle.id='cloud-toggle';toggle.setAttribute('aria-labelledby','cloud-permission');
            toggle.setAttribute('aria-describedby','cloud-url-help');
            toggle.disabled=busy() || (!data.urlFetchEnabled && !chosen());
            toggle.onchange=()=>request('urlFetch',{enabled:toggle.checked,...(toggle.checked?{storageId:chosen()}:{})},toggle.id);
        }
        // Only the current input elements hold unsaved credentials. Never put
        // them into the profile, panel state, placeholders or markup.
        function clearCredentials() {
            by('cloud-key-fields')?.querySelectorAll('input').forEach(input=>{input.value='';});
        }
        function renderCredentials(kind,action) {
            const container=by('cloud-key-fields');
            clearCredentials();
            container.replaceChildren();
            container.hidden=action!=='long-term' && action!=='temporary';
            if (container.hidden) return;
            const cos=kind==='tencent-cos',oss=kind==='aliyun-oss';
            const password=(id,title,limit)=>`<div class="field"><label for="cloud-${id}">${text(title)}</label>
                <input id="cloud-${id}" type="password" required maxlength="${limit}" autocomplete="new-password" spellcheck="false" autocapitalize="none" autocorrect="off"></div>`;
            container.innerHTML=password('key-id',cos?'SecretId':'AccessKeyId',256)
                +password('key-secret',cos?'SecretKey':oss?'AccessKeySecret':'SecretAccessKey',1024)
                +(action==='temporary' ? password('session',cos?'SecurityToken':oss?'STS Token':'SessionToken',16384)
                    +field('expires','<input id="cloud-expires" type="datetime-local" step="1" required autocomplete="off">') : '');
        }
        function readMode(isPublic) {
            const ttl=by('cloud-ttl'),minutes=by('cloud-minutes');
            ttl.disabled=isPublic;
            ttl.closest('.field').hidden=isPublic;
            minutes.disabled=isPublic || ttl.value!=='custom';
            minutes.closest('.field').hidden=minutes.disabled;
            by('cloud-access-note').hidden=!isPublic;
        }
        function formStatus(message='',state='') {
            const status=by('cloud-feedback');
            const testing=pending?.action==='test';
            const canTest=by('cloud-credentials').value!=='clear';
            status.toggleAttribute('data-error',state==='error');
            status.toggleAttribute('data-success',state==='success' || state==='public');
            // Keep the warning in the visible footer after a test, not in two places.
            by('cloud-access-note').hidden=!by('cloud-ttl').disabled || state==='public';
            status.toggleAttribute('data-public',state==='public');
            status.toggleAttribute('data-hint',!message && canTest);
            status.textContent=message || (canTest?label('testHint'):'');
            const test=by('cloud-test');
            test.textContent=label(testing?'cancelTest':'test');
            test.disabled=!testing && !canTest;
            by('cloud-save').disabled=testing;
        }
        function bindForm() {
            const form=by('cloud-form');
            if (!form) return;
            const control=key=>by('cloud-'+key);
            const value=key=>control(key).value.trim();
            const visibility=(key,show)=>{
                const el=control(key);el.disabled=!show;el.closest('.field').hidden=!show;
            };
            const sync=()=>{
                const kind=value('kind'), custom=kind==='s3-compatible';
                visibility('endpoint',custom);visibility('addressing',custom);
                visibility('minutes',value('ttl')==='custom');
                control('region').placeholder=({'aws-s3':'us-east-1','tencent-cos':'ap-guangzhou','aliyun-oss':'oss-cn-hangzhou','s3-compatible':'auto'})[kind];
                control('bucket').placeholder=kind==='tencent-cos'?'example-1250000000':'example-bucket';
            };
            const keys=()=>{
                const kind=value('kind'),choice=control('credentials');
                const keep=choice.querySelector('option[value="keep"]');
                if (keep) {
                    keep.disabled=draft.profile.kind!==kind || (kind==='s3-compatible' && value('endpoint').replace(/\/$/,'')!==draft.profile.endpoint);
                    if (keep.disabled && choice.value==='keep') choice.value='long-term';
                }
                renderCredentials(kind,choice.value);
            };
            // Edits outside the destination do not change the saved bucket's read policy.
            const savedPublic=()=>{
                const p=draft.profile;
                return p.publicRead===true && value('credentials')==='keep' && p.kind===value('kind')
                    && p.bucket===value('bucket') && p.region===value('region') && p.prefix===value('prefix').replace(/\/?$/,'/')
                    && (p.kind!=='s3-compatible' || (p.endpoint===value('endpoint').replace(/\/$/,'') && p.addressingStyle===value('addressing')));
            };
            sync();keys();readMode(savedPublic());
            control('kind').onchange=()=>{sync();keys();};
            control('credentials').onchange=()=>{
                keys();
                // The new fields may be below the fold in the scrollable modal.
                if (control('key-id')) control('key-fields').scrollIntoView({block:'nearest'});
            };
            control('ttl').onchange=sync;
            control('endpoint').oninput=keys;
            const changed=()=>{
                draft.needsTest=!!draft.testId || pending?.action==='test' || draft.needsTest;
                cancelTest();draft.testId=undefined;
                readMode(savedPublic());
                formStatus(draft.needsTest && value('credentials')!=='clear'?label('retest'):'');
            };
            form.oninput=changed;
            // Some Webviews send change without input for native pickers. Do not
            // clear the status on a later blur of a text or password input.
            form.onchange=e=>{if (e.target.tagName==='SELECT') changed();};
            const cancel=()=>{
                if (pending?.action==='save') return;
                cancelTest();clearCredentials();closeModal();
            };
            const stopTest=()=>{cancelTest();formStatus(label('cancelled'));control('test').focus();};
            control('cancel').onclick=cancel;
            form.onkeydown=e=>{
                if (e.isComposing || e.keyCode===229) return;
                if (e.key==='Escape') {
                    e.preventDefault();e.stopPropagation();
                    if(pending?.action==='test') stopTest();else cancel();
                }
                if (e.key!=='Tab') return;
                const fields=[...form.querySelectorAll('input, select, button')].filter(el=>!el.disabled && el.getClientRects().length);
                const first=fields[0],last=fields[fields.length-1];
                if (e.shiftKey && document.activeElement===first) {e.preventDefault();last?.focus();}
                else if (!e.shiftKey && document.activeElement===last) {e.preventDefault();first?.focus();}
            };
            const submit=testing=>{
                if (pending || !editing() || !enabled() || !form.reportValidity()) return;
                const kind=value('kind');
                const fail=(key,description='invalid')=>{
                    formStatus(label(description),'error');control(key).focus();
                };
                if (!value('name')) return fail('name','name');
                if (!/^[a-z0-9][a-z0-9.-]+[a-z0-9]$/.test(value('bucket')) || /\.\.|\.-|-\./.test(value('bucket'))
                    || (kind==='tencent-cos' && !/^[a-z0-9-]+-\d+$/.test(value('bucket')))
                    || (kind==='aliyun-oss' && value('bucket').includes('.'))) return fail('bucket');
                if (!/^[a-z0-9][a-z0-9-]*$/.test(value('region')) || (kind==='aliyun-oss' && !value('region').startsWith('oss-'))) return fail('region');
                if (value('prefix').replace(/\/$/,'').split('/').some(part=>!/^[-_a-zA-Z0-9][-_.a-zA-Z0-9]*$/.test(part))) return fail('prefix');
                const minutes=value('ttl')==='custom'?value('minutes'):value('ttl');
                if (!/^\d+$/.test(minutes) || +minutes<10 || +minutes>1440) return fail('minutes','minutes');
                const next={kind,name:value('name'),bucket:value('bucket'),region:value('region'),prefix:value('prefix'),
                    signedUrlTtlMinutes:Number(minutes),onFailure:value('failure')};
                if (kind==='s3-compatible') {
                    if (!/^https:\/\/[^/?#@%\\\s]+\/?$/i.test(value('endpoint'))) return fail('endpoint');
                    next.endpoint=value('endpoint');next.addressingStyle=value('addressing');
                }
                const keyAction=value('credentials');
                let credentialInput;
                if (keyAction==='long-term' || keyAction==='temporary') {
                    const accessKeyId=control('key-id').value,secretAccessKey=control('key-secret').value;
                    if (!/^[a-zA-Z0-9._-]+$/.test(accessKeyId)) return fail('key-id','keysError');
                    if (!secretAccessKey || /\s/.test(secretAccessKey)) return fail('key-secret','keysError');
                    credentialInput={accessKeyId,secretAccessKey};
                    if (keyAction==='temporary') {
                        const sessionToken=control('session').value;
                        const expiresAtMs=new Date(value('expires')).getTime();
                        if (!sessionToken || /\s/.test(sessionToken)) return fail('session','keysError');
                        if (!Number.isFinite(expiresAtMs) || expiresAtMs<=Date.now()) return fail('expires','keysError');
                        Object.assign(credentialInput,{sessionToken,expiresAtMs});
                    }
                }
                const fields={revision:draft.revision,draft:next,keyAction,storageId:draft.profile.id,
                    ...(credentialInput?{credentialInput}:{})};
                if (testing) {
                    if (keyAction==='clear') return;
                    draft.testId=undefined;draft.needsTest=false;
                    request('test',fields);
                    formStatus(label('testing'));
                } else {
                    form.inert=true;form.setAttribute('aria-busy','true');
                    request('save',{...fields,...(draft.testId?{testId:draft.testId}:{})});
                }
            };
            control('test').onclick=()=>pending?.action==='test'?stopTest():submit(true);
            form.onsubmit=e=>{e.preventDefault();submit(false);};
            control('name').focus();
        }
        function messageFor(code,action) {
            if (code==='CLIENT_ABORTED' || code==='NOT_CONFIRMED') return label('cancelled');
            if (code==='CONFIG_CONFLICT' || code==='SCOPE_CHANGED') return label('conflict');
            if (code==='TEST_REQUIRED') return label('retest');
            if (code==='INVALID_PROFILE') return label('invalid');
            if (['INVALID_CREDENTIALS','CREDENTIAL_EXPIRED','SECRET_UNAVAILABLE','SIGN_FAILED'].includes(code)) return label('keysError');
            if (action!=='test') return label('failed');
            switch (code) {
                case 'ACCESS_DENIED': return label('permissionError');
                case 'BUCKET_NOT_FOUND': return label('bucketError');
                case 'REGION_MISMATCH': return label('regionError');
                case 'STORAGE_TIMEOUT': return label('timeoutError');
                case 'UNSUPPORTED_TARGET': return label('targetError');
                default: return label('probeError');
            }
        }
        function receive(message) {
            if (!enabled() || !pending || pending.requestId!==message.requestId) return;
            const {action,target}=pending;
            pending=undefined;
            if (message.state) data=message.state;
            if(action==='previewRetention' && message.ok && cleanupDraft) cleanupDraft.impact=message.impact;
            else if(action==='saveRetention' || message.state || message.error==='CONFIG_CONFLICT') cleanupDraft=undefined;
            if (action==='test') {
                if (!editing() || !draft) return;
                if (message.revokedRevision!==undefined && message.revokedRevision===message.state?.revision) {
                    draft.revision=message.revokedRevision;
                }
                const passed=message.ok && !!message.testId;
                draft.testId=passed?message.testId:undefined;
                if (passed) {
                    const isPublic=message.publicRead===true;
                    readMode(isPublic);
                    formStatus(isPublic?`${label('testPassed')} ${label('publicRead')} · ${label('publicHint')}`:label('testPassed'),
                        isPublic?'public':'success');
                } else {
                    const cancelled=['NOT_CONFIRMED','CLIENT_ABORTED'].includes(message.error);
                    formStatus(messageFor(message.error,action),cancelled?'':'error');
                }
                return;
            }
            error=!message.ok && !['NOT_CONFIRMED','CLIENT_ABORTED'].includes(message.error);
            notice=message.ok ? (['list','previewRetention','retentionStatus'].includes(action)?'':label(action==='save'?'saved':'updated')) : messageFor(message.error,action);
            if (action==='save' && editing()) {
                if (message.ok) {
                    focusId='cloud-edit-'+message.storageId;
                    clearCredentials();closeModal();
                } else {
                    const form=by('cloud-form');
                    form.inert=false;form.removeAttribute('aria-busy');
                    if (message.error==='TEST_REQUIRED') draft.testId=undefined;
                    formStatus(notice,error?'error':'');
                    by('cloud-save').focus();
                }
                return;
            }
            redraw(target);
        }
        function reset() {
            clearCredentials();cancelTest();cleanupDraft=pending=data=draft=focusId=undefined;notice='';error=false;
        }
        function refresh() {
            if (!enabled()) {reset();return;}
            if (!pending && !editing()) request('list');
        }
        function restoreFocus() {
            draft=undefined;
            (by(focusId)||by('cloud-add'))?.focus();
            focusId=undefined;
        }
        window.addEventListener('pagehide',reset);
        return {card,modal,policy,receive,refresh,restoreFocus,clearCredentials,bind(){bindCard();if(editing()) bindForm();}};
    };
}());
