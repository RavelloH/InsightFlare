import { expect, test } from "@playwright/test";

import { apiRequest } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

const CHANNELS = "/api/private/admin/notification-channels";
const RULES = "/api/private/admin/notification-rules";

export function registerNotificationChannelScenario(context: E2eContext) {
  const { advanceE2eClock, e2eControlRequest, readMockMailbox, seed } = context;

  test("a rule reaches a team channel once and keeps it while in use", async ({
    page,
  }) => {
    const teamId = seed.teams.teamA!.id;
    await signIn(page, "owner-a", context.passwords.ownerA);

    const channel = await apiRequest<{ id: string }>(page, "POST", CHANNELS, {
      config: { to: "ops@e2e.test" },
      name: "E2E ops",
      provider: "email",
      teamId,
    });
    expect(channel.status).toBe(200);
    const channelId = channel.payload.data!.id;
    const rule = await apiRequest<{ id: string }>(page, "POST", RULES, {
      condition: {
        metric: "views",
        operator: ">=",
        value: 0,
        window: "last_1h",
      },
      name: "E2E channel threshold",
      recipient: { channels: [{ channelId }], members: null, version: 2 },
      schedule: { everyMinutes: 30, kind: "interval" },
      siteId: seed.sites.siteA!.id,
      teamId,
      type: "threshold",
    });
    expect(rule.status).toBe(200);
    const ruleId = rule.payload.data!.id;

    const before = (await readMockMailbox()).length;
    await advanceE2eClock(page, 30 * 60_000);
    for (let run = 0; run < 2; run += 1) {
      const tick = await e2eControlRequest(page, "POST", "scheduled/run", {
        key: "notification_tick",
      });
      expect(tick.status).toBe(200);
    }
    const mail = (await readMockMailbox()).slice(before);
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({
      body: expect.objectContaining({ to: ["ops@e2e.test"] }),
    });

    const listed = await apiRequest<{ channels: unknown[] }>(
      page,
      "GET",
      `${CHANNELS}?teamId=${encodeURIComponent(teamId)}`,
    );
    expect(listed.payload.data!.channels).toMatchObject([
      { id: channelId, lastDelivery: { status: "accepted" } },
    ]);
    expect(JSON.stringify(listed.payload)).not.toContain("ops@e2e.test");

    const remove = `${CHANNELS}?id=${encodeURIComponent(channelId)}`;
    const refused = await apiRequest<unknown>(page, "DELETE", remove);
    expect(refused.status).toBe(400);
    const removedRule = await apiRequest<unknown>(
      page,
      "DELETE",
      `${RULES}?id=${encodeURIComponent(ruleId)}`,
    );
    expect(removedRule.status).toBe(200);
    const removed = await apiRequest<unknown>(page, "DELETE", remove);
    expect(removed.status).toBe(200);
  });
}
