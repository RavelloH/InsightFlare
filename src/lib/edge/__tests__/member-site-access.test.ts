import { describe, expect, it, vi } from "vitest";

import {
  assertSitesBelongToTeam,
  memberSiteIdsFromInvitePayload,
  parseMemberSiteIdsJson,
  readSiteSetTeam,
} from "@/lib/edge/auth/member-site-access";
import type { Env } from "@/lib/edge/types";

function teamSiteEnv() {
  const bindings: unknown[][] = [];
  const db = {
    prepare: vi.fn(() => {
      let bound: unknown[] = [];
      const statement = {
        bind: vi.fn((...values: unknown[]) => {
          bound = values;
          bindings.push(values);
          return statement;
        }),
        all: vi.fn(async () => ({
          results: bound.slice(1).map((id) => ({ id })),
        })),
      };
      return statement;
    }),
  };
  return { env: { DB: db } as unknown as Env, bindings };
}

describe("member site lists", () => {
  it("reads each named site once from either invite shape", () => {
    const siteIds = [" a ", "b", "a", "", null];
    expect(memberSiteIdsFromInvitePayload({ siteIds })).toEqual(["a", "b"]);
    expect(memberSiteIdsFromInvitePayload({ siteAccess: { siteIds } })).toEqual(
      ["a", "b"],
    );
    for (const siteAccess of [undefined, [], "a", {}, { siteIds: "a" }])
      expect(memberSiteIdsFromInvitePayload({ siteAccess })).toEqual([]);
    expect(parseMemberSiteIdsJson('["a","b","a"]')).toEqual(["a", "b"]);
    for (const stored of ["{", '{"a":1}', null])
      expect(parseMemberSiteIdsJson(stored)).toEqual([]);
  });
});

describe("assertSitesBelongToTeam", () => {
  it("splits team-scoped site checks before D1 reaches 100 bindings", async () => {
    const siteIds = Array.from({ length: 100 }, (_, index) => `site-${index}`);
    const { env, bindings } = teamSiteEnv();

    await expect(assertSitesBelongToTeam(env, "team-1", siteIds)).resolves.toBe(
      true,
    );
    expect(bindings.map((values) => values.length)).toEqual([100, 2]);
    expect(env.DB.prepare).toHaveBeenCalledTimes(2);
  });

  it("keeps empty site lists as a successful no-query check", async () => {
    const { env } = teamSiteEnv();

    await expect(assertSitesBelongToTeam(env, "team-1", [])).resolves.toBe(
      true,
    );
    expect(env.DB.prepare).not.toHaveBeenCalled();
  });

  it("preserves the previous duplicate-id rejection", async () => {
    const { env, bindings } = teamSiteEnv();

    await expect(
      assertSitesBelongToTeam(env, "team-1", ["site-1", "site-1"]),
    ).resolves.toBe(false);
    expect(bindings).toEqual([]);
    expect(env.DB.prepare).not.toHaveBeenCalled();
  });
});

describe("readSiteSetTeam", () => {
  const env = (teamOf: (id: string) => string | undefined) => {
    const prepare = vi.fn(() => {
      let bound: string[] = [];
      const statement = {
        bind: (...values: string[]) => {
          bound = values;
          return statement;
        },
        all: async () => ({
          results: bound.flatMap((id) => {
            const teamId = teamOf(id);
            return teamId ? [{ teamId }] : [];
          }),
        }),
      };
      return statement;
    });
    return { env: { DB: { prepare } } as unknown as Env, prepare };
  };
  const ids = Array.from({ length: 150 }, (_, index) => `site-${index}`);

  it("names the one team of a set larger than one D1 statement", async () => {
    const one = env(() => "team-1");
    await expect(readSiteSetTeam(one.env, ids)).resolves.toBe("team-1");
    expect(one.prepare).toHaveBeenCalledTimes(2);
  });

  it("names no team for a mixed, unknown or empty set", async () => {
    const mixed = env((id) => (id === "site-149" ? "team-2" : "team-1"));
    await expect(readSiteSetTeam(mixed.env, ids)).resolves.toBeNull();
    const unknown = env((id) => (id === "site-3" ? undefined : "team-1"));
    await expect(readSiteSetTeam(unknown.env, ids)).resolves.toBeNull();
    const none = env(() => "team-1");
    await expect(readSiteSetTeam(none.env, [])).resolves.toBeNull();
    expect(none.prepare).not.toHaveBeenCalled();
  });
});
