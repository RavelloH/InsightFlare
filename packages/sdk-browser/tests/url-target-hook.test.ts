import { expect, it, vi } from "vitest";

import { acceptsFileDownload } from "@insightflare/sdk-config/file-download";
import { permitsLinkEvent } from "@insightflare/sdk-config/link-observations";
import { assembleTracker } from "../src/assemble";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";
import { BASE_CONFIG, load } from "./harness";

const internalLinks = {
  paths: ["/priced", "/public-alias", "/archive.pdf"],
  hosts: ["approved.example.test"],
  keys: [],
};
const fileDownloads = {
  extensions: ["pdf", "zip"],
  allowedPaths: [
    "/guide.pdf",
    "/alias.pdf",
    "/alias.zip",
    "/private/hidden.pdf",
  ],
  excludedPaths: ["/private/"],
  fileKeys: ["opaque"],
};
const config = {
  allowPageUrlHook: true as const,
  internalLinks,
  fileDownloads,
};
const activate = (
  t: ReturnType<typeof load>,
  href: string,
  fileKey?: string,
  trusted = true,
) => {
  const a = t.doc.createElement("a");
  a.setAttribute("href", href);
  if (fileKey) a.setAttribute("data-insightflare-file-key", fileKey);
  t.doc.body.append(a);
  a.onclick = (e) => e.preventDefault();
  const e = new t.win.MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    button: 0,
    detail: 1,
  });
  Object.defineProperty(e, "isTrusted", { value: trusted });
  a.dispatchEvent(e);
  expect(a.getAttribute("href")).toBe(href);
};

it("rewrites only already approved internal/download paths within their origin and projection", async () => {
  const hook = vi.fn((u: URL, context: Readonly<{ type: string }>) => {
    expect(u.search + u.hash + u.username + u.password).toBe("");
    expect(Object.isFrozen(context)).toBe(true);
    u.pathname = context.type === "internal" ? "/public-alias" : "/alias.pdf";
    return u;
  });
  const t = load(["internalLinks", "fileDownloads"], {
    config,
    options: { transformUrl: hook },
  });
  try {
    activate(t, "/priced?token=neverShow#secret");
    activate(t, "https://approved.example.test/priced?token=neverShow#secret");
    activate(t, "/guide.pdf?token=neverShow#secret");
    // Non-approved URLs and opaque/host-only downloads never reach the hook.
    activate(t, "/unapproved");
    activate(t, "/private/hidden.pdf?token=neverShow");
    activate(t, "https://not-approved.example.test/priced?private");
    activate(t, "https://example.com:9443/guide.pdf?private");
    activate(t, "/guide.pdf?untrusted", undefined, false);
    activate(t, "/guide.pdf?opaqueSecret", "opaque");
    expect(hook.mock.calls.map(([u, c]) => [u.origin, c.type])).toEqual([
      ["https://example.com", "internal"],
      ["https://approved.example.test", "internal"],
      ["https://example.com", "download"],
    ]);
    const rows = await t.records();
    expect(
      rows.map((r) => [r.name, r.properties.path ?? r.properties.fileKey]),
    ).toEqual([
      ["#internal_click", "/public-alias"],
      ["#internal_click", "/public-alias"],
      ["#file_download", "/alias.pdf"],
      ["#file_download", "opaque"],
    ]);
    expect(rows[1].properties.host).toBe("approved.example.test");
    for (const r of rows) {
      expect(
        r.name === "#internal_click"
          ? permitsLinkEvent("internalLinks", internalLinks, r.properties)
          : acceptsFileDownload(fileDownloads, r.properties, "example.com"),
      ).toBe(true);
    }
    expect(t.sent.every((x) => x.init?.referrerPolicy === "no-referrer")).toBe(
      true,
    );
    expect(JSON.stringify(rows)).not.toMatch(
      /neverShow|token|secret|guide[.]pdf/,
    );
  } finally {
    await t.win.happyDOM.close();
  }
});

it.each([
  null,
  "https://unapproved.example.test/public-alias",
  "/unapproved",
  "/public-alias?new=sensitive",
  "/public-alias#new",
  "/archive.pdf",
  "/private/hidden.pdf",
  "/alias.zip",
])(
  "drops unsafe results rather than sending raw protected targets: %s",
  async (out) => {
    const t = load(["internalLinks", "fileDownloads"], {
      config,
      options: { transformUrl: () => out },
    });
    try {
      activate(t, "/priced?secret");
      activate(t, "/guide.pdf?secret");
      expect(await t.records()).toEqual([]);
    } finally {
      await t.win.happyDOM.close();
    }
  },
);

