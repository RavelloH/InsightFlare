/** The site's settings, applied by the collector to what a page sent. The page
 * did the same, but it may run an older script or not ours at all. */
import type { CollectEventV1 } from "@insightflare/sdk-core/collect-batch-v1";
import {
  cleanCommerce,
  type CommerceData,
  isCommerceEvent,
} from "@insightflare/sdk-core/commerce";
import {
  cleanEventName,
  cleanExternalFields,
  type ExternalValue,
  mapFields,
} from "@insightflare/sdk-core/external";
import {
  FILE_SELECT,
  FORM_FIELD,
  FORM_START,
  FORM_SUBMIT,
} from "@insightflare/sdk-core/form-events";
import {
  ANCHOR_NAVIGATION,
  CONTACT_CLICK,
  FILE_DOWNLOAD_NAME,
  INTERNAL_CLICK,
  OUTBOUND_EVENT_NAME,
  SHARE,
} from "@insightflare/sdk-core/link-events";
import {
  MEDIA_END,
  MEDIA_ERROR,
  MEDIA_START,
  type MediaType,
} from "@insightflare/sdk-core/media";
import {
  COPY,
  ELEMENT_CLICK,
  ELEMENT_IMPRESSION,
  ENGAGEMENT_EVENT_NAME,
  NETWORK_CHANGE,
  NOT_FOUND_EVENT_NAME,
  PRINT,
  UI_INTERACTION,
} from "@insightflare/sdk-core/page-events";
import { excludesPath } from "@insightflare/sdk-core/privacy";
import {
  PWA_INSTALL,
  PWA_INSTALL_PROMPT,
  PWA_LAUNCH,
} from "@insightflare/sdk-core/pwa";
import type { SystemEventName } from "@insightflare/sdk-core/registry";
import { WEBMCP_CALL } from "@insightflare/sdk-core/webmcp";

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
    case UI_INTERACTION:
      return withText(plugins.uiInteraction, properties);
    case COPY:
      return withText(plugins.clipboard, properties);
    case PRINT:
      return !!plugins.printTracking && properties;
    case NETWORK_CHANGE: {
      const config = plugins.networkConnectivity;
      return (
        config &&
        (properties.offlineMs as number) >= config.minOfflineMs &&
        properties
      );
    }
    case FORM_START:
    case FORM_SUBMIT:
      return !!plugins.formInteraction && properties;
    case FORM_FIELD: {
      const config = plugins.formField;
      return (
        config &&
        !config.excludeFields.includes(properties.field as string) &&
        properties
      );
    }
    case FILE_SELECT: {
      const config = plugins.fileSelection;
      return (
        config && (config.recordSize ? properties : without(properties, "size"))
      );
    }
    case MEDIA_START:
    case MEDIA_END:
    case MEDIA_ERROR: {
      const { provider, type } = properties;
      const on =
        provider === "youtube"
          ? plugins.youtube
          : provider === "vimeo"
            ? plugins.vimeo
            : plugins.htmlMedia &&
              plugins.htmlMedia.types.includes(type as MediaType);
      return !!on && properties;
    }
    case PWA_INSTALL_PROMPT:
    case PWA_INSTALL:
    case PWA_LAUNCH:
      return !!plugins.pwa && properties;
    case WEBMCP_CALL: {
      const config = plugins.webMcp;
      return (
        config &&
        config.toolKeys.includes(properties.toolKey as string) &&
        (config.recordErrors ? properties : without(properties, "errorCode"))
      );
    }
  }
}

/** The same for an event of the site itself that a plugin forwarded. */
export function permittedForward(
  plugin: NonNullable<CollectEventV1["bridge"]>,
  name: string,
  plugins: TrackerFeatureSettings,
  properties: Properties,
): Record<string, ExternalValue> | CommerceData | undefined {
  if (plugin === "commerce")
    return plugins.commerce && isCommerceEvent(name)
      ? cleanCommerce(properties, plugins.commerce.recordValue)
      : undefined;
  if (plugin === "customDom") {
    const rule =
      plugins.customDom &&
      plugins.customDom.rules.find((item) => item.target === name);
    return rule
      ? { ...mapFields(properties, rule.fields, true), ...rule.fixed }
      : undefined;
  }
  const config = plugins.dataLayer;
  if (!config) return;
  if (config.mode === "auto")
    return cleanEventName(name) === name && !config.excludeEvents.includes(name)
      ? cleanExternalFields(properties)
      : undefined;
  const rule = config.rules.find((item) => item.target === name);
  return rule && mapFields(properties, rule.fields, true);
}
