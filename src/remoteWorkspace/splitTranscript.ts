/** @file Select independent conversation/tool windows before expanding any tool result. */
import type { ChatMessage } from '../chat/protocol';
import { assistantSource, selectedPatch } from '../chatRuntime/assistantSource';
import { hideManagedPaths } from '../chatQueue/attachmentProjection';
import { publicImageUrl } from '../imageTools/outputSources';
import { imageCompletion, type RemoteImage, type RemoteImageRecord } from './imageRecords';
import { afterTool,type FileIndex,type FileSlot } from './fileRecords';
import { fitSplitSnapshot } from './splitBudget';
import { splitProse } from './splitProse';
import { assistantSlots, joinedProse, legacyProseId, projectCall, publicUsage, recordId, recordMetadata,
    type CallSlot, type ProseSlot, type ToolTranscriptRecord } from './toolTranscript';
import { projectUser, userSource, type UserSource } from './userTranscript';

const WINDOW = 20;
export interface SplitRecord extends Omit<ToolTranscriptRecord, 'role'> {
    role: 'assistant' | 'tool' | 'user';
    live?: true;
    legacyId?: string;
    images?: RemoteImage[];
}
export interface SplitSnapshot { recordsVersion: 1; records: SplitRecord[]; legacyHead?: SplitRecord }
export type SplitProjection = { snapshot: SplitSnapshot } | { error: 'invalid_shape' | 'over_budget' };

interface Slot {
    message: ChatMessage;
    source: CallSlot | ProseSlot | UserSource | FileSlot;
    prose?: ReturnType<typeof splitProse>;
}
/** Local-only references. Do not put a selection on a transport or an asynchronous queue. */
export interface TranscriptSelection {
    slots: Slot[];
    head?: Slot;
    imageSources: ChatMessage[];
}

/** Count settled records separately. Only a live dialogue can displace one settled
 * dialogue from the legacy tail; earlier tools are still eligible for the tool pane. */
export function selectTranscriptSlots(messages: readonly ChatMessage[], secrets: string[] = [],
    readImage = imageCompletion,files?:FileIndex): TranscriptSelection {
    const selection: TranscriptSelection = {slots:[], imageSources:[]};
    let dialogue = 0, tools = 0, settled = 0, encounteredPending = false;
    const full = () => dialogue >= WINDOW && tools >= WINDOW && settled >= WINDOW;
    const add = (slot: Slot) => {
        const {source} = slot;
        const live = source.role === 'assistant' && source.live;
        if (!live) settled++;
        if (source.role === 'tool') tools++;
        else if (dialogue === WINDOW) { selection.head = slot; return; }
        else dialogue++;
        selection.slots.push(slot);
    };
    for (let i = messages.length - 1; i >= 0 && !full(); i--) {
        const message = messages[i];
        if (message.role === 'user' && !message.pending && (dialogue < WINDOW || settled < WINDOW)) {
            const source = userSource(message, readImage);
            if (!source || (!source.completion && message.text?.startsWith('[image-generation-result]\n'))) continue;
            if (source.completion) selection.imageSources.push(message);
            add({message, source});
        } else if (message.role === 'assistant') {
            const current = !encounteredPending && !selection.slots.length;
            if (message.pending) encounteredPending = true;
            const slots = assistantSlots(message, secrets, true);
            for (let j = slots.length - 1; j >= 0 && !full(); j--) {
                const source = slots[j];
                if (source.role === 'tool') {
                    // Reverse walk: count the settled dialogue before its tool, even if the tool window is full.
                    const file=afterTool(files,message,source);
                    if (file && (dialogue<WINDOW || settled<WINDOW)) add({message,source:file});
                    if (tools < WINDOW) add({message, source});
                } else if (dialogue < WINDOW || settled < WINDOW) {
                    // A stale pending tail from an older run is not a second live answer.
                    if (source.live && !current) continue;
                    const prose = splitProse(joinedProse(source), secrets, 16000, source.live);
                    if (prose.text) add({message, source, prose});
                }
            }
        }
    }
    selection.slots.reverse();
    return selection;
}

/** A leading code block may become eligible only on completion. Prefer the first
 * already-public Markdown segment, not the newly restored fence, for identity. */
function projectSlot(slot: Slot, generated: ReadonlyMap<string, RemoteImageRecord>, secrets: string[]): SplitRecord {
    const {message, source} = slot;
    if (source.role==='file') return {...source.record};
    if (source.role === 'user') {
        const completion = source.completion && (generated.get(message.id) ?? source.completion);
        const row = projectUser(message, source, secrets, completion, splitProse);
        if (row.images) {
            const valid = row.images.filter(({src, mimeType}) => /^image\/(?:png|jpeg|webp|gif)$/.test(mimeType)
                && (src.startsWith('/workspace/api/v1/computers/') ||
                    (Buffer.byteLength(src) <= 8192 && publicImageUrl(src, secrets))));
            if (valid.length > 16) row.truncated = true;
            row.images = valid.slice(0,16).map(({src, mimeType}) => ({src, mimeType}));
        }
        return row;
    }
    if (source.role === 'tool') {
        const row = projectCall(message, {...source, calls:source.calls.map(s => selectedPatch(message, s))}, secrets, hideManagedPaths);
        if (row.toolPaths) row.toolPaths = row.toolPaths.map(hideManagedPaths);
        return row;
    }
    const offset = source.firstMarkdown ?? source.start;
    const start = message.segments[offset];
    const origin = assistantSource(message, start, offset);
    const identity = start.id ? ['segment', start.id, origin.request] : origin.offset;
    const id = recordId(message, 'text', identity);
    const legacyId = legacyProseId(message, source);
    return { ...recordMetadata(message, source), id, role:'assistant', ...slot.prose!,
        ...(source.live ? {live:true as const} : id !== legacyId ? {legacyId} : {}) };
}

/** Prefer the last settled row per request, as the old projection does. Only
 * attach to the live tail when no selected settled record carries its usage. */
function attachUsage(slots: Slot[], rows: SplitRecord[], secrets: string[]) {
    const displayed = new Set<string>();
    const assign = (i: number) => {
        const {source} = slots[i];
        if (source.role === 'user' || source.role==='file' || !source.summary || displayed.has(source.request)) return;
        const usage = publicUsage(source.summary, secrets);
        if (usage) { rows[i].usage = usage; displayed.add(source.request); }
    };
    for (let i = rows.length - 1; i >= 0; i--) if (!rows[i].live) assign(i);
    if (rows[rows.length - 1]?.live) assign(rows.length - 1);
}

/** Only the returned snapshot can be serialized. The caller may supply cached or
 * uploaded versions of the selected envelopes, without replaying an image job. */
export function projectSplitSnapshot(selection: TranscriptSelection, secrets: string[] = [],
    generated: ReadonlyMap<string, RemoteImageRecord> = new Map(), envelope: object = {}): SplitProjection {
    const slots = selection.head ? [selection.head, ...selection.slots] : selection.slots;
    const rows = slots.map(slot => projectSlot(slot, generated, secrets));
    const ids = new Set<string>();
    for (const row of rows) {
        for (const id of row.legacyId === undefined ? [row.id] : [row.id, row.legacyId]) {
            if (!id || Buffer.byteLength(id) > 128 || ids.has(id)) return {error:'invalid_shape'};
            ids.add(id);
        }
    }
    attachUsage(slots, rows, secrets);
    const snapshot: SplitSnapshot = {recordsVersion:1, records:rows};
    if (selection.head) snapshot.legacyHead = rows.shift();
    return fitSplitSnapshot(snapshot, envelope) ? {snapshot} : {error:'over_budget'};
}
