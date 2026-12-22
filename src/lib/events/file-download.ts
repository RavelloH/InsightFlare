import type { FileDownloadConfig } from "@/tracker/next/config";

export const FILE_DOWNLOAD_NAME = "#file_download";
export const FILE_DOWNLOAD_ID = -103;
export const DOWNLOAD_WITHHELD_PATH = "/__insightflare_path_withheld__";
export const DEFAULT_FILE_DOWNLOADS: FileDownloadConfig = {
  extensions: ["pdf", "zip", "csv", "docx", "xlsx", "pptx", "tar", "gz"],
  allowedPaths: [],
  excludedPaths: [],
  fileKeys: [],
};

const slug = (v: unknown): v is string =>
  typeof v === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(v);
const extension = (v: unknown): v is string =>
  typeof v === "string" && /^[a-z0-9]{1,12}$/.test(v);
const path = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 256 &&
  /^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]*$/.test(v) &&
  v !== DOWNLOAD_WITHHELD_PATH &&
  !v.split("/").some((x) => x === "." || x === "..");
const hostname = (v: unknown): v is string => {
  if (
    typeof v !== "string" ||
    !v.length ||
    v.length > 253 ||
    !/^[a-z0-9_.:[\]-]+$/.test(v)
  )
    return false;
  try {
    return new URL("https://" + v).hostname === v;
  } catch {
    return false;
  }
};

export function isFileDownloadConfig(v: unknown): v is FileDownloadConfig {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const config = v as Record<string, unknown>;
  const validators: ReadonlyArray<
    readonly [keyof FileDownloadConfig, (item: unknown) => boolean]
  > = [
    ["extensions", extension],
    ["allowedPaths", path],
    ["excludedPaths", path],
    ["fileKeys", slug],
  ];
  return (
    Object.keys(config).length === validators.length &&
    validators.every(([k, validator]) => {
      if (!Object.prototype.hasOwnProperty.call(config, k)) return false;
      const list = config[k];
      return (
        Array.isArray(list) &&
        list.length <= 32 &&
        new Set(list).size === list.length &&
        list.every(validator)
      );
    })
  );
}

export function fileDownloadProperties(p: Record<string, unknown>): boolean {
  return (
    Object.keys(p).every((k) =>
      ["host", "extension", "path", "fileKey", "method", "external"].includes(
        k,
      ),
    ) &&
    typeof p.external === "boolean" &&
    ["download_attribute", "link", "app"].includes(p.method as string) &&
    (p.host !== undefined || p.path !== undefined || p.fileKey !== undefined) &&
    (p.host === undefined || hostname(p.host)) &&
    (p.fileKey === undefined || slug(p.fileKey)) &&
    (p.extension === undefined || extension(p.extension)) &&
    (p.path === undefined || (!p.external && path(p.path))) &&
    (!p.external || p.host !== undefined) &&
    (p.method !== "app" ||
      (!p.external &&
        p.fileKey !== undefined &&
        p.path === undefined &&
        p.host === undefined &&
        p.extension === undefined))
  );
}

/** Recheck site-owned allowlists; client-supplied flags cannot enable a field. */
export function acceptsFileDownload(
  config: FileDownloadConfig | undefined,
  data: unknown,
  pageHost: unknown,
): boolean {
  if (!config || !data || typeof data !== "object" || Array.isArray(data))
    return false;
  const p = data as Record<string, unknown>;
  return (
    fileDownloadProperties(p) &&
    (p.host === undefined || (p.host !== pageHost) === p.external) &&
    (p.path === undefined ||
      (config.allowedPaths.includes(p.path as string) &&
        !config.excludedPaths.some(
          (x) =>
            p.path === x ||
            (x.endsWith("/") && (p.path as string).startsWith(x)),
        ))) &&
    (p.extension === undefined ||
      config.extensions.includes(p.extension as string)) &&
    (p.fileKey === undefined || config.fileKeys.includes(p.fileKey as string))
  );
}
