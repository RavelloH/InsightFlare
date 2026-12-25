import { isToolKey } from "@insightflare/sdk-core/webmcp";

import { boolean, configured, integer, list } from "./config-checks";

export interface WebMcpConfig {
  toolKeys: string[];
  recordErrors: boolean;
  maxConcurrent: number;
  maxPerMinute: number;
}

export const isWebMcpConfig = (value: unknown): value is WebMcpConfig =>
  configured(value, {
    toolKeys: (keys) => list(isToolKey)(keys) && !!(keys as string[]).length,
    recordErrors: boolean,
    maxConcurrent: integer(1, 32),
    maxPerMinute: integer(1, 120),
  });
