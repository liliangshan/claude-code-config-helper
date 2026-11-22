/** @file Action-specific HTTPS adapter for desktop artifact replies. No caller supplies URLs or filesystem paths. */
import * as http from "node:http";
import * as https from "node:https";
import { systemURL, type Account } from "../remoteWorkspace/client";
import type { ArtifactIndex } from "./index";
export interface ArtifactFrame {
  requestId: string;
  action: "list" | "screen" | "md";
  itemId: string;
  offset: number;
  deadline: number;
  epoch: string;
}
/** Post a bounded result to the controller without redirects or content logging. Revoke in-flight I/O on scope change. */
async function reply(
  a: Account,
  f: ArtifactFrame,
  step: string,
  body: Buffer,
  check: () => void,
  code = "",
) {
  check();
  const url = new URL(
    `api/v1/computers/${encodeURIComponent(a.computer.id)}/artifacts/${f.requestId}/${step}`,
    systemURL(a.base),
  );
  return new Promise<{ state?: string }>((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http).request(
      url,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + a.token,
          "x-computer-version": String(a.computer.identityVersion),
          "x-computer-credential": a.computer.credential,
          "x-artifact-epoch": f.epoch,
          "x-artifact-error": code,
          "content-type":
            step === "upload"
              ? "image/jpeg"
              : step === "result" && f.action === "md"
                ? "text/markdown; charset=utf-8"
                : "application/json",
          "content-length": body.length,
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("error", reject);
        res.on("data", (s) => {
          text += s;
          if (text.length > 4096) res.destroy(Error("INVALID_RESPONSE"));
        });
        res.on("end", () => {
          try {
            check();
            if (res.statusCode !== 200) throw Error("ARTIFACT_UNAVAILABLE");
            resolve(JSON.parse(text));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    const end = Date.now() + Math.min(600000, f.deadline - Date.now());
    const timer = setInterval(() => {
      try {
        check();
        if (Date.now() > end) throw Error("REMOTE_TIMEOUT");
      } catch {
        req.destroy(Error("STALE_TARGET"));
      }
    }, 250);
    req.once("close", () => clearInterval(timer));
    req.once("error", reject);
    req.end(body);
  });
}
/** Handle a verified viewer click only, reading Markdown live and reserving before sending any screenshot bytes. */
export async function serveArtifact(
  a: Account,
  f: ArtifactFrame,
  index: ArtifactIndex,
  check: () => void,
) {
  if (
    !/^[a-f0-9]{48}$/.test(f.requestId) ||
    !Number.isSafeInteger(f.deadline) ||
    f.deadline > Date.now() + 665000
  )
    return;
  try {
    check();
    if (f.action === "list") {
      if (!Number.isInteger(f.offset) || f.offset < 0 || f.offset > 512)
        throw Error("INVALID_REQUEST");
      await reply(
        a,
        f,
        "result",
        Buffer.from(JSON.stringify(await index.list(f.offset))),
        check,
      );
      return;
    }
    if (f.action !== "md" && f.action !== "screen") return;
    const { row, bytes } = await index.read(f.itemId, f.action);
    if (f.action === "md") {
      await reply(a, f, "result", bytes, check);
      return;
    }
    const meta = Buffer.from(
      JSON.stringify({ md5: row.md5, sha256: row.sha256, size: row.size }),
    );
    while (Date.now() < f.deadline) {
      const v = await reply(a, f, "reserve", meta, check);
      if (v.state === "ready") return;
      if (v.state === "upload") {
        await reply(a, f, "upload", bytes, check);
        return;
      }
      if (v.state !== "wait") throw Error("INVALID_RESPONSE");
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw Error("REMOTE_TIMEOUT");
  } catch (e) {
    const code =
      (e as NodeJS.ErrnoException).code === "ENOENT"
        ? "NOT_FOUND"
        : (e as Error).message;
    await reply(
      a,
      f,
      "error",
      Buffer.alloc(0),
      check,
      /^[A-Z_]{3,40}$/.test(code) ? code : "ARTIFACT_UNAVAILABLE",
    ).catch(() => {});
  }
}
