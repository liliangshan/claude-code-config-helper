/** @file Shared outbound header contract for ordinary and compaction Anthropic Messages requests. */
import type { IncomingHttpHeaders } from 'node:http';
import type { ProviderConfig } from '../types';
import { applyExtensionUserAgent } from '../userAgent';
import { normalizeHeaderValue } from './forwardHeadersCommon';

/** Default only when the provider has not supplied a version. */
const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';

/** Only forward known request metadata. Names of private gateway credentials cannot be enumerated safely. */
const CLIENT_METADATA = new Set(['accept', 'accept-language', 'content-type', 'user-agent', 'x-request-id']);

/** Apply configured fields case-insensitively in declaration order; framing and destination belong to the transport.
 * @param headers Fresh, lower-case outbound header dictionary.
 * @param provider Explicit provider configuration (not client request headers).
 */
export function applyCustomHeaders(headers: Record<string, string>, provider: ProviderConfig): void {
    if (!Array.isArray(provider.customHeaders)) return;
    for (const entry of provider.customHeaders) {
        const key = entry?.key?.trim().toLowerCase();
        if (!key || key === 'host' || key === 'content-length') continue;
        headers[key] = entry.value ?? '';
    }
}

/** Preserve the existing Messages contract: a nonempty managed key wins only its own mode's header.
 * @param headers Outbound dictionary after provider custom fields were merged.
 * @param provider Selected provider, including its optional stored key.
 */
export function applyAuthHeaders(headers: Record<string, string>, provider: ProviderConfig): void {
    headers['anthropic-version'] ||= DEFAULT_ANTHROPIC_VERSION;
    const key = (provider.apiKey || '').trim();
    if (!key) return;
    if (provider.authMode === 'api_key') headers['x-api-key'] = key;
    else if (provider.authMode === 'auth_token') headers.authorization = `Bearer ${key}`;
}

/** Preserve CLI beta declarations and merge them with provider beta flags without changing their order.
 * @param headers Outbound provider headers.
 * @param source Incoming Node headers (names normalized to lowercase).
 */
export function applyCliAnthropicBeta(headers: Record<string, string>, source: IncomingHttpHeaders): void {
    const incoming = source['anthropic-beta'];
    const values = Array.isArray(incoming) ? incoming : [incoming ?? ''];
    if (!values.some(value => value.trim())) return;
    const value = values.join(', ');
    const configured = headers['anthropic-beta'];
    if (!configured?.trim()) { headers['anthropic-beta'] = value; return; }
    const tokens = [configured, value].flatMap(item => item.split(',')).map(item => item.trim()).filter(Boolean);
    headers['anthropic-beta'] = [...new Set(tokens)].join(', ');
}

/** Build Messages headers from provider settings and optional CLI metadata, never from client credentials.
 * @param provider Selected Anthropic provider (custom headers and optional managed key).
 * @param source Node-normalized CLI headers; omitted for requests originating in the compaction client.
 * @returns A fresh outbound dictionary. The caller sets content-length after serializing its own body.
 */
export function buildAnthropicForwardHeaders(provider: ProviderConfig, source: IncomingHttpHeaders = {}): Record<string, string> {
    const headers: Record<string, string> = Object.create(null);
    for (const name of CLIENT_METADATA) {
        if (source[name] !== undefined) headers[name] = normalizeHeaderValue(source[name]);
    }
    applyCustomHeaders(headers, provider);
    applyCliAnthropicBeta(headers, source);
    applyAuthHeaders(headers, provider);
    headers['content-type'] ||= 'application/json; charset=utf-8';
    applyExtensionUserAgent(headers);
    return headers;
}
