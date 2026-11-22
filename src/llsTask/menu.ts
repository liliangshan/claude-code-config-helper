/** @file Shared Task Flow menu decisions; every side supplies its own service, composer and continuation controls. */
import type { LlsTaskService } from './service';
import type { LlsCcaiTaskTexts } from './messages';

/** Instance-owned dependencies prevent a left/editor action from reaching the main-chat singleton. */
export interface TaskFlowMenuHost {
    service: Pick<LlsTaskService, 'getSnapshot' | 'isWorkflowCompleted' | 'clear' | 'buildContinuePrompt'>;
    texts: LlsCcaiTaskTexts;
    fill(text: string): Promise<void>;
    choose(message: string, ...choices: string[]): PromiseLike<string | undefined>;
    reset(reason: string): void;
    onContinue?(): void;
    isCurrent?(): boolean;
}

/** Match main-chat semantics: prepare a localized draft, confirm only unfinished work, and never send a prompt automatically. */
export async function openTaskFlowMenu(host: TaskFlowMenuHost): Promise<void> {
    if (host.isCurrent?.() === false) return;
    const { service, texts } = host;
    const snapshot = service.getSnapshot();
    if (!snapshot.workflow) {
        await host.fill(texts.startPrompt);
        return;
    }
    if (service.isWorkflowCompleted()) {
        host.reset('Clear completed workflow from its own task-flow menu');
        service.clear();
        await host.fill(texts.startPrompt);
        return;
    }
    const choice = await host.choose(texts.runningTooltip, texts.continueAction, texts.clearAndNew, texts.cancel);
    if (host.isCurrent?.() === false) return;
    // A model may update/replace the workflow while a native confirmation is still open.
    if (JSON.stringify(service.getSnapshot().workflow) !== JSON.stringify(snapshot.workflow)) return;
    if (choice === texts.continueAction) {
        host.onContinue?.();
        await host.fill(service.buildContinuePrompt());
    } else if (choice === texts.clearAndNew) {
        host.reset('Clear unfinished workflow from its own task-flow menu');
        service.clear();
        await host.fill(texts.startPrompt);
    }
}
