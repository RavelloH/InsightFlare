import { listen } from "./listen";
import "./observation";
import type { RuntimeConfig } from "../config";
import { onActivation, emitLink, markedKey } from "./linkActivation";
declare const cfg: RuntimeConfig;
const p = cfg.contactLinks!;
onActivation(listen, "contactLinks", (el) => {
  if (el.closest("[data-insightflare-share]")) return;
  const a = el.closest<HTMLAnchorElement>("a[href]"),
    m = el.closest("[data-insightflare-contact]");
  const channel =
    m?.getAttribute("data-insightflare-contact") ??
    (a?.protocol === "mailto:"
      ? "email"
      : a?.protocol === "tel:"
        ? "phone"
        : a?.protocol === "sms:"
          ? "sms"
          : a?.protocol === "https:" && a.hostname === "wa.me"
            ? "whatsapp"
            : a?.protocol === "https:" && a.hostname === "t.me"
              ? "telegram"
              : "");
  if (!channel || !p.channels.includes(channel) || !(m || a)) return;
  emitLink("contactLinks", "#contact_click", {
    channel,
    method: m ? "app" : "link",
    ...markedKey((m ?? a)!, "data-insightflare-key", p.keys, "elementKey"),
  });
});
