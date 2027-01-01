/**
 * The one definition of acquisition channels. The SQL expression and
 * `classifyTrafficChannel` (demo and realtime) must give the same result; a
 * test runs both over the same visits.
 */

export const TRAFFIC_CHANNEL_IDS = [
  "direct",
  "organic_search",
  "ai_assistant",
  "social",
  "paid_search",
  "paid_social",
  "display",
  "email",
  "affiliate",
  "referral",
  "campaign",
  "other",
] as const;

export type TrafficChannelId = (typeof TRAFFIC_CHANNEL_IDS)[number];

type ChannelRules = Partial<Record<TrafficChannelId, readonly string[]>>;

const UTM_MEDIUMS = {
  paid_search: ["cpc", "ppc", "paidsearch", "paid-search"],
  paid_social: ["paid_social", "paid-social", "social_ads", "social-ads"],
  display: ["display", "banner", "programmatic"],
  email: ["email", "newsletter"],
  affiliate: ["affiliate", "partner"],
  other: ["other", "unknown", "unclassified"],
} as const satisfies ChannelRules;

/**
 * Query parameters that ad platforms add to the landing page of an ad.
 * `fbclid` is not one of them: Facebook adds it to ordinary links as well.
 */
const AD_CLICK_PARAMETERS = {
  paid_search: ["gclid", "gbraid", "wbraid", "msclkid", "yclid", "bd_vid"],
  paid_social: ["ttclid", "twclid", "li_fat_id"],
  display: ["dclid"],
} as const satisfies ChannelRules;

const SOCIAL_CLICK_PARAMETERS = ["fbclid"] as const;

/** The same parameters by who sold the ad. */
const AD_PLATFORM_PARAMETERS = {
  google: ["gclid", "gbraid", "wbraid", "dclid"],
  microsoft: ["msclkid"],
  tiktok: ["ttclid"],
  linkedin: ["li_fat_id"],
  x: ["twclid"],
  baidu: ["bd_vid"],
  yandex: ["yclid"],
} as const;

export type AdPlatformId = keyof typeof AD_PLATFORM_PARAMETERS | "meta";

/** With these, `fbclid` comes from an ad. */
const PAID_MEDIUMS: readonly string[] = [
  ...UTM_MEDIUMS.paid_search,
  ...UTM_MEDIUMS.paid_social,
  ...UTM_MEDIUMS.display,
];

/** ChatGPT and others tag their links with a source but no medium. */
const AI_UTM_SOURCES: readonly string[] = [
  "chatgpt.com",
  "chatgpt",
  "openai",
  "perplexity.ai",
  "perplexity",
  "claude.ai",
  "claude",
  "gemini.google.com",
  "gemini",
  "copilot.microsoft.com",
  "copilot",
  "deepseek",
];

/**
 * Pages that a visitor passes through to pay. Coming back from one is not a
 * new source, so the visit counts as direct.
 */
const PAYMENT_DOMAINS = [
  "checkout.stripe.com",
  "buy.stripe.com",
  "billing.stripe.com",
  "invoice.stripe.com",
  "hooks.stripe.com",
  "paypal.com",
  "pay.google.com",
  "checkout.paddle.com",
  "buy.paddle.com",
  "checkout.lemonsqueezy.com",
  "creem.io",
  "checkout.razorpay.com",
  "api.razorpay.com",
  "pay.mollie.com",
  "checkoutshopper-live.adyen.com",
  "pay.klarna.com",
  "alipay.com",
  "wx.tenpay.com",
  "95516.com",
] as const;

