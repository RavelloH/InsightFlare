import type { LinkPlugin } from "@insightflare/sdk-core/link-observations";
import {
  channels,
  host,
  one,
  path,
  slug,
  validLinkEvent,
} from "@insightflare/sdk-core/link-observations";

export type LinkSettings =
  | { paths: string[]; hosts: string[]; keys: string[] }
  | { channels: string[]; keys: string[] };

const list = (v: unknown, check: (v: unknown) => boolean) =>
  Array.isArray(v) &&
  v.length <= 32 &&
  new Set(v).size === v.length &&
  v.every(check);

export const defaultLinkSettings = (f: LinkPlugin): LinkSettings =>
  f === "internalLinks"
    ? { paths: [], hosts: [], keys: [] }
    : { channels: [...channels[f]], keys: [] };

export function validLinkSettings(
  f: LinkPlugin,
  v: unknown,
): v is LinkSettings {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const p = v as Record<string, unknown>;
  if (!list(p.keys, slug)) return false;
  return f === "internalLinks"
    ? Object.keys(p).length === 3 && list(p.hosts, host) && list(p.paths, path)
    : Object.keys(p).length === 2 &&
        list(p.channels, (x) => one(x, channels[f]));
}

export function permitsLinkEvent(
  f: LinkPlugin,
  config: LinkSettings | undefined,
  data: unknown,
) {
  if (!config || !data || typeof data !== "object" || Array.isArray(data))
    return false;
  const p = data as Record<string, unknown>;
  if (!validLinkEvent(f, p)) return false;
  const k = p.elementKey ?? p.contentKey;
  if (k !== undefined && !config.keys.includes(k as string)) return false;
  return "paths" in config
    ? config.paths.includes(p.path as string) &&
        (p.host === undefined || config.hosts.includes(p.host as string))
    : config.channels.includes(p.channel as string);
}
