/** @file Publish only fixed public guide URLs to live chat views, never credentials or workspace identity. */
import type { ResolvedAppLanguage } from '../types';
import { defaultRemoteRoute, remoteRouteURL, type RemoteRouteKey } from './routes';

/** The shared chat can switch languages locally without requesting an account status refresh. */
export interface OfficeGuideLinks {
  type: 'remoteOffice/guideLinks';
  links: Record<ResolvedAppLanguage, string>;
}

const languages = ['en', 'zh-cn', 'zh-tw', 'ja', 'ko', 'fr', 'de'] as const satisfies readonly ResolvedAppLanguage[];
let currentRoute: RemoteRouteKey | undefined;
const views = new Set<(message: OfficeGuideLinks) => void>();

/** Use the authenticated route for every language, or the same language default as the login selector. */
export function officeGuideLinks(route?: RemoteRouteKey): OfficeGuideLinks {
  const links = Object.fromEntries(languages.map(language => {
    const base = remoteRouteURL(route ?? defaultRemoteRoute(language));
    return [language, new URL(`/${language}/remote.html`, base).href];
  })) as OfficeGuideLinks['links'];
  return { type: 'remoteOffice/guideLinks', links };
}

/** Refresh the link in each mounted chat only when the public route changes. */
export function setOfficeGuideRoute(route?: RemoteRouteKey): void {
  if (currentRoute === route) return;
  currentRoute = route;
  const message = officeGuideLinks(route);
  for (const post of views) {
    try { post(message); } catch { /* A stale view cannot interrupt account operations. */ }
  }
}

/** Send the current public links after Webview ready and release the subscription when that view detaches. */
export function watchOfficeGuide(post: (message: OfficeGuideLinks) => void): () => void {
  post(officeGuideLinks(currentRoute));
  views.add(post);
  return () => { views.delete(post); };
}
