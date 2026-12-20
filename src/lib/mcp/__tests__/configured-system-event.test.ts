import { expect, it, vi } from "vitest";

import type { Env } from "@/lib/edge/types";
import { toolsForUser } from "@/lib/mcp/user-dispatch";
import type { GrantAccessResolver } from "@/lib/oauth/grant-access";
import type { UserOAuthIdentity } from "@/lib/oauth/user-store";

it("uses effective site scopes, not the tracking permission at the connection ceiling or on another site", async () => {
  const get = vi.fn();
  const resolveSite = vi.fn((site: string) =>
    Promise.resolve({
      kind: "oauth",
      teamId: "t",
      siteIds: [site],
      scopes:
        site === "a" ? ["tracking:read", "analytics:read"] : ["analytics:read"],
    }),
  );
  const dispatch = toolsForUser(
    { SITE_SETTINGS_KV: { get } } as unknown as Env,
    {
      kind: "oauth-user",
      grantId: "grant-test",
      userId: "user-test",
      version: 1,
      resource: "https://example.test/mcp",
      permissionCeiling: ["tracking:read", "analytics:read"],
      scopes: ["tracking:read", "analytics:read"],
      protocolScopes: ["tracking:read", "analytics:read"],
      authorizationModel: "dynamic",
      accessMode: "sites",
    } satisfies UserOAuthIdentity,
    { resolveSite } as unknown as GrantAccessResolver,
    new AbortController().signal,
  );
  await expect(
    dispatch("discover", {
      type: "system_event",
      subject: { type: "site", id: "b" },
      includeConfiguration: true,
    }),
  ).rejects.toThrow("denied");
  expect(resolveSite).toHaveBeenCalledExactlyOnceWith("b");
  expect(get).not.toHaveBeenCalled();
});
