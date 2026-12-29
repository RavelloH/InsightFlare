import {
  DEFAULT_ANCHOR,
  DEFAULT_CONTACT_LINKS,
  DEFAULT_FILE_DOWNLOADS,
  DEFAULT_INTERNAL_LINKS,
  DEFAULT_OUTBOUND,
  DEFAULT_SHARE_TRACKING,
} from "@insightflare/sdk-config/link-plugins";
import { afterEach, describe, expect, it, vi } from "vitest";

import { assembleTracker, trackerModules } from "../src/assemble";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";
import { defaultConfig, load, type LoadOptions } from "./harness";

const LINKS = [
  "outbound",
  "fileDownloads",
  "contactLinks",
  "shareTracking",
  "anchorNavigation",
  "internalLinks",
] as const;
type Plugin = (typeof LINKS)[number];

const open: ReturnType<typeof load>[] = [];
afterEach(async () => {
  for (const page of open.splice(0)) await page.win.happyDOM.close();
});

function visit(plugins: readonly Plugin[] = LINKS, options: LoadOptions = {}) {
  const page = load([...plugins], {
    url: "https://example.com/docs/start?x=1",
    ...options,
  });
  open.push(page);
  return page;
}
type Page = ReturnType<typeof visit>;

interface Click {
  type?: string;
  button?: number;
  ctrlKey?: boolean;
  trusted?: boolean;
}
/** Click the first element with an id "x", or else the first link. */
function press(page: Page, html: string, init: Click = {}) {
  page.doc.body.innerHTML = html;
  const target = page.doc.querySelector("#x") ?? page.doc.querySelector("a")!;
  // Set by the page, so nothing here may navigate.
  page.doc.body.onclick = (event) => event.preventDefault();
  const event = new page.win.MouseEvent(init.type ?? "click", {
    bubbles: true,
    cancelable: true,
    composed: true,
    button: init.button ?? 0,
    ctrlKey: init.ctrlKey,
  });
  Object.defineProperty(event, "isTrusted", { value: init.trusted ?? true });
  target.dispatchEvent(event);
}
const link = (href: string, text = "Read more", attributes = "") =>
  `<a href="${href}" ${attributes}>${text}</a>`;
const events = async (page: Page) =>
  (await page.records()).map((row) => [row.name, row.properties]);

