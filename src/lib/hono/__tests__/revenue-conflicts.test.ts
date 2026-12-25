import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { privateRevenueConflictRoutes } from "@/lib/hono/routes/private/revenue-conflicts";
import type { AppEnv } from "@/lib/hono/types";

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), dismiss: vi.fn() }));
vi.mock("@/lib/edge/auth/site-access", () => ({
  resolvePrivateSiteForSession: mocks.resolve,
}));
vi.mock("@/lib/edge/events/revenue", () => ({
  dismissRevenueConflict: mocks.dismiss,
}));

const app = new Hono<AppEnv>();
app.use("*", async (c, next) => {
  c.set("session", { userId: "user" } as never);
  await next();
});
app.route("/", privateRevenueConflictRoutes);

const ignore = (query: string) =>
  app.request(`/?${query}`, { method: "DELETE" }, { DB: {} });

describe("ignoring a rejected revenue report", () => {
  beforeEach(() => {
    mocks.resolve.mockReset().mockResolvedValue({ id: "s1", canManage: true });
    mocks.dismiss.mockReset();
  });

  it("ignores it for a site manager", async () => {
    expect((await ignore("siteId=s1&eventId=a%2Fb")).status).toBe(200);
    expect(mocks.dismiss).toHaveBeenCalledWith(
      expect.anything(),
      "s1",
      "a/b",
      expect.any(Number),
    );
  });

  it("refuses others and a request without an event", async () => {
    expect((await ignore("siteId=s1")).status).toBe(400);
    mocks.resolve.mockResolvedValue({ id: "s1", canManage: false });
    expect((await ignore("siteId=s1&eventId=x")).status).toBe(403);
    expect(mocks.dismiss).not.toHaveBeenCalled();
  });
});
