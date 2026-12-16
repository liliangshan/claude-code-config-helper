/** @file Crash-safe private command journal; pending commands become unknown, never automatic retries. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { redactCloudText } from '../cloudStorage/redaction';

function protectReceipt(value:JournalEntry):JournalEntry {
  const entry={...value};
  for (const key of ['result','finalReply'] as const) {
    if (typeof entry[key]==='string') entry[key]=redactCloudText(entry[key]);
  }
  return entry;
}

/** Durable task provenance, including the chat scope that accepted it. */
export interface JournalEntry {
  kind?: 'run';
  occurredAt?: number;
  chatArea?: import("./identity").RemoteChatArea;
  conversationId?: string;
  id: string;
  hash: string;
  path: string;
  target: string;
  targetVersion: number;
  status: string;
  seq: number;
  result?: string;
  /** Allowlisted host-side rejection reason, without user data. */
  code?: string;
  /** Optional mail-only final prose, separate from the unchanged web task result. */
  finalReply?: string;
  finalReplyTruncated?: boolean;
  truncated?: boolean;
  acked?: boolean;
  updatedAt?: number;
}
/** Serialize per-host command evidence to user storage with mode 0600 and atomic replacement. */
export class CommandJournal {
  private entries: Record<string, JournalEntry> = {};
  private operations: Promise<unknown> = Promise.resolve();
  /** Bind an account/computer-scoped file outside every workspace repository. */
  constructor(private readonly file: string) {}
  /** Load only structurally valid records; corrupt evidence fails closed instead of erasing it. */
  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("REMOTE_JOURNAL_INVALID");
      for (const value of Object.values(parsed) as JournalEntry[]) {
        if (
          !value ||
          typeof value.id !== "string" ||
          typeof value.hash !== "string" ||
          typeof value.path !== "string" ||
          !Number.isSafeInteger(value.seq)
        )
          throw new Error("REMOTE_JOURNAL_INVALID");
        if (["pending", "running"].includes(value.status)) {
          value.status = "unknown";
          value.seq += 1;
        }
      }
      this.entries = Object.fromEntries(Object.entries(parsed as Record<string,JournalEntry>).map(([id,value])=>[id,protectReceipt(value)]));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  /** Claim one command across hosts before persisting its receipt; a stale claim is unknown, never an invitation to retry. */
  async claim(entry: JournalEntry): Promise<boolean> {
    if (!/^[a-zA-Z0-9-]{8,128}$/.test(entry.id))
      throw new Error("REMOTE_COMMAND_ID_INVALID");
    const directory = path.join(
      path.dirname(path.dirname(this.file)),
      "claims",
    );
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      const file = await fs.open(
        path.join(directory, entry.id + ".json"),
        "wx",
        0o600,
      );
      try {
        await file.writeFile(
          JSON.stringify({
            id: entry.id,
            hash: entry.hash,
            path: entry.path,
            createdAt: Date.now(),
          }),
        );
        await file.sync();
      } finally {
        await file.close();
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }
  /** Return a detached receipt, including terminal evidence after an ACK was lost. */
  get(id: string): JournalEntry | undefined {
    const value = this.entries[id];
    return value && { ...value };
  }
  /** Enumerate only results still requiring acknowledgement, without ever re-executing them. */
  pending(): JournalEntry[] {
    return Object.values(this.entries)
      .filter((value) => !value.acked)
      .map((value) => ({ ...value }));
  }
  /** Persist one transition before callers publish it or begin any possible side effect. */
  put(entry: JournalEntry): Promise<void> {
    const operation = this.operations.then(async () => {
      const next = {
        ...this.entries,
        [entry.id]: { ...protectReceipt(entry), updatedAt: Date.now() },
      };
      for (const [id, value] of Object.entries(next)) {
        if (!value.acked) continue;
        if (Date.now() - (value.updatedAt ?? Date.now()) > 30 * 86400000)
          delete next[id];
      }
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temp = this.file + "." + randomUUID() + ".tmp";
      try {
        const handle = await fs.open(temp, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify(next));
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fs.rename(temp, this.file);
      } finally {
        await fs.rm(temp, { force: true }).catch(() => {});
      }
      this.entries = next;
    });
    this.operations = operation.catch(() => {});
    return operation;
  }
  /** Flush a pending receipt before extension deactivation releases its reservation. */
  async flush(): Promise<void> {
    await this.operations;
  }
}
