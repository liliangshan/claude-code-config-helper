/** Local task queue panel; renders host snapshots only, never schedules a send or interprets CLI state. */
window.createChatQueuePanel = function (root, post, language, stopLabel, copyText, attachmentUI) {
    let snap, expanded = true, running = false, renderedLanguage, picked, preview, pendingPreview;
    const drafts = new Map();
    const labels = {
        en:['Queue','waiting','Pause','Resume','Skip reviewed task; resume','Edit','Remove','Save','Cancel','Add to queue','Running','Pending review','Paused','Failed','Stopped','Editing'],
        zh:['任务队列','等待','暂停','继续','已核对，跳过该项并继续','编辑','移除','保存','取消','加入队列','执行中','待核对','已暂停','失败','已停止','编辑中'],
        tw:['任務佇列','等候','暫停','繼續','已核對，略過此項並繼續','編輯','移除','儲存','取消','加入佇列','執行中','待核對','已暫停','失敗','已停止','編輯中'],
        ja:['キュー','待機','一時停止','再開','確認済み：スキップして再開','編集','削除','保存','キャンセル','キューに追加','実行中','要確認','一時停止中','失敗','停止','編集中'],
        ko:['작업 대기열','대기','일시 정지','계속','확인한 작업 건너뛰기','편집','제거','저장','취소','대기열에 추가','실행 중','확인 필요','일시 정지','실패','중지됨','편집 중'],
        fr:['File','en attente','Pause','Reprendre','Ignorer après vérification','Modifier','Retirer','Enregistrer','Annuler','Ajouter à la file','En cours','À vérifier','En pause','Échec','Arrêté','Modification'],
        de:['Warteschlange','wartend','Pausieren','Fortsetzen','Geprüft: überspringen','Bearbeiten','Entfernen','Speichern','Abbrechen','Einreihen','Läuft','Zu prüfen','Pausiert','Fehlgeschlagen','Gestoppt','In Bearbeitung']
    };
    const reasons = {
    "zh": {
        "manual": "已手动暂停或编辑已中断，请确认后继续。",
        "stopped": "任务已停止，点击继续处理后续任务。",
        "restarted": "工作区已重开，请确认后继续。",
        "untracked": "前序结果未确认，请核对后继续。",
        "failed": "任务失败，请检查后再继续。",
        "cancelled": "任务被取消，请核对后继续。",
        "remote-unavailable": "电脑与中控的连接中断，任务已保留。连接恢复后请点继续。",
        "unknown": "待核对",
        "target": "任务未发送，请在原电脑核对账号、目录和会话。",
        "stop": "停止并保持暂停",
        "succeeded": "任务完成"
    },
    "tw": {
        "manual": "已暫停或編輯中斷，請確認後繼續。",
        "stopped": "工作已停止，請按繼續處理後續項目。",
        "restarted": "工作區已重開，請確認後繼續。",
        "untracked": "前項結果未確認，請核對後繼續。",
        "failed": "工作失敗，請檢查後繼續。",
        "cancelled": "工作已取消，請核對後繼續。",
        "remote-unavailable": "電腦與中控連線中斷，工作已保留。恢復連線後請按繼續。",
        "unknown": "待核對",
        "target": "未傳送，請在原電腦核對帳號、目錄和會話。",
        "stop": "停止並保持暫停",
        "succeeded": "工作完成"
    },
    "en": {
        "manual": "Paused manually or editing interrupted. Check before resuming.",
        "stopped": "Stopped. Resume to process the remaining tasks.",
        "restarted": "Workspace reopened. Check before resuming.",
        "untracked": "Verify the previous result before resuming.",
        "failed": "Task failed. Check before resuming.",
        "cancelled": "Task cancelled. Check before resuming.",
        "remote-unavailable": "Computer disconnected. Tasks saved. Resume after reconnection.",
        "unknown": "Review required",
        "target": "Not sent. Check the original account, folder and chat.",
        "stop": "Stop and keep paused",
        "succeeded": "Task completed"
    },
    "ja": {
        "manual": "一時停止中または編集中断。確認して再開してください。",
        "stopped": "停止しました。残りは再開できます。",
        "restarted": "再起動後です。確認して再開してください。",
        "untracked": "前の結果を確認して再開してください。",
        "failed": "タスク失敗。確認して再開してください。",
        "cancelled": "キャンセル済み。確認して再開してください。",
        "remote-unavailable": "切断中。タスクは保存済みです。再接続後に再開してください。",
        "unknown": "要確認",
        "target": "未送信。元のアカウントとフォルダー、チャットを確認してください。",
        "stop": "停止して一時停止を維持",
        "succeeded": "タスク完了"
    },
    "ko": {
        "manual": "일시 정지 또는 편집 중단. 확인 후 계속하세요.",
        "stopped": "중지됨. 남은 작업은 계속할 수 있습니다.",
        "restarted": "다시 열렸습니다. 확인 후 계속하세요.",
        "untracked": "이전 결과를 확인한 후 계속하세요.",
        "failed": "작업 실패. 확인 후 계속하세요.",
        "cancelled": "작업 취소됨. 확인 후 계속하세요.",
        "remote-unavailable": "연결 끊김. 작업이 저장되었습니다. 다시 연결한 후 계속하세요.",
        "unknown": "확인 필요",
        "target": "전송되지 않음. 원래 계정, 폴더 및 대화를 확인하세요.",
        "stop": "중지 후 일시 정지 유지",
        "succeeded": "작업 완료"
    },
    "fr": {
        "manual": "Pause ou édition interrompue. Vérifiez avant de reprendre.",
        "stopped": "Arrêté. Reprenez les tâches restantes.",
        "restarted": "Espace rouvert. Vérifiez avant de reprendre.",
        "untracked": "Vérifiez le résultat précédent avant de reprendre.",
        "failed": "Échec. Vérifiez avant de reprendre.",
        "cancelled": "Tâche annulée. Vérifiez avant de reprendre.",
        "remote-unavailable": "Connexion perdue. Tâches conservées. Reprenez après reconnexion.",
        "unknown": "À vérifier",
        "target": "Non envoyé. Vérifiez le compte, le dossier et la discussion.",
        "stop": "Arrêter et rester en pause",
        "succeeded": "Tâche terminée"
    },
    "de": {
        "manual": "Pause oder Bearbeitung unterbrochen. Vor dem Fortsetzen prüfen.",
        "stopped": "Gestoppt. Zum Fortfahren fortsetzen.",
        "restarted": "Arbeitsbereich erneut geöffnet. Vor dem Fortsetzen prüfen.",
        "untracked": "Vorheriges Ergebnis vor dem Fortsetzen prüfen.",
        "failed": "Aufgabe fehlgeschlagen. Vor dem Fortsetzen prüfen.",
        "cancelled": "Abgebrochen. Vor dem Fortsetzen prüfen.",
        "remote-unavailable": "Verbindung getrennt. Aufgaben gespeichert. Nach Verbindung fortsetzen.",
        "unknown": "Prüfung nötig",
        "target": "Nicht gesendet. Konto, Ordner und Unterhaltung prüfen.",
        "stop": "Stoppen und pausiert lassen",
        "succeeded": "Aufgabe erledigt"
    }
};
    const copyLabels = {en:'Copy',zh:'复制',tw:'複製',ja:'コピー',ko:'복사',fr:'Copier',de:'Kopieren'};
    /** Use the existing chat language, including Simplified/Traditional Chinese. */
    function locale() { const k = String(language()).toLowerCase(); return /zh-(tw|hant)/.test(k) ? 'tw' : k.split('-')[0]; }
    function words() { return labels[locale()] || labels.en; }
    /** Buttons use native keyboard activation and never submit the composer. */
    function button(text, click, action) {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = text; b.onclick = click; b.dataset.queueAction = action;
        return b;
    }
    /** Add a queue label without interpreting task text as HTML. */
    function label(className, value) {
        const span = document.createElement('span');
        span.className = className; span.textContent = value;
        return span;
    }
    /** Scope picker and preview responses to the revision and view that requested them. */
    function sameTarget(a, b) { return a && b && a.queueId === b.queueId && a.itemId === b.itemId && a.revision === b.revision; }
    /** Render the same file chips as the composer, keeping edits and preview state inside this row. */
    function renderAttachments(row, item, draft) {
        const items = draft ? draft.attachments : item.attachments || [];
        if (!items.length && !draft && !item.failureReason) return;
        const target = {queueId:snap.queueId,itemId:item.itemId,revision:item.revision};
        const bar = document.createElement('div'); bar.className = 'attachment-bar task-queue__attachments';
        for (const [index, a] of items.entries()) {
            const pill = label('attachment-pill', ''); pill.title = a.name;
            const name = label('attachment-pill__label', a.name);
            pill.append(label('attachment-pill__icon', attachmentUI.badge(a.name)), name);
            if (a.image && a.resourceId) {
                const toggle = button('', () => {
                    if (sameTarget(preview,target) && preview.resourceId === a.resourceId) { preview = undefined; pendingPreview = undefined; render(); return; }
                    const requestId = crypto.randomUUID();
                    pendingPreview = {...target,requestId,resourceId:a.resourceId};
                    post({type:'queue/preview',...pendingPreview});
                }, 'preview');
                toggle.className = 'attachment-pill__label task-queue__preview-button'; toggle.textContent = a.name;
                toggle.title = attachmentUI.previewLabel(a.name); toggle.setAttribute('aria-label',toggle.title);
                toggle.setAttribute('aria-expanded',String(!!(sameTarget(preview,target) && preview.resourceId === a.resourceId)));
                name.replaceWith(toggle);
            }
            if (draft) {
                const remove = button('×', () => {
                    draft.attachments.splice(index,1);
                    if (a.resourceId && sameTarget(preview,target) && preview.resourceId === a.resourceId) preview = undefined;
                    if (a.resourceId && sameTarget(pendingPreview,target) && pendingPreview.resourceId === a.resourceId) pendingPreview = undefined;
                    render();
                }, 'remove-attachment');
                remove.className = 'attachment-pill__remove'; remove.title = attachmentUI.removeLabel(a.name);
                remove.setAttribute('aria-label',remove.title); pill.append(remove);
            }
            bar.append(pill);
        }
        if (draft) bar.append(button(attachmentUI.pickLabel(), () => {
            picked = {...target,requestId:crypto.randomUUID()};
            post({type:'queue/pick',...picked});
        }, 'pick'));
        row.append(bar);
        if (item.failureReason) row.append(label('task-queue__attachment-hint', attachmentUI.unavailableLabel()));
        if (sameTarget(preview,target)) {
            const box = document.createElement('div'); box.className = 'task-queue__preview';
            if (preview.image) attachmentUI.renderImage(box,preview.image);
            else box.append(label('task-queue__attachment-hint',attachmentUI.unavailableLabel()));
            row.append(box);
        }
    }
    /** Preserve the active edit and its caret across unrelated snapshot updates. */
    function render() {
        const w = words(), s = snap, items = s?.items || [];
        const waiting = items.filter(i => i.state === 'waiting' || i.state === 'editing');
        renderedLanguage = language();
        root.hidden = !running && !items.length && !s?.paused;
        if (root.hidden) { root.replaceChildren(); return; }
        root.setAttribute('aria-label', w[0]);
        root.dataset.collapsed = String(!expanded);
        const focus = root.contains(document.activeElement) ? document.activeElement : null;
        const focused = focus?.dataset.editId, caret = focused ? [focus.selectionStart, focus.selectionEnd] : null;
        const actionKey = focus?.dataset.queueAction, focusItem = focus?.closest('li')?.dataset.itemId;
        const bar = document.createElement('div'); bar.className = 'task-queue__bar';
        const toggle = button('', () => { expanded = !expanded; render(); }, 'toggle');
        toggle.className = 'task-queue__toggle';
        const chevron = label('task-queue__chevron', '›'); chevron.setAttribute('aria-hidden', 'true');
        toggle.append(chevron, label('task-queue__title', w[0]), label('task-queue__count', waiting.length + ' ' + w[1]));
        if (s?.paused) toggle.append(label('task-queue__paused', w[12]));
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.setAttribute('aria-controls', 'task-queue-items');
        const actions = document.createElement('div'); actions.className = 'task-queue__actions';
        if (items.length || s?.paused) {
            actions.append(button(s.unknownId ? w[4] : s.paused ? w[3] : w[2], () => post({type:s.paused?'queue/resume':'queue/pause',queueId:s.queueId,version:s.version,acknowledgeUnknown:s.unknownId}), 'pause'));
        }
        const reason = reasons[locale()] || reasons.en;
        const held = !running && items.find(i => i.state === (s?.unknownId ? 'unknown' : 'running'));
        if (held && (s.unknownId || s.idleId)) {
            const executionId = s.unknownId || s.idleId;
            actions.append(button(reason.stop, () => post({type:s.unknownId?'queue/reviewStop':'queue/stopItem',
                queueId:s.queueId,version:s.version,itemId:held.itemId,revision:held.revision,executionId}), 'hold'));
        }
        if (running) {
            const text = stopLabel();
            // A delayed second click on the previous row must not stop its newly dispatched successor.
            const active = items.find(i => i.state === 'running' || i.state === 'dispatching');
            const stop = button('', () => { if (running) post({type:'user/cancel',queueItemId:active?.itemId}); }, 'stop');
            stop.className = 'task-queue__stop';
            stop.title = text; stop.setAttribute('aria-label', text);
            const icon = label('task-queue__stop-icon', ''); icon.setAttribute('aria-hidden', 'true');
            stop.append(icon);
            actions.append(stop);
        }
        bar.append(toggle, actions);
        const list = document.createElement('ol'); list.id = 'task-queue-items'; list.hidden = !expanded;
        root.replaceChildren(bar, list);
        if (s?.paused && reason[s.paused]) {
            const note = label('task-queue__reason', reason[s.paused]);
            note.setAttribute('role','status');bar.after(note);
        }
        if (expanded) for (const i of items) {
            const row = document.createElement('li'); row.dataset.state = i.state; row.dataset.itemId = i.itemId;
            const state = i.state === 'editing' ? w[15] : i.state === 'waiting' ? w[1] : i.state === 'unknown' ? w[11] : i.state === 'failed' ? w[13] : i.state === 'cancelled' ? w[14] : w[10];
            const status = document.createElement('span'); status.className = 'task-queue__status';
            status.append(label('task-queue__sequence', '#' + i.sequence), label('task-queue__badge', state));
            row.append(status); list.append(row);
            const action = (action, text, attachments) => post({type:'queue/edit',queueId:s.queueId,action,itemId:i.itemId,revision:i.revision,text,attachments});
            const rowActions = document.createElement('div'); rowActions.className = 'task-queue__actions';
            if (i.state === 'editing' && i.editableHere !== false) {
                const previous = drafts.get(i.itemId), fresh = previous?.revision !== i.revision;
                const draft = fresh ? {revision:i.revision,text:i.text ?? '',attachments:[...(i.attachments || [])]} : previous;
                drafts.set(i.itemId,draft);
                const field = document.createElement('textarea'); field.dataset.editId = i.itemId; field.rows = 2; field.setAttribute('aria-label', w[5] + ' #' + i.sequence);
                field.value = draft.text;
                field.onkeydown = e => { if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); action('cancel'); } };
                const save = button(w[7], () => action('save',draft.text,draft.attachments.map(a => a.resourceId ? {resourceId:a.resourceId} : a)), 'save');
                const updateSave = () => { save.disabled = !draft.text.trim() && !draft.attachments.length; };
                field.oninput = () => { draft.text = field.value; updateSave(); }; updateSave();
                rowActions.append(save, button(w[8], () => action('cancel'), 'cancel'));
                row.append(rowActions, field);
                if (attachmentUI) renderAttachments(row,i,draft);
                if (focused === i.itemId) { field.focus(); field.setSelectionRange(...caret); }
                else if (fresh && !focused && !actionKey) field.focus();
            } else {
                const text = label('task-queue__text', i.text || ''); text.title = i.text || ''; row.append(text);
                if (i.state === 'waiting') {
                    rowActions.append(button(w[5], () => action('begin'), 'begin'), button(w[6], () => action('remove'), 'remove'));
                    row.append(rowActions);
                } else if (i.state === 'failed') {
                    if (i.text) rowActions.append(button(copyLabels[locale()] || copyLabels.en, () => copyText(i.text), 'copy'));
                    rowActions.append(button(w[6], () => action('remove'), 'remove'));
                    row.append(rowActions);
                }
                if (attachmentUI) renderAttachments(row,i);
            }
        }
        if (actionKey && !root.contains(document.activeElement)) {
            const same = Array.from(root.querySelectorAll('button')).find(b => b.dataset.queueAction === actionKey && b.closest('li')?.dataset.itemId === focusItem);
            (same || toggle).focus({preventScroll:true});
        }
    }
    return {
        /** Replace only monotonically newer snapshots for the same generation. */
        update(s) {
            if (s && snap?.queueId === s.queueId && s.version < snap.version) return;
            if (snap?.queueId !== s?.queueId) drafts.clear();
            snap = s;
            const current = (target, test) => s?.items.some(i => sameTarget(target,{...i,queueId:s.queueId}) && test(i));
            for (const [id,draft] of drafts) if (!current({queueId:s?.queueId,itemId:id,revision:draft.revision},i => i.state === 'editing' && i.editableHere !== false)) drafts.delete(id);
            if (!current(picked,i => i.state === 'editing' && i.editableHere !== false)) picked = undefined;
            if (!current(preview,i => i.attachments?.some(a => a.resourceId === preview.resourceId))) preview = undefined;
            if (!current(pendingPreview,i => i.attachments?.some(a => a.resourceId === pendingPreview.resourceId))) pendingPreview = undefined;
            render();
        },
        /** Settle only the matching local picker/preview; switched or cancelled edits ignore stale responses. */
        attachmentResult(m) {
            if (m.type === 'queue/picked' && sameTarget(picked,m) && picked.requestId === m.requestId) {
                picked = undefined;
                const draft = drafts.get(m.itemId);
                if (!draft) return;
                for (const a of m.attachments || []) if (a?.path && !draft.attachments.some(old => old.path === a.path)) draft.attachments.push(a);
                render();
            } else if (m.type === 'queue/previewResult' && sameTarget(pendingPreview,m) && pendingPreview.requestId === m.requestId && pendingPreview.resourceId === m.resourceId) {
                pendingPreview = undefined; preview = m; render();
            }
        },
        /** Show the stop action in the queue bar, independent of draft changes or queue availability. */
        controls(active) { if (running === active && renderedLanguage === language()) return; running = active; render(); },
        get state() { return snap; }
    };
};
