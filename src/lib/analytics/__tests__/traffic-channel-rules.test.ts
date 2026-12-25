// @vitest-environment node
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  type AdPlatformId,
  buildAdPlatformSqlExpression,
  buildReferrerSiteSqlExpression,
  buildTrafficChannelSqlExpression,
  classifyAdPlatform,
  classifyReferrerSite,
  classifyTrafficChannel,
  type TrafficChannelId,
  type TrafficChannelInput,
} from "@/lib/analytics/traffic-channel-rules";

const CASES: ReadonlyArray<readonly [TrafficChannelInput, TrafficChannelId]> = [
  [{}, "direct"],
  [{ referrerHost: "example.com" }, "referral"],
  // Referrers match a domain and its subdomains, not a similar name.
  [{ referrerHost: "google.com" }, "organic_search"],
  [{ referrerHost: "www.google.com" }, "organic_search"],
  [{ referrerHost: "notgoogle.com" }, "referral"],
  [{ referrerHost: "google.com.evil.test" }, "referral"],
  [{ referrerHost: "l.facebook.com" }, "social"],
  [{ referrerHost: "t.co" }, "social"],
  [{ referrerHost: "lnkd.in" }, "social"],
  [{ referrerHost: "youtu.be" }, "social"],
  [{ referrerHost: "reddit.co" }, "referral"],
  // AI assistants, also under the domain of a search engine.
  [{ referrerHost: "chatgpt.com" }, "ai_assistant"],
  [{ referrerHost: "www.perplexity.ai" }, "ai_assistant"],
  [{ referrerHost: "gemini.google.com" }, "ai_assistant"],
  [{ referrerHost: "yiyan.baidu.com" }, "ai_assistant"],
  [{ utmSource: "ChatGPT.com" }, "ai_assistant"],
  [{ utmSource: "chatgpt.com", utmMedium: "referral" }, "ai_assistant"],
  [{ utmSource: "chatgpt.com", utmMedium: "cpc" }, "paid_search"],
  // UTM values win over the referrer.
  [{ utmMedium: "cpc", referrerHost: "facebook.com" }, "paid_search"],
  [{ utmMedium: "Paid-Social" }, "paid_social"],
  [{ utmMedium: "banner" }, "display"],
  [{ utmMedium: "newsletter" }, "email"],
  [{ utmMedium: "partner" }, "affiliate"],
  [{ utmMedium: "unknown" }, "other"],
  [{ utmCampaign: "spring", referrerHost: "google.com" }, "campaign"],
  // Ad clicks, unless the medium says what kind of ad it was.
  [{ queryString: "?gclid=a1", referrerHost: "google.com" }, "paid_search"],
  [{ queryString: "gclid=a1" }, "paid_search"],
  [{ queryString: "?a=1&msclkid=a1&b=2" }, "paid_search"],
  [{ queryString: "?gclid=a1", utmCampaign: "spring" }, "paid_search"],
  [{ queryString: "?gclid=a1", utmMedium: "display" }, "display"],
  [{ queryString: "?ttclid=a1", referrerHost: "tiktok.com" }, "paid_social"],
  [{ queryString: "?li_fat_id=a1" }, "paid_social"],
  [{ queryString: "?twclid=a1" }, "paid_social"],
  [{ queryString: "?gbraid=a1" }, "paid_search"],
  [{ queryString: "?wbraid=a1" }, "paid_search"],
  [{ queryString: "?yclid=a1" }, "paid_search"],
  [{ queryString: "?bd_vid=a1" }, "paid_search"],
  [{ queryString: "?dclid=a1" }, "display"],
  [{ queryString: "?gclid=", referrerHost: "google.com" }, "organic_search"],
  [{ queryString: "?gclid=&a=1" }, "direct"],
  [{ queryString: "?my_gclid=a1" }, "direct"],
  [{ queryString: "?q=gclid" }, "direct"],
  // Exact query-key delimiters and case-insensitive click-ID matching.
  [{ queryString: "" }, "direct"],
  [{ queryString: "?" }, "direct"],
  [{ queryString: "??gclid=a1" }, "paid_search"],
  [{ queryString: "GCLID=a1" }, "paid_search"],
  [{ queryString: "?GCLID=a1" }, "paid_search"],
  [{ queryString: "?a=1&MSCLKID=a1&b=2" }, "paid_search"],
  [{ queryString: "?TTCLID=a1" }, "paid_social"],
  [{ queryString: "?Fbclid=a1" }, "social"],
  [{ queryString: "?GCLID=" }, "direct"],
  [{ queryString: "?GCLID=&a=1" }, "direct"],
  [{ queryString: "?next=https://x.com?gclid=1" }, "direct"],
  [{ queryString: "?next=https://x.com?ttclid=1" }, "direct"],
  [{ queryString: "?next=https://x.com?fbclid=1" }, "direct"],
  [{ queryString: "?foo-gclid=1" }, "direct"],
  [{ queryString: "?foo.gclid=1" }, "direct"],
  [{ queryString: "?Xgclid=1" }, "direct"],
  // Facebook adds fbclid to ordinary links too.
  [{ queryString: "?fbclid=a1" }, "social"],
  [{ queryString: "?fbclid=a1", referrerHost: "m.facebook.com" }, "social"],
  [{ queryString: "?fbclid=a1", referrerHost: "example.com" }, "referral"],
  [{ queryString: "?fbclid=a1", utmCampaign: "spring" }, "campaign"],
  // Coming back from a payment page is not a new source.
  [{ referrerHost: "checkout.stripe.com" }, "direct"],
  [{ referrerHost: "www.paypal.com" }, "direct"],
  [{ referrerHost: "pay.google.com" }, "direct"],
  [{ referrerHost: "stripe.com" }, "referral"],
  [{ referrerHost: "paypal.com", utmMedium: "email" }, "email"],
];

