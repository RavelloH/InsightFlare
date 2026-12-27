/** How the pages of a site are grouped in its header. Addresses do not change:
 * a group opens its first page and lists the others in a second row. */
const SITE_NAVIGATION = [
  { key: "overview", sections: ["overview"] },
  { key: "realtime", sections: ["realtime"] },
  { key: "insights", sections: ["insights"] },
  {
    key: "traffic",
    sections: ["pages", "referrers", "campaigns", "attribution", "patterns"],
  },
  {
    key: "audience",
    sections: [
      "visitors",
      "sessions",
      "paths",
      "retention",
      "geo",
      "devices",
      "browsers",
    ],
  },
  { key: "events", sections: ["events"] },
  { key: "conversions", sections: ["funnels", "goals", "revenue"] },
  { key: "performance", sections: ["performance"] },
  { key: "settings", sections: ["settings"] },
] as const;

type SiteNavigationGroup = (typeof SITE_NAVIGATION)[number]["key"];
export type SiteNavigationSection =
  (typeof SITE_NAVIGATION)[number]["sections"][number];

/** Group the pages that are available here, for example on a public link. */
export function groupSiteSections<
  T extends { key: SiteNavigationSection; href: string },
>(available: readonly T[], current: string) {
  const groups = SITE_NAVIGATION.flatMap(({ key, sections }) => {
    const pages = sections.flatMap((section) =>
      available.filter((page) => page.key === section),
    );
    return pages.length ? [{ key, pages }] : [];
  });
  const open = groups.find(({ pages }) =>
    pages.some((page) => page.key === current),
  );
  return {
    tabs: groups.map((group) => ({
      key: group.key satisfies SiteNavigationGroup,
      href: group.pages[0]!.href,
      active: group === open,
    })),
    /** The second row. Groups with one page do not need it. */
    pages: open && open.pages.length > 1 ? open.pages : [],
    group: open?.key,
  };
}
