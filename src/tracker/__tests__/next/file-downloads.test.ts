import { expect, it } from "vitest";
import { defaultConfig, load } from "./harness";
import { assembleTracker, trackerModules } from "../../next/assemble";
import { TRACKER_FRAGMENTS } from "../../next/fragments.generated";
import type { CaptureRecord } from "../../next/kernel";

const config = {
  fileDownloads: {
    extensions: ["pdf", "zip"],
    allowedPaths: ["/docs/guide.pdf"],
    excludedPaths: ["/private/"],
    fileKeys: ["guide"],
  },
};
function activate(
  t: ReturnType<typeof load>,
  href: string,
  attrs: Record<string, string> = {},
  trusted = true,
) {
  const el = t.doc.createElement("a");
  el.setAttribute("href", href);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  const child = t.doc.createElement("span");
  el.appendChild(child);
  t.doc.body.appendChild(el);
  // Capturing the bubbling activation avoids a simulated navigation.
  el.onclick = (e) => e.preventDefault();
  const event = new t.win.MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    detail: 1,
  });
  // Use the same native-activation stand-in as the other assembled link tests.
  if (trusted) Object.defineProperty(event, "isTrusted", { value: true });
  child.dispatchEvent(event);
}
it("emits intent once per activation without sending filenames, URL secrets or private DOM metadata", async () => {
  const t = load(["fileDownloads"], {
    config,
    url: "https://example.com/source-sensitive?private=1",
    options: {
      beforeSend(row: any) {
        row.properties.inject = "bad";
        row.context.query = "bad";
        return row;
      },
    },
  });
  try {
    activate(t, "https://public.example/private/bank.zip?secret"); // excluded
    activate(
      t,
      "https://public.example/hidden-client-name.pdf?token=private#secret",
      { download: "personal-name.txt" },
    );
    activate(t, "/docs/guide.pdf?token=private");
    activate(t, "/docs/guide.pdf", { "data-insightflare-private": "" });
    activate(t, "/docs/guide.pdf", {}, false);
    activate(t, "/hidden-client-name.pdf"); // not in configured public set
    activate(t, "blob:https://example.com/secret-id", { download: "name" });
    activate(t, "data:application/pdf,private", {
      "data-insightflare-file-key": "guide",
    });
    activate(t, "https://external.example/video.mp4");
    expect(t.api().reportFileDownload("guide")).toBe(true);
    expect(t.api().reportFileDownload("secret")).toBe(false);
    const records = await t.records();
    expect(records.map((x) => x.properties)).toEqual([
      {
        host: "public.example",
        external: true,
        method: "download_attribute",
        extension: "pdf",
      },
      {
        host: "example.com",
        external: false,
        method: "link",
        extension: "pdf",
        path: "/docs/guide.pdf",
      },
      { external: false, method: "link", fileKey: "guide" },
      { external: false, method: "app", fileKey: "guide" },
    ]);
    for (const record of records) {
      expect(record.context).toEqual({
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      });
      expect(record.identity).toEqual({ kind: "standalone" });
    }
    expect(JSON.stringify(records)).not.toMatch(
      /client-name|token|source-sensitive|private|personal-name|secret|inject/i,
    );
  } finally {
    t.win.close();
  }
});
it("allows a host-only download attribute, keeps outbound independent, and records no URL for unkeyed blob/data", async () => {
  const t = load(["outbound", "fileDownloads"]);
  try {
    activate(t, "https://other.example/no-file-here?x=1", {
      download: "sensitive-name",
    });
    const rows = await t.records();
    expect(rows.map((x) => x.name).sort()).toEqual([
      "#file_download",
      "#outbound_click",
    ]);
    expect(rows.find((x) => x.name === "#file_download")?.properties).toEqual({
      host: "other.example",
      external: true,
      method: "download_attribute",
    });
    expect(
      rows.find((x) => x.name === "#outbound_click")?.properties,
    ).toMatchObject({ domain: "other.example" });
  } finally {
    t.win.close();
  }
});