const PLATFORMS: ReadonlyArray<
  readonly [TrafficChannelInput, AdPlatformId | ""]
> = [
  [{}, ""],
  [{ utmMedium: "cpc" }, ""],
  [{ queryString: "?gclid=a1" }, "google"],
  [{ queryString: "?dclid=a1" }, "google"],
  [{ queryString: "?a=1&msclkid=a1", utmMedium: "cpc" }, "microsoft"],
  [{ queryString: "?ttclid=a1" }, "tiktok"],
  [{ queryString: "?li_fat_id=a1" }, "linkedin"],
  [{ queryString: "?twclid=a1" }, "x"],
  [{ queryString: "?bd_vid=a1" }, "baidu"],
  [{ queryString: "?yclid=a1" }, "yandex"],
  [{ queryString: "?gclid=" }, ""],
  // Only paid if the medium says so.
  [{ queryString: "?fbclid=a1" }, ""],
  [{ queryString: "?fbclid=a1", utmMedium: "social" }, ""],
  [{ queryString: "?fbclid=a1", utmMedium: "Paid_Social" }, "meta"],
  [{ queryString: "?fbclid=a1", utmMedium: "cpc" }, "meta"],
  // Exact query-key delimiters and case-insensitive click-ID matching.
  [{ queryString: "" }, ""],
  [{ queryString: "?" }, ""],
  [{ queryString: "GCLID=a1" }, "google"],
  [{ queryString: "?GCLID=a1" }, "google"],
  [{ queryString: "?TTCLID=a1" }, "tiktok"],
  [{ queryString: "?Fbclid=a1" }, ""],
  [{ queryString: "?Fbclid=a1", utmMedium: "cpc" }, "meta"],
  [{ queryString: "?GCLID=" }, ""],
  [{ queryString: "?GCLID=&a=1" }, ""],
  [{ queryString: "?next=https://x.com?gclid=1" }, ""],
  [{ queryString: "?next=https://x.com?ttclid=1" }, ""],
  [{ queryString: "?next=https://x.com?fbclid=1", utmMedium: "cpc" }, ""],
  [{ queryString: "?foo-gclid=1" }, ""],
  [{ queryString: "?foo.gclid=1" }, ""],
  [{ queryString: "?Xgclid=1" }, ""],
];

