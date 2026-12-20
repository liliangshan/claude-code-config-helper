/** Pure object addressing shared by signing drivers and public receipt recovery. No SDK, secrets or requests. */
import {isIP} from 'node:net';
import {CloudError} from '../errors';
import type {Connection} from '../types';

export function s3Location(profile:Connection) {
    const {bucket,region}=profile;
    const custom=profile.kind==='s3-compatible';
    const origin=custom ? new URL(profile.endpoint!)
        : new URL(`https://s3.${region}.amazonaws.com${region.startsWith('cn-') ? '.cn' : ''}`);
    const pathStyle=custom ? profile.addressingStyle==='path-style' : bucket.includes('.');
    if (!pathStyle && (bucket.includes('.') || isIP(origin.hostname.replace(/^\[|\]$/g,'')))) throw new CloudError('UNSUPPORTED_TARGET');
    const address=(key:string)=>new URL(pathStyle ? `/${bucket}/${key}` : `/${key}`,pathStyle ? origin : `https://${bucket}.${origin.host}`);
    return {origin,pathStyle,address};
}
export function objectAddress(profile:Connection,key:string):URL {
    const {kind,bucket,region}=profile;
    if (kind==='tencent-cos') return new URL(`https://${bucket}.cos.${region}.myqcloud.com/${key}`);
    if (kind==='aliyun-oss') {
        if (!region.startsWith('oss-') || region.endsWith('-internal')) throw new CloudError('INVALID_PROFILE');
        return new URL(`https://${bucket}.${region}.aliyuncs.com/${key}`);
    }
    if (kind==='aws-s3' || kind==='s3-compatible') return s3Location(profile).address(key);
    throw new CloudError('INVALID_PROFILE');
}
