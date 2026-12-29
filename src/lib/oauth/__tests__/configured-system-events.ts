import { expect, vi } from "vitest";

import type { Env } from "@/lib/edge/types";
import { toolPayload } from "@/lib/mcp/__tests__/tool-payload";

/** Exercise the authenticated wire surface; public/limited connections never read settings. */
export async function checkConfiguredSystemEvents({
  tool,
  keyCall,
  elevated,
  env,
  settings,
}: {
  tool: (name: string, args: object) => Promise<string>;
  keyCall: (args: object) => Promise<string>;
  elevated: boolean;
  env: Env;
  settings: Map<string, string>;
}) {
  const subject = { type: "site", id: "s" };
  const catalog = { type: "system_event", subject, limit: 100 };
  const requested = { ...catalog, includeConfiguration: true };
  const get = vi.spyOn(env.SITE_SETTINGS_KV!, "get");
  const previous = settings.get("s")!;
  try {
    const baseline = await tool("discover", catalog);
    expect(baseline).not.toContain("browserCollection");
    expect(
      JSON.parse(
        await tool("discover", { ...catalog, includeConfiguration: false }),
      ).result,
    ).toEqual(JSON.parse(baseline).result);
    const denied = async (response: Promise<string>) => {
      const result = JSON.parse(await response).result;
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain("browserCollection");
    };
    await denied(keyCall(requested));
    await denied(
      tool("discover", {
        ...requested,
        subject: { type: "site", id: "other-site" },
      }),
    );
    await denied(tool("discover", { ...requested, type: "capability" }));
    expect(get).not.toHaveBeenCalled();
    if (!elevated) {
      await denied(tool("discover", requested));
      expect(get).not.toHaveBeenCalled();
      return;
    }
    settings.set(
      "s",
      JSON.stringify({
        siteDomain: "hidden.test",
        autoTrackOutboundLinks: true,
        trackerFeatures: {
          notFound: true,
          youtube: true,
          webMcp: {
            toolKeys: ["privateMarker"],
            recordErrors: false,
            maxConcurrent: 2,
            maxPerMinute: 5,
          },
        },
      }),
    );
    const raw = await tool("discover", requested);
    expect(get).toHaveBeenCalledExactlyOnceWith("s");
    expect(raw).not.toMatch(
      /hidden\.test|privateMarker|toolKeys|maxConcurrent/,
    );
    const items = toolPayload(JSON.parse(raw).result).items as Array<{
      name: string;
      browserCollection: { configured: string };
      observation: string;
    }>;
    const state = (name: string) =>
      items.find((i) => i.name === name)?.browserCollection.configured;
    expect(state("#404")).toBe("on");
    expect(state("#outbound_click")).toBe("on");
    expect(state("#media_start")).toBe("on");
    expect(state("#print")).toBe("off");
    expect(state("@purchase")).toBe("not_applicable");
    expect(items.every((i) => i.observation === "not_checked")).toBe(true);
    expect(
      items.every((i) => i.browserCollection.configured !== "unknown"),
    ).toBe(true);
    settings.set("s", JSON.stringify({ siteDomain: "example.org" }));
    const legacy = toolPayload(
      JSON.parse(
        await tool("discover", {
          ...requested,
          search: "system:#outbound_click",
        }),
      ).result,
    );
    expect(legacy.items).toMatchObject([
      {
        browserCollection: { configured: "off" },
        allowedSources: ["browser", "server"],
      },
    ]);
    settings.delete("s");
    const unknown = toolPayload(
      JSON.parse(
        await tool("discover", { ...requested, search: "system:#404" }),
      ).result,
    );
    expect(unknown.items).toMatchObject([
      {
        browserCollection: { configured: "unknown" },
        observation: "not_checked",
      },
    ]);
    expect(get).toHaveBeenCalledTimes(3);
  } finally {
    settings.set("s", previous);
    get.mockRestore();
  }
}