describe("which plugin counts a click", () => {
  it.each([
    ["https://other.example/a", ["#outbound_click"]],
    ["https://other.example/a.pdf", ["#outbound_click", "#file_download"]],
    ["/files/a.pdf", ["#file_download"]],
    ["mailto:me@example.com", ["#contact_click"]],
    ["https://wa.me/15551234567", ["#outbound_click", "#contact_click"]],
    ["https://wa.me/?text=hi", ["#outbound_click", "#share"]],
    [
      "https://x.com/intent/post?url=https://example.com/a",
      ["#outbound_click", "#share"],
    ],
    ["#install", ["#anchor_navigation"]],
    ["/docs/next", ["#internal_click"]],
    ["javascript:void 0", []],
    ["https://", []],
  ])("%s", async (href, names) => {
    const page = visit();
    press(page, link(href));
    expect((await events(page)).map(([name]) => name)).toEqual(names);
  });

  it("does not hand a download on to another plugin while it is switched off", async () => {
    const page = visit(["internalLinks"], {
      config: {
        internalLinks: { ...DEFAULT_INTERNAL_LINKS, files: ["pdf"] },
      },
    });
    press(page, link("/files/a.PDF"));
    press(page, link("/files/list", "List", "download"));
    press(page, link("/files/list"));
    expect(await events(page)).toEqual([
      [
        "#internal_click",
        { path: "/files/list", target: "same_tab", text: "Read more" },
      ],
    ]);
  });

  it("counts real clicks of the main and the middle button only", async () => {
    const page = visit(["internalLinks"]);
    press(page, link("/a"), { trusted: false });
    press(page, link("/b"), { type: "auxclick", button: 2 });
    press(page, link("/c"), { type: "auxclick", button: 1 });
    press(page, link("/d"), { ctrlKey: true });
    press(page, link("/e", "E", 'target="_blank"'));
    press(page, link("/f", "F", 'target="preview"'));
    expect((await events(page)).map(([, p]) => [p.path, p.target])).toEqual([
      ["/c", "new_tab"],
      ["/d", "new_tab"],
      ["/e", "new_tab"],
      ["/f", "other"],
    ]);
  });

  it("leaves private parts of a page alone, and only the text of masked ones", async () => {
    const page = visit(["internalLinks"]);
    press(page, `<p data-insightflare-ignore>${link("/a")}</p>`);
    press(page, `<p data-insightflare-private>${link("/b")}</p>`);
    press(page, `<p data-insightflare-mask>${link("/c")}</p>`);
    press(page, link("/d", "Hi <b data-insightflare-mask>Ann</b>"));
    expect(await events(page)).toEqual(
      ["/c", "/d"].map((path) => [
        "#internal_click",
        { path, target: "same_tab" },
      ]),
    );
  });

  it("finds links inside open shadow roots", async () => {
    const page = visit(["internalLinks"]);
    page.doc.body.innerHTML = "<div></div>";
    const root = page.doc.querySelector("div")!.attachShadow({ mode: "open" });
    root.innerHTML = link("/inside");
    const event = new page.win.MouseEvent("click", {
      bubbles: true,
      composed: true,
      cancelable: true,
    });
    Object.defineProperty(event, "isTrusted", { value: true });
    page.doc.body.onclick = (click) => click.preventDefault();
    root.querySelector("a")!.dispatchEvent(event);
    expect((await events(page))[0][1].path).toBe("/inside");
  });

  it("belongs to the page view it happened on, up to a limit", async () => {
    const page = load(["pageview", "spa", "internalLinks"]);
    open.push(page);
    for (let i = 0; i < 60; i += 1) press(page, link("/a"));
    page.win.history.pushState({}, "", "/next");
    await new Promise((done) => setTimeout(done, 350));
    press(page, link("/b"));
    const rows = await page.records();
    const views = rows.filter((row) => row.kind === "pageview");
    const clicks = rows.filter((row) => row.name === "#internal_click");
    expect(views).toHaveLength(2);
    expect(clicks).toHaveLength(51);
    expect(clicks[0].identity.visitId).toBe(views[0].visitId);
    expect(clicks[0].context.pathname).toBe("/start");
    expect(clicks[50].identity.visitId).toBe(views[1].visitId);
  });

  it("records nothing without permission", async () => {
    for (const options of [
      { doNotTrack: "1" },
      { options: { mode: "pending" } },
      { options: { disable: [...LINKS] } },
      { options: { beforeSend: () => null } },
    ]) {
      const page = visit(LINKS, options);
      press(page, link("https://other.example/a.pdf"));
      expect(page.api().reportFileDownload("report")).toBe(false);
      expect(page.api().beginShare("native")).toBeUndefined();
      expect(await events(page)).toEqual([]);
    }
  });
});

describe("outbound links", () => {
  it("records where a link leads without secrets", async () => {
    const page = visit(["outbound"]);
    press(
      page,
      link(
        "https://me:pw@Shop.example.com:8443/u/ann@mail.example/a?token=1#x",
        " Our\n shop ",
      ),
    );
    expect(await events(page)).toEqual([
      [
        "#outbound_click",
        {
          url: "https://shop.example.com:8443/u/:redacted/a",
          domain: "shop.example.com",
          text: "Our shop",
        },
      ],
    ]);
  });

  it("counts the site's other domains as internal, and text only if allowed", async () => {
    const page = visit(["outbound", "internalLinks"], {
      config: {
        outbound: { recordText: false },
        internalLinks: {
          ...DEFAULT_INTERNAL_LINKS,
          hosts: ["shop.example.com"],
        },
      },
    });
    press(page, link("https://shop.example.com/cart"));
    press(page, link("https://other.example/"));
    expect(await events(page)).toEqual([
      [
        "#internal_click",
        {
          path: "/cart",
          host: "shop.example.com",
          target: "same_tab",
          text: "Read more",
        },
      ],
      [
        "#outbound_click",
        { url: "https://other.example/", domain: "other.example" },
      ],
    ]);
  });

  it("drops an address that is too long to store", async () => {
    const page = visit(["outbound"]);
    press(page, link("https://other.example/" + "a/".repeat(400)));
    expect(await events(page)).toEqual([]);
  });
});

