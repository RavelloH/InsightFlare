import {
  api,
  approvedTargetPath,
  capture,
  hasUrlHook,
  live,
  off,
  S,
  settle,
} from "../kernel";
import type { RuntimeConfig } from "../config";
import { listen } from "./listen";
import "./observation";

declare const cfg: RuntimeConfig;
declare const IF_TARGET_URL_HOOK: boolean;
const policy = cfg.fileDownloads!;
const pathExcluded = (pathname: string) =>
  policy.excludedPaths.some(
    (p) => pathname === p || (p.endsWith("/") && pathname.startsWith(p)),
  );
const safeExtension = (pathname: string) => {
  const suffix = /\.([a-z0-9]{1,12})$/i.exec(pathname)?.[1].toLowerCase();
  return suffix && policy.extensions.includes(suffix) ? suffix : undefined;
};
const permitted = () =>
  S.mode_ === "active" &&
  !off("fileDownloads") &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  (navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl !== true;

function report(properties: Record<string, string | boolean>) {
  const epoch = S.epoch_;
  const visit = S.visit_;
  return Boolean(
    capture(
      {
        kind: "event",
        name: "#file_download",
        identity: visit
          ? { kind: "visit", visitId: visit.id_ }
          : { kind: "standalone" },
        properties,
      },
      visit,
      Date.now(),
      {
        context: {
          hostname: location.hostname,
          pathname: "/__insightflare_path_withheld__",
        },
        permitted: () => live(epoch) && permitted(),
      },
    ),
  );
}

api.reportFileDownload = (fileKey) => {
  settle();
  return (
    permitted() &&
    policy.fileKeys.includes(fileKey) &&
    report({ fileKey, external: false, method: "app" })
  );
};

listen("click", "fileDownloads", (event) => {
  if (!permitted() || (event as MouseEvent).button > 0) return;
  const anchor = (event.target as Element)?.closest?.(
    "a[href]",
  ) as HTMLAnchorElement | null;
  if (!anchor || anchor.closest("[data-insightflare-ignore]")) return;
  const key = anchor.getAttribute("data-insightflare-file-key");
  const fileKey = key && policy.fileKeys.includes(key) ? key : undefined;
  const method = anchor.hasAttribute("download")
    ? "download_attribute"
    : "link";
  if (anchor.protocol === "blob:" || anchor.protocol === "data:") {
    if (fileKey) report({ fileKey, external: false, method });
    return;
  }
  if (anchor.protocol !== "https:" && anchor.protocol !== "http:") return;
  const host = anchor.hostname;
  const external = host !== location.hostname;
  const pathname = anchor.pathname;
  if (pathExcluded(pathname)) return;
  const approved = !external && policy.allowedPaths.includes(pathname);
  if (!external && policy.allowedPaths.length && !approved && !fileKey) return;
  const extension = safeExtension(pathname);
  if (method === "link" && !extension && !fileKey) return;
  const properties: Record<string, string | boolean> = {
    host,
    external,
    method,
  };
  if (extension) properties.extension = extension;
  if (fileKey) properties.fileKey = fileKey;
  else if (approved) {
    // File keys and external targets never disclose a pathname to the hook.
    // A configured path can change only to another allowed path of the same
    // approved extension; classifying a different file is not a rewrite.
    if (
      IF_TARGET_URL_HOOK &&
      (!event.isTrusted ||
        anchor.origin !== location.origin ||
        anchor.username ||
        anchor.password) &&
      hasUrlHook()
    )
      return;
    const path = IF_TARGET_URL_HOOK
      ? approvedTargetPath!(anchor.origin, pathname, "download")
      : hasUrlHook()
        ? undefined
        : pathname;
    if (
      !path ||
      (IF_TARGET_URL_HOOK &&
        (!policy.allowedPaths.includes(path) ||
          pathExcluded(path) ||
          safeExtension(path) !== extension))
    )
      return;
    properties.path = path;
  }
  report(properties);
});
