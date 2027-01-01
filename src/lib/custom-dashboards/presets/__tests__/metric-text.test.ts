import { describe, expect, it } from "vitest";

import {
  cutText,
  fieldName,
  metricLabels,
  metricProblemText,
  metricTitle,
} from "@/lib/custom-dashboards/presets/metric-text";
import type {
  Metric,
  MetricCondition,
} from "@/lib/custom-dashboards/presets/metrics";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";

const copy = getRuntimeMessages("en").customAnalyses.metric;
const is = (path: string, ...values: string[]): MetricCondition => ({
  path,
  operator: "is",
  values,
});
const title = (metric: Partial<Metric> & Pick<Metric, "operation">) =>
  metricTitle(
    { conditions: [], groups: [], unit: { kind: "none" }, ...metric },
    copy,
  );

describe("a figure written out", () => {
  it.each<[string, Partial<Metric> & Pick<Metric, "operation">]>([
    ["Records", { operation: "count" }],
    [
      "Total amount by currency, only status = success and isTest ≠ true",
      {
        operation: "sum",
        path: "/amount",
        groups: [{ kind: "field", path: "/currency" }],
        conditions: [
          is("/status", "success"),
          { path: "/isTest", operator: "isNot", values: ["true"] },
        ],
        unit: { kind: "currency", path: "/currency", minor: false },
      },
    ],
    [
      "Share of all records with status_code ≥ 500 by Day and Page",
      {
        operation: "share",
        share: {
          conditions: [
            { path: "/status_code", operator: "gte", values: ["500"] },
          ],
          base: "all",
        },
        groups: [{ kind: "time", interval: "day" }, { kind: "page" }],
      },
    ],
    [
      "Share with error / code = a, b, of records that have a value",
      {
        operation: "share",
        share: { conditions: [is("/error/code", "a", "b")], base: "answered" },
      },
    ],
    [
      "Total fee ÷ Records (paid set and note not set)",
      {
        operation: "ratio",
        parts: [
          { operation: "sum", path: "/fee" },
          {
            operation: "count",
            conditions: [
              { path: "/paid", operator: "present", values: [] },
              { path: "/note", operator: "absent", values: [] },
            ],
          },
        ],
        unit: { kind: "custom", name: "x", divideBy: 1 },
      },
    ],
    [
      "Total in − Total out (EUR)",
      {
        operation: "difference",
        parts: [
          { operation: "sum", path: "/in" },
          { operation: "sum", path: "/out" },
        ],
        unit: { kind: "currency", code: "EUR", minor: false },
      },
    ],
    [
      "Total weight (kg)",
      {
        operation: "sum",
        path: "/weight",
        unit: { kind: "convert", name: " kg ", path: "/unit", factors: {} },
      },
    ],
    [
      "size p95 (MiB)",
      {
        operation: "p95",
        path: "/size",
        unit: { kind: "bytes", shown: "MiB" },
      },
    ],
  ])("%s", (text, metric) => {
    expect(title(metric)).toBe(text);
  });

  it("names what a share is taken from", () => {
    const labels = (base: "all" | "answered") =>
      metricLabels(
        {
          operation: "share",
          share: { conditions: [is("/a", "b")], base },
          conditions: [],
          groups: [],
          unit: { kind: "none" },
        },
        copy,
      );
    expect(labels("all").base).toBe("All records");
    expect(labels("answered").base).toBe("Records with a value");
    expect(labels("all").raw("Total")).toBe("Total (as recorded)");
    expect(fieldName("/a~1b/c")).toBe("a/b / c");
  });
});

it.each<[string, Partial<Metric> & Pick<Metric, "operation">]>([
  [
    "Total amount (EUR), one per orderId (highest) by Day",
    {
      operation: "sum",
      path: "/amount",
      each: { by: "/orderId", keep: "max" },
      unit: { kind: "currency", code: "EUR", minor: false },
      groups: [{ kind: "time", interval: "day" }],
    },
  ],
  [
    "Average records per visitor",
    { operation: "avg", each: { by: "visitor", keep: "count" } },
  ],
  [
    "Average records per orderId",
    {
      operation: "avg",
      path: "/amount",
      each: { by: "/orderId", keep: "count" },
      unit: { kind: "currency", code: "EUR", minor: false },
    },
  ],
  [
    "Different account, only Latest remaining ≤ 3200",
    {
      operation: "count",
      each: {
        by: "/account",
        keep: "latest",
        reach: { path: "/remaining", operator: "lte", value: "3200" },
      },
    },
  ],
  [
    "Different orderId by Latest status and Day",
    {
      operation: "count",
      each: {
        by: "/orderId",
        keep: "latest",
        reach: { path: "/status", operator: "present", value: "" },
      },
      groups: [
        { kind: "field", path: "/status" },
        { kind: "time", interval: "day" },
      ],
    },
  ],
  [
    "Different orderId, only First status set",
    {
      operation: "count",
      each: {
        by: "/orderId",
        keep: "first",
        reach: { path: "/status", operator: "present", value: "" },
      },
    },
  ],
  [
    "Different orderId, only records per orderId ≥ …",
    { operation: "count", each: { by: "/orderId", keep: "count" } },
  ],
])("says what is taken of each object: %s", (text, metric) =>
  expect(title(metric)).toBe(text),
);

it("names the other event, and whose records a condition is about", () => {
  expect(
    metricTitle(
      {
        operation: "ratio",
        conditions: [is("/status", "success")],
        groups: [{ kind: "field", path: "/currency" }],
        unit: { kind: "none" },
        parts: [
          { operation: "sum", path: "/amount", event: "custom:refund" },
          { operation: "sum", path: "/amount" },
        ],
      },
      copy,
    ),
  ).toBe("refund · Total amount ÷ Total amount (status = success) by currency");
  expect(
    metricProblemText(
      { code: "otherGroup", path: "/channel", event: "custom:refund" },
      copy,
    ),
  ).toContain("refund has no field channel");
  expect(cutText(401, copy)).toContain(
    "has up to 401 groups and a card holds 400",
  );
});

it("says what is missing, or what is too much", () => {
  expect(metricProblemText({ code: "incomplete", part: "object" }, copy)).toBe(
    copy.incomplete.object,
  );
  expect(metricProblemText({ code: "tooLong" }, copy)).toBe(
    copy.problems.tooLong,
  );
  expect(
    metricProblemText(
      { code: "tooManyGroups", path: "/account", count: 401, limit: 400 },
      copy,
    ),
  ).toContain(
    "up to 401 groups and takes at most 400. Keep some of the values of account",
  );
  expect(
    metricProblemText(
      { code: "tooManySamples", path: "/took", count: 30_000, limit: 20_000 },
      copy,
    ),
  ).toContain("reads at most 20000");
  expect(
    metricProblemText({ code: "listField", path: "/tags" }, copy),
  ).toContain("tags is a list");
});
