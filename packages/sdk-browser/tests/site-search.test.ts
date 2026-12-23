import { expect, it } from "vitest";

import type { SiteSearchConfig } from "@insightflare/sdk-config/site-search";
import { assembleTracker } from "../src/assemble";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";
import { BASE_CONFIG, load } from "./harness";

const config: SiteSearchConfig = {
  searchKeys: ["docs"],
  routes: [
    { path: "/search", mode: "url", queryKeys: ["q"], searchKey: "docs" },
  ],
  terms: [],
};

it("reports one URL presence from the exact configured route and never reads a query value", async () => {
  const options = { config: { siteSearch: config } };
  for (const [pathname, expected] of [
    ["/search?q=someone@example.com&user=Secret#Private", true],
    ["/search?other=Unapproved", false],
    ["/search/nested?q=Unapproved", false],
  ] as const) {
    const t = load(["siteSearch"], {
      ...options,
      url: "https://example.com" + pathname,
    });
    try {
      const records = await t.records();
      if (!expected) {
        expect(records).toEqual([]);
        continue;
      }
      expect(records).toHaveLength(1);
      expect(records[0].context).toEqual({
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      });
      expect(records[0].properties).toEqual({
        method: "url",
        state: "unknown",
        searchKey: "docs",
      });
      expect(t.sent[0].init?.referrerPolicy).toBe("no-referrer");
      expect(JSON.stringify(records)).not.toMatch(/someone|Secret|Private/);
      expect(
        t.api().reportSiteSearch({
          executionKey: "same_search",
          searchKey: "docs",
          resultCount: 0,
        }),
      ).toBe(false);
      expect(await t.records()).toHaveLength(1);
    } finally {
      t.win.close();
    }
  }
});

it("supports distinct searches on the same SPA route and aliases only explicit, approved app or form terms", async () => {
  const rules: SiteSearchConfig = {
    ...config,
    routes: [{ ...config.routes[0], mode: "app" }],
    terms: [{ term: "pricing guide", alias: "pricing_help" }],
  };
  const t = load(["siteSearch"], {
    config: { siteSearch: rules },
    url: "https://example.com/search?q=not-approved",
  });
  try {
    const report = t.api().reportSiteSearch;
    expect(
      report({
        executionKey: "form_one",
        method: "form",
        searchKey: "docs",
        resultCount: 0,
        keyword: " PRICING GUIDE ",
      }),
    ).toBe(true);
    expect(
      report({
        executionKey: "form_one",
        method: "form",
        searchKey: "docs",
        resultCount: 0,
      }),
    ).toBe(false);
    expect(
      report({
        executionKey: "app_two",
        searchKey: "docs",
        resultCount: 17,
        keyword: " jane@example.com ",
      }),
    ).toBe(true);
    expect(
      report({ executionKey: "app_three", keyword: "unique private value" }),
    ).toBe(true);
    expect(report({ executionKey: "app_four", searchKey: "private" })).toBe(
      false,
    );
    expect(report({ executionKey: "app_five", resultCount: 10001 })).toBe(
      false,
    );
    const rows = await t.records();
    expect(rows.map((row) => row.properties)).toEqual([
      {
        method: "form",
        searchKey: "docs",
        resultCount: 0,
        state: "no_results",
        query: "pricing_help",
      },
      { method: "app", searchKey: "docs", resultCount: 17, state: "results" },
      { method: "app", state: "unknown" },
    ]);
    expect(JSON.stringify(rows)).not.toMatch(
      /pricing guide|private value|example.com\\s*@|jane|form_one|not-approved/,
    );
  } finally {
    t.win.close();
  }
});

it("never replays an unauthorized URL and discards observations on synchronous hook revocation", async () => {
  for (const kind of ["pending", "dnt", "gpc", "off", "revoke"]) {
    const t = load(["siteSearch"], {
      config: { siteSearch: config },
      readyState: "loading",
      url: "https://example.com/search?q=secret",
      doNotTrack: kind === "dnt" ? "1" : undefined,
      before(win) {
        if (kind === "gpc")
          Object.defineProperty(win.navigator, "globalPrivacyControl", {
            value: true,
          });
      },
      options:
        kind === "pending"
          ? { mode: "pending" }
          : kind === "off"
            ? { disable: ["siteSearch"] }
            : {},
    });
    try {
      if (kind === "pending") t.api().setMode("active");
      if (kind === "revoke")
        Reflect.set(t.win, "insightflareOptions", {
          beforeSend: (row: unknown) => {
            t.api().setMode("disabled");
            return row;
          },
        });
      t.domReady();
      expect(await t.records()).toEqual([]);
    } finally {
      t.win.close();
    }
  }
  const off = assembleTracker(TRACKER_FRAGMENTS, [], {
    ...BASE_CONFIG,
    siteSearch: config,
  });
  expect(off).not.toMatch(
    /siteSearch|reportSiteSearch|#site_search|no-referrer/,
  );
});
