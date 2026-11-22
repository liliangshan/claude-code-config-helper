/** @file Extension-only email code registration. The host holds credentials only for this dialog until normal login succeeds. */
import type { OfficePrompts } from './officeProtocol';
import { remoteRequest } from './client';

/** Host-owned labels for explicit registration and email verification; no credential is part of the copy. */
const copy: Record<string, readonly string[]> = {
  'zh-cn':['注册账号','发送邮箱验证码','确认新密码','两次输入的密码不一致','新密码须为 12–1024 字节','输入邮箱中的 6 位验证码（10 分钟有效）','验证码不正确，请重新输入','邮件投递尚未确认，请先检查收件箱和垃圾邮件。','登录'],
  'zh-tw':['註冊帳號','寄送電子郵件驗證碼','確認新密碼','兩次輸入的密碼不一致','新密碼須為 12–1024 位元組','輸入信中的 6 位驗證碼（10 分鐘有效）','驗證碼錯誤，請重新輸入','尚未確認郵件送達，請先檢查收件匣與垃圾郵件。','登入'],
  en:['Create account','Send email code','Confirm new password','Passwords do not match','Use a password of 12–1024 bytes','Enter the 6-digit email code (valid for 10 minutes)','Incorrect code. Try again.','Email delivery is unconfirmed. Check your inbox and spam folder.','Sign in'],
  ja:['アカウント登録','確認コードを送信','パスワードの確認','パスワードが一致しません','12～1024 バイトのパスワードが必要です','メールの6桁のコード（10分間有効）','コードが違います。再入力してください','メールの到着を確認できません。迷惑メールも確認してください。','ログイン'],
  ko:['계정 만들기','이메일 코드 보내기','새 비밀번호 확인','비밀번호가 일치하지 않습니다','비밀번호는 12–1024바이트여야 합니다','이메일의 6자리 코드 입력 (10분간 유효)','코드가 올바르지 않습니다. 다시 입력하세요','메일 전송이 확인되지 않았습니다. 스팸함도 확인하세요.','로그인'],
  fr:['Créer un compte','Envoyer le code','Confirmer le mot de passe','Les mots de passe diffèrent','Utilisez un mot de passe de 12 à 1024 octets','Code à 6 chiffres reçu par e-mail (valable 10 minutes)','Code incorrect. Réessayez.','Envoi non confirmé. Vérifiez aussi vos courriers indésirables.','Se connecter'],
  de:['Konto erstellen','E-Mail-Code senden','Neues Passwort bestätigen','Passwörter stimmen nicht überein','Passwort mit 12–1024 Bytes verwenden','6-stelligen E-Mail-Code eingeben (10 Minuten gültig)','Falscher Code. Erneut eingeben.','Zustellung unbestätigt. Bitte auch den Spamordner prüfen.','Anmelden'],
};

/** Select the current dialog's registration language independently of the chosen connection route. */
export function registrationLabels(language: string) { return copy[language] || copy.en; }

const spamHints:Record<string,string> = {
  'zh-cn':'没找到邮件？可以去垃圾邮件文件夹看看。','zh-tw':'沒找到郵件？可以到垃圾郵件資料夾看看。',
  en:'No email? Check your spam or junk folder.', ja:'メールが見当たらない場合は、迷惑メールフォルダーもご確認ください。',
  ko:'메일이 보이지 않으면 스팸 메일함을 확인하세요.', fr:'Aucun e-mail reçu ? Vérifiez vos courriers indésirables.', de:'Keine E-Mail gefunden? Prüfen Sie den Spamordner.'
};

/** Request one email, then confirm only an explicitly entered code on the same route. Never retry ambiguous writes. */
export async function verifyRegistration(base:string, email:string, password:string, ui:OfficePrompts, labels:readonly string[], language:string):Promise<boolean> {
  if (Buffer.byteLength(password)<12 || Buffer.byteLength(password)>1024) throw new Error('PASSWORD_LENGTH');
  ui.assertActive();
  const issued=await remoteRequest<{ok:boolean;delivery?:string;challenge:string;expiresAt:number}>(base,'auth/register/code/request',{email,password,language});
  ui.assertActive();
  if ((!issued.ok && issued.delivery!=='unknown') || !/^[a-f0-9]{48}$/.test(issued.challenge) || !Number.isSafeInteger(issued.expiresAt)) throw new Error('INVALID_RESPONSE');
  if (issued.delivery==='unknown') {await ui.showWarningMessage(labels[7]);ui.assertActive();}
  while (Date.now()<issued.expiresAt) {
    const code=await ui.showInputBox({title:labels[5]+' · '+email,prompt:spamHints[language] || spamHints.en,password:true,ignoreFocusOut:true,validateInput:v=>/^\d{6}$/.test(v)?undefined:labels[5]});
    if (!code) return false;
    ui.assertActive();
    try {
      const result=await remoteRequest<{ok:boolean}>(base,'auth/register/code/confirm',{email,challenge:issued.challenge,code});
      ui.assertActive(); if (result.ok!==true) throw new Error('INVALID_RESPONSE'); return true;
    } catch (e) {
      if (!(e instanceof Error) || e.message!=='INVALID_REGISTRATION_CODE') throw e;
      await ui.showWarningMessage(labels[6]); ui.assertActive();
    }
  }
  throw new Error('REGISTRATION_CODE_EXPIRED');
}
