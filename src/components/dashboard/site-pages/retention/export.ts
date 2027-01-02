import type { RetentionViewModel } from "@insightflare/product-ui/retention";
import { buildCsv } from "@insightflare/product-ui/tabbed-table";

import type { AppMessages } from "@/lib/i18n/messages";

export interface RetentionExportSide {
  /** Names the side when two are compared. */
  readonly name?: string;
  readonly viewModel: RetentionViewModel;
}

/** One line per observed cohort and period, with the counts behind the rate. */
export function buildRetentionCsv(
  sides: readonly RetentionExportSide[],
  labels: AppMessages["retention"],
  timeZone: string,
  /** Heads the side names, which are always written when given. */
  sideHeading?: string,
): string {
  // Year first, so spreadsheets sort and parse it.
  const date = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const compared = sides.length > 1 || sideHeading !== undefined;
  return buildCsv([
    [
      ...(compared ? [sideHeading ?? labels.exportRange] : []),
      labels.cohortDate,
      labels.cohortSize,
      labels.exportPeriod,
      labels.visitorsDetail,
      labels.rateDetail,
      labels.exportComplete,
    ],
    ...sides.flatMap(({ name, viewModel }) =>
      viewModel.cohorts.flatMap((cohort) =>
        cohort.cells
          .filter((cell) => cell.available)
          .map((cell) => [
            ...(compared ? [name] : []),
            date.format(cohort.bucket),
            cohort.size,
            cell.index,
            cell.visitors,
            cell.rate.toFixed(4),
            cell.partial ? labels.exportNo : labels.exportYes,
          ]),
      ),
    ),
  ]);
}
