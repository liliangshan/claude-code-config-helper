/** @file Privacy-bounded extension socket lifecycle evidence; raw errors, URLs and business frames are never logged. */
import { Logger } from "../logger";
import type { SocketLike } from "./client";

/** Track one connection independently of service generations, with constant-memory heartbeat counters. */
export class RemoteSocketDiagnostics {
  private readonly started = Date.now();
  private connectionId?: string;
  private lastPing?: number;
  private lastMessage?: number;
  private pings = 0;
  private ended = false;

  /** Observe transport callbacks only; do not change timeout, authentication, retry or task behavior. */
  constructor(private readonly socket: SocketLike) {
    this.log("connect");
    socket.on("open", () => this.log("open"));
    socket.on("ping", () => { this.pings++; this.lastPing = Date.now(); });
    socket.on("message", () => { this.lastMessage = Date.now(); });
    socket.on("error", (error: { code?: unknown }) => {
      const code = ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ERR_TLS_CERT_ALTNAME_INVALID"].includes(String(error?.code)) ? String(error.code) : "transport_error";
      this.log("error", { errorClass: code });
    });
    socket.on("unexpected-response", (_request: unknown, response: { statusCode?: number }) => {
      this.log("handshake_rejected", { httpStatus: Number.isInteger(response.statusCode) ? response.statusCode : undefined });
    });
    socket.on("close", (code: number) => {
      if (this.ended) return;
      this.log("close", { closeCode: Number.isInteger(code) ? code : undefined });
      this.ended = true;
    });
  }

  /** Accept only a server-generated non-secret connection identifier for cross-service correlation. */
  hello(connectionId: unknown): void {
    this.connectionId = typeof connectionId === "string" && /^[a-f0-9]{48}$/.test(connectionId) ? connectionId : undefined;
    this.log("hello");
  }

  /** Emit only the recovery phase, never binding paths, chat identifiers or status payloads. */
  binding(event: 'receiver_conflict' | 'status_probe' | 'ownership_restored'): void { this.log(event); }

  /** Record the exact existing reconnect delay, even after the close snapshot has been emitted. */
  retry(delay: number): void { this.log("retry", { retryMs: Math.round(delay) }); }

  /** Attribute service-driven disconnects before listeners are removed; do not imply a network failure. */
  dispose(): void {
    if (this.ended) return;
    this.log("local_disconnect");
    this.ended = true;
  }

  /** Emit only internally constructed event fields and scalar evidence, never a socket or Error object. */
  private log(event: string, extra: Record<string, unknown> = {}): void {
    const now = Date.now();
    Logger.info("remote-workspace.ws", { event, connectionId: this.connectionId, lifetimeMs: Math.max(0, now - this.started),
      pingReceived: this.pings, lastPingAgeMs: this.lastPing === undefined ? -1 : Math.max(0, now - this.lastPing),
      lastMessageAgeMs: this.lastMessage === undefined ? -1 : Math.max(0, now - this.lastMessage),
      readyState: this.socket.readyState, bufferedBytes: this.socket.bufferedAmount, ...extra });
  }
}
