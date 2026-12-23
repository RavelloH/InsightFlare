import {
  permitsAnchorUi,
  validAnchor,
  validUi,
} from "@insightflare/sdk-config/anchor-ui";
import {
  ANCHOR_NAVIGATION,
  UI_INTERACTION,
} from "@insightflare/sdk-core/anchor-ui";
import { resolveEventName } from "@insightflare/sdk-core/registry";
import { expect, it } from "vitest";
const anchor = {
  markers: [{ key: "public", selector: ".chapter" }],
  allowApp: false,
  maxPerMinute: 10,
};
const ui = {
  components: [
    {
      key: "faq",
      type: "accordion" as const,
      actions: ["expand", "select"] as ("expand" | "select")[],
      options: ["billing"],
      maxPerMinute: 10,
    },
  ],
};
it("registers stable browser observations without widening trusted sources", () => {
  expect(resolveEventName(ANCHOR_NAVIGATION, "browser")).toMatchObject({
    ok: true,
    systemId: -128,
  });
  expect(resolveEventName(UI_INTERACTION, "browser")).toMatchObject({
    ok: true,
    systemId: -129,
  });
  expect(resolveEventName(UI_INTERACTION, "server").ok).toBe(false);
  expect(validAnchor(anchor)).toBe(true);
  expect(validUi(ui)).toBe(true);
  expect(
    validAnchor({
      ...anchor,
      markers: [{ key: "evil", selector: "*[data-text='secret']" }],
    }),
  ).toBe(false);
  expect(validUi({ components: [{ ...ui.components[0], options: [] }] })).toBe(
    false,
  );
});
it("authoritatively checks active site settings, allowed methods and closed values", () => {
  const nav = { anchorKey: "public", method: "link", action: "navigate" };
  expect(permitsAnchorUi(ANCHOR_NAVIGATION, nav, anchor)).toBe(true);
  for (const b of [
    { ...nav, href: "#secret" },
    { ...nav, anchorKey: "unknown" },
    { ...nav, method: "app" },
  ])
    expect(permitsAnchorUi(ANCHOR_NAVIGATION, b, anchor)).toBe(false);
  const row = {
    componentKey: "faq",
    componentType: "accordion",
    method: "app",
    action: "select",
    optionKey: "billing",
  };
  expect(permitsAnchorUi(UI_INTERACTION, row, false, ui)).toBe(true);
  for (const b of [
    { ...row, optionKey: "private" },
    { ...row, method: "native" },
    { ...row, componentType: "unknown" },
    { ...row, action: "open" },
    { ...row, text: "private" },
  ])
    expect(permitsAnchorUi(UI_INTERACTION, b, false, ui)).toBe(false);
});
