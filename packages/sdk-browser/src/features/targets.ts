// Addresses on a page that lead somewhere else.
import { S, type TargetType } from "../kernel";

export const isWeb = (url?: URL): url is URL =>
  !!url && /^https?:$/.test(url.protocol);

/** The address to record, after the page's transformUrl hook. */
export const target = (url: URL, type: TargetType) =>
  S.target_ ? S.target_(url, type) : url;
