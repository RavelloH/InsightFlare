import type { AppMessages } from "@/lib/i18n/messages";

/** Values of the optional `kind` of @purchase; "" is an order without it. */
export const REVENUE_KINDS = ["one_time", "initial", "renewal", ""] as const;

export function revenueKindLabel(
  labels: AppMessages["revenue"],
  kind: string,
): string {
  switch (kind) {
    case "":
      return labels.unclassified;
    case "one_time":
      return labels.kindOneTime;
    case "initial":
      return labels.kindInitial;
    case "renewal":
      return labels.kindRenewal;
    default:
      return kind;
  }
}
