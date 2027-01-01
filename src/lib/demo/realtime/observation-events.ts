/** Seeded system observations and shop events for the Demo's system reports.
 * They exist only for reads that name them, so the ordinary Demo event figures
 * stay what they were. */
import { DEMO_SITE_PROFILES } from "@/lib/demo/data/site-profiles";
import { fnv1a, mulberry32, sInt, sPick } from "@/lib/demo/generators/utils";
import type { DemoCanvasEvent } from "@/lib/demo/realtime/canvas-events";
import type { DemoVisitFact } from "@/lib/demo/realtime/types";
import {
  eventKey,
  type EventTargetInput,
  eventTargetKey,
} from "@/lib/edge/analytics/contract/event-identity";

type Random = () => number;
type Payload = DemoCanvasEvent["properties"];
interface Observation {
  readonly name: string;
  /** Share of visits that carry it. */
  readonly rate: number;
  readonly payload: (random: Random, visit: DemoVisitFact) => Payload;
}

/** The earlier a value is listed, the more often it appears. */
function ranked<T>(random: Random, values: readonly T[]): T {
  return values[Math.floor(random() ** 2 * values.length)]!;
}

const formName = (random: Random) =>
  ranked(random, ["contact", "signup", "checkout", "newsletter"]);
const media = (random: Random): Payload =>
  ranked<Payload>(random, [
    { provider: "youtube", type: "video", name: "Product tour" },
    { provider: "html5", type: "video", name: "Feature demo" },
    { provider: "vimeo", type: "video", name: "Customer story" },
    { provider: "html5", type: "audio", name: "Podcast episode" },
  ]);
const element = (random: Random): Payload =>
  ranked<Payload>(random, [
    { name: "Start free trial", group: "hero" },
    { name: "Pricing card", group: "pricing" },
    { name: "Open menu", group: "navigation" },
    { name: "Read more", group: "content" },
    { name: "Subscribe", group: "footer" },
  ]);
const tool = (random: Random) =>
  ranked(random, ["search_docs", "add_to_cart", "get_pricing"]);

