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
