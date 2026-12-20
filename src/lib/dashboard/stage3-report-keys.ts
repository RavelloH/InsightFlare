import { eventKey } from "@/lib/edge/analytics/contract/event-identity";
const key = (name: string) => eventKey(name, true);
export const STAGE3_REPORT_KEYS = {
  pwa: [key("#pwa_install_prompt"), key("#pwa_install"), key("#pwa_launch")],
  print: [key("#print")],
  network: [key("#network_change")],
  files: [key("#file_select")],
} as const;
export type Stage3ReportKind = keyof typeof STAGE3_REPORT_KEYS;
export function stage3ReportKind(key: string): Stage3ReportKind | undefined {
  return (Object.keys(STAGE3_REPORT_KEYS) as Stage3ReportKind[]).find((kind) =>
    (STAGE3_REPORT_KEYS[kind] as readonly string[]).includes(key),
  );
}
