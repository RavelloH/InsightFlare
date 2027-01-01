import type { UiLabels } from "@insightflare/ui/ui-labels";

import type { Locale } from "./config";
import { getRuntimeMessages } from "./runtime-messages";

export function resolveUiLabels(locale: Locale): UiLabels | undefined {
  try {
    const { uiPrimitives } = getRuntimeMessages(locale);
    return {
      sidebarTitle: uiPrimitives.sidebarTitle,
      sidebarMobileDescription: uiPrimitives.sidebarMobileDescription,
      toggleSidebar: uiPrimitives.toggleSidebar,
      close: uiPrimitives.close,
      loading: uiPrimitives.loading,
      breadcrumb: uiPrimitives.breadcrumb,
      more: uiPrimitives.more,
      copy: uiPrimitives.copy,
      copied: uiPrimitives.copied,
      copyFailed: uiPrimitives.copyFailed,
    };
  } catch {
    return undefined;
  }
}
