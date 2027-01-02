import { describe, expect, it } from "vitest";

import {
  channelForm,
  channelProblem,
  createChannelPayload,
  missingChannelField,
  type NotificationChannel,
  updateChannelPayload,
} from "./model";

const saved = {
  id: "c1",
  provider: "ntfy",
  name: "Ops",
  enabled: true,
  scope: { teamIds: null, siteIds: [] },
  locale: "zh",
  disclosure: "alert",
  configVersion: 3,
} as unknown as NotificationChannel;

describe("the channel form", () => {
  it("asks a new channel for what its platform needs", () => {
    const form = { ...channelForm("en"), name: " Ops " };
    expect(missingChannelField(form)).toBe("url");

    form.config = { url: " https://hooks.example.com/in ", signingSecret: "" };
    expect(missingChannelField(form)).toBeNull();
    expect(createChannelPayload("team", form, "UTC")).toMatchObject({
      name: "Ops",
      config: { url: "https://hooks.example.com/in" },
      scope: { siteIds: null },
    });
  });

  it("keeps what an edit leaves alone, the scope included", () => {
    // A scope that could not be read shows as nothing chosen.
    const payload = updateChannelPayload(
      saved,
      channelForm("en", saved),
      false,
    );
    expect(payload).not.toHaveProperty("config");
    expect(payload).not.toHaveProperty("scope");
    expect(payload).toMatchObject({ configVersion: 3, locale: "zh" });
  });

  it("sends a removed value as null and a chosen scope", () => {
    const form = channelForm("en", saved);
    form.cleared = { token: true };
    form.siteIdsChanged = true;
    expect(updateChannelPayload(saved, form, true)).toMatchObject({
      config: { token: null },
      scope: { siteIds: null },
      confirmTargetChange: true,
    });
  });

  it("reads why the server refused", () => {
    const failed = (message: string) =>
      channelProblem(new Error(`Edge API failed (400): ${message}`));
    expect(failed("Invalid notification channel config.topic")).toEqual({
      kind: "field",
      field: "topic",
    });
    expect(failed("Confirm the new target: 2 rules will send there")).toEqual({
      kind: "confirmTarget",
    });
    expect(failed("whatever")).toEqual({ kind: "other" });
  });
});
