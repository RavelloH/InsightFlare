import { api } from "../kernel";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { bindInteraction } from "./formCopyBinding";
import { listen } from "./listen";
import "./observation";
declare const cfg: RuntimeConfig;
const bindCopy = (target: EventTarget | null) =>
  bindInteraction(
    "clipboard",
    target,
    cfg.clipboard,
    "data-insightflare-copy",
    "",
    "input,textarea,[contenteditable],[data-insightflare-share]",
  );

listen("copy", "clipboard", (event) => {
  if (!event.isTrusted) return;
  const b = bindCopy(event.target);
  if (!b || b.el_.hasAttribute("data-insightflare-copy-app")) return;
  b.emit_("#copy", {
    elementKey: b.rule_.key,
    contentType: b.rule_.type,
    method: "native",
  });
});
// A separate app-only marker prevents native copy and button callbacks double-counting.
api.beginCopy = (element) => {
  const b = bindCopy(element);
  if (!b || !b.el_.hasAttribute("data-insightflare-copy-app")) return;
  let used = false;
  return (outcome) => {
    if (
      used ||
      !b.permit_() ||
      !b.el_.hasAttribute("data-insightflare-copy-app") ||
      (outcome !== "confirmed" && outcome !== "intent")
    )
      return false;
    const emitted = b.emit_("#copy", {
      elementKey: b.rule_.key,
      contentType: b.rule_.type,
      method: "app",
      outcome,
    });
    if (emitted) used = true;
    return emitted;
  };
};
