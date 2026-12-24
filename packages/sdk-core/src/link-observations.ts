/** Closed observation schemas, never evidence of navigation, delivery or receipt. */
import type { SystemEventDefinition } from "./registry";

export const LINK_PLUGINS = [
  "internalLinks",
  "contactLinks",
  "shareTracking",
] as const;

export type LinkPlugin = (typeof LINK_PLUGINS)[number];

export const channels = {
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

export const slug = (v: unknown): v is string =>
  typeof v === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(v);

export const host = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]{2,63}$/.test(v);

export const path = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 256 &&
  /^\/[a-zA-Z0-9_.~/-]*$/.test(v) &&
  !v.includes("//") &&
  !v.split("/").some((s) => s === "." || s === "..");

export const one = (v: unknown, values: string[]) =>
  typeof v === "string" && values.includes(v);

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

const linkFields = {
  internalLinks: {
    path: "url",
    host: "url",
    elementKey: "identifier",
    method: "fact",
    target: "fact",
  },
  contactLinks: { channel: "fact", elementKey: "identifier", method: "fact" },
  shareTracking: {
    channel: "fact",
    contentKey: "identifier",
    method: "fact",
    action: "fact",
  },
} as const satisfies Record<LinkPlugin, SystemEventDefinition["fields"]>;

export const LINK_EVENTS: SystemEventDefinition[] = LINK_PLUGINS.map(
  (f, i) => ({
    name: names[i],
    browserProducers: [f],
    id: -121 - i,
    kind: "observation",
    schemaVersion: 1,
    allowedSources: ["browser"],
    fields: linkFields[f],
    validate: (p) => validLinkEvent(f, p),
  }),
);
