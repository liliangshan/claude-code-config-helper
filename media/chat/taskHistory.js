/** Local, read-only task results. Only the extension host chooses the workspace and reads files. */
window.createTaskHistory = function (post, copy, language) {
    const dialog = document.querySelector('[data-role="task-history"]');
    const bar = document.querySelector('[data-role="composer-shortcut-bar"]');
    if (!dialog || !bar) return;
    const words = {
        'zh-cn':['任务历史','当前工作区 · 按完成时间倒序','刷新','关闭','上一页','下一页','第 {n} 页','正在读取…','还没有任务记录','任务结束后，记录会显示在这里。','无法读取任务历史，请检查工作区信任和目录权限。','已跳过无法读取的记录。','主区','并行区','编辑器','已完成','失败','已取消','任务内容','任务结果','完成时间','附件','没有最终回复','复制','已复制','复制失败','部分内容已截断'],
        'zh-tw':['任務歷史','目前工作區 · 依完成時間排序，最新在前','重新整理','關閉','上一頁','下一頁','第 {n} 頁','讀取中…','還沒有任務記錄','任務結束後，記錄會顯示在這裡。','無法讀取任務歷史，請檢查工作區信任與目錄權限。','已略過無法讀取的記錄。','主區','並行區','編輯器','已完成','失敗','已取消','任務內容','任務結果','完成時間','附件','沒有最終回覆','複製','已複製','複製失敗','部分內容已截斷'],
        en:['Task history','This workspace · Newest first','Refresh','Close','Previous','Next','Page {n}','Loading…','No tasks yet','Finished tasks will appear here.','Cannot read history. Check workspace trust and folder permissions.','Some records could not be read.','Main','Parallel','Editor','Completed','Failed','Cancelled','Task','Result','Finished','Attachments','No final reply','Copy','Copied','Copy failed','Some content was truncated'],
        ja:['タスク履歴','このワークスペース · 完了日時の新しい順','更新','閉じる','前へ','次へ','{n} ページ','読み込み中…','タスク履歴はありません','終了したタスクがここに表示されます。','履歴を読み込めません。ワークスペースの信頼とフォルダー権限を確認してください。','読み込めない記録をスキップしました。','メイン','並列','エディター','完了','失敗','キャンセル','タスク内容','結果','完了日時','添付','最終回答なし','コピー','コピー済み','コピー失敗','一部省略'],
        ko:['작업 기록','현재 작업 영역 · 완료 시간 내림차순','새로 고침','닫기','이전','다음','{n}페이지','읽는 중…','작업 기록 없음','종료된 작업이 여기에 표시됩니다.','작업 영역 신뢰와 폴더 권한을 확인하세요.','일부 기록을 읽지 못했습니다.','기본','병렬','편집기','완료','실패','취소됨','작업 내용','결과','완료 시간','첨부','최종 답변 없음','복사','복사됨','복사 실패','일부 내용 생략'],
        fr:['Historique des tâches','Cet espace · Les plus récentes en premier','Actualiser','Fermer','Précédent','Suivant','Page {n}','Chargement…','Aucune tâche','Les tâches terminées apparaîtront ici.','Lecture impossible. Vérifiez la confiance et les droits du dossier.','Certaines entrées sont illisibles.','Principal','Parallèle','Éditeur','Terminée','Échec','Annulée','Tâche','Résultat','Fin','Pièces jointes','Aucune réponse finale','Copier','Copié','Échec de copie','Contenu tronqué'],
        de:['Aufgabenverlauf','Dieser Arbeitsbereich · Neueste zuerst','Aktualisieren','Schließen','Zurück','Weiter','Seite {n}','Wird geladen…','Keine Aufgaben','Beendete Aufgaben erscheinen hier.','Prüfen Sie das Vertrauen in den Arbeitsbereich und die Ordnerrechte.','Einige Einträge wurden übersprungen.','Hauptbereich','Parallel','Editor','Erledigt','Fehler','Abgebrochen','Aufgabe','Ergebnis','Beendet','Anhänge','Keine abschließende Antwort','Kopieren','Kopiert','Kopieren fehlgeschlagen','Inhalt gekürzt']
    };
    const replyLabels = {
        'zh-cn':'模型回复', 'zh-tw':'模型回覆', en:'Model reply', ja:'モデルの返信',
        ko:'모델 응답', fr:'Réponse du modèle', de:'Modellantwort'
    };
    // A result opens the same dialog, but does not read the workspace list unless requested.
    const resultLabels = {
        'zh-cn':['全部任务','详细结果不可用','重试','结果摘要'],
        'zh-tw':['全部任務','無法取得詳細結果','重試','結果摘要'],
        en:['All tasks','Result details unavailable','Retry','Result summary'],
        ja:['すべてのタスク','結果の詳細を取得できません','再試行','結果の要約'],
        ko:['모든 작업','상세 결과를 사용할 수 없습니다','다시 시도','결과 요약'],
        fr:['Toutes les tâches','Détails du résultat indisponibles','Réessayer','Résumé du résultat'],
        de:['Alle Aufgaben','Details nicht verfügbar','Erneut versuchen','Ergebnisübersicht']
    };
    const part = name => dialog.querySelector(`[data-history="${name}"]`);
    const list = part('list'), prev = part('prev'), next = part('next'), refresh = part('refresh'), close = part('close');
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'composer-shortcut-button task-history__trigger';
    trigger.dataset.role = 'task-history-open';
    trigger.setAttribute('aria-haspopup','dialog');
    bar.firstElementChild.after(trigger);
    const all = part('all');
    let locale, labels, pending, page, cursors = [undefined], timer, selected, returnFocus;
    const make = (tag, css, text) => {
        const el = document.createElement(tag);
        el.className = css;
        if (text !== undefined) el.textContent = text;
        return el;
    };
    function localize(lang) {
        locale = Object.hasOwn(words, lang) ? lang : 'en';
        labels = words[locale];
        dialog.querySelector('h2').textContent = trigger.title = trigger.textContent = labels[0];
        part('subtitle').textContent = labels[1];
        refresh.setAttribute('aria-label', refresh.title = labels[2]);
        close.setAttribute('aria-label', close.title = labels[3]);
        prev.textContent = labels[4]; next.textContent = labels[5];
        all.textContent = resultLabels[locale][0];
        if (dialog.open) render();
    }

    /** Never interpret a task, reply or filename as markup, a command or a navigable link. */
    function field(parent, label, text, fallback = '', action) {
        const section = make('section','task-history__field');
        const heading = make('div','task-history__heading');
        heading.append(make('h3','',label));
        if (text) {
            const button = make('button','task-history__copy',labels[23]);
            button.type = 'button';
            if (action) button.dataset.queueAction = action;
            button.setAttribute('aria-label',`${labels[23]} · ${label}`);
            button.onclick = async () => {
                try { await copy(text); button.textContent = labels[24]; }
                catch { button.textContent = labels[25]; }
                setTimeout(() => { button.textContent = labels[23]; }, 1600);
            };
            heading.append(button);
        }
        section.append(heading, make('div','task-history__text',text || fallback));
        parent.append(section);
    }
    function renderItem(item, selection) {
        const row = make('details','task-history__item');
        const summary = make('summary','task-history__summary');
        const meta = make('span','task-history__meta');
        const status = make('span','task-history__status',labels[{succeeded:15,failed:16,cancelled:17}[item.status]]);
        status.dataset.status = item.status;
        meta.append(status);
        if (selection) {
            meta.append(make('span','',`#${selection.number}`));
        } else {
            const date = new Date(item.completedAt);
            const time = make('time','',date.toLocaleString(locale,{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}));
            time.dateTime = date.toISOString();
            time.title = `${labels[20]} · ${time.textContent}`;
            time.setAttribute('aria-label',time.title);
            meta.append(make('span','',labels[{main:12,parallel:13,editor:14}[item.area]]),time);
        }
        const title = item.task.trim() || item.attachments?.join(' · ') || labels[18];
        summary.append(meta,make('span','task-history__title',title.slice(0,180)),make('span','task-history__chevron','›'));
        summary.lastChild.setAttribute('aria-hidden','true');
        row.append(summary);
        function expand() {
            if (!row.open || row.childElementCount > 1) return;
            const detail = make('div','task-history__detail');
            if (selection && !item.result) {
                const [,unavailable,retryLabel,preview] = resultLabels[locale];
                const warning = make('p','task-history__notice',unavailable);
                warning.setAttribute('role','status');
                const retry = make('button','task-history__copy',retryLabel);
                retry.type = 'button'; retry.dataset.queueAction = 'retry-result';
                retry.onclick = () => { refresh.focus(); load(); };
                detail.append(warning,retry);
                if (selection.resultPreview) field(detail,preview,selection.resultPreview,'','copy-summary');
            } else {
                if (item.task) field(detail,labels[18],item.task);
                if (item.attachments?.length) field(detail,labels[21],item.attachments.join('\n'));
                item.replies?.forEach((text, i) => field(detail,`${replyLabels[locale]} ${i + 1}`,text));
                field(detail,labels[19],item.result,labels[22],selection && 'copy-result');
                if (item.truncated) detail.append(make('p','task-history__notice',labels[26]));
            }
            row.append(detail);
        }
        row.addEventListener('toggle', expand);
        if (selection) { row.open = true; expand(); }
        return row;
    }
    function render() {
        list.replaceChildren();
        list.setAttribute('aria-busy',String(!!pending));
        const single = !!selected;
        part('subtitle').textContent = single ? `${labels[19]} · #${selected.item.number}` : labels[1];
        all.hidden = !single;
        prev.hidden = next.hidden = part('page').hidden = single;
        list.scrollTop = 0;
        if (single && !pending) {
            list.append(renderItem({task:selected.item.title || '', ...selected.detail, status:selected.item.state},selected.item));
            return;
        }
        prev.disabled = !!pending || cursors.length === 1;
        next.disabled = !!pending || !page?.next;
        part('page').textContent = pending ? labels[7] : labels[6].replace('{n}',String(cursors.length));
        if (pending || !page || !page.items.length) {
            const state = make('div','task-history__empty');
            state.setAttribute('role','status');
            if (pending) state.textContent = labels[7];
            else if (!page) state.textContent = labels[10];
            else if (page.partial) state.textContent = labels[11];
            else state.append(make('strong','',labels[8]),make('p','',labels[9]));
            list.append(state);
        } else {
            if (page.partial) list.append(make('p','task-history__notice',labels[11]));
            list.append(...page.items.map(item => renderItem(item)));
        }
    }
    function receive(message) {
        if (!dialog.open || !pending || message.requestId !== pending) return;
        if (selected) {
            if (message.type !== 'queue/resultDetail' || !Object.keys(selected.target).every(k => message[k] === selected.target[k])) return;
            const value = message.detail;
            if (typeof value?.task === 'string' && typeof value.result === 'string' && value.result.trim()) {
                selected.detail = {task:value.task || selected.item.title || '', result:value.result, truncated:value.truncated === true};
            }
        } else {
            if (message.type !== 'queue/historyPage') return;
            page = message.page;
        }
        clearTimeout(timer);
        pending = undefined;
        render();
    }
    function load() {
        clearTimeout(timer);
        const requestId = crypto.randomUUID();
        pending = requestId;
        page = undefined;
        if (selected) selected.detail = undefined;
        render();
        if (selected) {
            const target = selected.target;
            timer = setTimeout(() => receive({type:'queue/resultDetail',requestId,...target,detail:null}), 15000);
            post({type:'queue/result',requestId,...target});
        } else {
            timer = setTimeout(() => receive({type:'queue/historyPage',requestId,page:null}), 10000);
            post({type:'queue/history',requestId,before:cursors.at(-1)});
        }
    }
    function reset() {
        clearTimeout(timer);
        pending = page = selected = undefined;
        cursors = [undefined];
        list.replaceChildren();
        if (dialog.open) dialog.close();
        // Restore synchronously: a delayed close event must not steal a later keystroke.
        if (returnFocus) {
            const origin = returnFocus() || trigger;
            returnFocus = undefined;
            origin.focus({preventScroll:true});
        }
    }
    function open(selection, focus = () => trigger) {
        if (dialog.open) return;
        selected = selection;
        returnFocus = focus;
        cursors = [undefined];
        dialog.showModal();
        load();
    }
    function queueChanged(snapshot) {
        if (!selected) return;
        const {queueId,batchId,itemId} = selected.target;
        if (snapshot?.queueId !== queueId || snapshot.batch?.id !== batchId ||
            !snapshot.batch.rows.some(row => row.itemId === itemId && row.canReadDetail)) reset();
    }
    localize(language);
    trigger.onclick = () => open();
    close.onclick = reset;
    dialog.addEventListener('cancel', event => { event.preventDefault(); reset(); });
    dialog.addEventListener('close', () => { if (!dialog.open) reset(); });
    all.onclick = () => { selected = undefined; close.focus(); load(); };
    refresh.onclick = () => { cursors = [undefined]; load(); };
    prev.onclick = () => { if (!pending && cursors.length > 1) { cursors.pop(); load(); } };
    next.onclick = () => { if (!pending && page?.next) { cursors.push(page.next); load(); } };
    return {receive, reset, queueChanged, openResult:(target,item,focus) => open({target,item},focus),
        language:lang => { if (lang !== locale) localize(lang); }};
};
