/** Small, synthetic file probes. Never load workspace content for a settings action. */
import { randomUUID } from 'node:crypto';
import type { FileExtension } from '../cloudStorage/types';
import { newFileObject } from './fileObject';

function pdf(nonce:string) {
    let text=`%PDF-1.4\n%${nonce}\n`;
    const entries=['0000000000 65535 f '];
    for (const object of ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << >> >>']) {
        const offset=text.length;
        text+=`${entries.length} 0 obj\n${object}\nendobj\n`;
        entries.push(`${String(offset).padStart(10,'0')} 00000 n `);
    }
    return Buffer.from(`${text}xref\n0 4\n${entries.join('\n')}\ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${text.length}\n%%EOF\n`);
}

function sample(ext:FileExtension,alternate:boolean):Buffer {
    const nonce=randomUUID();
    switch (ext) {
        case 'txt':return Buffer.from(`sample ${nonce}\n`);
        case 'md':return Buffer.from(`# Sample\n\n${nonce}\n`);
        case 'csv':return Buffer.from(`sample,id\r\n1,${nonce}\r\n`);
        case 'json':return Buffer.from(JSON.stringify({sample:nonce}));
        case 'pdf':return pdf(nonce);
        case 'gif': {
            const bytes=Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64');
            if (alternate) bytes[13]=255;
            return bytes;
        }
        case 'webp':return Buffer.from(alternate ? 'UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='
            : 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA','base64');
        case 'jpg':case 'jpeg':case 'png': {
            const image={width:1,height:1,data:Buffer.from(alternate ? [0,0,255,255] : [255,0,0,255])};
            if (ext==='png') return require('pngjs').PNG.sync.write(image);
            return (require('jpeg-js') as typeof import('jpeg-js')).encode(image).data;
        }
    }
}

/** Two distinct uploads target the same random key to test actual no-overwrite behavior. */
export function probePair(prefix:string,ext:FileExtension) {
    const first=sample(ext,false), other=sample(ext,true);
    const original=newFileObject(prefix,`probe.${ext}`,first);
    const second={...newFileObject(prefix,original.name,other),key:original.key};
    return {original,first,second,other};
}
