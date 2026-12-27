/** @file Isolated in-chat remote-office dialog; forms never enter transcript, logs or persisted Webview state. */
(function () {
    // All three chat hosts load this script via asWebviewUri. Resolve only bundled, fixed image names beside it.
    const scanRoot = new URL('mobile-access/', document.currentScript.src);
    /** Create the modal for one chat and use its acknowledged clipboard bridge for public URLs only. */
    window.createRemoteOfficeUi = function (post, writeClipboard) {
        const copy = {
            en: ['Remote office', 'Cancel', 'Continue', 'Close', 'Working…', 'Passwords are used only to sign in and are not saved in chat.', 'Confirm', 'Remote office is busy in another chat. Close it first.', 'Could not complete this step. Try again.', 'Open a workspace directory first'],
            'zh-cn': ['远程办公', '取消', '继续', '关闭', '处理中…', '密码仅用于登录，不会写入聊天记录。', '确认', '另一个聊天正在配置远程办公，请先关闭该弹窗。', '此步骤未完成，请重试。', '请先打开工作区目录'],
            'zh-tw': ['遠端辦公', '取消', '繼續', '關閉', '處理中…', '密碼僅用於登入，不會寫入聊天記錄。', '確認', '另一個聊天正在設定遠端辦公，請先關閉該視窗。', '此步驟未完成，請重試。', '請先開啟工作區目錄'],
            ja: ['リモートワーク', 'キャンセル', '続ける', '閉じる', '処理中…', 'パスワードはログインにのみ使用し、会話に保存しません。', '確認', '別の会話で設定中です。先に閉じてください。', '操作を完了できませんでした。再試行してください。', 'ワークスペースを開いてください'],
            ko: ['원격 근무', '취소', '계속', '닫기', '처리 중…', '비밀번호는 로그인에만 사용되며 대화에 저장되지 않습니다.', '확인', '다른 대화에서 설정 중입니다. 먼저 닫으세요.', '작업을 완료할 수 없습니다. 다시 시도하세요.', '먼저 작업 영역을 여세요'],
            fr: ['Télétravail', 'Annuler', 'Continuer', 'Fermer', 'Traitement…', 'Le mot de passe sert uniquement à la connexion, jamais à la conversation.', 'Confirmer', 'Une autre conversation configure cet accès. Fermez-la d’abord.', 'Impossible de terminer cette étape. Réessayez.', 'Ouvrez d’abord un dossier de travail'],
            de: ['Remote-Arbeit', 'Abbrechen', 'Weiter', 'Schließen', 'Wird verarbeitet…', 'Das Passwort wird nur zur Anmeldung verwendet, nicht im Chat gespeichert.', 'Bestätigen', 'Eine andere Unterhaltung konfiguriert den Zugriff. Zuerst schließen.', 'Dieser Schritt konnte nicht abgeschlossen werden. Erneut versuchen.', 'Zuerst einen Arbeitsbereich öffnen']
        };
        let language = 'en', sessionId = '', promptId = '', prompt, waiting = false;
        let dialog, body, actions, title, closeButton, lastFocus, scanSlot, scanDialog;
        const errors = {
            en: { INVALID_CREDENTIALS: 'Email or password is incorrect', REMOTE_OFFICE_BUSY: 'Remote office is open in another chat', REMOTE_TRANSPORT_ERROR: 'Cannot connect to the remote service', INVALID_SYSTEM_URL: 'Use a service URL ending in /workspace/', HTTPS_REQUIRED: 'HTTPS is required', TARGET_UNAVAILABLE: 'Open the target conversation first', OPEN_LEFT_TARGET_IN_SELECTED_DIRECTORY: 'Open the left conversation in this directory first' },
            'zh-cn': { INVALID_CREDENTIALS: '邮箱或密码错误', REMOTE_OFFICE_BUSY: '另一个聊天正在配置远程办公', REMOTE_TRANSPORT_ERROR: '无法连接远程服务', INVALID_SYSTEM_URL: '服务地址必须以 /workspace/ 结尾', HTTPS_REQUIRED: '请使用 HTTPS 服务地址', TARGET_UNAVAILABLE: '请先打开接单会话', OPEN_LEFT_TARGET_IN_SELECTED_DIRECTORY: '请先打开当前目录的左侧会话' },
            'zh-tw': { INVALID_CREDENTIALS: '電子郵件或密碼錯誤', REMOTE_OFFICE_BUSY: '另一個聊天正在設定遠端辦公', REMOTE_TRANSPORT_ERROR: '無法連線遠端服務', INVALID_SYSTEM_URL: '服務網址必須以 /workspace/ 結尾', HTTPS_REQUIRED: '請使用 HTTPS 服務網址', TARGET_UNAVAILABLE: '請先開啟接單會話', OPEN_LEFT_TARGET_IN_SELECTED_DIRECTORY: '請先開啟目前目錄的左側會話' },
            ja: { INVALID_CREDENTIALS: 'メールアドレスまたはパスワードが違います', REMOTE_TRANSPORT_ERROR: 'リモートサービスに接続できません' },
            ko: { INVALID_CREDENTIALS: '이메일 또는 비밀번호가 올바르지 않습니다', REMOTE_TRANSPORT_ERROR: '원격 서비스에 연결할 수 없습니다' },
            fr: { INVALID_CREDENTIALS: 'E-mail ou mot de passe incorrect', REMOTE_TRANSPORT_ERROR: 'Connexion au service impossible' },
            de: { INVALID_CREDENTIALS: 'E-Mail oder Passwort ist falsch', REMOTE_TRANSPORT_ERROR: 'Remote-Dienst nicht erreichbar' }
        };
        /** Explain a stale QR target without encouraging retries against an obsolete conversation. */
        const staleTargetHint = {
            'zh-cn': '当前会话与绑定目标不一致。请关闭弹窗，回到原绑定会话；如需使用当前会话，请在「管理绑定 → 绑定当前目录」中确认，然后重新生成二维码。',
            'zh-tw': '目前對話與綁定目標不一致。請關閉視窗並返回原對話，或在「管理綁定 → 綁定目前目錄」確認後重新產生 QR 碼。',
            en: 'Close this dialog and return to the bound chat, or choose Manage binding → Bind current directory for this chat. Then generate a new QR code.',
            ja: 'この画面を閉じて登録済みの会話に戻るか、登録管理で現在のフォルダーを登録し直してから QR コードを生成してください。',
            ko: '창을 닫고 연결된 대화로 돌아가거나 연결 관리에서 현재 폴더를 다시 연결한 후 새 QR 코드를 생성하세요.',
            fr: 'Fermez cette fenêtre et revenez à la conversation associée, ou associez le dossier actuel dans la gestion des associations. Générez ensuite un nouveau QR.',
            de: 'Dialog schließen und zur gebundenen Unterhaltung zurückkehren oder das aktuelle Verzeichnis in der Bindungsverwaltung neu binden. Danach einen neuen QR-Code erzeugen.'
        };
        for (const lang of Object.keys(staleTargetHint)) errors[lang].STALE_TARGET = staleTargetHint[lang];
        /** Refusals about who manages a folder. Each one says what to do in which app; nothing was changed. */
        const ownershipCodes = ['DIRECTORY_OWNED', 'DIRECTORY_REVOKED', 'DIRECTORY_FROZEN', 'DEVICE_REVIEW_REQUIRED', 'DIRECTORY_REVIEW_REQUIRED', 'EXTENSION_UPGRADE_REQUIRED', 'ACCOUNT_VERIFY_FAILED'];
        const ownershipHints = {
            'zh-cn': ['此目录由另一款应用管理。如需切换，请在「管理绑定 → 绑定当前目录」中确认。', '此目录的授权已解除。请在「管理绑定 → 绑定当前目录」中重新授权。', '此目录正在更换管理应用，请稍后再试。', '另一台电脑登记了相同路径，请先确认它是不是这台电脑。', '已登记一个仅大小写或字符写法不同的目录，请先核对。', '另一款应用需要先更新，才能证明身份。', '账号密码不正确。'],
            'zh-tw': ['此目錄由另一款應用程式管理。如需切換，請在「管理綁定 → 綁定目前目錄」中確認。', '此目錄的授權已解除。請在「管理綁定 → 綁定目前目錄」中重新授權。', '此目錄正在更換管理應用程式，請稍後再試。', '另一台電腦登記了相同路徑，請先確認它是不是這台電腦。', '已登記一個僅大小寫或字元寫法不同的目錄，請先核對。', '另一款應用程式需要先更新，才能證明身分。', '帳號密碼不正確。'],
            en: ['Another app manages this folder. To switch it, choose Manage binding → Bind current directory.', 'Access to this folder was withdrawn. Grant it again with Manage binding → Bind current directory.', 'This folder is being moved to another app. Try again later.', 'Another computer registered the same path. Confirm first whether it is this computer.', 'A folder that differs only in letter case or accents is already registered. Check it first.', 'The other app has to be updated before it can prove its identity.', 'The account password is incorrect.'],
            ja: ['このフォルダーは別のアプリが管理しています。切り替えるには「登録を管理 → 現在のディレクトリを登録」で確認してください。', 'このフォルダーの許可は解除されています。「登録を管理 → 現在のディレクトリを登録」で再度許可してください。', 'このフォルダーの管理アプリを変更中です。後でもう一度お試しください。', '別のコンピューターが同じパスを登録しています。このコンピューターかどうかを先に確認してください。', '大文字小文字や文字の表記だけが異なるフォルダーが登録済みです。先に確認してください。', '別のアプリを更新しないと本人証明ができません。', 'アカウントのパスワードが違います。'],
            ko: ['다른 앱이 이 폴더를 관리합니다. 전환하려면 “연결 관리 → 현재 디렉터리 연결”에서 확인하세요.', '이 폴더의 권한이 해제되었습니다. “연결 관리 → 현재 디렉터리 연결”에서 다시 허용하세요.', '이 폴더의 관리 앱을 변경하는 중입니다. 잠시 후 다시 시도하세요.', '다른 컴퓨터가 같은 경로를 등록했습니다. 이 컴퓨터인지 먼저 확인하세요.', '대소문자나 문자 표기만 다른 폴더가 이미 등록되어 있습니다. 먼저 확인하세요.', '다른 앱을 업데이트해야 신원을 증명할 수 있습니다.', '계정 비밀번호가 올바르지 않습니다.'],
            fr: ['Une autre application gère ce dossier. Pour changer, utilisez « Gérer l’association → Associer ce dossier ».', 'L’accès à ce dossier a été retiré. Autorisez-le de nouveau avec « Gérer l’association → Associer ce dossier ».', 'Ce dossier change d’application. Réessayez plus tard.', 'Un autre ordinateur a enregistré le même chemin. Confirmez d’abord s’il s’agit de celui-ci.', 'Un dossier qui ne diffère que par la casse ou les accents est déjà enregistré. Vérifiez-le d’abord.', 'L’autre application doit être mise à jour pour prouver son identité.', 'Le mot de passe du compte est incorrect.'],
            de: ['Eine andere App verwaltet dieses Verzeichnis. Zum Wechseln wählen Sie „Bindung verwalten → Aktuelles Verzeichnis verbinden“.', 'Der Zugriff auf dieses Verzeichnis wurde entzogen. Erteilen Sie ihn erneut unter „Bindung verwalten → Aktuelles Verzeichnis verbinden“.', 'Dieses Verzeichnis wechselt gerade die App. Versuchen Sie es später erneut.', 'Ein anderer Computer hat denselben Pfad registriert. Bestätigen Sie zuerst, ob es dieser Computer ist.', 'Ein Verzeichnis, das sich nur in Groß-/Kleinschreibung oder Akzenten unterscheidet, ist bereits registriert. Prüfen Sie es zuerst.', 'Die andere App muss aktualisiert werden, um sich auszuweisen.', 'Das Kontopasswort ist falsch.']
        };
        for (const lang of Object.keys(ownershipHints)) ownershipCodes.forEach((code, index) => { errors[lang][code] = ownershipHints[lang][index]; });
        /** Saved-password hints contain no secret; plaintext never leaves the host for autofill. */
        const savedCopy = {
            'zh-cn': ['已保存密码，留空直接使用；输入可替换', '登录成功后仅记住最后一个账号；密码由 VS Code 加密保存，不写入聊天。', '本机缺少这台在线电脑的凭据，不能恢复或接管。请在原 VS Code 配置中绑定新目录，或为不同电脑创建新身份。', '请输入密码'],
            'zh-tw': ['已儲存密碼，留空即可使用；輸入可替換', '登入成功後僅記住最後一個帳號；密碼由 VS Code 加密儲存，不寫入聊天。', '目前主機缺少此在線電腦的憑據，不能接管。請在原 VS Code 設定中綁定新目錄，或建立新電腦。', '請輸入密碼'],
            en: ['Saved password: leave blank to use it, or type to replace', 'Only the last successful account is remembered. VS Code encrypts the password; it is never saved in chat.', 'This host lacks the online computer credential. Bind the folder in its original VS Code profile, or create a new computer identity.', 'Enter a password'],
            ja: ['保存済みパスワードを使用するには空欄、変更するには入力', '最後にログインしたアカウントのみ保存します。パスワードは VS Code が暗号化し、会話には保存しません。', 'このホストにはオンライン端末の認証情報がありません。元の VS Code 環境で登録するか、新しい端末を作成してください。', 'パスワードを入力してください'],
            ko: ['저장된 비밀번호 사용은 빈칸, 변경하려면 입력', '마지막 로그인 계정만 기억합니다. 비밀번호는 VS Code가 암호화하며 대화에는 저장하지 않습니다.', '이 호스트에 온라인 컴퓨터의 자격 증명이 없습니다. 원래 VS Code 환경에서 연결하거나 새 컴퓨터를 만드세요.', '비밀번호를 입력하세요'],
            fr: ['Mot de passe enregistré : laisser vide ou saisir pour remplacer', 'Seul le dernier compte connecté est mémorisé. VS Code chiffre le mot de passe, sans le conserver dans la conversation.', 'Cet hôte ne possède pas le secret de cet ordinateur en ligne. Utilisez son profil VS Code d’origine ou créez un nouvel ordinateur.', 'Saisissez un mot de passe'],
            de: ['Gespeichertes Passwort: leer lassen oder zum Ersetzen eingeben', 'Nur das zuletzt angemeldete Konto wird gespeichert. VS Code verschlüsselt das Passwort; es bleibt außerhalb des Chats.', 'Diesem Host fehlt der Schlüssel des Online-Computers. Verwenden Sie dessen ursprüngliches VS Code-Profil oder erstellen Sie einen neuen Computer.', 'Passwort eingeben']
        };
        /** Mobile entry labels and failure hints, in the same language as the binding dialog. */
        const scanCopy = {
            'zh-cn': ['手机访问 · 注册 / 登录', '网页版', '微信小程序', 'Android APP', '用浏览器扫码打开网页，注册或登录。', '复制网址', '已复制', '复制失败，请选中网址手动复制。', '码图暂不可用', '打开微信扫一扫，进入远程办公小程序。', '用系统浏览器扫码下载安卓 APP；微信内请用浏览器打开。', '登录'],
            'zh-tw': ['手機存取 · 註冊 / 登入', '網頁版', '微信小程式', 'Android APP', '使用瀏覽器掃碼開啟網頁，註冊或登入。', '複製網址', '已複製', '複製失敗，請選取網址手動複製。', '碼圖暫不可用', '使用微信掃一掃開啟遠端辦公小程式。', '使用系統瀏覽器掃碼下載 Android APP。', '登入'],
            en: ['Mobile access · Register / sign in', 'Website', 'WeChat mini-program', 'Android app', 'Scan to open the website and register or sign in.', 'Copy URL', 'Copied', 'Copy failed. Select the URL and copy it manually.', 'Code unavailable', 'Scan with WeChat to open the mini-program.', 'Scan with your system browser to download the Android app.', 'Sign in'],
            ja: ['モバイルアクセス · 登録 / ログイン', 'Web 版', 'WeChat ミニプログラム', 'Android アプリ', 'コードを読み取って登録またはログインしてください。', 'URL をコピー', 'コピーしました', 'URL を選択して手動でコピーしてください。', 'コードを表示できません', 'WeChat で読み取ってミニプログラムを開きます。', '端末のブラウザーで読み取って Android アプリをダウンロードします。', 'ログイン'],
            ko: ['모바일 접속 · 가입 / 로그인', '웹 버전', '위챗 미니 프로그램', 'Android 앱', '코드를 스캔해 웹에서 가입하거나 로그인하세요.', '주소 복사', '복사됨', '주소를 선택해 직접 복사하세요.', '코드를 표시할 수 없음', '위챗으로 스캔해 미니 프로그램을 여세요.', '시스템 브라우저로 스캔해 Android 앱을 다운로드하세요.', '로그인'],
            fr: ['Accès mobile · Inscription / connexion', 'Site web', 'Mini-programme WeChat', 'Appli Android', 'Scannez le code pour vous inscrire ou vous connecter sur le site.', 'Copier l’URL', 'URL copiée', 'Échec de la copie. Sélectionnez l’URL et copiez-la.', 'Code indisponible', 'Scannez avec WeChat pour ouvrir le mini-programme.', 'Scannez avec le navigateur système pour télécharger l’appli Android.', 'Se connecter'],
            de: ['Mobiler Zugang · Registrieren / Anmelden', 'Webseite', 'WeChat-Miniprogramm', 'Android-App', 'Code scannen und auf der Webseite registrieren oder anmelden.', 'URL kopieren', 'Kopiert', 'Kopieren fehlgeschlagen. URL markieren und manuell kopieren.', 'Code nicht verfügbar', 'Mit WeChat scannen, um das Miniprogramm zu öffnen.', 'Zum Herunterladen der Android-App mit dem Systembrowser scannen.', 'Anmelden']
        };
        /** Mainland subscription QR opens the public landing page; no auth or payment state is encoded. */
        const subscribeLabels = { 'zh-cn': '套餐订购（微信扫码）', 'zh-tw': '方案訂購（微信掃碼）', en: 'Order a plan (WeChat)', ja: 'プラン購入（WeChat）', ko: '요금제 구매 (위챗)', fr: 'Commander un forfait (WeChat)', de: 'Tarif buchen (WeChat)' };
        /** A bound session needs access links, not another registration or login call to action. */
        const boundScanTitle = { 'zh-cn': '手机访问', 'zh-tw': '手機存取', en: 'Mobile access', ja: 'モバイルアクセス', ko: '모바일 접속', fr: 'Accès mobile', de: 'Mobiler Zugang' };
        /** Read localized secure-login guidance without deriving behavior from translated strings. */
        function savedText(index) { return (savedCopy[language] || savedCopy.en)[index]; }
        /** Read current presentation copy without translating protocol identities. */
        function t(index) { return (copy[language] || copy.en)[index]; }
        /** Construct nodes with textContent only; labels never become executable HTML. */
        function node(tag, className, text) { const result = document.createElement(tag); if (className) result.className = className; if (text !== undefined) result.textContent = text; return result; }
        /** Clear secret fields on submit, close and host replacement, including hidden modal content. */
        function clearPasswords() { dialog?.querySelectorAll('input[type="password"]').forEach(input => { input.value = ''; }); }
        /** Build a keyboard-accessible native HTML modal within the chat, not a VS Code prompt. */
        function ensure() {
            if (dialog) return;
            dialog = node('dialog', 'remote-office-dialog'); dialog.dataset.role = 'remote-office-dialog';
            const header = node('header', 'remote-office-dialog__header');
            title = node('h2', 'remote-office-dialog__title'); title.id = 'remote-office-dialog-title';
            dialog.setAttribute('aria-labelledby', title.id);
            closeButton = node('button', 'remote-office-dialog__close', '×'); closeButton.type = 'button'; closeButton.onclick = () => close(true);
            header.append(title, closeButton); body = node('div', 'remote-office-dialog__body'); actions = node('footer', 'remote-office-dialog__actions');
            scanSlot = node('div', 'remote-scan-slot');
            dialog.append(header, body, actions, scanSlot); document.body.append(dialog);
            dialog.addEventListener('cancel', event => { event.preventDefault(); close(true); });
            dialog.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); } });
            dialog.addEventListener('close', () => { if (!dialog.open && sessionId) close(true); });
        }
        /** Dismiss without converting cancellation into any permission or binding approval. */
        function close(notify) {
            const id = sessionId; sessionId = ''; promptId = ''; prompt = undefined; waiting = false;
            dismissScan(); scanSlot?.replaceChildren();
            clearPasswords(); body?.replaceChildren(); actions?.replaceChildren();
            if (dialog?.open) dialog.close();
            if (notify && id) post({ type: 'remoteOffice/close', sessionId: id });
            lastFocus?.focus?.();
        }
        /** Send exactly one response for the active host prompt and immediately erase its secret input. */
        function reply(action, fields) {
            if (!sessionId || !promptId || waiting) return;
            waiting = true;
            const message = { type: 'remoteOffice/reply', sessionId, promptId, reply: { action, ...(fields ? { fields } : {}) } };
            clearPasswords(); post(message); render();
        }
        /** Remove the active QR dialog before its login prompt, route or language is replaced. */
        function dismissScan() {
            if (!scanDialog) return;
            const popup = scanDialog;
            scanDialog = undefined;
            if (popup.open) popup.close();
            popup.remove();
        }
        /** Create a selectable public URL and report only the actual host clipboard acknowledgement. */
        function scanAddress(url, labels) {
            const row = node('div', 'remote-scan__address');
            const copyButton = node('button', 'remote-scan__copy', labels[5]); copyButton.type = 'button';
            const status = node('span', 'remote-scan__status'); status.setAttribute('role', 'status');
            copyButton.onclick = async () => {
                try { await writeClipboard(url); status.textContent = labels[6]; }
                catch { status.textContent = labels[7]; }
            };
            row.append(node('code', 'remote-scan__url', url), copyButton, status);
            return row;
        }
        /** Open one native modal above login; dismissing it returns focus to its launcher without re-rendering the form. */
        function showScan(name, file, hint, url, labels) {
            dismissScan();
            const popup = node('dialog', 'remote-office-dialog remote-scan-popup');
            scanDialog = popup; popup.setAttribute('aria-label', name);
            const header = node('header', 'remote-office-dialog__header');
            const done = node('button', 'remote-office-dialog__close', '×'); done.type = 'button';
            done.setAttribute('aria-label', t(3)); done.onclick = dismissScan;
            header.append(node('h2', 'remote-office-dialog__title', name), done);
            const content = node('div', 'remote-office-dialog__body');
            const image = node('img', 'remote-scan__image'); image.alt = name; image.draggable = false;
            image.onerror = () => image.replaceWith(node('small', 'remote-office-dialog__notice', labels[8]));
            image.src = new URL(file, scanRoot).href;
            content.append(image, node('p', 'remote-office-dialog__detail', hint));
            if (url) content.append(scanAddress(url, labels));
            popup.append(header, content); document.body.append(popup);
            popup.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismissScan(); } });
            popup.addEventListener('cancel', event => { event.preventDefault(); dismissScan(); });
            popup.showModal(); done.focus();
        }
        /** Build public QR launchers below login or bound actions; no scan posts a host reply. */
        function mobileEntries(route, sites, heading) {
            const labels = scanCopy[language] || scanCopy.en;
            const caption = heading || labels[0];
            const panel = node('section', 'remote-scan'); panel.setAttribute('aria-label', caption);
            const grid = node('div', 'remote-scan__grid');
            const entries = [[1, route + '-web.png', 4], ...(route === 'cn' ? [[2, 'cn-miniapp.jpg', 9]] : []), [3, route + '-android.png', 10]];
            for (const [label, file, hint] of entries) {
                const button = node('button', 'remote-scan__entry', labels[label]); button.type = 'button';
                button.setAttribute('aria-haspopup', 'dialog');
                button.onclick = () => showScan(labels[label], file, labels[hint], label === 1 ? sites[route] : undefined, labels);
                grid.append(button);
            }
            if (route === 'cn') {
                const name = subscribeLabels[language] || subscribeLabels.en;
                const button = node('button', 'remote-scan__entry', name); button.type = 'button';
                button.setAttribute('aria-haspopup', 'dialog');
                button.onclick = () => showScan(name, 'cn-subscription.png', name, undefined, labels);
                grid.append(button);
            }
            panel.append(node('strong', '', caption), grid, scanAddress(sites[route], labels));
            return panel;
        }
        /** Build mutually exclusive route buttons; optional presentation updates never submit the local form. */
        function choiceField(field, value, onSelect) {
            const wrapper = node('div', 'remote-office-dialog__field');
            wrapper.append(node('span', '', field.label));
            const group = node('div', 'remote-office-dialog__routes');
            group.setAttribute('role', 'radiogroup'); group.setAttribute('aria-label', field.label);
            const input = node('input'); input.type = 'hidden'; input.name = field.key;
            const choices = field.choices.slice(0, 8);
            const buttons = [];
            /** Keep one selected and keyboard-focusable button without submitting or redrawing credentials. */
            function select(index, focus) {
                input.value = choices[index].value;
                buttons.forEach((button, current) => {
                    button.setAttribute('aria-checked', String(current === index));
                    button.tabIndex = current === index ? 0 : -1;
                });
                if (onSelect) onSelect(input.value);
                if (focus) buttons[index].focus();
            }
            choices.forEach((choice, index) => {
                const button = node('button', 'remote-office-dialog__route', choice.label);
                button.type = 'button'; button.setAttribute('role', 'radio');
                button.onclick = () => select(index, false);
                button.onkeydown = event => {
                    const next = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? (index + 1) % choices.length
                        : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? (index + choices.length - 1) % choices.length
                        : event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1 : undefined;
                    if (next === undefined) return;
                    event.preventDefault(); select(next, true);
                };
                buttons.push(button); group.append(button);
            });
            if (choices.length) select(Math.max(0, choices.findIndex(choice => choice.value === value)), false);
            wrapper.append(input, group);
            return wrapper;
        }
        /** Translate only a code carried by an error prompt; leave every other detail verbatim. */
        function detailText(prompt) {
            const code = prompt.errorCode;
            if (prompt.kind !== 'error' || typeof code !== 'string' || !/^[A-Z_0-9]{3,80}$/.test(code)) return prompt.detail;
            const special = code === 'REMOTE_OFFICE_BUSY' ? t(7)
                : code === 'LOCAL_COMPUTER_CREDENTIAL_REQUIRED' || code === 'COMPUTER_ONLINE' ? savedText(2)
                : code === 'PASSWORD_REQUIRED' ? savedText(3) : undefined;
            const hint = errors[language]?.[code] || special || errors.en[code] || t(8);
            return `${hint} (${code})`;
        }
        /** Render bounded fields and route buttons, preserving non-secret selection across language redraws. */
        function render() {
            if (!dialog) return;
            title.textContent = prompt?.title || t(0); closeButton.setAttribute('aria-label', t(3));
            // Rewording an open form must not copy password values to attributes or state.
            const values = {};
            body.querySelectorAll('input').forEach(input => { if (input.type !== 'password') values[input.name] = input.value; });
            dismissScan(); scanSlot.replaceChildren();
            clearPasswords(); body.replaceChildren(); actions.replaceChildren();
            if (waiting || !prompt) { body.append(node('p', 'remote-office-dialog__notice', t(4))); return; }
            const detail = detailText(prompt);
            if (detail) {
                body.append(node('p', prompt.kind === 'error' ? 'remote-office-dialog__detail remote-office-dialog__error' : 'remote-office-dialog__detail', detail));
            }
            if (prompt.kind === 'input') {
                const form = node('form'); form.id = 'remote-office-form';
                (prompt.fields || []).slice(0, 3).forEach(field => {
                    if (field.choices) {
                        if (field.key === 'route' && prompt.scanSites) {
                            form.append(choiceField(field, values[field.key] ?? field.value, route => {
                                dismissScan(); scanSlot.replaceChildren();
                                if (route === 'cn' || route === 'global') scanSlot.append(mobileEntries(route, prompt.scanSites));
                            }));
                        } else form.append(choiceField(field, values[field.key] ?? field.value));
                        return;
                    }
                    const label = node('label', 'remote-office-dialog__field'); label.append(node('span', '', field.label));
                    const input = node('input'); input.name = field.key; input.required = true;
                    input.type = field.secret ? 'password' : field.key === 'email' ? 'email' : 'text';
                    input.maxLength = 1024;
                    input.autocomplete = field.secret ? 'current-password' : field.key === 'email' ? 'username' : 'off';
                    input.value = field.secret ? '' : values[field.key] ?? field.value ?? '';
                    label.append(input); form.append(label);
                    if (field.hint) {
                        const hint = node('small', 'remote-office-dialog__notice', field.hint);
                        hint.id = 'remote-office-hint-' + field.key;
                        input.setAttribute('aria-describedby', hint.id);
                        form.append(hint);
                    }
                });
                /** Enable host-side password reuse only while the email still matches the saved account. */
                function updateRememberedPassword() {
                    const secret = (prompt.fields || []).find(field => field.secret && field.rememberedFor);
                    const email = form.querySelector('input[name="email"]');
                    const password = form.querySelector('input[type="password"]');
                    if (!secret || !email || !password) return;
                    const matching = email.value.trim().toLowerCase() === secret.rememberedFor.toLowerCase();
                    password.required = !matching;
                    password.placeholder = matching ? savedText(0) : '';
                }
                form.querySelector('input[name="email"]')?.addEventListener('input', updateRememberedPassword);
                updateRememberedPassword();
                form.onsubmit = event => {
                    event.preventDefault(); const fields = {};
                    form.querySelectorAll('input').forEach(input => { fields[input.name] = input.value; });
                    reply('submit', fields);
                };
                body.append(form);
                if (prompt.scanSites && (prompt.fields || []).some(field => field.secret)) body.append(node('small', 'remote-office-dialog__notice', savedText(1)));
                const submitLabel = prompt.submitLabel || (prompt.scanSites ? (scanCopy[language] || scanCopy.en)[11] : t(2));
                const submit = node('button', 'remote-office-dialog__primary', submitLabel); submit.type = 'submit'; submit.setAttribute('form', form.id); actions.append(submit);
            }
            if (prompt.kind === 'info' && prompt.scanSites && (prompt.boundRoute === 'cn' || prompt.boundRoute === 'global')) {
                scanSlot.append(mobileEntries(prompt.boundRoute, prompt.scanSites, boundScanTitle[language] || boundScanTitle.en));
            }
            (prompt.options || []).slice(0, 1000).forEach(option => {
                const button = node('button', 'remote-office-dialog__choice', [option.label, option.description, option.detail].filter(Boolean).join('\n'));
                button.type = 'button'; button.onclick = () => reply(option.id); body.append(button);
            });
            (prompt.actions || []).slice(0, 8).forEach((action, index) => {
                const accountAction = action.id === 'register' || action.id === 'recover';
                // A warning recommends its first answer. A second one is the exception and must not look like the advice.
                const secondary = accountAction || prompt.kind === 'warning' && index > 0;
                const button = node('button', secondary ? '' : 'remote-office-dialog__primary', action.label); button.type = 'button';
                button.onclick = () => {
                    if (!accountAction) { reply(action.id); return; }
                    const form = body.querySelector('form');
                    // Carry only the route and email into sign-up or recovery, never the login password.
                    reply(action.id, {route:form.elements.namedItem('route').value,email:form.elements.namedItem('email').value});
                };
                actions.append(button);
            });
            if (prompt.kind !== 'input' && !(prompt.options?.length) && !(prompt.actions?.length)) {
                const okay = node('button', 'remote-office-dialog__primary', t(6)); okay.type = 'button'; okay.onclick = () => reply('dismiss'); actions.append(okay);
            }
            const cancel = node('button', '', t(1)); cancel.type = 'button'; cancel.onclick = () => close(true); actions.append(cancel);
            body.querySelector('input:not([type="hidden"]),button:not([tabindex="-1"])')?.focus();
            if (!(document.activeElement && dialog.contains(document.activeElement))) closeButton.focus();
        }
        return {
            /** Open immediately for visual feedback; the host later supplies the authoritative state. */
            open() { ensure(); if (dialog.open) { dialog.focus(); return; } lastFocus = document.activeElement; sessionId = crypto.randomUUID(); prompt = undefined; waiting = true; render(); dialog.showModal(); post({ type: 'remoteOffice/open', sessionId }); },
            /** Apply only responses belonging to the current invocation and reject stale dialogs. */
            receive(message) { if (message.sessionId !== sessionId) return; if (message.type === 'remoteOffice/done') { close(false); return; } if (message.type === 'remoteOffice/prompt' && typeof message.promptId === 'string' && message.prompt) { promptId = message.promptId; prompt = message.prompt; waiting = false; render(); } },
            /** Use the chat's selected language rather than a separate setting. */
            language(value) { if (language === value) return; language = value; render(); },
            /** Purge form credentials when the page leaves, including a hidden retained chat. */
            close() { close(true); }
        };
    };
}());
