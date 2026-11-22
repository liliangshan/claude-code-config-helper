/** @file Host-owned remote identities; modal request IDs never identify a bound conversation. */
export type RemoteChatArea = "main" | "parallel";

/** Address one explicitly authorized chat within a computer and canonical workspace root. */
export interface RemoteChatIdentity {
  chatArea?: RemoteChatArea;
  conversationId: string;
  sessionId?: string;
}

/** Build the same complete, non-secret scope for local caches and protocol comparisons. */
export function bindingScope(value: { workspacePath: string; chatArea?: RemoteChatArea; conversationId?: string }): string {
  return JSON.stringify([value.workspacePath, value.chatArea || "", value.chatArea ? value.conversationId || "" : ""]);
}
