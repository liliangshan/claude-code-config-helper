/** @file Host-authenticated read-only plan and order panel for Remote Office. */
import * as vscode from 'vscode';
import { createWebviewNonce } from '../views/webviewNonce';
import { remoteRequest, type Account } from './client';
import { remoteRouteForURL, remoteRouteURL } from './routes';

/** Public handoff label; the amount payable in the mini-program is always CNY. */
const scanLabels: Record<string, string> = { 'zh-cn':'用微信扫码订购（人民币）', 'zh-tw':'使用微信掃碼訂購（人民幣）', en:'Scan in WeChat to order (CNY)', ja:'WeChat でスキャンして購入（人民元）', ko:'위챗으로 스캔하여 구매 (CNY)', fr:'Scanner avec WeChat pour commander (CNY)', de:'Mit WeChat scannen und buchen (CNY)' };

/** Account-facing text; order snapshots retain their original names and currency. */
const copy: Record<string, string[]> = {
  'zh-cn': ['套餐与订单','套餐','订购订单','当前套餐','有效至','项目','免费版','标准版','最高版','月付','年付','订购','升级','续费','暂未开放订购','暂无订购订单','加载更多','赠送','购买','使用 12 个月','加载中…','读取失败，请重试','重试'],
  'zh-tw': ['方案與訂單','方案','訂購單','目前方案','有效至','專案','免費版','標準版','最高版','月付','年付','訂購','升級','續約','暫未開放訂購','暫無訂購單','載入更多','贈送','購買','使用 12 個月','載入中…','讀取失敗，請重試','重試'],
  en: ['Plans & orders','Plans','Orders','Current plan','Valid through','Projects','Free','Standard','Unlimited','Monthly','Yearly','Subscribe','Upgrade','Renew','Ordering not available yet','No orders yet','Load more','Gift','Purchased','12 months of service','Loading…','Could not load. Try again.','Retry'],
  ja: ['プランと注文','プラン','注文','現在のプラン','有効期限','プロジェクト','無料','標準','無制限','月払い','年払い','購入','アップグレード','更新','購入受付前','注文はありません','さらに表示','特典','購入','12 か月利用','読み込み中…','読み込めませんでした','再試行'],
  ko: ['요금제 및 주문','요금제','주문','현재 요금제','유효 기한','프로젝트','무료','표준','무제한','월간','연간','구독','업그레이드','갱신','아직 주문할 수 없습니다','주문이 없습니다','더 보기','증정','구매','12개월 이용','불러오는 중…','불러오지 못했습니다','다시 시도'],
  fr: ['Forfaits et commandes','Forfaits','Commandes','Forfait actuel','Valable jusqu’au','Projets','Gratuit','Standard','Illimité','Mensuel','Annuel','Souscrire','Changer','Renouveler','Commandes pas encore ouvertes','Aucune commande','Afficher plus','Offert','Acheté','12 mois de service','Chargement…','Impossible de charger','Réessayer'],
  de: ['Tarife und Bestellungen','Tarife','Bestellungen','Aktueller Tarif','Gültig bis','Projekte','Kostenlos','Standard','Unbegrenzt','Monatlich','Jährlich','Buchen','Upgrade','Verlängern','Bestellungen noch nicht verfügbar','Keine Bestellungen','Mehr laden','Geschenk','Gekauft','12 Monate Laufzeit','Wird geladen…','Laden fehlgeschlagen','Erneut versuchen'],
};

/** Built-in introductions kept separate from purchase rules and quota data. */
const descriptions: Record<string, Record<'free' | 'standard' | 'unlimited', string>> = {
  'zh-cn': { free: '适合初次体验远程办公。', standard: '适合日常管理多个远程项目。', unlimited: '适合集中管理大量远程项目。' },
  'zh-tw': { free: '適合初次體驗遠端辦公。', standard: '適合日常管理多個遠端專案。', unlimited: '適合集中管理大量遠端專案。' },
  en: { free: 'Try remote work with your first projects.', standard: 'Manage multiple remote projects day to day.', unlimited: 'Manage a large number of remote projects in one place.' },
  ja: { free: 'リモート作業を初めて試す方に。', standard: '複数のリモートプロジェクトを日常的に管理する方に。', unlimited: '多数のリモートプロジェクトをまとめて管理する方に。' },
  ko: { free: '원격 작업을 처음 시작하는 분께 적합합니다.', standard: '여러 원격 프로젝트를 일상적으로 관리하기에 적합합니다.', unlimited: '많은 원격 프로젝트를 한곳에서 관리하기에 적합합니다.' },
  fr: { free: 'Pour découvrir le travail à distance.', standard: 'Pour gérer plusieurs projets à distance au quotidien.', unlimited: 'Pour centraliser la gestion de nombreux projets à distance.' },
  de: { free: 'Für den Einstieg in die Remote-Arbeit.', standard: 'Für die tägliche Verwaltung mehrerer Remote-Projekte.', unlimited: 'Für die zentrale Verwaltung vieler Remote-Projekte.' },
};

