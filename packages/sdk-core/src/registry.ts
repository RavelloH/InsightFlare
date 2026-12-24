import { anchorUiDefinitions } from "./anchor-ui";
/**
 * System event registry — the single source of truth for event names with
 * product semantics. Pure TypeScript (no DOM, Worker or D1 dependency) so the
 * same table can ship in future server SDKs.
 *
 * Namespaces:
 * - ordinary names: user-defined events, per-site positive ids;
 * - "#name": standard observation events, reportable from the sources listed
 *   in the registry (browser and/or server); observations are not proof of a
 *   business fact;
 * - "@name": trusted business events, only from authorized server callers.
 *
 * Every system event has a fixed negative id that is never reused and is
 * seeded in `event_names` by a migration. The prefix alone never authorizes
 * anything: an unregistered "#"/"@" name is rejected on every new ingestion,
 * and the caller can never choose `source` or `systemId`. Historical ordinary
 * events whose names start with "#" or "@" keep their positive site ids and
 * ordinary meaning; they are never converted into system facts.
 */
import { isRevenueCurrency } from "./currencies";
import { elementDefinitions } from "./element-observations";
import {
  ENGAGEMENT_EVENT_ID,
  ENGAGEMENT_EVENT_NAME,
  engagementProperties,
} from "./engagement";
import {
  FILE_DOWNLOAD_ID,
  FILE_DOWNLOAD_NAME,
  fileDownloadProperties,
} from "./file-download";
import { FILE_SELECTION_EVENT } from "./file-selection";
import { FORM_COPY_EVENTS } from "./form-copy-observations";
import { LINK_EVENTS } from "./link-observations";
import type { MediaEventName } from "./media";
import {
  MEDIA_EVENT_IDS,
  MEDIA_FIELDS,
  mediaProperties,
  REMOTE_MEDIA,
} from "./media";
import { printNetworkDefinitions } from "./print-network";
import type { FieldPrivacy } from "./privacy";
import { cleanField } from "./privacy";
import { pwaDefinitions } from "./pwa";
import {
  SITE_SEARCH_EVENT_ID,
  SITE_SEARCH_EVENT_NAME,
  SITE_SEARCH_FIELDS,
  siteSearchProperties,
} from "./site-search";
import { isLosslessSafeIntegerToken } from "./strict-json";
import { WEBMCP_EVENT_ID, WEBMCP_EVENT_NAME, webMcpProperties } from "./webmcp";

export type EventNamespace = "custom" | "observation" | "business";
export type SystemEventKind = Exclude<EventNamespace, "custom">;
/** Source values persisted in Event M3, including legacy backfill. */
export const STORED_EVENT_SOURCES = [
  "browser",
  "server",
  "internal",
  "unknown",
] as const;
export type StoredEventSource = (typeof STORED_EVENT_SOURCES)[number];

export type SystemEventSource = "browser" | "server";
/** API key scope required to write an event of a namespace from a server. */
export type EventWriteScope = "events:write" | "events:system:write";

export type NumberTokenReader = (
  owner: object,
  key: string,
) => string | undefined;

export interface SystemEventDefinition {
  readonly name: string;
  /** Fixed negative id; never reused, seeded in event_names. */
  readonly id: number;
  readonly kind: SystemEventKind;
  readonly allowedSources: readonly SystemEventSource[];
  /** First-party browser producers; selection is not proof of collection. */
  /** Browser plugin identifiers, owned and checked by the config package. */
  readonly browserProducers?: readonly string[];
  readonly schemaVersion: number;
  /** How each field is cleaned; required for observations. */
  readonly fields?: Readonly<Record<string, FieldPrivacy | undefined>>;
  /** Found by the tracker itself: sent with the real page and visit, and its
   * fields are cleaned again on arrival. */
  readonly automatic?: true;
  /**
   * Business idempotency: the property holding the business key and the
   * immutable properties that make two facts the same business fact.
   */
  readonly business?: {
    readonly keyProperty: string;
    readonly fingerprint: readonly string[];
  };
  /** Validates the properties object of one event (original number tokens). */
  readonly validate: (
    properties: Record<string, unknown>,
    numberToken: NumberTokenReader,
  ) => boolean;
}

