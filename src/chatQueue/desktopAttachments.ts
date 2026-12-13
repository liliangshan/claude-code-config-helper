/** @file Local VS Code interactions for saved queue attachments. */
import type { ChatQueue } from './queue';
import type { QueueMessage, QueueRequest } from './protocol';
import { buildImageSegmentFromAttachment, selectChatContextFiles } from '../chatRuntime/chatMessaging';

/** Recheck the originating view and revision after an async picker/preview, never spilling into the composer. */
export async function handleQueueAttachment(q: ChatQueue, request: Extract<QueueRequest,{type:'queue/pick'|'queue/preview'}>,
    view: string, live: () => boolean, reply: (message: QueueMessage) => void): Promise<void> {
    const {queueId,itemId,revision,requestId} = request;
    const target = {queueId,itemId,revision,requestId};
    const current = () => {
        if (!live()) return false;
        const item = q.snapshot().items.find(i => i.itemId === itemId && i.revision === revision);
        return !!item && (request.type === 'queue/pick' ? item.state === 'editing' && item.editor === view : !!item.attachments?.some(a => a.id === request.resourceId));
    };
    if (!current()) return;
    if (request.type === 'queue/pick') {
        const attachments = await selectChatContextFiles();
        if (current()) reply({type:'queue/picked',...target,attachments});
    } else {
        const attachment = await q.preview(itemId,revision,request.resourceId,4 * 1024 * 1024);
        const preview = attachment && await buildImageSegmentFromAttachment(attachment, false);
        const image = preview?.kind === 'image' ? {imageUrl:preview.imageUrl,alt:preview.alt,mediaType:preview.mediaType} : null;
        if (current()) reply({type:'queue/previewResult',...target,resourceId:request.resourceId,image});
    }
}