/** Checked in this order: gemini.google.com is not a Google search. */
const REFERRER_DOMAINS = {
  ai_assistant: [
    "chatgpt.com",
    "chat.openai.com",
    "perplexity.ai",
    "claude.ai",
    "gemini.google.com",
    "bard.google.com",
    "notebooklm.google.com",
    "copilot.microsoft.com",
    "copilot.com",
    "chat.deepseek.com",
    "grok.com",
    "meta.ai",
    "chat.mistral.ai",
    "poe.com",
    "phind.com",
    "you.com",
    "doubao.com",
    "kimi.com",
    "kimi.moonshot.cn",
    "yuanbao.tencent.com",
    "chat.qwen.ai",
    "qianwen.com",
    "tongyi.com",
    "chatglm.cn",
    "yiyan.baidu.com",
  ],
  organic_search: [
    // Google uses country-specific registrable domains rather than one suffix.
    "google.com",
    "google.com.hk",
    "google.co.uk",
    "google.co.jp",
    "google.de",
    "google.fr",
    "google.ca",
    "google.com.au",
    "google.co.in",
    "google.com.br",
    "google.es",
    "google.it",
    "google.nl",
    "google.pl",
    "google.com.mx",
    "google.com.tr",
    "google.com.sg",
    "google.co.kr",
    "google.co.id",
    "google.com.tw",
    "bing.com",
    "duckduckgo.com",
    "search.yahoo.com",
    "search.yahoo.co.jp",
    "baidu.com",
    "yandex.ru",
    "yandex.com",
    "ecosia.org",
    "naver.com",
    "sogou.com",
    "so.com",
  ],
  social: [
    "linkedin.com",
    "facebook.com",
    "instagram.com",
    "twitter.com",
    "x.com",
    "reddit.com",
    "tiktok.com",
    "youtube.com",
    "pinterest.com",
    "weibo.com",
    "zhihu.com",
    // Links in posts pass through these, so they are the referrer.
    "t.co",
    "lnkd.in",
    "youtu.be",
  ],
} as const satisfies ChannelRules;

/** Further domains of a site, which reports show under the first one. */
const SITE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "google.com": REFERRER_DOMAINS.organic_search.filter(
    (domain) => domain.startsWith("google.") && domain !== "google.com",
  ),
  "yandex.com": ["yandex.ru"],
  "x.com": ["twitter.com", "t.co"],
  "facebook.com": ["fb.com"],
  "linkedin.com": ["lnkd.in"],
  "youtube.com": ["youtu.be"],
  "chatgpt.com": ["chat.openai.com"],
  "gemini.google.com": ["bard.google.com"],
  "copilot.microsoft.com": ["copilot.com"],
  "kimi.com": ["kimi.moonshot.cn"],
};

/** Every known domain with its site. The longest one that matches counts:
 * gemini.google.com is a site of its own. */
const SITE_OF_DOMAIN: ReadonlyMap<string, string> = new Map(
  [
    ...[PAYMENT_DOMAINS, ...Object.values(REFERRER_DOMAINS)].flatMap(
      (domains) => domains.map((domain) => [domain, domain] as const),
    ),
    ...Object.entries(SITE_ALIASES).flatMap(([site, domains]) =>
      domains.map((domain) => [domain, site] as const),
    ),
  ].sort(([a], [b]) => b.length - a.length),
);

function entries<Key extends string>(
  rules: Readonly<Record<Key, readonly string[]>>,
): Array<[Key, readonly string[]]> {
  return Object.entries(rules) as Array<[Key, readonly string[]]>;
}

/** Conditions on a row of `visits`, whose columns have this prefix. */
const visitSql = (prefix: string) => {
  const text = (column: string) => `TRIM(COALESCE(${prefix}${column}, ''))`;
  return {
    text,
    isOneOf: (column: string, values: readonly string[]) =>
      `LOWER(${text(column)}) IN (${values.map((value) => `'${value}'`).join(", ")})`,
    // All these names end in "id", so one search rules out most rows.
    hasParameter: (names: readonly string[]) => {
      const lowerQuery = `LOWER(COALESCE(${prefix}query_string, ''))`;
      const normalizedQuery = `'&' || ltrim(${lowerQuery}, char(63))`;
      return `instr(${lowerQuery}, 'id=') > 0 AND (${names
        .map((name) => `${normalizedQuery} GLOB '*&${name}=[^&]*'`)
        .join(" OR ")})`;
    },
  };
};

