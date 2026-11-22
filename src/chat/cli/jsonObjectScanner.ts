/** @file Incremental object-boundary scanner; each appended character is inspected once without parsing partial JSON. */

/** Retain only numeric/string-state cursors, never duplicate a growing payload or keep discarded text alive. */
export class JsonObjectScanner {
    private offset = 0;
    private start = -1;
    private depth = 0;
    private quoted = false;
    private escaped = false;

    /** Reset after the caller consumes/replaces its buffer or switches to line fallback. */
    public reset(): void {
        this.offset = 0; this.start = -1; this.depth = 0; this.quoted = false; this.escaped = false;
    }

    /** Scan only the newly appended suffix; callers still validate the completed object through JSON.parse. */
    public scan(text: string): { start: number; end: number } | undefined {
        if (this.offset > text.length) this.reset();
        while (this.offset < text.length) {
            const index = this.offset++, char = text[index];
            if (this.start < 0) {
                if (char !== '{') continue;
                this.start = index; this.depth = 1; continue;
            }
            if (this.quoted) {
                if (this.escaped) this.escaped = false;
                else if (char === '\\') this.escaped = true;
                else if (char === '"') this.quoted = false;
                continue;
            }
            if (char === '"') this.quoted = true;
            else if (char === '{') this.depth++;
            else if (char === '}' && --this.depth === 0) {
                const boundary = { start: this.start, end: this.offset };
                this.reset(); return boundary;
            }
        }
        return undefined;
    }
}
