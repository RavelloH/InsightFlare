import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { mapFields } from "@insightflare/sdk-core/external-map";
import { listen } from "./listen";
import { record } from "./record";

declare const cfg: RuntimeConfig;
const FEATURE = "customDom";

for (const rule of cfg.customDom!.rules)
  listen(rule.source, FEATURE, (event) => {
    if (!(event instanceof window.CustomEvent)) return;
    try {
      const { detail } = event;
      record(FEATURE, rule.target, {
        ...mapFields(
          detail && typeof detail == "object" ? detail : {},
          rule.fields,
        ),
        ...rule.fixed,
      });
    } catch {
      // The page's data cannot be read.
    }
  });
