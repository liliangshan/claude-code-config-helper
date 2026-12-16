/** @file Bounded plain-text tool output projection; never transmit credentials or inline binary blobs. */
import { redactCloudText } from '../cloudStorage/redaction';
export const TOOL_RESULT_LIMIT = 16000;

/** Clip JavaScript UTF-16 units without leaving an isolated high surrogate at the boundary. */
export function clipToolText(text: string, limit = TOOL_RESULT_LIMIT): string {
    let end = Math.min(text.length, Math.max(0, limit));
    if (end < text.length && end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    return text.slice(0, end);
}

/** Redact labeled values with a single forward scan, including escaped JSON strings and incomplete quotes. */
function redactFields(text: string): string {
    const labels = ['api_key', 'api-key', 'apikey', 'access_token', 'access-token', 'accesstoken', 'refresh_token', 'refresh-token', 'refreshtoken', 'token', 'password', 'passwd', 'secret', 'authorization', 'cookie', 'set-cookie', 'x-api-key'];
    const fields = /(?<![A-Za-z0-9_-])(["']?)([A-Za-z0-9_-]+)\1\s*[:=]\s*/g;
    const parts: string[] = [];
    let copied = 0, match: RegExpExecArray | null;
    while ((match = fields.exec(text))) {
        const name = match[2].toLowerCase();
        const binary = ['b64_json', 'base64', 'dataurl'].includes(name);
        if (!binary && !labels.some(label => name === label || name.endsWith('_' + label))) continue;
        let end = fields.lastIndex;
        const quote = text[end];
        if (quote === '"' || quote === "'") {
            end++;
            while (end < text.length && text[end] !== '\r' && text[end] !== '\n') {
                if (text[end] === '\\' && end + 1 < text.length) { end += 2; continue; }
                if (text[end++] === quote) break;
            }
        } else {
            while (end < text.length && !/[\r\n,;}]/.test(text[end])) end++;
        }
        parts.push(text.slice(copied, fields.lastIndex), binary ? '"[BINARY OMITTED]"' : '"[REDACTED]"');
        copied = end; fields.lastIndex = end;
    }
    parts.push(text.slice(copied));
    return parts.join('');
}

/** Redact before clipping; reject oversized payloads rather than scanning or exposing a partly redacted prefix. */
export function safeToolResult(value: string, secrets: string[] = [], limit = TOOL_RESULT_LIMIT): { text: string; truncated: boolean } {
    if (value.length > 1024 * 1024) return { text: clipToolText('[OUTPUT OMITTED: exceeds safe processing limit]', limit), truncated: true };
    let text = redactCloudText(value);
    for (const secret of secrets.filter(secret => secret.length >= 8).sort((a, b) => b.length - a.length)) {
        for (const variant of new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)])) text = text.split(variant).join('[REDACTED]');
    }
    text = text
        .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g, '[PRIVATE KEY REDACTED]')
        .replace(/data:[^\s;]+;base64,[A-Za-z0-9+/=_-]+/gi, '[BINARY OMITTED]')
        .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '[AUTH REDACTED]');
    text = redactFields(text)
        .replace(/https?:\/\/[^\s"'<>]+/gi, value => {
            try { const url = new URL(value); url.username = ''; url.password = ''; if (url.search) url.search = '?REDACTED'; url.hash = ''; return url.toString(); }
            catch { return '[URL REDACTED]'; }
        })
        .replace(/[A-Za-z0-9+/=_-]{256,}/g, '[LONG DATA OMITTED]')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
    const clipped = clipToolText(text, limit);
    return { text: clipped, truncated: clipped.length !== text.length };
}
