/** Public chat header ad. All chat surfaces share this fixed, credential-free feed, never a workspace URL. */
const endpoint = 'https://www.zhineng.dev/ad.json';
export interface ChatAd { image: string; link: string | null }

/** Resolve the raster relative to the public feed (not the Webview); an invalid destination leaves a non-clickable image. */
export function parseChatAd(raw: unknown): ChatAd | null {
    if (!raw || typeof raw !== 'object') return null;
    const {image, link} = raw as Record<string, unknown>;
    if (typeof image !== 'string' || !image.trim()) return null;
    try {
        const src = new URL(image, endpoint);
        if (src.origin !== new URL(endpoint).origin || src.username || src.password || !/\.(?:gif|png|jpe?g|webp)$/i.test(src.pathname)) return null;
        let href: string | null = null;
        if (typeof link === 'string' && /^https?:\/\//i.test(link)) {
            try { const url = new URL(link); if (!url.username && !url.password) href = url.href; } catch { /* Image only. */ }
        }
        return {image: src.href, link: href};
    } catch { return null; }
}

/** Coalesce simultaneous chat opens and cache public metadata only, never identity or chat content. */
export function createChatAdLoader(fetcher: typeof fetch = fetch) {
    let pending: Promise<ChatAd | null> | undefined, cached: ChatAd | null = null, until = 0;
    return function load(): Promise<ChatAd | null> {
        if (Date.now() < until) return Promise.resolve(cached);
        if (!pending) pending = (async () => {
            const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 4000);
            try {
                const r = await fetcher(endpoint, { signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store' });
                if (!r.ok || !r.body || Number(r.headers.get('content-length')) > 8192) return null;
                const reader = r.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
                for (;;) { const {done, value} = await reader.read(); if (done) break;
                    if ((size += value.byteLength) > 8192) return null;
                    chunks.push(value);
                }
                return parseChatAd(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch { return null; }
            finally { clearTimeout(timer); controller.abort(); }
        })().then(ad => { cached = ad; until = Date.now() + (ad ? 300000 : 15000); return ad; }).finally(() => { pending = undefined; });
        return pending;
    };
}
const loadChatAd = createChatAdLoader();

/** Reply only to the requesting Webview, outside its message/CLI queue. A disposed view is harmless. */
export function postChatAd(webview: Pick<import('vscode').Webview, 'postMessage'>): void {
    void loadChatAd().then(ad => webview.postMessage({ type: 'from-extension', message: { type: 'topAd/data', ad } })).catch(() => {});
}
