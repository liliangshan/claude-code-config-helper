/** @file Remote workspace activation/cleanup, separate from CLI lifecycle and model login. */
import * as vscode from "vscode";
import type { ConfigManager } from "../configManager";
import { RemoteWorkspaceService } from "./service";
import { remoteLabels } from "./labels";
import type { RemoteOfficeContext } from "./status";
import type { OfficePrompts, RemoteOfficeRequest, RemoteOfficeResponse } from "./officeProtocol";
import { receiveOfficeDialog } from "./officeDialog";
let service: RemoteWorkspaceService | undefined;
/** Register inert opt-in commands and restore only explicitly saved remote credentials. */
export function configureRemoteWorkspace(
  context: vscode.ExtensionContext,
  manager: ConfigManager,
): void {
  service = new RemoteWorkspaceService(context, manager);
  context.subscriptions.push(
    vscode.commands.registerCommand("claudeRouter.remoteWorkspace.open", () =>
      service?.manage(),
    ),
  );
  void service.initialize().catch(() => {
    void vscode.window.showWarningMessage(
      (remoteLabels[manager.getResolvedUiLanguage()] || remoteLabels.en)[18],
    );
  });
}
/** Open host-owned binding status without sending account or computer credentials to a Webview. */
export async function openRemoteOffice(context: RemoteOfficeContext = {}, ui?: OfficePrompts): Promise<void> {
  await service?.openOffice(context, ui);
}

/** Keep replies inside the originating chat; no global focus or native configuration window is consulted. */
export async function receiveRemoteOffice(owner: string, message: RemoteOfficeRequest, context: RemoteOfficeContext,
  post: (response: RemoteOfficeResponse) => void, current: () => boolean): Promise<void> {
  await receiveOfficeDialog(owner, message, { context, post, current }, ui => openRemoteOffice(context, ui));
}

/** Observe only successful tool pairs on the exact runtime that produced them. */
export function captureArtifact(runtime:import('./registry').RemoteRuntime,event:import('../artifacts/index').ArtifactEvent):void {void service?.captureArtifact(runtime,event).catch(()=>{});}

/** Disconnect and flush remote evidence before local runtimes close on extension shutdown. */
export async function shutdownRemoteWorkspace(): Promise<void> {
  const current = service;
  service = undefined;
  await current?.close();
}