it("keeps scope-specific validators off absent the selected feature, and fails closed without issued support", async () => {
  const opted = { ...BASE_CONFIG, ...config };
  const pageOnly = assembleTracker(TRACKER_FRAGMENTS, [], opted);
  expect(pageOnly).toContain(TRACKER_FRAGMENTS.kernelUrlHook);
  expect(pageOnly).not.toContain(TRACKER_FRAGMENTS.kernelUrlTargets);
  const alone = assembleTracker(TRACKER_FRAGMENTS, ["internalLinks"], opted);
  expect(alone).toContain(TRACKER_FRAGMENTS.internalLinksUrlHook);
  expect(alone).not.toContain(TRACKER_FRAGMENTS.fileDownloadsUrlHook);
  const t = load(["internalLinks", "fileDownloads"], {
    config: { ...config, allowPageUrlHook: undefined },
    options: { transformUrl: vi.fn(() => "/public-alias") },
  });
  try {
    expect(t.code).not.toContain(TRACKER_FRAGMENTS.kernelUrlTargets);
    activate(t, "/priced?secret");
    activate(t, "/guide.pdf?secret");
    expect(await t.records()).toEqual([]);
  } finally {
    await t.win.happyDOM.close();
  }
});

it("a revoking developer callback cannot re-enter capture or submit the original", async () => {
  const options = { mode: "active", transformUrl: vi.fn() };
  const t = load(["internalLinks"], { config, options });
  try {
    options.transformUrl.mockImplementation(() => {
      expect(t.api().track("reentrant")).toBe(false);
      options.mode = "disabled";
      return "/public-alias";
    });
    activate(t, "/priced");
    expect(options.transformUrl).toHaveBeenCalledTimes(1);
    expect(await t.records()).toEqual([]);
  } finally {
    await t.win.happyDOM.close();
  }
});

it("projects collection and hook copies without merging SPA route identities", async () => {
  const prior = "https://external.test/source?source=original";
  const raw =
    "https://example.com/start?utm_source=sample&private=url-fixture-one#panel=report&private=hash-fixture";
  const hook = vi.fn((url: URL) => url);
  const t = load(["spa"], {
    url: raw,
    config: {
      allowPageUrlHook: true,
      urlParameterPolicy: {
        query: { mode: "allow", keep: ["utm_source"], redact: [] },
        hash: { mode: "allow", keep: ["panel"], redact: [] },
      },
    },
    options: { transformUrl: hook },
    before: (win) =>
      Object.defineProperty(win.document, "referrer", { value: prior }),
  });
  try {
    t.api().page();
    t.api().track("first");
    expect(t.win.location.href).toBe(raw);
    t.win.history.pushState(
      {},
      "",
      "/start?utm_source=sample&private=url-fixture-two#panel=report&private=hash-fixture",
    );
    t.api().track("second");
    const records = await t.records();
    expect(records.map((r) => r.kind)).toEqual([
      "pageview",
      "event",
      "pageview",
      "event",
    ]);
    expect(records[2].previousVisitId).toBe(records[0].visitId);
    expect(records[2].visitId).not.toBe(records[0].visitId);
    for (const r of records)
      expect(r.context).toMatchObject({
        query: "?utm_source=sample",
        hash: "#panel=report",
      });
    expect(records[0].context.referrerUrl).toBe(prior);
    expect(records[2].context.referrerUrl).toBe(
      "https://example.com/start?utm_source=sample#panel=report",
    );
    expect(hook.mock.calls.map(([u]) => u.href)).toEqual([
      "https://example.com/start?utm_source=sample#panel=report",
      "https://example.com/start?utm_source=sample#panel=report",
    ]);
    expect(JSON.stringify(records)).not.toContain("fixture");
    expect(
      t.sent.every((send) => send.init?.referrerPolicy === "no-referrer"),
    ).toBe(true);
    expect(t.win.location.href).toContain("url-fixture-two");
  } finally {
    await t.win.happyDOM.close();
  }
});

it("keeps the old script exactly when both global URL switches remove configured policy fields", () => {
  const base = { ...BASE_CONFIG, query: false, hash: false };
  expect(
    assembleTracker(TRACKER_FRAGMENTS, ["spa"], {
      ...base,
      urlParameterPolicy: {
        query: { mode: "allow", keep: ["query-fixture"], redact: [] },
        hash: { mode: "remove", remove: ["hash-fixture"], redact: [] },
      },
    }),
  ).toBe(assembleTracker(TRACKER_FRAGMENTS, ["spa"], base));
});
