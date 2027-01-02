import { beforeEach, describe, expect, it, vi } from "vitest";

import { visitorIdentityField } from "@/lib/edge/analytics/interfaces/dashboard/protocol/visitor-identity";
import type { Env } from "@/lib/edge/types";

const readSiteTrackingConfig = vi.hoisted(() => vi.fn());

vi.mock("@/lib/edge/sites/settings-store", () => ({ readSiteTrackingConfig }));

describe("the visitor identity of a report", () => {
  beforeEach(() => {
    readSiteTrackingConfig.mockReset();
  });

  it("follows the tracking strength of the site", async () => {
    for (const [trackingStrength, visitorIdentity] of [
      ["strong", "persistent"],
      ["smart", "dailyEu"],
      ["weak", "daily"],
    ]) {
      readSiteTrackingConfig.mockResolvedValue({ trackingStrength });
      await expect(visitorIdentityField({} as Env, "site")).resolves.toEqual({
        visitorIdentity,
      });
    }
  });

  it("is left out when the settings cannot be read", async () => {
    readSiteTrackingConfig.mockRejectedValue(new Error("unavailable"));
    await expect(visitorIdentityField({} as Env, "site")).resolves.toEqual({});
  });
});