describe("internal links", () => {
  it("leaves out jumps, excluded pages and links of other plugins", async () => {
    const page = visit(["internalLinks"], {
      config: {
        internalLinks: {
          ...DEFAULT_INTERNAL_LINKS,
          excludePaths: ["/admin/", "/exact"],
        },
      },
    });
    for (const href of ["#install", "?x=1#b", "/admin/users", "/exact"])
      press(page, link(href));
    press(page, link("/mail", "Mail", 'data-insightflare-contact="email"'));
    expect(await events(page)).toEqual([]);
    // The same address again is a reload, another query another page.
    press(page, link("/docs/start?x=1"));
    press(page, link("?x=2"));
    press(page, link("/exact/more"));
    expect((await events(page)).map(([, { path }]) => path)).toEqual([
      "/docs/start",
      "/docs/start",
      "/exact/more",
    ]);
  });
});

describe("downloads", () => {
  it("names the file by its path, and one made by the page by its marker", async () => {
    const page = visit(["fileDownloads"], {
      config: {
        fileDownloads: { ...DEFAULT_FILE_DOWNLOADS, excludePaths: ["/raw/"] },
      },
    });
    press(page, link("/files/Guide.PDF?key=1", "Get", 'id="guide"'));
    press(page, link("https://cdn.example/export", "Get", "download"));
    press(page, link("/raw/a.zip"));
    press(page, link("/page.html"));
    press(page, link("blob:https://example.com/1", "Get", "download"));
    press(
      page,
      link("blob:https://example.com/1", "", 'data-insightflare-name="chart"'),
    );
    expect(page.api().reportFileDownload("monthly_report")).toBe(true);
    expect(page.api().reportFileDownload("ann@mail.example")).toBe(false);
    expect(page.api().reportFileDownload()).toBe(false);
    expect((await events(page)).map(([, properties]) => properties)).toEqual([
      {
        path: "/files/Guide.PDF",
        host: "example.com",
        extension: "pdf",
        name: "guide",
      },
      { path: "/export", host: "cdn.example" },
      { name: "chart" },
      { name: "monthly_report" },
    ]);
  });
});

describe("contact links", () => {
  it.each([
    ["mailto:me@example.com", "email"],
    ["tel:+15551234567", "phone"],
    ["sms:+15551234567", "sms"],
    ["https://wa.me/15551234567?text=Hello", "whatsapp"],
    ["https://api.whatsapp.com/send?phone=1555", "whatsapp"],
    ["whatsapp://send?phone=1555", "whatsapp"],
    ["https://t.me/insightflare", "telegram"],
    ["tg://resolve?domain=insightflare", "telegram"],
  ])("%s", async (href, channel) => {
    const page = visit(["contactLinks", "shareTracking"]);
    // The address is in the link and often in its text, so neither is read.
    press(page, link(href, "+1 555 123 4567"));
    expect(await events(page)).toEqual([["#contact_click", { channel }]]);
  });

  it("follows markers and the chosen channels", async () => {
    const page = visit(["contactLinks", "internalLinks"], {
      config: { contactLinks: { channels: ["email", "other"] } },
    });
    press(
      page,
      '<button data-insightflare-contact="email" name="support"><b id="x">Mail</b></button>',
    );
    press(page, '<button id="x" data-insightflare-contact="fax">Fax</button>');
    press(page, link("tel:123"));
    press(page, link("/call", "Call", 'data-insightflare-contact="phone"'));
    expect(await events(page)).toEqual([
      ["#contact_click", { channel: "email", name: "support" }],
      ["#contact_click", { channel: "other", name: "x" }],
    ]);
  });
});