/** Labels for the comparison layout: introduction, comparison, limit, free footer and year note. */
const comparisonCopy: Record<string, string[]> = {
  'zh-cn': ['查看当前权益，比较各档套餐与价格。', '比较套餐', '项目上限', '无需订购', '年付按 10 个月计价，使用 12 个月。', '免费', '不限'],
  'zh-tw': ['查看目前權益，比較各級方案與價格。', '比較方案', '專案上限', '無需訂購', '年付按 10 個月計價，使用 12 個月。', '免費', '不限'],
  en: ['View your benefits and compare plans and prices.', 'Compare plans', 'Project limit', 'No subscription required', 'Yearly: 12 months for the price of 10.', 'Free', 'Unlimited'],
  ja: ['現在の特典と各プランの料金を確認できます。', 'プランを比較', 'プロジェクト上限', '申し込み不要', '年払いは10か月分の料金で12か月利用できます。', '無料', '無制限'],
  ko: ['현재 혜택과 각 요금제의 가격을 비교하세요.', '요금제 비교', '프로젝트 한도', '구독 필요 없음', '연간 결제는 10개월 요금으로 12개월 이용합니다.', '무료', '무제한'],
  fr: ['Consultez vos avantages et comparez les forfaits et leurs prix.', 'Comparer les forfaits', 'Limite de projets', 'Sans abonnement', 'Paiement annuel : 12 mois pour le prix de 10.', 'Gratuit', 'Illimité'],
  de: ['Sehen Sie Ihre Vorteile und vergleichen Sie Tarife und Preise.', 'Tarife vergleichen', 'Projektlimit', 'Kein Abo erforderlich', 'Jährlich: 12 Monate zum Preis von 10.', 'Kostenlos', 'Unbegrenzt'],
};

/** Use the same title in the account menu and panel. */
export function subscriptionLabel(language: string): string { return (copy[language.toLowerCase()] || copy.en)[0]; }

