/** @file Project visible chat prose before applying any per-record or batch limits. */
import { clipToolText } from './toolResult';
import { redactCloudText } from '../cloudStorage/redaction';

/** Remove known credentials before cutting; match longer overlapping values first. */
export function redactKnown(value: string, secrets: readonly string[]): string {
    let text = redactCloudText(value);
    const variants = new Set<string>();
    for (const secret of secrets) {
        if (secret.length < 8) continue;
        variants.add(secret);
        variants.add(JSON.stringify(secret).slice(1, -1));
        // Invalid UTF-16 cannot be URI-encoded; still redact its raw and JSON forms.
        try { variants.add(encodeURIComponent(secret)); } catch { /* No URI form. */ }
    }
    for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
        text = text.split(variant).join('[REDACTED]');
    }
    return text.replace(/data:[^\s;]+;base64,[A-Za-z0-9+/=_-]+/gi, '[image omitted]');
}

/** Bound only the public representation, not the unredacted prefix. */
export function publicProse(value: string, secrets: readonly string[], limit = 16000): {text: string; truncated: boolean} {
    const safe = redactKnown(value, secrets);
    const text = clipToolText(safe, limit);
    return { text, truncated: text.length < safe.length };
}
