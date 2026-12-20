/** @file Request-correlated remote-office dialogs; all sensitive choices remain in the originating host. */
import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { OfficeCancelled, officeErrorCode, type OfficePrompt, type OfficePrompts, type OfficeReply, type RemoteOfficeRequest, type RemoteOfficeResponse } from "./officeProtocol";
import { remoteRouteURL, type RemoteRouteKey, type RemoteRouteLabels } from "./routes";
import { registrationLabels } from './registration';
import { recoveryLabels } from './passwordReset';
import type { RememberedLogin } from "./localState";

/** A dialog never follows global focus or a newly selected conversation. */
export interface OfficeView {
  context: import("./status").RemoteOfficeContext;
  current(): boolean;
  post(message: RemoteOfficeResponse): void;
}

/** Public QR destinations shared by the login selector and the read-only bound-status panel. */
const scanSites = { cn: remoteRouteURL('cn'), global: remoteRouteURL('global') };

/** Adapt native-style binding prompts to a correlated sequence of chat-modal steps. */
export class ChatOfficePrompts implements OfficePrompts {
  private pending?: { id: string; resolve(reply: OfficeReply): void; reject(error: Error): void; timer: NodeJS.Timeout };
  private active = true;
  private readonly lifetime=new AbortController();
  readonly signal=this.lifetime.signal;
  /** Bind exactly one dialog invocation and the view's immutable host context. */
  constructor(readonly sessionId: string, private readonly view: OfficeView) {}
  /** Reject late actions after dismissal, disposal or a host conversation change. */
  assertActive(): void {
    if (!this.active || !this.view.current()) throw new OfficeCancelled();
  }
  /** Forward only bounded plain presentation fields; a password is never echoed in a host message. */
  private ask(prompt: OfficePrompt): Promise<OfficeReply> {
    this.assertActive();
    if (this.pending) return Promise.reject(new Error("REMOTE_OFFICE_BUSY"));
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => this.cancel(), 10 * 60 * 1000);
      timer.unref();
      this.pending = { id, resolve, reject, timer };
      this.view.post({ type: "remoteOffice/prompt", sessionId: this.sessionId, promptId: id, prompt });
    });
  }
  /** Accept a reply only for the active step; forged IDs cannot approve another prompt. */
  reply(promptId: string, reply: OfficeReply): void {
    const pending = this.pending;
    if (!pending || pending.id !== promptId) return;
    this.assertActive();
    this.pending = undefined;
    clearTimeout(pending.timer);
    pending.resolve(reply);
  }
  /** Dismiss unresolved prompts and discard all ephemeral form state. */
  cancel(): void {
    this.active = false;
    this.lifetime.abort();
    const pending = this.pending;
    this.pending = undefined;
    if (pending) { clearTimeout(pending.timer); pending.reject(new OfficeCancelled()); }
  }
  /** Present a host-validated input with its localized hint below the field; never echo a secret value. */
  async showInputBox(options: vscode.InputBoxOptions): Promise<string | undefined> {
    for (;;) {
      const reply = await this.ask({ kind: "input", title: options.title || options.prompt || "", fields: [{ key: "value", label: options.title || options.prompt || "", hint: options.title ? options.prompt : undefined, value: options.password ? undefined : options.value, secret: options.password }] });
      this.assertActive();
      const value = reply.fields?.value;
      if (typeof value !== "string") throw new OfficeCancelled();
      const validation = await options.validateInput?.(value);
      if (!validation) return value;
      await this.showWarningMessage(typeof validation === "string" ? validation : validation.message);
    }
  }
  /** Map opaque option IDs back to the exact host-side object, never a page-provided path or computer secret. */
  async showQuickPick<T extends string | vscode.QuickPickItem>(items: readonly T[], options?: vscode.QuickPickOptions): Promise<T | undefined> {
    const reply = await this.ask({ kind: "pick", title: options?.title || options?.placeHolder || "", options: items.map((item, index) => ({ id: String(index), label: typeof item === "string" ? item : item.label, description: typeof item === "string" ? undefined : item.description, detail: typeof item === "string" ? undefined : item.detail })) });
    this.assertActive();
    if (!/^(0|[1-9]\d*)$/.test(reply.action || "")) throw new OfficeCancelled();
    return items[Number(reply.action)];
  }
  /** Attach mobile entries only when the caller supplies a known bound-service route. */
  async showInformationMessage(message: string, options: vscode.MessageOptions & { boundRoute?: RemoteRouteKey }, ...items: string[]): Promise<string | undefined> {
    return this.message("info", message, items, options.boundRoute);
  }
  /** Require explicit in-chat approval for destructive or remote-access changes. */
  async showWarningMessage(message: string, _options?: vscode.MessageOptions, ...items: string[]): Promise<string | undefined> {
    return this.message("warning", message, items);
  }
  /** Pass an optional host-classified error code separately from literal display text. */
  async showErrorMessage(message: string, errorCode?: string): Promise<void> {
    await this.ask({kind: 'error', title: '', detail: message, ...(errorCode ? {errorCode} : {})});
    this.assertActive();
  }
  /** Translate indexed actions back to host labels; only bound status carries read-only scan metadata. */
  private async message(kind: "info" | "warning" | "error", detail: string, items: string[], boundRoute?: RemoteRouteKey): Promise<string | undefined> {
    const reply = await this.ask({ kind, title: "", detail, ...(kind === 'info' && boundRoute ? { boundRoute, scanSites } : {}), actions: items.map((label, index) => ({ id: String(index), label })) });
    this.assertActive();
    return items.find((_item, index) => String(index) === reply.action);
  }
  /** Offer current host workspace roots without accepting arbitrary browser filesystem strings. */
  async showWorkspaceFolderPick(options?: vscode.WorkspaceFolderPickOptions): Promise<vscode.WorkspaceFolder | undefined> {
    const folders = vscode.workspace.workspaceFolders || [];
    const selected = await this.showQuickPick(folders.map(folder => ({ label: folder.name || folder.uri.fsPath, description: folder.uri.fsPath, folder })), { title: options?.placeHolder });
    return selected?.folder;
  }
  /** Registration and recovery never reuse a typed or remembered login password. */
  async login(route: RemoteRouteKey, labels: string[], routes: RemoteRouteLabels, remembered?: RememberedLogin, language='en'): Promise<{ route: RemoteRouteKey; email: string; password: string; register?:boolean; recover?:boolean }> {
    const reg = registrationLabels(language);
    const reply = await this.ask({ kind: "input", title: labels[0], scanSites, actions:[{id:'register',label:reg[0]},{id:'recover',label:recoveryLabels(language).forgot}], fields: [
      { key: "route", label: routes.title, value: route, choices: [
        { value: "cn", label: routes.cn }, { value: "global", label: routes.global },
      ] },
      { key: "email", label: labels[2], value: remembered?.email },
      { key: "password", label: labels[3], secret: true, rememberedFor: remembered?.email },
    ] });
    this.assertActive();
    if (reply.action === 'recover') {
      const chosen = reply.fields?.route ?? route; remoteRouteURL(chosen);
      return { route:chosen as RemoteRouteKey, email:reply.fields?.email?.trim() || '', password:'', recover:true };
    }
    if (reply.action === 'register') {
      const chosen = reply.fields?.route ?? route;
      remoteRouteURL(chosen);
      let email = reply.fields?.email || '';
      for (;;) {
        const form = await this.ask({kind:'input', title:reg[0], submitLabel:reg[1], fields:[
          {key:'email', label:labels[2], value:email}, {key:'password', label:labels[3],secret:true}, {key:'value',label:reg[2],secret:true},
        ]});
        this.assertActive(); email = form.fields?.email?.trim() || '';
        const password = form.fields?.password;
        if (!email || typeof password !== 'string') throw new OfficeCancelled();
        if (Buffer.byteLength(password)<12 || Buffer.byteLength(password)>1024) {await this.showWarningMessage(reg[4]);continue;}
        if (password !== form.fields?.value) {await this.showWarningMessage(reg[3]);continue;}
        return {route:chosen as RemoteRouteKey,email,password,register:true};
      }
    }
    const values = reply.fields;
    if (!values?.route || !values.email || typeof values.password !== "string") throw new OfficeCancelled();
    remoteRouteURL(values.route);
    let password = values.password || (remembered?.email.toLowerCase() === values.email.trim().toLowerCase() ? remembered.password : '');
    if (!password) {
      const hint = recoveryLabels(language).passwordRequired;
      const entered = await this.showInputBox({title: labels[3], prompt: hint, password:true, validateInput:v=>v ? undefined : hint});
      if (entered === undefined) throw new OfficeCancelled();
      password = entered;
    }
    return { route: values.route as RemoteRouteKey, email: values.email, password };
  }
}

