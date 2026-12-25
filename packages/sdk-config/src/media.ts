import type { MediaType } from "@insightflare/sdk-core/media";
import { MEDIA_TYPES } from "@insightflare/sdk-core/media";

import { configured, list } from "./config-checks";

export interface HtmlMediaConfig {
  types: MediaType[];
}

export const DEFAULT_HTML_MEDIA: HtmlMediaConfig = { types: [...MEDIA_TYPES] };

export const isHtmlMediaConfig = (value: unknown): value is HtmlMediaConfig =>
  configured(value, {
    types: list((type) => MEDIA_TYPES.some((known) => known === type)),
  });
