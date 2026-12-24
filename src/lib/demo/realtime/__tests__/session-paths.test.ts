import { describe, expect, it } from "vitest";

import { generateDemoSessionPaths } from "@/lib/demo/realtime/session-paths";
import type {
  SessionPathFlow,
  SessionPathReport,
} from "@/lib/session-paths/report";

const SITE = "demo-site-002";
const TO = Date.parse("2026-08-10T00:00:00.000Z");
const FROM = TO - 7 * 86_400_000;

const read = (params: Record<string, string | number> = {}) =>
  (
    generateDemoSessionPaths(SITE, {
      from: FROM,
      to: TO,
      ...params,
      resolvedScope: "session",
    }) as { data: SessionPathReport }
  ).data;
const sum = (rows: readonly { readonly sessions: number }[]) =>
  rows.reduce((total, { sessions }) => total + sessions, 0);
const at = (report: SessionPathReport, step: number) =>
  report.flows.filter((flow) => flow.step === step);

describe("demo session paths", () => {
  it("accounts for every session at every step", () => {
    for (const nodes of ["pages", "events", "both"]) {
      const report = read({ nodes });
      expect(report.sessions).toBeGreaterThan(0);
      expect(report.sessions).toBeLessThanOrEqual(report.total);
      expect(sum(report.paths) + (report.other?.sessions ?? 0)).toBe(
        report.sessions,
      );
      expect(sum(at(report, 1))).toBe(report.sessions);
      const goesOn = ({ target }: SessionPathFlow) => target !== null;
      expect(sum(at(report, 1).filter(goesOn))).toBe(sum(at(report, 2)));
      expect(sum(at(report, 1).filter((flow) => !goesOn(flow)))).toBe(
        report.single,
      );
    }
    expect(read({ nodes: "both" }).averageSteps).toBeGreaterThan(
      read().averageSteps!,
    );
  });

  it("starts or ends with the chosen page or event", () => {
    const page = read().flows[0]!.source;
    const event = read({ nodes: "events" }).flows[0]!.source;
    for (const anchor of [page, event]) {
      const forward = read({ anchor });
      const backward = read({ anchor, direction: "backward" });
      expect(forward.sessions).toBeGreaterThan(0);
      expect(backward.sessions).toBe(forward.sessions);
      expect(forward.paths.every(({ steps }) => steps[0] === anchor)).toBe(
        true,
      );
      expect(backward.paths.every(({ steps }) => steps.at(-1) === anchor)).toBe(
        true,
      );
    }
  });

  it("shows as many steps as asked for and rejects unknown options", () => {
    const longest = (steps: number) =>
      Math.max(
        ...read({ nodes: "both", steps }).paths.map((p) => p.steps.length),
      );
    expect(longest(3)).toBe(3);
    expect(longest(5)).toBeGreaterThan(3);
    expect(read({ limit: 2 }).paths).toHaveLength(2);
    expect(read({ steps: 4 })).toBeUndefined();
  });
});
