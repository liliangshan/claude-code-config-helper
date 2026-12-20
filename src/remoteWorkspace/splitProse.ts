/** @file Live prose must be safe in every snapshot, not just after the next parser flush. */
import { signedText } from '../cloudStorage/redaction';
import { hideManagedPaths } from '../chatQueue/attachmentProjection';
import { publicProse, secretVariants } from './publicProse';

/** Length of the longest suffix that could still grow into this exact credential.
 * Only inspect the final key-length characters, even in very long answers. */
function unresolved(text: string, key: string): number {
    const start = Math.max(0, text.length - key.length + 1);
    for (let i = text.indexOf(key[0], start); i >= 0; i = text.indexOf(key[0], i + 1)) {
        if (key.startsWith(text.slice(i))) return text.length - i;
    }
    return 0;
}

/** Parser-added line breaks must not turn a grant into separate, apparently harmless
 * strings. Probe a second view without line breaks, then mask in the original view. */
function guardBoundaries(text: string, variants: string[], live: boolean): string {
    const flat = text.replace(/[\r\n]/g, '');
    const spans: [number, number][] = [];
    let end = flat.length;
    // Keep an incomplete key hidden on stop, too. An ordinary final word that
    // happens to share only one or two characters is not a credential.
    for (const variant of variants) {
        const key = variant.replace(/[\r\n]/g, '');
        if (!key) continue;
        for (let p = flat.indexOf(key); p >= 0; p = flat.indexOf(key, p + key.length)) spans.push([p, p + key.length]);
        const length = unresolved(flat, key);
        if (live) end = Math.min(end, flat.length - length);
        else if (length >= 6) spans.push([flat.length - length, flat.length]);
    }
    if (live || flat !== text) {
        // Do not publish a URL that may acquire a signature, or an unfinished inline image.
        const carriers = /(?:https?:|data:|https?%|https?\\)[^\s"'<>`]+/gi;
        let match: RegExpExecArray | null;
        while ((match = carriers.exec(flat))) {
            if (signedText(match[0]) || /^data:[^;]+;base64,/i.test(match[0])) spans.push([match.index, carriers.lastIndex]);
            else if (live && carriers.lastIndex === flat.length) end = Math.min(end, match.index);
        }
        if (flat !== text && signedText(flat) && !spans.length) return '[REDACTED]';
    }
    if (!spans.length && end === flat.length) return text;
    // A complete match wins over a possible new prefix at the end of that match.
    spans.sort((a,b) => a[0] - b[0] || b[1] - a[1]);
    let pos = 0, raw = 0, result = '';
    const advance = (to: number) => {
        while (pos < to && raw < text.length) {
            const char = text[raw++];
            if (char !== '\n' && char !== '\r') pos++;
        }
        return raw;
    };
    for (const [from, to] of spans) {
        if (from >= end || to <= pos) continue;
        result += text.slice(raw, advance(from)) + '[REDACTED]';
        advance(to);
    }
    return result + text.slice(raw, end === flat.length ? text.length : advance(end));
}

export function splitProse(value: string, secrets: readonly string[], limit = 16000, live = false) {
    const text = hideManagedPaths(value);
    const safe = guardBoundaries(text, secretVariants(secrets), live);
    return publicProse(safe, secrets, limit);
}