const system: readonly Observation[] = [
  {
    name: "#outbound_click",
    rate: 0.08,
    payload: (r) => ({
      domain: ranked(r, [
        "github.com",
        "twitter.com",
        "youtube.com",
        "stripe.com",
      ]),
    }),
  },
  {
    name: "#internal_click",
    rate: 0.22,
    payload: (r) => ({
      path: ranked(r, ["/pricing", "/docs", "/blog", "/about"]),
      target: ranked(r, ["same_tab", "new_tab"]),
    }),
  },
  {
    name: "#file_download",
    rate: 0.04,
    payload: (r) => ({
      extension: ranked(r, ["pdf", "zip", "csv", "dmg"]),
      host: ranked(r, ["files.example.com", "cdn.example.com"]),
    }),
  },
  {
    name: "#contact_click",
    rate: 0.025,
    payload: (r) => ({
      channel: ranked(r, ["email", "phone", "whatsapp", "telegram"]),
      name: ranked(r, ["Sales", "Support", "Press"]),
    }),
  },
  {
    name: "#share",
    rate: 0.03,
    payload: (r) => ({
      channel: ranked(r, ["x", "native", "linkedin", "copy_link"]),
      action: ranked(r, ["intent", "completed", "cancelled"]),
    }),
  },
  {
    name: "#anchor_navigation",
    rate: 0.06,
    payload: (r) => ({
      anchor: ranked(r, ["#features", "#pricing", "#faq"]),
    }),
  },
  {
    name: "#site_search",
    rate: 0.1,
    payload: (r) => ({
      method: ranked(r, ["url", "form", "input"]),
      ...(r() < 0.85
        ? {
            query: ranked(r, [
              "pricing",
              "api",
              "integration",
              "export",
              "refund",
              "dark mode",
            ]),
          }
        : {}),
      ...(r() < 0.8 ? { resultCount: r() < 0.14 ? 0 : sInt(r, 1, 40) } : {}),
    }),
  },
  { name: "#element_click", rate: 0.18, payload: element },
  { name: "#element_impression", rate: 0.35, payload: element },
  { name: "#form_start", rate: 0.09, payload: (r) => ({ form: formName(r) }) },
  {
    name: "#form_submit",
    rate: 0.06,
    payload: (r) => ({
      form: formName(r),
      outcome: ranked(r, [
        "attempt",
        "success",
        "abandon",
        "invalid",
        "failure",
      ]),
      durationMs: sInt(r, 4_000, 90_000),
    }),
  },
  {
    name: "#form_field",
    rate: 0.12,
    payload: (r) => ({
      form: formName(r),
      ...ranked<Payload>(r, [
        { field: "company", type: "text" },
        { field: "name", type: "text" },
        { field: "message", type: "textarea" },
        { field: "plan", type: "select" },
      ]),
      focusMs: sInt(r, 800, 25_000),
      hesitationMs: sInt(r, 100, 9_000),
      changed: r() < 0.8,
      refocusCount: sInt(r, 0, 3),
    }),
  },
  {
    name: "#file_select",
    rate: 0.015,
    payload: (r) => ({
      category: ranked(r, ["image", "document", "archive", "video"]),
      size: ranked(r, ["under_100kb", "100kb_1mb", "1mb_10mb"]),
      count: sInt(r, 1, 4),
      field: "attachment",
    }),
  },
  {
    name: "#media_start",
    rate: 0.09,
    payload: (r) => {
      const item = media(r);
      return item.provider === "html5"
        ? {
            ...item,
            src: "/media/" + (item.type === "audio" ? "ep.mp3" : "demo.mp4"),
          }
        : {
            ...item,
            videoId: item.provider === "youtube" ? "dQw4w9WgXcQ" : "76979871",
          };
    },
  },
  {
    name: "#media_end",
    rate: 0.07,
    payload: (r) => {
      const completed = r() < 0.45;
      const watchedPercent = completed ? 100 : sInt(r, 5, 90);
      return {
        ...media(r),
        completed,
        watchedPercent,
        playedMs: watchedPercent * 1_800,
      };
    },
  },
  {
    name: "#media_error",
    rate: 0.006,
    payload: (r) => ({
      ...media(r),
      error: ranked(r, ["network", "decode", "blocked"]),
    }),
  },
  {
    name: "#copy",
    rate: 0.05,
    payload: (r) => ({
      ...ranked<Payload>(r, [
        { type: "code", name: "Install command" },
        { type: "text", name: "Article excerpt" },
        { type: "text", name: "Coupon terms" },
      ]),
      length: sInt(r, 12, 600),
    }),
  },
  { name: "#print", rate: 0.01, payload: () => ({}) },
  {
    name: "#engagement",
    rate: 0.4,
    payload: (r) => ({ activeMs: sInt(r, 2_000, 60_000) }),
  },
  {
    name: "#ui_interaction",
    rate: 0.12,
    payload: (r) => ({
      ...ranked<Payload>(r, [
        { type: "accordion", action: "open", name: "FAQ" },
        { type: "tab", action: "select", name: "Plans" },
        { type: "dialog", action: "close", name: "Newsletter" },
      ]),
    }),
  },
  {
    name: "#404",
    rate: 0.015,
    payload: (r) => ({
      requestedPath: ranked(r, ["/old-pricing", "/docs/v1", "/promo"]),
      detection: ranked(r, ["http_status", "marker"]),
    }),
  },
  {
    name: "#network_change",
    rate: 0.02,
    payload: (r) => ({
      effectiveType: ranked(r, ["4g", "3g", "2g"]),
      offlineMs: sInt(r, 500, 30_000),
    }),
  },
  {
    name: "#pwa_install_prompt",
    rate: 0.015,
    payload: (r) => ({
      outcome: ranked(r, ["shown", "dismissed", "accepted"]),
      source: ranked(r, ["supported_browser", "app"]),
    }),
  },
  { name: "#pwa_install", rate: 0.005, payload: () => ({}) },
  {
    name: "#pwa_launch",
    rate: 0.02,
    payload: (r) => ({
      displayMode: sPick(r, ["standalone", "minimal_ui"]),
      detection: "media_query",
    }),
  },
  {
    name: "#webmcp_call",
    rate: 0.04,
    payload: (r) => {
      const outcome = r() < 0.9 ? "success" : "failure";
      return {
        toolKey: tool(r),
        invocation: "app_adapter",
        outcome,
        durationMs: Math.floor(40 + r() ** 3 * 2_000),
        ...(outcome === "failure"
          ? { errorCode: ranked(r, ["validation", "timeout"]) }
          : {}),
      };
    },
  },
];

