/** @file Host-owned AskUserQuestion correlation; never exposes generic tool permissions to remote callers. */
import { randomUUID, createHash } from 'node:crypto';
import { buildAskUserUpdatedInput } from '../chat/askUserQuestion';
import type { AskUserQuestionItem } from '../chat/protocol';
import { notifyRemoteChange } from './registry';

/** Safe, bounded question set exposed only for an existing host-owned pending request. */
export interface RemoteQuestion { id: string; eventId?: string; questions: AskUserQuestionItem[] }
/** Remote choices use option indices; labels and question keys always come from the original local input. */
export interface QuestionSelection { selected: number[]; text?: string }
/** In-memory callback tied to the original live adapter and request, never persisted or revived. */
interface PendingQuestion {
    owner: object; requestId: string; question: RemoteQuestion;
    current(): boolean;
    answer(answers: Record<string,string>, notes?: string): void | Promise<void>;
    close(): void;
}
const pending = new Map<string, PendingQuestion>();

/** Parse only the documented bounded question shape without truncating option identities or executing markup. */
export function boundedQuestions(input: unknown): AskUserQuestionItem[] | undefined {
    const raw = (input as { questions?: unknown } | undefined)?.questions;
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 4) return undefined;
    const questions: AskUserQuestionItem[] = [];
    const keys = new Set<string>();
    for (const q of raw) {
        if (!q || typeof q.question !== 'string' || !q.question.trim() || q.question.length > 2000 || keys.has(q.question)
            || q.header !== undefined && (typeof q.header !== 'string' || q.header.length > 80)
            || !Array.isArray(q.options) || q.options.length < 1 || q.options.length > 4) return undefined;
        const labels = new Set<string>();
        const options = [];
        for (const option of q.options) {
            if (!option || typeof option.label !== 'string' || !option.label.trim() || option.label.length > 300 || labels.has(option.label)
                || option.description !== undefined && (typeof option.description !== 'string' || option.description.length > 2000)) return undefined;
            labels.add(option.label); options.push({label:option.label,...(option.description ? {description:option.description} : {})});
        }
        keys.add(q.question); questions.push({question:q.question,...(q.header?{header:q.header}:{}),multiSelect:q.multiSelect===true,options});
    }
    return Buffer.byteLength(JSON.stringify(questions)) <= 32 * 1024 ? questions : undefined;
}

/** Validate and map explicit remote choices; never accept replacement questions, permissions or tool inputs. */
export function questionAnswers(question: RemoteQuestion, selections: unknown, notes?: unknown): { answers: Record<string,string>; notes?: string } {
    if (!Array.isArray(selections) || selections.length !== question.questions.length || notes !== undefined && (typeof notes !== 'string' || notes.length > 4000)) throw new Error('INVALID_ANSWER');
    const answers: Record<string,string> = Object.create(null);
    const cleanNotes = typeof notes === 'string' ? notes.trim() : '';
    for (const [index, q] of question.questions.entries()) {
        const selection = selections[index] as QuestionSelection;
        if (!selection || !Array.isArray(selection.selected) || selection.selected.length > q.options.length
            || !q.multiSelect && selection.selected.length > 1 || new Set(selection.selected).size !== selection.selected.length
            || selection.selected.some(value => !Number.isInteger(value) || value < 0 || value >= q.options.length)
            || selection.text !== undefined && (typeof selection.text !== 'string' || selection.text.length > 4000)) throw new Error('INVALID_ANSWER');
        const values = selection.selected.map(value => q.options[value].label);
        if (selection.text?.trim()) values.push(selection.text.trim());
        if (!values.length && !cleanNotes) throw new Error('INVALID_ANSWER');
        answers[q.question] = values.join(', ') || '(notes only)';
    }
    return {answers,...(cleanNotes ? {notes:cleanNotes} : {})};
}

/** Register only AskUserQuestion callbacks, replacing the same local request without preserving prior capabilities. */
export function registerQuestion(owner: object, requestId: string, input: unknown, current: () => boolean,
    answer: PendingQuestion['answer'], close: () => void): void {
    const old = [...pending.values()].find(item=>item.owner===owner&&item.requestId===requestId);
    if(old&&old.current())return;
    removeQuestion(owner, requestId);
    const questions = boundedQuestions(input);
    if (!questions || pending.size >= 128) return;
    const id = randomUUID();
    const eventId = createHash('sha256').update(requestId).digest('hex');
    pending.set(id,{owner,requestId,question:{id,eventId,questions},current,answer,close});
    notifyRemoteChange();
}

/** Remove one consumed request; close matching local UI without dispatching an answer a second time. */
export function removeQuestion(owner: object, requestId: string): void {
    for (const [id,item] of pending) if (item.owner===owner && item.requestId===requestId) {
        pending.delete(id);item.close();notifyRemoteChange();
    }
}

/** Clear one runtime's questions on stop/restart/history change, retaining no stale adapter capabilities. */
export function clearQuestions(owner: object): void {
    for (const item of [...pending.values()]) if (item.owner===owner) removeQuestion(owner,item.requestId);
}

/** Return only live requests for one owner and invalidate stale local dialogs before the next remote snapshot. */
export function remoteQuestions(owner: object): RemoteQuestion[] {
    const result: RemoteQuestion[]=[];
    for (const item of [...pending.values()]) if(item.owner===owner) {
        if (!item.current()) removeQuestion(owner,item.requestId);
        else result.push(item.question);
    }
    return result.slice(0,4);
}

/** Report whether the bounded remote view contains every live question; omissions must not cancel email reminders. */
export function questionsComplete(owner: object): boolean {
    return [...pending.values()].filter(item=>item.owner===owner&&item.current()).length<=4;
}

/** Atomically consume one live question before invoking the existing local answer path; local/remote races are single-winner. */
export async function answerQuestion(owner: object, id: string, selections: unknown, notes?: unknown): Promise<void> {
    const item=pending.get(id);
    if(!item || item.owner!==owner) throw new Error('QUESTION_EXPIRED');
    if(!item.current()) { removeQuestion(owner,item.requestId); throw new Error('QUESTION_EXPIRED'); }
    const reply=questionAnswers(item.question,selections,notes);
    pending.delete(id);
    try { await item.answer(reply.answers,reply.notes); }
    finally { item.close();notifyRemoteChange(); }
}

/** Preserve the existing CLI answers/annotations contract for main and parallel local or remote replies. */
export const questionUpdatedInput = buildAskUserUpdatedInput;
