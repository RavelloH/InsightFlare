import { afterAll, describe, expect, it, vi } from "vitest";

import type { AnswerCard, AnswerProposal } from "@/lib/ai/conversations";
import type { AgentSite } from "@/lib/edge/ai/agent/access";
import {
  createProposals,
  proposalQueries,
} from "@/lib/edge/ai/agent/proposals";
import { PROPOSE_HELP } from "@/lib/edge/ai/agent/propose-help";

import {
  BLOG,
  createWorld,
  LAST_7_DAYS,
  NOW,
  openCli,
  SHOP,
  SITES,
  TIME_ZONE,
} from "./world";

const world = createWorld();
afterAll(() => world.db.close());

const trend = {
  id: "trend",
  card: { title: "Trend" },
  size: "fat",
} as unknown as AnswerCard;

async function propose(
  proposals: unknown,
  {
    sites = SITES as readonly AgentSite[],
    details = false,
    signal = new AbortController().signal,
  } = {},
) {
  const saved: Omit<AnswerProposal, "created">[] = [];
  const prepare = vi.spyOn(world.env.DB, "prepare");
  try {
    const result = await createProposals({
      env: world.env,
      userId: "owner",
      sites,
      details,
      page: { ...LAST_7_DAYS, filter: 'page.path eq "/mug"' },
      timeZone: TIME_ZONE,
      now: NOW,
      signal,
      card: (id) => (id === "trend" ? trend : null),
      save: (proposal) => saved.push(proposal),
    }).exec(proposals);
    expect(prepare.mock.calls.length).toBeLessThanOrEqual(
      proposalQueries(proposals),
    );
    return { ...result, saved };
  } finally {
    prepare.mockRestore();
  }
}
const goal = {
  id: "g",
  kind: "goal",
  name: "Mug",
  filter: 'page.path eq "/mug"',
};
const funnel = {
  id: "f",
  kind: "funnel",
  name: "Order",
  steps: [
    { name: "Shop", filter: 'page.path eq "/tee"' },
    { filter: 'event.name eq "@purchase"' },
  ],
};
const annotation = {
  id: "a",
  kind: "annotation",
  name: "Release",
  text: "New shop",
  at: "2026-12-20T14:00",
};

