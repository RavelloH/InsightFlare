import type { InsightItem } from "./api";
import type { InsightMetric } from "./detect";
import type { InsightChangeKind, InsightHandling } from "./lifecycle";
import type { PerfSegment } from "./performance";

type DemoSignal = readonly [
  metric: InsightMetric,
  name: string,
  /** Counts are shares of the usual visitors of a day; rates are as shown. */
  value: number,
  expected: number,
  window?: "day" | "week" | "month",
];
type DemoCourse = readonly [
  kind: InsightChangeKind,
  /** Days before the last analyzed one. */
  before: number,
  /** Which signal led on that day. */
  lead?: number,
  /** How much of the change was there by then. */
  share?: number,
];
export interface DemoInsight extends Pick<
  InsightItem,
  "family" | "direction" | "status"
> {
  readonly important?: boolean;
  readonly automated?: boolean;
  /** Days before the last analyzed one. */
  readonly start: number;
  readonly last: number;
  readonly signals: readonly DemoSignal[];
  /** Where the leading signal of a slowdown mostly is. */
  readonly segment?: PerfSegment;
  /** The orders of a revenue and how many are usual. */
  readonly orders?: readonly [value: number, expected: number];
  readonly course?: readonly DemoCourse[];
  readonly handled?: readonly [how: InsightHandling, by: string];
}

export const DEMO_INSIGHT_GOALS: Readonly<Record<string, string>> = {
  "demo-goal-signup": "Signup completed",
  "demo-goal-purchase": "Purchase completed",
  "demo-goal-trial": "Trial started",
  "demo-goal-subscription": "Subscription activated",
  "demo-goal-contact": "Contact submitted",
};

