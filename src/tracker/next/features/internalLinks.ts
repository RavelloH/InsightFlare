import { listen } from "./listen";
import "./observation";
import type { RuntimeConfig } from "../config";
import { onActivation, emitLink, markedKey } from "./linkActivation";
declare const cfg: RuntimeConfig;
const p = cfg.internalLinks!;
onActivation(listen, "internalLinks", (el, e) => {
  const a = el.closest<HTMLAnchorElement>("a[href]");
  const href = a?.getAttribute("href")?.trim();
  if (
    !a ||
    !href ||
    href.startsWith("#") ||
    a.matches(
      "[download],[data-insightflare-file-key],[data-insightflare-contact],[data-insightflare-share]",
    ) ||
    el.closest("[data-insightflare-contact],[data-insightflare-share]")
  )
    return;
  if (
    !/^https?:$/.test(a.protocol) ||
    a.username ||
    a.password ||
    !p.paths.includes(a.pathname)
  )
    return;
  if (
    a.hash &&
    a.origin === location.origin &&
    a.pathname === location.pathname &&
    a.search === location.search
  )
    return;
  const remote = a.origin !== location.origin;
  if (
    remote &&
    (!p.hosts.includes(a.hostname) ||
      a.hostname === location.hostname ||
      a.port ||
      a.protocol !== "https:")
  )
    return;
  if (
    (
      cfg.fileDownloads?.extensions ?? [
        "pdf",
        "zip",
        "csv",
        "docx",
        "xlsx",
        "pptx",
        "tar",
        "gz",
      ]
    ).includes(a.pathname.split(".").pop()!.toLowerCase())
  )
    return;
  const target = a.target.toLowerCase();
  const properties: Record<string, string> = {
    path: a.pathname,
    target:
      e.button === 1 ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      target === "_blank"
        ? "new_tab"
        : !target || target === "_self"
          ? "same_tab"
          : "other",
    method: e.detail === 0 ? "keyboard" : "link",
    ...markedKey(a, "data-insightflare-key", p.keys, "elementKey"),
  };
  if (remote) properties.host = a.hostname;
  emitLink("internalLinks", "#internal_click", properties);
});
