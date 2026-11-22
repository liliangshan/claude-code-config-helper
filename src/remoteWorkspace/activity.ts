/** @file Observe conversation-local sends without reserving directories or changing local admission. */
import { notifyRemoteChange } from './registry';

const sends = new Map<object, number>();

/**
 * Count an in-flight send for one conversation without blocking any caller.
 * @param owner Stable identity of the conversation whose send is starting.
 * @returns Idempotent cleanup after that send settles.
 */
export function trackConversationSend(owner: object): () => void {
  sends.set(owner, (sends.get(owner) ?? 0) + 1);
  notifyRemoteChange();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const remaining = (sends.get(owner) ?? 1) - 1;
    if (remaining) sends.set(owner, remaining);
    else sends.delete(owner);
    notifyRemoteChange();
  };
}

/** Report only the selected conversation's pending sends, never activity elsewhere in its directory. */
export function hasConversationSend(owner: object): boolean {
  return (sends.get(owner) ?? 0) > 0;
}
