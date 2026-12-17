/** @file Signed, bounded local index for user-requested artifact reads. Nothing here performs network I/O. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { constants } from "node:fs";
import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { OwnedFileLock } from "../sharedFiles/ownedFileLock";
import { normalizeBytes } from "../sharedFiles/upload";

export const SCREEN = "mcp__llsccaiBrowser__browser_screenshot";
export interface ArtifactEvent {
  call: string;
  name: string;
  input?: unknown;
  content: unknown;
}
interface Row {
  id: string;
  kind: "md" | "screen";
  name: string;
  call: string;
  updatedAt: number;
  md5?: string;
  sha256?: string;
  size?: number;
}
const cleanupDay = new Map<string, number>();
const queues = new Map<string, Promise<unknown>>();
/** Serialize read-modify-write operations within a host and fail closed if another window owns the lock. */
async function locked<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const previous = queues.get(dir) ?? Promise.resolve();
  const task = previous
    .catch(() => {})
    .then(async () => {
      const lock = new OwnedFileLock(path.join(dir, ".lock"));
      await lock.acquire();
      try {
        return await fn();
      } finally {
        await lock.release();
      }
    });
  queues.set(dir, task);
  try {
    return await task;
  } finally {
    if (queues.get(dir) === task) queues.delete(dir);
  }
}
/** Read a bounded regular file via one descriptor; reject links, replacements and modifications during reading. */
async function readRegular(file: string, max: number) {
  if ((await fs.realpath(file)) !== file) throw Error("FILE_CHANGED");
  const fd = await fs.open(
    file,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW || 0) |
      (constants.O_NONBLOCK || 0),
  );
  try {
    const before = await fd.stat();
    if (!before.isFile() || before.size > max) throw Error("FILE_TOO_LARGE");
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await fd.stat(),
      at = await fs.lstat(file);
    if (
      offset !== before.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      at.dev !== before.dev ||
      at.ino !== before.ino ||
      (await fs.realpath(file)) !== file
    )
      throw Error("FILE_CHANGED");
    return bytes.subarray(0, offset);
  } finally {
    await fd.close();
  }
}
/** Extract only a bounded original tool image block (Anthropic or MCP encoding). */
function imageBlock(content: unknown): Buffer {
  const block =
    Array.isArray(content) && content.find((b) => b?.type === "image");
  const src = block?.source ?? block;
  const raw = src?.data;
  if (
    !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
      src?.media_type ?? src?.mimeType,
    ) ||
    typeof raw !== "string" ||
    !raw.length ||
    raw.length > 28_000_000 ||
    !/^[a-z0-9+/]+=*$/i.test(raw)
  )
    throw Error("INVALID_IMAGE");
  return Buffer.from(raw, "base64");
}
/** Resolve a Markdown path lexically inside the bound root, excluding private directories and nonlocal path syntax. */
function markdownPath(root: string, file: unknown) {
  if (
    typeof file !== "string" ||
    file.length > 1024 ||
    /[\x00-\x1f]/.test(file) ||
    path.extname(file).toLowerCase() !== ".md"
  )
    throw Error("INVALID_FILE");
  const rel = path.relative(root, path.resolve(root, file));
  if (
    !rel ||
    path.isAbsolute(rel) ||
    rel.split(path.sep).some((s) => s.startsWith("."))
  )
    throw Error("INVALID_FILE");
  return rel;
}
/** Return the first millisecond of yesterday in the storage calendar (UTC+8). */
function oldest() {
  return (
    Math.floor((Date.now() + 28800000) / 86400000) * 86400000 -
    28800000 -
    86400000
  );
}
/** Own one grant-scoped, authenticated local file list; caller rechecks the grant across async boundaries. */
export class ArtifactIndex {
  private root?: string;
  private readonly scopeDirectory: string;
  /** Directory-specific retention marker, not authorization. Callers must still validate grants for every index operation. */
  static needsCleanup(canonicalRoot: string, grant: string): boolean {
    const dir = path.join(canonicalRoot, '.LLSOAI', 'artifacts', ArtifactIndex.scopeName(grant));
    return cleanupDay.get(dir) !== oldest();
  }
  /** Derive the same private directory name for the maintenance hint and the signed index. */
  private static scopeName(grant: string): string {
    return createHash('sha256').update(grant).digest('hex');
  }
  /** Bind the spelling of the authorized root. Resolve it before any I/O and keep all descendants symlink-free. */
  constructor(
    private readonly rootAlias: string,
    private grant: string,
    private key: string,
    private check: () => void,
    private readonly authorizedRoot?: string,
  ) {
    this.scopeDirectory = ArtifactIndex.scopeName(grant);
  }
  /** Recheck the alias, not just the canonical path, so changing its target cannot move an existing grant. */
  private async bindRoot(): Promise<string> {
    this.check();
    const root = await fs.realpath(this.rootAlias);
    this.check();
    if ((this.authorizedRoot !== undefined && root !== this.authorizedRoot) || (this.root !== undefined && root !== this.root)) throw Error("STALE_TARGET");
    return this.root ??= root;
  }
  /** Only accessed after bindRoot; queues and retention use the same canonical directory for either spelling. */
  private get dir(): string { return path.join(this.root!, ".LLSOAI", "artifacts", this.scopeDirectory); }
  /** Create private directory components one at a time; never traverse a preexisting symlink. */
  private async directory() {
    let parent = await this.bindRoot();
    for (const part of [
      ".LLSOAI",
      "artifacts",
      path.basename(this.dir),
      "screenshots",
    ]) {
      parent = path.join(parent, part);
      try {
        await fs.mkdir(parent, { mode: 0o700 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      if (
        (await fs.realpath(parent)) !== parent ||
        !(await fs.lstat(parent)).isDirectory()
      )
        throw Error("INVALID_FILE");
    }
    this.check();
    const ignore = path.join(path.dirname(this.dir), ".gitignore");
    try {
      await fs.writeFile(ignore, "*\n", { flag: "wx", mode: 0o600 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  /** Authenticate index version and binding generation as well as its rows. */
  private mac(rows: Row[]) {
    return createHmac("sha256", this.key)
      .update(JSON.stringify([1, this.grant, rows]))
      .digest("hex");
  }
  /** Read only host-signed index data, treating a new folder as empty. */
  private async rows(): Promise<Row[]> {
    let raw: Buffer;
    try {
      raw = await readRegular(path.join(this.dir, "index.json"), 2 << 20);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const v = JSON.parse(raw.toString());
    if (
      v.version !== 1 ||
      !Array.isArray(v.items) ||
      v.items.length > 512 ||
      !/^\w{64}$/.test(v.mac) ||
      !timingSafeEqual(Buffer.from(v.mac), Buffer.from(this.mac(v.items)))
    )
      throw Error("INVALID_INDEX");
    return v.items;
  }
  /** Publish private bytes via an exclusive temporary file and atomic rename. */
  private async write(file: string, data: Buffer | string) {
    this.check();
    if ((await fs.realpath(path.dirname(file))) !== path.dirname(file))
      throw Error("INVALID_FILE");
    const tmp = file + "." + randomUUID() + ".tmp";
    await fs.writeFile(tmp, data, { mode: 0o600, flag: "wx" });
    try {
      this.check();
      await fs.rename(tmp, file);
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
  }
  /** Retain only current screenshot files and remove managed orphan files without following links. */
  private async prune(rows: Row[]) {
    const live = new Set(
      rows.filter((r) => r.kind === "screen").map((r) => r.id + ".jpg"),
    );
    const dir = path.join(this.dir, "screenshots");
    if ((await fs.realpath(dir)) !== dir) throw Error("INVALID_FILE");
    for (const entry of await fs.readdir(dir, { withFileTypes: true }))
      if (
        entry.isFile() &&
        /^[a-f0-9-]{36}\.jpg$/.test(entry.name) &&
        !live.has(entry.name)
      )
        await fs.unlink(path.join(dir, entry.name));
  }
  /** Record a genuinely paired successful tool event; preserve one MD row per path and one screenshot per call. */
  async capture(e: ArtifactEvent) {
    if (
      !e.call ||
      e.call.length > 512 ||
      !["Read", "Write", "Edit", SCREEN].includes(e.name)
    )
      return;
    await this.directory();
    return locked(this.dir, async () => {
      let rows = (await this.rows()).filter(
        (r) => r.kind === "md" || r.updatedAt >= oldest(),
      );
      if (rows.some((r) => r.call === e.call)) return;
      const row: Row = {
        id: randomUUID(),
        kind: e.name === SCREEN ? "screen" : "md",
        name: "Screenshot.jpg",
        call: e.call,
        updatedAt: Date.now(),
      };
      if (row.kind === "md") {
        const root = await this.bindRoot();
        const input = (e.input as { file_path?: unknown })?.file_path;
        // Accept absolute paths under the originally bound spelling as well as its canonical spelling.
        // Map only that root prefix; never realpath an arbitrary input to bypass the child-link policy.
        const fromAlias = typeof input === 'string' && path.isAbsolute(input) ? path.relative(this.rootAlias, input) : undefined;
        const insideAlias = fromAlias !== undefined && !path.isAbsolute(fromAlias) && fromAlias !== '..' && !fromAlias.startsWith('..' + path.sep);
        row.name = markdownPath(root, insideAlias ? fromAlias : input);
        const file = path.join(root, row.name);
        if (
          (await fs.realpath(file)) !== file ||
          !(await fs.lstat(file)).isFile()
        )
          throw Error("INVALID_FILE");
        row.id =
          rows.find((r) => r.kind === "md" && r.name === row.name)?.id ??
          row.id;
      } else {
        const bytes = await normalizeBytes(
          imageBlock(e.content),
          new AbortController().signal,
        );
        row.size = bytes.length;
        row.md5 = createHash("md5").update(bytes).digest("hex");
        row.sha256 = createHash("sha256").update(bytes).digest("hex");
        await this.write(
          path.join(this.dir, "screenshots", row.id + ".jpg"),
          bytes,
        );
      }
      let size = 0;
      rows = [row, ...rows.filter((r) => r.id !== row.id)]
        .slice(0, 512)
        .filter(
          (r) => (size += r.size || 0) <= 64 * 1024 * 1024 || r.kind === "md",
        );
      await this.write(
        path.join(this.dir, "index.json"),
        JSON.stringify({ version: 1, items: rows, mac: this.mac(rows) }),
      );
      await this.prune(rows);
      return row.id;
    });
  }
  /** Return bounded display metadata without reading any Markdown or screenshot body. */
  async list(offset: number) {
    await this.directory();
    const rows = (await this.rows()).filter(
      (r) => r.kind === "md" || r.updatedAt >= oldest(),
    );
    this.check();
    return {
      items: rows
        .slice(offset, offset + 30)
        .map(({ id, kind, name, updatedAt }) => ({
          id,
          kind,
          name,
          updatedAt,
        })),
      next: offset + 30 < rows.length ? offset + 30 : null,
    };
  }
  /** Run local screenshot retention at most once per Beijing day, without loading the file list on heartbeats. */
  async cleanup() {
    await this.bindRoot();
    if (cleanupDay.get(this.dir) !== oldest()) {
      await this.directory();
      await locked(this.dir, async () => {
        const rows = await this.rows(),
          keep = rows.filter((r) => r.kind === "md" || r.updatedAt >= oldest());
        if (keep.length !== rows.length)
          await this.write(
            path.join(this.dir, "index.json"),
            JSON.stringify({ version: 1, items: keep, mac: this.mac(keep) }),
          );
        await this.prune(keep);
        cleanupDay.set(this.dir, oldest());
      });
    }

  }
  /** Read current local text or verified immutable screenshot bytes only for an indexed random ID. */
  async read(id: string, kind: Row["kind"]) {
    await this.directory();
    const r = (await this.rows()).find((r) => r.id === id && r.kind === kind);
    if (!r || (kind === "screen" && r.updatedAt < oldest()))
      throw Error("NOT_FOUND");
    const root = await this.bindRoot();
    const bytes = await readRegular(
      kind === "md"
        ? path.join(root, markdownPath(root, r.name))
        : path.join(this.dir, "screenshots", r.id + ".jpg"),
      kind === "md" ? 1 << 20 : 2 << 20,
    );
    this.check();
    if (kind === "md") {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (bytes.includes(0)) throw Error("INVALID_MARKDOWN");
    } else if (createHash("sha256").update(bytes).digest("hex") !== r.sha256)
      throw Error("FILE_CHANGED");
    return { row: r, bytes };
  }
}
