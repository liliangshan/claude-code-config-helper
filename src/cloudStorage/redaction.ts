/** @file Pure cloud-link filtering. No credentials, SDK or request bodies in module state. */
const HIDDEN = '[REDACTED]';
const PARAM = /^(?:x-(?:amz|oss|cos)-(?:signature|credential|security-token)|q-(?:ak|signature)|ossaccesskeyid|awsaccesskeyid|securitytoken|signature)$/i;
const FIELD = /^(?:x-(?:amz|oss|cos)-(?:signature|credential|security-token)|q-(?:ak|signature)|ossaccesskeyid|awsaccesskeyid|securitytoken|sessiontoken|accesskeyid|accesskeysecret|secretaccesskey)$/i;
const SIGNED = /(?:x-(?:amz|cos|oss)-(?:signature|credential|security-token|algorithm|signedheaders)|q-(?:ak|signature|sign-algorithm|sign-time|key-time)|ossaccesskeyid|awsaccesskeyid|securitytoken|sessiontoken|accesskeyid|accesskeysecret|secretaccesskey|[?&]signature)["']?\s*[=:]/i;
// Unsigned generated links are usable even without a query. Treat our UUID/hash
// object layout as sensitive without filtering ordinary user image links.
const OBJECT_PATH=/\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\/[a-f0-9]{64}\.(?:png|jpg|gif|webp)\b/i;
export type CloudSecrets = readonly string[];

/** Decode for detection only. Never rewrite harmless escapes, code samples, signed wire bytes or user URLs. */
function probe(text:string):string {
    for (let i=0;i<3 && /[%\\&]/.test(text);i++) {
        const next=text.replace(/\\u([0-9a-f]{4})|%([\da-f]{2})|\\([\\/"'])|&(?:amp|#38|#x26);/gi,
            (_all,unicode,hex,escaped)=>escaped || (unicode || hex ? String.fromCharCode(parseInt(unicode || hex,16)) : '&'));
        if (next===text) break;
        text=next;
    }
    return text;
}
export function cloudField(key:string):boolean { return FIELD.test(key); }

/** Only delay a final word that could still become a signed field. No delay for
 * ordinary text deltas; encoded tokens must not be classified until complete. */
const starts=['https:', 'http:', 'x-amz-', 'x-cos-', 'x-oss-', 'q-sign', 'q-ak', 'q-key-',
    'ossaccesskeyid', 'awsaccesskeyid', 'securitytoken', 'accesskeyid', 'secretaccesskey', 'sessiontoken', 'accesskeysecret'];
export function pendingCloudStart(word:string,secrets:CloudSecrets):boolean {
    if (/[%\\]/.test(word) || /https?:|x-(?:amz|cos|oss)-|q-(?:sign|ak|key-)/i.test(word)) return true;
    const suffix=word.toLowerCase();
    for (const prefix of starts) {
        if (suffix.includes(prefix)) return true;
        for (let i=1;i<prefix.length;i++) if (suffix.endsWith(prefix.slice(0,i))) return true;
    }
    // Allow a key or security token to be echoed independently of its URL. Track
    // only its first few characters; a match keeps the whole word pending.
    for (const secret of secrets) {
        const start=secret.slice(0,6);
        if (word.includes(start)) return true;
        for (let i=1;i<start.length;i++) if (word.endsWith(start.slice(0,i))) return true;
    }
    return false;
}
export function signedText(text:string, secrets:CloudSecrets=[]):boolean {
    const sensitive=(s:string)=>SIGNED.test(s) || (/https:\/\//i.test(s) && OBJECT_PATH.test(s))
        || secrets.some(value=>value.length>=6 && s.includes(value));
    if (sensitive(text)) return true;
    if (!/[%\\]/.test(text)) return false;
    const inspected=probe(text);
    return inspected!==text && sensitive(inspected);
}

/** Local image slots only. Keep an inspectable HTTPS object path, never a signed
 * query. Generated public addresses are still sensitive in prose and diagnostics. */
export function archivedAddress(value:string):string {
    if (!OBJECT_PATH.test(value) && !signedText(value)) return value;
    if (!/^https:\/\//i.test(value)) return HIDDEN;
    try {
        const url=new URL(value);
        if (url.username || url.password) return HIDDEN;
        const address=url.origin+url.pathname;
        if (SIGNED.test(probe(address))) return HIDDEN;
        // Only exempt a literal generated object path, not an embedded URL or
        // encoded signature. The storage adapters emit plain ASCII path segments.
        const object=OBJECT_PATH.exec(url.pathname);
        if (object) {
            if (!url.pathname.endsWith(object[0]) || !/^\/[\w./-]+$/.test(url.pathname)) return HIDDEN;
            return address;
        }
        if (url.search && !signedText(address)) return address;
    } catch { /* malformed or escaped links: never quote the parser error */ }
    return HIDDEN;
}

/** Extract only bearer components from signed image slots. Never put a whole URL or
 * a request body in the diagnostic secret list. Plain URLs do not activate filtering. */
export function imageSecrets(body:unknown):string[] {
    const result=new Set<string>();
    const inspect=(v:unknown)=>{
        if (typeof v!=='string' || !/^https:\/\//i.test(v) || !signedText(v)) return;
        try {
            const url=new URL(v);
            for (const [name,value] of url.searchParams) {
                if (!PARAM.test(name) || !value) continue;
                result.add(value);
                if (name.toLowerCase().endsWith('-credential')) result.add(value.split('/')[0]);
            }
        } catch { /* signedText still catches complete echoes */ }
    };
    const visit=(blocks:unknown, nested=false)=>{
        if (!Array.isArray(blocks)) return;
        for (const block of blocks) {
            if (block?.type==='image' && block.source?.type==='url') inspect(block.source.url);
            if (block?.type==='image_url') inspect(block.image_url?.url);
            if (block?.type==='input_image') inspect(block.image_url);
            if (!nested && block?.type==='tool_result') visit(block.content,true);
        }
    };
    const data=body as {messages?:unknown;input?:unknown}|null;
    for (const rows of [data?.messages,data?.input]) if (Array.isArray(rows)) for (const row of rows) visit(row?.content);
    return [...result].filter(s=>s.length>=6).sort((a,b)=>b.length-a.length);
}

/** Free prose, logs and receipts need no object name. If encoding makes a credential
 * boundary ambiguous, hide that entire field rather than publishing a truncated grant. */
export function redactCloudText(text:string,secrets:CloudSecrets=[]):string {
    if (!signedText(text,secrets)) return text;
    const clean=text.replace(/https?:\/\/[^\s"'<>`]+/gi,link=>signedText(link,secrets)?HIDDEN:link);
    return signedText(clean,secrets) ? HIDDEN : clean;
}
