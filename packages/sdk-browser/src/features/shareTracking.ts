import { listen } from "./listen";
import "./observation";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { api, S, settle, live } from "../kernel";
import { onActivation, emitLink, markedKey } from "./linkActivation";
declare const cfg: RuntimeConfig;
const p = cfg.shareTracking!;
onActivation(listen, 3, "shareTracking", (el) => {
  const m = el.closest("[data-insightflare-share]"),
    channel = m?.getAttribute("data-insightflare-share");
  if (
    !m ||
    !channel ||
    !p.channels.includes(channel) ||
    m.hasAttribute("data-insightflare-share-app")
  )
    return;
  emitLink("shareTracking", "#share", {
    channel,
    action: "intent",
    method: "marked_link",
    ...markedKey(m, "data-insightflare-key", p.keys, "contentKey"),
  });
  return true;
});
api.beginShare = (channel, key) => {
  settle();
  const epoch = S.epoch_,
    view = S.visit_,
    href = location.href;
  if (
    !p.channels.includes(channel) ||
    (key !== undefined && !p.keys.includes(key))
  )
    return;
  const props: Record<string, string> = { channel, method: "app" };
  if (key) props.contentKey = key;
  if (!emitLink("shareTracking", "#share", { ...props, action: "intent" }))
    return;
  let used = false;
  return (outcome) => {
    settle();
    if (
      used ||
      !live(epoch) ||
      view !== S.visit_ ||
      href !== location.href ||
      !["completed", "failed", "cancelled"].includes(outcome)
    )
      return false;
    used = true;
    return emitLink("shareTracking", "#share", { ...props, action: outcome });
  };
};
