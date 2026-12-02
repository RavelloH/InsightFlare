import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AdaptiveSiteIcon,
  DomainOrUrlIcon,
  ensureAdaptiveSiteIconFilter,
  resolveFaviconUrlForLabel,
} from "./index";

let container: HTMLDivElement;
let root: Root;
const filterId = "insightflare-adaptive-site-icon-dark";

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.getElementById(filterId)?.closest("svg")?.remove();
});
describe("adaptive site icon", () => {
  it("shares one rendering filter per document", () => {
    ensureAdaptiveSiteIconFilter(document);
    ensureAdaptiveSiteIconFilter(document);
    expect(document.querySelectorAll("#" + filterId)).toHaveLength(1);
  });
  it("loads lazily, preserves the source, and falls back on errors", async () => {
    await act(async () =>
      root.render(<DomainOrUrlIcon label="github.com" unknownLabel="Direct" />),
    );
    const img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("https://github.com/favicon.ico");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.hasAttribute("data-adaptive-icon-inversion")).toBe(true);
    expect(img.className).toContain("dark:[filter:url(#" + filterId + ")]");
    const fallback = container.querySelector("[data-site-icon-fallback]")!;
    expect(fallback.textContent).toBe("G");
    expect(fallback.className).toContain("opacity-100");
    expect(img.className).toContain("opacity-0");
    expect(img.className).toContain("duration-[180ms]");
    expect(fallback.className).toContain("duration-[180ms]");
    expect(img.className).toContain("motion-reduce:transition-none");
    await act(async () => img.dispatchEvent(new Event("load")));
    expect(img.className).toContain("opacity-100");
    expect(fallback.className).toContain("opacity-0");
    expect(container.querySelector("img")).toBe(img);
    await act(async () => img.dispatchEvent(new Event("error")));
    expect(container.querySelector("img")).toBeNull();
    expect(fallback.className).toContain("opacity-100");
    expect(container.textContent).toBe("G");
  });
  it("resets failures when the source changes and preserves explicit URLs", async () => {
    await act(async () =>
      root.render(<AdaptiveSiteIcon src="/a.svg" fallback="A" />),
    );
    await act(async () =>
      container.querySelector("img")!.dispatchEvent(new Event("error")),
    );
    await act(async () =>
      root.render(<AdaptiveSiteIcon src="/b.svg" fallback="B" size={20} />),
    );
    const img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("/b.svg");
    expect(img.getAttribute("width")).toBe("20");
    expect(container.textContent).toBe("B");
  });
  it("does not fetch a direct or unknown source", async () => {
    await act(async () =>
      root.render(<DomainOrUrlIcon label="Direct" unknownLabel="Direct" />),
    );
    expect(container.querySelector("img")).toBeNull();
  });
  it("accepts domain and HTTP(S) URLs, but rejects paths and other protocols", () => {
    expect(resolveFaviconUrlForLabel("github.com/path")).toBe(
      "https://github.com/favicon.ico",
    );
    expect(resolveFaviconUrlForLabel("//example.com/path")).toBe(
      "https://example.com/favicon.ico",
    );
    expect(resolveFaviconUrlForLabel("https://example.com/a")).toBe(
      "https://example.com/favicon.ico",
    );
    expect(resolveFaviconUrlForLabel("/local")).toBeNull();
    expect(resolveFaviconUrlForLabel("ftp://example.com")).toBeNull();
    expect(
      resolveFaviconUrlForLabel("https://user:pass@example.com"),
    ).toBeNull();
  });
});
