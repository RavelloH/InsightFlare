import { expect, it, vi } from "vitest";

import { assembleTracker, trackerModules } from "../../next/assemble";
import { TRACKER_FRAGMENTS } from "../../next/fragments.generated";
import { BASE_CONFIG, load } from "./harness";

const outboundUrlHookTargets = [
  "https://docs.example.test/guide",
  "https://docs.example.test/alias",
  "https://other.example.test/landing",
];
const config = { allowPageUrlHook: true as const, outboundUrlHookTargets };
const guide = "https://docs.example.test/guide";
const alias = "https://docs.example.test/alias";

function activate(
  t: ReturnType<typeof load>,
  href: string,
  options: { trusted?: boolean; private?: boolean; middle?: boolean } = {},
) {
  const a = t.doc.createElement("a");
  a.setAttribute("href", href);
  if (options.private) a.setAttribute("data-insightflare-private", "");
  t.doc.body.append(a);
  a.onclick = (e) => e.preventDefault();
  const event = new t.win.MouseEvent(options.middle ? "auxclick" : "click", {
    bubbles: true,
    cancelable: true,
    button: options.middle ? 1 : 0,
  });
  Object.defineProperty(event, "isTrusted", { value: options.trusted ?? true });
  a.dispatchEvent(event);
  expect(a.getAttribute("href")).toBe(href);
  a.remove();
}

it("only exposes exact trusted outbound targets and sends a projected event", async () => {
  const transformUrl = vi.fn(
    (url: URL, context: Readonly<{ type: string }>) => {
      expect(url.href).toBe(guide);
      expect(Object.isFrozen(context)).toBe(true);
      return "/alias";
    },
  );
  const t = load(["outbound"], {
    config: { ...config, query: true, hash: true },
    url: "https://example.com/private-source?hide=yes",
    options: {
      transformUrl,
      beforeSend(row: any) {
        row.properties.url = "https://unapproved.test/injected";
        row.properties.domain = "unapproved.test";
        row.context.query = "secret-injected";
        return row;
      },
    },
  });
  try {
    activate(t, "https://docs.example.test/landing");
    activate(t, "https://other.example.test/guide");
    activate(t, "https://docs.example.test:9443/guide");
    activate(t, "http://docs.example.test/guide");
    activate(t, "https://u:p@docs.example.test/guide");
    activate(t, guide, { private: true });
    activate(t, guide, { trusted: false });
    expect(transformUrl).not.toHaveBeenCalled();
    activate(t, guide + "?private=1#hidden");
    activate(t, guide, { middle: true });
    expect(transformUrl).toHaveBeenCalledTimes(2);
    expect(transformUrl.mock.calls.map(([u]) => u.href)).toEqual([
      guide,
      guide,
    ]);
    expect(transformUrl.mock.lastCall?.[1]).toEqual({ type: "outbound" });
    const rows = await t.records();
    expect(rows.map((r) => r.properties)).toEqual([
      { url: alias, domain: "docs.example.test" },
      { url: alias, domain: "docs.example.test" },
    ]);
    expect(rows.every((r) => r.name === "#outbound_click")).toBe(true);
    expect(rows[0]).toMatchObject({
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      },
      identity: { kind: "standalone" },
    });
    expect(JSON.stringify(rows)).not.toMatch(/private-source|hidden|injected/);
    expect(t.sent.every((r) => r.init?.referrerPolicy === "no-referrer")).toBe(
      true,
    );
  } finally {
    await t.win.happyDOM.close();
  }
});

it.each([
  null,
  undefined,
  "/unknown",
  "https://other.example.test/landing",
  "/alias?secret=1",
  "/alias#",
  "//docs.example.test/alias",
  "https://user:secret@docs.example.test/alias",
])("skips a rejected hook result without falling back: %s", async (output) => {
  const t = load(["outbound"], {
    config,
    options: { transformUrl: () => output },
  });
  try {
    activate(t, guide + "?originalSecret");
    expect(await t.records()).toEqual([]);
  } finally {
    await t.win.happyDOM.close();
  }
});

it("does not emit if the hook revokes consent or re-enters capture", async () => {
  const options = { mode: "active", transformUrl: vi.fn() };
  const t = load(["outbound"], { config, options });
  try {
    options.transformUrl.mockImplementation(() => {
      expect(t.api().track("reentry")).toBe(false);
      options.mode = "disabled";
      return alias;
    });
    activate(t, guide);
    expect(options.transformUrl).toHaveBeenCalledOnce();
    expect(await t.records()).toEqual([]);
  } finally {
    await t.win.happyDOM.close();
  }
});

it("does not ship target data or extra fragments when the feature is off or legacy", () => {
  const neutral = { ...BASE_CONFIG, allowPageUrlHook: true as const };
  const off = assembleTracker(TRACKER_FRAGMENTS, [], { ...neutral, ...config });
  expect(off).toBe(assembleTracker(TRACKER_FRAGMENTS, [], neutral));
  expect(off).not.toContain("docs.example.test");
  const legacy = assembleTracker(TRACKER_FRAGMENTS, ["outbound"], neutral);
  expect(trackerModules(["outbound"])).not.toContain("observation");
  expect(legacy).toContain(TRACKER_FRAGMENTS.outbound);
  expect(legacy).not.toContain(TRACKER_FRAGMENTS.outboundUrlHook);
  const strict = assembleTracker(TRACKER_FRAGMENTS, ["outbound"], {
    ...neutral,
    ...config,
  });
  expect(legacy).not.toContain(TRACKER_FRAGMENTS.kernelOutboundUrlHook);
  expect(strict).toContain(TRACKER_FRAGMENTS.kernelOutboundUrlHook);
  expect(strict).toContain(TRACKER_FRAGMENTS.outboundUrlHook);
  expect(strict).toContain(TRACKER_FRAGMENTS.observation);
  expect(strict).toContain(TRACKER_FRAGMENTS.linkActivation);
  expect(strict).not.toContain(TRACKER_FRAGMENTS.outbound);
});
