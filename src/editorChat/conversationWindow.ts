/** @file Presentation-only history pages; complete conversation and CLI history are never trimmed. */
import type { ChatMessage } from '../chat/protocol';
import { pageEndingAt } from './pagedHistory';

export const INITIAL_HISTORY_MESSAGES = 80;
export const LIVE_HISTORY_MESSAGES = 160;

/** Own one view's bounded page independently of the runtime's durable messages and model context. */
export class ConversationWindow {
    private ids: string[] = [];
    private first?: string;
    private live = true;

    /** Stage a selection separately so a failed page read does not invalidate the visible page. */
    public fork(): ConversationWindow {
        const page = new ConversationWindow();
        page.ids = this.ids.slice();
        page.first = this.first;
        page.live = this.live;
        return page;
    }

    /** Select the newest page on initial attach, explicit history replacement or return-to-latest. */
    public latest(messages: ChatMessage[]): ChatMessage[] {
        this.live = true;
        return this.select(pageEndingAt(messages, messages.length, INITIAL_HISTORY_MESSAGES));
    }

    /** Keep the same page on duplicate ready events; do not rebase an old page when new replies arrive. */
    public current(messages: ChatMessage[]): ChatMessage[] {
        if (!this.first) return this.latest(messages);
        const selected = new Set(this.ids);
        const rows = messages.filter(message => selected.has(message.id));
        // A live window grows between attaches. Never rehydrate all its large rows in one postMessage.
        return this.select(pageEndingAt(rows, rows.length, LIVE_HISTORY_MESSAGES));
    }

    /** Show a disjoint older page using a stable message ID, not a caller-supplied array offset. */
    public older(messages: ChatMessage[]): ChatMessage[] {
        const index = messages.findIndex(message => message.id === this.first);
        if (index <= 0) return this.current(messages);
        this.live = false;
        return this.select(pageEndingAt(messages, index, INITIAL_HISTORY_MESSAGES));
    }

    /** Admit live appends, trimming only DOM/cache IDs; historical pages never absorb new-turn messages. */
    public append(id: string): { show: boolean; drop: number } {
        if (!this.live || this.ids.includes(id)) return { show: false, drop: 0 };
        this.ids.push(id);
        const drop = Math.max(0, this.ids.length - LIVE_HISTORY_MESSAGES);
        if (drop) this.ids.splice(0, drop);
        this.first = this.ids[0];
        return { show: true, drop };
    }

    /** Route late patches only to messages actually represented on this page. */
    public includes(id: string): boolean { return this.ids.includes(id); }

    /** Describe available navigation without transmitting other pages or raw filesystem identities. */
    public state(messages: ChatMessage[]): { older: boolean; latest: boolean } {
        return { older: !!this.first && messages.findIndex(message => message.id === this.first) > 0, latest: !this.live };
    }

    /** Record selected identities; callers receive original messages without cloning complete history. */
    private select(messages: ChatMessage[]): ChatMessage[] {
        this.ids = messages.map(message => message.id);
        this.first = this.ids[0];
        return messages;
    }
}