describe("ad platform rules", () => {
  it.each(PLATFORMS)("classifies %j as %s", (visit, platform) => {
    expect(classifyAdPlatform(visit)).toBe(platform);
  });

  it("gives the same platforms in SQL", () => {
    const db = new DatabaseSync(":memory:");
    try {
      const read = db.prepare(
        `SELECT ${buildAdPlatformSqlExpression("v.")} AS platform
         FROM (SELECT ? AS query_string, ? AS utm_medium) v`,
      );
      for (const [visit, platform] of PLATFORMS)
        expect(
          read.get(visit.queryString ?? null, visit.utmMedium ?? null)!
            .platform,
        ).toBe(platform);
    } finally {
      db.close();
    }
  });
});

const SITES = [
  ["", ""],
  ["bing.com", "bing.com"],
  ["cn.bing.com", "bing.com"],
  ["www.google.com.hk", "google.com"],
  ["google.de", "google.com"],
  // Sites of their own under the domain of another one.
  ["gemini.google.com", "gemini.google.com"],
  ["pay.google.com", "pay.google.com"],
  ["yiyan.baidu.com", "yiyan.baidu.com"],
  ["m.baidu.com", "baidu.com"],
  ["t.co", "x.com"],
  ["mobile.twitter.com", "x.com"],
  ["chat.openai.com", "chatgpt.com"],
  ["l.facebook.com", "facebook.com"],
  // Only a similar name.
  ["notbing.com", "notbing.com"],
  ["bing.com.evil.test", "bing.com.evil.test"],
  // Other sites may differ by subdomain.
  ["www.example.com", "example.com"],
  ["blog.example.com", "blog.example.com"],
] as const;

describe("referrer sites", () => {
  it.each(SITES)("shows %j as %j", (host, site) => {
    expect(classifyReferrerSite(host)).toBe(site);
  });

  it("gives the same sites in SQL", () => {
    const sql = buildReferrerSiteSqlExpression("v.");
    expect(sql.length).toBeLessThan(8_000);
    const db = new DatabaseSync(":memory:");
    try {
      const read = db.prepare(
        `SELECT ${sql} AS site FROM (SELECT ? AS referrer_host) v`,
      );
      for (const [host, site] of SITES) expect(read.get(host)!.site).toBe(site);
      expect(read.get(null)!.site).toBe("");
    } finally {
      db.close();
    }
  });
});

describe("traffic channel rules", () => {
  it.each(CASES)("classifies %j as %s", (visit, channel) => {
    expect(classifyTrafficChannel(visit)).toBe(channel);
  });

  it("gives the same channels in SQL", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`CREATE TABLE visits (
        id INTEGER PRIMARY KEY, referrer_host TEXT, query_string TEXT,
        utm_source TEXT, utm_medium TEXT, utm_campaign TEXT
      )`);
      const insert = db.prepare(
        "INSERT INTO visits VALUES (NULL, ?, ?, ?, ?, ?)",
      );
      for (const [visit] of CASES)
        insert.run(
          visit.referrerHost ?? null,
          visit.queryString ?? null,
          visit.utmSource ?? null,
          visit.utmMedium ?? null,
          visit.utmCampaign ?? null,
        );
      for (const [prefix, relation] of [
        ["", "visits"],
        ["v.", "visits v"],
      ] as const) {
        const rows = db
          .prepare(
            `SELECT ${buildTrafficChannelSqlExpression(prefix)} AS channel
             FROM ${relation} ORDER BY id`,
          )
          .all();
        expect(
          rows.map((row, index) => [CASES[index]![0], row.channel]),
        ).toEqual(CASES);
      }
    } finally {
      db.close();
    }
  });

  it("stays within the limits of D1", () => {
    const sql = buildTrafficChannelSqlExpression("attribution_entry.");
    // A statement can contain the expression several times; the limit is 100 KB.
    expect(sql.length).toBeLessThan(12_000);
    // At most 100 levels: a chain of OR is as deep as it is long.
    for (const branch of sql.split("WHEN "))
      expect(branch.split(" OR ").length).toBeLessThan(80);
    // "?" would look like a parameter.
    expect(sql).not.toContain("?");
    expect(buildAdPlatformSqlExpression("attribution_entry.")).not.toContain(
      "?",
    );
  });
});
