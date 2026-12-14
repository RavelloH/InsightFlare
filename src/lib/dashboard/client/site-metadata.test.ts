import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fetchPrivateJson } from "@/lib/dashboard/client/request";

import {
  fetchPrivateSiteMetadata,
  privateSiteIconResolver,
} from "./site-metadata";

vi.mock("@/lib/dashboard/client/request", () => ({
  fetchPrivateJson: vi.fn(),
}));

describe("private site metadata cache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(fetchPrivateJson).mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("deduplicates overlapping fields and normalizes equivalent root URLs", async () => {
    vi.mocked(fetchPrivateJson)
      .mockResolvedValueOnce({
        ok: true,
        data: { icon: "https://one.example.com/icon.png" },
      })
      .mockResolvedValueOnce({ ok: true, data: { title: "One" } });
    const icon = fetchPrivateSiteMetadata("https://one.example.com", ["icon"]);
    const metadata = fetchPrivateSiteMetadata(
      "https://one.example.com/#fragment",
      ["icon", "title"],
    );
    await expect(icon).resolves.toMatchObject({
      icon: "https://one.example.com/icon.png",
    });
    await expect(metadata).resolves.toEqual({
      icon: "https://one.example.com/icon.png",
      title: "One",
    });
    expect(fetchPrivateJson).toHaveBeenCalledTimes(2);
    expect(fetchPrivateJson).toHaveBeenLastCalledWith(
      "/api/private/resources/site-meta",
      { url: "https://one.example.com/", fields: "title" },
      { cache: "no-store" },
    );
    expect(privateSiteIconResolver?.cachedIcon("https://one.example.com")).toBe(
      "https://one.example.com/icon.png",
    );
  });

  it("expires failures separately without discarding successful fields", async () => {
    vi.mocked(fetchPrivateJson)
      .mockResolvedValueOnce({
        ok: true,
        data: { icon: "https://two.example.com/icon.png" },
      })
      .mockRejectedValueOnce(new Error("temporary"))
      .mockResolvedValueOnce({ ok: true, data: { title: "Recovered" } });
    const url = "https://two.example.com";
    await fetchPrivateSiteMetadata(url, ["icon"]);
    await expect(fetchPrivateSiteMetadata(url, ["title"])).resolves.toEqual({
      icon: "https://two.example.com/icon.png",
      title: null,
    });
    await fetchPrivateSiteMetadata(url, ["title"]);
    expect(fetchPrivateJson).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(61_000);
    await expect(
      fetchPrivateSiteMetadata(url, ["title", "icon"]),
    ).resolves.toEqual({
      icon: "https://two.example.com/icon.png",
      title: "Recovered",
    });
    expect(fetchPrivateJson).toHaveBeenCalledTimes(3);
  });
  it("bounds the shared cache and discovers missing icons through the resolver", async () => {
    const oldUrl = "https://old-cache.example.com";
    vi.mocked(fetchPrivateJson).mockResolvedValue({
      ok: true,
      data: { icon: null },
    });
    expect(await privateSiteIconResolver?.discoverIcon(oldUrl)).toBeNull();
    expect(privateSiteIconResolver?.cachedIcon(oldUrl)).toBeNull();
    for (let index = 0; index < 512; index++) {
      await fetchPrivateSiteMetadata(
        "https://cache-" + index + ".example.com",
        ["icon"],
      );
    }
    expect(privateSiteIconResolver?.cachedIcon(oldUrl)).toBeUndefined();
    expect(
      privateSiteIconResolver?.cachedIcon("https://cache-511.example.com"),
    ).toBeNull();
    vi.mocked(fetchPrivateJson).mockResolvedValueOnce({
      ok: true,
      data: { icon: "https://old-cache.example.com/favicon.png" },
    });
    expect(await privateSiteIconResolver?.discoverIcon(oldUrl)).toBe(
      "https://old-cache.example.com/favicon.png",
    );
  });
});
