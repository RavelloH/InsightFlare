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
  string,
} from "./event-fields";
import { PAGE_TEXT_MAX_LENGTH } from "./privacy";
import type { SystemEventDefinition } from "./registry";

export const ELEMENT_CLICK = "#element_click";
export const ELEMENT_IMPRESSION = "#element_impression";
export const ENGAGEMENT_EVENT_NAME = "#engagement";
export const NOT_FOUND_EVENT_NAME = "#404";
export const NOT_FOUND_EVENT_ID = -102;

export const COPY = "#copy";
export const UI_INTERACTION = "#ui_interaction";
export const PRINT = "#print";
export const NETWORK_CHANGE = "#network_change";

export const UI_TYPES = [
  "accordion",
  "tab",
  "dialog",
  "dropdown",
  "other",
] as const;
export const UI_ACTIONS = [
  "open",
  "close",
  "expand",
  "collapse",
  "select",
] as const;

export type UiType = (typeof UI_TYPES)[number];
export type UiAction = (typeof UI_ACTIONS)[number];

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
  {
    ...automatic,
    name: UI_INTERACTION,
    browserProducers: ["uiInteraction"],
    id: -129,
    fields: {
      name: "identifier",
      type: "fact",
      action: "fact",
      text: "pageText",
    },
    validate: (p: Record<string, unknown>) =>
      matches(
        p,
        { type: oneOf(UI_TYPES), action: oneOf(UI_ACTIONS) },
        { name: identifier, text: label },
      ),
  },
  {
    ...automatic,
    name: COPY,
    browserProducers: ["clipboard"],
    id: -108,
    fields: {
      name: "identifier",
      type: "fact",
      text: "pageText",
      length: "fact",
    },
    validate: (p: Record<string, unknown>) =>
      matches(
        p,
        { type: oneOf(["code", "text"]), length: integer(1, 100_000_000) },
        { name: identifier, text: string(PAGE_TEXT_MAX_LENGTH) },
      ),
  },
  {
    ...automatic,
    name: PRINT,
    browserProducers: ["printTracking"],
    id: -125,
    fields: { name: "identifier" },
    validate: (p: Record<string, unknown>) =>
      matches(p, {}, { name: identifier }),
  },
  {
    ...automatic,
    name: NETWORK_CHANGE,
    browserProducers: ["networkConnectivity"],
    id: -126,
    fields: { offlineMs: "fact", effectiveType: "fact" },
    validate: (p: Record<string, unknown>) =>
      matches(
        p,
        { offlineMs: duration },
        { effectiveType: oneOf(["slow-2g", "2g", "3g", "4g"]) },
      ),
  },
] as const satisfies readonly SystemEventDefinition[];
