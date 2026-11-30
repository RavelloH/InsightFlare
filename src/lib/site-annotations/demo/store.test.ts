import { describe, expect, it } from "vitest";

import { DEMO_SITE_PROFILES } from "@/lib/demo/data/site-profiles";

import { DEMO_ANNOTATION_SEEDS } from "./seeds";
import { createDemoAnnotationsStore } from "./store";

describe("demo annotations", () => {
  it("seeds recent examples with details and supports isolated in-memory CRUD", async () => {
    const store = createDemoAnnotationsStore();
    const site = "demo-site-001",
      other = "demo-site-002";
    const initial = await store.list(site, { limit: 200 });
    expect(initial.items).toHaveLength(5);
    expect(
      initial.items.every(
        (row) =>
          row.siteId === site &&
          row.description &&
          row.occurredAt <= Date.now(),
      ),
    ).toBe(true);
    expect(
      initial.items.some((row) => Date.now() - row.occurredAt <= 3600000),
    ).toBe(true);
    const created = await store.create(
      site,
      {
        title: "Browser validation",
        description: "Temporary",
        occurredAt: Date.now() - 1000,
      },
      "demo-user",
    );
    try {
      expect(await store.get(site, created.id)).toEqual(created);
      expect(await store.get(other, created.id)).toBeNull();
      const updated = await store.patch(site, created.id, { title: "Updated" });
      expect(updated?.title).toBe("Updated");
      expect(await store.remove(other, created.id)).toBe(false);
    } finally {
      await store.remove(site, created.id);
    }
    expect(await store.get(site, created.id)).toBeNull();
    expect((await store.list(site, { limit: 200 })).items).toHaveLength(5);
    expect((await store.list(other, { limit: 200 })).items).toHaveLength(5);
  });

  it("covers every demo site with distinct titles and occurrence times", async () => {
    const store = createDemoAnnotationsStore();
    expect(DEMO_SITE_PROFILES).toHaveLength(12);
    expect(Object.keys(DEMO_ANNOTATION_SEEDS).sort()).toEqual(
      DEMO_SITE_PROFILES.map((site) => site.id).sort(),
    );
    const pages = await Promise.all(
      DEMO_SITE_PROFILES.map((site) => store.list(site.id, { limit: 200 })),
    );
    const items = pages.flatMap((page) => page.items);
    expect(
      pages.every(
        (page) =>
          page.items.length >= 4 &&
          page.items.some(
            (row) => Date.now() - row.occurredAt < 7 * 86_400_000,
          ),
      ),
    ).toBe(true);
    expect(new Set(items.map((row) => row.title)).size).toBe(items.length);
    expect(new Set(items.map((row) => row.occurredAt)).size).toBe(items.length);
    expect(new Set(items.map((row) => row.id)).size).toBe(items.length);
    expect(
      items.every((row) => row.description && row.occurredAt <= Date.now()),
    ).toBe(true);
    expect(
      (await store.list("unknown-demo-site", { limit: 200 })).items,
    ).toEqual([]);
  });
});
