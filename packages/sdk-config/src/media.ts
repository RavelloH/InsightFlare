import type {
  MediaEventName,
  MediaType,
  Milestone,
  RemoteMediaProvider,
} from "@insightflare/sdk-core/media";
import {
  mediaKey,
  mediaType,
  milestone,
  owns,
} from "@insightflare/sdk-core/media";

export interface HtmlMediaConfig {
  mediaKeys: string[];
  mediaTypes: MediaType[];
  milestones: Milestone[];
  reportPause: boolean;
}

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
