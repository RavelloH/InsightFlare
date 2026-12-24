/** The site's settings, applied by the collector to what a page sent. The page
 * did the same, but it may run an older script or not ours at all. */
import {
  ANCHOR_NAVIGATION,
  CONTACT_CLICK,
  FILE_DOWNLOAD_NAME,
  INTERNAL_CLICK,
  OUTBOUND_EVENT_NAME,
  SHARE,
} from "@insightflare/sdk-core/link-events";
import {
  ELEMENT_CLICK,
  ELEMENT_IMPRESSION,
  ENGAGEMENT_EVENT_NAME,
  NOT_FOUND_EVENT_NAME,
} from "@insightflare/sdk-core/page-events";
import { excludesPath } from "@insightflare/sdk-core/privacy";
import type { SystemEventName } from "@insightflare/sdk-core/registry";

import type { TrackerFeatureSettings } from "./settings";
import { permittedSiteSearch } from "./site-search";

type Properties = Record<string, unknown>;

export interface EventPage {
  hostname: unknown;
  pathname: unknown;
}

const without = (properties: Properties, field: string): Properties => {
  const { [field]: _, ...rest } = properties;
  return rest;
};

const withText = (
  config: { recordText: boolean } | false | undefined,
  properties: Properties,
) => config && (config.recordText ? properties : without(properties, "text"));

const skips = (paths: readonly string[], path: unknown) =>
  typeof path === "string" && excludesPath(paths, path);

/** The properties that may be recorded; undefined or false for none. */
export function permittedEvent(
  name: SystemEventName | (string & {}),
  plugins: TrackerFeatureSettings,
  page: EventPage,
  properties: Properties,
): Properties | false | undefined {
  switch (name) {
    case "#site_search":
      return permittedSiteSearch(plugins.siteSearch, page.pathname, properties);
    case OUTBOUND_EVENT_NAME: {
      const { domain } = properties;
      const own = plugins.internalLinks && plugins.internalLinks.hosts;
      return (
        domain !== page.hostname &&
        !(own && own.includes(domain as string)) &&
        withText(plugins.outbound, properties)
      );
    }
    case INTERNAL_CLICK: {
      const config = plugins.internalLinks;
      const { host, path } = properties;
      return (
        config &&
        (host === undefined || config.hosts.includes(host as string)) &&
        !skips(config.excludePaths, path) &&
        withText(config, properties)
      );
    }
    case FILE_DOWNLOAD_NAME: {
      const config = plugins.fileDownloads;
      return (
        config && !skips(config.excludePaths, properties.path) && properties
      );
    }
    case CONTACT_CLICK:
    case SHARE: {
      const config =
        name === SHARE ? plugins.shareTracking : plugins.contactLinks;
      return (
        config &&
        config.channels.includes(properties.channel as string) &&
        properties
      );
    }
    case ANCHOR_NAVIGATION:
      return withText(plugins.anchorNavigation, properties);
    case ELEMENT_CLICK:
      return withText(plugins.elementClick, properties);
    case ELEMENT_IMPRESSION:
      return !!plugins.elementImpression && properties;
    case ENGAGEMENT_EVENT_NAME:
      return !!plugins.engagement && properties;
    case NOT_FOUND_EVENT_NAME:
      return !!plugins.notFound && properties;
  }
}
