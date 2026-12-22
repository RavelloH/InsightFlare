import { bounded, safeToolKey } from "@insightflare/sdk-core/webmcp";

export interface WebMcpConfig {
  toolKeys: string[];
  recordErrors: boolean;
  maxConcurrent: number;
  maxPerMinute: number;
}

export function isWebMcpConfig(input: unknown): input is WebMcpConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const cfg = input as Partial<WebMcpConfig>;
  return (
    Object.keys(cfg).length === 4 &&
    ["toolKeys", "recordErrors", "maxConcurrent", "maxPerMinute"].every((k) =>
      Object.prototype.hasOwnProperty.call(cfg, k),
    ) &&
    Array.isArray(cfg.toolKeys) &&
    cfg.toolKeys.length > 0 &&
    cfg.toolKeys.length <= 32 &&
    cfg.toolKeys.every(safeToolKey) &&
    new Set(cfg.toolKeys).size === cfg.toolKeys.length &&
    bounded(cfg.maxConcurrent, 1, 32) &&
    bounded(cfg.maxPerMinute, 1, 120) &&
    typeof cfg.recordErrors === "boolean"
  );
}
