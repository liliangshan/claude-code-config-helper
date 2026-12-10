/** Shared Markdown link tokenizer for the extension host and the chat Webview. */
(function () {
    'use strict';
    /** Scan balanced labels and destinations in linear time. Offsets refer to the original, unescaped input. */
    function scanMarkdownLinks(text) {
        if (!text.includes('](')) return [];
        const pairs = new Map(), brackets = [], parens = [], links = [];
        const escaped = new Set();
        // Only delimiters on the same line can pair. A quoted delimiter is literal, not structural.
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (ch === '\\' && /[\\!()[\]]/.test(text[i + 1] || '')) { escaped.add(++i); continue; }
            if (ch === '\n' || ch === '\r') { brackets.length = parens.length = 0; continue; }
            if (ch === '[') brackets.push(i);
            else if (ch === ']' && brackets.length) pairs.set(brackets.pop(), i);
            else if (ch === '(') parens.push(i);
            else if (ch === ')' && parens.length) pairs.set(parens.pop(), i);
        }
        // Preserve ordinary path separators; remove only Markdown escapes on literal delimiters.
        const literal = (from, to) => {
            let value = '', start = from;
            for (let i = from; i < to; i++) if (escaped.has(i) && text[i] !== '\\') {
                value += text.slice(start, i - 1); start = i;
            }
            return value + text.slice(start, to);
        };
        for (let i = 0; i < text.length; i++) {
            if (text[i] !== '[') continue;
            const labelEnd = pairs.get(i);
            if (labelEnd === undefined || text[labelEnd + 1] !== '(') continue;
            const close = pairs.get(labelEnd + 1);
            if (close === undefined) continue;
            const image = text[i - 1] === '!' && !escaped.has(i - 1);
            links.push({start:i - Number(image), end:close + 1, image, label:literal(i + 1,labelEnd), href:literal(labelEnd + 2,close).trim()});
            i = close;
        }
        return links;
    }
    if (typeof module !== 'undefined' && module.exports) module.exports = { scanMarkdownLinks };
    else globalThis.llsScanMarkdownLinks = scanMarkdownLinks;
})();