/** Fields the SDK adds beside the ones an observation is sampled by. */
const enriched: Readonly<
  Record<string, (random: Random, base: Payload) => Payload>
> = {
  "#outbound_click": (r, base) => ({
    ...base,
    text: ranked(r, ["Documentation", "View source", "Watch the demo"]),
    url: "https://" + String(base.domain) + ranked(r, ["/", "/docs", "/blog"]),
  }),
  "#file_download": (_, base) => ({
    ...base,
    name: "guide." + String(base.extension),
    path: "/files/guide." + String(base.extension),
  }),
  "#element_click": (r, base) => ({
    ...base,
    type: ranked(r, ["button", "link"]),
  }),
  "#element_impression": (r, base) => ({
    ...base,
    visibleRatio: sInt(r, 50, 100),
  }),
  "#form_start": (r, base) => ({
    ...base,
    hesitationMs: sInt(r, 200, 12_000),
  }),
  "#form_submit": (r, base) => ({
    form: base.form,
    outcome: base.outcome,
    durationMs: sInt(r, 4_000, 90_000),
    ...(base.outcome === "failure"
      ? { reason: ranked(r, ["validation", "network", "server"]) }
      : {}),
    ...(base.outcome === "abandon"
      ? { lastField: ranked(r, ["message", "company", "plan", "name"]) }
      : {}),
  }),
  "#engagement": (r, base) => {
    const activeMs = Number(base.activeMs);
    const idleMs = sInt(r, 0, 30_000);
    return {
      activeMs,
      visibleMs: activeMs + idleMs,
      idleMs,
      endReason: ranked(r, ["route", "leave", "hidden"]),
      method: "activity_timeout",
    };
  },
  "#pwa_install": () => ({ source: "browser_event" }),
};

const shop: readonly Observation[] = (
  [
    ["view_item", 0.45],
    ["add_to_cart", 0.06],
    ["begin_checkout", 0.03],
    ["purchase", 0.02],
    ["refund", 0.004],
  ] as const
).map(([name, rate]) => ({
  name,
  rate,
  payload: (r: Random) => ({
    value: sInt(r, 12, 320),
    currency: ranked(r, ["USD", "EUR"]),
    itemCount: sInt(r, 1, 4),
  }),
}));

function enrich(name: string, random: Random, base: Payload): Payload {
  return enriched[name]?.(random, base) ?? base;
}

export function buildDemoObservationEvents(
  siteId: string,
  visits: readonly DemoVisitFact[],
  from: number,
  to: number,
  targets: readonly EventTargetInput[] | undefined,
): DemoCanvasEvent[] {
  if (!targets?.length) return [];
  const wanted = new Set(targets.map((target) => eventTargetKey(target)));
  // A site that already seeds a shop event keeps its own.
  const seeded = new Set(
    DEMO_SITE_PROFILES.find((site) => site.id === siteId)?.eventNames,
  );
  const observations = [
    ...system.filter(({ name }) => wanted.has(eventKey(name, true))),
    ...shop.filter(
      ({ name }) => !seeded.has(name) && wanted.has(eventKey(name, false)),
    ),
  ];
  if (!observations.length) return [];
  const events: DemoCanvasEvent[] = [];
  for (const visit of visits) {
    for (const { name, rate, payload } of observations) {
      const eventId = "observation:" + name + ":" + visit.visitId;
      const random = mulberry32(fnv1a(eventId));
      if (random() >= rate) continue;
      const occurredAt = Math.floor(
        visit.startedAt + Math.min(1000, Math.max(0, visit.durationMs)),
      );
      if (occurredAt < from || occurredAt >= to) continue;
      events.push({
        eventId,
        eventName: name,
        system: name.startsWith("#"),
        source: "browser",
        occurredAt,
        properties: enrich(name, random, payload(random, visit)),
        visit,
      });
    }
  }
  return events;
}
