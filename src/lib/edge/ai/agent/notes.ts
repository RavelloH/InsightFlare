import { currencyExponent } from "@insightflare/sdk-core/currencies";

import {
  listInsights,
  readInsightGoalNames,
} from "@/lib/edge/insights/insight-store";
import { createSiteAnnotationsStore } from "@/lib/edge/sites/annotations-store";
import type { Env } from "@/lib/edge/types";
import { causeOfSignal, type InsightCause } from "@/lib/insights/cause";

import { round } from "./cli-read";
import type { CliRange, Ranges } from "./ranges";
import type { CliTable, CliValue } from "./table";

const DAY_MS = 86_400_000;

const oneLine = (text: string) => text.replace(/[\s|]+/g, " ").trim();

const dayText = (day: number) =>
  new Date(day * DAY_MS).toISOString().slice(0, 10);

const SHARES = ["goal", "bounceRate", "unknownCountry", "engagement"];

/** A number with its unit; small rates must not round to nothing. */
function amountText(metric: string, name: string, value: number): string {
  // Amounts are kept in minor units of their currency.
  if (metric === "revenue")
    return `${round(value / 10 ** (currencyExponent(name) ?? 0), 2)} ${name}`;
  if (SHARES.includes(metric)) return `${Number(value.toPrecision(3))}%`;
  if (metric === "duration") return `${round(value, 1)}s`;
  if (metric === "cls") return String(round(value, 3));
  if (metric === "lcp" || metric === "inp" || metric === "ttfb")
    return `${round(value, 0)}ms`;
  return String(round(value, 1));
}

function causeText(cause: InsightCause | undefined): string {
  if (!cause) return "";
  const { items, page } = cause;
  return [
    ...items.map(
      ({ metric, name, value, expected }) =>
        `mostly from ${metric} ${name || "direct"} ${round(value, 1)}, usual ${round(expected, 1)}`,
    ),
    ...(page
      ? [`mostly on page ${page.name} (${page.value} of ${page.total})`]
      : []),
  ].join("; ");
}

/** What people wrote down for a site, and the changes that were found in it. */
export async function readNotes(
  env: Env,
  siteId: string,
  { from, to }: CliRange,
  limit: number,
  ranges: Ranges,
  cut: () => void,
): Promise<CliTable> {
  const calendarDay = (at: number) =>
    Date.parse(`${ranges.dayOf(at)}T00:00:00Z`) / DAY_MS;
  const [annotations, insights] = await Promise.all([
    createSiteAnnotationsStore(env.DB).list(siteId, { from, to, limit }),
    listInsights(env, siteId, {
      limit,
      fromDay: calendarDay(from),
      toDay: calendarDay(to - 1) + 1,
    }),
  ]);
  if (annotations.next || insights.next) cut();
  const goals = await readInsightGoalNames(env, siteId, insights.items);
  const rows: CliValue[][] = [
    ...annotations.items.map(({ occurredAt, title, description }) => [
      ranges.timeOf(occurredAt),
      "note",
      oneLine(description ? `${title}: ${description}` : title),
    ]),
    ...insights.items.map((item) => [
      item.startDay === item.lastDay
        ? dayText(item.startDay)
        : `${dayText(item.startDay)}..${dayText(item.lastDay)}`,
      "change",
      oneLine(
        [
          item.signals
            .slice(0, 4)
            .map((signal) => {
              const { metric, name, value, expected, window, day } = signal;
              const what = metric === "goal" ? (goals[name] ?? "") : name;
              const compared =
                metric === "engagement" ? "other sources" : "usual";
              const bound = signal.atMost ? "at most " : "";
              return `${metric}${what ? ` ${what}` : ""} ${bound}${amountText(metric, name, value)}, ${compared} ${amountText(metric, name, expected)} (${window} ending ${dayText(day)})`;
            })
            .join("; "),
          causeText(causeOfSignal(item.cause, item.signals[0]!)),
          item.untracked ? "no longer tracked" : item.status,
          item.automated ? "looks automated" : "",
          item.handling ? `marked as ${item.handling} by the team` : "",
        ]
          .filter(Boolean)
          .join("; "),
      ),
    ]),
  ].sort((a, b) => a[0]!.localeCompare(b[0]!));
  return {
    columns: ["when", "kind", "text"].map((name) => ({ name, key: true })),
    rows,
  };
}
