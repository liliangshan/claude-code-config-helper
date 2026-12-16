/** Prepare one authorized wire copy; neither the CLI body nor the conversation is edited. */
import type { UpstreamAdapter, UpstreamRequestContext } from '../relay/router';
import { InvalidMessagesRequest, rejectInvalidConversion } from '../relay/requestValidation';
import { getRequestUsageReporter } from '../relay/usageReporter';
import { hasInlineImage } from './scan';
import type { CloudAdmission } from './types';
import type { CloudPreparation } from './service';
import { CloudError } from './errors';

export { hasInlineImage };

/** Enter once, after the actual chat/summary model has been resolved. The host pins
 * both the grant and service generation, never accepting either from CLI metadata. */
export function authorizedAdapter(adapter:UpstreamAdapter, admission?:CloudAdmission,
    scheduler?:{cancel(reason:string):void}):UpstreamAdapter {
    if (!admission) return adapter;
    return {apiType:adapter.apiType, async handle(ctx:UpstreamRequestContext) {
        const {provider,modelId}=ctx;
        if ((provider.imageTransport!==undefined && provider.imageTransport!=='workspace') || !hasInlineImage(ctx.parsedBody)) {
            return adapter.handle(ctx);
        }
        const client=ctx.clientResponse ?? ctx.res;
        const controller=new AbortController();
        const cancel=()=>controller.abort();
        const gone=()=>controller.signal.aborted || client.destroyed || client.writableEnded || ctx.req.socket?.destroyed;
        const aborted=()=>{
            ctx.outcome?.fail(undefined,'client_aborted',true);
            getRequestUsageReporter(ctx,adapter.usageSink).end('aborted');
        };
        if (gone()) return aborted();
        client.once('close',cancel);
        let prepared:CloudPreparation|undefined;
        try {
            try {
                const scope=await admission.bind({providerId:provider.id,modelId,apiType:provider.apiType,
                    baseUrl:provider.baseUrl,updatedAt:provider.updatedAt},true);
                if (gone()) return aborted();
                if (scope) {
                    // The ordinary injection hook cancels the previous continuation, but
                    // it would run too late if storage stalls or preparation stops here.
                    if (!ctx.compactCommandTriggered) scheduler?.cancel('image_prepare');
                    if (!admission.images) throw new CloudError('SCOPE_CHANGED');
                    prepared=await admission.images.prepare(scope,{rawBody:ctx.rawBody,parsedBody:ctx.parsedBody},controller.signal);
                    await prepared.assertReady();
                }
            } catch (error) {
                if (gone()) return aborted();
                const reason=error instanceof CloudError ? error.code : 'SCOPE_CHANGED';
                rejectInvalidConversion(ctx,getRequestUsageReporter(ctx,adapter.usageSink),
                    new InvalidMessagesRequest(`Image preparation stopped (${reason}). Request not forwarded.`));
                return;
            }
            if (gone()) return aborted();
            // The service alone chooses whole-batch inline fallback. Never catch a
            // transport error here or execute an adapter a second time. A fresh ctx
            // also lets the response filters see only this request's signed sources.
            const outbound=prepared ? {...ctx,...prepared.body,assertImagesReady:prepared.assertReady} : ctx;
            await adapter.handle(outbound);
            if (prepared?.mode==='url') {
                const evidence=ctx.outcome?.snapshot();
                // An explicit image fetch error invalidates only this batch's read
                // grants for future turns. Generic 4xx, 5xx and timeouts do not.
                if (evidence?.status==='error' && (evidence.stage==='upstream_http' || evidence.stage==='upstream_inline_error')
                    && (evidence.code==='image_download_failed' || evidence.code==='image_fetch_failed')) {
                    prepared.forgetReads?.();
                }
            }
        } finally {
            client.off('close',cancel);
            await prepared?.release?.();
        }
    }};
}
