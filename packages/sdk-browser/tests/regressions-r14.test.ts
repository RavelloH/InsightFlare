import { describe, expect, it } from "vitest";

import { load } from "./harness";

describe("R14 consent after a beforeSend cancellation", () => {
  it.each([false, null, undefined])(
    "observes a change to pending even when the hook returns %s",
    async (cancelled) => {
      const options: Record<string, unknown> = { mode: "active" };
      const t = load(["deferred"], { options });
      const api = t.api();
      api.page();
      api.setGlobalProperties({ prior: "previous" });
      options.beforeSend = (record: { name?: string }) => {
        if (record.name !== "cancel") return record;
        options.mode = "pending";
        return cancelled;
      };

      expect(api.track("cancel")).toBe(false);
      // No intervening API read may do the cancelled call's synchronization.
      options.mode = "active";
      expect(api.track("fresh")).toBe(true);

      const records = await t.records();
      expect(records.map((r) => r.name ?? r.kind)).toEqual([
        "pageview",
        "fresh",
      ]);
      expect(records[1].identity.kind).toBe("standalone");
      expect(records[1].properties).toEqual({});
    },
  );

  it("keeps normal cancellation and permitted pending capture unchanged", async () => {
    const options: Record<string, unknown> = {
      mode: "pending",
      beforeSend: (record: { name?: string }) =>
        record.name === "cancel" ? false : record,
    };
    const t = load(["deferred"], { options });
    const api = t.api();
    api.page();
    api.setGlobalProperties({ prior: "permitted" });
    expect(api.track("cancel")).toBe(false);
    expect(api.track("accepted-in-pending")).toBe(true);
    expect(await t.records()).toEqual([]);

    options.mode = "active";
    expect(api.track("fresh")).toBe(true);
    const records = await t.records();
    expect(records.map((r) => r.name ?? r.kind)).toEqual([
      "pageview",
      "accepted-in-pending",
      "fresh",
    ]);
    for (const event of records.slice(1)) {
      expect(event.identity).toEqual({
        kind: "visit",
        visitId: records[0].visitId,
      });
      expect(event.properties).toEqual({ prior: "permitted" });
    }
  });
});
