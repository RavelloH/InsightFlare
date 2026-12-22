import { S, settle } from "../kernel";
import { listen } from "./listen";
import "./observation";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import {
  onActivation,
  emitLink,
  hasUrlHook,
  linkAllowed,
  markedKey,
} from "./linkActivation";
declare const cfg: RuntimeConfig;
declare const IF_TARGET_URL_HOOK: boolean;
const p = cfg.internalLinks!;
const feature = "internalLinks";
let enter:
  { anchor: Element; epoch: number; visit: typeof S.visit_ } | undefined;
// Firefox can use detail=1 even for the default action of a trusted Enter.
// The key only classifies the matching click; it never emits a record itself.
listen("keydown", feature, (event) => {
  const key = event as KeyboardEvent;
  if (!key.isTrusted || key.key !== "Enter" || key.repeat || key.isComposing)
    return;
  settle();
  const el = key.target;
  if (
    !linkAllowed(feature) ||
    !(el instanceof Element) ||
    !el.isConnected ||
    el.closest("[data-insightflare-ignore],[data-insightflare-private]")
  )
    return;
  const anchor = el.closest("a[href]");
  if (!anchor) return;
  const arm = (enter = { anchor, epoch: S.epoch_, visit: S.visit_ });
  // The native default action follows keydown in this task; do not retain
  // the marker into an unrelated action even if the key was cancelled.
  setTimeout(() => {
    if (enter === arm) enter = undefined;
  }, 0);
});
listen("pointerdown", feature, (event) => {
  if (event.isTrusted) enter = undefined;
});
S.modes_.push(() => {
  enter = undefined;
});
onActivation(listen, 4, "internalLinks", (el, e) => {
  const a = el.closest<HTMLAnchorElement>("a[href]");
  const pending = enter;
  enter = undefined;
  if (pending) settle();
  const keyboard =
    e.type === "click" &&
    (e.detail === 0 ||
      (pending &&
        pending.anchor === a &&
        pending.epoch === S.epoch_ &&
        pending.visit === S.visit_));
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
  const downloadPath = (path: string) =>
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
    ).includes(path.split(".").pop()!.toLowerCase());
  if (downloadPath(a.pathname)) return;
  const path = IF_TARGET_URL_HOOK
    ? S.approvedTargetPath_!(a.origin, a.pathname, "internal")
    : hasUrlHook()
      ? undefined
      : a.pathname;
  if (
    !path ||
    (IF_TARGET_URL_HOOK && (!p.paths.includes(path) || downloadPath(path)))
  )
    return;
  const target = a.target.toLowerCase();
  const properties: Record<string, string> = {
    path,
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
    method: keyboard ? "keyboard" : "link",
    ...markedKey(a, "data-insightflare-key", p.keys, "elementKey"),
  };
  if (remote) properties.host = a.hostname;
  emitLink("internalLinks", "#internal_click", properties);
});
