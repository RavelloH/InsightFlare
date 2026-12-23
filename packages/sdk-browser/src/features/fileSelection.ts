import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { api, capture, live, off, S, settle } from "../kernel";
import { listen } from "./listen";
import "./observation";
declare const cfg: RuntimeConfig;
const selection = cfg.fileSelection;
const processed = new WeakSet<Event>();
const consent = () =>
  S.mode_ === "active" &&
  !off("fileSelection") &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  (navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl !== true;
const privateRegion = "[data-insightflare-private],[data-insightflare-ignore]";
function coarseMime(value: string) {
  const t = value.toLowerCase();
  if (/^image\/[a-z0-9.+-]+$/.test(t)) return "image";
  if (/^video\/[a-z0-9.+-]+$/.test(t)) return "video";
  if (/^audio\/[a-z0-9.+-]+$/.test(t)) return "audio";
  if (
    /^(text\/(plain|csv|rtf)|application\/(pdf|rtf|msword|vnd\.ms-(excel|powerpoint)|vnd\.openxmlformats-officedocument\.[a-z.]+))$/.test(
      t,
    )
  )
    return "document";
  if (
    /^application\/(zip|gzip|x-gzip|x-7z-compressed|vnd\.rar|x-rar-compressed|x-tar|x-bzip2)$/.test(
      t,
    )
  )
    return "archive";
  return t && t !== "application/octet-stream" ? "other" : "unknown";
}
function report(
  target: Element,
  event: Event,
  drop: boolean,
  files: () => FileList | null | undefined,
) {
  settle();
  if (
    !consent() ||
    !event.isTrusted ||
    processed.has(event) ||
    !target.isConnected ||
    target.ownerDocument !== document ||
    target.closest(privateRegion)
  )
    return false;
  const key = target.getAttribute("data-insightflare-file-input");
  const rule = selection?.rules.find(
    (r) => r.key === key && (!drop || r.drop === true),
  );
  if (!rule) return false;
  const list = files();
  if (!list?.length) return false;
  const n = Math.min(list.length, 100),
    capped = list.length > n;
  const includeSize = rule.sizeBucket === true && !capped;
  let bytes = 0,
    category = "unknown";
  for (let i = 0; i < (capped ? 0 : n); i++) {
    const f = list[i];
    const current = coarseMime(f.type);
    category = i > 0 && category !== current ? "mixed" : current;
    if (includeSize && bytes < 100000000) bytes += f.size;
  }
  const p: Record<string, string | number | boolean> = {
    inputKey: rule.key,
    count: n,
    category,
  };
  if (rule.formKey) p.formKey = rule.formKey;
  if (capped) p.countCapped = true;
  if (includeSize)
    p.sizeBucket =
      bytes < 100000
        ? "under_100kb"
        : bytes < 1000000
          ? "100kb_1mb"
          : bytes < 10000000
            ? "1mb_10mb"
            : bytes < 100000000
              ? "10mb_100mb"
              : "over_100mb";
  const epoch = S.epoch_,
    visit = S.visit_,
    permit = () => live(epoch) && consent();
  const emitted = !!capture(
    {
      kind: "event",
      name: "#file_select",
      properties: p,
      identity:
        visit?.href_ === location.href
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
      deliveryPermitted_: permit,
    },
  );
  if (emitted) processed.add(event);
  return emitted;
}
listen("change", "fileSelection", (event) => {
  const target = event.target;
  if (
    target instanceof HTMLInputElement &&
    target.type === "file" &&
    !target.disabled
  )
    report(target, event, false, () => target.files);
});
api.reportFileDrop = (target, event) =>
  target instanceof Element &&
  event instanceof DragEvent &&
  event.type === "drop" &&
  event.target instanceof Element &&
  target.contains(event.target) &&
  !event.target.closest(privateRegion) &&
  report(target, event, true, () => event.dataTransfer?.files);
