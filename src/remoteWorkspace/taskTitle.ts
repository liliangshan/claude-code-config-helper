/** @file Data minimization for the title included in a bound workspace status. */
import { safeToolResult } from './toolResult';

/** Redact known secrets before truncation so a clipped credential cannot escape the matcher. */
export function taskTitle(input: string, secrets: string[] = []): string {
    const { text } = safeToolResult(input, secrets);
    const line = text.replace(/[\u{7f}-\u{9f}\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu, '').replace(/\s+/gu, ' ').trim();
    return Array.from(line).slice(0, 20).join('').trimEnd();
}