/** Open a session-fenced panel with a public QR image and browser checkout only on known service routes. */
export function openSubscriptionPanel(account: Account, language: string, isCurrent: () => boolean, extensionUri: vscode.Uri): vscode.WebviewPanel {
  const labels = copy[language.toLowerCase()] || copy.en;
  const route = remoteRouteForURL(account.base);
  const qrRoot = route ? vscode.Uri.joinPath(extensionUri, 'media', 'chat', 'mobile-access') : undefined;
  const panel = vscode.window.createWebviewPanel('workspaceSubscription', labels[0], vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: qrRoot ? [qrRoot] : [] });
  const scan = qrRoot ? { image: panel.webview.asWebviewUri(vscode.Uri.joinPath(qrRoot, 'cn-subscription.png')).toString(), label: scanLabels[language.toLowerCase()] || scanLabels.en } : null;
  let serial = 0, closed = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  /** Recheck long-lived sessions without exceeding the Node timer range. */
  const checkExpiry = () => {
    const remaining = account.expiresAt - Date.now();
    if (!isCurrent() || remaining <= 0) { panel.dispose(); return; }
    expiry = setTimeout(checkExpiry, Math.min(remaining, 0x7fffffff));
  };
  /** Fence responses against the panel's captured login. */
  const live = () => !closed && isCurrent() && account.expiresAt > Date.now();
  const messages = panel.webview.onDidReceiveMessage(async message => {
    if (!live() || !message || !Number.isSafeInteger(message.id)) return;
    const { kind, cursor, id } = message;
    if (kind === 'usdCheckout') {
      if (!route || !(message.plan==='voice' && message.period==='hour' || ['standard','unlimited'].includes(message.plan) && ['month','year'].includes(message.period))) return;
      // Mint under the captured account; never substitute the browser's existing login on failure.
      try {
        const {ticket}=await remoteRequest<{ticket:string}>(account.base,'subscriptions/checkout/handoff',{}, {token:account.token});
        if(!live()) return;
        if(!/^[a-f0-9]{48}$/.test(ticket)) throw new Error('INVALID_RESPONSE');
        const url = new URL('checkout', remoteRouteURL(route));
        const lang = ['zh-CN','zh-TW','en','ja','ko','fr','de'].find(tag => tag.toLowerCase() === language.toLowerCase()) || 'en';
        url.search = message.plan==='voice' ? new URLSearchParams({currency:'USD',item:'voice',lang,via:'handoff'}).toString() : new URLSearchParams({currency:'USD', plan:message.plan, period:message.period,lang,via:'handoff'}).toString();
        url.hash = 'ticket='+ticket;
        if (!await vscode.env.openExternal(vscode.Uri.parse(url.href))) throw new Error('OPEN_FAILED');
      } catch { if(live()) void vscode.window.showErrorMessage(labels[21]); }
      return;
    }
    if (kind !== 'catalog' && kind !== 'orders') return;
    if (cursor !== undefined && (kind !== 'orders' || typeof cursor !== 'string' || !/^[A-Za-z0-9_-]{1,320}$/.test(cursor))) return;
    const request = ++serial;
    try {
      const result = await remoteRequest(account.base, 'subscriptions/' + kind + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), undefined, { token: account.token });
      if (live() && request === serial) await panel.webview.postMessage({ id, result });
    } catch {
      if (live() && request === serial) await panel.webview.postMessage({ id, error: true });
    }
  });
  panel.onDidDispose(() => { closed = true; clearTimeout(expiry); messages.dispose(); });
  checkExpiry();
  const nonce = createWebviewNonce();
  const labelJSON = JSON.stringify(labels).replace(/</g, '\\u003c');
  const descriptionJSON = JSON.stringify(descriptions[language.toLowerCase()] || descriptions.en).replace(/</g, '\\u003c');
  const localeJSON = JSON.stringify(copy[language.toLowerCase()] ? language : 'en');
  const comparisonJSON = JSON.stringify(comparisonCopy[language.toLowerCase()] || comparisonCopy.en).replace(/</g, '\\u003c');
  const scanJSON = JSON.stringify(scan).replace(/</g, '\\u003c');
  const imgPolicy = scan ? `img-src ${panel.webview.cspSource}; ` : '';
  panel.webview.html = `<!doctype html><html lang="${copy[language.toLowerCase()] ? language : 'en'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; ${imgPolicy}script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'"><style nonce="${nonce}">
    :root{--ink:#162e25;--muted:#52655d;--surface:#fff;--line:#d8e3dd;--accent:#1e6046;--soft:#e5f3eb;--summary:#edf5f0;--edge:#619b7d;--canvas:#f4f7f5}
    *{box-sizing:border-box}body{font:var(--vscode-font-size,14px) / 1.55 var(--vscode-font-family,system-ui);color:var(--ink);background:var(--canvas);max-width:1184px;margin:0 auto;padding:30px 32px}body.vscode-dark,body.vscode-high-contrast:not(.vscode-high-contrast-light){--ink:var(--vscode-foreground);--muted:var(--vscode-descriptionForeground);--surface:var(--vscode-editor-background);--line:var(--vscode-contrastBorder,var(--vscode-panel-border,#435347));--accent:#a3d8b5;--soft:#294435;--summary:#22382a;--edge:#76ab8b;--canvas:var(--vscode-sideBar-background,var(--vscode-editor-background))}
    h1,h2,h3,p{margin:0}h1{font-size:clamp(26px,5vw,38px);line-height:1.2;margin-bottom:6px}.intro,.desc{color:var(--muted)}button{font:inherit;cursor:pointer;color:inherit}button:focus-visible{outline:2px solid var(--vscode-focusBorder,var(--accent));outline-offset:2px}
    nav.tabs{display:flex;flex-wrap:wrap;gap:22px;margin:16px 0 18px;border-bottom:1px solid var(--line)}.tabs button{border:0;border-bottom:2px solid transparent;background:transparent;padding:7px 2px;color:var(--muted)}.tabs button[aria-pressed=true]{border-color:var(--accent);color:var(--accent);font-weight:700}
    .account,.catalog-head,.account-detail,.card-top,.filters{display:flex;flex-wrap:wrap;align-items:center;gap:8px 15px}.account,.catalog-head,.card-top{justify-content:space-between}.account{padding:13px 16px;border:1px solid var(--line);border-radius:14px;background:var(--summary)}.account h2,.catalog-head h2{font-size:17px}.account-detail{color:var(--muted)}.catalog-head{margin:20px 0 12px}.segment{display:flex;flex-wrap:wrap;gap:2px;background:var(--summary);border:1px solid var(--line);border-radius:9px;padding:3px}
    .segment button,.action button,button.read-action{padding:5px 10px;background:transparent;border:1px solid transparent;border-radius:7px;color:var(--muted)}.segment button[aria-pressed=true],button.read-action{background:var(--surface);color:var(--accent);border-color:var(--line);font-weight:650}.annual{margin-bottom:10px;color:var(--accent)}
    .cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px} article,.empty{border:1px solid var(--line);padding:17px;border-radius:16px;background:var(--surface);overflow-wrap:anywhere}.plan{display:flex;flex-direction:column;min-width:0}.plan.current{border-color:var(--edge);box-shadow:inset 0 0 0 1px var(--edge)}.tier,.badge{color:var(--accent);background:var(--soft);font-weight:700}.tier{width:34px;height:34px;display:grid;place-items:center;font-size:19px;border-radius:9px}.badge{font-size:11px;border-radius:999px;padding:3px 8px}.plan h3{margin-top:11px;font-size:20px}.desc{margin:3px 0 11px;min-height:2.8em}.price{display:flex;align-items:baseline;flex-wrap:wrap;gap:5px}.price strong{font-size:clamp(24px,3.5vw,35px);letter-spacing:-.035em;font-variant-numeric:tabular-nums}.price span,.action small{color:var(--muted)}.limit{margin:10px 0;padding:10px 0 0;border-top:1px solid var(--line)}.action{text-align:center;margin-top:auto;padding-top:8px;color:var(--muted)}.action button{display:block;width:100%;background:var(--summary);border-color:var(--line);cursor:default}.action small{display:block;margin-top:4px}.order{margin-bottom:10px}.empty{text-align:center;padding:26px}.read-action{margin-top:8px}
    .subscription-qr{max-width:min(90vw,24rem);border:1px solid var(--line);border-radius:14px;padding:18px;color:var(--ink);background:var(--surface)}.subscription-qr::backdrop{background:#0008}.subscription-qr img{display:block;max-width:100%;height:auto;margin:12px auto;background:#fff}.subscription-qr button,.action button:not(:disabled){cursor:pointer}
    @media(max-width:759px){body{padding:20px 16px}.cards{grid-template-columns:minmax(0,1fr);gap:12px}.desc{min-height:0}}
  </style><main id="app"></main><script nonce="${nonce}">(${renderSubscription.toString()})(${labelJSON},${localeJSON},${descriptionJSON},${comparisonJSON},${scanJSON})</script></html>`;
  return panel;
}

