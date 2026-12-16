/** @file Bounded relay failure text for logs; never serialize requests, responses, header maps or Error stacks. */
import type { UpstreamRequestContext } from './router';
import { imageSecrets, redactCloudText } from '../cloudStorage/redaction';

/** Gather credential values locally so echoed provider/custom/client secrets are removed before logging. */
export function relayDiagnosticSecrets(ctx: Pick<UpstreamRequestContext, 'provider'> & Partial<Pick<UpstreamRequestContext, 'req'|'parsedBody'>>): string[] {
    const values = [ctx.provider?.apiKey || '', ...imageSecrets(ctx.parsedBody)];
    for (const header of ctx.provider?.customHeaders || []) if (header.value) values.push(header.value);
    for (const [name, value] of Object.entries(ctx.req?.headers || {})) {
        if (/auth|key|token|secret|cookie/i.test(name)) values.push(...(Array.isArray(value) ? value : [value || '']));
    }
    for (const value of [...values]) if (/^(Bearer|Basic)\s+/i.test(value)) values.push(value.replace(/^(Bearer|Basic)\s+/i, ''));
    try {
        const url = new URL(ctx.provider?.baseUrl);
        values.push(decodeURIComponent(url.username), decodeURIComponent(url.password));
        url.searchParams.forEach(value => { if (value) values.push(value); });
    } catch { /* Invalid URL diagnostics still redact explicit credentials. */ }
    return [...new Set(values.filter(Boolean))];
}

/** Redact known credentials and common secret forms before retaining a single-line diagnostic excerpt. */
export function safeRelayDiagnostic(value: unknown, secrets: readonly string[] = [], limit = 500): string {
    if (typeof value !== 'string') return '';
    let text = redactCloudText(value);
    // Arbitrary response fields echoed inside an error message are not useful diagnostic prose.
    text = text.replace(/(["']?(?:messages|input|prompt|body|request_body|response_body|content|output)["']?\s*[:=])\s*(?:\[[\s\S]*|\{[\s\S]*|"[^"\r\n]*(?:"|$)|'[^'\r\n]*(?:'|$))/gi, '$1 [PAYLOAD REDACTED]');
    for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)) {
        const variants = new Set([secret, JSON.stringify(secret).slice(1, -1)]);
        try { variants.add(encodeURIComponent(secret)); } catch { /* Unpaired surrogate has no URI form. */ }
        for (const variant of variants) {
            text = text.split(variant).join('[REDACTED]');
        }
    }
    text = text
        .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[PRIVATE KEY REDACTED]')
        .replace(/data:[^\s"'<>]*;base64,[a-z\d+/=_-]*/gi, '[BINARY REDACTED]')
        .replace(/\b(?:Bearer|Basic)\s+[a-z\d._~+/=-]+/gi, '[AUTH REDACTED]')
        .replace(/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|secret|cookie|set-cookie|x-api-key)["']?\s*[:=]\s*)(?:"[^"\r\n]*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\s,;}]+)/gi, '$1[REDACTED]')
        .replace(/https?:\/\/[^\s"'<>]+/gi, raw => {
            try { const url = new URL(raw); url.username = ''; url.password = ''; url.search = ''; url.hash = ''; return url.toString(); }
            catch { return '[URL REDACTED]'; }
        })
        .replace(/[a-z\d+/=_-]{128,}/gi, '[LONG DATA REDACTED]')
        .replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
    const chars = Array.from(text);
    return chars.slice(0, limit).join('') + (chars.length > limit ? '…' : '');
}
