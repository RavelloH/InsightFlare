import { describe, expect, it } from "vitest";

import { generateDemoSessions } from "@/lib/demo/realtime/journeys";
import {
  demoSessionsOnPath,
  generateDemoSessionPaths,
} from "@/lib/demo/realtime/session-paths";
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
      const forward = read({ start: anchor });
      const backward = read({ end: anchor, direction: "backward" });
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

  it("shows what is between a start and an end", () => {
    const start = "page:/";
    const end = "page:/checkout";
    const report = read({ start, end });
    expect(report.sessions).toBeGreaterThan(0);
    expect(report.sessions).toBeLessThan(report.started);
    expect(report.started).toBe(read({ start }).sessions);
    expect(report.single).toBe(0);
    for (const { steps } of report.paths) {
      expect(steps[0]).toBe(start);
      expect(steps.indexOf(end)).toBe(steps.length - 1);
    }
    // The end is only what all paths reach.
    expect(
      report.flows.some(
        ({ source, target }) => source === end || target === end,
      ),
    ).toBe(false);
    expect(read({ start, end, direction: "backward" }).sessions).toBe(
      report.sessions,
    );
  });

  it("leaves out steps and only counts chosen sessions", () => {
    const all = read();
    const node = at(all, 2).find(({ source }) => source)!.source;
    const without = read({ exclude: JSON.stringify([node]) });
    expect(without.total).toBe(all.total);
    expect(without.sessions).toBeGreaterThan(0);
    expect(without.paths.some(({ steps }) => steps.includes(node))).toBe(false);
    const through = JSON.stringify([[2, node]]);
    const only = read({ through });
    expect(only.total).toBe(all.total);
    expect(only.sessions).toBe(
      sum(at(all, 2).filter(({ source }) => source === node)),
    );
    expect(only.paths.every(({ steps }) => steps[1] === node)).toBe(true);
    expect(
      demoSessionsOnPath(SITE, {
        from: FROM,
        to: TO,
        resolvedScope: "session",
        through,
      }).size,
    ).toBe(only.sessions);
  });

  it("shows the sessions that miss the end, and merges directories", () => {
    const start = "page:/";
    const end = "page:/checkout";
    const reached = read({ start, end });
    const missed = read({ start, end, missed: 1 });
    expect(missed.sessions).toBeGreaterThan(0);
    expect(missed.sessions + reached.sessions).toBe(reached.started);
    expect(missed.started).toBe(reached.started);
    expect(missed.paths.some(({ steps }) => steps.includes(end))).toBe(false);
    expect(read({ start, missed: 1 })).toBeUndefined();

    const nodes = read({ directories: 1 }).paths.flatMap(({ steps }) => steps);
    expect(nodes.some((node) => node.endsWith("/*"))).toBe(true);
    expect(nodes.every((node) => /^page:\/[^/]*(?:\/\*?)?$/.test(node))).toBe(
      true,
    );
    expect(read({ directories: 3 })).toBeUndefined();
  });

  it("lists the sessions behind a number", () => {
    const listed = (params: Record<string, string | number>) => {
      const { data } = generateDemoSessions(SITE, {
        from: FROM,
        to: TO,
        limit: 1,
        analysisType: "path",
        ...params,
        resolvedScope: "session",
      }) as { data: { items: unknown[] } };
      return data.items.length;
    };
    const { flows, sessions } = read();
    const through = (step: number, node: string) =>
      sum(flows.filter((flow) => flow.step === step && flow.source === node));
    const { source: node } = at(read(), 2).find(({ source }) => source)!;
    const params = {
      from: FROM,
      to: TO,
      resolvedScope: "session",
    };
    expect(demoSessionsOnPath(SITE, params).size).toBe(sessions);
    expect(
      demoSessionsOnPath(SITE, {
        ...params,
        analysisStep: 2,
        analysisNode: node,
      }).size,
    ).toBe(through(2, node));
    expect(demoSessionsOnPath(SITE, { ...params, analysisStep: 2 }).size).toBe(
      read().single,
    );
    for (const options of [
      {},
      { steps: 3 },
      { steps: 3, end: node, direction: "backward" },
      { steps: 3, start: "page:/", end: node },
    ] as Record<string, string | number>[])
      for (const { steps, more, sessions } of read(options).paths.slice(0, 8))
        expect(
          demoSessionsOnPath(SITE, {
            ...params,
            ...options,
            analysisPath: JSON.stringify([steps, more]),
          }).size,
        ).toBe(sessions);
    expect(listed({ analysisStep: 2, analysisNode: node })).toBe(1);
    expect(listed({ analysisStep: 2, analysisNode: "page:/none" })).toBe(0);
    expect(listed({ analysisStep: 9 })).toBe(0);
    expect(listed({ steps: 4 })).toBe(0);
  });

  it("shows as many steps as asked for and rejects unknown options", () => {
    const longest = (steps: number) =>
      Math.max(
        ...read({ nodes: "both", steps }).paths.map((p) => p.steps.length),
      );
    expect(longest(3)).toBe(3);
    // Enough sessions go on for the longest paths.
    const long = read({ steps: 7 });
    expect(
      sum(at(long, 6).filter(({ target }) => target !== null)),
    ).toBeGreaterThan(long.sessions / 20);
    expect(read({ limit: 2 }).paths).toHaveLength(2);
    expect(read({ steps: 4 })).toBeUndefined();
  });
});
