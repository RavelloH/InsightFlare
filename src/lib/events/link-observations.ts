/** Closed observation schemas, never evidence of navigation, delivery or receipt. */
import type { SystemEventDefinition } from "./registry";
export const LINK_PLUGINS = [
  "internalLinks",
  "contactLinks",
  "shareTracking",
] as const;
export type LinkPlugin = (typeof LINK_PLUGINS)[number];
export type LinkSettings =
  | { paths: string[]; hosts: string[]; keys: string[] }
  | { channels: string[]; keys: string[] };
const channels = {
  contactLinks: ["email", "phone", "sms", "whatsapp", "telegram", "other"],
  shareTracking: [
    "native",
    "copy_link",
    "facebook",
    "x",
    "linkedin",
    "whatsapp",
    "telegram",
    "other",
  ],
};
const slug = (v: unknown): v is string =>
  typeof v === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(v);
const host = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]{2,63}$/.test(v);
const path = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 256 &&
  /^\/[a-zA-Z0-9_.~/-]*$/.test(v) &&
  !v.includes("//") &&
  !v.split("/").some((s) => s === "." || s === "..");
const one = (v: unknown, values: string[]) =>
  typeof v === "string" && values.includes(v);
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
const names = ["#internal_click", "#contact_click", "#share"] as const;
export function linkFeatureFor(name: unknown) {
  const i = names.indexOf(name as (typeof names)[number]);
  return i < 0 ? undefined : LINK_PLUGINS[i];
}
export function validLinkEvent(f: LinkPlugin, p: Record<string, unknown>) {
  const only = (keys: string[]) =>
    Object.keys(p).every((k) => keys.includes(k));
  if (f === "internalLinks")
    return (
      only(["path", "host", "elementKey", "method", "target"]) &&
      path(p.path) &&
      (p.host === undefined || host(p.host)) &&
      (p.elementKey === undefined || slug(p.elementKey)) &&
      one(p.method, ["link", "keyboard"]) &&
      one(p.target, ["same_tab", "new_tab", "other"])
    );
  if (f === "contactLinks")
    return (
      only(["channel", "elementKey", "method"]) &&
      one(p.channel, channels[f]) &&
      (p.elementKey === undefined || slug(p.elementKey)) &&
      one(p.method, ["link", "app"])
    );
  return (
    only(["channel", "contentKey", "method", "action"]) &&
    one(p.channel, channels[f]) &&
    (p.contentKey === undefined || slug(p.contentKey)) &&
    (p.method === "marked_link"
      ? p.action === "intent"
      : p.method === "app" &&
        one(p.action, ["intent", "completed", "cancelled", "failed"]))
  );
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
export const LINK_EVENTS: SystemEventDefinition[] = LINK_PLUGINS.map(
  (f, i) => ({
    name: names[i],
    browserProducers: [f],
    id: -121 - i,
    kind: "observation",
    schemaVersion: 1,
    allowedSources: ["browser"],
    validate: (p) => validLinkEvent(f, p),
  }),
);
