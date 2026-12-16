/** @file AWS S3 and explicit compatible endpoints. SDK serialization with host-controlled I/O. */
import { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand, type S3ClientConfig } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';
import type { CloudCredentials, Connection } from '../types';
import type { Driver, StorageReply, Transport } from './contracts';
import { CloudError } from '../errors';
import { isIP } from 'node:net';

interface S3Wire {
    protocol: string;
    hostname: string;
    port?: number;
    path: string;
    method: string;
    headers: Record<string,string>;
    query: Record<string,string | string[] | null>;
    body?: unknown;
}

/** Only the selected regional service or the explicitly approved compatible origin is valid.
 * No ambient endpoint discovery, bucket ARN, virtual-host fallback or cross-region redirect. */
export function s3Driver(profile: Connection, secret: CloudCredentials): Driver {
    const { bucket,region } = profile;
    const custom = profile.kind === 's3-compatible';
    const origin = custom ? new URL(profile.endpoint!)
        : new URL(`https://s3.${region}.amazonaws.com${region.startsWith('cn-') ? '.cn' : ''}`);
    const pathStyle = custom ? profile.addressingStyle === 'path-style' : bucket.includes('.');
    if (!pathStyle && (bucket.includes('.') || isIP(origin.hostname.replace(/^\[|\]$/g,'')))) {
        throw new CloudError('UNSUPPORTED_TARGET');
    }
    const address = (key: string) => new URL(pathStyle ? `/${bucket}/${key}` : `/${key}`,
        pathStyle ? origin : `https://${bucket}.${origin.host}`);
    const config: S3ClientConfig = {
        credentials: { accessKeyId:secret.accessKeyId, secretAccessKey:secret.secretAccessKey,
            ...(secret.mode==='temporary' ? {sessionToken:secret.sessionToken} : {}) },
        region, endpoint:origin.origin, forcePathStyle:pathStyle, maxAttempts:1, retryMode:'standard',
        useArnRegion:false, disableS3ExpressSessionAuth:true, followRegionRedirects:false,
        useFipsEndpoint:false, useDualstackEndpoint:false, defaultsMode:'standard',
        requestChecksumCalculation:'WHEN_REQUIRED', responseChecksumValidation:'WHEN_REQUIRED',
        authSchemePreference:['sigv4'], sigv4aSigningRegionSet:[region], userAgentAppId:''
    };
    // A signer never needs a socket. Per-call transport closures isolate concurrent uploads.
    const signer = new S3Client({...config,
        requestHandler:{handle:async()=>{throw new CloudError('SIGN_FAILED');}}});
    return {
        address,
        sign:(key,seconds)=>getSignedUrl(signer,new GetObjectCommand({Bucket:bucket,Key:key}),{expiresIn:seconds}),
        dispose:()=>signer.destroy(),
        async request(key, upload, signal, send:Transport, version) {
            const method = version?.method ?? (upload ? 'PUT' : 'HEAD');
            if (version && (custom || upload)) throw new CloudError('UNSUPPORTED_TARGET');
            let called = false;
            let reply: StorageReply | undefined;
            let failure: unknown;
            const handler = {handle:async (wire:S3Wire, options:{abortSignal?:AbortSignal}) => {
                if (called || wire.method !== method || options.abortSignal !== signal || wire.protocol !== 'https:') {
                    throw new CloudError('UNSUPPORTED_TARGET');
                }
                called = true;
                const url = new URL(`${wire.protocol}//${wire.hostname}${wire.port ? ':' + wire.port : ''}${wire.path}`);
                for (const [name, value] of Object.entries(wire.query ?? {})) {
                    for (const v of Array.isArray(value) ? value : [value]) url.searchParams.append(name, v ?? '');
                }
                if (!wire.headers.authorization || (upload && (wire.headers['if-none-match'] !== '*'
                    || !(wire.body instanceof Uint8Array) || !upload.bytes.equals(wire.body)))) {
                    throw new CloudError('UNSUPPORTED_TARGET');
                }
                try {
                    reply = await send({method, url, headers:wire.headers, body:upload?.bytes},signal);
                } catch (error) { failure=error; throw error; }
                // The shared mapper consumes the bounded error body. Do not pass arbitrary
                // upstream error XML to the SDK's deserializer or diagnostics.
                return {response:{statusCode:reply.status,headers:reply.headers,body:Readable.from([])}};
            }};
            const client = new S3Client({...config,requestHandler:handler});
            const target = {Bucket:bucket,Key:key};
            try {
                if (upload) {
                    await client.send(new PutObjectCommand({...target,Body:upload.bytes,IfNoneMatch:'*',
                        ContentType:upload.mime,ContentLength:upload.bytes.length,
                        ContentMD5:Buffer.from(upload.md5,'hex').toString('base64'),
                        Metadata:{'llsoai-sha256':upload.sha256,'llsoai-upload-id':upload.uploadId}
                    }),{abortSignal:signal});
                } else if (version?.method==='DELETE') {
                    await client.send(new DeleteObjectCommand({...target,VersionId:version.versionId}),{abortSignal:signal});
                } else {
                    await client.send(new HeadObjectCommand({...target,VersionId:version?.versionId}),{abortSignal:signal});
                }
            } catch (error) {
                if (!reply || reply.status < 300) throw failure ?? error;
            } finally { client.destroy(); }
            if (!reply) throw new CloudError('STORAGE_UNAVAILABLE');
            return reply;
        }
    };
}
