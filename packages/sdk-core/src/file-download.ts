export const FILE_DOWNLOAD_NAME = "#file_download";

export const FILE_DOWNLOAD_ID = -103;

export const DOWNLOAD_WITHHELD_PATH = "/__insightflare_path_withheld__";

export const slug = (v: unknown): v is string =>
  typeof v === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(v);

export const extension = (v: unknown): v is string =>
  typeof v === "string" && /^[a-z0-9]{1,12}$/.test(v);

export const path = (v: unknown): v is string =>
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
