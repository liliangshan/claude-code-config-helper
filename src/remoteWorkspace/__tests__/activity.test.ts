/** @file Deterministic remote activity admission and crash-journal regressions. */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { trackConversationSend, hasConversationSend } from "../activity";
import { CommandJournal } from "../journal";
import { systemURL } from "../client";

/** Observing one conversation's send cannot reserve the directory or block another conversation. */
test("conversation send observation is independent and never acquires a workspace lock", () => {
  const first = {}, second = {};
  const releaseFirst = trackConversationSend(first);
  const releaseSecond = trackConversationSend(second);
  try {
    assert.equal(hasConversationSend(first), true);
    assert.equal(hasConversationSend(second), true);
    releaseFirst();
    assert.equal(hasConversationSend(first), false);
    assert.equal(hasConversationSend(second), true);
  } finally { releaseFirst(); releaseSecond(); }
  assert.equal(hasConversationSend(second), false);
});

/** Overlapping sends retain accurate observation and repeated cleanup cannot erase another send. */
test("conversation send observation is reference counted with idempotent cleanup", () => {
  const owner = {};
  const first = trackConversationSend(owner), second = trackConversationSend(owner);
  try {
    first(); first();
    assert.equal(hasConversationSend(owner), true);
    second();
    assert.equal(hasConversationSend(owner), false);
  } finally { first(); second(); }
});

/** Different VS Code workspace stores cannot execute one command twice after a window handoff. */
test("private command claims fence duplicate command IDs across host journals", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "remote-shared-claim-"));
  try {
    const first = new CommandJournal(path.join(cwd, "first", "commands.json")),
      second = new CommandJournal(path.join(cwd, "second", "commands.json"));
    await first.load();
    await second.load();
    const entry = {
      id: "command-shared-identity",
      hash: "hash",
      path: "file:///fixture",
      target: "target",
      targetVersion: 1,
      status: "pending",
      seq: 1,
    };
    assert.equal(await first.claim(entry), true);
    assert.equal(await second.claim(entry), false);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

/** A process restart retains possible execution evidence instead of resubmitting any user prompt. */
test("remote journal persists acceptance and converts interrupted execution to unknown", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "remote-journal-"));
  try {
    const file = path.join(cwd, "private", "commands.json"),
      journal = new CommandJournal(file);
    await journal.load();
    const entry = {
      id: "command-1",
      hash: "hash",
      path: "file:///fixture",
      target: "target",
      targetVersion: 1,
      status: "running",
      seq: 2,
    };
    await journal.put(entry);
    const restored = new CommandJournal(file);
    await restored.load();
    assert.equal(restored.get(entry.id)?.status, "unknown");
    assert.equal(restored.pending().length, 1);
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    await restored.put({
      ...restored.get(entry.id)!,
      status: "succeeded",
      result: "Done",
      seq: 3,
    });
    assert.equal(restored.get(entry.id)?.result, "Done");
    await fs.writeFile(file, "invalid json");
    await assert.rejects(() => new CommandJournal(file).load());
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
test('shared journal retains both routes, honors prior claims and never replays an acknowledged outcome',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'office-routes-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const file=(scope:string)=>path.join(root,scope,'host','commands.json');
  const cn=new CommandJournal(file('cn')),global=new CommandJournal(file('global'));
  const first={id:'command-first',hash:'one',path:'file:///sample',target:'main:one',targetVersion:4,status:'running',seq:2};
  const second={...first,id:'command-second',hash:'two',status:'succeeded'};
  const interrupted={...first,id:'claimed-only'};
  await cn.put(first);await global.put(second);assert.ok(await global.claim(interrupted));
  const open=async()=>{const journal=new CommandJournal(file('shared'),[file('cn'),file('global')]);await journal.load();return journal;};
  const merged=await open();assert.equal(merged.get(first.id)?.status,'unknown');assert.equal(merged.pending().length,2);
  assert.equal(await merged.claim(interrupted),false);await merged.put({...second,acked:true});
  const restored=await open();assert.deepEqual(restored.pending().map(e=>e.id),[first.id]);
  assert.equal(await restored.claim(interrupted),false);
});

/** Prefix and credentials must never be redirected or silently normalized to the existing marketing site. */
test("remote system URL requires the exact workspace prefix and TLS outside loopback", () => {
  assert.equal(
    systemURL("https://example.test/workspace"),
    "https://example.test/workspace/",
  );
  assert.equal(
    systemURL("http://127.0.0.1:8740/workspace/"),
    "http://127.0.0.1:8740/workspace/",
  );
  for (const value of [
    "https://example.test/",
    "https://user:secret@example.test/workspace/",
    "http://example.test/workspace/",
    "https://example.test/workspace/?token=x",
  ])
    assert.throws(() => systemURL(value));
});
