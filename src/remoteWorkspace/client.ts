/** @file Prefix-safe private HTTP/WebSocket transport for the independent remote controller. */
import * as http from "node:http";
import * as https from "node:https";
import { createRequire } from "node:module";

export interface Machine {
  id: string;
  name: string;
  credential: string;
  identityVersion: number;
}
/** Credential of this installed product on one registered computer. The machine credential cannot tell products apart. */
export interface HostProof {
  id: string;
  credential: string;
  version: number;
  computerId: string;
  identityVersion: number;
}
export interface Account {
  base: string;
  userId: string;
  token: string;
  expiresAt: number;
  computer: Machine;
  /** Loaded from its own secret, never saved with the login. Absent on an older controller. */
  host?: HostProof;
}
/** Present the product credential only together with the computer identity it was issued for. */
function hostHeaders(account?: Partial<Account>): Record<string, string> {
  const { host, computer } = account ?? {};
  if (!host || !computer || host.computerId !== computer.id || host.identityVersion !== computer.identityVersion) return {};
  return { "x-host-id": host.id, "x-host-credential": host.credential, "x-host-version": String(host.version) };
}
export interface SocketLike {
  readyState: number;
  bufferedAmount: number;
  send(data: string): void;
  close(): void;
  on(event: string, listener: (...args: any[]) => void): void;
  removeAllListeners(): void;
}
/** Validate a system origin and its fixed prefix without silently sending credentials to a root endpoint. */
export function systemURL(value: string): string {
  const u = new URL(value);
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !["/workspace", "/workspace/"].includes(u.pathname)
  )
    throw new Error("INVALID_SYSTEM_URL");
  if (
    u.protocol !== "https:" &&
    !(
      u.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)
    )
  )
    throw new Error("HTTPS_REQUIRED");
  u.pathname = "/workspace/";
  return u.href;
}
/** HTTP statuses for which a read or idempotent connection restore may be retried. */
export function temporaryStatus(status?: number): boolean {
  return status === 408 || status === 429 || (status !== undefined && status >= 500 && status < 600);
}

/** Execute a bounded JSON request without redirects, body logging or inherited third-party credentials. */
export function remoteRequest<T>(
  base: string,
  route: string,
  body?: unknown,
  account?: Partial<Account>,
  method = body === undefined ? "GET" : "POST",
): Promise<T> {
  return new Promise((resolve, reject) => {
    const url = new URL("api/v1/" + route, systemURL(base));
    const bytes =
      body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (route === 'auth/reset/code/request' || route === 'auth/reset/code/confirm') headers['x-workspace-recovery'] = 'extension-code';
    if (route === 'auth/register/code/request' || route === 'auth/register/code/confirm') headers['x-workspace-registration'] = 'extension-code';
    if (bytes) headers["content-length"] = String(bytes.length);
    if (account?.token) headers.authorization = "Bearer " + account.token;
    if (account?.computer) {
      headers["x-computer-credential"] = account.computer.credential;
      headers["x-computer-version"] = String(account.computer.identityVersion);
      Object.assign(headers, hostHeaders(account));
    }
    const req = (url.protocol === "https:" ? https : http).request(
      url,
      { method, headers, timeout: 15000 },
      (res) => {
        const chunks: Buffer[] = [];
        let length = 0;
        res.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > 512 * 1024) {
            res.destroy(new Error("RESPONSE_TOO_LARGE"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", () => reject(new Error("REMOTE_TRANSPORT_ERROR")));
        res.on("end", () => {
          let result: any;
          try {
            result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            if ((res.statusCode ?? 500) < 300) { reject(new Error('INVALID_RESPONSE')); return; }
          }
          if ((res.statusCode ?? 500) >= 300) {
            reject(Object.assign(new Error(typeof result?.code === 'string' ? result.code : 'REMOTE_HTTP_' + res.statusCode),
              { statusCode: res.statusCode }));
            return;
          }
          resolve(result as T);
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("REMOTE_TIMEOUT")));
    req.on("error", () => reject(new Error("REMOTE_TRANSPORT_ERROR")));
    req.end(bytes);
  });
}
/** Create a Node WebSocket with explicit headers; no query-string credential or unsupported browser constructor. */
export function remoteSocket(account: Account): SocketLike {
  const require = createRequire(__filename);
  const WebSocket = require("ws") as new (
    url: string,
    options: unknown,
  ) => SocketLike;
  const url = new URL("ws", systemURL(account.base));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return new WebSocket(url.href, {
    headers: {
      authorization: "Bearer " + account.token,
      "x-computer-id": account.computer.id,
      "x-computer-credential": account.computer.credential,
      "x-computer-version": String(account.computer.identityVersion),
      ...hostHeaders(account),
    },
    handshakeTimeout: 15000,
    maxPayload: 256 * 1024,
    followRedirects: false,
  });
}
