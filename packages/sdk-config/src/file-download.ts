import {
  extension,
  fileDownloadProperties,
  path,
  slug,
} from "@insightflare/sdk-core/file-download";

export interface FileDownloadConfig {
  extensions: string[];
  allowedPaths: string[];
  excludedPaths: string[];
  fileKeys: string[];
}

export const DEFAULT_FILE_DOWNLOADS: FileDownloadConfig = {
  extensions: ["pdf", "zip", "csv", "docx", "xlsx", "pptx", "tar", "gz"],
  allowedPaths: [],
  excludedPaths: [],
  fileKeys: [],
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
