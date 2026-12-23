import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import {
  EditorIssueList,
  schemaIssues,
  visualIssues,
} from "@/components/dashboard/custom-dashboards/canvas-editor-issues";

it("names where each problem is and leads to that control", () => {
  const visual = visualIssues(
    [
      {
        path: ["bindings", "size"],
        code: "ROLE_REQUIRED",
        suggestion: "Map a compatible field.",
      },
    ],
    "en",
  );
  expect(visual[0]?.path).toEqual(["visualization", "bindings", "size"]);
  const schema = schemaIssues(
    [{ code: "custom", path: ["queries", 1, "context"], message: "bad" }],
    "en",
  );
  expect(schema[0]?.path).toEqual(["queries", 1, "context"]);

  const onLocate = vi.fn();
  const node = document.createElement("div");
  const root = createRoot(node);
  act(() =>
    root.render(
      <EditorIssueList
        issues={[...visual, ...schema]}
        locale="en"
        onLocate={onLocate}
      />,
    ),
  );
  const buttons = node.querySelectorAll("button");
  expect(buttons).toHaveLength(2);
  act(() => buttons[0]!.click());
  expect(onLocate).toHaveBeenCalledWith(["visualization", "bindings", "size"]);
  act(() => root.unmount());
});
