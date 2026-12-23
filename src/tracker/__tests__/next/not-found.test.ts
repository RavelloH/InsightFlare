import type { Window } from "happy-dom";
import { describe, expect, it } from "vitest";

import { load } from "./harness";

describe("opt-in 404 browser observations", () => {
  it("emits one minimal observation per accepted view and grants beforeSend veto only", async () => {
    const t = load(["pageview", "notFound"], {
      url: "https://example.com/missing?email=user#private",
      options: {
        beforeSend(record: any) {
          if (record.name === "#404") {
            record.context.query = "private";
            record.context.pathname = "/invalid";
            record.properties.secret = "not permitted";
          }
          return record;
        },
      },
      before(win) {
        win.document.body.setAttribute("data-insightflare-not-found", "");
      },
    });
    try {
      const records = () =>
        t.records().then((rows) => rows.filter((row) => row.name === "#404"));
      expect(await records()).toMatchObject([
        {
          context: { hostname: "example.com", pathname: "/missing" },
          identity: { kind: "visit" },
          properties: { status: 404, detection: "marker" },
        },
      ]);
      const [first] = await records();
      expect(first.context).toEqual({
        hostname: "example.com",
        pathname: "/missing",
      });
      expect(first.properties).toEqual({ status: 404, detection: "marker" });
      expect(t.api().reportNotFound()).toBe(false);
      t.api().page();
      expect(await records()).toHaveLength(1);
    } finally {
      t.win.close();
    }
  });

  it("requires an approved route, active collection, and no DNT/GPC signal", async () => {
    for (const spec of [
      { url: "https://example.com/private?secret=1" },
      { url: "https://example.com/missing", doNotTrack: "1" },
      {
        url: "https://example.com/missing",
        before(win: Window) {
          Object.defineProperty(win.navigator, "globalPrivacyControl", {
            value: true,
          });
        },
      },
      { url: "https://example.com/missing", options: { mode: "pending" } },
      {
        url: "https://example.com/missing",
        options: { beforeSend: () => null },
      },
      {
        url: "https://example.com/missing",
        options: { disable: ["notFound"] },
      },
    ]) {
      const t = load(["notFound"], spec);
      try {
        expect(t.api().reportNotFound()).toBe(false);
        expect(await t.records()).toEqual([]);
      } finally {
        t.win.close();
      }
    }
  });

  it("uses the explicit router signal if supplied before automatic detection", async () => {
    const t = load(["notFound"], { url: "https://example.com/missing" });
    try {
      expect(t.api().reportNotFound()).toBe(true);
      expect(await t.records()).toMatchObject([
        {
          name: "#404",
          properties: { status: 404, detection: "router" },
          identity: { kind: "standalone" },
        },
      ]);
    } finally {
      t.win.close();
    }
  });

  it("prefers reliable document status and counts distinct same-URL app views", async () => {
    const t = load(["notFound"], {
      url: "https://example.com/missing",
      navigationStatus: 404,
    });
    try {
      expect(t.api().reportNotFound("first")).toBe(true);
      expect(t.api().reportNotFound("first")).toBe(false);
      expect(t.api().reportNotFound("second")).toBe(true);
      expect(t.api().reportNotFound("second")).toBe(false);
      expect((await t.records()).map((row) => row.properties)).toEqual([
        { status: 404, detection: "http_status" },
        { status: 404, detection: "router" },
      ]);
    } finally {
      t.win.close();
    }
  });

  it("does not leak URLs when explicit or marked errors are reported without paths", async () => {
    const config = {
      notFound: [],
      pathless404: "/__insightflare_path_withheld__",
    };
    const t = load(["notFound"], {
      config,
      url: "https://example.com/private-user?email=secret#fragment",
    });
    const marked = load(["notFound"], {
      config,
      url: "https://example.com/another-private-path",
      before(win) {
        win.document.body.setAttribute("data-insightflare-not-found", "");
      },
    });
    try {
      expect(await t.records()).toEqual([]);
      expect(t.api().reportNotFound("first")).toBe(true);
      expect(t.api().reportNotFound("first")).toBe(false);
      expect(t.api().reportNotFound("second")).toBe(true);
      const rows = await t.records();
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.context).toEqual({
          hostname: "example.com",
          pathname: config.pathless404,
        });
        expect(row.identity).toEqual({ kind: "standalone" });
        expect(row.properties).toEqual({ status: 404, detection: "router" });
      }
      expect(JSON.stringify(rows)).not.toMatch(
        /private-user|secret|fragment|first|second/,
      );
      expect(await marked.records()).toMatchObject([
        {
          properties: { status: 404, detection: "marker" },
          context: { pathname: config.pathless404 },
        },
      ]);
      expect(marked.api().reportNotFound()).toBe(false);
    } finally {
      t.win.close();
      marked.win.close();
    }
  });

  it("ships neither module nor allowlist for disabled 404", () => {
    const t = load([], { config: { notFound: ["/private-config"] } });
    try {
      expect(t.api().reportNotFound).toBeUndefined();
      expect(t.code).not.toContain("/private-config");
      expect(t.code).not.toContain("#404");
    } finally {
      t.win.close();
    }
  });
});
