/** Shape of the shared host/Webview Markdown tokenizer. */
export function scanMarkdownLinks(text: string): Array<{start: number; end: number; image: boolean; label: string; href: string}>;
