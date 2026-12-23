/** What a demo site sells, and which of its events leads to an order. */
export interface DemoRevenueProfile {
  /** Browser event of the visit that orders. */
  readonly eventName: string;
  /** One order for this many of those events. */
  readonly every: number;
  /** Amounts in minor units, from `min` up to `min + span`. */
  readonly prices: readonly {
    readonly currency: string;
    readonly min: number;
    readonly span: number;
  }[];
  /** Repeat a value to make it more frequent; null leaves the type out. */
  readonly kinds: readonly ("one_time" | "initial" | "renewal" | null)[];
}

const price = (currency: string, min: number, span: number) => ({
  currency,
  min,
  span,
});

export const DEMO_REVENUE_PROFILES: Readonly<
  Record<string, DemoRevenueProfile>
> = {
  // Corporate Website: service contracts
  "demo-site-001": {
    eventName: "demo_request",
    every: 6,
    prices: [
      price("USD", 50_000, 450_000),
      price("USD", 50_000, 450_000),
      price("GBP", 40_000, 360_000),
      price("EUR", 45_000, 400_000),
    ],
    kinds: ["one_time", "initial", "renewal"],
  },
  // E-Commerce Store
  "demo-site-002": {
    eventName: "purchase",
    every: 1,
    prices: [
      price("USD", 2_000, 18_000),
      price("EUR", 2_000, 18_000),
      price("JPY", 3_000, 27_000),
    ],
    kinds: ["one_time", "one_time", "initial", "renewal", null],
  },
  // News Portal: reader subscriptions
  "demo-site-003": {
    eventName: "newsletter_subscribe",
    every: 3,
    prices: [
      price("USD", 499, 1_500),
      price("USD", 499, 1_500),
      price("GBP", 399, 1_300),
    ],
    kinds: ["initial", "renewal", "renewal"],
  },
  // Marketing Landing: launch offer
  "demo-site-004": {
    eventName: "signup_click",
    every: 3,
    prices: [price("USD", 2_900, 7_000)],
    kinds: ["initial", "initial", "one_time"],
  },
  // Developer Docs: paid API plans
  "demo-site-005": {
    eventName: "api_key_generate",
    every: 5,
    prices: [price("USD", 1_900, 18_000), price("EUR", 1_900, 17_000)],
    kinds: ["initial", "renewal"],
  },
  // SaaS Dashboard: plans
  "demo-site-006": {
    eventName: "plan_upgrade",
    every: 1,
    prices: [
      price("USD", 2_900, 27_000),
      price("USD", 2_900, 27_000),
      price("EUR", 2_700, 25_000),
    ],
    kinds: ["initial", "renewal", "renewal", "renewal"],
  },
  // Open Source Project: sponsors
  "demo-site-007": {
    eventName: "star_click",
    every: 8,
    prices: [price("USD", 500, 9_500), price("EUR", 500, 9_500)],
    kinds: ["one_time", "renewal"],
  },
  // API Documentation: usage packages
  "demo-site-008": {
    eventName: "sdk_download",
    every: 4,
    prices: [price("USD", 4_900, 45_000)],
    kinds: ["one_time", "initial", "renewal"],
  },
  // Personal Blog: supporters
  "demo-site-009": {
    eventName: "newsletter_subscribe",
    every: 6,
    prices: [price("USD", 300, 1_200)],
    kinds: ["one_time", null],
  },
  // Community Forum: memberships
  "demo-site-010": {
    eventName: "post_create",
    every: 5,
    prices: [
      price("USD", 600, 2_400),
      price("EUR", 600, 2_400),
      price("JPY", 800, 3_200),
    ],
    kinds: ["initial", "renewal", "renewal"],
  },
  // Portfolio Site: prints and commissions
  "demo-site-011": {
    eventName: "contact_form",
    every: 8,
    prices: [price("USD", 4_000, 76_000)],
    kinds: ["one_time"],
  },
  // Education Platform: courses
  "demo-site-012": {
    eventName: "course_enroll",
    every: 2,
    prices: [
      price("USD", 1_900, 13_000),
      price("USD", 1_900, 13_000),
      price("EUR", 1_900, 12_000),
      price("INR", 49_900, 450_000),
    ],
    kinds: ["one_time", "one_time", "initial", "renewal"],
  },
};
