/** What a visitor does on a page, and pages that do not exist. */
import {
  DAY_MS,
  duration,
  identifier,
  integer,
  label,
  localPath,
  matches,
  oneOf,
} from "./event-fields";
import type { SystemEventDefinition } from "./registry";

export const ELEMENT_CLICK = "#element_click";
export const ELEMENT_IMPRESSION = "#element_impression";
export const ENGAGEMENT_EVENT_NAME = "#engagement";
export const NOT_FOUND_EVENT_NAME = "#404";
export const NOT_FOUND_EVENT_ID = -102;

export type NotFoundDetection =
  /** The browser says that the page was sent with this status. */
  | "http_status"
  /** An element with data-insightflare-not-found. */
  | "marker"
  /** A path from the settings. */
  | "configured_path"
  /** reportNotFound(). */
  | "app";

const automatic = {
  kind: "observation",
  allowedSources: ["browser"],
  schemaVersion: 2,
  automatic: true,
} as const;

export const pageDefinitions = [
  {
    ...automatic,
    name: ELEMENT_CLICK,
    browserProducers: ["elementClick"],
    id: -104,
    fields: {
      name: "identifier",
      type: "fact",
      text: "pageText",
      group: "identifier",
    },
    validate: (p: Record<string, unknown>) =>
      matches(
        p,
        { type: oneOf(["button", "link", "other"]) },
        { name: identifier, text: label, group: identifier },
      ),
  },
  {
    ...automatic,
    name: ELEMENT_IMPRESSION,
    browserProducers: ["elementImpression"],
    id: -105,
    fields: { name: "identifier", group: "identifier", visibleRatio: "fact" },
    validate: (p: Record<string, unknown>) =>
      matches(
        p,
        { name: identifier, visibleRatio: integer(1, 100) },
        { group: identifier },
      ),
  },
  {
    ...automatic,
    name: ENGAGEMENT_EVENT_NAME,
    browserProducers: ["engagement"],
    id: -130,
    schemaVersion: 1,
    fields: {
      activeMs: "fact",
      visibleMs: "fact",
      idleMs: "fact",
      endReason: "fact",
      method: "fact",
    },
    validate: (p: Record<string, unknown>) =>
      matches(p, {
        activeMs: integer(1, DAY_MS),
        visibleMs: integer(1, DAY_MS),
        idleMs: duration,
        endReason: oneOf(["hidden", "route", "leave"]),
        method: oneOf(["activity_timeout"]),
      }) && p.idleMs === (p.visibleMs as number) - (p.activeMs as number),
  },
  {
    ...automatic,
    name: NOT_FOUND_EVENT_NAME,
    browserProducers: ["notFound"],
    id: NOT_FOUND_EVENT_ID,
    fields: { detection: "fact", requestedPath: "url" },
    validate: (p: Record<string, unknown>) =>
      matches(
        p,
        {
          detection: oneOf([
            "http_status",
            "marker",
            "configured_path",
            "app",
          ] satisfies NotFoundDetection[]),
        },
        { requestedPath: localPath },
      ),
  },
] as const satisfies readonly SystemEventDefinition[];
