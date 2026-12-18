import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";

import {
  EditorIssueList,
  issuePlace,
  jsonIssue,
  readIssues,
  schemaIssues,
  visualIssues,
} from "@/components/dashboard/custom-dashboards/canvas-editor-issues";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

it("names places in the user's words instead of raw paths", () => {
  expect(issuePlace(["queries", 1, "range"], "en")).toBe(
    "Query 2 · Date range",
  );
  expect(issuePlace(["transforms", 0, "inputs", 2], "zh")).toBe(
    "转换 1 · 输入 · #3",
  );
  expect(issuePlace(["visualization", "bindings", "x", 0], "en")).toMatch(
    /^Chart · Fields · /,
  );
  expect(issuePlace(["somethingNew"], "en")).toBe("somethingNew");
  expect(issuePlace([], "en")).toBeUndefined();
});

it("turns schema problems into short sentences and keeps the original text", () => {
  const schema = z.object({
    title: z.string(),
    size: z.number().max(4),
  });
  const parsed = schema.safeParse({ size: 9 });
  expect(parsed.success).toBe(false);
  if (parsed.success) return;
  const issues = schemaIssues(parsed.error.issues, "en");
  expect(issues).toEqual([
    expect.objectContaining({ where: "Title", what: "This is required" }),
    expect.objectContaining({ where: "Size", what: "This is out of range" }),
  ]);
  expect(issues[0]?.detail).toBeTruthy();
  expect(jsonIssue("en").what).toMatch(/valid JSON/);
});

it("explains chart and data problems without codes", () => {
  expect(
    visualIssues(
      [
        {
          path: ["bindings", "y"],
          code: "ROLE_REQUIRED",
          suggestion: "bind y",
        },
      ],
      "en",
    ),
  ).toEqual([
    expect.objectContaining({ what: "Pick a field here", detail: "bind y" }),
  ]);
  const issues = readIssues(
    {
      queries: [
        { status: "ok", queryId: "a" },
        { status: "error", queryId: "b", code: "timeout" },
      ],
      transformIssues: [
        {
          side: "reference",
          issue: {
            code: "unknown_field",
            path: ["transforms", 0],
            message: "missing field",
          },
        },
      ],
    },
    (id) => `Q:${id}`,
    "en",
  );
  expect(issues).toEqual([
    {
      where: "Q:b",
      what: "The data couldn't be loaded",
      detail: "timeout",
    },
    {
      where: "Comparison data · Transform 1",
      what: "The referenced field doesn't exist",
      detail: "missing field",
    },
  ]);
});

it("lists problems with a count, hides details unless asked, and takes focus", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
  const issues = [
    { where: "Title", what: "This is required", detail: "raw one" },
    { what: "This isn't valid", detail: "raw two" },
  ];
  act(() => root.render(<EditorIssueList issues={issues} locale="en" />));
  const alert = host.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("2 things to fix");
  expect(alert?.textContent).toContain("Title: This is required");
  expect(alert?.textContent).not.toContain("raw one");
  act(() =>
    root.render(
      <EditorIssueList issues={issues} locale="en" showDetail autoFocus />,
    ),
  );
  expect(host.textContent).toContain("raw one");
  expect(document.activeElement).toBe(host.querySelector('[role="alert"]'));
  act(() => root.render(<EditorIssueList issues={[]} locale="en" />));
  expect(host.querySelector('[role="alert"]')).toBeNull();
});
