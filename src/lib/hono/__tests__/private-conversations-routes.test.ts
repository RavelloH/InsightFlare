import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ConversationPage } from "@/lib/ai/conversations";
import { requireActor } from "@/lib/edge/admin/auth";
import { isAgentUsable } from "@/lib/edge/ai/agent/connection";
import { requireSession } from "@/lib/edge/auth/session-auth";
import { privateAiRoutes } from "@/lib/hono/routes/private/ai";

vi.mock("@/lib/edge/admin/auth", () => ({ requireActor: vi.fn() }));
vi.mock("@/lib/edge/auth/session-auth", () => ({ requireSession: vi.fn() }));
vi.mock("@/lib/edge/ai/agent/connection", async (load) => ({
  ...(await load<object>()),
  isAgentUsable: vi.fn(),
}));

const agent = {
  list: vi.fn(async () => []),
  detail: vi.fn(async () => null as object | null),
  output: vi.fn(async () => null as string | null),
  ask: vi.fn(async () => ({ ok: true })),
  continue: vi.fn(async () => ({ ok: true })),
  stop: vi.fn(async () => ({ ok: true })),
  rename: vi.fn(async () => ({ ok: true })),
  markRead: vi.fn(async () => ({ ok: true })),
  remove: vi.fn(async () => undefined),
  wipe: vi.fn(async () => undefined),
  fetch: vi.fn(async (_request: Request) => new Response("socket")),
};
const idFromName = vi.fn((name: string) => name);
const env = {
  AI_LEDGER_DO: {},
  AI_AGENT_DO: { idFromName, get: () => agent },
};
const page: ConversationPage = {
  siteId: "site-1",
  from: 1,
  to: 2,
  filter: null,
  place: null,
  timeZone: "Europe/Berlin",
};

async function send(
  method: string,
  path = "",
  body?: unknown,
  bindings: object = env,
  origin = "https://app.test",
) {
  const response = await privateAiRoutes.fetch(
    new Request(`https://app.test/conversations${path}`, {
      method,
      headers: { origin, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    bindings as never,
  );
  return { status: response.status, response };
}

const dataOf = async (response: Response) =>
  ((await response.json()) as { data: unknown }).data;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireActor).mockResolvedValue({
    user: { id: "user-1" },
    isAdmin: false,
  } as never);
  vi.mocked(requireSession).mockResolvedValue({
    userId: "user-1",
    exp: Date.now() / 1000 + 60,
  } as never);
  vi.mocked(isAgentUsable).mockResolvedValue(true);
});

describe("conversations", () => {
  it("belong to the user of the session", async () => {
    const { response } = await send("GET");
    expect(await dataOf(response)).toMatchObject({
      available: true,
      conversations: [],
    });
    await send("POST", "", { question: " Why? ", page });
    expect(agent.ask).toHaveBeenCalledWith({
      userId: "user-1",
      conversationId: null,
      question: "Why?",
      page,
    });
    expect(new Set(idFromName.mock.calls.flat())).toEqual(new Set(["user-1"]));
    // Nobody can name another user.
    expect(
      (await send("POST", "", { question: "Why?", page, userId: "user-2" }))
        .status,
    ).toBe(400);
  });

  it("need a session", async () => {
    vi.mocked(requireActor).mockResolvedValue(
      new Response(null, { status: 401 }),
    );
    for (const [method, path] of [
      ["GET", ""],
      ["GET", "/c1"],
      ["GET", "/socket"],
      ["GET", "/c1/turns/1/steps/s"],
    ] as const)
      expect((await send(method, path)).status).toBe(401);
    expect(idFromName).not.toHaveBeenCalled();
  });

  it("pass on what the user does", async () => {
    await send("POST", "/c1", {
      action: "ask",
      question: "Why?",
      page,
      replaces: 3,
    });
    expect(agent.ask).toHaveBeenCalledWith({
      userId: "user-1",
      conversationId: "c1",
      question: "Why?",
      page,
      replaces: 3,
    });
    await send("POST", "/c1", { action: "continue", turnId: 3 });
    expect(agent.continue).toHaveBeenCalledWith("c1", 3);
    await send("POST", "/c1", { action: "stop", turnId: 3 });
    expect(agent.stop).toHaveBeenCalledWith("c1", 3);
    await send("POST", "/c1", { action: "rename", title: " New " });
    expect(agent.rename).toHaveBeenCalledWith("c1", "New");
    await send("POST", "/c1", { action: "read" });
    expect(agent.markRead).toHaveBeenCalledWith("c1");
    await send("DELETE", "/c1");
    expect(agent.remove).toHaveBeenCalledWith("c1");
    await send("DELETE");
    expect(agent.wipe).toHaveBeenCalled();
  });

  it("can be read with the output of each step", async () => {
    expect((await send("GET", "/c1")).status).toBe(404);
    agent.detail.mockResolvedValueOnce({ turns: [] });
    expect((await send("GET", "/c1")).status).toBe(200);
    expect((await send("GET", "/c1/turns/x/steps/s")).status).toBe(404);
    agent.output.mockResolvedValueOnce("");
    expect((await send("GET", "/c1/turns/4/steps/s")).status).toBe(200);
    expect(agent.output).toHaveBeenLastCalledWith("c1", 4, "s");
  });

  it.each([
    ["", { question: "", page }],
    ["", { question: "x".repeat(4001), page }],
    ["", { question: "Why?", page: { ...page, to: 1 } }],
    ["", { question: "Why?", page: { ...page, timeZone: "Mars" } }],
    ["", undefined],
    ["/c1", { action: "ask", question: "Why?", page: { ...page, to: 1 } }],
    ["/c1", { action: "rename", title: " " }],
    ["/c1", { action: "stop" }],
    ["/c1", undefined],
  ])("refuse a wrong body on '%s': %j", async (path, body) => {
    expect((await send("POST", path, body)).status).toBe(400);
  });

  it("refuse other methods", async () => {
    expect((await send("PUT")).status).toBe(405);
    expect((await send("PUT", "/c1")).status).toBe(405);
  });

  it("carry the end of the session to the socket", async () => {
    const response = await send("GET", "/socket");
    expect(await response.response.text()).toBe("socket");
    const [request] = agent.fetch.mock.calls[0]!;
    const until = Number(
      request.headers.get("x-insightflare-agent-lease-until"),
    );
    expect(until).toBeGreaterThan(Date.now() + 50_000);
    expect(until).toBeLessThan(Date.now() + 61_000);
    vi.mocked(requireSession).mockResolvedValue(null);
    expect((await send("GET", "/socket")).status).toBe(401);
  });

  it("open no socket for a page of another origin", async () => {
    for (const origin of ["https://other.app.test", "null"])
      expect(
        (await send("GET", "/socket", undefined, env, origin)).status,
      ).toBe(403);
    expect(agent.fetch).not.toHaveBeenCalled();
  });

  it("are not there without the binding", async () => {
    vi.mocked(isAgentUsable).mockResolvedValue(false);
    const { response } = await send("GET", "", undefined, {});
    expect(await dataOf(response)).toMatchObject({ available: false });
    const asked = await send("POST", "", { question: "Why?", page }, {});
    expect(await dataOf(asked.response)).toMatchObject({
      ok: false,
      reason: "unavailable",
    });
    expect((await send("GET", "/c1", undefined, {})).status).toBe(404);
    expect(
      (await send("GET", "/c1/turns/1/steps/s", undefined, {})).status,
    ).toBe(404);
    expect((await send("GET", "/socket", undefined, {})).status).toBe(503);
    expect((await send("DELETE", "", undefined, {})).status).toBe(200);
  });
});
