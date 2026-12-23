import "./observation";
import { capture, live, off, S, settle } from "../kernel";
import { projectFields } from "./mapFields";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
declare const cfg: RuntimeConfig;
const plugin = cfg.customDom;
if (plugin) {
  const permitted = () =>
    S.mode_ === "active" &&
    !off("customDom") &&
    !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
    !(navigator as Navigator & { globalPrivacyControl?: boolean })
      .globalPrivacyControl;
  let starts: number[] = [],
    seen = new WeakSet<Event>();
  const listeners = plugin.rules.map((rule) => {
    const handler = (event: Event) => {
      settle();
      if (
        !permitted() ||
        !(event instanceof window.CustomEvent) ||
        seen.has(event)
      )
        return;
      const now = performance.now();
      starts = starts.filter((x) => now - x < 60000);
      if (starts.length >= plugin.maxPerMinute) return;
      const epoch = S.epoch_;
      try {
        // Invoke the native accessor, not a getter on a site-owned event object.
        const input = Object.getOwnPropertyDescriptor(
          window.CustomEvent.prototype,
          "detail",
        )?.get?.call(event);
        if (
          input !== null &&
          (typeof input !== "object" ||
            ![null, window.Object.prototype].includes(
              Object.getPrototypeOf(input),
            ))
        )
          return;
        const primitives = projectFields(input ?? {}, rule.fields);
        if (!primitives || !live(epoch) || !permitted()) return;
        seen.add(event);
        starts.push(now);
        capture(
          {
            kind: "event",
            bridge: "customDom",
            name: rule.target,
            identity: { kind: "standalone" },
            properties: { ...primitives, ...rule.fixed },
          },
          null,
          Date.now(),
          {
            context: {
              hostname: location.hostname,
              pathname: "/__insightflare_custom_dom__",
            },
            permitted: () => live(epoch) && permitted(),
          },
        );
      } catch {
        /* Unreadable event data is not an observation. */
      }
    };
    return [rule.source, handler] as const;
  });
  S.modes_.push((mode) => {
    for (const [name, handler] of listeners) {
      if (mode === "active") window.addEventListener(name, handler, true);
      else window.removeEventListener(name, handler, true);
    }
    if (mode !== "active") {
      starts = [];
      seen = new WeakSet();
    }
  });
}
