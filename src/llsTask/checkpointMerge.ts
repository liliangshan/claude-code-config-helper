/** @file Cross-window optimistic updates for the single task-flow checkpoint. */
import { isDeepStrictEqual as same } from 'node:util';
import type { LlsTaskSnapshot, LlsTaskWorkflow } from './types';

/** Disk and the caller disagree about ownership or the same field. Never include snapshot contents. */
export class TaskFlowConflict extends Error {
    public constructor() { super('Task-flow checkpoint conflict; reload the saved workflow before overwriting it.'); }
}

/** Compare workflow definitions independently of the only concurrently editable task field: status. */
export function sameDefinition(a: LlsTaskWorkflow | null, b: LlsTaskWorkflow | null): boolean {
    if (!a || !b) return a === b;
    return a.title === b.title && a.summary === b.summary && a.tasks.length === b.tasks.length &&
        a.tasks.every((task,i) => task.id === b.tasks[i].id && task.title === b.tasks[i].title && task.description === b.tasks[i].description);
}

/** Apply a local change only when disk still agrees with its base or already contains the proposed value. */
function mergeField<T>(base:T, local:T, disk:T):T {
    if (same(base,local)) return disk;
    if (!same(disk,base) && !same(disk,local)) throw new TaskFlowConflict();
    return local;
}

/** Three-way merge within one workflow generation. Keep the on-disk order, unrelated tasks and extension fields. */
export function mergeChanges(base:LlsTaskSnapshot, local:LlsTaskSnapshot, disk:LlsTaskSnapshot):LlsTaskSnapshot {
    if (!sameDefinition(base.workflow,local.workflow) || !sameDefinition(base.workflow,disk.workflow)) throw new TaskFlowConflict();
    const workflow = disk.workflow && { ...disk.workflow, tasks:disk.workflow.tasks.map((task,i)=>({...task,
        status:mergeField(base.workflow!.tasks[i].status,local.workflow!.tasks[i].status,task.status)})) };
    return {...disk, workflow, updatedAt: Math.max(local.updatedAt,disk.updatedAt),
        planningDocumentPath:mergeField(base.planningDocumentPath,local.planningDocumentPath,disk.planningDocumentPath),
        originalUserPrompt:mergeField(base.originalUserPrompt,local.originalUserPrompt,disk.originalUserPrompt),
        lastError:mergeField(base.lastError,local.lastError,disk.lastError)};
}