const hasQueryParameter = (
  query: string | null | undefined,
  names: readonly string[],
) => {
  if (!query) return false;
  const normalizedQuery = `&${query.replace(/^\?+/u, "").toLowerCase()}`;
  return names.some((name) =>
    new RegExp(`&${name}=[^&]`, "u").test(normalizedQuery),
  );
};

const normalized = (value: string | null | undefined) =>
  String(value ?? "")
    .trim()
    .toLowerCase();

/**
 * The site that a row of `visits` came from: the referrer without the parts
 * that only tell apart the countries, languages and devices of a known site.
 */
export function buildReferrerSiteSqlExpression(prefix = ""): string {
  const column = `${prefix}referrer_host`;
  const host = visitSql(prefix).text("referrer_host");
  // One comparison for all domains with the same length and result.
  const rules = new Map<
    string,
    { readonly length: number; readonly result: string; suffixes: string[] }
  >();
  for (const [domain, site] of SITE_OF_DOMAIN) {
    const { length } = domain;
    // Most domains are the site, so the end of the host is the result.
    const result =
      domain === site ? `substr(${column}, -${length})` : `'${site}'`;
    const key = `${length} ${result}`;
    const rule = rules.get(key) ?? { length, result, suffixes: [] };
    rule.suffixes.push(`'.${domain}'`);
    rules.set(key, rule);
  }
  return `CASE
    WHEN ${host} = '' THEN ''
    ${[...rules.values()]
      .map(
        ({ length, result, suffixes }) =>
          `WHEN substr('.' || ${column}, -${length + 1}) IN (${suffixes.join(", ")}) THEN ${result}`,
      )
      .join("\n    ")}
    WHEN substr(${column}, 1, 4) = 'www.' THEN substr(${column}, 5)
    ELSE ${host}
  END`;
}

/** Whether a host is where visitors come back from after paying. */
export const isPaymentReferrer = (host: string): boolean =>
  PAYMENT_DOMAINS.some((domain) =>
    `.${normalized(host)}`.endsWith(`.${domain}`),
  );

/** The same for one host in memory. */
export function classifyReferrerSite(
  referrerHost: string | null | undefined,
): string {
  const host = normalized(referrerHost);
  for (const [domain, site] of SITE_OF_DOMAIN)
    if (`.${host}`.endsWith(`.${domain}`)) return site;
  return host.replace(/^www\./u, "");
}

/** The ad platform whose click led to a row of `visits`, else "". */
export function buildAdPlatformSqlExpression(prefix = ""): string {
  const { hasParameter, isOneOf } = visitSql(prefix);
  return `CASE
    ${entries(AD_PLATFORM_PARAMETERS)
      .map(
        ([platform, names]) => `WHEN ${hasParameter(names)} THEN '${platform}'`,
      )
      .join("\n    ")}
    WHEN ${isOneOf("utm_medium", PAID_MEDIUMS)} AND ${hasParameter(SOCIAL_CLICK_PARAMETERS)} THEN 'meta'
    ELSE ''
  END`;
}

/** The ad platform of one visit in memory. */
export function classifyAdPlatform({
  queryString,
  utmMedium,
}: TrafficChannelInput): AdPlatformId | "" {
  for (const [platform, names] of entries(AD_PLATFORM_PARAMETERS))
    if (hasQueryParameter(queryString, names)) return platform;
  return PAID_MEDIUMS.includes(normalized(utmMedium)) &&
    hasQueryParameter(queryString, SOCIAL_CLICK_PARAMETERS)
    ? "meta"
    : "";
}

/**
 * The channel of a row of `visits`. `prefix` qualifies the columns, for
 * example `"v."`.
 */