describe("sharing", () => {
  const page = "https%3A%2F%2Fexample.com%2Fpost%3Fid%3D1";
  it.each([
    [`https://x.com/intent/post?url=${page}`, "x", "/post"],
    [`https://twitter.com/share?text=Look+${page}`, "x", "/post"],
    [
      `https://www.facebook.com/sharer/sharer.php?u=${page}`,
      "facebook",
      "/post",
    ],
    [
      `https://www.linkedin.com/sharing/share-offsite/?url=${page}`,
      "linkedin",
      "/post",
    ],
    [`https://t.me/share/url?url=${page}`, "telegram", "/post"],
    ["tg://msg_url?url=https://example.com/post", "telegram", "/post"],
    [`https://wa.me/?text=Look%20${page}`, "whatsapp", "/post"],
    ["https://wa.me/?text=Look", "whatsapp", undefined],
    ["https://x.com/share?url=https://other.example/a", "x", undefined],
    ["https://x.com/share?url=https://[", "x", undefined],
  ])("%s", async (href, channel, path) => {
    const t = visit(["shareTracking"]);
    press(t, link(href));
    expect(await events(t)).toEqual([
      ["#share", { channel, action: "intent", ...(path ? { path } : {}) }],
    ]);
  });

  it("does not mistake a profile for sharing", async () => {
    const t = visit(["shareTracking"]);
    for (const href of [
      "https://x.com/insightflare",
      "https://www.facebook.com/insightflare",
      "https://www.linkedin.com/company/x",
      "/share",
    ])
      press(t, link(href));
    expect(await events(t)).toEqual([]);
  });

  it("reports how a share ended, once and only on the same page view", async () => {
    const t = visit(["shareTracking"], {
      config: { shareTracking: { channels: ["native", "other"] } },
    });
    press(t, '<button id="x" data-insightflare-share="native">Share</button>');
    press(
      t,
      '<button id="x" data-insightflare-share="copy_link">Copy</button>',
    );
    const finish = t.api().beginShare("native");
    expect(finish("maybe")).toBe(false);
    expect(finish("completed")).toBe(true);
    expect(finish("completed")).toBe(false);
    expect(t.api().beginShare("x")).toBeUndefined();
    const cancelled = t.api().beginShare("mastodon");
    t.api().setMode("disabled");
    t.api().setMode("active");
    expect(cancelled("cancelled")).toBe(false);
    expect((await events(t)).map(([, properties]) => properties)).toEqual([
      { channel: "native", action: "intent" },
      { channel: "native", action: "intent" },
      { channel: "native", action: "completed" },
      { channel: "other", action: "intent" },
    ]);
  });
});

describe("jumps within a page", () => {
  it("records the anchor, also one that is not English", async () => {
    const page = visit(["anchorNavigation"], {
      config: { anchorNavigation: { recordText: false } },
    });
    for (const href of [
      "#install",
      "/docs/start?x=1#%E5%AE%89%E8%A3%85",
      "#",
      "#/route",
      "#!route",
      "#%E0%A4%A",
      "#:~:text=x",
      "/other#install",
    ])
      press(page, link(href));
    expect((await events(page)).map(([, properties]) => properties)).toEqual([
      { anchor: "install" },
      { anchor: "安装" },
    ]);
  });
});