export const BUSINESS_ID_MAX_LENGTH = 128;

function businessId(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= BUSINESS_ID_MAX_LENGTH
  );
}

/** Values of the optional `kind` of a purchase; unclassified without it. */
export const PURCHASE_KINDS = ["one_time", "initial", "renewal"] as const;

/** Integer minor amount, validated on the original JSON token. */
function minorAmount(
  properties: Record<string, unknown>,
  numberToken: NumberTokenReader,
  positive: boolean,
): boolean {
  const amount = properties.amountMinor;
  const token = numberToken(properties, "amountMinor");
  return (
    typeof amount === "number" &&
    token !== undefined &&
    isLosslessSafeIntegerToken(token) &&
    (positive ? amount > 0 : amount >= 0)
  );
}

export const NOT_FOUND_EVENT_NAME = "#404";
export const NOT_FOUND_EVENT_ID = -102;

/** Canonical, absolute local path without query, fragment or encoded data. */
export function isObservationPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length <= 512 &&
    path === path.trim() &&
    /^\/(?:[A-Za-z0-9._~:-]+\/)*[A-Za-z0-9._~:-]*$/u.test(path) &&
    !path.split("/").some((part) => part === "." || part === "..")
  );
}

function notFoundProperties(properties: Record<string, unknown>): boolean {
  const { status, detection, requestedPath } = properties;
  if (
    !Object.keys(properties).every(
      (key) =>
        key === "status" || key === "detection" || key === "requestedPath",
    )
  )
    return false;
  return (
    Object.prototype.hasOwnProperty.call(properties, "status") &&
    status === 404 &&
    Object.prototype.hasOwnProperty.call(properties, "detection") &&
    (detection === "http_status" ||
      detection === "router" ||
      detection === "marker" ||
      detection === "configured_path") &&
    (!Object.prototype.hasOwnProperty.call(properties, "requestedPath") ||
      ((detection === "router" || detection === "marker") &&
        isObservationPath(requestedPath) &&
        requestedPath.length <= 500))
  );
}

export const OUTBOUND_EVENT_NAME = "#outbound_click";
export const OUTBOUND_EVENT_ID = -100;

