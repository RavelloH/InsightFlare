import { useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Clickable } from "@insightflare/ui/clickable";

import {
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import {
  serializeDashboardSearchParams,
  withDashboardFilterSearchParams,
} from "@/lib/dashboard/filter-state";
import type { VisitorIdentity } from "@/lib/dashboard/visitor-identity";
import type {
  FilterDocument,
  FilterExpression,
  FilterFieldId,
} from "@/lib/filter-contract";

function isEuExclusion(node: FilterExpression): boolean {
  return (
    node.kind === "condition" &&
    node.target.kind === "field" &&
    node.target.field === "geo.isEU" &&
    node.operator === "eq" &&
    node.value === false
  );
}

export function excludesEu({ root }: FilterDocument): boolean {
  if (!root) return false;
  return root.kind === "and"
    ? root.children.some(isEuExclusion)
    : isEuExclusion(root);
}

export function withoutEuVisitors(document: FilterDocument): FilterDocument {
  const condition: FilterExpression = {
    kind: "condition",
    target: { kind: "field", field: "geo.isEU" as FilterFieldId },
    operator: "eq",
    value: false,
  };
  const { root } = document;
  return {
    ...document,
    root: root ? { kind: "and", children: [root, condition] } : condition,
  };
}

/** A property of the site, so it stays while another report loads. */
export function useSiteVisitorIdentity(
  siteId: string,
  loaded: VisitorIdentity | undefined,
): VisitorIdentity | undefined {
  const [known, setKnown] = useState<{
    siteId: string;
    identity: VisitorIdentity;
  }>();
  if (loaded && (known?.siteId !== siteId || known.identity !== loaded))
    setKnown({ siteId, identity: loaded });
  return known?.siteId === siteId ? known.identity : undefined;
}

/** Says what daily visitor IDs hide, and offers to leave EU visitors out. */
export function VisitorIdentityNotice({
  identity,
  daily,
  dailyEu,
  excludeLabel,
  filters,
  pathname,
}: {
  readonly identity: VisitorIdentity | undefined;
  readonly daily: string;
  readonly dailyEu: string;
  readonly excludeLabel: string;
  readonly filters: FilterDocument;
  readonly pathname: string;
}) {
  const searchParams = useLiveSearchParams();
  // With EU visitors filtered out there is nothing left to warn about.
  const text =
    identity === "daily"
      ? daily
      : identity === "dailyEu" && !excludesEu(filters)
        ? dailyEu
        : null;
  const excludeEu = () => {
    const next = serializeDashboardSearchParams(
      withDashboardFilterSearchParams(
        new URLSearchParams(searchParams.toString()),
        withoutEuVisitors(filters),
      ),
    );
    replaceUrlWithoutNavigation(next ? `${pathname}?${next}` : pathname);
  };
  return (
    <AutoResizer initial={false} duration={0.2}>
      <AutoTransition
        initial={false}
        duration={0.18}
        type="fade"
        transitionKey={text ?? "none"}
      >
        {text ? (
          <p className="pt-3 text-sm text-muted-foreground">
            {text}
            {identity === "dailyEu" ? (
              <Clickable
                className="ml-2 inline text-foreground underline underline-offset-4"
                onClick={excludeEu}
              >
                {excludeLabel}
              </Clickable>
            ) : null}
          </p>
        ) : null}
      </AutoTransition>
    </AutoResizer>
  );
}
