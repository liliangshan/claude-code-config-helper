/** @file Host-scoped global remote-office credentials; passwords and machine secrets use VS Code SecretStorage only. */
import * as vscode from "vscode";
import { createHash, randomUUID } from "node:crypto";
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { hostname, homedir } from "node:os";
import type { HostProof, Machine } from "./client";
import { remoteRouteForURL, remoteRouteURL } from "./routes";

type Storage = Pick<vscode.ExtensionContext, 'secrets' | 'globalState'> & Partial<Pick<vscode.ExtensionContext, 'extensionUri' | 'globalStorageUri' | 'extension'>>;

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
  /** Installed products that enrolled on this computer, for display only. Absent on an older controller. */
  products?: string[];
}

/** Hash storage identifiers without exposing credentials or workspace paths in storage keys. */
function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Resolve the extension's host, not the active folder. Keep established authority-based keys when available. */
export async function remoteHostScope(storage: Storage): Promise<string> {
  const name = vscode.env.remoteName || 'local';
  const authorities = new Set([storage.extensionUri, storage.globalStorageUri].filter(uri => uri?.scheme === 'vscode-remote' && uri.authority).map(uri => uri!.authority));
  if (authorities.size > 1) throw new Error('REMOTE_HOST_IDENTITY_UNAVAILABLE');
  let authority = [...authorities][0] || '';
  if (name !== 'local' && !authority) {
    // Remote extension hosts can expose file: URIs even in a connected window. Use host-private storage,
    // not machineId alone (which can identify the client), hostname alone, or an empty-folder legacy key.
    const root = storage.globalStorageUri?.fsPath;
    if (!root || !path.isAbsolute(root) || !storage.extension || storage.extension.extensionKind !== vscode.ExtensionKind.Workspace) {
      throw new Error('REMOTE_HOST_IDENTITY_UNAVAILABLE'); // A local UI host's storage is not a remote device identity.
    }
    await fs.mkdir(root, {recursive:true,mode:0o700});
    const file=path.join(root,'office-host-id.v1');
    const read = async () => {
      const before = await fs.lstat(file);
      if (!before.isFile() || before.size !== 36) throw new Error('REMOTE_HOST_IDENTITY_UNAVAILABLE');
      const handle = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error('REMOTE_HOST_IDENTITY_UNAVAILABLE');
        const bytes = Buffer.alloc(37);
        const {bytesRead} = await handle.read(bytes, 0, bytes.length, 0);
        const id = bytes.subarray(0, bytesRead).toString('utf8');
        if (bytesRead !== 36 || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) throw new Error('REMOTE_HOST_IDENTITY_UNAVAILABLE');
        return id;
      } finally { await handle.close(); }
    };
    let id:string;
    try {id=await read();} catch(e) {
      if ((e as NodeJS.ErrnoException).code!=='ENOENT') throw e;
      const fresh=randomUUID(), tmp=path.join(root,`office-host-${fresh}.tmp`);
      await fs.writeFile(tmp,fresh,{flag:'wx',mode:0o600});
      try {await fs.link(tmp,file);} catch(err) {if((err as NodeJS.ErrnoException).code!=='EEXIST')throw err;} finally {await fs.unlink(tmp);}
      id=await read();
    }
    authority='host-storage:'+id;
  }
  return digest(JSON.stringify([name, authority, hostname(), homedir()]));
}

