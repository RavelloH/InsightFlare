import { describe, expect, it } from "vitest";

import { DEMO_SITE_PROFILES } from "@/lib/demo/data/site-profiles";

import { seededDemoAnalyses } from "./seeded-analyses";

const now = 1_790_000_000;

describe("seeded Demo analyses", () => {
  it("builds every card for each site in each language", () => {
    for (const { id, eventNames } of DEMO_SITE_PROFILES) {
      const analyses = seededDemoAnalyses(id, "zh", now);
      expect(analyses.map((item) => item.config.cards.length)).toEqual(
        eventNames.some((name) => name.includes("purchase"))
          ? [5, 8, 4]
          : [8, 4],
      );
      for (const language of ["en", "zh-tw", "ja"])
        expect(seededDemoAnalyses(id, language, now)).toHaveLength(
          analyses.length,
        );
    }
  });
});