const dialogs = new Map<string, ChatOfficePrompts>();

/** Dispatch a page's own remote-office protocol, serializing mutation through the existing service guard. */
export async function receiveOfficeDialog(owner: string, message: RemoteOfficeRequest, view: OfficeView,
  run: (ui: OfficePrompts) => Promise<void>): Promise<void> {
  if (!message || !/^[a-zA-Z0-9-]{16,80}$/.test(message.sessionId || "")) return;
  if (!["remoteOffice/open", "remoteOffice/reply", "remoteOffice/close"].includes(message.type)) return;
  const previous = dialogs.get(owner);
  if (message.type !== "remoteOffice/open") {
    if (!previous || previous.sessionId !== message.sessionId) return;
    if (message.type === "remoteOffice/close") { previous.cancel(); dialogs.delete(owner); }
    else if (message.type === "remoteOffice/reply" && typeof message.promptId === "string" && validReply(message.reply)) {
      try { previous.reply(message.promptId, message.reply); } catch { previous.cancel(); }
    }
    return;
  }
  if (previous) return;
  const dialog = new ChatOfficePrompts(message.sessionId, view);
  dialogs.set(owner, dialog);
  try { await run(dialog); }
  catch (error) {
    if (!(error instanceof OfficeCancelled) && view.current()) {
      const code = officeErrorCode(error);
      try { await dialog.showErrorMessage(code, code); } catch { /* Dismissed error needs no follow-up. */ }
    }
  } finally {
    dialog.cancel();
    if (dialogs.get(owner) === dialog) dialogs.delete(owner);
    if (view.current()) view.post({ type: "remoteOffice/done", sessionId: message.sessionId });
  }
}

/** Validate request sizes and plain strings before any browser field enters a host prompt. */
function validReply(value: OfficeReply): boolean {
  if (!value || typeof value !== "object") return false;
  if (value.action !== undefined && (typeof value.action !== "string" || value.action.length > 20)) return false;
  if (value.fields !== undefined) {
    if (!value.fields || typeof value.fields !== "object" || Array.isArray(value.fields)) return false;
    const entries = Object.entries(value.fields);
    if (entries.length > 3 || entries.some(([key, field]) => !["route", "email", "password", "value"].includes(key) || typeof field !== "string" || field.length > 1024 || key === "route" && field !== "cn" && field !== "global")) return false;
  }
  return true;
}

/** Cancel only the disposed chat owner's UI, leaving other chats and bound work unaffected. */
export function cancelOfficeDialog(owner: string): void {
  dialogs.get(owner)?.cancel(); dialogs.delete(owner);
}