describe("addresses rewritten by the page", () => {
  const hooked = (transformUrl: unknown, allow = true) =>
    visit(["outbound", "fileDownloads", "shareTracking", "internalLinks"], {
      config: allow ? { allowPageUrlHook: true } : {},
      options: { transformUrl },
    });

  it("asks for each address without its secrets, and says what it is for", async () => {
    const seen: string[][] = [];
    const page = hooked((url: URL, { type }: { type: string }) => {
      seen.push([type, url.href]);
      if (type !== "page") url.pathname = "/public" + url.pathname;
      return url;
    });
    press(page, link("https://me:pw@other.example/a?token=1#x"));
    press(page, link("/files/a.pdf?token=1"));
    press(page, link("/next?token=1"));
    press(page, link("https://t.me/share?url=https://example.com/p?t=1"));
    expect(seen.filter(([type]) => type !== "page")).toEqual([
      ["outbound", "https://other.example/a"],
      ["download", "https://example.com/files/a.pdf"],
      ["internal", "https://example.com/next"],
      ["outbound", "https://t.me/share"],
      ["internal", "https://example.com/p"],
    ]);
    expect((await events(page)).map(([, p]) => p.url ?? p.path)).toEqual([
      "https://other.example/public/a",
      "/public/files/a.pdf",
      "/public/next",
      "https://t.me/public/share",
      "/public/p",
    ]);
  });

  it.each([null, "https://elsewhere.example/a", "/a?new=1", "//x.example/a"])(
    "never falls back to the original after %s",
    async (result) => {
      const page = hooked((url: URL, { type }: { type: string }) =>
        type === "page" ? url : result,
      );
      press(page, link("/secret"));
      press(page, link("/secret.pdf"));
      expect(JSON.stringify(await events(page))).not.toContain("secret");
    },
  );

  it("stops if the page withdraws its consent meanwhile", async () => {
    const options = { mode: "active", transformUrl: vi.fn() };
    const page = visit(["internalLinks"], {
      config: { allowPageUrlHook: true },
      options,
    });
    options.transformUrl.mockImplementation((url) => {
      expect(page.api().track("again")).toBe(false);
      options.mode = "disabled";
      return url;
    });
    press(page, link("/next"));
    expect(options.transformUrl).toHaveBeenCalledOnce();
    expect(await events(page)).toEqual([]);
  });

  it("records nothing if the site did not allow rewriting", async () => {
    const page = hooked((url: URL) => url, false);
    press(page, link("/next"));
    expect(await events(page)).toEqual([]);
  });
});

describe("the script", () => {
  const assemble = (features: Plugin[], config = {}) =>
    assembleTracker(TRACKER_FRAGMENTS, features, {
      ...defaultConfig(features),
      ...config,
    });

  it("shares one listener and ships only what was chosen", () => {
    expect(trackerModules(["fileDownloads"])).toEqual(
      expect.arrayContaining([
        "privacyPersonal",
        "privacyIdentifier",
        "privacyUrl",
        "privacyPath",
        "elementsCore",
        "elementsName",
        "linkTarget",
        "record",
        "linkActivation",
      ]),
    );
    expect(trackerModules(["contactLinks", "shareTracking"])).toContain(
      "messengerLinks",
    );
    const script = assemble(["fileDownloads"], {
      outbound: DEFAULT_OUTBOUND,
      contactLinks: DEFAULT_CONTACT_LINKS,
      shareTracking: DEFAULT_SHARE_TRACKING,
      anchorNavigation: DEFAULT_ANCHOR,
    });
    expect(script).not.toMatch(
      /#outbound_click|#contact_click|#share|#internal_click/,
    );
    expect(assemble([])).not.toContain("auxclick");
  });

  it("ships the code for rewritten link addresses only to links", () => {
    const allowPageUrlHook = true;
    expect(assemble([], { allowPageUrlHook })).toContain(
      TRACKER_FRAGMENTS.kernelUrlHook,
    );
    expect(assemble(["outbound"], { allowPageUrlHook })).toContain(
      TRACKER_FRAGMENTS.kernelUrlTargets,
    );
    expect(assemble(["outbound"])).toContain(TRACKER_FRAGMENTS.kernel);
  });
});
