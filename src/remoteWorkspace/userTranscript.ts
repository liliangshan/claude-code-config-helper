/** @file Public user messages and generated image envelopes shared by both transcript protocols. */
import type { ChatMessage } from '../chat/protocol';
import { projectAttachmentRow } from '../chatQueue/attachmentProjection';
import { imageCompletion, type RemoteImageRecord } from './imageRecords';
import { publicProse } from './publicProse';

export interface UserSource {
    role: 'user';
    text: string;
    completion?: RemoteImageRecord;
}

/** A validated completion replaces the instruction, and a private prompt is never an image source. */
export function userSource(message: ChatMessage, readImage: typeof imageCompletion): UserSource | undefined {
    if (message.role !== 'user' || message.pending) return;
    const visible = projectAttachmentRow(message);
    const completion = visible.privateAttachmentPrompt ? undefined : readImage(message);
    const text = completion?.text || visible.segments
        .filter(segment => segment.kind === 'markdown' && !segment.thinking && !/^>\s*💭/.test(segment.text || ''))
        .map(segment => segment.text || '').join('\n') || (visible.privateAttachmentPrompt ? '〔附件〕' : visible.text) || '';
    return text ? { role:'user', text, completion } : undefined;
}

export function projectUser(message: ChatMessage, source: UserSource, secrets: string[],
    completion = source.completion, project = publicProse) {
    return { id:message.id, role:'user' as const, ...project(completion?.text || source.text, secrets, completion ? 2000 : 16000),
        createdAt:message.createdAt,
        ...(completion ? { images:completion.images.filter(image => !image.src.startsWith('data:')) } : {}),
        ...(message.remoteCommandId ? { commandId:message.remoteCommandId } : {}) };
}
