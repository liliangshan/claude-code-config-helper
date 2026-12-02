/** @file Shared, localized two-choice permissions menu for chat and setup. Only an explicit selection triggers onChoose. */
(function (global) {
    'use strict';
    const modes = ['acceptEdits', 'bypassPermissions'];
    // Field label, restricted title/description, full title/description, and the read-only label for advanced settings.
    const copy = {
        'zh-cn': ['访问权限', '受限访问', '允许常规文件编辑；执行需授权的命令或工具前会询问。', '完全访问', '以当前用户的系统权限运行命令和修改文件，跳过逐次确认。也适用于已绑定的远程工作区任务，不会提权或开启远程访问。', '沿用已有权限设置'],
        'zh-tw': ['存取權限', '受限存取', '允許一般檔案編輯；執行需要授權的命令或工具前會詢問。', '完整存取', '以目前使用者的系統權限執行命令及修改檔案，略過逐次確認。也適用於已連結的遠端工作區任務，不會提升權限或開啟遠端存取。', '沿用既有權限設定'],
        en: ['Access permissions', 'Restricted access', 'Allow routine file edits. Commands and tools that require approval still prompt you.', 'Full access', 'Run commands and edit files as the current OS user without individual approvals. This includes tasks from linked remote workspaces. It does not elevate privileges or enable remote access.', 'Use existing permission settings'],
        ja: ['アクセス権限', '制限付きアクセス', '通常のファイル編集を許可します。承認が必要なコマンドやツールは実行前に確認します。', 'フルアクセス', '現在の OS ユーザーの権限で、個別の確認なしにコマンドを実行し、ファイルを編集します。連携済みのリモートワークスペースのタスクにも適用されます。権限の昇格やリモートアクセスの有効化は行いません。', '既存の権限設定を使用'],
        ko: ['접근 권한', '제한된 접근', '일반적인 파일 편집을 허용합니다. 승인이 필요한 명령과 도구는 실행 전에 확인합니다.', '전체 접근', '현재 OS 사용자 권한으로 개별 승인 없이 명령을 실행하고 파일을 수정합니다. 연결된 원격 작업 영역의 작업에도 적용됩니다. 권한을 높이거나 원격 접속을 켜지는 않습니다.', '기존 권한 설정 사용'],
        fr: ['Autorisations', 'Accès restreint', 'Autorise les modifications courantes de fichiers. Les commandes et outils soumis à autorisation demandent confirmation.', 'Accès complet', 'Exécute les commandes et modifie les fichiers avec les droits de l’utilisateur courant, sans confirmation individuelle. Cela inclut les tâches des espaces de travail distants associés, sans élever les privilèges ni activer l’accès distant.', 'Conserver les autorisations actuelles'],
        de: ['Zugriffsrechte', 'Eingeschränkter Zugriff', 'Erlaubt übliche Dateiänderungen. Befehle und Werkzeuge, die eine Freigabe benötigen, fragen vor der Ausführung nach.', 'Vollzugriff', 'Befehle und Dateiänderungen werden ohne einzelne Rückfragen mit den Rechten des aktuellen Benutzers ausgeführt. Das gilt auch für Aufgaben aus verknüpften Remote-Arbeitsbereichen. Es werden weder Rechte erhöht noch wird der Fernzugriff aktiviert.', 'Vorhandene Berechtigungen verwenden']
    };
    /** Read only built-in translations; internal CLI identifiers are not shown as option labels. */
    function labels(language) { return copy[String(language).toLowerCase()] || copy.en; }
    let active;
    /** Remove the single top-layer menu and optionally return keyboard focus to its trigger. */
    function close(restore = true) {
        if (!active) return;
        const { dialog, trigger, position } = active; active = null;
        global.removeEventListener('resize', position);
        dialog.close(); dialog.remove(); trigger.setAttribute('aria-expanded', 'false');
        if (restore && trigger.isConnected && !trigger.disabled) trigger.focus({preventScroll:true});
    }
    /** Show the choices next to their trigger, opening upward when the bottom toolbar has insufficient space. */
    function open(trigger, language, mode, onChoose) {
        close(false);
        if (trigger.disabled) return;
        const words = labels(language), dialog = document.createElement('dialog');
        dialog.className = 'lls-access-menu'; dialog.setAttribute('aria-label', words[0]);
        const options = modes.map((value, i) => {
            const button = document.createElement('button'), title = document.createElement('strong'), detail = document.createElement('span');
            button.type = 'button'; button.className = 'lls-access-option'; button.setAttribute('aria-pressed', String(value === mode));
            title.textContent = words[1+i*2]; detail.textContent = words[2+i*2]; button.append(title,detail);
            button.onclick = () => { close(); if (!trigger.disabled && trigger.isConnected && value !== mode) onChoose(value); };
            dialog.append(button); return button;
        });
        /** Clamp the menu to the visible viewport, including narrow sidebars or a zoomed editor. */
        function position() {
            const r=trigger.getBoundingClientRect(), w=dialog.offsetWidth, h=dialog.offsetHeight, pad=8;
            dialog.style.left = Math.max(pad,Math.min(r.left,global.innerWidth-w-pad))+'px';
            const below=r.bottom+5, above=r.top-h-5;
            dialog.style.top = Math.max(pad,Math.min(below+h+pad<=global.innerHeight ? below : above, global.innerHeight-pad-h))+'px';
        }
        active = {trigger, dialog, position}; document.body.append(dialog);
        dialog.addEventListener('cancel', e => { e.preventDefault(); close(); });
        dialog.addEventListener('click', e => { if(e.target===dialog){const r=dialog.getBoundingClientRect(); if(e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) close();} });
        dialog.addEventListener('keydown', e => {
            if (!['ArrowDown','ArrowUp','Home','End'].includes(e.key)) return;
            e.preventDefault(); const i=options.indexOf(document.activeElement);
            options[e.key==='Home'?0:e.key==='End'?1:(i+1)%2].focus();
        });
        trigger.setAttribute('aria-expanded','true'); dialog.showModal(); position();
        options[Math.max(0,modes.indexOf(mode))].focus({preventScroll:true}); global.addEventListener('resize',position);
    }
    /** Update the closed label and bind a user gesture. Rendering never writes configuration. */
    function bind(trigger, language, mode, onChoose) {
        if (active?.trigger === trigger) close(false);
        const words = labels(language), i=modes.indexOf(mode), title=i<0?words[5]:words[1+i*2];
        trigger.type='button'; trigger.textContent=title; trigger.title=words[0]+': '+title;
        trigger.setAttribute('aria-label',trigger.title); trigger.setAttribute('aria-haspopup','dialog'); trigger.setAttribute('aria-expanded','false');
        trigger.onclick=()=>{ if (!trigger.disabled) open(trigger,language,mode,onChoose); };
        trigger.onkeydown=e=>{if(e.key==='ArrowDown' || e.key==='ArrowUp'){e.preventDefault();trigger.click();}};
    }
    global.llsAccessPicker = {bind, close, labels};
})(window);
