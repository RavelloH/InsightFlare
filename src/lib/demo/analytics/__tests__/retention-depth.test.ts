import { describe, expect, it } from "vitest";

import {
  demoRetentionMembers,
  generateDemoRetention,
} from "@/lib/demo/analytics/retention";
import { generateDemoVisitors } from "@/lib/demo/realtime/journeys";

const SITE = "demo-site";
const DAY = 86_400_000;
const TO = Date.UTC(2026, 5, 15);
const PARAMS = {
  from: TO - 14 * DAY,
  to: TO,
  granularity: "day",
  timeZone: "UTC",
};

type Cohort = {
  bucket: number;
  size: number;
  periods: { index: number; visitors: number }[];
};
type Report = {
  cohorts: Cohort[];
  segments?: { value: string; other?: boolean; cohorts: Cohort[] }[];
};

const report = (params: Record<string, string | number>) =>
  generateDemoRetention(SITE, params) as unknown as Report;

// Any event both ways keeps the event facts non-empty for both paths.
const startKey = () => {
  const names = ["cta_click", "newsletter_signup", "contact_form"];
  return (
    names
      .map((name) => `custom:${name}`)
      .find(
        (key) => report({ ...PARAMS, startEvent: key }).cohorts.length > 0,
      ) ?? "custom:signup"
  );
};

/** Visit cohorts, then event cohorts. */
const eventChoices = (): Record<string, string>[] => [
  {},
  { startEvent: startKey() },
];

describe("demo retention breakdown and cell visitors", () => {
  it("splits visits and events by the value visitors entered with", () => {
    for (const events of eventChoices()) {
      const result = report({ ...PARAMS, ...events, breakdown: "country" });
      const segments = result.segments ?? [];
      expect(segments.length).toBeGreaterThan(1);
      expect(segments.length).toBeLessThanOrEqual(9);
      expect(segments.filter((segment) => segment.other).length).toBeLessThan(
        2,
      );
    }
  });

  it("splits one cell into visitors who returned and who did not", () => {
    for (const events of eventChoices()) {
      const [cohort] = report({ ...PARAMS, ...events }).cohorts;
      const members = (outcome: string, retentionMode = "") =>
        demoRetentionMembers(SITE, {
          ...PARAMS,
          ...events,
          retentionCohort: cohort!.bucket,
          retentionPeriod: 1,
          retentionMode,
          analysisOutcome: outcome,
        });
      const returned = members("returned");
      const missing = members("notReturned");
      expect(returned.size + missing.size).toBeGreaterThan(0);
      expect([...returned].filter((id) => missing.has(id))).toEqual([]);
      expect(members("returned", "onOrAfter").size).toBeGreaterThanOrEqual(
        returned.size,
      );
    }
  });

  it("counts identified people alone by user ID", () => {
    const everyone = report(PARAMS).cohorts;
    const users = report({ ...PARAMS, countBy: "user" }).cohorts;
    const total = (cohorts: Cohort[]) =>
      cohorts.reduce((sum, cohort) => sum + cohort.size, 0);
    expect(total(users)).toBeLessThan(total(everyone));
    for (const events of [{}, { startEvent: startKey() }]) {
      const [cohort] = report({
        ...PARAMS,
        ...events,
        countBy: "user",
      }).cohorts;
      if (!cohort) continue;
      demoRetentionMembers(SITE, {
        ...PARAMS,
        ...events,
        countBy: "user",
        retentionCohort: cohort.bucket,
        retentionPeriod: 0,
        analysisOutcome: "returned",
      });
    }
  });

  it("lists only the visitors of the cell", () => {
    const [cohort] = report(PARAMS).cohorts;
    const params = {
      ...PARAMS,
      analysisType: "retention",
      retentionCohort: cohort!.bucket,
      retentionPeriod: 0,
      analysisOutcome: "returned",
    };
    const members = demoRetentionMembers(SITE, params);
    const list = generateDemoVisitors(SITE, params) as {
      data: { items: { visitorId: string }[] };
    };
    expect(list.data.items.length).toBeGreaterThan(0);
    for (const item of list.data.items)
      expect(members.has(item.visitorId)).toBe(true);
  });
});
