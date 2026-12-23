import { expect, test } from "@playwright/test";

import {
  assertP3LocalOrigin,
  openP3Dashboard,
} from "./support/p3-canvas-browser";
import { resolveP3Fixture } from "./support/p3-canvas-matrix";

test("P3 R03: real duration remains readable in 1×1 and 1×2 cards", async ({
  page,
  baseURL,
}, info) => {
  test.skip(
    process.env.INSIGHTFLARE_P3_NUMERIC !== "1",
    "Requires the local P3 Worker Demo",
  );
  test.setTimeout(90000);
  if (!baseURL) throw Error("Local P3 Demo baseURL required");
  assertP3LocalOrigin(baseURL);
  const manifest = { mode: "demo-worker" } as const;
  for (const size of ["cube", "tall"] as const) {
    const fixture = resolveP3Fixture(manifest, {
      size,
      category: "metric",
      preset: "gauge",
    });
    if (!fixture) throw Error("Missing gauge fixture");
    await openP3Dashboard(page, manifest, fixture, "2");
    const card = page.locator('[data-card-id="' + fixture.cardId + '"]');
    await card.scrollIntoViewIfNeeded();
    const scalar = card.locator("[data-canvas-scalar]");
    await expect(scalar).toBeVisible({ timeout: 20000 });
    // The shared meter uses the app tooltip for hover and retains the full
    // unrounded value for screen readers; a native title would duplicate it.
    const exact = scalar.locator(".sr-only");
    await expect(exact).toHaveText(/^\d+\.\d{3,}(?: ms)?$/);
    const raw = (await exact.innerText()).trim();
    await expect(scalar).toMatchAriaSnapshot(`- strong: "${raw}"`);
    expect(await scalar.getAttribute("title")).toBeNull();
    await scalar.hover();
    const tip = page.getByRole("tooltip");
    await expect(tip).toHaveText(raw);
    await expect(tip).toBeVisible();
    await expect(tip).toHaveAttribute("data-slot", "tooltip-content");
    await page.keyboard.press("Escape");
    await expect(scalar).toHaveAttribute("data-state", "closed");
    await expect(scalar.locator("[data-canvas-scalar-display]")).toHaveText(
      /^\d+(\.\d{1,2})? ms$/,
    );
    const formatted = new Intl.NumberFormat("en", {
      style: "unit",
      unit: "millisecond",
      maximumFractionDigits: 2,
    }).format(Number(raw.split(" ")[0]));
    await expect(scalar.locator("[data-canvas-scalar-display]")).toHaveText(
      formatted,
    );
    const geometry = await scalar
      .locator("[data-canvas-scalar-display]")
      .evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const cardBounds = el
          .closest("[data-card-id]")!
          .getBoundingClientRect();
        return Array.from(range.getClientRects()).every(
          (rect) =>
            rect.left >= cardBounds.left - 1 &&
            rect.right <= cardBounds.right + 1 &&
            rect.top >= cardBounds.top - 1 &&
            rect.bottom <= cardBounds.bottom + 1,
        );
      });
    expect(geometry).toBe(true);
    const path = info.outputPath("duration-" + size + ".png");
    await card.screenshot({ path });
    await info.attach("duration-" + size, {
      path,
      contentType: "image/png",
    });
  }
});
