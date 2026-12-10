/** @file User-initiated external task-flow handoff. No foreground keystrokes or shell helpers. */
import { prepareExternalPrompt } from '../llsTask/paster';
import { buildTaskFlowPrompt, sendTaskFlowPrompt } from './taskFlowCommands';

/** Use the current workflow's continuation; otherwise prepare a new workflow prompt. */
export async function pasteTaskFlowToClaude(): Promise<void> {
    await sendTaskFlowPrompt(buildTaskFlowPrompt(), { autoSubmit: true });
}

/** External webviews expose focus but no target-bound submit command. Prepare a manual handoff. */
export const pasteTaskFlowToExternalClaudeCode = prepareExternalPrompt;

/** Keep the existing command ID; verify the handoff without triggering a real task. */
export async function runSimulateEnterTest(): Promise<void> {
    await prepareExternalPrompt('CCAI task-flow input test');
}
