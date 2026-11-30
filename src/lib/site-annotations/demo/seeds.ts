// Explicit, site-specific demo scenarios. Relative ages keep the examples useful
// when users open the demo on a later date. These are simulated events.
export type DemoAnnotationSeed = readonly [
  title: string,
  description: string,
  minutesAgo: number,
];
export const DEMO_ANNOTATION_SEEDS: Readonly<
  Record<string, readonly DemoAnnotationSeed[]>
> = {
  "demo-site-001": [
    [
      "Corporate site relaunch",
      "Published the redesigned homepage and service pages.",
      45150,
    ],
    ["Brand campaign", "Launched a new corporate awareness campaign.", 13085],
    ["Website update", "Published a new investor relations page.", 3290],
    [
      "Contact form fix",
      "Resolved a validation issue on the contact page.",
      3325,
    ],
    ["Press release", "Announced the new regional office.", 52],
  ],
  "demo-site-002": [
    [
      "Holiday sale",
      "Started the seasonal promotion across storefront and email.",
      26520,
    ],
    ["Checkout redesign", "Released a shorter checkout flow.", 8880],
    ["Payment recovery", "Restored payment gateway availability.", 8830],
    [
      "Free shipping weekend",
      "Enabled free shipping for qualifying orders.",
      5120,
    ],
    [
      "Inventory sync",
      "Refreshed stock availability for popular products.",
      95,
    ],
  ],
  "demo-site-003": [
    ["Election coverage", "Opened a live news coverage hub.", 36780],
    ["Newsletter launch", "Introduced the morning briefing newsletter.", 14760],
    [
      "Breaking news alert",
      "Published a breaking story and sent a push notification.",
      5857,
    ],
    ["Homepage editorial update", "Reordered the featured stories.", 5825],
    ["Sitemap refresh", "Updated the news sitemap.", 210],
  ],
  "demo-site-004": [
    ["Landing page launch", "Published the new campaign landing page.", 30850],
    ["Ad creative test", "Started testing new paid social creatives.", 16170],
    [
      "CTA experiment",
      "Changed the primary call to action for the experiment.",
      7290,
    ],
    ["Campaign budget shift", "Reallocated paid search budget.", 30],
  ],
  "demo-site-005": [
    ["Documentation v2", "Published a new information architecture.", 60920],
    ["SDK migration guide", "Added the version 2 migration guide.", 18810],
    ["Search index refresh", "Rebuilt the documentation search index.", 4820],
    [
      "Quickstart correction",
      "Fixed outdated commands in the quickstart.",
      4790,
    ],
  ],
  "demo-site-006": [
    [
      "Dashboard release",
      "Rolled out the new dashboard to all workspaces.",
      49195,
    ],
    [
      "Onboarding rollout",
      "Enabled guided onboarding for new accounts.",
      11830,
    ],
    ["Incident detected", "Detected increased API response times.", 1613],
    ["Incident resolved", "Restored normal API response times.", 1561],
    [
      "Billing portal update",
      "Updated the subscription management screen.",
      72,
    ],
  ],
  "demo-site-007": [
    [
      "v3.0 stable release",
      "Published the stable release and changelog.",
      79290,
    ],
    [
      "GitHub feature",
      "The project was featured in a community newsletter.",
      23290,
    ],
    ["Installation guide", "Added a new platform installation guide.", 10590],
    ["Patch release", "Published a maintenance release.", 45],
  ],
  "demo-site-008": [
    ["API v2 preview", "Opened the public API preview documentation.", 39280],
    [
      "Authentication guide",
      "Published updated OAuth integration examples.",
      21920,
    ],
    ["Rate limit update", "Documented revised API quotas.", 7840],
    ["SDK examples", "Added TypeScript and Python request examples.", 145],
  ],
  "demo-site-009": [
    ["Essay publication", "Published a long-form essay about design.", 55020],
    ["RSS relaunch", "Restored the blog's RSS feed.", 27930],
    ["Reading list", "Published a curated reading list.", 9360],
    ["Guest article", "Published a guest contribution.", 340],
  ],
  "demo-site-010": [
    ["Community challenge", "Opened a new monthly community challenge.", 33300],
    ["Forum migration", "Moved discussion threads to the new forum.", 20410],
    [
      "Moderation update",
      "Updated community guidelines and moderation tools.",
      3795,
    ],
    ["Community meetup", "Announced the next online meetup.", 3760],
    ["Badge rollout", "Released new contributor badges.", 125],
  ],
  "demo-site-011": [
    ["Case study release", "Published a new product design case study.", 66760],
    ["Portfolio redesign", "Updated typography and project navigation.", 24585],
    [
      "Gallery optimization",
      "Optimized image delivery in the project gallery.",
      12100,
    ],
    [
      "New client project",
      "Added a recent client project to the portfolio.",
      415,
    ],
  ],
  "demo-site-012": [
    [
      "Course enrollment",
      "Opened enrollment for the new learning cohort.",
      42460,
    ],
    ["Python track launch", "Published a new beginner learning track.", 17740],
    ["Assessment revision", "Updated quizzes and practice exercises.", 6650],
    [
      "Workshop reminder",
      "Sent a reminder for the live coding workshop.",
      6620,
    ],
    [
      "Lesson update",
      "Published additional examples in the current module.",
      180,
    ],
  ],
};