/** Only the two build-owned routes share credentials; custom servers never inherit a public-service identity. */
export function serviceScope(base: string): string {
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
export async function readRememberedLogin(storage: Storage, host?: string): Promise<RememberedLogin | undefined> {
  try {
    host ??= await remoteHostScope(storage);
    const value = JSON.parse(await storage.secrets.get("remoteWorkspace.lastLogin.v1." + host) || "null");
    if (value && typeof value.email === "string" && value.email.length <= 254 && value.email.includes("@")
      && typeof value.password === "string" && value.password.length > 0 && value.password.length <= 1024) return value;
  } catch { /* Manual login remains possible when secure storage is unavailable. */ }
  return undefined;
}

/** Replace the last successful account atomically in encrypted storage; publish only its non-secret email globally. */
export async function rememberLogin(storage: Storage, login: RememberedLogin, host?: string): Promise<void> {
  host ??= await remoteHostScope(storage);
  await storage.secrets.store("remoteWorkspace.lastLogin.v1." + host, JSON.stringify({ email: login.email, password: login.password }));
  await storage.globalState.update("remoteWorkspace.lastLoginEmail.v1." + host, login.email);
}

/** Forget an obsolete password only for the recovered account; keep machine secrets and bindings. */
export async function forgetRememberedLogin(storage: Storage, email: string, host?: string): Promise<void> {
  host ??= await remoteHostScope(storage);
  const saved = await readRememberedLogin(storage, host);
  if (saved && saved.email.toLowerCase() === email.toLowerCase()) await storage.secrets.delete('remoteWorkspace.lastLogin.v1.' + host);
}

/** Find a same-host machine credential matching the authenticated list, including legacy per-route storage. */
export async function reusableMachine(storage: Storage, base: string, userId: string, list: ComputerSummary[], host?: string): Promise<Machine | undefined> {
  host ??= await remoteHostScope(storage);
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
export async function saveMachine(storage: Storage, base: string, userId: string, machine: Machine, host?: string): Promise<void> {
  host ??= await remoteHostScope(storage);
  await storage.secrets.store("remoteWorkspace.machine.v2." + digest(JSON.stringify([host, serviceScope(base), userId])), JSON.stringify(machine));
}

/** The product credential has its own encrypted entry, so replacing it never rewrites the machine identity or a login. */
function hostKey(host: string, base: string, userId: string): string {
  return "remoteWorkspace.host.v1." + digest(JSON.stringify([host, serviceScope(base), userId]));
}

/** Read the product credential only if it was issued for exactly this computer identity. */
export async function loadHostInstance(storage: Storage, base: string, userId: string, machine: Machine, host?: string): Promise<HostProof | undefined> {
  host ??= await remoteHostScope(storage);
  try {
    const value = JSON.parse(await storage.secrets.get(hostKey(host, base, userId)) || "null");
    if (value && typeof value.id === "string" && value.id && typeof value.credential === "string" && value.credential.length >= 8
      && Number.isSafeInteger(value.version) && value.version > 0
      && value.computerId === machine.id && value.identityVersion === machine.identityVersion) return value;
  } catch { /* A damaged entry must not become another product's identity. */ }
  return undefined;
}

/** Save the credential right after it was issued. The controller never shows it again. */
export async function saveHostInstance(storage: Storage, base: string, userId: string, proof: HostProof, host?: string): Promise<void> {
  host ??= await remoteHostScope(storage);
  await storage.secrets.store(hostKey(host, base, userId), JSON.stringify(proof));
}

/** Drop a refused credential unless another window has already stored a newer one. */
export async function forgetHostInstance(storage: Storage, base: string, userId: string, refused: HostProof, host?: string): Promise<void> {
  host ??= await remoteHostScope(storage);
  const key = hostKey(host, base, userId), saved = await storage.secrets.get(key);
  if (saved && saved.includes(JSON.stringify(refused.credential))) await storage.secrets.delete(key);
}

/** Explicit identity recovery clears only this host's selected service/account identity, including local legacy aliases. */
export async function forgetMachine(storage: Storage, base: string, userId: string, host?: string, expected?: Machine): Promise<void> {
  host ??= await remoteHostScope(storage);
  const keys = ["remoteWorkspace.machine.v2." + digest(JSON.stringify([host, serviceScope(base), userId]))];
  if (!vscode.env.remoteName && !vscode.workspace.workspaceFolders?.[0]?.uri.authority) {
    const bases = remoteRouteForURL(base) ? [remoteRouteURL("cn"), remoteRouteURL("global")] : [base];
    keys.push(...bases.map(value => "remoteWorkspace.machine." + digest(value + userId)));
  }
  for (const key of keys) {
    // Another workspace may already hold an updated credential under this shared machine key.
    if (expected) {
      const stored = machineFrom(await storage.secrets.get(key));
      if (!stored || stored.id !== expected.id || stored.identityVersion !== expected.identityVersion || stored.credential !== expected.credential) continue;
    }
    await storage.secrets.delete(key);
  }
  // The product credential was issued for this machine identity and ends with it.
  const proof = expected ? await loadHostInstance(storage, base, userId, expected, host) : undefined;
  if (!expected || proof) await storage.secrets.delete(hostKey(host, base, userId));
}
