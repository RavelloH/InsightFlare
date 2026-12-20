import { api, capture, live, off, S, settle } from "../kernel";
import type { RuntimeConfig } from "../config";
import { listen } from "./listen";
import "./observation";

declare const cfg: RuntimeConfig;
const policy = cfg.fileDownloads!;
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
  if (
    policy.excludedPaths.some(
      (p) => pathname === p || (p.endsWith("/") && pathname.startsWith(p)),
    )
  )
    return;
  const approved = !external && policy.allowedPaths.includes(pathname);
  if (!external && policy.allowedPaths.length && !approved && !fileKey) return;
  const suffix = /\.([a-z0-9]{1,12})$/i.exec(pathname)?.[1].toLowerCase();
  const extension =
    suffix && policy.extensions.includes(suffix) ? suffix : undefined;
  if (method === "link" && !extension && !fileKey) return;
  const properties: Record<string, string | boolean> = {
    host,
    external,
    method,
  };
  if (extension) properties.extension = extension;
  if (fileKey) properties.fileKey = fileKey;
  else if (approved) properties.path = pathname;
  report(properties);
});
