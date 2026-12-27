/** Only receipt operations need text routing. The upload tool supplies its own file path. */
import { sharePath } from './source';
import { CloudError } from '../cloudStorage/errors';

export type FileAction = 'upload' | 'resign' | 'verify';
export interface Deliverable { readonly path:string; readonly sha256:string }
export type FileIntent =
    | { readonly action:'upload'; readonly path?:never; readonly output?:Deliverable }
    | { readonly action:'resign'|'verify'; readonly path?:string };

const target='(`[^`]+`|"[^"]+"|“[^”]+”|「[^」]+」|[\\p{L}\\p{M}\\p{N}._/+-]+)';
const sentence=(pattern:string)=>new RegExp(`^(?:${pattern.replace('@',target)})$`,'iu');
const refresh=/^(?:请|請)?(?:再发一次(?:上次的)?(?:公网路径|链接)|重新(?:签发|生成|发送)(?:上次的)?(?:公网路径|链接)|再發一次(?:上次的)?(?:公網路徑|連結)|重新(?:簽發|產生|發送)(?:上次的)?(?:公網路徑|連結)|(?:please )?(?:resend|renew) (?:the )?(?:last )?link|リンクを再発行して(?:ください)?|링크를 다시 보내\s*주세요|renvoyez le lien|link erneut senden)$/iu;
const verify=/^(?:核对(?:上次)?上传状态|核對(?:上次)?上傳狀態|check (?:the )?upload status|アップロード状況を確認して|업로드 상태 확인|vérifiez le téléversement|uploadstatus prüfen)$/iu;
const specific:readonly [Exclude<FileAction,'upload'>,RegExp][]=[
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

/** A user turn alone never starts an upload. Only a call to the built-in tool does. */
export function fileIntent(raw:string,output?:Deliverable):FileIntent {
    if (raw.length<=4096 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}？?]/u.test(raw)) {
        const text=raw.trim().replace(/[。！!.]$/u,'').trim();
        if (refresh.test(text)) return {action:'resign'};
        if (verify.test(text)) return {action:'verify'};
        for (const [action,pattern] of specific) {
            const match=pattern.exec(text);
            if (match) return {action,path:unquote(match[1])};
        }
    }
    return {action:'upload',output};
}
