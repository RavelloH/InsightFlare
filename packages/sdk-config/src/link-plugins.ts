import {
  CONTACT_CHANNELS,
  SHARE_CHANNELS,
} from "@insightflare/sdk-core/link-events";

import {
  boolean,
  configured,
  hostname,
  list,
  path,
  pattern,
} from "./config-checks";

export interface OutboundConfig {
  recordText: boolean;
}

export interface InternalLinksConfig {
  /** Other host names that belong to the site. */
  hosts: string[];
  excludePaths: string[];
  recordText: boolean;
}

export interface FileDownloadConfig {
  extensions: string[];
  excludePaths: string[];
}

export interface ChannelConfig {
  channels: string[];
}

export interface AnchorConfig {
  recordText: boolean;
}

export const DEFAULT_OUTBOUND: OutboundConfig = { recordText: true };

export const DEFAULT_INTERNAL_LINKS: InternalLinksConfig = {
  hosts: [],
  excludePaths: [],
  recordText: true,
};

export const DEFAULT_FILE_DOWNLOADS: FileDownloadConfig = {
  extensions:
    "pdf doc docx xls xlsx ppt pptx csv txt rtf epub zip rar 7z tar gz tgz exe msi dmg pkg deb rpm apk iso mp3 wav mp4 mov avi".split(
      " ",
    ),
  excludePaths: [],
};

export const DEFAULT_CONTACT_LINKS: ChannelConfig = {
  channels: [...CONTACT_CHANNELS],
};

export const DEFAULT_SHARE_TRACKING: ChannelConfig = {
  channels: [...SHARE_CHANNELS],
};

export const DEFAULT_ANCHOR: AnchorConfig = { recordText: true };

const oneOf = (values: readonly string[]) => (value: unknown) =>
  (values as readonly unknown[]).includes(value);

/** Also for plugins that only ask whether to record text. */
export const isTextConfig = (value: unknown) =>
  configured(value, { recordText: boolean });

export const isInternalLinksConfig = (value: unknown) =>
  configured(value, {
    hosts: list(hostname),
    excludePaths: list(path),
    recordText: boolean,
  });

export const isFileDownloadConfig = (value: unknown) =>
  configured(value, {
    extensions: list(pattern(/^[a-z0-9]{1,12}$/), 64),
    excludePaths: list(path),
  });

export const isContactLinksConfig = (value: unknown) =>
  configured(value, { channels: list(oneOf(CONTACT_CHANNELS)) });

export const isShareTrackingConfig = (value: unknown) =>
  configured(value, { channels: list(oneOf(SHARE_CHANNELS)) });