/** Made up, but with the names that the other pages of the sites show. */
export const DEMO_INSIGHTS: Readonly<Record<string, readonly DemoInsight[]>> = {
  // Corporate website: a company post is shared, the signup form suffers.
  "demo-site-001": [
    {
      family: "poorSource",
      direction: "down",
      status: "open",
      start: 5,
      last: 0,
      signals: [["engagement", "traffic-exchange.net", 4, 62, "week"]],
    },
    {
      family: "traffic",
      direction: "up",
      status: "open",
      important: true,
      start: 1,
      last: 0,
      signals: [
        ["visitors", "", 2.6, 1.02],
        ["source", "reddit.com", 1.42, 0.03],
        ["page", "/blog/company-update", 1.5, 0.06],
        ["country", "US", 1.1, 0.34],
        ["bounceRate", "", 64, 47],
      ],
      course: [
        ["new", 1, 0, 0.45],
        ["bigger", 0],
      ],
    },
    {
      family: "goal",
      direction: "down",
      status: "open",
      important: true,
      start: 3,
      last: 0,
      signals: [["goal", "demo-goal-signup", 1.3, 3.2, "week"]],
    },
    {
      family: "event",
      direction: "up",
      status: "recovered",
      start: 7,
      last: 6,
      signals: [
        ["event", "pdf_download", 0.094, 0.031],
        ["event", "demo_request", 0.046, 0.017],
      ],
    },
    {
      family: "quality",
      direction: "up",
      status: "recovered",
      start: 13,
      last: 11,
      signals: [["duration", "", 126, 71]],
    },
    {
      family: "traffic",
      direction: "up",
      status: "recovered",
      automated: true,
      start: 16,
      last: 16,
      signals: [
        ["visitors", "", 1.7, 0.98],
        ["source", "", 0.95, 0.25],
        ["country", "SG", 0.61, 0.01],
        ["bounceRate", "", 78, 46],
      ],
      handled: ["ignored", "Mia Chen"],
    },
    {
      family: "trend",
      direction: "up",
      status: "trend",
      start: 19,
      last: 19,
      signals: [
        ["visitors", "", 31.2, 24.6, "month"],
        ["source", "chatgpt.com", 2.9, 1.2, "month"],
      ],
    },
    {
      family: "traffic",
      direction: "up",
      status: "level",
      start: 41,
      last: 27,
      signals: [
        ["page", "/pricing", 0.42, 0.14],
        ["source", "google.com", 0.5, 0.3],
      ],
      course: [
        ["new", 41],
        ["level", 27],
      ],
    },
    {
      family: "referrer",
      direction: "up",
      status: "trend",
      start: 6,
      last: 0,
      signals: [["referrer", "perplexity.ai", 0.09, 0, "month"]],
    },
    {
      family: "performance",
      direction: "down",
      status: "open",
      start: 3,
      last: 0,
      signals: [
        ["lcp", "/pricing", 3600, 2300, "week"],
        ["inp", "/pricing", 260, 170, "week"],
      ],
      segment: { by: "device", name: "mobile" },
    },
  ],
  // Shop: a video brings buyers, and a coupon stops working.
  "demo-site-002": [
    {
      family: "revenue",
      direction: "up",
      status: "open",
      important: true,
      start: 1,
      last: 0,
      signals: [["revenue", "USD", 842_000, 398_000]],
      orders: [121, 58],
    },
    {
      family: "event",
      direction: "down",
      status: "open",
      important: true,
      start: 0,
      last: 0,
      signals: [["event", "coupon_apply", 0.004, 0.062]],
    },
    {
      family: "traffic",
      direction: "up",
      status: "open",
      important: true,
      start: 4,
      last: 0,
      signals: [
        ["page", "/products/smart-watch", 0.71, 0.12],
        ["source", "tiktok.com", 0.58, 0.05],
        ["country", "KR", 0.19, 0.05],
      ],
      course: [
        ["new", 4, 0, 0.35],
        ["cause", 2, 1],
        ["important", 1],
      ],
    },
    {
      family: "goal",
      direction: "up",
      status: "recovered",
      important: true,
      start: 9,
      last: 5,
      signals: [["goal", "demo-goal-purchase", 5.8, 2.7, "week"]],
    },
    {
      family: "traffic",
      direction: "up",
      status: "level",
      start: 20,
      last: 12,
      signals: [["campaign", "spring-promo", 0.33, 0.08]],
      course: [
        ["new", 20],
        ["level", 12],
      ],
      handled: ["normal", "Alex Rivera"],
    },
    {
      family: "referrer",
      direction: "up",
      status: "trend",
      start: 11,
      last: 2,
      signals: [["referrer", "pinterest.com", 0.05, 0, "month"]],
    },
  ],
  // News: one story in the evening, and a source that dries up.
  "demo-site-003": [
    {
      family: "traffic",
      direction: "up",
      status: "open",
      start: 0,
      last: 0,
      signals: [
        ["page", "/science", 0.37, 0.09],
        ["source", "news.google.com", 0.41, 0.19],
      ],
    },
    {
      family: "traffic",
      direction: "down",
      status: "open",
      important: true,
      start: 5,
      last: 0,
      signals: [
        ["source", "facebook.com", 0.02, 0.17],
        ["page", "/culture", 0.05, 0.11],
      ],
    },
    {
      family: "event",
      direction: "up",
      status: "recovered",
      start: 10,
      last: 8,
      signals: [["event", "comment_post", 0.11, 0.029]],
      handled: ["normal", "Mia Chen"],
    },
    {
      family: "traffic",
      direction: "up",
      status: "recovered",
      important: true,
      start: 22,
      last: 21,
      signals: [
        ["visitors", "", 3.4, 1.06],
        ["source", "apple.news", 1.62, 0.07],
        ["page", "/politics", 1.9, 0.22],
        ["country", "GB", 0.74, 0.18],
      ],
      course: [
        ["new", 22, 0, 0.4],
        ["bigger", 21],
        ["recovered", 19],
      ],
    },
  ],
  // Landing page: a campaign has ended.
  "demo-site-004": [
    {
      family: "traffic",
      direction: "down",
      status: "open",
      important: true,
      start: 2,
      last: 0,
      signals: [
        ["visitors", "", 0.41, 0.97],
        ["campaign", "marketing-landing-launch", 0.02, 0.39],
        ["source", "instagram.com", 0.06, 0.24],
        ["page", "/get-started", 0.08, 0.21],
      ],
    },
    {
      family: "quality",
      direction: "down",
      status: "recovered",
      start: 6,
      last: 4,
      signals: [["bounceRate", "", 88, 69]],
    },
    {
      family: "trend",
      direction: "down",
      status: "trend",
      start: 12,
      last: 12,
      signals: [["visitors", "", 21.4, 27.9, "month"]],
    },
  ],
  // Docs: a release makes people read the changelog.
  "demo-site-005": [
    {
      family: "traffic",
      direction: "up",
      status: "open",
      start: 1,
      last: 0,
      signals: [
        ["page", "/changelog", 0.26, 0.04],
        ["source", "github.com", 0.31, 0.16],
      ],
      handled: ["normal", "Alex Rivera"],
    },
    {
      family: "event",
      direction: "up",
      status: "open",
      start: 2,
      last: 0,
      signals: [["event", "search", 0.52, 0.21]],
    },
    {
      family: "traffic",
      direction: "up",
      status: "recovered",
      important: true,
      start: 17,
      last: 15,
      signals: [
        ["visitors", "", 2.2, 1.01],
        ["source", "hackernews.com", 1.05, 0.02],
        ["page", "/sdk/go", 0.88, 0.07],
      ],
    },
    {
      family: "referrer",
      direction: "up",
      status: "trend",
      start: 3,
      last: 1,
      signals: [["referrer", "lobste.rs", 0.12, 0, "month"]],
    },
    {
      family: "trend",
      direction: "up",
      status: "trend",
      start: 5,
      last: 5,
      signals: [["ai", "ai_assistant", 4.6, 1.3, "month"]],
    },
  ],
  // Turned off until someone turns it on.
  "demo-site-006": [
    {
      family: "traffic",
      direction: "up",
      status: "open",
      important: true,
      start: 1,
      last: 0,
      signals: [
        ["visitors", "", 2.3, 1.03],
        ["source", "producthunt.com", 1.08, 0.02],
        ["page", "/integrations", 0.6, 0.09],
      ],
    },
    {
      family: "event",
      direction: "up",
      status: "recovered",
      start: 8,
      last: 6,
      signals: [["event", "plan_upgrade", 0.071, 0.024]],
    },
  ],
  // Open source: comes back within a few days.
  "demo-site-007": [
    {
      family: "traffic",
      direction: "up",
      status: "recovered",
      start: 9,
      last: 3,
      signals: [
        ["source", "hackernews.com", 0.44, 0.03],
        ["page", "/docs/plugins", 0.39, 0.08],
      ],
      course: [
        ["new", 9, 0, 0.7],
        ["recovered", 6],
        ["returned", 3],
        ["recovered", 1],
      ],
    },
    {
      family: "event",
      direction: "up",
      status: "level",
      start: 33,
      last: 19,
      signals: [["event", "install_copy", 0.3, 0.13]],
      course: [
        ["new", 33],
        ["level", 19],
      ],
    },
  ],
  // API docs: nothing has arrived since yesterday.
  "demo-site-008": [
    {
      family: "stopped",
      direction: "down",
      status: "open",
      important: true,
      start: 0,
      last: 0,
      signals: [["stopped", "", 0, 1.01]],
    },
    {
      family: "traffic",
      direction: "up",
      status: "recovered",
      start: 11,
      last: 11,
      signals: [["page", "/v2/errors", 0.46, 0.09]],
    },
  ],
  // Blog: few visitors, so little is clear enough.
  "demo-site-009": [
    {
      family: "traffic",
      direction: "up",
      status: "recovered",
      important: true,
      start: 6,
      last: 5,
      signals: [
        ["visitors", "", 3.1, 1.0],
        ["source", "zhihu.com", 1.7, 0.05],
        ["page", "/posts/rust-vs-go", 1.9, 0.12],
        ["country", "CN", 1.6, 0.4],
      ],
    },
  ],
  // Forum: the usual monthly event, and a new spam check.
  "demo-site-010": [
    {
      family: "event",
      direction: "down",
      status: "open",
      start: 1,
      last: 0,
      signals: [
        ["event", "post_create", 0.07, 0.18],
        ["event", "upload", 0.02, 0.06],
      ],
    },
    {
      family: "unknownCountry",
      direction: "up",
      status: "recovered",
      important: true,
      start: 14,
      last: 13,
      signals: [["unknownCountry", "", 58, 2]],
    },
    {
      family: "traffic",
      direction: "up",
      status: "recovered",
      start: 25,
      last: 23,
      signals: [["page", "/t/monthly-challenge", 0.62, 0.15]],
      handled: ["normal", "Demo User"],
    },
  ],
  // Portfolio: too quiet for anything but the long run.
  "demo-site-011": [
    {
      family: "trend",
      direction: "up",
      status: "trend",
      start: 5,
      last: 5,
      signals: [["source", "behance.net", 5.4, 3.3, "month"]],
    },
  ],
  // Courses: people stay longer since a course was changed.
  "demo-site-012": [
    {
      family: "quality",
      direction: "up",
      status: "open",
      start: 2,
      last: 0,
      signals: [["duration", "", 1310, 840]],
    },
    {
      family: "event",
      direction: "up",
      status: "recovered",
      start: 5,
      last: 3,
      signals: [
        ["event", "certificate_earn", 0.083, 0.03],
        ["event", "quiz_submit", 0.41, 0.24],
      ],
    },
    {
      family: "goal",
      direction: "down",
      status: "recovered",
      start: 18,
      last: 14,
      signals: [["goal", "demo-goal-subscription", 0.9, 1.9, "week"]],
    },
    {
      family: "stopped",
      direction: "down",
      status: "recovered",
      important: true,
      start: 28,
      last: 28,
      signals: [["stopped", "", 0, 1.03]],
    },
  ],
};
