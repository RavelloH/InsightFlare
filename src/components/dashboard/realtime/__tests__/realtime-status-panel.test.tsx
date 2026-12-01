import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  RealtimeLiveSessions,
  RealtimeOnlineBreakdown,
} from "@/components/dashboard/shell/dashboard-header-controls/realtime-live-sessions";
import {
  buildLiveSessionRows,
  buildOnlineBreakdown,
} from "@/components/dashboard/shell/dashboard-header-controls/realtime-panel-data";
import { getMessages } from "@/lib/i18n/messages";
import { createPresenceScanner } from "@/lib/realtime/presence";
import type {
  RealtimeEvent,
  RealtimeEventCollection,
} from "@/lib/realtime/types";

const { push } = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("@insightflare/ui/animated-number", () => ({
  AnimatedNumber: ({ value }: { value: number }) => <span>{value}</span>,
}));
vi.mock("@/lib/router", () => ({
  default: ({ children }: { children: unknown }) => children,
  useRouter: () => ({ push }),
}));

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

function event(overrides: Partial<RealtimeEvent>): RealtimeEvent {
  return {
    id: `${overrides.visitId ?? "v"}:${overrides.eventAt ?? NOW}:${overrides.eventType ?? "visit"}`,
    eventType: "visit",
    eventKind: "pageview",
    eventAt: NOW,
    visitId: "v1",
    sessionId: "s1",
    visitorId: "a",
    pathname: "/",
    hash: "",
    title: "",
    hostname: "example.com",
    referrerUrl: "",
    referrerHost: "",
    country: "US",
    region: "",
    regionCode: "",
    city: "",
    continent: "",
    timezone: "",
    organization: "",
    browser: "Chrome",
    osVersion: "",
    deviceType: "desktop",
    language: "en",
    screenSize: "",
    latitude: null,
    longitude: null,
    ...overrides,
  };
}

/** Newest first, split into immutable blocks like the channel store. */
function collection(events: RealtimeEvent[]): RealtimeEventCollection {
  const sorted = [...events].sort((a, b) => b.eventAt - a.eventAt);
  const blocks = [sorted.slice(0, 2), sorted.slice(2)];
  return {
    length: sorted.length,
    slice: (start, end) => sorted.slice(start, end),
    find: (predicate) => sorted.find(predicate),
    forEach: (callback) => sorted.forEach((item) => callback(item)),
    forEachBlock: (callback) => blocks.forEach((block) => callback(block)),
  };
}

const sessionA = [
  event({
    visitId: "a1",
    pathname: "/landing",
    eventAt: NOW - 20 * MINUTE,
    referrerHost: "news.example",
  }),
  event({ visitId: "a2", pathname: "/pricing", eventAt: NOW - 2 * MINUTE }),
  event({
    visitId: "a2",
    eventType: "signup",
    eventKind: "custom_event",
    pathname: "/pricing",
    eventAt: NOW - MINUTE,
  }),
];
const sessionB = [
  event({
    visitId: "b1",
    sessionId: "s2",
    visitorId: "b",
    pathname: "/pricing",
    eventAt: NOW - 3 * MINUTE,
  }),
];
const leftSession = [
  event({
    visitId: "c1",
    sessionId: "s3",
    visitorId: "c",
    eventAt: NOW - 4 * MINUTE,
  }),
  event({
    visitId: "c1",
    sessionId: "s3",
    visitorId: "c",
    eventType: "__presence_leave",
    eventKind: "leave",
    eventAt: NOW - 30_000,
  }),
];
const hiddenSession = [
  event({
    visitId: "d1",
    sessionId: "s4",
    visitorId: "d",
    eventAt: NOW - 2 * MINUTE,
  }),
  event({
    visitId: "d1",
    sessionId: "s4",
    visitorId: "d",
    eventType: "visibility",
    eventKind: "visibility",
    visibilityState: "hidden",
    eventAt: NOW - MINUTE,
  }),
];
const staleSession = [
  event({
    visitId: "e1",
    sessionId: "s5",
    visitorId: "e",
    eventAt: NOW - 6 * MINUTE,
  }),
];
const all = [
  ...sessionA,
  ...sessionB,
  ...leftSession,
  ...hiddenSession,
  ...staleSession,
];

