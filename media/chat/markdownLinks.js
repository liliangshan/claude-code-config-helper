/** Shared Markdown link tokenizer for the extension host and the chat Webview. */
(function () {
    'use strict';
    /** Return label/destination pairs and their half-open ranges. Parentheses balance within one line. */
    function scanMarkdownLinks(text) {
        if (!text.includes('](')) return [];
        const ends = new Map(), stack = [], links = [];
        for (let i = 0; i < text.length; i++) {
            if (text[i] === '\n' || text[i] === '\r') stack.length = 0;
            else if (text[i] === '(') stack.push(i);
            else if (text[i] === ')' && stack.length) ends.set(stack.pop(), i);
        }
        const labels = /\[([^\[\]\r\n]*)\]\(/g;
        let match;
        while ((match = labels.exec(text))) {
            const close = ends.get(labels.lastIndex - 1);
            if (close === undefined) continue;
            const image = match.index > 0 && text[match.index - 1] === '!';
            links.push({ start: match.index - Number(image), end: close + 1, image, label: match[1], href: text.slice(labels.lastIndex, close).trim() });
            labels.lastIndex = close + 1;
        }
        return links;
    }
    if (typeof module !== 'undefined' && module.exports) module.exports = { scanMarkdownLinks };
    else globalThis.llsScanMarkdownLinks = scanMarkdownLinks;
})();
