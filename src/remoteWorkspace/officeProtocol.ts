/** @file Credential-safe chat dialog protocol and host prompt abstraction for remote office. */
import type * as vscode from "vscode";
import type { RemoteRouteKey, RemoteRouteLabels } from "./routes";
import type { RememberedLogin } from "./localState";
import type { OfficeGuideLinks } from './officeGuide';

/** One editable field rendered only in the originating chat dialog. */
export interface OfficeField {
  key: string;
  label: string;
  value?: string;
  secret?: boolean;
  /** Localized description displayed directly beneath this input, even after a validation retry. */
  hint?: string;
  /** Presentation-only marker; the saved password stays in the host and is never sent to Webview. */
  rememberedFor?: string;
  /** Mutually exclusive choice buttons send an opaque allowlisted key, never an editable URL or host object. */
  choices?: Array<{ value: string; label: string }>;
}

/** Only presentation data is sent to the Webview; pick values stay in the extension host. */
export interface OfficePrompt {
  kind: "input" | "pick" | "info" | "warning" | "error";
  title: string;
  /** Literal display text, never parsed as a protocol code. */
  detail?: string;
  /** Host-classified code for error prompts only. */
  errorCode?: string;
  fields?: OfficeField[];
  /** Custom primary submit label for a registration form; ordinary inputs keep the standard action. */
  submitLabel?: string;
  /** Read-only public entry points for login and bound status; never accepted as reply fields. */
  scanSites?: Record<RemoteRouteKey, string>;
  /** Fixed, host-validated route for bound status; login instead uses the editable route selector. */
  boundRoute?: RemoteRouteKey;
  options?: Array<{ id: string; label: string; description?: string; detail?: string }>;
  actions?: Array<{ id: string; label: string }>;
}

/** Browser replies contain form data or an opaque choice ID, never host filesystem objects. */
export interface OfficeReply {
  action?: string;
  fields?: Record<string, string>;
}

/** Every message belongs to a freshly opened dialog, not to the globally focused chat. */
export type RemoteOfficeRequest =
  | { type: "remoteOffice/open"; sessionId: string }
  | { type: "remoteOffice/reply"; sessionId: string; promptId: string; reply: OfficeReply }
  | { type: "remoteOffice/close"; sessionId: string };

/** Safe outbound messages; login tokens, passwords and computer secrets are never echoed. */
export type RemoteOfficeResponse =
  | { type: "remoteOffice/prompt"; sessionId: string; promptId: string; prompt: OfficePrompt }
  | { type: "remoteOffice/done"; sessionId: string }
  | OfficeGuideLinks;

/** Host-owned UI operations allow the same binding logic to run in native or chat presentation. */
export interface OfficePrompts {
  readonly signal?:AbortSignal;
  assertActive(): void;
  showInputBox(options: vscode.InputBoxOptions): Thenable<string | undefined>;
  showQuickPick<T extends string | vscode.QuickPickItem>(items: readonly T[], options?: vscode.QuickPickOptions): Thenable<T | undefined>;
  /** Only the bound-status caller supplies a fixed route; ordinary informational steps have no scan entries. */
  showInformationMessage(message: string, options: vscode.MessageOptions & { boundRoute?: RemoteRouteKey }, ...items: string[]): Thenable<string | undefined>;
  showWarningMessage(message: string, options?: vscode.MessageOptions, ...items: string[]): Thenable<string | undefined>;
  /** Keep native display text intact; only an explicitly supplied error code is localizable in chat. */
  showErrorMessage(message: string, errorCode?: string): Thenable<unknown>;
  showWorkspaceFolderPick(options?: vscode.WorkspaceFolderPickOptions): Thenable<vscode.WorkspaceFolder | undefined>;
  /** Present a fixed route selector plus email/password, without allowing service URL submission. */
  login?(route: RemoteRouteKey, labels: string[], routes: RemoteRouteLabels, remembered?: RememberedLogin, language?:string): Promise<{ route: RemoteRouteKey; email: string; password: string; register?:boolean; recover?:boolean } | undefined>;
}

/** Use only a whole, bounded protocol identifier from the failure path, never arbitrary exception prose. */
export function officeErrorCode(error: unknown): string {
  return error instanceof Error && /^[A-Z_0-9]{3,80}$/.test(error.message) ? error.message : 'REMOTE_OPERATION_FAILED';
}

/** Closing a dialog is a cancellation, not an operation failure or permission approval. */
export class OfficeCancelled extends Error {
  /** Construct a safe cancellation marker with no field data. */
  constructor() { super("REMOTE_OFFICE_CANCELLED"); }
}
