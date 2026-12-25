import { describe, expect, it } from "vitest";

import {
  caniuseVersionStatus,
  findCaniuseBrowser,
} from "@/lib/dashboard/caniuse-support";

// The key forms of the Can I use data: majors, minors, ranges and previews.
const safari = {
  "4": "n",
  "15": "a #1",
  "27": "y",
  "3.1": "n",
  "9.1": "p",
  "15.1": "a #1",
  "15.2-15.3": "a #1",
  "16.6-16.7": "n",
  "17.0": "n",
  "17.4": "y",
  "18.5-18.7": "y #2",
  "26.0": "y",
  TP: "y",
};

describe("caniuseVersionStatus", () => {
  it.each([
    ["17.4", "y"],
    ["17.4.1", "y"],
    ["15.3", "a #1"],
    ["18.6", "y #2"],
    ["18.7.2", "y #2"],
    ["27.0", "y"],
  ])("reads the listed version of %s", (label, status) => {
    expect(caniuseVersionStatus(safari, label)).toBe(status);
  });

  it.each([
    ["17.3", "n"],
    ["17.10", "y"],
    ["18.9", "y #2"],
    ["19.0", "y #2"],
    ["28.1", "y"],
  ])("reads the listed version before %s", (label, status) => {
    expect(caniuseVersionStatus(safari, label)).toBe(status);
  });

  it("takes the first listed version for a major version alone", () => {
    expect(caniuseVersionStatus(safari, "17")).toBe("n");
    expect(caniuseVersionStatus(safari, "9")).toBe("p");
    expect(caniuseVersionStatus(safari, "18")).toBe("y #2");
    expect(caniuseVersionStatus(safari, "27")).toBe("y");
    expect(caniuseVersionStatus({ "10.1": "n", "11.1-11.2": "y" }, "11")).toBe(
      "y",
    );
  });

  it("has no status without a version that is old enough", () => {
    expect(caniuseVersionStatus(safari, "3.0")).toBeUndefined();
    expect(caniuseVersionStatus(safari, "2")).toBeUndefined();
    expect(caniuseVersionStatus(safari, "Unknown")).toBeUndefined();
    expect(caniuseVersionStatus({ TP: "y", all: "y" }, "17.4")).toBeUndefined();
  });
});

it("finds a browser under the name that Can I use gives it", () => {
  const entry = (browser: string) => ({ browser, stats: {} });
  const browsers = [entry("Chrome"), entry("Safari"), entry("Safari on iOS")];
  expect(findCaniuseBrowser(browsers, "Safari")).toBe(browsers[1]);
  expect(findCaniuseBrowser(browsers, "Mobile Safari")).toBe(browsers[2]);
  expect(findCaniuseBrowser(browsers, "Other")).toBeUndefined();
});
