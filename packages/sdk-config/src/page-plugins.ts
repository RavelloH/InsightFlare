import {
  boolean,
  configured,
  integer,
  list,
  path,
  selector,
} from "./config-checks";

export interface ElementClickConfig {
  /** Elements to count besides buttons and marked elements. */
  selectors: string[];
  recordText: boolean;
}

export interface ElementImpressionConfig {
  selectors: string[];
  /** Percentage of the element that has to be in view. */
  threshold: number;
  minVisibleMs: number;
}

export interface EngagementConfig {
  idleTimeoutMs: number;
  minSegmentMs: number;
}

export interface NotFoundConfig {
  /** Pages on which the site itself shows that something does not exist. */
  paths: string[];
}

/** For plugins that only ask whether to record text. */
export interface TextConfig {
  recordText: boolean;
}

export interface NetworkConfig {
  /** Shorter interruptions are not worth a record. */
  minOfflineMs: number;
}

export const DEFAULT_TEXT: TextConfig = { recordText: true };

export const DEFAULT_NETWORK: NetworkConfig = { minOfflineMs: 1000 };

export const DEFAULT_ELEMENT_CLICK: ElementClickConfig = {
  selectors: [],
  recordText: true,
};

export const DEFAULT_ELEMENT_IMPRESSION: ElementImpressionConfig = {
  selectors: [],
  threshold: 50,
  minVisibleMs: 1000,
};

export const DEFAULT_ENGAGEMENT: EngagementConfig = {
  idleTimeoutMs: 30000,
  minSegmentMs: 1000,
};

export const DEFAULT_NOT_FOUND: NotFoundConfig = { paths: [] };

export const isElementClickConfig = (value: unknown) =>
  configured(value, { selectors: list(selector), recordText: boolean });

export const isElementImpressionConfig = (value: unknown) =>
  configured(value, {
    selectors: list(selector),
    threshold: integer(1, 100),
    minVisibleMs: integer(100, 10000),
  });

export const isEngagementConfig = (value: unknown) =>
  configured(value, {
    idleTimeoutMs: integer(5000, 120000),
    minSegmentMs: integer(100, 30000),
  });

export const isNotFoundConfig = (value: unknown) =>
  configured(value, { paths: list(path) });

export const isNetworkConfig = (value: unknown) =>
  configured(value, { minOfflineMs: integer(0, 600000) });