const linkConfig = {
  ...config,
  contactLinks: { channels: ["email"], keys: [] },
  shareTracking: { channels: ["copy_link"], keys: [] },
  internalLinks: { paths: ["/plain", "/docs/guide.pdf"], hosts: [], keys: [] },
  elementClick: { markers: [{ key: "guide" }] },
};
const family = [
  "internalLinks",
  "shareTracking",
  "outbound",
  "contactLinks",
  "elementClick",
  "fileDownloads",
] as const;
const marked = {
  "data-insightflare-contact": "email",
  "data-insightflare-share": "copy_link",
};

it("uses one eligible new link category without suppressing independent outbound and element observations", async () => {
  const options = { disable: [] as string[] };
  const t = load(family, { config: linkConfig, options });
  try {
    activate(t, "https://other.example/file.pdf", {
      ...marked,
      download: "",
      "data-insightflare-click": "guide",
    });
    activate(t, "/plain", marked);
    activate(t, "/plain", { ...marked, "data-insightflare-contact": "phone" });
    activate(t, "/plain");
    options.disable = ["fileDownloads"];
    activate(t, "/docs/guide.pdf", marked);
    options.disable = ["fileDownloads", "contactLinks"];
    activate(t, "/docs/guide.pdf", marked);
    options.disable = ["fileDownloads", "contactLinks", "shareTracking"];
    activate(t, "/docs/guide.pdf", { download: "" });
    const names = (await t.records()).map((x) => x.name);
    expect(names.slice(0, 3).sort()).toEqual([
      "#element_click",
      "#file_download",
      "#outbound_click",
    ]);
    expect(names.slice(3)).toEqual([
      "#contact_click",
      "#share",
      "#internal_click",
      "#contact_click",
      "#share",
    ]);
  } finally {
    t.win.close();
  }
});

it("does not fall through to a lower category after beforeSend vetoes an otherwise matched download", async () => {
  const seen: string[] = [];
  const t = load(family, {
    config: linkConfig,
    options: {
      beforeSend(row: CaptureRecord) {
        if (row.kind === "event") seen.push(row.name);
        return row.kind === "event" && row.name === "#file_download"
          ? null
          : row;
      },
    },
  });
  try {
    activate(t, "/docs/guide.pdf", marked);
    expect(seen).toEqual(["#file_download"]);
    expect(await t.records()).toEqual([]);
  } finally {
    t.win.close();
  }
});

it("includes only the shared listener and selected link classifiers", () => {
  expect(trackerModules(["fileDownloads"])).toEqual([
    "kernel",
    "listen",
    "observation",
    "linkActivation",
    "fileDownloads",
    "boot",
  ]);
  expect(trackerModules([])).not.toContain("linkActivation");
  const script = assembleTracker(TRACKER_FRAGMENTS, ["fileDownloads"], {
    ...defaultConfig(["fileDownloads"]),
    ...linkConfig,
  });
  expect(script).toContain(TRACKER_FRAGMENTS.linkActivation);
  expect(script).not.toMatch(
    /contactLinks|shareTracking|internalLinks|#contact_click|#share|#internal_click/,
  );
});

it("rejects before observing when pending, opted out or disabled and does not ship disabled configuration", async () => {
  for (const mode of ["pending", "disabled", "dnt", "gpc", "off", "veto"]) {
    const t = load(["fileDownloads"], {
      config,
      doNotTrack: mode === "dnt" ? "1" : undefined,
      before(win) {
        if (mode === "gpc")
          Object.defineProperty(win.navigator, "globalPrivacyControl", {
            value: true,
          });
      },
      options:
        mode === "off"
          ? { disable: ["fileDownloads"] }
          : mode === "veto"
            ? { beforeSend: () => null }
            : {
                mode:
                  mode === "pending" || mode === "disabled" ? mode : "active",
              },
    });
    try {
      activate(t, "/docs/guide.pdf");
      expect(t.api().reportFileDownload("guide")).toBe(false);
      expect(await t.records()).toEqual([]);
    } finally {
      t.win.close();
    }
  }
  expect(
    assembleTracker(TRACKER_FRAGMENTS, [], { ...defaultConfig([]), ...config }),
  ).not.toMatch(/fileDownloads|#file_download|guide\.pdf/);
});
