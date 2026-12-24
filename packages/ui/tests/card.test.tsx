import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";

import { Card, CardHeader, CardTitle } from "../src/components/ui/card";

describe("CardTitle", () => {
  it("renders a div with data-slot=card-title by default", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () =>
        root.render(
          <Card>
            <CardHeader>
              <CardTitle className="custom-title">Active visitors</CardTitle>
            </CardHeader>
          </Card>,
        ),
      );

      const title = host.querySelector('[data-slot="card-title"]');
      expect(title).not.toBeNull();
      expect(title?.tagName).toBe("DIV");
      expect(title?.textContent).toBe("Active visitors");
      expect(title?.className).toContain("text-sm");
      expect(title?.className).toContain("font-medium");
      expect(title?.className).toContain("custom-title");
      expect(host.querySelectorAll("h1")).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("renders the child heading element with data-slot=card-title when asChild is true", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () =>
        root.render(
          <Card>
            <CardHeader>
              <CardTitle
                asChild
                className="inline-flex items-center gap-2 text-xl"
              >
                <h1>
                  <svg aria-hidden="true" data-testid="title-icon" />
                  Sign in
                </h1>
              </CardTitle>
            </CardHeader>
          </Card>,
        ),
      );

      const headings = host.querySelectorAll("h1");
      expect(headings).toHaveLength(1);
      const heading = headings[0];
      expect(heading.getAttribute("data-slot")).toBe("card-title");
      expect(heading.className).toContain("font-medium");
      expect(heading.className).toContain("inline-flex");
      expect(heading.className).toContain("text-xl");
      expect(heading.textContent).toBe("Sign in");
      expect(
        heading
          .querySelector('[data-testid="title-icon"]')
          ?.getAttribute("aria-hidden"),
      ).toBe("true");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
