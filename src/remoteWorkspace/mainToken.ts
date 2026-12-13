/** @file Main-chat command provenance for remote replies; this token never grants or blocks local admission. */
export const mainRemoteToken: { predecessor?: import('../chatQueue/queue').LegacyTurn; verified?:boolean; owner?: object; commandId?: string; target?: string; completed?: boolean; outputCommandId?: string } = {};

/** Match only an unfinished remote command so unrelated local messages do not acquire its reply identity. */
export function hasMainRemoteToken(commandId?: string): boolean {
  return !!commandId && commandId === mainRemoteToken.commandId && !mainRemoteToken.completed;
}

/** Bind only the current send's stdout ownership; a new local send explicitly clears an older unacknowledged command. */
export function bindMainOutputCommand(commandId?: string): void {
  mainRemoteToken.outputCommandId = hasMainRemoteToken(commandId) ? commandId : undefined;
}

/** Read the current live send identity when message_stop requires another assistant message within the same logical turn. */
export function mainOutputCommandId(): string | undefined {
  return hasMainRemoteToken(mainRemoteToken.outputCommandId) ? mainRemoteToken.outputCommandId : undefined;
}
