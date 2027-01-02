import { matchBlockingRules, parseBlockingRules } from "@/lib/blocking";
import { readSiteTrackingConfigDirect } from "@/lib/edge/sites/settings-store";
import type { Env } from "@/lib/edge/types";
import {
  compileIngestPathRules,
  prepareIngestPath,
} from "@/lib/ingest-path-rules";
import { normalizeSiteDomain } from "@/lib/site-settings";

import { hostname, validPath } from "./protocol";

const excludedPath =
  /^\/(?:api\/(?:v1\/ai-requests(?:\/|$)|ingest(?:\/|$))|\.well-known\/(?:private|credentials)(?:\/|$)|(?:admin|private|account|_internal)(?:\/|$))/iu;

export async function aiRequestSitePolicy(
  env: Env,
  siteId: string,
  domain: string,
) {
  const config = env.SITE_SETTINGS_KV
    ? await readSiteTrackingConfigDirect(env, siteId)
    : null;
  const main = hostname(normalizeSiteDomain(domain));
  const candidates = new Set(
    [main, ...(config?.domainWhitelist ?? []).map(hostname)].filter(Boolean),
  );
  const rules = parseBlockingRules(config);
  const normalize = config?.ingestPathRules
    ? compileIngestPathRules(config.ingestPathRules)
    : (value: string) => value;
  const allowsHostname = (host: string) =>
    candidates.has(host) &&
    matchBlockingRules(rules, { hostname: host, originHostname: host }).fields
      .domains.decision === "allow";

  const visible = (value: string) =>
    !excludedPath.test(value) &&
    matchBlockingRules(rules, { pathname: value }).fields.paths.decision ===
      "allow";

  const allowed = (value: string) => validPath(value) && visible(value);

  // Decode only for policy decisions. A decoded structural delimiter or another
  // encoded octet has more than one plausible interpretation downstream.
  const allowsPath = (value: string) => {
    if (!allowed(value) || /(?:^|\/)\.{1,2}(?:\/|$)/u.test(value)) return false;
    if (!value.includes("%")) return visible(encodeURI(value));
    if (/%2f/iu.test(value)) return false;
    try {
      const decoded = decodeURIComponent(value);
      return (
        !/%[\da-f]{2}/iu.test(decoded) &&
        !/(?:^|\/)\.{1,2}(?:\/|$)/u.test(decoded) &&
        allowed(decoded) &&
        visible(encodeURI(decoded)) &&
        allowed(normalize(decoded))
      );
    } catch {
      return false;
    }
  };

  return {
    defaultHostname: candidates.size === 1 ? main : "",
    allowsHostname,
    preparePath: (path: string) =>
      prepareIngestPath(path, allowsPath, normalize),
  };
}