describe("live session rows", () => {
  it("lists exactly the visitors counted by the shared presence rule", () => {
    const scanner = createPresenceScanner(NOW);
    for (const item of [...all].sort((a, b) => b.eventAt - a.eventAt))
      scanner.accept(item);
    const rows = buildLiveSessionRows(collection(all), NOW);
    expect(rows.map((row) => row.latest.visitorId)).toEqual(
      scanner.active.map((item) => item.visitorId),
    );
    expect(rows.map((row) => row.key)).toEqual(["s1", "s2"]);
  });

  it("aggregates retained session facts beyond the active window", () => {
    const [row] = buildLiveSessionRows(collection(all), NOW);
    expect(row?.views).toBe(2);
    expect(row?.customEvents).toBe(1);
    expect(row?.current?.pathname).toBe("/pricing");
    expect(row?.entry?.pathname).toBe("/landing");
    expect(row?.entry?.referrerHost).toBe("news.example");
  });

  it("returns the same rows for arrays without block access", () => {
    const sorted = [...all].sort((a, b) => b.eventAt - a.eventAt);
    expect(
      buildLiveSessionRows(sorted, NOW).map((row) => [row.key, row.views]),
    ).toEqual(
      buildLiveSessionRows(collection(all), NOW).map((row) => [
        row.key,
        row.views,
      ]),
    );
    expect(buildLiveSessionRows([], NOW)).toEqual([]);
  });

  it("groups online visitors by page, source, country and device", () => {
    const rows = buildLiveSessionRows(collection(all), NOW);
    expect(buildOnlineBreakdown(rows, "pages")).toEqual([
      { key: "/pricing", value: "/pricing", visitors: 2 },
    ]);
    expect(buildOnlineBreakdown(rows, "sources")).toEqual([
      { key: "", value: "", visitors: 1 },
      { key: "news.example", value: "news.example", visitors: 1 },
    ]);
    expect(buildOnlineBreakdown(rows, "countries")).toEqual([
      { key: "US", value: "US", visitors: 2 },
    ]);
    expect(buildOnlineBreakdown(rows, "devices")).toEqual([
      { key: "desktop", value: "desktop", visitors: 2 },
    ]);
    expect(buildOnlineBreakdown([], "pages")).toEqual([]);
  });
});

describe("live session panel views", () => {
  let container: HTMLDivElement;
  let root: Root;
  const messages = getMessages("en");

  beforeEach(() => {
    push.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render(element: ReactElement) {
    await act(async () => root.render(element));
  }

  it("renders online visitors with their current page and session counts", async () => {
    const events = collection(all);
    const rows = buildLiveSessionRows(events, NOW);
    await render(
      <>
        <RealtimeOnlineBreakdown rows={rows} messages={messages} locale="en" />
        <RealtimeLiveSessions
          rows={rows}
          events={events}
          messages={messages}
          locale="en"
          siteBase="/en/app/team/site"
        />
      </>,
    );
    const items = container.querySelectorAll("[data-realtime-live-session]");
    expect(items).toHaveLength(2);
    const first = items[0]?.textContent ?? "";
    expect(first).toContain("/pricing");
    expect(first).toContain(`${messages.realtime.panelEntry} /landing`);
    expect(first).toContain("Views 2");
    expect(first).toContain("Events 1");
    expect(
      container.querySelector("[data-realtime-online-breakdown]")?.textContent,
    ).toContain("/pricing");
  });

  it("shows an empty state and pages long lists", async () => {
    const events = collection([]);
    await render(
      <RealtimeLiveSessions
        rows={[]}
        events={events}
        messages={messages}
        locale="en"
      />,
    );
    expect(container.textContent).toContain(messages.realtime.panelOnlineEmpty);
    // AutoTransition waits for the empty state to exit; start from a fresh root.
    await act(async () => root.unmount());
    root = createRoot(container);

    const many = Array.from({ length: 25 }, (_, index) =>
      event({
        visitId: `m${index}`,
        sessionId: `ms${index}`,
        visitorId: `mv${index}`,
        eventAt: NOW - index * 1000,
      }),
    );
    const manyEvents = collection(many);
    await render(
      <RealtimeLiveSessions
        rows={buildLiveSessionRows(manyEvents, NOW)}
        events={manyEvents}
        messages={messages}
        locale="en"
      />,
    );
    expect(
      container.querySelectorAll("[data-realtime-live-session]"),
    ).toHaveLength(20);
    const more = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === messages.realtime.panelShowMore,
    );
    await act(async () => more?.click());
    expect(
      container.querySelectorAll("[data-realtime-live-session]"),
    ).toHaveLength(25);
  });
});
