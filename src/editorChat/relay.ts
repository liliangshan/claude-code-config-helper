/** @file Private per-editor relay reusing the existing protocol converters and workflow interception. */
import * as http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { ConfigManager } from '../configManager';
import { Logger } from '../logger';
import { AnthropicProxyAdapter } from '../relay/anthropicProxy';
import { OpenAIChatProxyAdapter } from '../relay/openaiChatProxy';
import { OpenAIResponsesProxyAdapter } from '../relay/openaiResponsesProxy';
import { readRequestBody, parseModelField } from '../relay/router';
import { isClaudeCompactCommandRequest } from '../relay/summCommand';
import { isClaudeCodeSideTrackRequest } from '../relay/taskRequestInjection';
import type { RequestArchiveTarget } from '../relay/requestArchive';
import { CompactionFailureGuard, forwardDedicatedCompaction } from '../relay/compactionFailure';
import { isLlsCcaiTaskTriggered } from '../llsTask/detector';
import { relayDiagnosticSecrets } from '../relay/failureDiagnostics';
import { RequestOutcomeReporter, type RelayRequestOutcome } from '../relay/requestOutcome';
import { RequestUsageRegistry } from '../chatRuntime/requestUsage';
import { createRequestUsageContext, readRequestSessionId } from '../relay/requestUsage';
import type { UsageReport } from '../relay/usageReporter';
import type { LlsTaskService } from '../llsTask/service';
import type { EditorContinuation } from './continuation';
import { FILE_PATH, FILE_SERVER } from '../fileAssistant/bridge';
import { serveFile } from '../fileAssistant/relay';
import type {FileChannel} from '../fileAssistant/host';
import { readImageRequest } from '../imageTools/transport';
import { parseMessagesRequest, InvalidMessagesRequest, writeInvalidMessages } from '../relay/requestValidation';
import { refreshImageToolsForRequest } from '../imageTools/entry';
import { readHttpToolRequest } from '../httpTools/transport';
import { runWhileConnected } from '../mcpKit/httpBridge';
import type { EditorSettings } from './store';
import type { CloudAdmission } from '../cloudStorage/types';
import { authorizedAdapter, hasInlineImage } from '../cloudStorage/relayAdmission';

