import { capture, live, off, S, settle } from "../kernel";
import type {
  FormCopyConfig,
  FormCopyRule,
} from "@insightflare/sdk-config/form-copy-settings";

export type BindingFeature = "formInteraction" | "clipboard" | "formField";
// Two counters per feature/view: admitted and dropped. Counters never include labels or content.
let lastVisit = S.visit_,
  lastHref = "",
  lastEpoch = -1;
let counts: Partial<Record<BindingFeature, [number, number]>> = {};
function counters(feature: BindingFeature) {
  if (
    S.visit_ !== lastVisit ||
    S.epoch_ !== lastEpoch ||
    location.href !== lastHref
  ) {
    lastVisit = S.visit_;
    lastEpoch = S.epoch_;
    lastHref = location.href;
    counts = {};
  }
  return (counts[feature] ??= [0, 0]);
}
S.modes_.push((mode) => {
  if (mode !== "active") {
    lastHref = "";
    lastVisit = null;
    counts = {};
  }
});
export const activeBinding = (feature: BindingFeature) =>
  S.mode_ === "active" &&
  !off(feature) &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  (navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl !== true;

// This callback outlives the capture view. Create it outside bindInteraction
// so delayed delivery need not retain its DOM/marker capture scope.
const deliveryGate = (feature: BindingFeature, epoch: number) => () =>
  live(epoch) && activeBinding(feature);

export function bindInteraction(
  feature: BindingFeature,
  target: EventTarget | null,
  config: FormCopyConfig | undefined,
  attr: string,
  container: string,
  exclude: string,
) {
  settle();
  if (
    !activeBinding(feature) ||
    !(target instanceof window.Element) ||
    !target.isConnected ||
    target.ownerDocument !== document ||
    target.closest("[data-insightflare-ignore],[data-insightflare-private]")
  )
    return;
  if (exclude && target.closest(exclude)) return;
  let el = target.closest(container || "[" + attr + "]");
  let rule: FormCopyRule | undefined;
  if (el?.hasAttribute(attr)) {
    const key = el.getAttribute(attr);
    rule = config?.rules.find((r) => r.key === key);
  } else {
    for (const r of config?.rules ?? []) {
      const found =
        r.selector &&
        (container
          ? el?.matches(r.selector) && el
          : target.closest(r.selector));
      if (found) {
        rule = r;
        el = found;
        break;
      }
    }
  }
  if (!rule || !el) return;
  const typeAttr = attr + "-type";
  const markerType = el.getAttribute(typeAttr);
  if (markerType !== null && markerType !== rule.type) return;
  const epoch = S.epoch_,
    visit = S.visit_,
    href = location.href;
  const deliveryPermitted = deliveryGate(feature, epoch);
  const sameView = () =>
    deliveryPermitted() && visit === S.visit_ && href === location.href;
  const permit = () =>
    sameView() &&
    el!.isConnected &&
    target.isConnected &&
    target.ownerDocument === document &&
    el!.contains(target) &&
    (el!.hasAttribute(attr)
      ? el!.getAttribute(attr) === rule.key
      : !!rule.selector && el!.matches(rule.selector)) &&
    el!.getAttribute(typeAttr) === markerType &&
    !target.closest("[data-insightflare-ignore],[data-insightflare-private]") &&
    (!exclude || !target.closest(exclude));
  return {
    el_: el,
    sameView_: sameView,
    rule_: rule,
    permit_: permit,
    emit_: (
      name: string,
      properties: Record<string, string | number | boolean | undefined>,
    ) => {
      settle();
      if (!permit()) return false;
      const counter = counters(feature);
      if (counter[0] >= 20) {
        const n = ++counter[1];
        if ((n & (n - 1)) === 0) S.log_?.(feature + " budget drops", n);
        return false;
      }
      const emitted = !!capture(
        {
          kind: "event",
          name,
          properties: properties as Record<string, string | number | boolean>,
          identity:
            visit && visit.href_ === href
              ? { kind: "visit", visitId: visit.id_ }
              : { kind: "standalone" },
        },
        visit,
        Date.now(),
        {
          context: {
            hostname: location.hostname,
            pathname: "/__insightflare_path_withheld__",
          },
          permitted: permit,
          deliveryPermitted_: deliveryPermitted,
        },
      );
      if (emitted) counter[0]++;
      return emitted;
    },
  };
}
