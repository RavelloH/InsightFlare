import type { DataSource } from "@/lib/custom-dashboards/contract/config";
export function newEditorId(prefix: string): string {
  const random = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  return `${prefix}${random}`;
}

type AtomicCopySource = Extract<DataSource, { type: "site" | "team" }>;
export interface CopySource {
  readonly key: string;
  readonly source: AtomicCopySource;
  readonly uses: number;
}
export interface CopyResource {
  readonly key: string;
  readonly kind: "goal" | "funnel";
  readonly siteId: string | null;
  readonly previousId: string;
  readonly selectedId: string;
  readonly cardTitle: string;
}

export function copySourceKey(source: AtomicCopySource): string {
  return source.type === "site"
    ? `site:${source.siteId}`
    : `team:${source.teamId}`;
}