export function buildTrafficChannelSqlExpression(prefix = ""): string {
  const { hasParameter, isOneOf, text } = visitSql(prefix);
  // Compares the end of the host once per length instead of once per domain.
  // Hosts are stored in lower case, so no function runs on them each time.
  const isFrom = (domains: readonly string[]) =>
    [...new Set(domains.map((domain) => domain.length + 1))]
      .map((length) => {
        const suffixes = domains
          .filter((domain) => domain.length + 1 === length)
          .map((domain) => `'.${domain}'`);
        return `substr('.' || ${prefix}referrer_host, -${length}) IN (${suffixes.join(", ")})`;
      })
      .join(" OR ");
  const when = (condition: string, channel: TrafficChannelId) =>
    `WHEN ${condition} THEN '${channel}'`;

  return `CASE
    ${[
      ...entries(UTM_MEDIUMS).map(([channel, mediums]) =>
        when(isOneOf("utm_medium", mediums), channel),
      ),
      ...entries(AD_CLICK_PARAMETERS).map(([channel, names]) =>
        when(hasParameter(names), channel),
      ),
      when(isOneOf("utm_source", AI_UTM_SOURCES), "ai_assistant"),
      when(
        ["utm_source", "utm_medium", "utm_campaign"]
          .map((column) => `${text(column)} != ''`)
          .join(" OR "),
        "campaign",
      ),
      // No UTM values from here on.
      when(
        `${text("referrer_host")} = '' AND ${hasParameter(SOCIAL_CLICK_PARAMETERS)}`,
        "social",
      ),
      when(`${text("referrer_host")} = ''`, "direct"),
      when(isFrom(PAYMENT_DOMAINS), "direct"),
      ...entries(REFERRER_DOMAINS).map(([channel, domains]) =>
        when(isFrom(domains), channel),
      ),
    ].join("\n    ")}
    ELSE 'referral'
  END`;
}

export interface TrafficChannelInput {
  readonly referrerHost?: string | null;
  readonly queryString?: string | null;
  readonly utmSource?: string | null;
  readonly utmMedium?: string | null;
  readonly utmCampaign?: string | null;
}

/** The channel of one visit in memory. */
export function classifyTrafficChannel(
  input: TrafficChannelInput,
): TrafficChannelId {
  const host = normalized(input.referrerHost);
  const source = normalized(input.utmSource);
  const medium = normalized(input.utmMedium);
  const isFrom = (domains: readonly string[]) =>
    domains.some((domain) => `.${host}`.endsWith(`.${domain}`));
  const hasParameter = (names: readonly string[]) =>
    hasQueryParameter(input.queryString, names);

  for (const [channel, mediums] of entries(UTM_MEDIUMS))
    if (mediums.includes(medium)) return channel;
  for (const [channel, names] of entries(AD_CLICK_PARAMETERS))
    if (hasParameter(names)) return channel;
  if (AI_UTM_SOURCES.includes(source)) return "ai_assistant";
  if (source || medium || normalized(input.utmCampaign)) return "campaign";
  if (!host) return hasParameter(SOCIAL_CLICK_PARAMETERS) ? "social" : "direct";
  if (isFrom(PAYMENT_DOMAINS)) return "direct";
  for (const [channel, domains] of entries(REFERRER_DOMAINS))
    if (isFrom(domains)) return channel;
  return "referral";
}

/** The same answer as the classification, cheap for the many other visits. */
export function isAiAssistantVisit(input: TrafficChannelInput): boolean {
  const host = `.${normalized(input.referrerHost)}`;
  return (
    (AI_UTM_SOURCES.includes(normalized(input.utmSource)) ||
      REFERRER_DOMAINS.ai_assistant.some((domain) =>
        host.endsWith(`.${domain}`),
      )) &&
    classifyTrafficChannel(input) === "ai_assistant"
  );
}
