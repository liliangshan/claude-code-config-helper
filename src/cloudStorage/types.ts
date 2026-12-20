/** Cloud configuration contracts. Credentials and execution handles are extension-host only. */
import type { ApiType } from '../types';

export type StorageKind = 'aws-s3' | 'tencent-cos' | 'aliyun-oss' | 's3-compatible';
export interface Connection {
    name: string;
    kind: StorageKind;
    bucket: string;
    region: string;
    endpoint?: string;
    addressingStyle?: 'virtual-hosted' | 'path-style';
    prefix: string;
    signedUrlTtlMinutes: number;
    onFailure: 'inline' | 'stop';
}
export type CloudCredentials = { accessKeyId: string; secretAccessKey: string } & (
    { mode: 'long-term' } | { mode: 'temporary'; sessionToken: string; expiresAtMs: number }
);
export type CredentialEdit = { action: 'keep' | 'clear' } | { action: 'replace'; credentials: CloudCredentials };
/** Measured by the host on the synthetic object, never inferred from a draft or a bucket name. */
export interface ProbeResult {versioned:boolean; publicRead:boolean}

/** A file test measures the dedicated prefix, never the image connection's publicRead flag. */
export const filePrefix = 'file-assistant/v1/';
export const filePolicyRevision = 1;
export const fileExtensions = Object.freeze(['md','txt','csv','json','pdf','png','jpg','jpeg','webp','gif'] as const);
export type FileExtension = typeof fileExtensions[number];
export interface FileProbeResult {
    access: 'signed' | 'public';
    extensions: readonly FileExtension[];
}
export type FileTargetProbe = (target: Readonly<Connection>, secret: CloudCredentials,
    assertCurrent: () => Promise<void>) => Promise<FileProbeResult>;
export interface FileTargetEvidence extends FileProbeResult {
    policyRevision: number;
    testedAt: number;
    ttlMinutes: number | null;
}
/** Public settings state. revision is the catalog CAS, not the lifetime of an admitted request. */
export interface FileAssistantSnapshot {
    revision: number;
    enabled: boolean;
    storageId?: string;
    defaultId?: string;
    tested?: FileTargetEvidence;
    profiles: {id:string; name:string; kind:StorageKind; region:string; maskedBucket:string}[];
}
/** Host-only capability. Its profile already has the reserved file prefix, with no image or DELETE grant. */
export interface FileGrant extends FileTargetEvidence {
    readonly storageId: string;
    readonly grantRevision: number;
    readonly profile: Readonly<ConnectionSnapshot>;
    assertCurrent(): Promise<void>;
    credentials(): Promise<CloudCredentials>;
}
export interface PublicProfile extends Connection {
    publicRead?:boolean;
    id: string;
    revision: number;
    hasCredentials: boolean;
    tested: boolean;
    /** Positive only after a native connection probe observed immutable versions. */
    versioned?:boolean;
}
export interface ModelTarget {
    providerId: string;
    apiType: ApiType;
    modelId: string;
    baseUrl: string;
    updatedAt: number;
}
export interface WorkspaceIdentity { root: string; key: string }
export interface WorkspaceGrant {
    workspaceId: string;
    storageId: string;
    targetFingerprint: string;
    grantRevision: number;
    cleanupEnabled: boolean;
    retentionDays: number;
    cleanupRevision: number;
}
export interface ConnectionSnapshot extends Connection {
    /** Only a matching host probe can enable anonymous read URLs. Old profiles use signing. */
    publicRead?:boolean;
    id: string;
    revision: number;
    credentialRevision: number;
    targetFingerprint: string;
}
/** This handle deliberately has no secret value or persistent secret reference. */
export interface CloudRequestScope extends WorkspaceGrant {
    /** Isolate cached URLs and in-flight work across off/on cycles. */
    readonly urlFetchRevision?:number;
    readonly root: string;
    readonly profile: Readonly<ConnectionSnapshot>;
    readonly model: Readonly<ModelTarget>;
    /** Physical attachment origins captured at admission, never parsed from messages. */
    readonly sourcePaths?: (sha256: string) => readonly string[];
    assertCurrent(): Promise<void>;
    credentials(): Promise<CloudCredentials>;
}
export type CleanupScope=Omit<CloudRequestScope,'model'|'sourcePaths'>;
export interface CloudAdmission {
    /** Pinned to the admitting extension host; never look up a replacement after an await. */
    readonly images?: Pick<import('./service').CloudImageService,'prepare'>;
    /** Call only after routing. False/absent eligibility never requires reading SecretStorage. */
    bind(target: ModelTarget, eligible: boolean): Promise<CloudRequestScope | undefined>;
}
