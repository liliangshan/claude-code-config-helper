/** @file Prepare a prompt for an external Claude Code webview without sending input to the OS foreground app. */
import * as vscode from 'vscode';

/** The focus command does not attest which element owns keyboard input. Leave paste and submit to the user. */
export async function prepareExternalPrompt(prompt: string): Promise<void> {
    if (!vscode.window.state.focused) throw new Error('VS Code 窗口未聚焦，未复制或发送任务。');
    await vscode.commands.executeCommand('claude-vscode.focus');
    if (!vscode.window.state.focused) throw new Error('目标窗口已改变，未复制或发送任务。');
    await vscode.env.clipboard.writeText(prompt);
    void vscode.window.showInformationMessage('任务已复制，尚未发送。请在目标 Claude Code 输入框粘贴并发送。');
}
