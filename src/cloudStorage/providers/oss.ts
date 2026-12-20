/** @file Native Aliyun OSS V4. Keep the untyped SDK boundary local to this module. */
import type { CloudCredentials, Connection } from '../types';
import { type Driver, uploadHeaders } from './contracts';
import { objectAddress } from './address';
import { CloudError } from '../errors';

/** ali-oss 6.23.0 has no package types. These are the two signing operations used here. */
interface NativeOss {
    authorizationV4(method:string, request:{headers:Record<string,string>;queries?:Record<string,string>}, bucket:string, name:string): string;
    signatureUrlV4(method:'GET', expires:number, request:object, name:string): Promise<string>;
}
const OSS = require('ali-oss') as new (options:Record<string,unknown>) => NativeOss;

export function ossDriver(profile: Connection, secret: CloudCredentials): Driver {
    const {bucket, region} = profile;
    if (!region.startsWith('oss-') || region.endsWith('-internal')) throw new CloudError('INVALID_PROFILE');
    const address = (key:string) => objectAddress(profile,key);
    const stsToken = secret.mode === 'temporary' ? secret.sessionToken : undefined;
    const client = new OSS({bucket,region,secure:true,authorizationV4:true,retryMax:0,
        accessKeyId:secret.accessKeyId,accessKeySecret:secret.secretAccessKey,stsToken,refreshSTSTokenInterval:300000});
    return {
        address,
        // Use the same V4 signer as createRequest, without SDK request debug logging,
        // automatic retries or a multipart-only cancellation mechanism.
        request(key,upload,signal,send,version) {
            const method = version?.method ?? (upload ? 'PUT' : 'HEAD');
            const url=address(key);
            if (version) url.searchParams.set('versionId',version.versionId);
            const headers:Record<string,string> = {
                'x-oss-date':new Date().toISOString().replace(/[-:]|\.\d{3}/g,''),
                'x-oss-content-sha256':'UNSIGNED-PAYLOAD',
                ...(upload && uploadHeaders(upload,'x-oss-'))
            };
            if (stsToken) headers['x-oss-security-token']=stsToken;
            headers.authorization=client.authorizationV4(method,{headers,...(version && {queries:{versionId:version.versionId}})},bucket,key);
            if (!headers.authorization) throw new CloudError('SIGN_FAILED');
            return send({method,url,headers,body:upload?.bytes},signal);
        },
        sign:(key,seconds)=>client.signatureUrlV4('GET',seconds,{},key),
        dispose() { /* Signing only; no SDK-owned sockets. */ }
    };
}
