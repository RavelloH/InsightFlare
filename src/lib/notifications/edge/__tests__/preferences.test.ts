import { describe, expect, it, vi } from "vitest";

import {
  getUserNotificationPreferences,
  isNotificationChannelEnabled,
  mergeNotificationPreferencesUpdate,
  normalizeNotificationPreferences,
  shouldCreateUnreadAttention,
  updateUserNotificationPreferences,
} from "@/lib/notifications/edge/preferences";

describe("notification preferences", () => {
  it("normalizes invalid input to safe defaults and keeps in-app enabled", () => {
    const preferences = normalizeNotificationPreferences("{bad json");

    expect(preferences.inApp).toBe(true);
    expect(preferences.email).toBe(true);
    expect(preferences.webPush).toBe(false);
    expect(isNotificationChannelEnabled(preferences, "inApp")).toBe(true);
  });

  it("honors email opt-out without allowing in-app opt-out", () => {
    const preferences = normalizeNotificationPreferences({
      inApp: false,
      email: false,
      attention: {
        reportsCreateUnread: true,
      },
    });

    expect(preferences.inApp).toBe(true);
    expect(preferences.email).toBe(false);
    expect(isNotificationChannelEnabled(preferences, "email")).toBe(false);
    expect(preferences.attention.reportsCreateUnread).toBe(true);
    expect(preferences.attention.alertsCreateUnread).toBe(true);
  });

  it("merges updates without allowing unsupported channel changes", () => {
    const merged = mergeNotificationPreferencesUpdate(
      JSON.stringify({
        email: false,
        webPush: true,
        attention: {
          reportsCreateUnread: true,
          milestonesCreateUnread: false,
          alertsCreateUnread: false,
        },
      }),
      {
        email: true,
        webPush: false,
        attention: {
          milestonesCreateUnread: true,
        },
      },
    );

    expect(merged).toEqual({
      inApp: true,
      email: true,
      emailScope: {
        teamIds: null,
        siteIds: null,
        types: null,
        severities: null,
      },
      emailLocale: "",
      webPush: true,
      attention: {
        reportsCreateUnread: true,
        milestonesCreateUnread: true,
        alertsCreateUnread: false,
      },
    });
    expect(mergeNotificationPreferencesUpdate(merged, null)).toEqual(merged);
  });

  it("keeps the email range until another is given", () => {
    const current = {
      emailScope: { teamIds: ["team-1"], siteIds: null },
      emailLocale: "ja",
    };
    expect(
      mergeNotificationPreferencesUpdate(current, { email: false }),
    ).toMatchObject(current);
    expect(
      mergeNotificationPreferencesUpdate(current, {
        emailScope: { teamIds: null, siteIds: ["site-1", 2] },
        emailLocale: "",
      }),
    ).toMatchObject({
      emailScope: { teamIds: null, siteIds: ["site-1"] },
      emailLocale: "",
    });
  });

  it("keeps the filters when only the sites are given", () => {
    const filters = { types: ["report"], severities: ["warning"] };
    const merged = mergeNotificationPreferencesUpdate(
      { emailScope: { teamIds: null, siteIds: null, ...filters } },
      { emailScope: { teamIds: null, siteIds: ["site-1"] } },
    );
    expect(merged.emailScope).toEqual({
      teamIds: null,
      siteIds: ["site-1"],
      ...filters,
    });
  });

  it("takes an unreadable email range as nothing", () => {
    for (const emailScope of ["all", false, []]) {
      expect(
        normalizeNotificationPreferences({ emailScope }).emailScope,
      ).toEqual({
        teamIds: [],
        siteIds: [],
        types: [],
        severities: [],
      });
    }
  });

  it("checks channel and unread attention rules", () => {
    const preferences = normalizeNotificationPreferences({
      email: false,
      webPush: true,
      attention: {
        reportsCreateUnread: true,
        milestonesCreateUnread: false,
        alertsCreateUnread: true,
      },
    });

    expect(isNotificationChannelEnabled(preferences, "webPush")).toBe(true);
    expect(isNotificationChannelEnabled(preferences, "email")).toBe(false);
    expect(isNotificationChannelEnabled(preferences, "unknown" as never)).toBe(
      false,
    );
    expect(
      shouldCreateUnreadAttention({
        preferences,
        type: "report",
        fallback: false,
      }),
    ).toBe(true);
    expect(
      shouldCreateUnreadAttention({
        preferences,
        type: "milestone",
        fallback: true,
      }),
    ).toBe(false);
    expect(
      shouldCreateUnreadAttention({
        preferences,
        type: "threshold",
        fallback: false,
      }),
    ).toBe(true);
    expect(
      shouldCreateUnreadAttention({
        preferences,
        type: "system",
        fallback: true,
      }),
    ).toBe(true);
  });

  it("loads and updates user preferences in the database", async () => {
    const run = vi.fn(() => Promise.resolve());
    const bindCalls: unknown[][] = [];
    const env = {
      DB: {
        prepare: vi.fn((sql: string) => ({
          bind: vi.fn((...args: unknown[]) => {
            bindCalls.push(args);
            return {
              first: vi.fn(() =>
                Promise.resolve(
                  sql.startsWith("SELECT")
                    ? {
                        preferencesJson: JSON.stringify({
                          email: false,
                          attention: { reportsCreateUnread: true },
                        }),
                      }
                    : null,
                ),
              ),
              run,
            };
          }),
        })),
      },
    };

    await expect(
      getUserNotificationPreferences(env as never, "user-1"),
    ).resolves.toMatchObject({
      email: false,
      attention: { reportsCreateUnread: true },
    });
    await expect(
      updateUserNotificationPreferences(env as never, {
        userId: "user-1",
        preferences: { email: true },
      }),
    ).resolves.toMatchObject({ email: true });

    expect(run).toHaveBeenCalled();
    expect(env.DB.prepare).toHaveBeenCalledTimes(3);
    expect(bindCalls.at(-1)).toEqual([
      JSON.stringify({
        inApp: true,
        email: true,
        emailScope: {
          teamIds: null,
          siteIds: null,
          types: null,
          severities: null,
        },
        emailLocale: "",
        webPush: false,
        attention: {
          reportsCreateUnread: true,
          milestonesCreateUnread: false,
          alertsCreateUnread: true,
        },
      }),
      "user-1",
    ]);
  });
});
