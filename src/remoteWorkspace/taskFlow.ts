/** @file Display-only projection of the current computer's workflow, not its dispatch queue. */
import type { LlsTaskItem, LlsTaskStatus } from '../llsTask/types';
import { safeToolResult } from './toolResult';

export interface LiveTaskFlow { version: number; tasks: readonly LlsTaskItem[] }
export interface TaskFlowView {
    version: number; completed: number; total: number; partial: boolean;
    tasks: { position: number; title: string; description: string; status: LlsTaskStatus }[];
}

/** Keep the active step in view for very long workflows. Never send local IDs, paths from
 * the snapshot header, original prompts, summaries, error details or unfiltered labels.
 * The 48 KiB allowance shares a 256 KiB frame with up to 120 KiB of queue rows. */
export function projectTaskFlow(flow: LiveTaskFlow | undefined, secrets: string[]): TaskFlowView | undefined {
    if (!flow?.tasks.length) return;
    const {tasks, version} = flow;
    const completed = tasks.reduce((n, task) => n + Number(task.status === 'completed'), 0);
    const active = tasks.findIndex(task => task.status === 'in_progress');
    const current = active < 0 ? tasks.findIndex(task => task.status !== 'completed') : active;
    const focus = current < 0 ? tasks.length - 1 : current;
    const view: TaskFlowView = { version, completed, total: tasks.length, partial: false, tasks: [] };
    let remaining = 48 * 1024 - 256;
    /** Redact before shortening. Account for Go's JSON escaping of HTML and line separators. */
    function label(value: string, limit: number): string {
        const safe = safeToolResult(value, secrets, limit);
        if (safe.truncated) view.partial = true;
        return safe.text.replace(/[\u{0080}-\u{009f}\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu, '').trim() + (safe.truncated ? '…' : '');
    }
    // Grow outwards around the executing row, then return the original desktop order.
    for (let distance = 0; distance < tasks.length && view.tasks.length < 100; distance++) {
        for (const index of distance ? [focus + distance, focus - distance] : [focus]) {
            const task = tasks[index];
            if (!task || view.tasks.length >= 100) continue;
            if (!['pending','in_progress','completed','blocked'].includes(task.status)) return;
            const row = {position:index + 1, title:label(task.title, 180), description:label(task.description || '', 420), status:task.status};
            remaining -= Buffer.byteLength(JSON.stringify(row).replace(/[<>&\u{2028}\u{2029}]/gu, '......')) + 1;
            if (remaining < 0) break;
            view.tasks.push(row);
        }
        if (remaining < 0) break;
    }
    view.tasks.sort((a, b) => a.position - b.position);
    view.partial ||= view.tasks.length !== tasks.length;
    return view;
}
