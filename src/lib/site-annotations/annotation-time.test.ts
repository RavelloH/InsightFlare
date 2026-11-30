import { describe, expect, it } from "vitest";

import { resolveTimeWindow } from "@/lib/dashboard/query-state";

import {
  annotationLocalInput,
  annotationTimeCandidates,
  annotationUtcOffset,
  parseAnnotationDateTime,
} from "./annotation-time";
import { annotationCoverageRange } from "./coverage";

describe("annotation reporting time zone", () => {
  it("round-trips absolute time in different account zones including half-hour offsets", () => {
    const instant = Date.parse("2026-11-29T16:00:00Z");
    for (const [zone, local] of [
      ["Asia/Shanghai", "2026-11-30T00:00"],
      ["Asia/Tokyo", "2026-11-30T01:00"],
      ["Asia/Kolkata", "2026-11-29T21:30"],
      ["America/New_York", "2026-11-29T11:00"],
    ]) {
      expect(annotationLocalInput(instant, zone)).toBe(local);
      expect(parseAnnotationDateTime(local, zone)).toBe(instant);
    }
  });
  it("rejects skipped minutes and requires explicit selection for repeated minutes", () => {
    expect(
      annotationTimeCandidates("2026-03-08T02:30", "America/New_York"),
    ).toEqual([]);
    expect(annotationTimeCandidates("2026-02-30T12:00", "UTC")).toEqual([]);
    const candidates = annotationTimeCandidates(
      "2026-11-01T01:30",
      "America/New_York",
    );
    expect(candidates).toEqual([
      Date.parse("2026-11-01T05:30:00Z"),
      Date.parse("2026-11-01T06:30:00Z"),
    ]);
    expect(
      candidates.map((t) => annotationUtcOffset(t, "America/New_York")),
    ).toEqual(["UTC-04:00", "UTC-05:00"]);
    expect(
      parseAnnotationDateTime("2026-11-01T01:30", "America/New_York"),
    ).toBeNull();
  });
  it("covers complete local calendar days even when the UTC date or DST duration differs", () => {
    const now = Date.parse("2026-03-08T18:00:00Z");
    const window = resolveTimeWindow("today", now, {
      timeZone: "America/New_York",
    });
    expect(window.from).toBe(Date.parse("2026-03-08T05:00:00Z"));
    const range = annotationCoverageRange(window);
    expect(range.from).toBeLessThanOrEqual(window.from);
    expect(range.to).toBeGreaterThanOrEqual(window.to);
    const tokyo = resolveTimeWindow("today", now, { timeZone: "Asia/Tokyo" });
    expect(tokyo.from).toBe(Date.parse("2026-03-08T15:00:00Z"));
    expect(annotationCoverageRange(tokyo).from).toBeLessThanOrEqual(tokyo.from);
  });
});
