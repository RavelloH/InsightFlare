import { permitsUi, validUi } from "@insightflare/sdk-config/anchor-ui";
import { UI_INTERACTION } from "@insightflare/sdk-core/anchor-ui";
import { resolveEventName } from "@insightflare/sdk-core/registry";
import { expect, it } from "vitest";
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
  expect(resolveEventName(UI_INTERACTION, "browser")).toMatchObject({
    ok: true,
    systemId: -129,
  });
  expect(resolveEventName(UI_INTERACTION, "server").ok).toBe(false);
  expect(validUi(ui)).toBe(true);
  expect(validUi({ components: [{ ...ui.components[0], options: [] }] })).toBe(
    false,
  );
});
it("authoritatively checks active site settings, allowed methods and closed values", () => {
  const row = {
    componentKey: "faq",
    componentType: "accordion",
    method: "app",
    action: "select",
    optionKey: "billing",
  };
  expect(permitsUi(UI_INTERACTION, row, ui)).toBe(true);
  for (const b of [
    { ...row, optionKey: "private" },
    { ...row, method: "native" },
    { ...row, componentType: "unknown" },
    { ...row, action: "open" },
    { ...row, text: "private" },
  ])
    expect(permitsUi(UI_INTERACTION, b, ui)).toBe(false);
});