/** One authenticated network listener belongs to one runtime; closing it never affects the sidebar. */
export class EditorRelay {
    public readonly usageRegistry = new RequestUsageRegistry();
    public readonly compactionFailures = new CompactionFailureGuard();
    private server?: http.Server;
    private token = randomUUID();
    private settings?: EditorSettings;
    /** Whether the owning CLI capability is usable; idle UI state must not revoke a live CLI. */
    public active = false;
    public sessionId = '';
    // A slow callback from a stopped CLI must not occupy (or release) its successor's writer.
    private readonly requests = new Set<AbortController>();
    private readonly notifications = new Set<AbortController>();
    public inNotificationTurn?: () => boolean;
    /** Keep all requests cancellable, but exclude autonomous notifications from foreground admission. */
    public get inFlight(): number { return this.requests.size - this.notifications.size; }
    public get hasNotificationRequests(): boolean { return this.notifications.size > 0; }
    public onIdle?: () => void;
    public onRequest?: (id: string) => void;
    public onOutcome?: (outcome: RelayRequestOutcome) => void;
    public toolHandler?: (bridge: string, name: string, args: Record<string, unknown>, requestId?: string, signal?: AbortSignal) => Promise<unknown>;
    public fileChannel?:()=>FileChannel|undefined;
    public url = '';
    /** Changes on successful listener creation, independent of port reuse. */
    public listenerGeneration = 0;
    /** Inject provider access, isolated workflow state and a session-specific usage sink. */
    public constructor(private readonly manager: ConfigManager, private readonly service: LlsTaskService,
        private readonly continuation: EditorContinuation, private readonly usage: (report: UsageReport) => void,
        private readonly captureArchiveTarget?: () => RequestArchiveTarget | undefined,
        private readonly captureCloud?: (current:()=>boolean) => CloudAdmission | undefined) {}
    /** Start loopback listener and route only requests carrying its capability URL. */
    public async start(): Promise<void> {
        this.server = http.createServer((req, res) => { void this.handle(req, res).catch(error => {
            if (res.destroyed || res.writableEnded) return;
            if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: String(error) } }));
        }); });
        await new Promise<void>((resolve, reject) => { this.server!.once('error', reject); this.server!.listen(0, '127.0.0.1', resolve); });
        this.listenerGeneration++;
        this.url = `http://127.0.0.1:${(this.server.address() as import('node:net').AddressInfo).port}/${this.token}`;
    }
    /** Change only request-scoped options. In-flight requests retain their captured object and the CLI keeps its capability. */
    public updateRequestSettings(settings: Pick<EditorSettings, 'reasoningEffort' | 'cacheTtl' | 'subagentsEnabled' | 'compactionModel'>): void {
        if (!this.settings) return;
        const { reasoningEffort, cacheTtl, subagentsEnabled, compactionModel } = settings;
        this.settings = { ...this.settings, reasoningEffort, cacheTtl, subagentsEnabled, compactionModel };
    }

    /** Freeze settings for a CLI generation and revoke the preceding capability. */
    public configure(settings: EditorSettings): string {
        this.settings = { ...settings }; this.token = randomUUID();
        this.retireRequests();
        this.url = this.url.substring(0, this.url.lastIndexOf('/') + 1) + this.token;
        return this.url;
    }
    /**
     * Report a local capability rejection without exposing URL tokens or pretending it is a provider login failure.
     * @param res Response to complete with an Anthropic-shaped, non-retryable permission error.
     * @param code Allowlisted local lifecycle rejection code.
     * @returns Nothing; no provider request or authentication bypass is performed.
     */
    private rejectRequest(res: http.ServerResponse, code: 'EDITOR_RELAY_REJECTED' | 'EDITOR_RELAY_INACTIVE' | 'EDITOR_RELAY_REVOKED'): void {
        if (res.destroyed || res.writableEnded) return;
        if (code !== 'EDITOR_RELAY_REJECTED') Logger.warn(`[editor-relay] rejected code=${code}`);
        res.writeHead(403, { 'content-type': 'application/json', 'x-should-retry': 'false' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'permission_error', code,
            message: `Local independent-chat relay rejected this request (${code}); this is not an account-login endpoint.` } }));
    }
    /**
     * Freeze request ownership, preserve routing and collect redacted failures without mixing independent conversations.
     * @param req Owned loopback request with a capability-prefixed route.
     * @param res Downstream response used by that same CLI generation.
     * @returns Completion after dispatch or a local, structured rejection.
     */
    private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        if (req.method !== 'POST' || ![`/${this.token}/v1/messages`, `/${this.token}/tools`, `/${this.token}/tools/image`, `/${this.token}/tools/http`, `/${this.token}${FILE_PATH}`].includes(pathname) || !this.settings) {
            this.rejectRequest(res, 'EDITOR_RELAY_REJECTED'); return;
        }
        if (!this.active) { this.rejectRequest(res, 'EDITOR_RELAY_INACTIVE'); return; }
        const sessionId = this.sessionId;
        const archiveTarget = pathname.endsWith('/v1/messages') ? this.captureArchiveTarget?.() : undefined;
        const settings = this.settings;
        const generationToken = this.token;
        const generation = this.listenerGeneration;
        const request = new AbortController();
        const current = () => !request.signal.aborted && this.active && generationToken === this.token
            && generation === this.listenerGeneration && !res.destroyed && !res.writableEnded;
        const cloud = pathname.endsWith('/v1/messages') ? this.captureCloud?.(current) : undefined;
        const usageGeneration = this.usageRegistry.generationToken();
        this.requests.add(request);
        const notification = !!this.inNotificationTurn?.();
        if (notification) this.notifications.add(request);
        try {
            if (pathname.endsWith(FILE_PATH)) {
                await serveFile(req,res,this.fileChannel?.(),`/${generationToken}`,request,current);
                return;
            }
            const imageRequest = pathname.endsWith('/tools/image');
            const httpRequest = pathname.endsWith('/tools/http');
            const rawBody = await (imageRequest ? readImageRequest(req) : (httpRequest) ? readHttpToolRequest(req) : readRequestBody(req));
            if (!current()) { this.rejectRequest(res, 'EDITOR_RELAY_REVOKED'); return; }
            let body: Record<string, unknown>;
            try { body = pathname.endsWith('/v1/messages') ? parseMessagesRequest(rawBody) : JSON.parse(rawBody); }
            catch (error) {
                if (!(error instanceof InvalidMessagesRequest)) throw error;
                writeInvalidMessages(res, error); return;
            }
            if (pathname.endsWith('/tools') || imageRequest || httpRequest) {
                const handler = this.toolHandler;
                if (!handler) throw new Error('Editor tools unavailable');
                if (typeof body.bridge!=='string' || body.bridge===FILE_SERVER || body.name==='upload_file') throw Error('FILE_RELAY_DENIED');
                if (body.bridge === 'llsccaiWorkspace') throw new Error('SHARE_DENIED');
                if ((body.bridge === 'llsccaiHttp') !== httpRequest) throw new Error('HTTP_RELAY_REJECTED');
                if ((body.bridge === 'llsccaiImage') !== imageRequest) throw new Error('IMAGE_PERMISSION_DENIED');
                if (body.bridge === 'llsccaiImage' && (Buffer.byteLength(rawBody) > 4 * 1024 * 1024 || typeof body.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(body.requestId))) throw new Error('IMAGE_PAYLOAD_TOO_LARGE');
                const requestId = !httpRequest && typeof body.requestId === 'string' ? body.requestId : undefined;
                const result = await runWhileConnected(res, signal => handler(String(body.bridge),
                    String(body.name), (body.arguments ?? {}) as Record<string, unknown>, requestId, signal), request);
                if (!current()) { this.rejectRequest(res, 'EDITOR_RELAY_REVOKED'); return; }
                res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result)); return;
            }
            const compact = isClaudeCompactCommandRequest(body);
            const isChat = compact || !isClaudeCodeSideTrackRequest(body);
            const triggered = !notification && isChat && !compact && !this.service.hasActiveWorkflow() && isLlsCcaiTaskTriggered(body.messages);
            if (triggered) this.service.markWorkflowCreationPending();
            const dedicatedCompaction = compact && !!settings.compactionModel;
            const model = parseModelField({ model: dedicatedCompaction ? settings.compactionModel : settings.normalModel });
            /** Surface configuration failures as terminal outcomes before returning the non-retryable API error. */
            const failCompaction = (reason?: string): void => {
                const usageContext = createRequestUsageContext({ metadata: { session_id: sessionId } }, 'normal', model?.providerId ?? '', model?.modelId ?? '', true);
                const outcome = new RequestOutcomeReporter(usageContext, this.onOutcome);
                if (!notification) this.onRequest?.(usageContext.requestId);
                try { this.compactionFailures.reject(sessionId, res, outcome, reason); }
                finally { outcome.end(res.statusCode); }
            };
            if (dedicatedCompaction && this.compactionFailures.hasFailed(sessionId)) {
                failCompaction(); return;
            }
            if (!model) {
                if (dedicatedCompaction) { failCompaction('The configured compaction model is invalid.'); return; }
                throw new Error('Select an editor session model');
            }
            // An admitted image request losing its owner is a non-retryable preparation failure,
            // not a fresh request using an invalid capability. Never bind it to the replacement CLI.
            const rejectStaleModel = () => {
                if (cloud && hasInlineImage(body)) writeInvalidMessages(res, new InvalidMessagesRequest('Image preparation stopped (SCOPE_CHANGED). Request not forwarded.'));
                else this.rejectRequest(res, 'EDITOR_RELAY_REVOKED');
            };
            let provider;
            try { provider = await this.manager.getProviderWithSecret(model.providerId); }
            catch (error) {
                if (!current()) return rejectStaleModel();
                if (dedicatedCompaction) { failCompaction('Could not read the compaction provider.'); return; }
                throw error;
            }
            if (!current()) return rejectStaleModel();
            if (!provider || provider.enabled === false || !this.manager.isModelEnabled(this.manager.getProviderModel(model.providerId, model.modelId))) {
                if (dedicatedCompaction) { failCompaction('The configured compaction model is unavailable.'); return; }
                throw new Error('Selected model unavailable');
            }
            // Read the CLI's original metadata before the relay binds usage to its provisional view ID.
            // After session/init only the captured runtime identity can choose the archive directory.
            const archive = archiveTarget?.pendingCliSession
                ? { ...archiveTarget, incomingSessionId: readRequestSessionId(body) } : archiveTarget;
            body.model = model.modelId;
            body.metadata = { ...(body.metadata as object ?? {}), session_id: sessionId };
            // Drop client credentials, but keep beta declarations: body fields such as thinking.display
            // depend on them. OpenAI adapters filter this Anthropic-only header themselves.
            const beta = req.headers['anthropic-beta'];
            req.headers = { 'content-type': 'application/json', ...(beta === undefined ? {} : { 'anthropic-beta': beta }) };
            const scopedManager = new Proxy(this.manager, { get: (target, key) => {
                if (key === 'getChatSubagentsEnabled') return () => settings.subagentsEnabled;
                if (key === 'getChatCacheTtl') return () => settings.cacheTtl;
                const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
            } });
            const deps = { configManager: scopedManager, llsTaskService: this.service, autoContinueScheduler: this.continuation };
            const adapters = [new AnthropicProxyAdapter(undefined, deps, this.usage), new OpenAIChatProxyAdapter(undefined, deps, this.usage), new OpenAIResponsesProxyAdapter(undefined, deps, this.usage)];
            const adapter = adapters.find(item => item.apiType === provider.apiType);
            if (!adapter) {
                if (dedicatedCompaction) { failCompaction('The compaction provider protocol is unsupported.'); return; }
                throw new Error('Unsupported provider protocol');
            }
            if (!compact && !notification) this.continuation.notifyRequestStarted();
            const usageContext = createRequestUsageContext(body, 'normal', model.providerId, model.modelId, compact, provider.apiType);
            const outcome = new RequestOutcomeReporter(usageContext, this.onOutcome, relayDiagnosticSecrets({ provider, req }));
            if (!notification) this.onRequest?.(usageContext.requestId);
            try {
                if (!compact) body = await refreshImageToolsForRequest(body) as Record<string, unknown>;
                if (!current()) { outcome.fail(undefined, 'client_aborted', true); return rejectStaleModel(); }
                const context = { req, res, provider, modelId: model.modelId, rawBody: JSON.stringify(body), parsedBody: body,
                    archiveTarget: isChat ? archive : undefined,
                    notificationTurn: notification, llsTaskCreateTriggered: triggered, compactCommandTriggered: compact, reasoningEffort: compact || settings.reasoningEffort === 'auto' ? undefined : settings.reasoningEffort,
                    usageContext, usageRegistry: this.usageRegistry, usageGeneration, outcome };
                const dispatch = authorizedAdapter(adapter, isChat ? cloud : undefined,notification ? undefined : this.continuation);
                if (dedicatedCompaction) await this.compactionFailures.forward(sessionId, res, outcome, () => forwardDedicatedCompaction(dispatch, context));
                else await dispatch.handle(context);
            } catch (error) { outcome.fail('upstream_connect', (error as NodeJS.ErrnoException).code, false, error instanceof Error ? error.message : undefined); throw error; }
            finally { outcome.end(res.statusCode); }
        } finally {
            // A revoked request never signals completion for another turn, even if it returns much later.
            this.notifications.delete(request);
            if (this.requests.delete(request) && !this.inFlight) this.onIdle?.();
        }
    }
    /** Retire ownership before signalling cancellation; the stop path owns settlement, not onIdle. */
    private retireRequests(): void {
        const pending = [...this.requests];
        this.requests.clear();
        this.notifications.clear();
        for (const request of pending) request.abort();
    }
    /** Revoke this CLI's tool calls and close only this editor's transports. */
    public abort(): void { this.active = false; this.retireRequests(); this.server?.closeAllConnections(); }
    /** Restart this listener, reporting the boundary between confirmed shutdown and the new listen operation. */
    public async restart(beforeStart?: () => Promise<void>): Promise<void> {
        const server = this.server;
        this.abort(); this.server = undefined; this.token = randomUUID();
        if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        await beforeStart?.();
        await this.start();
    }
    /** Close all owned sockets and permanently revoke the capability. */
    public dispose(): void { this.abort(); this.server?.close(); this.server = undefined; this.url = ''; }
}
