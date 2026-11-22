/** @file Host-scoped global remote-office credentials; passwords and machine secrets use VS Code SecretStorage only. */
import * as vscode from "vscode";
import { createHash } from "node:crypto";
import { hostname, homedir } from "node:os";
import type { Machine } from "./client";
import { remoteRouteForURL, remoteRouteURL } from "./routes";

type Storage = Pick<vscode.ExtensionContext, "secrets" | "globalState">;

/** Last successful login is a single encrypted entry, not a history of accounts or passwords. */
export interface RememberedLogin {
  email: string;
  password: string;
}

/** Authenticated server metadata used to reject revoked, foreign or superseded local identities. */
export interface ComputerSummary {
  id: string;
  name: string;
  identityVersion: number;
  lastSeen: number;
  online?: boolean;
}

/** Hash storage identifiers without exposing credentials or workspace paths in storage keys. */
function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Separate execution environments while allowing all folders on one host to reuse its computer identity. */
export function remoteHostScope(): string {
  const authority = vscode.workspace.workspaceFolders?.[0]?.uri.authority || "";
  return digest(JSON.stringify([vscode.env.remoteName || "local", authority, hostname(), homedir()]));
}

/** Only the two build-owned routes share credentials; custom servers never inherit a public-service identity. */
function serviceScope(base: string): string {
  return remoteRouteForURL(base) ? "zhineng-workspace-v1" : base;
}

/** Check decrypted credential shape before it can affect routing or authentication. */
function machineFrom(raw: string | undefined): Machine | undefined {
  try {
    const value = JSON.parse(raw || "null");
    if (value && typeof value.id === "string" && value.id && typeof value.name === "string"
      && typeof value.credential === "string" && value.credential.length >= 8
      && Number.isSafeInteger(value.identityVersion) && value.identityVersion > 0) return value;
  } catch { /* Corrupt local data must not become a remote recovery request. */ }
  return undefined;
}

/** Read one encrypted last-login record; a missing/locked store never falls back to plaintext configuration. */
export async function readRememberedLogin(storage: Storage, host = remoteHostScope()): Promise<RememberedLogin | undefined> {
  try {
    const value = JSON.parse(await storage.secrets.get("remoteWorkspace.lastLogin.v1." + host) || "null");
    if (value && typeof value.email === "string" && value.email.length <= 254 && value.email.includes("@")
      && typeof value.password === "string" && value.password.length > 0 && value.password.length <= 1024) return value;
  } catch { /* Manual login remains possible when secure storage is unavailable. */ }
  return undefined;
}

/** Replace the last successful account atomically in encrypted storage; publish only its non-secret email globally. */
export async function rememberLogin(storage: Storage, login: RememberedLogin, host = remoteHostScope()): Promise<void> {
  await storage.secrets.store("remoteWorkspace.lastLogin.v1." + host, JSON.stringify({ email: login.email, password: login.password }));
  await storage.globalState.update("remoteWorkspace.lastLoginEmail.v1." + host, login.email);
}

/** Forget an obsolete password only for the recovered account; keep machine secrets and bindings. */
export async function forgetRememberedLogin(storage: Storage, email: string, host = remoteHostScope()): Promise<void> {
  const saved = await readRememberedLogin(storage, host);
  if (saved && saved.email.toLowerCase() === email.toLowerCase()) await storage.secrets.delete('remoteWorkspace.lastLogin.v1.' + host);
}

/** Find a same-host machine credential matching the authenticated list, including legacy per-route storage. */
export async function reusableMachine(storage: Storage, base: string, userId: string, list: ComputerSummary[], host = remoteHostScope()): Promise<Machine | undefined> {
  const keys = ["remoteWorkspace.machine.v2." + digest(JSON.stringify([host, serviceScope(base), userId]))];
  // Legacy keys lacked host scoping: migrate only local-host data, never SSH/WSL/container credentials.
  if (!vscode.env.remoteName && !vscode.workspace.workspaceFolders?.[0]?.uri.authority) {
    const bases = remoteRouteForURL(base) ? [base, remoteRouteURL(base === remoteRouteURL("cn") ? "global" : "cn")] : [base];
    keys.push(...bases.map(value => "remoteWorkspace.machine." + digest(value + userId)));
  }
  for (const key of keys) {
    const machine = machineFrom(await storage.secrets.get(key));
    const current = machine && list.find(item => item.id === machine.id && item.identityVersion === machine.identityVersion);
    if (machine && current) return { ...machine, name: current.name };
  }
  return undefined;
}

/** Save a shared-service identity for this execution host without changing credentials or disconnecting sibling folders. */
export async function saveMachine(storage: Storage, base: string, userId: string, machine: Machine, host = remoteHostScope()): Promise<void> {
  await storage.secrets.store("remoteWorkspace.machine.v2." + digest(JSON.stringify([host, serviceScope(base), userId])), JSON.stringify(machine));
}

/** Explicit identity recovery clears only this host's selected service/account identity, including local legacy aliases. */
export async function forgetMachine(storage: Storage, base: string, userId: string, host = remoteHostScope()): Promise<void> {
  await storage.secrets.delete("remoteWorkspace.machine.v2." + digest(JSON.stringify([host, serviceScope(base), userId])));
  if (!vscode.env.remoteName && !vscode.workspace.workspaceFolders?.[0]?.uri.authority) {
    const bases = remoteRouteForURL(base) ? [remoteRouteURL("cn"), remoteRouteURL("global")] : [base];
    for (const value of bases) await storage.secrets.delete("remoteWorkspace.machine." + digest(value + userId));
  }
}
