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

export const MEDIA_FIELDS = {
  provider: "fact",
  mediaType: "fact",
  mediaKey: "identifier",
  durationMs: "fact",
  positionMs: "fact",
  playedMs: "fact",
  autoplay: "fact",
  milestone: "fact",
  errorCode: "fact",
} as const;

const timing = (x: unknown): x is number =>
  Number.isSafeInteger(x) && (x as number) >= 0 && (x as number) <= 86_400_000;

export const owns = (o: object, key: string) =>
  Object.prototype.hasOwnProperty.call(o, key);

export const mediaKey = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 64 &&
  /^[a-zA-Z][a-zA-Z0-9_-]*$/u.test(v) &&
  !/\s/u.test(v) &&
  v !== "constructor" &&
  v !== "prototype";

export const mediaType = (v: unknown): v is MediaType =>
  v === "audio" || v === "video";

export const milestone = (v: unknown): v is Milestone =>
  v === 25 || v === 50 || v === 75 || v === 100;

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
