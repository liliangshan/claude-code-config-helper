/** @file Host-only origins for assistant segments. Never serialized into history or Webview messages. */
import type { ChatMessage, ChatSegment } from '../chat/protocol';

interface Origin { offset: number; request: string; result?: ChatSegment['tool']; paths?: ChatSegment['tool'] }
const origins = new WeakMap<ChatMessage, WeakMap<ChatSegment, Origin>>();

/** Called only when the host accepts a segment. Offsets in restored history are already
 * original offsets. Retain at most the last input/output carriers, not a chain of patches. */
export function rememberAssistantSource(message: ChatMessage, segment: ChatSegment, index = message.segments.length): void {
    let entries = origins.get(message);
    if (!entries) origins.set(message, entries = new WeakMap());
    const previous = message.segments[index];
    // A pending assistant message can span several tool calls. Persist the first
    // content time on its segment, not the time a later snapshot happens to run.
    if ((segment.kind === 'markdown' || segment.kind === 'code') && !segment.thinking && segment.text?.trim()) {
        segment.firstTextAt = previous?.firstTextAt ?? Date.now();
    }
    const prior = previous && entries.get(previous);
    const origin: Origin = {offset:prior?.offset ?? index, request:prior?.request ?? segment.requestId ?? ''};
    if (previous?.tool && segment.tool && previous.tool.name === segment.tool.name && !previous.thinking
        && segment.id === previous.id && segment.requestId === previous.requestId) {
        origin.result = 'resultText' in previous.tool ? previous.tool : prior?.result;
        origin.paths = 'input' in previous.tool ? previous.tool : prior?.paths;
    }
    entries.set(segment, origin);
}

export function assistantSource(message: ChatMessage, segment: ChatSegment, offset: number): Readonly<Origin> {
    return origins.get(message)?.get(segment) ?? {offset, request:segment.requestId ?? ''};
}

/** Do not inspect tool inputs or results until their call is selected. */
export function selectedPatch(message: ChatMessage, segment: ChatSegment): ChatSegment {
    const prior = origins.get(message)?.get(segment);
    const tool = segment.tool;
    if (!tool || !prior || (!prior.result && !prior.paths)) return segment;
    return {kind:'tool', tool:{ name:tool.name, status:tool.status, isError:tool.isError,
        input:tool.input ?? prior.paths?.input, resultText:tool.resultText ?? prior.result?.resultText }};
}
