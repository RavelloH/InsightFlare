/** Links and buttons that lead somewhere. A click shows intent, never that the
 * visitor arrived, wrote a message or finished a download. */
import {
  hostname,
  identifier,
  label,
  localPath,
  matches,
  oneOf,
  string,
} from "./event-fields";
import type { SystemEventDefinition } from "./registry";

export const OUTBOUND_EVENT_NAME = "#outbound_click";
export const OUTBOUND_EVENT_ID = -100;
export const FILE_DOWNLOAD_NAME = "#file_download";
export const INTERNAL_CLICK = "#internal_click";
export const CONTACT_CLICK = "#contact_click";
export const SHARE = "#share";
export const ANCHOR_NAVIGATION = "#anchor_navigation";

export const CONTACT_CHANNELS = [
  "email",
  "phone",
  "sms",
  "whatsapp",
  "telegram",
  "other",
] as const;

export const SHARE_CHANNELS = [
  "native",
  "copy_link",
  "facebook",
  "x",
  "linkedin",
  "whatsapp",
  "telegram",
  "other",
] as const;

export const SHARE_RESULTS = ["completed", "cancelled", "failed"] as const;

export type ShareResult = (typeof SHARE_RESULTS)[number];

/** Servers can send this one too, and may add fields of their own. */
function outboundProperties(properties: Record<string, unknown>): boolean {
  const { url, domain, text } = properties;
  if (
    typeof url !== "string" ||
    typeof domain !== "string" ||
    url.trim() !== url ||
    url.length > 2048 ||
    domain.length > 253 ||
    (text !== undefined && !string(200)(text))
  )
    return false;
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username &&
      !parsed.password &&
      parsed.hostname === domain
    );
  } catch {
    return false;
  }
}

const automatic = {
  kind: "observation",
  allowedSources: ["browser"],
  schemaVersion: 2,
  automatic: true,
} as const;

export const linkDefinitions = [
  {
    ...automatic,
    name: OUTBOUND_EVENT_NAME,
    id: OUTBOUND_EVENT_ID,
    allowedSources: ["browser", "server"],
    browserProducers: ["outbound"],
    fields: { url: "url", domain: "url", text: "pageText" },
    validate: outboundProperties,
  },
  {
    ...automatic,
    name: FILE_DOWNLOAD_NAME,
    id: -103,
    browserProducers: ["fileDownloads"],
    fields: {
      path: "url",
      host: "url",
      extension: "fact",
      name: "identifier",
    },
    // A file made by the page itself has a name only.
    validate: (p: Record<string, unknown>) =>
      p.path === undefined
        ? matches(p, { name: identifier })
        : matches(
            p,
            { path: localPath, host: hostname },
            {
              extension: (value) =>
                typeof value === "string" && /^[a-z0-9]{1,12}$/.test(value),
              name: identifier,
            },
          ),
  },
  {
    ...automatic,
    name: INTERNAL_CLICK,
    id: -121,
    browserProducers: ["internalLinks"],
    fields: { path: "url", host: "url", target: "fact", text: "pageText" },
    validate: (p: Record<string, unknown>) =>
      matches(
        p,
        { path: localPath, target: oneOf(["same_tab", "new_tab", "other"]) },
        { host: hostname, text: label },
      ),
  },
  {
    ...automatic,
    name: CONTACT_CLICK,
    id: -122,
    browserProducers: ["contactLinks"],
    fields: { channel: "fact", name: "identifier" },
    validate: (p: Record<string, unknown>) =>
      matches(p, { channel: oneOf(CONTACT_CHANNELS) }, { name: identifier }),
  },
  {
    ...automatic,
    name: SHARE,
    id: -123,
    browserProducers: ["shareTracking"],
    fields: { channel: "fact", action: "fact", path: "url" },
    validate: (p: Record<string, unknown>) =>
      matches(
        p,
        {
          channel: oneOf(SHARE_CHANNELS),
          action: oneOf(["intent", ...SHARE_RESULTS]),
        },
        { path: localPath },
      ),
  },
  {
    ...automatic,
    name: ANCHOR_NAVIGATION,
    id: -128,
    browserProducers: ["anchorNavigation"],
    fields: { anchor: "identifier", text: "pageText" },
    validate: (p: Record<string, unknown>) =>
      matches(p, { anchor: identifier }, { text: label }),
  },
] as const satisfies readonly SystemEventDefinition[];
