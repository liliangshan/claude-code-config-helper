/** @file Host-owned remote-office routes; login UI exchanges route keys, never editable service URLs. */
export type RemoteRouteKey = "cn" | "global";

/** Fixed shared-service entry points; account and machine credentials remain scoped to the selected base. */
const routeURLs: Record<RemoteRouteKey, string> = {
  cn: "https://work.hlwidc.com/workspace/",
  global: "https://www.zhineng.dev/workspace/",
};

/** Localized route selector copy without publishing URL input fields. */
export interface RemoteRouteLabels {
  title: string;
  cn: string;
  global: string;
}

const labels: Record<string, RemoteRouteLabels> = {
  "zh-cn": { title: "访问线路", cn: "中国大陆", global: "非中国大陆" },
  "zh-tw": { title: "存取線路", cn: "中國大陸", global: "非中國大陸" },
  en: { title: "Connection route", cn: "Mainland China", global: "Outside mainland China" },
  ja: { title: "接続経路", cn: "中国本土", global: "中国本土以外" },
  ko: { title: "접속 경로", cn: "중국 본토", global: "중국 본토 외 지역" },
  fr: { title: "Route de connexion", cn: "Chine continentale", global: "Hors de Chine continentale" },
  de: { title: "Verbindungsroute", cn: "Festlandchina", global: "Außerhalb Festlandchinas" },
};

/** Select by resolved UI language for a new login, never by IP or an old editable URL preference. */
export function defaultRemoteRoute(language: string): RemoteRouteKey {
  const tag = language.toLowerCase().replace(/_/g, "-");
  return tag === "zh-cn" || tag === "zh-sg" || tag === "zh-hans" || tag.startsWith("zh-hans-") ? "cn" : "global";
}

/** Resolve only explicit allowlisted route identifiers before any credential-bearing request. */
export function remoteRouteURL(route: string): string {
  if (route !== "cn" && route !== "global") throw new Error("INVALID_REMOTE_ROUTE");
  return routeURLs[route];
}

/** Preserve a known original route when unresolved receipts require signing back into the same service scope. */
export function remoteRouteForURL(base: string | undefined): RemoteRouteKey | undefined {
  return (Object.keys(routeURLs) as RemoteRouteKey[]).find(key => routeURLs[key] === base);
}

/** Return complete seven-language selector labels with English fallback. */
export function remoteRouteLabels(language: string): RemoteRouteLabels {
  return labels[language] || labels.en;
}