/** Build the panel with text nodes only. API fields are never interpolated into HTML. */
function renderSubscription(l: string[], locale: string, descriptions: Record<'free' | 'standard' | 'unlimited', string>, layout: string[], scan: { image: string; label: string } | null): void {
  const api = (globalThis as any).acquireVsCodeApi();
  const root = document.getElementById('app')!;
  // Only the initial selection follows the UI language. Both currencies are available on both routes.
  let currency: 'CNY' | 'USD' = locale.toLowerCase() === 'zh-cn' ? 'CNY' : 'USD';
  let tab = 'catalog', period = 'month', serial = 0, busy = false, failed = false, attempted = '';
  let catalog: any, orders: any[] = [], next = '';
  /** Create a text-only element and append it to its parent. */
  const add = (parent: HTMLElement, tag: string, text = '', className = '') => {
    const node = document.createElement(tag); node.textContent = text; node.className = className; parent.append(node); return node;
  };
  /** Create a keyboard-operable button; actions without a handler are disabled. */
  const button = (parent: HTMLElement, text: string, click?: () => void, active?: boolean) => {
    const node = add(parent, 'button', text) as HTMLButtonElement;
    node.type = 'button'; node.disabled = !click;
    if (active !== undefined) node.setAttribute('aria-pressed', String(active));
    if (click) node.addEventListener('click', click);
    return node;
  };
  /** Read only the selected fixed endpoint or a server-provided pagination cursor. */
  const load = (cursor = '') => {
    attempted = cursor; busy = true; failed = false;
    api.postMessage({ kind: tab, id: ++serial, ...(cursor ? { cursor } : {}) });
    draw();
  };
  /** Localize known catalog tiers without changing an order’s historical name. */
  const name = (code: string) => ({ free: l[6], standard: l[7], unlimited: l[8] })[code as 'free'] || code;
  /** Format stored minor units directly, without currency conversion. */
  const amount = (v: any) => `${v.currency} ${(v.amountMinor / 100).toFixed(2)}`;
  /** Display exclusive expiry at the last covered local date. */
  const date = (value: string, expiry = false) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', ...(expiry ? {} : { timeStyle: 'short' }), timeZone: 'Asia/Shanghai' }).format(new Date(Date.parse(value) - (expiry ? 1 : 0)));
  /** Re-render catalog, loading/error, or one order history. */
  function draw() {
    root.replaceChildren();
    add(root, 'h1', l[0]);
    add(root, 'p', layout[0], 'intro');
    const tabs = add(root, 'nav', '', 'tabs');
    tabs.setAttribute('aria-label', l[0]);
    for (const [kind, label] of [['catalog', l[1]], ['orders', l[2]]]) button(tabs, label, () => {
      if (kind === tab) return;
      tab = kind; catalog = undefined; orders = []; next = ''; load();
    }, kind === tab);
    if (busy) add(root, 'p', l[20]).setAttribute('role', 'status');
    if (failed) {
      add(root, 'p', l[21]).setAttribute('role', 'alert');
      button(root, l[22], () => load(attempted)).className = 'read-action';
    }
    /** Open a keyboard-accessible QR dialog only after the user chooses a priced CNY plan. */
    function showScan(title: string) {
      if (!scan) return;
      const dialog = add(root, 'dialog', '', 'subscription-qr') as HTMLDialogElement;
      dialog.setAttribute('aria-label', scan.label);
      add(dialog, 'h2', title); add(dialog, 'p', scan.label);
      const image = add(dialog, 'img') as HTMLImageElement;
      image.alt = scan.label; image.src = scan.image; image.width = 224; image.height = 224;
      button(dialog, 'OK', () => dialog.close());
      dialog.addEventListener('close', () => dialog.remove(), {once:true});
      dialog.showModal();
    }
    if (tab === 'catalog' && catalog) {
      const status = add(root, 'section', '', 'account');
      const heading = add(status, 'h2');
      add(heading, 'span', l[3] + ' ');
      add(heading, 'strong', name(catalog.planCode));
      const detail = add(status, 'div', '', 'account-detail');
      if (catalog.source !== 'free') add(detail, 'span', catalog.source === 'gift' ? l[17] : l[18]);
      if (catalog.expiresAt) add(detail, 'span', l[4] + ' ' + date(catalog.expiresAt, true));
      add(detail, 'span', `${l[5]}: ${catalog.boundProjects} / ${catalog.plans.find((p: any) => p.code === catalog.planCode)?.projectLimit ?? layout[6]}`);
      const comparison = add(root, 'div', '', 'catalog-head');
      add(comparison, 'h2', layout[1]);
      const filters = add(comparison, 'div', '', 'filters');
      const currencies = add(filters, 'div', '', 'segment');
      currencies.setAttribute('role', 'group'); currencies.setAttribute('aria-label', 'CNY / USD');
      const chinese = locale.toLowerCase().startsWith('zh');
      const tw = locale.toLowerCase()==='zh-tw';
      for (const value of ['CNY','USD'] as const) {
        const region=value==='CNY'?(tw?'中國大陸 · 微信小程序':'中国大陆 · 微信小程序'):(tw?'非中國大陸 · Dodo':'非中国大陆 · Dodo');
        button(currencies,chinese?`${region} · ${value}`:value,()=>{currency=value;draw();},value===currency);
      }
      const periods = add(filters, 'div', '', 'segment');
      for (const [value, label] of [['month',l[9]],['year',l[10]]]) button(periods, label, () => { period = value; draw(); }, value === period);
      if (period === 'year') add(root, 'p', layout[4], 'annual');
      const cards = add(root, 'div', '', 'cards');
      const longTermGift = catalog.planCode === 'unlimited' && catalog.source === 'gift' && catalog.expiresAt && new Date(catalog.expiresAt).getUTCFullYear() >= 2999;
      for (const plan of catalog.plans) {
        const selected = plan.code === catalog.planCode;
        const item = add(cards, 'article', '', selected ? 'plan current' : 'plan');
        const top = add(item, 'div', '', 'card-top');
        add(top, 'span', plan.code === 'unlimited' ? '∞' : plan.code === 'standard' ? '▤' : '◇', 'tier').setAttribute('aria-hidden', 'true');
        if (selected) add(top, 'span', l[3], 'badge');
        add(item, 'h3', name(plan.code));
        const code: unknown = plan.code;
        if (code === 'free' || code === 'standard' || code === 'unlimited') add(item, 'p', descriptions[code], 'desc');
        const price = plan.prices.find((p: any) => p.currency === currency && p.period === period);
        const priceLine = add(item, 'p', '', 'price');
        add(priceLine, 'strong', code === 'free' ? layout[5] : price ? amount(price) : '—');
        if (price && code !== 'free') add(priceLine, 'span', '/ ' + (period === 'year' ? l[10] : l[9]));
        const limit = add(item, 'p', layout[2] + ' · ', 'limit');
        add(limit, 'strong', String(plan.projectLimit ?? layout[6]));
        const action = add(item, 'div', '', 'action');
        const label = l[selected ? 13 : catalog.planCode === 'standard' && code === 'unlimited' ? 12 : 11];
        if (code === 'free') add(action, 'span', layout[3]);
        else if (scan && (code === 'standard' || code === 'unlimited') && (currency === 'USD' || (price && !longTermGift && !(catalog.planCode === 'unlimited' && code === 'standard')))) {
          button(action, label, () => {
            if (currency === 'CNY') showScan(`${label} · ${name(code)} · ${period === 'year' ? l[10] : l[9]}`);
            else api.postMessage({kind:'usdCheckout', id:serial, plan:code, period});
          });
        } else {
          button(action, label);
          add(action, 'small', l[14]);
        }
      }
      if (scan) {
        const heading=chinese?(tw?'語音轉寫加時包':'语音转写加时包'):'Voice transcription top-up';
        const pack=add(root,'article','','plan');add(pack,'h3',heading);
        add(pack,'p',currency==='CNY'?'CNY 3.99 / 1 h':'USD 1.99 / 1 h','price');
        button(pack,currency==='CNY'?scan.label:(chinese?(tw?'透過 Dodo 購買':'通过 Dodo 购买'):'Buy with Dodo'),()=>{
          if(currency==='CNY')showScan(heading);else api.postMessage({kind:'usdCheckout',id:serial,plan:'voice',period:'hour'});
        });
      }
    } else if (tab === 'orders') {
      if (!orders.length && !busy && !failed) add(root, 'p', l[15], 'empty');
      for (const order of orders) {
        const item = add(root, 'article', '', 'order');
        add(item, 'h3', order.planName); add(item, 'p', order.id);
        add(item, 'p', `${amount(order)} · ${order.period === 'year' ? l[10] : l[9]} · ${order.status}`);
        add(item, 'p', date(order.orderedAt));
        if (order.serviceStartsAt && order.serviceExpiresAt) add(item, 'p', date(order.serviceStartsAt) + ' – ' + date(order.serviceExpiresAt));
      }
      if (next && !busy && !failed) button(root, l[16], () => load(next)).className = 'read-action';
    }
  }
  window.addEventListener('message', event => {
    const { id, result, error } = event.data || {};
    if (id !== serial) return;
    busy = false; failed = error === true;
    if (!failed) {
      if (tab === 'catalog') catalog = result;
      else { orders = attempted ? orders.concat(result.items) : result.items; next = result.nextCursor; }
    }
    draw();
  });
  load();
}
