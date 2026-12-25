/** Playback of videos and audio on a page. */
import {
  duration,
  identifier,
  integer,
  matches,
  oneOf,
  string,
} from "./event-fields";
import { PAGE_TEXT_MAX_LENGTH } from "./privacy";
import type { SystemEventDefinition } from "./registry";

export const MEDIA_START = "#media_start";
export const MEDIA_END = "#media_end";
export const MEDIA_ERROR = "#media_error";

export const MEDIA_TYPES = ["video", "audio"] as const;
export type MediaType = (typeof MEDIA_TYPES)[number];

export const MEDIA_ERRORS = [
  "aborted",
  "network",
  "decode",
  "unsupported",
  /** Removed, or never there. */
  "unavailable",
  /** Not allowed on this page, or only with a password. */
  "blocked",
  "unknown",
] as const;
export type MediaError = (typeof MEDIA_ERRORS)[number];

/** They look generated, but are public: part of the player's address. */
const VIDEO_IDS: Record<string, RegExp | undefined> = {
  youtube: /^[\w-]{11}$/,
  vimeo: /^\d{1,12}$/,
};

const automatic = {
  kind: "observation",
  allowedSources: ["browser"],
  schemaVersion: 2,
  automatic: true,
} as const;

const media = {
  ...automatic,
  browserProducers: ["htmlMedia", "youtube", "vimeo"],
} as const;

const fields = {
  provider: "fact",
  type: "fact",
  name: "identifier",
  src: "url",
  videoId: "fact",
  title: "pageText",
  durationMs: "fact",
} as const;

type Checks = Parameters<typeof matches>[1];

const valid = (
  p: Record<string, unknown>,
  required?: Checks,
  optional?: Checks,
) =>
  matches(
    p,
    {
      provider: oneOf(["html5", "youtube", "vimeo"]),
      type: oneOf(p.provider === "html5" ? MEDIA_TYPES : ["video"]),
      ...required,
    },
    {
      name: identifier,
      title: string(PAGE_TEXT_MAX_LENGTH),
      durationMs: duration,
      ...(p.provider === "html5"
        ? { src: string(500) }
        : {
            videoId: (id) =>
              typeof id === "string" &&
              !!VIDEO_IDS[p.provider as string]?.test(id),
          }),
      ...optional,
    },
  );

/** Previews recorded these. Their IDs stay taken, but nothing new comes in. */
const retired = {
  ...automatic,
  browserProducers: [],
  fields: {},
  validate: () => false,
} as const;

export const mediaDefinitions = [
  {
    ...media,
    name: MEDIA_START,
    id: -110,
    fields,
    validate: (p: Record<string, unknown>) => valid(p),
  },
  { ...retired, name: "#media_pause", id: -111 },
  { ...retired, name: "#media_progress", id: -112 },
  {
    ...media,
    name: MEDIA_END,
    id: -113,
    fields: {
      ...fields,
      playedMs: "fact",
      watchedPercent: "fact",
      completed: "fact",
    },
    validate: (p: Record<string, unknown>) =>
      valid(
        p,
        { playedMs: duration, completed: oneOf([true, false]) },
        { watchedPercent: integer(0, 100) },
      ),
  },
  {
    ...media,
    name: MEDIA_ERROR,
    id: -114,
    fields: { ...fields, error: "fact" },
    validate: (p: Record<string, unknown>) =>
      valid(p, { error: oneOf(MEDIA_ERRORS) }),
  },
] as const satisfies readonly SystemEventDefinition[];
