/** Match only the host's original, single user instruction. Not a search over chat history or tools. */
import { sharePath } from './source';
import { isDigest } from '../cloudStorage/config';
import { CloudError } from '../cloudStorage/errors';

export type FileAction = 'upload' | 'resign' | 'verify';
export interface Deliverable { readonly path:string; readonly sha256:string }
export interface FileIntent { readonly action:FileAction; readonly path?:string; readonly sha256?:string }

// Match entire imperative sentences, never a command embedded in a paragraph, quotation, question or code block.
// Quoting the file name itself is allowed, including spaces. Unquoted names are single tokens.
const target='(`[^`]+`|"[^"]+"|“[^”]+”|「[^」]+」|[\\p{L}\\p{M}\\p{N}._/+-]+)';
const sentence=(pattern:string)=>new RegExp(`^(?:${pattern.replace('@',target)})$`,'iu');
const upload=[
    sentence('(?:请|請|麻烦|麻煩)?(?:帮我|幫我)?(?:上传|上傳)\\s*(?:(?:文件|檔案)\\s+)?@\\s*(?:到公网|到公網|到云端|到雲端)'),
    sentence('(?:请|請|麻烦|麻煩)?(?:帮我|幫我)?(?:上传|上傳)\\s*(?:(?:文件|檔案)\\s+)?@'),
    sentence('(?:请|請)?(?:帮我|幫我)?(?:把|将|將)\\s*@\\s*(?:上传|上傳|传上去|傳上去)(?:到公网|到公網)?'),
    sentence('(?:请|請)?(?:生成|创建|建立|產生)\\s*@\\s*(?:并|並|然后|然後|后|後)(?:上传|上傳)'),
    sentence('(?:please )?(?:upload|(?:generate|create) and upload) (?:the file |file )?@(?: to (?:the )?cloud)?'),
    sentence('(?:generate|create) @ and upload it'),
    sentence('(?:ファイル)?\\s*@\\s*をアップロード(?:して(?:ください)?)?'),
    sentence('(?:파일 )?@(?:을|를)\\s*업로드(?:해\\s*주세요|해주세요|해줘|하세요)?'),
    sentence('(?:파일 )?@\\s+업로드(?:해\\s*주세요|해주세요|해줘|하세요)?'),
    sentence('(?:veuillez )?(?:téléverse[rz]?|envoye[rz]?|uploade[rz]?) (?:le fichier )?@(?: en ligne)?'),
    sentence('(?:bitte )?(?:die datei )?@ hochladen'),
    sentence('(?:lade|laden sie) (?:bitte )?(?:die datei )?@ hoch')
];

const refer=/^(?:(?:请|請)?(?:上传|上傳)(?:这个|這個|该|該|刚生成的|剛生成的|刚才的|剛才的)?(?:文件|檔案|报告|報告)|(?:请|請)?把(?:这|這|刚生成的|剛生成的)(?:份|个|個)?(?:文件|檔案|报告|報告)(?:传上去|傳上去|上传|上傳)|(?:please )?upload (?:it|this file|the (?:generated )?file|the report)|このファイルをアップロードして(?:ください)?|이 파일을 업로드해\s*주세요|téléversez ce fichier|lade diese datei hoch)$/iu;
const refresh=/^(?:请|請)?(?:再发一次(?:上次的)?(?:公网路径|链接)|重新(?:签发|生成|发送)(?:上次的)?(?:公网路径|链接)|再發一次(?:上次的)?(?:公網路徑|連結)|重新(?:簽發|產生|發送)(?:上次的)?(?:公網路徑|連結)|(?:please )?(?:resend|renew) (?:the )?(?:last )?link|リンクを再発行して(?:ください)?|링크를 다시 보내\s*주세요|renvoyez le lien|link erneut senden)$/iu;
const verify=/^(?:核对(?:上次)?上传状态|核對(?:上次)?上傳狀態|check (?:the )?upload status|アップロード状況を確認して|업로드 상태 확인|vérifiez le téléversement|uploadstatus prüfen)$/iu;
const specific:readonly [FileAction,RegExp][]=[
    ['resign',sentence('(?:重新签发|重新生成|重新發送|重新簽發|重发|重發)\\s*@\\s*(?:的)?(?:公网路径|公網路徑|链接|連結)')],
    ['resign',sentence('(?:renew|resend) (?:the )?link for @')],
    ['verify',sentence('(?:核对|核對)\\s*@\\s*(?:的)?(?:上传状态|上傳狀態)')],
    ['verify',sentence('check (?:the )?upload status of @')]
];
const unquote=(value:string)=>{
    const quoted=/^[`"“「]/.test(value);
    const path=quoted ? value.slice(1,-1) : value;
    if (/\.(?:md|pdf|txt|json|csv|png|jpe?g|webp|gif)\s*(?:和|及|与|與|或|还有|還有|以及|、|，|,|\band\b|\bor\b)/iu.test(path)) {
        throw new CloudError('FILE_AMBIGUOUS');
    }
    return sharePath(path);
};

/** Only a direct answer to a host-recorded clarification may omit the verb. */
export function fileAnswer(raw:string):string|undefined {
    if (typeof raw!=='string' || raw.length>1024 || /[\p{Cc}\p{Cf}？?]/u.test(raw)) return;
    const match=sentence('@').exec(raw.trim());
    return match ? unquote(match[1]) : undefined;
}

/** A missing path means clarify, not permission to accept whichever path the model chooses. */
export function fileIntent(raw:string,outputs:readonly Deliverable[]=[]):FileIntent|undefined {
    if (typeof raw!=='string' || raw.length>4096 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}？?]/u.test(raw)) return;
    const text=raw.trim().replace(/[。！!.]$/u,'').trim();
    if (refresh.test(text)) return {action:'resign'};
    if (verify.test(text)) return {action:'verify'};
    for (const [action,pattern] of specific) {
        const match=pattern.exec(text);
        if (match) return {action,path:unquote(match[1])};
    }
    const request=text.replace(/(?:，|并|並|,\s*)(?:给我公网链接|給我公網連結|把链接发到这里|把連結發到這裡|send me the link)$/iu,'');
    if (refer.test(request)) {
        if (outputs.length!==1 || !isDigest(outputs[0].sha256)) return {action:'upload'};
        return {action:'upload',path:sharePath(outputs[0].path),sha256:outputs[0].sha256};
    }
    for (const pattern of upload) {
        const match=pattern.exec(request);
        if (match) return {action:'upload',path:unquote(match[1])};
    }
    return;
}
