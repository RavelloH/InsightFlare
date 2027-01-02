import { beforeEach, describe, expect, it, vi } from "vitest";

import { requireActor } from "@/lib/edge/admin/auth";
import type { Env } from "@/lib/edge/types";
import {
  deleteNotificationChannel,
  listNotificationChannels,
  testNotificationChannel,
} from "@/lib/notifications/edge/channel-store";
import { sendTestEmail } from "@/lib/notifications/edge/email-channel";
import { withLastDeliveries } from "@/lib/notifications/edge/last-delivery";

import {
  handleNotificationChannelsAdmin,
  handleNotificationChannelTestAdmin,
} from "./channels";

vi.mock("@/lib/edge/admin/auth", () => ({ requireActor: vi.fn() }));
vi.mock("@/lib/notifications/edge/channel-store", () => ({
  createNotificationChannel: vi.fn(),
  deleteNotificationChannel: vi.fn(),
  listNotificationChannels: vi.fn(),
  testNotificationChannel: vi.fn(),
  updateNotificationChannel: vi.fn(),
}));
vi.mock("@/lib/notifications/edge/email-channel", () => ({
  sendTestEmail: vi.fn(async () => ({ outcome: "accepted" })),
}));
vi.mock("@/lib/notifications/edge/preferences", () => ({
  getUserNotificationPreferences: vi.fn(async () => ({ emailLocale: "" })),
}));
vi.mock("@/lib/notifications/edge/last-delivery", () => ({
  withLastDeliveries: vi.fn(async (_env, _owner, channels) => channels),
}));

const env = {} as Env;
const actor = { user: { id: "user-1" } };

const call = async (
  handler: (req: Request, env: Env, url: URL) => Promise<Response>,
  method: string,
  query = "",
  body?: unknown,
) => {
  const url = new URL(`https://example.com/notification-channels${query}`);
  const response = await handler(
    new Request(url, {
      method,
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    env,
    url,
  );
  return { status: response.status, body: await response.json() };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireActor).mockResolvedValue(actor as never);
});

describe("channel test sends", () => {
  it("sends to the named channel as the signed in person", async () => {
    vi.mocked(testNotificationChannel).mockResolvedValue({
      outcome: "accepted",
    } as never);
    const result = await call(handleNotificationChannelTestAdmin, "POST", "", {
      channelId: " channel-1 ",
    });
    expect(result.body).toMatchObject({
      ok: true,
      data: { outcome: "accepted" },
    });
    expect(testNotificationChannel).toHaveBeenCalledWith(
      env,
      actor,
      "channel-1",
    );
  });

  it("mails the signed in person for the email channel", async () => {
    await call(handleNotificationChannelTestAdmin, "POST", "", {
      channelId: "email",
    });
    expect(sendTestEmail).toHaveBeenCalledWith(env, actor.user, "");
    expect(testNotificationChannel).not.toHaveBeenCalled();
  });

  it("refuses without a channel, a POST or a permission", async () => {
    const run = handleNotificationChannelTestAdmin;
    expect((await call(run, "POST", "", {})).status).toBe(400);
    expect((await call(run, "GET")).status).toBe(405);
    expect(testNotificationChannel).not.toHaveBeenCalled();
    vi.mocked(testNotificationChannel).mockRejectedValue(
      new Error("Forbidden"),
    );
    expect(
      (await call(run, "POST", "", { channelId: "channel-1" })).status,
    ).toBe(403);
  });
});

describe("signing in", () => {
  it("answers with the sign in response when nobody is signed in", async () => {
    vi.mocked(requireActor).mockImplementation(async () =>
      Response.json({ ok: false }, { status: 401 }),
    );
    for (const run of [
      handleNotificationChannelTestAdmin,
      handleNotificationChannelsAdmin,
    ]) {
      expect((await call(run, "GET")).status).toBe(401);
    }
    expect(listNotificationChannels).not.toHaveBeenCalled();
    expect(deleteNotificationChannel).not.toHaveBeenCalled();
  });
});
