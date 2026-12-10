/** @file Validate live reads and screenshot persistence against the actual filesystem and CLI adapter. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { createHash } from "node:crypto";
import { encode } from "jpeg-js";
import { ArtifactIndex, SCREEN, type ArtifactEvent } from "../index";
import { installVscodeStub } from "../../chat/__tests__/testUtils/vscodeStub";
installVscodeStub({ values: {} });
/** Exercise real disk snapshots, current Markdown, immutable pixels and signed selection. */
test("one signed index, live Markdown, immutable screenshots and private grants", async (t) => {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "preview-")),
  );
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "report.md");
  await fs.writeFile(file, "first");
  const index = new ArtifactIndex(dir, "scope", "test-secret", () => {});
  const write: ArtifactEvent = {
    call: "tool:1",
    name: "Write",
    input: { file_path: file },
    content: null,
  };
  const id = await index.capture(write);
  assert.ok(id);
  assert.equal(
    await index.capture({ ...write, name: "Edit", call: "tool:2" }),
    id,
  );
  await fs.writeFile(file, "second");
  assert.equal((await index.read(id, "md")).bytes.toString(), "second");
  assert.equal((await index.list(0)).items.length, 1);
  const pic = encode({ width: 3, height: 3, data: Buffer.alloc(36, 255) }).data;
  const ev = {
    call: "tool:3",
    name: SCREEN,
    content: [
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/jpeg",
          data: Buffer.from(pic).toString("base64"),
        },
      },
    ],
  };
  const sid = await index.capture(ev);
  assert.ok(sid);
  await index.capture(ev);
  await index.cleanup();
    assert.ok((await index.list(0)).items.some(r => r.id === sid && r.kind === 'screen'));
  const { row, bytes } = await index.read(sid, "screen");
  assert.equal(row.md5, createHash("md5").update(bytes).digest("hex"));
  assert.equal((await index.list(0)).items.length, 2);
  const other = new ArtifactIndex(dir, "another", "test-secret", () => {});
  assert.deepEqual((await other.list(0)).items, []);
  await fs.unlink(file);
  await assert.rejects(index.read(id, "md"));
  await fs.symlink(process.execPath, file);
  await assert.rejects(index.read(id, "md"));
  const catalog = path.join(
    dir,
    ".LLSOAI",
    "artifacts",
    createHash("sha256").update("scope").digest("hex"),
    "index.json",
  );
  const raw = await fs.readFile(catalog, "utf8");
  assert.ok(!raw.includes("second"));
  const v = JSON.parse(raw);
  v.items[0].name = "other.md";
  await fs.writeFile(catalog, JSON.stringify(v));
  await assert.rejects(index.list(0), /INVALID_INDEX/);
});
/** R20: a workspace root alias is accepted, without authorizing its siblings or following a retargeted alias. */
test('R20 alias and canonical root share one artifact index without expanding its boundary', async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'r20-artifact-')));
  t.after(() => fs.rm(base,{recursive:true,force:true}));
  const root=path.join(base,'project'), other=path.join(base,'project-other'), alias=path.join(base,'alias');
  await fs.mkdir(root); await fs.mkdir(other); await fs.symlink(root,alias,'junction');
  for(const dir of [root,other]) await fs.writeFile(path.join(dir,'note.md'),'fixture');
  const idx=new ArtifactIndex(alias,'scope','fixture',()=>{});
  const capture=(file:string,call:string)=>idx.capture({name:'Write',input:{file_path:file},call,content:null});
  const id=await capture(path.join(alias,'note.md'),'one'); assert.ok(id);
  assert.equal(await capture(path.join(root,'note.md'),'two'),id); assert.equal((await idx.read(id,'md')).row.name,'note.md');
  assert.equal((await new ArtifactIndex(root,'scope','fixture',()=>{}).list(0)).items.length,1);
  await assert.rejects(capture(path.join(other,'note.md'),'outside'));
  await fs.symlink(other,path.join(root,'out'),'junction');await assert.rejects(capture('out/note.md','link'));
  await fs.unlink(alias); await fs.symlink(other,alias,'junction');await assert.rejects(idx.list(0));
  await assert.rejects(new ArtifactIndex(alias,'scope','fixture',()=>{},root).cleanup(), /STALE_TARGET/);
  await assert.rejects(fs.stat(path.join(other,'.LLSOAI')),{code:'ENOENT'});
});

/** Feed the actual CLI event parser used by both desktop runtimes; reject unpaired and failed results. */
test("artifact observer gets original screenshot only on a matching successful tool result", () => {
  const { StreamJsonCliAdapter } =
    require("../../chat/cli/cliAdapter") as typeof import("../../chat/cli/cliAdapter");
  const events: ArtifactEvent[] = [];
  const a = new StreamJsonCliAdapter(
    {
      onChunk: () => ({ dispose() {} }),
      onExit: () => ({ dispose() {} }),
    } as any,
    undefined,
    (e) => events.push(e),
  );
  const feed = (type: string, block: unknown) =>
    a.parseOutput({
      source: "stdout",
      text: JSON.stringify({ type, message: { content: [block] } }) + "\n",
      receivedAt: 1,
    });
  try {
    feed("assistant", {
      type: "tool_use",
      id: "doc",
      name: "Write",
      input: { file_path: "doc.md" },
    });
    feed("user", {
      type: "tool_result",
      tool_use_id: "doc",
      is_error: true,
      content: "denied",
    });
    feed("user", { type: "tool_result", tool_use_id: "orphan", content: [] });
    feed("assistant", {
      type: "tool_use",
      id: "screen",
      name: SCREEN,
      input: {},
    });
    const block = {
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: "TEST_BYTES" },
    };
    const rendered = feed("user", {
      type: "tool_result",
      tool_use_id: "screen",
      content: [block],
    });
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].content, [block]);
    assert.equal(events[0].call, "tool:screen");
    assert.ok(!JSON.stringify(rendered).includes("TEST_BYTES"));
  } finally {
    a.dispose();
  }
});
