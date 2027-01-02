import { describe, expect, it, vi } from "vitest";

import {
  AI_REQUEST_VERIFICATION as verification,
  createAiIpVerifier,
  parseReportedAiIp,
} from "./network";

const feed = {
  url: "https://openai.com/gptbot.json",
  scope: "client",
} as const;
const sameOriginSecondFeed = {
  url: "https://openai.com/searchbot.json",
  scope: "client",
} as const;
const sharedFeed = {
  url: "https://claude.com/crawling/bots.json",
  scope: "provider",
} as const;
const sampleRanges = [
  { ipv4Prefix: "192.0.2.64/26" },
  { ipv6Prefix: "2001:db8:100::/48" },
];

describe("AI request IP evidence", () => {
  it("checks IPv4 and IPv6 prefixes including native and mapped addresses", async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({ prefixes: sampleRanges }),
    );
    const verify = createAiIpVerifier({ fetcher });
    for (const value of [
      "192.0.2.64",
      "192.0.2.127",
      "::ffff:192.0.2.66",
      "2001:0db8:0100:0000::1",
    ]) {
      await expect(verify(feed, parseReportedAiIp(value))).resolves.toBe(
        verification.reportedIpMatch,
      );
    }
    for (const value of ["192.0.2.63", "192.0.2.128", "2001:db8:101::1"]) {
      await expect(verify(feed, parseReportedAiIp(value))).resolves.toBe(
        verification.reportedIpMismatch,
      );
    }
    expect(parseReportedAiIp("192.000.2.64")).toBeNull();
    expect(parseReportedAiIp("fe80::1%eth0")).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(feed.url, {
      redirect: "error",
      signal: expect.any(AbortSignal),
      headers: { accept: "application/json" },
    });
  });

  it("coalesces simultaneous fetches and distinguishes provider-wide matches", async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) =>
      Response.json({
        prefixes:
          url === sameOriginSecondFeed.url
            ? [{ ipv4Prefix: "198.51.100.0/24" }]
            : sampleRanges,
      }),
    );
    const verify = createAiIpVerifier({ fetcher });
    const ip = parseReportedAiIp("192.0.2.65");
    expect(
      await Promise.all([
        verify(feed, ip),
        verify(feed, ip),
        verify(sharedFeed, ip),
        verify(sameOriginSecondFeed, ip),
      ]),
    ).toEqual([
      verification.reportedIpMatch,
      verification.reportedIpMatch,
      verification.reportedProviderIpMatch,
      verification.reportedIpMismatch,
    ]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    await expect(verify(feed, null)).resolves.toBe(verification.declared);
    await expect(verify(null, ip)).resolves.toBe(verification.unavailable);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("does not use stale lists during provider failure and refreshes after backoff", async () => {
    const now = vi.fn().mockReturnValue(1000);
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ prefixes: sampleRanges }))
      .mockRejectedValueOnce(new Error("provider unavailable"))
      .mockResolvedValueOnce(
        Response.json({ prefixes: [{ ipv4Prefix: "198.51.100.0/24" }] }),
      );
    const verify = createAiIpVerifier({ fetcher, now });
    const ip = parseReportedAiIp("192.0.2.65");
    await expect(verify(feed, ip)).resolves.toBe(verification.reportedIpMatch);
    now.mockReturnValue(3_601_000);
    await expect(verify(feed, ip)).resolves.toBe(verification.unavailable);
    now.mockReturnValue(3_660_999);
    await expect(verify(feed, ip)).resolves.toBe(verification.unavailable);
    expect(fetcher).toHaveBeenCalledTimes(2);
    now.mockReturnValue(3_661_000);
    await expect(verify(feed, ip)).resolves.toBe(
      verification.reportedIpMismatch,
    );
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it.each([
    [],
    [{ ipv4Prefix: "0.0.0.0/0" }],
    [{ ipv4Prefix: "192.0.2.64/26" }, { ipv4Prefix: "192.0.2.66/26" }],
    [{ ipv4Prefix: "192.0.2.64/33" }],
    [{ ipv4Prefix: "192.0.2.64/26", ipv6Prefix: "2001:db8:100::/48" }],
    [{ ipv6Prefix: "192.0.2.64/26" }],
  ] as const)(
    "treats incomplete or malformed network feeds as unavailable",
    async (...prefixes) => {
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json({ prefixes }),
      );
      const verify = createAiIpVerifier({ fetcher });
      await expect(verify(feed, parseReportedAiIp("192.0.2.65"))).resolves.toBe(
        verification.unavailable,
      );
    },
  );
});
