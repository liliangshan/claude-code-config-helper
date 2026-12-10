/** @file Explicit, route-scoped password recovery in native and chat extension prompts. */
import { remoteRequest } from './client';
import type { OfficePrompts } from './officeProtocol';
import { registrationLabels } from './registration';
import messages from './resetCopy.json';

/** Resolve recovery-specific labels for the current extension language. */
export function recoveryLabels(language: string) {
  return messages[language.toLowerCase() as keyof typeof messages] || messages.en;
}

/** Complete a recovery proof on the selected route. Return only the mailbox on success, never credentials. */
export async function recoverPassword(base: string, initialEmail: string, ui: OfficePrompts, language: string, emailLabel: string): Promise<string | undefined> {
  const l = recoveryLabels(language), reg = registrationLabels(language);
  const address = await ui.showInputBox({ title: emailLabel, prompt: l.resetSent, value: initialEmail, ignoreFocusOut: true,
    validateInput: v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim()) ? undefined : emailLabel });
  if (!address) return;
  ui.assertActive(); const email = address.trim();
  const issued = await remoteRequest<{ok:boolean;challenge:string;expiresAt:number}>(base,'auth/reset/code/request',{email,language});
  ui.assertActive();
  if (issued.ok !== true || !/^[a-f0-9]{48}$/.test(issued.challenge) || !Number.isSafeInteger(issued.expiresAt)) throw new Error('INVALID_RESPONSE');
  for (let attempt=0; attempt<5; attempt++) {
    if (Date.now()>=issued.expiresAt) break;
    const code=await ui.showInputBox({title:reg[5],prompt:l.resetSent,password:true,ignoreFocusOut:true,validateInput:v=>/^\d{6}$/.test(v)?undefined:reg[5]});
    if (code===undefined) return;
    let password:string | undefined;
    while (Date.now()<issued.expiresAt) {
      password=await ui.showInputBox({title:l.newPassword,password:true,ignoreFocusOut:true,validateInput:v=>Buffer.byteLength(v)>=12 && Buffer.byteLength(v)<=1024?undefined:reg[4]});
      if (password===undefined) return;
      if (Buffer.byteLength(password)<12 || Buffer.byteLength(password)>1024) {await ui.showWarningMessage(reg[4]);continue;}
      const repeat=await ui.showInputBox({title:reg[2],password:true,ignoreFocusOut:true});
      if (repeat===undefined) return;
      if (repeat===password) break;
      await ui.showWarningMessage(reg[3]);
    }
    if (Date.now()>=issued.expiresAt || password===undefined) break;
    ui.assertActive();
    try {
      const result=await remoteRequest<{ok:boolean}>(base,'auth/reset/code/confirm',{email,challenge:issued.challenge,code,password});
      ui.assertActive();
      if (result.ok!==true) throw new Error('INVALID_RESPONSE');
      return email;
    } catch(e) {
      ui.assertActive();
      if ((e as {statusCode?:number}).statusCode===429) {await ui.showWarningMessage(l.resetLimited);return;}
      if (!(e instanceof Error) || e.message!=='INVALID_RESET_CODE') throw e;
      if (Date.now()>=issued.expiresAt) break;
      if (attempt===4) {await ui.showWarningMessage(l.resetLimited);return;}
      await ui.showWarningMessage(l.resetInvalid);
    }
  }
  await ui.showWarningMessage(l.resetExpired);
  return undefined;
}
