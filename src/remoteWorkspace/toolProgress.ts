/** @file Name-only current-turn tool progress; no arguments, paths, output or thinking leave the host. */
import type { ChatMessage } from '../chat/protocol';

/** Extract the latest eight unique tool identifiers from this runtime's current user turn only. */
export function recentToolNames(messages: ChatMessage[], running: boolean): string[] {
    if (!running) return [];
    let start = messages.length - 1;
    while (start >= 0 && messages[start].role !== 'user') start--;
    if (start < 0) return [];
    const names = new Set<string>();
    for (const message of messages.slice(start + 1)) {
        if (message.role !== 'assistant') continue;
        for (const segment of message.segments) {
            const name = segment.tool?.name;
            if (segment.kind !== 'tool' || segment.thinking || typeof name !== 'string' || ['System', 'Agent', 'Task', 'EnterPlanMode', 'ExitPlanMode'].includes(name)
                || !/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/.test(name)) continue;
            names.delete(name); names.add(name);
            if (names.size > 8) names.delete(names.values().next().value!);
        }
    }
    return [...names];
}
