import {
  type ConversationPlace,
  PLACE_PAGES,
  type PlacePage,
} from "@/lib/ai/conversations";
import { parseGeoLocationValue } from "@/lib/analytics/geo-location";
import {
  normalizePagePath,
  PAGE_DETAIL_QUERY_PARAM,
} from "@/lib/dashboard/page-detail";

type Item = NonNullable<ConversationPlace["item"]>;
type Setting = NonNullable<ConversationPlace["settings"]>[number];

/** Longer names are of no use, and would be refused with the question. */
const MAX_NAME = 500;
const fits = (text: string | null | undefined): text is string =>
  Boolean(text?.trim()) && text!.length <= MAX_NAME;

/** The parameters of each report that change its numbers. */
const SETTINGS: Partial<
  Record<PlacePage, Readonly<Record<string, Setting["name"]>>>
> = {
  attribution: {
    conversion: "conversion",
    model: "model",
    lookback: "lookback_days",
    counting: "counting",
  },
  paths: { start: "start", end: "end", steps: "steps" },
};
/** Details that are not about a visitor, a session or an order. */
const DETAILS: Partial<Record<PlacePage, Item["kind"]>> = {
  events: "event",
  goals: "goal",
  funnels: "funnel",
};

function itemOf(page: PlacePage, search: URLSearchParams): Item | undefined {
  const kind = DETAILS[page];
  if (kind) {
    const name = search.get("detail");
    return fits(name) ? { kind, name } : undefined;
  }
  if (page === "pages") {
    const name = normalizePagePath(search.get(PAGE_DETAIL_QUERY_PARAM));
    return fits(name) ? { kind: "page", name } : undefined;
  }
  const at =
    page === "geo" ? parseGeoLocationValue(search.get("location")) : null;
  if (!at) return undefined;
  const { level, countryCode: country } = at;
  if (level === "country") return { kind: "country", name: country };
  const name = level === "region" ? at.regionName : at.localityName;
  return fits(name)
    ? { kind: level === "region" ? "region" : "city", name, country }
    : undefined;
}

/** Whether something is open in a layer above the page and the panel. */
export const isCovered = (search: URLSearchParams): boolean =>
  search.has("detail") || search.has(PAGE_DETAIL_QUERY_PARAM);

/** The ID of the dashboard that an address shows. */
export const dashboardIdOf = (pathname: string): string | undefined =>
  /^\/[^/]+\/app\/(?:[^/]+\/)?dashboards\/([^/]+)\/?$/.exec(pathname)?.[1];

/**
 * What a question can mean with "this", from the parts of the address that are
 * known here. The overview of a site says no more than the site itself.
 */
export function placeOf(
  pathname: string,
  search: URLSearchParams,
  dashboard?: { name: string; cards: readonly string[] },
): ConversationPlace | null {
  if (dashboardIdOf(pathname)) {
    if (!fits(dashboard?.name)) return null;
    const cards = dashboard.cards.filter(fits).slice(0, 40);
    return {
      page: "dashboard",
      item: { kind: "dashboard", name: dashboard.name },
      ...(cards.length > 0 && { cards }),
    };
  }
  const report = /^\/[^/]+\/app\/[^/]+\/[^/]+\/([^/]+)\/?$/.exec(pathname)?.[1];
  const page = PLACE_PAGES.find((item) => item === report);
  if (!page || page === "dashboard" || page === "overview") return null;
  const item = itemOf(page, search);
  const settings = Object.entries(SETTINGS[page] ?? {}).flatMap(
    ([param, name]) => {
      const value = search.get(param);
      return fits(value) ? [{ name, value }] : [];
    },
  );
  return {
    page,
    ...(item && { item }),
    ...(settings.length > 0 && { settings }),
  };
}
