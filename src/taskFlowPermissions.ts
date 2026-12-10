/** @file Track only the global Claude permission settings changed by an explicit task-flow toggle. */
import * as vscode from 'vscode';
import { CLAUDE_CODE_ALLOW_DANGEROUSLY_SKIP_PERMISSIONS_KEY, CLAUDE_CODE_INITIAL_PERMISSION_MODE_KEY, CLAUDE_CODE_NAMESPACE } from './constants';

const fields = [[CLAUDE_CODE_INITIAL_PERMISSION_MODE_KEY, 'bypassPermissions'], [CLAUDE_CODE_ALLOW_DANGEROUSLY_SKIP_PERMISSIONS_KEY, true]] as const;

/** Serialize explicit toggles in the active host. Never infer ownership from a matching global value. */
export class TaskFlowPermissionWriter {
    private pending = Promise.resolve();
    public constructor(private readonly state: vscode.Memento) {}

    /** Save the preceding global value when we change it; restore it only while our override still matches. */
    public apply(enabled: boolean): Promise<void> {
        const run = this.pending.then(async () => {
            const cfg = vscode.workspace.getConfiguration(CLAUDE_CODE_NAMESPACE);
            for (const [key, desired] of fields) {
                const marker = `taskFlow.ownedPermission.v1.${key}`;
                const owned = this.state.get<{ previous?: string | boolean }>(marker);
                const current = cfg.inspect<string | boolean>(key)?.globalValue;
                if (enabled) {
                    if (owned || current === desired) continue;
                    await cfg.update(key, desired, vscode.ConfigurationTarget.Global);
                    await this.state.update(marker, current === undefined ? {} : { previous: current });
                } else if (owned) {
                    if (current === desired) await cfg.update(key, owned.previous, vscode.ConfigurationTarget.Global);
                    await this.state.update(marker, undefined);
                }
            }
        });
        this.pending = run.catch(() => undefined);
        return run;
    }
}
