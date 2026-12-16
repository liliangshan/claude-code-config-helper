/** @file Host-only image preparation diagnostics. Never project a provider, error object, path or link. */
import { CloudError, type CloudErrorCode } from './errors';
import type { StorageKind } from './types';
import type { PreparedImages } from './rewrite';
import type { ScannedImage } from './scan';

/** The producer counts work once, even when several requests share its result. */
export interface CloudDiagnostic {
    storageKind:StorageKind;
    stage:'url'|'inline'|'stop';
    imageCount:number;
    uniqueCount:number;
    created:number;
    hits:number;
    renewed:number;
    elapsedMs:number;
    requestBytes:number;
    reason?:CloudErrorCode;
}
export type DiagnosticSink=(summary:Readonly<CloudDiagnostic>)=>void;

/** No catch-all object spread or serialization of scopes, errors or request data. */
export class PreparationDiagnostics {
    private imageCount=0;
    private uniqueCount=0;
    private created=0;
    private hits=0;
    private renewed=0;
    private saved=true;
    constructor(private readonly storageKind:StorageKind,private readonly sink?:DiagnosticSink) {}
    scanned(images:readonly ScannedImage[]):void {
        this.imageCount=images.reduce((n,i)=>n+i.positions.length,0);
        this.uniqueCount=images.length;
    }
    hit():void {this.hits++;}
    verified(state:'exists'|'created',indexSaved:boolean):void {
        if (state==='created') this.created++;
        if (!indexSaved) this.saved=false;
    }
    renew():void {this.renewed++;}
    finish(elapsed:number,result?:PreparedImages,error?:unknown):void {
        if (!this.sink || result?.mode==='unchanged') return;
        const reason=result?.mode==='inline'?result.reason:!result
            ? error instanceof CloudError?error.code:'IMAGE_PREPARE_FAILED'
            : !this.saved?'INDEX_SAVE_FAILED':undefined;
        try {
            this.sink(Object.freeze({storageKind:this.storageKind,stage:result?.mode??'stop',
                imageCount:this.imageCount,uniqueCount:this.uniqueCount,created:this.created,hits:this.hits,renewed:this.renewed,
                elapsedMs:Math.max(0,Math.round(elapsed)),requestBytes:result?Buffer.byteLength(result.body.rawBody):0,reason}));
        } catch { /* An unavailable diagnostic sink cannot change delivery or retry policy. */ }
    }
}
