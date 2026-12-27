/** Local task queue panel; renders host snapshots only, never schedules a send or interprets CLI state. */
window.createChatQueuePanel = function (root, post, language, stopLabel, copyText, attachmentUI, openResult) {
    let snap, expanded = false, running = false, renderedLanguage, picked, preview, pendingPreview;
    const drafts = new Map();
    let savedScroll = 0, response;
    const responseLabels = {zh:'模型最后响应时间',tw:'模型最後回應時間',en:'Last model response',ja:'モデルの最終応答時刻',
        ko:'모델의 마지막 응답 시간',fr:'Dernière réponse du modèle',de:'Letzte Modellantwort'};
    const batchLabels = {
        zh:{done:'已完成', all:'全部完成', ended:'已结束', sending:'派发中', skipped:'已跳过', unknown:'结果未知',
            previous:'之前失败的任务', attachment:'附件任务', empty:'无文本结果', show:'查看结果',
            summary:'复制摘要', original:'复制原文', preview:'预览附件', missing:'附件不可用，请检查附件。'},
        tw:{done:'已完成', all:'全部完成', ended:'已結束', sending:'派發中', skipped:'已略過', unknown:'結果未知',
            previous:'先前失敗的任務', attachment:'附件任務', empty:'無文字結果', show:'檢視結果',
            summary:'複製摘要', original:'複製原文', preview:'預覽附件', missing:'附件無法使用，請檢查附件。'},
        en:{done:'Completed', all:'All completed', ended:'Finished', sending:'Dispatching', skipped:'Skipped', unknown:'Outcome unknown',
            previous:'Earlier failed tasks', attachment:'Attachment task', empty:'No text result', show:'View result',
            summary:'Copy summary', original:'Copy prompt', preview:'Preview attachment', missing:'Attachment unavailable. Check the file.'},
        ja:{done:'完了', all:'すべて完了', ended:'終了', sending:'送信中', skipped:'スキップ済み', unknown:'結果不明',
            previous:'以前失敗したタスク', attachment:'添付ファイルのタスク', empty:'テキスト結果なし', show:'結果を表示',
            summary:'要約をコピー', original:'原文をコピー', preview:'添付ファイルをプレビュー', missing:'添付ファイルを確認してください。'},
        ko:{done:'완료', all:'모두 완료', ended:'종료', sending:'전송 중', skipped:'건너뜀', unknown:'결과 알 수 없음',
            previous:'이전에 실패한 작업', attachment:'첨부 파일 작업', empty:'텍스트 결과 없음', show:'결과 보기',
            summary:'요약 복사', original:'원문 복사', preview:'첨부 파일 미리 보기', missing:'첨부 파일을 확인하세요.'},
        fr:{done:'Terminée', all:'Tout est terminé', ended:'File terminée', sending:'Envoi', skipped:'Ignorée', unknown:'Résultat inconnu',
            previous:'Échecs précédents', attachment:'Tâche avec pièce jointe', empty:'Aucun résultat texte', show:'Voir le résultat',
            summary:'Copier le résumé', original:'Copier la demande', preview:'Aperçu de la pièce jointe', missing:'Pièce jointe indisponible. Vérifiez le fichier.'},
        de:{done:'Erledigt', all:'Alle erledigt', ended:'Beendet', sending:'Wird gesendet', skipped:'Übersprungen', unknown:'Ergebnis unbekannt',
            previous:'Frühere fehlgeschlagene Aufgaben', attachment:'Aufgabe mit Anhang', empty:'Kein Textergebnis', show:'Ergebnis anzeigen',
            summary:'Kurzfassung kopieren', original:'Aufgabentext kopieren', preview:'Anhang anzeigen', missing:'Anhang nicht verfügbar. Bitte Datei prüfen.'}
    };
    const summaryOnly = {zh:'仅有摘要',tw:'僅有摘要',en:'Summary only',ja:'要約のみ',ko:'요약만 제공',
        fr:'Résumé uniquement',de:'Nur Kurzfassung'};
    const batchWords = () => batchLabels[locale()] || batchLabels.en;
    // Keep this node mounted across snapshot updates so only changes to the short
    // progress text are announced, never the full task list or result contents.
    const notice = document.createElement('span');
    notice.className = 'task-queue__notice';
    notice.setAttribute('role','status');
    notice.setAttribute('aria-atomic','true');
    const labels = {
        en:['Task queue','waiting','Pause','Resume','Skip reviewed task; resume','Edit','Remove','Save','Cancel','Add to queue','Running','Pending review','Paused','Failed','Stopped','Editing'],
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
    /** Short text on the live stop control; its tooltip retains the full response-specific label. */
    const stopLabels = {en:'Stop task',zh:'停止任务',tw:'停止任務',ja:'タスクを停止',ko:'작업 중지',fr:'Arrêter la tâche',de:'Aufgabe stoppen'};
    let confirmStop;
    const recoveryLabels = {
        zh:['强制继续','强制终止','确认终止','终止重试','终止当前任务？已执行的操作不会撤销。若队列未暂停，将继续下一条。'],
        tw:['強制繼續','強制終止','確認終止','終止重試','終止目前任務？已執行的操作不會復原。若佇列未暫停，將繼續下一項。'],
        en:['Force continue','Force stop','Confirm stop','End retry','Stop this task? Changes cannot be undone. The next task starts unless paused.'],
        ja:['強制続行','強制終了','終了する','再試行を終了','終了しますか？操作は元に戻せません。一時停止中でなければ次に進みます。'],
        ko:['강제 계속','강제 종료','종료 확인','재시도 중지','종료할까요? 작업은 되돌릴 수 없습니다. 일시 중지가 아니면 다음 작업을 시작합니다.'],
        fr:['Forcer la reprise','Forcer l’arrêt','Confirmer l’arrêt','Arrêter les essais','Arrêter la tâche ? Les actions sont irréversibles. La suite démarre sauf en pause.'],
        de:['Fortsetzen erzwingen','Abbruch erzwingen','Abbruch bestätigen','Wiederholung beenden','Aufgabe stoppen? Änderungen bleiben bestehen. Ohne Pause startet die nächste Aufgabe.']
    };
    const continueHints = {
        zh:'继续当前任务：只发送「继续」，不重发原文或附件', tw:'繼續目前任務：只傳送「继续」，不重送原文或附件',
        en:'Continue the current task without resending its prompt or files', ja:'元の指示や添付ファイルを再送せずに現在のタスクを再開',
        ko:'원문이나 첨부 파일을 다시 보내지 않고 현재 작업 계속', fr:'Reprendre la tâche en cours sans renvoyer la demande ni les fichiers',
        de:'Aktuelle Aufgabe fortsetzen, ohne Text oder Anhänge erneut zu senden'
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
                toggle.title = `${batchWords().preview}: ${a.name}`; toggle.setAttribute('aria-label',toggle.title);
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
        if (item.failureReason) row.append(label('task-queue__attachment-hint', batchWords().missing));
        if (sameTarget(preview,target)) {
            const box = document.createElement('div'); box.className = 'task-queue__preview';
            if (preview.image) attachmentUI.renderImage(box,preview.image);
            else box.append(label('task-queue__attachment-hint',batchWords().missing));
            row.append(box);
        }
    }
    // Match task-flow status dots without treating a completed row as an executable queue item.
    function statusText(state) {
        const w = words(), b = batchWords();
        return ({waiting:w[1], editing:w[15], dispatching:b.sending, running:w[10], unknown:w[11],
            failed:w[13], cancelled:w[14], skipped:b.skipped, succeeded:b.done})[state] || w[11];
    }
    function batchSummary(batch) {
        const b = batchWords();
        if (batch.phase === 'complete') return b.all;
        if (batch.phase === 'ended') {
            const counts = new Map();
            for (const row of batch.rows) if (row.state !== 'succeeded') counts.set(row.state, (counts.get(row.state) || 0) + 1);
            return [b.ended, ...Array.from(counts, ([state,n]) => `${statusText(state)} ${n}`)].join(' · ');
        }
        const current = batch.rows.find(i => i.itemId === batch.currentItemId);
        return current ? `#${current.number} ${current.title || b.attachment}` : '';
    }
    /** Local wall time of the last model output, not elapsed time or the last render. */
    function paintResponse(clock) {
        const at = response?.receivedAt;
        const date = at && new Date(at);
        const text = date ? [date.getHours(),date.getMinutes(),date.getSeconds()]
            .map(n=>String(n).padStart(2,'0')).join(':') : '--:--:--';
        clock.textContent = text;
        clock.title = responseLabels[locale()] || responseLabels.en;
        clock.setAttribute('aria-label',`${clock.title}: ${text}`);
    }
    function rememberResponse(value) {
        if (!value || !Number.isSafeInteger(value.receivedAt) || value.receivedAt <= 0 || value.receivedAt > 8640000000000000
            || !snap?.items.some(i => i.itemId === value.itemId && i.state === 'running')
            || (response && value.receivedAt <= response.receivedAt)) return false;
        response = {itemId:value.itemId, receivedAt:value.receivedAt};
        return true;
    }
    function batchStatus(row, state) {
        const active = state === 'running' || state === 'dispatching';
        const modifier = active ? 'in_progress' : state === 'succeeded' ? 'completed' : state === 'failed' ? 'blocked' : 'pending';
        row.className = `taskFlowTodoItem_07S1Yg taskFlowTodoItem_07S1Yg--${modifier} task-queue__row`;
        const status = label('task-flow__status', '');
        const mark = {succeeded:'✓',failed:'!',unknown:'?',cancelled:'−',skipped:'–',editing:'…'}[state];
        const dot = label('taskFlowTodoStatusDot_07S1Yg', mark || '');
        dot.setAttribute('aria-hidden','true');
        status.append(dot, statusText(state));
        return status;
    }

    /** Open the exact batch row, never a history match by title or display number. */
    function renderResult(body, actions, item) {
        const b = batchWords();
        const summary = item.resultPreview || (item.state === 'skipped' ? b.unknown : item.state === 'succeeded' ? b.empty : '');
        if (summary) {
            const previewText = label('taskFlowTodoItemDesc_07S1Yg task-queue__summary',summary + (item.previewTruncated ? '…' : ''));
            body.append(previewText);
        }
        if (item.canReadDetail) {
            const target = {queueId:snap.queueId, batchId:snap.batch.id, itemId:item.itemId};
            const view = button(b.show, () => openResult(target, item, () => {
                if (snap?.queueId !== target.queueId || snap?.batch?.id !== target.batchId) return;
                // A sibling's progress may have replaced the original button while the dialog was open.
                return Array.from(root.querySelectorAll('[data-queue-action="result"]'))
                    .find(el => el.closest('li')?.dataset.itemId === target.itemId);
            }), 'result');
            view.setAttribute('aria-haspopup','dialog');
            actions.append(view);
        } else if (item.resultPreview) {
            body.append(label('task-history__notice',summaryOnly[locale()] || summaryOnly.en));
            actions.append(button(b.summary,()=>copyText(item.resultPreview),'copy-summary'));
        }
    }

    /** Keep the active editor and the reader's position across unrelated snapshots. */
    function render(reset = false) {
        const w = words(), b = batchWords(), s = snap, items = s?.items || [];
        const batch = s?.batch?.rows?.length ? s.batch : undefined;
        // Batch rows carry presentation only. The live FIFO is the sole authority for controls.
        const live = new Map(items.map(item => [item.itemId,item]));
        const waiting = items.filter(i => i.state === 'waiting' || i.state === 'editing').length;
        const active = items.find(i => i.state === 'running' || i.state === 'dispatching');
        const review = items.find(i => i.state === 'unknown');
        const total = batch ? batch.total : waiting + (running || active || review ? 1 : 0);
        const count = batch ? `${batch.completed}/${total}` : String(total);
        renderedLanguage = language();
        root.toggleAttribute('data-batch', !!batch);
        root.hidden = !batch && !running && !items.length && !s?.paused;
        if (root.hidden) { expanded = false; savedScroll = 0; root.dataset.collapsed = 'true'; root.replaceChildren(); return; }
        root.setAttribute('aria-label', w[0]);
        root.dataset.collapsed = String(!expanded);
        const oldList = root.querySelector('ol');
        if (reset) savedScroll = 0;
        else if (oldList && !oldList.hidden) savedScroll = oldList.scrollTop;
        const anchor = !reset && expanded && oldList && !oldList.hidden && savedScroll > 0
            ? Array.from(oldList.children).find(el => el.dataset.itemId && el.offsetTop + el.offsetHeight > savedScroll) : null;
        const offset = anchor ? anchor.offsetTop - savedScroll : 0;
        const focus = root.contains(document.activeElement) ? document.activeElement : null;
        const focused = focus?.dataset.editId, caret = focused ? [focus.selectionStart, focus.selectionEnd, focus.selectionDirection] : null;
        const actionKey = focus?.dataset.queueAction, focusItem = focus?.closest('li')?.dataset.itemId;
        const bar = document.createElement('div'); bar.className = 'task-queue__bar';
        const toggle = button('', () => { expanded = !expanded; render(); }, 'toggle');
        toggle.className = 'task-panel__toggle task-queue__toggle';
        const chevron = label('task-panel__chevron', ''); chevron.setAttribute('aria-hidden', 'true');
        toggle.append(chevron, label('task-panel__heading', w[0]), label('task-panel__count task-queue__count', count));
        if (batch && (!expanded || batch.phase !== 'active')) {
            const summary = label('task-flow__current',batchSummary(batch));
            summary.title = summary.textContent;
            toggle.append(summary);
        }
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.setAttribute('aria-controls', 'task-queue-items');
        bar.append(toggle);
        if (s?.paused) bar.append(label('task-queue__paused', w[12]));
        const actions = document.createElement('div'); actions.className = 'task-queue__actions';
        const recovery = !running && s?.recovery;
        const selected = recovery && live.get(recovery.itemId);
        const recover = selected && selected.revision===recovery.revision && ['running','unknown','failed'].includes(selected.state);
        const labels = recoveryLabels[locale()] || recoveryLabels.en;
        const confirming = recover && recovery.forceId && confirmStop===s;
        if (!confirming && !recovery?.retry && (active || waiting || review || s?.paused)) {
            const control = button(s.unknownId ? w[4] : s.paused ? w[3] : w[2], () => post({type:s.paused?'queue/resume':'queue/pause',queueId:s.queueId,version:s.version,acknowledgeUnknown:s.unknownId}), 'pause');
            control.className = s.paused ? 'task-queue__resume' : 'task-queue__pause';
            actions.append(control);
        }
        const reason = reasons[locale()] || reasons.en;
        const held = !running && items.find(i => i.state === (s?.unknownId ? 'unknown' : 'running'));
        if (recover) {
            const target={queueId:s.queueId,version:s.version,itemId:selected.itemId,revision:selected.revision};
            const send=(type,attemptId)=>{
                if (running || snap!==s || !attemptId) return;
                confirmStop=undefined;
                for(const control of actions.querySelectorAll('button')) control.disabled=true;
                post({type,...target,attemptId});
            };
            if (confirming) {
                actions.append(button(w[8],()=>{confirmStop=undefined;render();},'cancel-force'));
            } else if (recovery.continueId) {
                const follow=button(labels[0],()=>send('queue/forceContinue',recovery.continueId),'force-continue');
                follow.className='task-queue__resume';follow.title=continueHints[locale()] || continueHints.en;
                actions.append(follow);
            }
            if (recovery.forceId) {
                const stop=button(labels[confirming?2:recovery.retry?3:1],()=>{
                    if (running || snap!==s) return;
                    if (confirming && confirmStop===s) send('queue/forceNext',recovery.forceId);
                    else { confirmStop=s; render(); }
                },confirming?'confirm-force':'ask-force');
                stop.className='task-queue__stop';actions.append(stop);
            }
        }
        if (held && !confirming && !recovery?.forceId && (s.unknownId || s.idleId)) {
            const executionId = s.unknownId || s.idleId;
            const target = {queueId:s.queueId,version:s.version,itemId:held.itemId,revision:held.revision,executionId};
            if (s.unknownId && s.canContinue && !recovery?.continueId) {
                const follow = button(w[3], () => post({type:'queue/continueItem',...target}), 'continue');
                follow.className = 'task-queue__resume';
                follow.title = continueHints[locale()] || continueHints.en;
                actions.append(follow);
            } else {
                actions.append(button(reason.stop, () => post({type:s.unknownId?'queue/reviewStop':'queue/stopItem',...target}), 'hold'));
            }
        }
        if (running) {
            const text = stopLabel();
            // A delayed second click on the previous row must not stop its newly dispatched successor.
            const stop = button('', () => { if (running) post({type:'user/cancel',queueItemId:active?.itemId}); }, 'stop');
            stop.className = 'task-queue__stop';
            stop.title = text; stop.setAttribute('aria-label', text);
            stop.textContent = stopLabels[locale()] || stopLabels.en;
            actions.append(stop);
        }
        bar.append(actions);
        const list = document.createElement('ol'); list.id = 'task-queue-items'; list.hidden = !expanded;
        list.tabIndex = 0;
        // Keep the live region in the document when rebuilding controls and rows.
        if (!notice.isConnected) root.replaceChildren(notice);
        while (notice.nextSibling) notice.nextSibling.remove();
        root.append(bar, list);
        const progressText = batch ? `${w[0]} · ${b.done} ${count}${batch.phase === 'ended' ? ' · ' + batchSummary(batch) : ''}` : '';
        if (notice.textContent !== progressText) notice.textContent = progressText;
        if (batch && total > 0) {
            const meter = document.createElement('progress');
            meter.className = 'task-flow__meter';
            meter.max = total; meter.value = batch.completed;
            meter.title = `${b.done} · ${count}`;
            meter.setAttribute('aria-label', b.done);
            meter.setAttribute('aria-valuetext', count);
            bar.after(meter);
        }
        if (confirming || (s?.paused && reason[s.paused])) {
            const note = label('task-queue__reason', confirming ? labels[4] : reason[s.paused]);
            note.setAttribute('role','status');list.before(note);
        }
        const rows = new Map();
        let newEditor;
        function addRow(i, entry, earlier = false) {
            const item = entry || i;
            const row = document.createElement('li'); row.dataset.state = item.state; row.dataset.itemId = item.itemId;
            const number = entry ? entry.number : i.sequence;
            rows.set(item.itemId,row);
            if (entry) {
                row.value = number;
                row.append(batchStatus(row,entry.state));
            } else {
                const status = label('task-queue__status', '');
                if (!earlier) status.append(label('task-queue__sequence', '#' + number));
                status.append(label('task-queue__badge',statusText(i.state)));
                row.append(status);
            }
            if (i?.state === 'running' && item.state === 'running') {
                const clock = label('task-queue__response-time','');
                paintResponse(clock);
                row.firstElementChild.append(clock);
            }
            list.append(row);
            const action = (action, text, attachments) => post({type:'queue/edit',queueId:s.queueId,action,itemId:i.itemId,revision:i.revision,text,attachments});
            const rowActions = document.createElement('div'); rowActions.className = 'task-queue__actions';
            if (i?.state === 'editing' && i.editableHere !== false) {
                if (entry) row.append(label('task-queue__sequence', '#' + number));
                const previous = drafts.get(i.itemId), fresh = previous?.revision !== i.revision;
                const draft = fresh ? {revision:i.revision,text:i.text ?? '',attachments:[...(i.attachments || [])]} : previous;
                drafts.set(i.itemId,draft);
                const field = document.createElement('textarea'); field.dataset.editId = i.itemId; field.rows = 2; field.setAttribute('aria-label', w[5] + ' #' + number);
                field.value = draft.text;
                field.onkeydown = e => { if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); action('cancel'); } };
                const save = button(w[7], () => action('save',draft.text,draft.attachments.map(a => a.resourceId ? {resourceId:a.resourceId} : a)), 'save');
                const updateSave = () => { save.disabled = !draft.text.trim() && !draft.attachments.length; };
                field.oninput = () => { draft.text = field.value; updateSave(); }; updateSave();
                rowActions.append(save, button(w[8], () => action('cancel'), 'cancel'));
                row.append(rowActions, field);
                if (attachmentUI) renderAttachments(row,i,draft);
                if (focused === i.itemId) {
                    field.focus({preventScroll:true}); field.setSelectionRange(...caret); field.scrollTop = focus.scrollTop;
                } else if (fresh && !focused && (actionKey === 'begin' && focusItem === i.itemId || !actionKey && document.activeElement === document.body)) {
                    newEditor = field;
                }
                return;
            }
            if (entry) {
                const body = label('taskFlowTodoText_07S1Yg','');
                const title = label('taskFlowTodoItemTitle_07S1Yg','');
                title.append(label('task-queue__sequence', '#' + number), ' ', entry.title || b.attachment);
                title.title = entry.title || b.attachment;
                body.append(title);
                row.append(body,rowActions);
                if (['succeeded','failed','skipped'].includes(entry.state)) renderResult(body,rowActions,entry);
            } else {
                const text = label('task-queue__text', i.text || b.attachment);
                text.title = i.text || b.attachment; row.append(text,rowActions);
            }
            if (i?.state === 'waiting') {
                rowActions.append(button(w[5], () => action('begin'), 'begin'), button(w[6], () => action('remove'), 'remove'));
            } else if (i?.state === 'failed') {
                if (i.text) rowActions.append(button(batch ? b.original : copyLabels[locale()] || copyLabels.en, () => copyText(i.text), 'copy'));
                rowActions.append(button(w[6], () => action('remove'), 'remove'));
            }
            if (!rowActions.childElementCount) rowActions.remove();
            if (i && attachmentUI) renderAttachments(row,i);
        }
        if (expanded) {
            if (batch) {
                for (const entry of batch.rows) addRow(live.get(entry.itemId),entry);
                const failures = items.filter(i => !rows.has(i.itemId) && i.state === 'failed' && (i.text || i.attachments?.length));
                if (failures.length) {
                    const heading = document.createElement('li');
                    heading.className = 'task-queue__previous'; heading.setAttribute('role','presentation');
                    heading.textContent = b.previous; list.append(heading);
                    for (const i of failures) addRow(i,null,true);
                }
            } else {
                for (const i of items) addRow(i);
            }
            const retained = anchor && rows.get(anchor.dataset.itemId);
            list.scrollTop = retained ? retained.offsetTop - offset : savedScroll;
        }
        if (newEditor) newEditor.focus();
        else if (oldList && focus === oldList && expanded) list.focus({preventScroll:true});
        else if (actionKey && !root.contains(document.activeElement)) {
            const same = Array.from(root.querySelectorAll('button')).find(btn => btn.dataset.queueAction === actionKey && btn.closest('li')?.dataset.itemId === focusItem);
            (same || toggle).focus({preventScroll:true});
        }
    }
    return {
        /** Patch just the clock; do not disturb a draft, selection or the list's scroll position. */
        modelResponse(message) {
            if (message.queueId !== snap?.queueId || !rememberResponse(message)) return;
            const clock = root.querySelector('.task-queue__response-time');
            if (clock) paintResponse(clock);
        },
        /** Replace only monotonically newer snapshots for the same generation. */
        update(s) {
            if (s && snap?.queueId === s.queueId && s.version < snap.version) return;
            const reset = snap?.queueId !== s?.queueId || snap?.batch?.id !== s?.batch?.id;
            if (reset) {
                drafts.clear();
                picked = preview = pendingPreview = undefined;
                expanded = !!s?.batch?.rows?.length;
            }
            confirmStop=undefined;
            snap = s;
            if (reset || (response && !s?.items.some(i => i.itemId === response.itemId && i.state === 'running'))) response = undefined;
            rememberResponse(s?.response);
            const current = (target, test) => s?.items.some(i => sameTarget(target,{...i,queueId:s.queueId}) && test(i));
            for (const [id,draft] of drafts) if (!current({queueId:s?.queueId,itemId:id,revision:draft.revision},i => i.state === 'editing' && i.editableHere !== false)) drafts.delete(id);
            if (!current(picked,i => i.state === 'editing' && i.editableHere !== false)) picked = undefined;
            if (!current(preview,i => i.attachments?.some(a => a.resourceId === preview.resourceId))) preview = undefined;
            if (!current(pendingPreview,i => i.attachments?.some(a => a.resourceId === pendingPreview.resourceId))) pendingPreview = undefined;
            render(reset);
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
        controls(active) { if (running === active && renderedLanguage === language()) return; confirmStop=undefined; running = active; render(); },
        get state() { return snap; }
    };
};
