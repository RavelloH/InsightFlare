import { describe, expect, it } from "vitest";

import { load } from "./harness";

describe("R11 public input stays in its consent generation", () => {
  for (const method of ["track", "trackOnce"] as const) {
    it(`${method} does not buffer an invalidated call or reserve its name`, async () => {
      const options = { mode: "active" };
      const t = load(["deferred"], { options });
      const api = t.api();
      api.page();
      api.setGlobalProperties({ prior: "previous" });

      const accepted = api[method]("action", {
        get value() {
          options.mode = "pending";
          return "before";
        },
      });
      expect(api.getMode()).toBe("pending");
      expect(accepted).toBe(false);
      expect(api.track("during-pending", { value: "permitted" })).toBe(true);
      expect((await t.records()).map((r) => r.kind)).toEqual(["pageview"]);

      options.mode = "active";
      api.getMode();
      expect(api[method]("action", { value: "after" })).toBe(true);
      const events = (await t.records()).filter((r) => r.kind === "event");
      expect(events.map((r) => r.name)).toEqual(["during-pending", "action"]);
      expect(events.map((r) => r.properties)).toEqual([
        { value: "permitted" },
        { value: "after" },
      ]);
      expect(events.every((r) => r.identity.kind === "standalone")).toBe(true);
      if (method === "trackOnce") expect(api.trackOnce("action")).toBe(false);
    });
  }

  it("does not carry a previous identity into Deferred", async () => {
    const options = { mode: "active" };
    const t = load(["deferred"], { options });
    const api = t.api();
    api.page();
    api.identify("old-user", {
      get name() {
        options.mode = "pending";
        return "before";
      },
    });
    expect(api.getMode()).toBe("pending");
    options.mode = "active";
    api.getMode();
    api.page();
    api.identify("new-user", { name: "after" });
    const records = await t.records();
    expect(records.map((r) => r.kind)).toEqual([
      "pageview",
      "pageview",
      "identify",
    ]);
    expect(records[1].userId).toBeUndefined();
    expect(records[2].userId).toBe("new-user");
    expect(records[2].visitId).toBe(records[1].visitId);
  });

  it("observes consent after cloning global properties, even if cloning throws", async () => {
    const options = { mode: "active" };
    const t = load(["deferred"], { options });
    const api = t.api();
    api.page();
    api.setGlobalProperties({ prior: "previous" });
    api.setGlobalProperties({
      get value(): string {
        options.mode = "pending";
        throw new Error("input");
      },
    });
    options.mode = "active";
    api.track("fresh");
    const event = (await t.records()).find((r) => r.kind === "event")!;
    expect(event.identity.kind).toBe("standalone");
    expect(event.properties).toEqual({});
  });
});
