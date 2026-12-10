/** @file Visible transcript filtering and context-identity regression coverage. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { installVscodeStub } from "../../chat/__tests__/testUtils/vscodeStub";
import type { ChatMessage } from "../../chat/protocol";
installVscodeStub({ values: { claudeCodeConfigHelper: {} } });
const { visibleRecords } = require("../service") as typeof import("../service");

/** Tool payloads, thinking, system text and unfinished trailing output must never enter the remote snapshot. */
test("remote records include only bounded visible completed messages", () => {
  const messages: ChatMessage[] = [
    {
      id: "system",
      role: "system" as any,
      segments: [{ kind: "markdown", text: "SECRET_SYSTEM" }],
      createdAt: 1,
    },
    {
      id: "user",
      role: "user",
      segments: [
        { kind: "markdown", text: "Question" },
        { kind: "image", imageUrl: "data:image/png;base64,SECRET_IMAGE" },
      ],
      createdAt: 2,
    },
    {
      id: "reply",
      role: "assistant",
      segments: [
        {
          kind: "markdown",
          text: "SECRET_THINKING",
          thinking: { text: "SECRET_THINKING", complete: true },
        },
        { kind: "tool", text: "SECRET_TOOL" },
        { kind: "markdown", text: "Visible reply" },
      ],
      createdAt: 3,
    },
    {
      id: "partial",
      role: "assistant",
      segments: [{ kind: "markdown", text: "UNFINISHED" }],
      pending: true,
      createdAt: 4,
    },
  ];
  const records = visibleRecords(messages);
  assert.deepEqual(
    records.map((item) => item.text),
    ["Question", "Visible reply"],
  );
  assert.equal(JSON.stringify(records).includes("SECRET"), false);
  const huge = visibleRecords(
    Array.from({ length: 25 }, (_, i) => ({
      id: String(i),
      role: "user" as const,
      segments: [{ kind: "markdown" as const, text: "中".repeat(20000) }],
      createdAt: i,
    })),
  );
  assert.equal(huge.length, 20);
  assert.ok(Buffer.byteLength(JSON.stringify(huge)) <= 240 * 1024);
  assert.ok(huge.every((item) => item.truncated));
});

/** Both role projections must redact before either the per-record or serialized byte budget can split a credential. */
test('known secrets spanning record or batch cutoffs leave no partial marker', () => {
  const marker = 'fixture-private-credential';
  for (const role of ['user','assistant'] as const) {
    for (const width of [7995,15995]) {
      const text = '中'.repeat(width) + marker + '文'.repeat(16000-width);
      const messages: ChatMessage[] = Array.from({length:20},(_,i)=>({ id:`row-${i}`,role,createdAt:i,segments:[{kind:'markdown',text}] }));
      const records = visibleRecords(messages,undefined,[marker]);
      assert.deepEqual(records.map(r=>[r.id,r.role]),messages.map(m=>[m.id,m.role]));
      assert.ok(Buffer.byteLength(JSON.stringify(records))<=240*1024);
      assert.ok(records.every(r=>!r.text.includes('fixt') && !r.text.includes('credential')));
      const single = visibleRecords([messages[0]],undefined,[marker])[0];
      assert.ok(single.truncated && !single.text.includes('fixt'));
    }
  }
});
