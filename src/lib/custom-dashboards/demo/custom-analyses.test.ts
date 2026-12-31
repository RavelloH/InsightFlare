import { beforeEach, describe, expect, it } from "vitest";

import type { CustomAnalysisDetail } from "@/lib/custom-dashboards/contract/custom-analysis";
import { DEMO_SITE_PROFILES } from "@/lib/demo/data/site-profiles";
import { readDemoProjectAnalysis } from "@/lib/demo/runtime/project-analysis";

import {
  demoAnalysisConfig,
  handleDemoAnalysisResource,
} from "./custom-analyses";

const [first, second] = DEMO_SITE_PROFILES;
const siteId = first!.id;
const base = "https://demo.invalid/api/private/custom-analyses";
const endpoint = (id = "", site = siteId) =>
  new URL(base + (id ? "/" + id : "") + "?siteId=" + site);
const config = {
  version: 2,
  defaults: {},
  layout: { baseColumns: 6, items: [{ cardId: "views", size: "cube" }] },
  cards: [
    {
      id: "views",
      queries: [
        {
          id: "count",
          kind: "fixed",
          source: { type: "site", siteId },
          context: { filterMode: "inherit" },
          definitionId: "traffic.views",
          shape: "scalar",
        },
      ],
      transforms: [],
      visualization: {
        mode: "preset",
        presetId: "metric",
        presetVersion: 1,
        bindings: { value: [{ datasetId: "count", fieldId: "value" }] },
      },
    },
  ],
};

beforeEach(() => sessionStorage.clear());

describe("Demo project analysis", () => {
  it("keeps a reloadable tab snapshot, validates site scope and versions", async () => {
    const result = await handleDemoAnalysisResource(
      endpoint(),
      "POST",
      { name: "Project analysis", config },
      null,
    );
    expect(result.status).toBe(201);
    if (!result.body.ok) throw new Error("create failed");
    const { id, version } = result.body.data as CustomAnalysisDetail;
    expect(
      (await handleDemoAnalysisResource(endpoint(id), "GET", null, null))
        .status,
    ).toBe(200);
    expect(
      (
        await handleDemoAnalysisResource(
          endpoint(id, second!.id),
          "GET",
          null,
          null,
        )
      ).status,
    ).toBe(404);
    expect(
      (await handleDemoAnalysisResource(endpoint(id), "DELETE", null, null))
        .status,
    ).toBe(409);
    expect(
      (
        await handleDemoAnalysisResource(
          endpoint(id),
          "DELETE",
          null,
          '"' + version + '"',
        )
      ).status,
    ).toBe(200);
    expect(
      (await handleDemoAnalysisResource(endpoint(id), "GET", null, null))
        .status,
    ).toBe(404);
  });

  it("lists by name or by the latest change, and finds a saved config", async () => {
    const create = async (name: string) => {
      const { body } = await handleDemoAnalysisResource(
        endpoint(),
        "POST",
        { name, config },
        null,
      );
      if (!body.ok) throw new Error("create failed");
      return body.data as CustomAnalysisDetail;
    };
    const list = async (query: string) => {
      const { body } = await handleDemoAnalysisResource(
        new URL(endpoint() + query),
        "GET",
        null,
        null,
      );
      if (!body.ok) throw new Error("list failed");
      return (body.data as { items: CustomAnalysisDetail[] }).items.map(
        ({ name }) => name,
      );
    };
    const orders = await create("orders");
    await create("Activity");
    const { body } = await handleDemoAnalysisResource(
      endpoint(orders.id),
      "PATCH",
      { description: "Changed last" },
      '"' + orders.version + '"',
    );
    expect(body.ok).toBe(true);
    // Letter case does not matter, and the examples of the Demo stay listed.
    const named = await list("&sort=name");
    expect(named.indexOf("Activity")).toBeLessThan(named.indexOf("orders"));
    expect(named).toEqual(
      [...named].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())),
    );
    expect((await list(""))[0]).toBe("orders");
    expect(await list("&search=changed%20LAST")).toEqual(["orders"]);
    expect(demoAnalysisConfig(siteId, orders.id)?.cards).toHaveLength(1);
    expect(demoAnalysisConfig(second!.id, orders.id)).toBeUndefined();
    // The version from before the change no longer saves.
    await expect(
      handleDemoAnalysisResource(
        endpoint(orders.id),
        "PATCH",
        { name: "Stale" },
        '"' + orders.version + '"',
      ),
    ).resolves.toMatchObject({ status: 409 });
  });

  it("queries ordinary Canvas data in the fixture Worker under the same single-site constraint", async () => {
    const preview = (site: string) =>
      new URL(base + "/preview?siteId=" + site + "&cardId=views");
    const result = await readDemoProjectAnalysis(preview(siteId), { config });
    expect(result).toMatchObject({
      status: 200,
      payload: {
        cards: [{ cardId: "views", data: { queries: [{ status: "ok" }] } }],
      },
    });
    await expect(
      readDemoProjectAnalysis(preview(second!.id), { config }),
    ).resolves.toMatchObject({ status: 400 });
  });
});
