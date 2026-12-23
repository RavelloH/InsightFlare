import { expect, it } from "vitest";
import { load } from "./harness";
import {
  validFormCopyConfig,
  allowsFormCopyEvent,
} from "@insightflare/sdk-config/form-copy-settings";
import { FORM_COPY_EVENTS } from "@insightflare/sdk-core/form-copy-observations";
const rule = { formKey: "prefs", key: "topic", type: "text", valid: true };
const config = { formField: { rules: [rule] } };
function setup() {
  const t = load(["formField"], { config });
  t.doc.body.innerHTML =
    '<form data-insightflare-form="prefs"><input data-insightflare-field="topic" data-insightflare-valid="false" value="SECRET"></form>';
  const el = t.doc.querySelector("input")!,
    form = t.doc.querySelector("form")!;
  Object.defineProperty(el, "value", {
    get() {
      throw Error("read field value");
    },
  });
  const send = (type: string, field = true) => {
    const e = new t.win.Event(type, { bubbles: true });
    Object.defineProperty(e, "isTrusted", { value: true });
    (field ? el : form).dispatchEvent(e);
  };
  return { t, el, form, send };
}
it("projects once per field and lifecycle without reading contents", async () => {
  const { t, send } = setup();
  try {
    send("focusin");
    send("input");
    send("change");
    send("focusout");
    expect(await t.records()).toHaveLength(0);
    send("submit", false);
    send("submit", false);
    const rows = await t.records();
    expect(rows).toHaveLength(1);
    expect(rows[0].properties).toEqual({
      formKey: "prefs",
      fieldKey: "topic",
      fieldType: "text",
      changed: true,
      interactionCount: 3,
      focusDurationMs: expect.any(Number),
      valid: false,
    });
    expect(JSON.stringify(rows)).not.toContain("SECRET");
    expect(t.sent[0].init?.referrerPolicy).toBe("no-referrer");
  } finally {
    t.win.close();
  }
});
it.each([
  ["type", "password"],
  ["type", "hidden"],
  ["type", "email"],
  ["type", "tel"],
  ["type", "file"],
  ["autocomplete", "cc-number"],
  ["name", "national-id"],
  ["data-insightflare-private", ""],
  ["data-insightflare-sensitive", ""],
])(
  "drops sensitive field %s=%s even after an earlier safe capture",
  async (k, v) => {
    const { t, el, send } = setup();
    try {
      send("input");
      el.setAttribute(k, v);
      send("change");
      send("submit", false);
      expect(await t.records()).toEqual([]);
    } finally {
      t.win.close();
    }
  },
);
it("forgets pending summary on consent revocation and does not add disabled code", async () => {
  const { t, send } = setup();
  try {
    send("input");
    t.api().setMode("disabled");
    t.api().setMode("active");
    send("submit", false);
    expect(await t.records()).toEqual([]);
  } finally {
    t.win.close();
  }
  const off = load([], { config });
  try {
    expect(off.listeners.window).not.toContain("focusin");
  } finally {
    off.win.close();
  }
});
it("validates exact field enrollment, closed schema and explicit valid flag", () => {
  expect(validFormCopyConfig(config.formField, "formField")).toBe(true);
  expect(validFormCopyConfig({ rules: [rule, rule] }, "formField")).toBe(false);
  expect(
    validFormCopyConfig(
      { rules: [{ ...rule, type: "password" }] },
      "formField",
    ),
  ).toBe(false);
  const p = {
    formKey: "prefs",
    fieldKey: "topic",
    fieldType: "text",
    changed: false,
    interactionCount: 1,
    valid: false,
  };
  const def = FORM_COPY_EVENTS.find((e) => e.name === "#form_field")!;
  expect(def.id).toBe(-124);
  expect(def.validate(p)).toBe(true);
  expect(def.validate({ ...p, value: "secret" })).toBe(false);
  expect(def.validate({ ...p, interactionCount: 1001 })).toBe(false);
  expect(allowsFormCopyEvent(config, "#form_field", p)).toBe(true);
  expect(
    allowsFormCopyEvent(
      { formField: { rules: [{ ...rule, valid: false }] } },
      "#form_field",
      p,
    ),
  ).toBe(false);
  expect(
    allowsFormCopyEvent(config, "#form_field", { ...p, formKey: "unknown" }),
  ).toBe(false);
});