describe("proposals", () => {
  it("tries a goal on the data of the page, without its filter", async () => {
    const { text, failed, saved } = await propose([goal]);
    expect(failed).toBe(false);
    const { rows } = openCli(world.env);
    const [all] = await rows("traffic");
    const [mug] = await rows(`traffic --filter 'page.path eq "/mug"'`);
    const counts = [all!.sessions, mug!.sessions];
    expect(saved).toEqual([
      {
        id: "g",
        site: { id: SHOP.id, name: "Shop" },
        change: {
          kind: "goal",
          name: "Mug",
          filterDsl: 'page.path eq "/mug"',
          result: { from: LAST_7_DAYS.from, to: NOW, counts },
        },
      },
    ]);
    expect(text).toContain(`${counts[1]} of ${counts[0]} sessions`);
    expect(text).toContain("the user, who decides");
  });

  it("tries a funnel within a session, and across them", async () => {
    const { saved, text } = await propose([
      funnel,
      { ...funnel, id: "v", name: "Later", within_hours: 48 },
    ]);
    const [session, visitor] = saved.map(({ change }) => change);
    expect(session).toMatchObject({
      progressionScope: "session",
      conversionWindowMs: null,
      steps: [
        { id: "step-1", name: "Shop", filterDsl: 'page.path eq "/tee"' },
        { id: "step-2", filterDsl: 'event.key eq "system:@purchase"' },
      ],
    });
    expect(visitor).toMatchObject({
      progressionScope: "visitor",
      conversionWindowMs: 48 * 3_600_000,
    });
    for (const change of [session, visitor]) {
      const { counts } = (change as { result: { counts: number[] } }).result;
      expect(counts).toHaveLength(2);
      expect(counts[0]).toBeGreaterThan(0);
      expect(counts[1]).toBeLessThanOrEqual(counts[0]!);
    }
    expect(text).toMatch(/step 2: \d+ sessions/);
    expect(text).toMatch(/step 2: \d+ visitors/);
  });

  it("takes the steps of a saved funnel with another time to complete", async () => {
    const steps = [
      { filter: 'page.path eq "/tee"' },
      { filter: 'event.name eq "add"' },
    ];
    const { saved } = await propose([
      { ...funnel, name: "Slow buying", steps, within_hours: 168 },
    ]);
    expect(saved).toHaveLength(1);
  });

  it("reads the time of an annotation in the time zone of the user", async () => {
    const { saved } = await propose([
      annotation,
      {
        id: "d",
        kind: "annotation",
        name: "Day",
        at: "2026-12-20",
        site: "Blog",
      },
    ]);
    expect(saved).toMatchObject([
      {
        site: { id: SHOP.id },
        change: {
          name: "Release",
          description: "New shop",
          occurredAt: Date.parse("2026-12-20T06:00:00Z"),
          timeZone: TIME_ZONE,
        },
      },
      {
        site: { id: BLOG.id },
        change: {
          description: "",
          occurredAt: Date.parse("2026-12-19T16:00:00Z"),
        },
      },
    ]);
  });

  it("makes a dashboard of cards, which needs no rights on a site", async () => {
    const sites = SITES.map((site) => ({ ...site, canManage: false }));
    const { saved } = await propose(
      [
        {
          id: "b",
          kind: "dashboard",
          name: "Board",
          cards: ["trend", "trend"],
        },
      ],
      { sites },
    );
    expect(saved).toEqual([
      {
        id: "b",
        site: null,
        change: {
          kind: "dashboard",
          name: "Board",
          cards: [{ card: { title: "Trend" }, size: "fat" }],
        },
      },
    ]);
    const refused = await propose([goal, funnel, annotation], { sites });
    expect(refused).toMatchObject({ failed: true, saved: [] });
    expect(refused.text.match(/may only read Shop/g)).toHaveLength(3);
  });

  it.each([
    [{ ...goal, id: "" }, 'needs an "id"'],
    [{ ...goal, kind: "alert" }, "goal, funnel, annotation or dashboard"],
    [{ ...goal, name: " " }, 'needs "name"'],
    [{ ...goal, name: "x".repeat(121) }, "at most 120"],
    [{ ...goal, filter: undefined }, 'needs a "filter"'],
    [{ ...goal, filter: "page.path is /mug" }, "does not work here"],
    [{ ...goal, filter: 'event.name eq "nope"' }, 'No event "nope"'],
    [{ ...goal, filter: 'geo.city eq "Hangzhou"' }, "Error:"],
    [{ ...goal, filter: 'visitor.id eq "v0-1"' }, "does not work here"],
    [{ ...goal, name: "added" }, '"Added" is saved already'],
    [{ ...goal, filter: 'event.name eq "add"' }, '"Added" is saved already'],
    [{ ...goal, site: "Nowhere" }, 'no site "Nowhere"'],
    [{ ...funnel, steps: funnel.steps.slice(1) }, "2 to 10"],
    [{ ...funnel, within_hours: 0 }, "within_hours"],
    [
      {
        ...funnel,
        steps: [
          { filter: 'page.path eq "/tee"' },
          { filter: 'event.name eq "add"' },
        ],
      },
      '"Buying" is saved already',
    ],
    [{ ...annotation, at: "yesterday" }, '"at" is a day'],
    [{ id: "b", kind: "dashboard", name: "B", cards: [] }, 'needs "cards"'],
    [{ id: "b", kind: "dashboard", name: "B", cards: ["x"] }, 'no card "x"'],
  ])("refuses %j", async (entry, message) => {
    const { text, failed, saved } = await propose([entry]);
    expect(text).toContain(message);
    expect({ failed, saved }).toEqual({ failed: true, saved: [] });
  });

  it("keeps what works, and at most four", async () => {
    expect(await propose("goal")).toMatchObject({ failed: true, saved: [] });
    const { failed, saved, text } = await propose([
      { ...goal, id: "1" },
      annotation,
      annotation,
      annotation,
      annotation,
    ]);
    expect(failed).toBe(false);
    expect(saved).toHaveLength(3);
    expect(text).toContain("Error: 1 was not proposed");
    expect(text).toContain("Only the first 4");
  });

  it("does not turn a stop into a message", async () => {
    await expect(
      propose([goal], { signal: AbortSignal.abort() }),
    ).rejects.toThrow();
  });

  it("explains every kind", () => {
    for (const kind of ["goal", "funnel", "annotation", "dashboard"])
      expect(PROPOSE_HELP).toContain(`"kind":"${kind}"`);
  });
});
