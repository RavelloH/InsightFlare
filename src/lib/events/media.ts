/** Shared player event contracts; no SDK or provider implementation is imported. */
export const MEDIA_EVENT_IDS = {
  "#media_start": -110,
  "#media_pause": -111,
  "#media_progress": -112,
  "#media_end": -113,
  "#media_error": -114,
} as const;
export type MediaEventName = keyof typeof MEDIA_EVENT_IDS;
export type MediaType = "audio" | "video";
export type RemoteMediaProvider = "youtube" | "vimeo";
export const REMOTE_MEDIA = ["youtube", "vimeo"] as const;
export type Milestone = 25 | 50 | 75 | 100;
export type MediaErrorCode =
  "aborted" | "network" | "decode" | "unsupported" | "provider" | "unknown";
export const MEDIA_WITHHELD_PATH = "/__insightflare_path_withheld__";

export interface HtmlMediaConfig {
  mediaKeys: string[];
  mediaTypes: MediaType[];
  milestones: Milestone[];
  reportPause: boolean;
}
const timing = (x: unknown): x is number =>
  Number.isSafeInteger(x) && (x as number) >= 0 && (x as number) <= 86_400_000;
const owns = (o: object, key: string) =>
  Object.prototype.hasOwnProperty.call(o, key);
const mediaKey = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 64 &&
  /^[a-zA-Z][a-zA-Z0-9_-]*$/u.test(v) &&
  !/\s/u.test(v) &&
  v !== "constructor" &&
  v !== "prototype";
const mediaType = (v: unknown): v is MediaType =>
  v === "audio" || v === "video";
const milestone = (v: unknown): v is Milestone =>
  v === 25 || v === 50 || v === 75 || v === 100;
const boundedSet = (
  x: unknown,
  min: number,
  max: number,
  accept: (value: unknown) => boolean,
) =>
  Array.isArray(x) &&
  x.length >= min &&
  x.length <= max &&
  Array.from(x).every(accept) &&
  new Set(x).size === x.length;

export function isHtmlMediaConfig(input: unknown): input is HtmlMediaConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const c = input as Partial<HtmlMediaConfig>;
  return (
    Object.keys(c).length === 4 &&
    ["mediaKeys", "mediaTypes", "milestones", "reportPause"].every((k) =>
      owns(c, k),
    ) &&
    boundedSet(c.mediaKeys, 1, 32, mediaKey) &&
    boundedSet(c.mediaTypes, 1, 2, mediaType) &&
    boundedSet(c.milestones, 0, 4, milestone) &&
    typeof c.reportPause === "boolean"
  );
}

export const isRemoteMediaConfig = (input: unknown): input is HtmlMediaConfig =>
  isHtmlMediaConfig(input) &&
  input.mediaTypes.length === 1 &&
  input.mediaTypes[0] === "video";

export function acceptsRemoteMedia(
  configs: Partial<Record<RemoteMediaProvider, HtmlMediaConfig | false>>,
  name: MediaEventName,
  p: unknown,
): boolean {
  if (!p || typeof p !== "object" || Array.isArray(p)) return false;
  const {
    provider,
    mediaType,
    mediaKey: key,
    milestone: step,
  } = p as Record<string, unknown>;
  const c =
    provider === "youtube" || provider === "vimeo"
      ? configs[provider]
      : undefined;
  return (
    !!c &&
    mediaType === "video" &&
    mediaKey(key) &&
    c.mediaKeys.includes(key) &&
    (name !== "#media_pause" || c.reportPause) &&
    (name !== "#media_progress" ||
      (milestone(step) && c.milestones.includes(step)))
  );
}

export function isMediaEventName(name: unknown): name is MediaEventName {
  return typeof name === "string" && owns(MEDIA_EVENT_IDS, name);
}

const fields = [
  "provider",
  "mediaType",
  "mediaKey",
  "durationMs",
  "positionMs",
];
export function mediaProperties(
  name: MediaEventName,
  p: Record<string, unknown>,
): boolean {
  const extras =
    name === "#media_start"
      ? ["autoplay"]
      : name === "#media_progress"
        ? ["milestone", "playedMs"]
        : name === "#media_error"
          ? ["errorCode"]
          : ["playedMs"];
  if (
    !Object.keys(p).every((k) => fields.includes(k) || extras.includes(k)) ||
    !fields.slice(0, 3).every((k) => owns(p, k)) ||
    !mediaType(p.mediaType) ||
    !mediaKey(p.mediaKey) ||
    !["html5", "youtube", "vimeo"].some((value) => value === p.provider) ||
    (p.provider !== "html5" && p.mediaType !== "video") ||
    ["durationMs", "positionMs", "playedMs"].some(
      (k) => owns(p, k) && !timing(p[k]),
    ) ||
    (timing(p.durationMs) &&
      timing(p.positionMs) &&
      p.positionMs > p.durationMs)
  )
    return false;
  if (name === "#media_start")
    return !owns(p, "autoplay") || typeof p.autoplay === "boolean";
  if (name === "#media_progress")
    return (
      owns(p, "milestone") &&
      milestone(p.milestone) &&
      timing(p.durationMs) &&
      p.durationMs > 0 &&
      timing(p.positionMs) &&
      p.positionMs * 100 >= p.durationMs * p.milestone
    );
  if (name === "#media_error")
    return (
      owns(p, "errorCode") &&
      [
        "aborted",
        "network",
        "decode",
        "unsupported",
        "provider",
        "unknown",
      ].some((code) => code === p.errorCode)
    );
  return true;
}

export function acceptsHtmlMedia(
  cfg: HtmlMediaConfig | false | undefined,
  name: MediaEventName,
  p: unknown,
): boolean {
  if (!cfg || !p || typeof p !== "object" || Array.isArray(p)) return false;
  const props = p as Record<string, unknown>;
  return (
    props.provider === "html5" &&
    mediaType(props.mediaType) &&
    cfg.mediaTypes.includes(props.mediaType) &&
    mediaKey(props.mediaKey) &&
    cfg.mediaKeys.includes(props.mediaKey) &&
    (name !== "#media_pause" || cfg.reportPause) &&
    (name !== "#media_progress" ||
      (milestone(props.milestone) && cfg.milestones.includes(props.milestone)))
  );
}
