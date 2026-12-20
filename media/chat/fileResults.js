/** File-assistant presentation only. Never parse chat text, synthesize an anchor URL, or send it back to the CLI. */
(function () {
    'use strict';
    const words = {
        en:['File assistant','File uploaded','Uploaded, but no link is available','Upload status unknown','Upload failed','Upload verified','Link expired','Link unavailable. Ask to resend it.','Expires','Copy URL','URL copied','Copy failed. Select the URL to copy it manually.'],
        'zh-cn':['文件助手','文件上传成功','已上传，未取得可用公网路径','上传状态未知','上传失败','已核对上传状态','链接已过期','链接不可用，请要求重发','有效期至','复制公网路径','公网路径已复制','复制失败，请选中地址手动复制'],
        'zh-tw':['檔案助理','檔案上傳成功','已上傳，未取得可用的公開網址','上傳狀態未知','上傳失敗','已核對上傳狀態','連結已過期','連結無法使用，請要求重新傳送','有效期限','複製公開網址','已複製公開網址','複製失敗，請選取網址手動複製'],
        ja:['ファイルアシスタント','アップロード完了','アップロード済みですが、リンクがありません','アップロード状況は不明です','アップロード失敗','アップロード確認済み','リンクの期限切れ','リンクを再送するよう依頼してください','有効期限','URL をコピー','URL をコピーしました','コピーできません。URL を選択して手動でコピーしてください。'],
        ko:['파일 도우미','파일 업로드 완료','업로드했으나 링크를 받지 못했습니다','업로드 상태 알 수 없음','업로드 실패','업로드 확인됨','링크 만료','링크 재전송을 요청하세요','만료','URL 복사','URL 복사됨','복사 실패. URL을 선택해 직접 복사하세요.'],
        fr:['Assistant de fichiers','Fichier téléversé','Fichier téléversé, lien indisponible','État inconnu','Échec du téléversement','Téléversement vérifié','Lien expiré','Lien indisponible. Demandez un nouvel envoi.','Expire le','Copier l’URL','URL copiée','Échec de la copie. Sélectionnez et copiez l’URL manuellement.'],
        de:['Dateiassistent','Datei hochgeladen','Hochgeladen, aber kein Link verfügbar','Uploadstatus unbekannt','Upload fehlgeschlagen','Upload bestätigt','Link abgelaufen','Link nicht verfügbar. Bitte erneut anfordern.','Gültig bis','URL kopieren','URL kopiert','Kopieren fehlgeschlagen. URL markieren und manuell kopieren.']
    };
    const statuses = ['ready','uploaded_no_link','unknown','failed','verified','expired','unavailable'];
    function element(tag, cls, text) {
        const node = document.createElement(tag); node.className = cls;
        if (text !== undefined) node.textContent = text;
        return node;
    }
    function valid(f) {
        if (!f || f.version !== 1 || !statuses.includes(f.status) || typeof f.name !== 'string' || !f.name || f.name.length>180
            || !Number.isSafeInteger(f.size) || f.size<=0 || !['public','signed'].includes(f.access)) return false;
        if (f.status!=='ready') return !f.url;
        if (typeof f.url!=='string' || !f.url.startsWith('https://') || f.url.length>4096 || /[\s\\<>"`#\p{Cc}]/u.test(f.url)) return false;
        try {
            const parsed=new URL(f.url);
            return !parsed.username && !parsed.password && (f.access==='signed'
                ? !!parsed.search && Number.isSafeInteger(f.expiresAt) && f.expiresAt>0 && f.expiresAt<8.64e15
                : !parsed.search && f.expiresAt===null);
        } catch {return false;}
    }
    window.createFileResultsUi = function ({root,post,language,icon,copied,toast,following,follow}) {
        const rows=new Map(), nodes=new Map(), pending=new Map();
        let view, timer, observing=false;
        const labels=()=>words[language()] || words.en;
        const anchorSelector='[data-tool-name="mcp__llsccaiFileAssistant__upload_file"][data-segment-id]';
        function request(row,button) {
            const f=row.fileResult;
            if (!button.isConnected || rows.get(row.id)!==row || pending.has(row.id)) return;
            if (!f.url || (f.expiresAt && f.expiresAt<=Date.now())) {render();return;}
            const requestId=crypto.randomUUID();
            const timeout=setTimeout(()=>finish({id:row.id,requestId,ok:false}),7000);
            pending.set(row.id,{requestId,button,timeout});
            post({type:'fileAssistant/copy',view,id:row.id,requestId});
        }
        function finish(message) {
            const entry=pending.get(message.id);
            if (!entry || entry.requestId!==message.requestId) return;
            clearTimeout(entry.timeout); pending.delete(message.id);
            if (!entry.button.isConnected) return;
            const ok=message.ok===true;
            if (!ok) entry.button.innerHTML=icon();
            toast(ok?'success':'error',labels()[ok?10:11]);
            if (ok) {
                entry.button.innerHTML=copied();
                setTimeout(()=>{if (entry.button.isConnected) entry.button.innerHTML=icon();},1500);
            }
        }
        function build(row) {
            const f=row.fileResult,l=labels(),locale=language();
            const article=element('article','file-result');article.dataset.fileResultId=row.id;
            const header=element('div','file-result__title');
            const size=f.size<1024 ? `${f.size} B` : (f.size/(f.size>=1048576?1048576:1024)).toLocaleString(locale,{maximumFractionDigits:1})+(f.size>=1048576?' MiB':' KiB');
            const time=new Date(row.createdAt);
            const meta=element('small','',size+' · '+time.toLocaleTimeString(locale,{hour:'2-digit',minute:'2-digit'}));
            meta.title=time.toLocaleString(locale);
            header.append(element('strong','',l[0]+' · '+l[1+statuses.indexOf(f.status)]),element('span','',f.name),meta);
            article.append(header);
            if (f.status!=='ready') return article;
            const line=element('div','file-result__line');
            const url=element('span','file-result__url',f.url);
            url.setAttribute('role','button');url.tabIndex=0;url.title=l[9];url.dir='ltr';
            const button=element('button','copyButton_CEmTFw');button.type='button';
            button.innerHTML=icon();button.title=l[9];button.setAttribute('aria-label',l[9]);
            button.onclick=()=>request(row,button);
            url.onclick=()=>{if (window.getSelection()?.isCollapsed!==false) request(row,button);};
            url.onkeydown=event=>{if (event.key==='Enter'||event.key===' ') {event.preventDefault();event.stopPropagation();request(row,button);}};
            line.append(url,button);article.append(line);
            if (f.expiresAt) {
                const expires=new Date(f.expiresAt);
                const label=element('time','file-result__expiry',l[8]+' '+expires.toLocaleString(locale,{timeZoneName:'short'}));
                label.dateTime=expires.toISOString();article.append(label);
            }
            return article;
        }
        function render() {
            if (!root || (!rows.size && !nodes.size)) return;
            clearTimeout(timer);
            let next=Infinity,changed=false;
            const bottom=following(),top=root.getBoundingClientRect().top;
            const first=bottom ? null : Array.from(root.querySelectorAll('.assistantMessage_07S1Yg > *, .userMessage_07S1Yg')).find(n=>n.getBoundingClientRect().bottom>top);
            const before=first?.getBoundingClientRect().top;
            for (const [id,entry] of nodes) if (!rows.has(id)) {entry.node.remove();nodes.delete(id);changed=true;}
            for (const [id,row] of rows) {
                const f=row.fileResult;
                if (f.status==='ready' && f.expiresAt) {
                    if (f.expiresAt<=Date.now()) {delete f.url;f.status='expired';}
                    else next=Math.min(next,f.expiresAt);
                }
                const parent=root.querySelector(`.message_07S1Yg[data-role="assistant"][data-id="${CSS.escape(row.messageId)}"]`);
                const anchor=parent && Array.from(parent.querySelectorAll(anchorSelector)).find(node=>node.dataset.segmentId===row.segmentId && (node.dataset.outputRequestId||'')===(row.requestId||''));
                let entry=nodes.get(id);
                if (!anchor) {entry?.node.remove();nodes.delete(id);continue;}
                if (!entry || entry.row!==row || entry.language!==language() || entry.status!==f.status) {
                    entry?.node.remove();
                    entry={node:build(row),language:language(),status:f.status,row};nodes.set(id,entry);
                }
                if (anchor.nextElementSibling!==entry.node) {anchor.after(entry.node);changed=true;}
            }
            if (next<Infinity) timer=setTimeout(render,Math.max(1,next-Date.now()));
            if (changed && bottom) follow();
            else if (changed && first?.isConnected) root.scrollTop+=first.getBoundingClientRect().top-before;
        }
        // A history redraw may replace a tool node without replacing its message. Never observe the composer.
        const observer=new MutationObserver(changes=>{
            if (!rows.size) return;
            if (changes.some(change=>Array.from(change.addedNodes).some(n=>n.nodeType===1 && (n.matches(anchorSelector) || n.querySelector(anchorSelector))))) render();
        });
        function observe(enable) {
            if (!root || observing===enable) return;
            observing=enable;
            if (enable) observer.observe(root,{childList:true,subtree:true});else observer.disconnect();
        }
        function reset(next) {
            if (next && next===view) return;
            observe(false);
            view=next;clearTimeout(timer);rows.clear();
            for (const entry of nodes.values()) entry.node.remove();nodes.clear();
            for (const entry of pending.values()) clearTimeout(entry.timeout);pending.clear();
        }
        function receive(message) {
            if (!view || message.view!==view) return;
            if (message.type==='fileAssistant/copied') {finish(message);return;}
            if (message.type!=='fileAssistant/results' || !Array.isArray(message.rows)) return;
            const keep=new Set();
            for (const row of message.rows) {
                if (!row || !/^file-result-[a-f0-9-]{36}$/.test(row.id) || !Number.isSafeInteger(row.createdAt)
                    || typeof row.messageId!=='string' || typeof row.segmentId!=='string' || !valid(row.fileResult)) continue;
                keep.add(row.id);
                if (JSON.stringify(rows.get(row.id))!==JSON.stringify(row)) rows.set(row.id,row);
            }
            for (const id of rows.keys()) if (!keep.has(id)) rows.delete(id);
            observe(rows.size>0);
            render();
        }
        document.addEventListener('visibilitychange',()=>{if (!document.hidden) render();});
        window.addEventListener('pagehide',()=>{observer.disconnect();reset();},{once:true});
        return {receive,render,reset};
    };
}());