function outboundProperties(properties: Record<string, unknown>): boolean {
  const { url, domain } = properties;
  if (
    typeof url !== "string" ||
    typeof domain !== "string" ||
    url.trim() !== url ||
    url.length > 2048 ||
    domain.length > 253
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

const MEDIA_EVENTS = (Object.keys(MEDIA_EVENT_IDS) as MediaEventName[]).map(
  (name) =>
    ({
      name,
      id: MEDIA_EVENT_IDS[name],
      browserProducers: ["htmlMedia", ...REMOTE_MEDIA],
      kind: "observation",
      allowedSources: ["browser"],
      schemaVersion: 1,
      fields: MEDIA_FIELDS,
      validate: (properties: Record<string, unknown>) =>
        mediaProperties(name, properties),
    }) as const,
);

export const SYSTEM_EVENTS = [
  ...MEDIA_EVENTS,
  ...pwaDefinitions,
  ...printNetworkDefinitions,
  {
    name: ENGAGEMENT_EVENT_NAME,
    browserProducers: ["engagement"],
    id: ENGAGEMENT_EVENT_ID,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    fields: {
      activeMs: "fact",
      visibleMs: "fact",
      idleMs: "fact",
      endReason: "fact",
      method: "fact",
    },
    validate: engagementProperties,
  },
  {
    name: WEBMCP_EVENT_NAME,
    browserProducers: ["webMcp"],
    id: WEBMCP_EVENT_ID,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    fields: {
      toolKey: "identifier",
      outcome: "fact",
      durationMs: "fact",
      errorCode: "fact",
      invocation: "fact",
    },
    validate: webMcpProperties,
  },
  {
    name: SITE_SEARCH_EVENT_NAME,
    browserProducers: ["siteSearch"],
    id: SITE_SEARCH_EVENT_ID,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 2,
    fields: SITE_SEARCH_FIELDS,
    automatic: true,
    validate: siteSearchProperties,
  },
  {
    name: OUTBOUND_EVENT_NAME,
    browserProducers: ["outbound"],
    id: OUTBOUND_EVENT_ID,
    kind: "observation",
    allowedSources: ["browser", "server"],
    schemaVersion: 1,
    fields: {
      url: "url",
      domain: "url",
    },
    validate: outboundProperties,
  },
  {
    name: FILE_DOWNLOAD_NAME,
    browserProducers: ["fileDownloads"],
    id: FILE_DOWNLOAD_ID,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    fields: {
      host: "url",
      path: "url",
      extension: "fact",
      fileKey: "identifier",
      method: "fact",
      external: "fact",
    },
    validate: fileDownloadProperties,
  },
  {
    name: NOT_FOUND_EVENT_NAME,
    browserProducers: ["notFound"],
    id: NOT_FOUND_EVENT_ID,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    fields: {
      status: "fact",
      detection: "fact",
      requestedPath: "url",
    },
    validate: notFoundProperties,
  },
  ...elementDefinitions,
  ...LINK_EVENTS,
  ...anchorUiDefinitions,
  ...FORM_COPY_EVENTS,
  FILE_SELECTION_EVENT,
  {
    name: "@purchase",
    id: -1,
    kind: "business",
    allowedSources: ["server"],
    schemaVersion: 1,
    business: {
      keyProperty: "orderId",
      fingerprint: ["orderId", "amountMinor", "currency"],
    },
    validate: (properties, numberToken) =>
      minorAmount(properties, numberToken, false) &&
      isRevenueCurrency(properties.currency) &&
      businessId(properties.orderId) &&
      (properties.kind === undefined ||
        (PURCHASE_KINDS as readonly unknown[]).includes(properties.kind)),
  },
  {
    name: "@refund",
    id: -2,
    kind: "business",
    allowedSources: ["server"],
    schemaVersion: 1,
    business: {
      keyProperty: "refundId",
      fingerprint: ["refundId", "orderId", "amountMinor", "currency"],
    },
    validate: (properties, numberToken) =>
      minorAmount(properties, numberToken, true) &&
      isRevenueCurrency(properties.currency) &&
      businessId(properties.orderId) &&
      businessId(properties.refundId),
  },
] as const satisfies readonly SystemEventDefinition[];

export type SystemEventName = (typeof SYSTEM_EVENTS)[number]["name"];

export class SystemEventRegistry {
  private readonly byName = new Map<string, SystemEventDefinition>();
  private readonly byId = new Map<number, SystemEventDefinition>();

  constructor(readonly definitions: readonly SystemEventDefinition[]) {
    for (const definition of definitions) {
      const prefix = definition.kind === "business" ? "@" : "#";
      if (
        !definition.name.startsWith(prefix) ||
        definition.name.length < 2 ||
        definition.name.length > 120 ||
        !Number.isSafeInteger(definition.id) ||
        definition.id >= 0 ||
        !definition.allowedSources.length ||
        // Fields nobody classified must not be collected.
        (definition.kind === "observation" && !definition.fields) ||
        (definition.kind === "business" &&
          definition.allowedSources.some((source) => source !== "server")) ||
        this.byName.has(definition.name) ||
        this.byId.has(definition.id)
      )
        throw new Error(`invalid_system_event_definition:${definition.name}`);
      this.byName.set(definition.name, definition);
      this.byId.set(definition.id, definition);
    }
  }

  get(name: string): SystemEventDefinition | null {
    return this.byName.get(name) ?? null;
  }

  byIdentity(id: number): SystemEventDefinition | null {
    return this.byId.get(id) ?? null;
  }
}

export const systemEventRegistry = new SystemEventRegistry(SYSTEM_EVENTS);

/** Clean every field of an automatic event by its class. A field that is not
 * declared or not acceptable is left out; without a required one there is no
 * event. */
export function cleanSystemEvent(
  definition: SystemEventDefinition,
  properties: Record<string, unknown>,
): Record<string, unknown> | null {
  const cleaned: Record<string, unknown> = {};
  for (const [key, privacy] of Object.entries(definition.fields ?? {})) {
    const value = privacy && cleanField(privacy, properties[key]);
    if (value !== undefined) cleaned[key] = value;
  }
  return definition.validate(cleaned, () => undefined) ? cleaned : null;
}

/** Namespace implied by the name prefix (authorization uses the registry). */
export function eventNamespace(name: string): EventNamespace {
  if (name.startsWith("@")) return "business";
  if (name.startsWith("#")) return "observation";
  return "custom";
}

/** "#" and "@" names are reserved: only registered system events may use them. */
export function isReservedEventName(name: string): boolean {
  return eventNamespace(name) !== "custom";
}

/** Scope a server caller needs for one event of this namespace. */
export function writeScopeFor(namespace: EventNamespace): EventWriteScope {
  return namespace === "business" ? "events:system:write" : "events:write";
}

/** Namespace of a stored event identity (positive ids are always ordinary). */
export function namespaceOfEventId(
  eventNameId: number,
  registry: SystemEventRegistry = systemEventRegistry,
): EventNamespace | null {
  if (eventNameId >= 0) return "custom";
  return registry.byIdentity(eventNameId)?.kind ?? null;
}

export type EventNameResolution =
  | {
      ok: true;
      systemId: number | null;
      definition: SystemEventDefinition | null;
    }
  | {
      ok: false;
      error: "reserved_event_name" | "system_event_source_forbidden";
    };

/**
 * Resolve a new event name for a trusted entry point. The entry point, not the
 * caller, decides `source`; scope checks happen separately (writeScopeFor).
 */
export function resolveEventName(
  name: string,
  source: SystemEventSource,
  registry: SystemEventRegistry = systemEventRegistry,
): EventNameResolution {
  if (!isReservedEventName(name))
    return { ok: true, systemId: null, definition: null };
  const definition = registry.get(name);
  if (!definition) return { ok: false, error: "reserved_event_name" };
  if (!definition.allowedSources.includes(source))
    return { ok: false, error: "system_event_source_forbidden" };
  return { ok: true, systemId: definition.id, definition };
}

/** Business identity of a system fact, used for business-level idempotency. */
export function businessKey(
  systemId: number | null,
  properties: Record<string, unknown>,
  registry: SystemEventRegistry = systemEventRegistry,
): string | null {
  const business =
    systemId === null ? undefined : registry.byIdentity(systemId)?.business;
  if (!business) return null;
  const key = properties[business.keyProperty];
  return typeof key === "string" ? key : null;
}

/**
 * Immutable business attributes: two system facts with the same business key
 * are the same business fact only if all of these match. Time, identity and
 * optional extensions are not part of business equivalence.
 */
export function businessFingerprint(
  systemId: number | null,
  properties: Record<string, unknown>,
  registry: SystemEventRegistry = systemEventRegistry,
): string | null {
  const business =
    systemId === null ? undefined : registry.byIdentity(systemId)?.business;
  if (!business) return null;
  return JSON.stringify(business.fingerprint.map((key) => properties[key]));
}

/** JSON path of the business key, for D1 lookups (`$.orderId`). */
export function businessKeyPath(
  systemId: number,
  registry: SystemEventRegistry = systemEventRegistry,
): string | null {
  const business = registry.byIdentity(systemId)?.business;
  return business ? `$.${business.keyProperty}` : null;
}

/** Public descriptor of a system event, e.g. for catalogs and SDKs. */
export interface SystemEventDescriptor {
  name: string;
  id: number;
  kind: SystemEventKind;
  allowedSources: SystemEventSource[];
  schemaVersion: number;
  writeScope: EventWriteScope;
}

export function describeSystemEvents(
  registry: SystemEventRegistry = systemEventRegistry,
): SystemEventDescriptor[] {
  return registry.definitions.map((definition) => ({
    name: definition.name,
    id: definition.id,
    kind: definition.kind,
    allowedSources: [...definition.allowedSources],
    schemaVersion: definition.schemaVersion,
    writeScope: writeScopeFor(definition.kind),
  }));
}
