/** @file Shared cryptographic nonce source for extension-host Webview documents. */
import { randomBytes } from 'node:crypto';

/** Create one CSP-safe value per HTML render; reuse it only within that document's policy and tags. */
export function createWebviewNonce(): string {
    return randomBytes(24).toString('base64url');
}
