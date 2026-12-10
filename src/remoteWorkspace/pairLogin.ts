/** @file Ephemeral QR panel for a bound VS Code workspace. Only a nonce-authorized local script and inline PNG are allowed. */
import { createWebviewNonce } from "../views/webviewNonce";
import * as vscode from "vscode";
import { remoteRequest, temporaryStatus, type Account } from "./client";
import type { RemoteRouteKey } from "./routes";

const words: Record<string, string[]> = {
  "zh-cn": [
    "手机扫码登录",
    "刷新二维码",
    "关闭",
    "仅限本人手机扫描。扫码即可登录整个账号，无需电脑确认。请勿截图或转发。",
  ],
  "zh-tw": [
    "手機掃碼登入",
    "重新產生 QR 碼",
    "關閉",
    "僅限本人手機掃描。掃碼即可登入整個帳號，無須電腦確認。請勿截圖或轉傳。",
  ],
  en: [
    "Mobile QR sign-in",
    "Refresh QR code",
    "Close",
    "Scan only with your own phone. Scanning signs in to the whole account without computer approval. Do not screenshot or share.",
  ],
  ja: [
    "スマホでQRログイン",
    "QRコードを更新",
    "閉じる",
    "自分のスマホだけでスキャンしてください。PCの確認なしでアカウント全体にログインします。撮影・転送しないでください。",
  ],
  ko: [
    "모바일 QR 로그인",
    "QR 코드 새로고침",
    "닫기",
    "본인 휴대폰으로만 스캔하세요. 컴퓨터 확인 없이 계정 전체에 로그인됩니다. 캡처하거나 공유하지 마세요.",
  ],
  fr: [
    "Connexion mobile par QR",
    "Renouveler le QR",
    "Fermer",
    "Scannez uniquement avec votre téléphone. Le QR donne accès à tout le compte sans confirmation sur le PC. Ne le capturez ni ne le partagez.",
  ],
  de: [
    "Mobile QR-Anmeldung",
    "QR-Code erneuern",
    "Schließen",
    "Nur mit dem eigenen Handy scannen. Der Scan meldet das gesamte Konto ohne PC-Bestätigung an. Nicht abfotografieren oder weitergeben.",
  ],
};
/** Keep host labels independent of the selected controller route. */
export const pairLabels = (language: string) => words[language] || words.en;
/** Optional navigation hint; never a credential or prerequisite for account login. */
interface DestinationHint {
  workspacePath: string;
  chatArea?: string;
  conversationId: string;
}
/** Display a private one-use QR. Closing revokes it; polling only reports consumption. */
export async function showPairLogin(
  account: Account,
  hint: DestinationHint | undefined,
  route: RemoteRouteKey,
  language: string,
  current: () => boolean,
  onPanel?: (panel: vscode.WebviewPanel) => void,
): Promise<void> {
  const l = pairLabels(language),
    base = `computers/${encodeURIComponent(account.computer.id)}/pair/`;
  const call = <T>(action: string, body: object) =>
    remoteRequest<T>(account.base, base + action, body, account);
  if (!current()) throw new Error("UNAUTHORIZED");
  const panel = vscode.window.createWebviewPanel(
    "lls.mobilePair",
    l[0],
    vscode.ViewColumn.Active,
    { enableScripts: true, localResourceRoots: [] },
  );
  let disposed = false,
    ticket = "",
    generation = 0,
    expires = 0,
    timer: NodeJS.Timeout | undefined,
    busy = false;
  const cancel = (id: string) =>
    id ? call("cancel", { ticket: id }).catch(() => {}) : Promise.resolve();
  let failures = 0;
  panel.onDidDispose(() => {
    disposed = true;
    generation++;
    clearTimeout(timer);
    void cancel(ticket);
  });
  onPanel?.(panel);
  /** Retry only a read of this ticket, with bounded backoff and the original deadline. */
  const poll = async (id: string, gen: number): Promise<void> => {
    if (disposed || gen !== generation) return;
    try {
      if (!current()) throw new Error('UNAUTHORIZED');
      if (Date.now() >= expires) throw new Error('PAIR_EXPIRED');
      const v = await call<{ opened: boolean }>('status', { ticket: id });
      if (disposed || gen !== generation) return;
      if (!current() || v.opened === true) { panel.dispose(); return; }
      if (v.opened !== false) throw new Error('INVALID_RESPONSE');
      failures = 0;
    } catch (error) {
      if (disposed || gen !== generation) return;
      const status = (error as {statusCode?:number})?.statusCode;
      const code = error instanceof Error ? error.message : '';
      const expired = Date.now() >= expires || (status === 410 && code === 'PAIR_EXPIRED');
      const transient = temporaryStatus(status) || code === 'REMOTE_TRANSPORT_ERROR' || code === 'REMOTE_TIMEOUT';
      if (!current() || expired || !transient || ++failures > 3) {
        panel.dispose();
        const reason = !current() || status === 401 || status === 403 ? 'UNAUTHORIZED' : expired ? 'PAIR_EXPIRED' : 'PAIR_STATUS_UNAVAILABLE';
        void vscode.window.showWarningMessage(`${l[0]} · ${reason}`);
        return;
      }
    }
    timer = setTimeout(() => void poll(id, gen), Math.max(0, Math.min(expires-Date.now(), 1500 * 2 ** failures)));
  };
  /** Rotate the secret and render only validated digits, PNG bytes and fixed UI strings; countdown runs locally. */
  const issue = async () => {
    if (disposed || busy) return;
    busy = true;
    const gen = ++generation;
    clearTimeout(timer);
    try {
      if (!current()) throw new Error("UNAUTHORIZED");
      const previous = ticket; ticket = '';
      await cancel(previous);
      if (disposed || gen !== generation || !current()) return;
      const v = await call<{
        ticket: string;
        image: string;
        expiresAt: number;
      }>("create-account-qr", {
        route,
        ...(hint ? {workspacePath:hint.workspacePath,chatArea:hint.chatArea,conversationId:hint.conversationId} : {}),
      });
      if (disposed || !current()) {
        await cancel(v.ticket);
        throw new Error("UNAUTHORIZED");
      }
      if (
        !/^[a-f0-9]{48}$/.test(v.ticket) ||
        !/^iVBOR[A-Za-z0-9+/=]{1,32000}$/.test(v.image) ||
        !Number.isSafeInteger(v.expiresAt)
      )
        throw new Error("INVALID_RESPONSE");
      failures = 0;
      ticket = v.ticket;
      expires = v.expiresAt;
      const nonce = createWebviewNonce();
      panel.webview.html = `<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'"><style nonce="${nonce}">body{font:16px system-ui;text-align:center;padding:2rem}img{width:min(70vw,256px)}b{font-size:24px;letter-spacing:3px}button{margin:6px;padding:8px}</style><h2>${l[0]}</h2><img alt="QR" src="data:image/png;base64,${v.image}"><p role="note">${l[3]}</p><p id="clock"></p><button id="refresh">${l[1]}</button><button id="close">${l[2]}</button><script nonce="${nonce}">const api=acquireVsCodeApi();function tick(){document.getElementById('clock').textContent=Math.max(0,Math.ceil((${expires}-Date.now())/1000))+' s'}tick();setInterval(tick,500);document.getElementById('refresh').onclick=()=>api.postMessage('refresh');document.getElementById('close').onclick=()=>api.postMessage('close')</script>`;
      timer = setTimeout(() => void poll(ticket, gen), 1000);
    } finally {
      busy = false;
    }
  };
  panel.webview.onDidReceiveMessage((v) => {
    if (v === "close") panel.dispose();
    else if (v === "refresh") void issue().catch(() => panel.dispose());
  });
  try {
    await issue(); // Polling belongs to the panel, not the office mutation admission.
  } catch (error) {
    if (!disposed) panel.dispose();
    throw error;
  }
}
