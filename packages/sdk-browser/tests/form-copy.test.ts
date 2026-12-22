import { describe, it, expect } from "vitest";
import { load } from "./harness";
const config = {
  formInteraction: { rules: [{ key: "registration", type: "signup" }] },
  clipboard: {
    rules: [
      { key: "snippet", type: "code" },
      { key: "sample", selector: ".copy-ok" },
    ],
  },
};
const setup = (opts: Parameters<typeof load>[1] = {}) =>
  load(["formInteraction", "clipboard"], { config, ...opts });
function page(t: ReturnType<typeof setup>) {
  t.doc.body.innerHTML =
    '<form data-insightflare-form="registration"><input value="private_value" name="private_name"></form><pre data-insightflare-copy="snippet">private clipboard text</pre><button data-insightflare-copy="snippet" data-insightflare-copy-app></button>';
  return {
    form: t.doc.querySelector("form")!,
    field: t.doc.querySelector("input")!,
    region: t.doc.querySelector("pre")!,
    button: t.doc.querySelector("button")!,
  };
}
// Trusted-browser logic fixture. Actual user gestures are exercised separately in Chromium.
function dispatch(
  t: ReturnType<typeof setup>,
  el:
    | ReturnType<typeof page>["field"]
    | ReturnType<typeof page>["form"]
    | ReturnType<typeof page>["region"],
  name: string,
  trusted = true,
) {
  const ev = new t.win.Event(name, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "isTrusted", { value: trusted });
  el.dispatchEvent(ev);
  return ev;
}
describe("opt-in form and clipboard observations", () => {
  it("records only a first trusted edit and each native attempt; reuses its single-use outcome", async () => {
    const t = setup();
    try {
      const { form, field } = page(t);
      dispatch(t, field, "focus");
      dispatch(t, field, "change", false);
      dispatch(t, field, "change");
      dispatch(t, field, "input");
      form.addEventListener("submit", (event) => event.preventDefault());
      const ev = dispatch(t, form, "submit");
      const finish = t.api().beginFormAttempt(form, ev);
      expect(finish("success")).toBe(true);
      expect(finish("success")).toBe(false);
      expect(field.isConnected).toBe(true);
      expect(t.listeners.window).toContain("input");
      dispatch(t, field, "input");
      const events = await t.records();
      expect(events.map((r) => r.name)).toEqual([
        "#form_start",
        "#form_submit",
        "#form_submit",
        "#form_start",
      ]);
      expect(events[1].properties).toMatchObject({
        formKey: "registration",
        outcome: "attempt",
        method: "native",
        durationMs: expect.any(Number),
      });
      expect(events[2].properties).toMatchObject({
        outcome: "success",
        method: "app",
      });
      expect(JSON.stringify(events)).not.toMatch(/private_|\?x=1/);
    } finally {
      t.win.close();
    }
  });
  it("preserves one form lifecycle when an application replaces a field without replacing its form", async () => {
    const t = setup();
    try {
      const { form, field } = page(t);
      dispatch(t, field, "input");
      field.remove();
      const replacing = t.doc.createElement("input");
      form.appendChild(replacing);
      dispatch(t, replacing, "input");
      const finish = t.api().beginFormAttempt(form);
      expect(finish("success")).toBe(true);
      const rows = await t.records();
      expect(rows.map((r) => r.name)).toEqual([
        "#form_start",
        "#form_submit",
        "#form_submit",
      ]);
      expect(rows[1].properties.durationMs).toEqual(expect.any(Number));
    } finally {
      t.win.close();
    }
  });
  it("does not manufacture starts or native result and invalidates results after revocation and navigation", async () => {
    const t = setup();
    try {
      const { form } = page(t);
      const finish = t.api().beginFormAttempt(form);
      expect((await t.records())[0].properties).toEqual({
        formType: "signup",
        formKey: "registration",
        outcome: "attempt",
        method: "app",
      });
      t.api().setMode("disabled");
      t.api().setMode("active");
      expect(finish("failure", "server")).toBe(false);
      const second = t.api().beginFormAttempt(form);
      t.win.history.pushState(null, "", "/new");
      expect(second("success")).toBe(false);
    } finally {
      t.win.close();
    }
  });
  it.each([false, true])(
    "queues captured form/copy facts beyond their DOM snapshot until GPC stops everything (%s)",
    async (revoked) => {
      const t = load(["formInteraction", "clipboard", "queue"], { config });
      try {
        const { form, field, region, button } = page(t);
        dispatch(t, field, "input");
        const result = t.api().beginFormAttempt(form);
        dispatch(t, region, "copy");
        const copy = t.api().beginCopy(button);
        expect(t.sent).toHaveLength(0);
        t.doc.body.replaceChildren();
        t.win.history.pushState(null, "", "/finished");
        expect(result("success")).toBe(false);
        expect(copy("confirmed")).toBe(false);
        if (revoked)
          Object.defineProperty(t.win.navigator, "globalPrivacyControl", {
            value: true,
          });
        t.api().track("ordinary");
        t.api().flush();
        expect((await t.records()).map((r) => r.name)).toEqual(
          revoked ? [] : ["#form_start", "#form_submit", "#copy", "ordinary"],
        );
        if (revoked) expect(t.sent).toHaveLength(0);
        else expect(t.sent[0].init?.referrerPolicy).toBe("no-referrer");
      } finally {
        t.win.close();
      }
    },
  );
  it("still invalidates the original DOM snapshot when beforeSend changes it", async () => {
    const t = load(["clipboard", "queue"], {
      config,
      options: {
        beforeSend(record: { name?: string }) {
          if (record.name === "#copy")
            t.doc
              .querySelector("pre")!
              .setAttribute("data-insightflare-ignore", "");
          return record;
        },
      },
    });
    try {
      const { region } = page(t);
      dispatch(t, region, "copy");
      t.api().flush();
      expect(await t.records()).toEqual([]);
    } finally {
      t.win.close();
    }
  });
  it("does not read clipboard/selection; rejects synthetic, ignored and editable targets", async () => {
    const t = setup();
    try {
      const { region, button, field } = page(t);
      Object.defineProperty(t.win, "getSelection", {
        get() {
          throw Error("selection must never be accessed");
        },
      });
      Object.defineProperty(t.win.navigator, "clipboard", {
        get() {
          throw Error("clipboard must never be accessed");
        },
      });
      dispatch(t, region, "copy", false);
      dispatch(t, region, "cut");
      dispatch(t, region, "paste");
      dispatch(t, region, "copy");
      region.setAttribute("data-insightflare-ignore", "");
      dispatch(t, region, "copy");
      field.setAttribute("data-insightflare-copy", "snippet");
      dispatch(t, field, "copy");
      dispatch(t, button, "copy");
      const copied = t.api().beginCopy(button);
      expect(copied("confirmed")).toBe(true);
      expect(copied("confirmed")).toBe(false);
      const events = await t.records();
      expect(events.map((r) => r.properties)).toEqual([
        { elementKey: "snippet", contentType: "code", method: "native" },
        {
          elementKey: "snippet",
          contentType: "code",
          method: "app",
          outcome: "confirmed",
        },
      ]);
      expect(events.map((r) => r.context)).toEqual(
        Array(2).fill({
          hostname: "example.com",
          pathname: "/__insightflare_path_withheld__",
        }),
      );
      expect(JSON.stringify(events)).not.toContain("private clipboard");
    } finally {
      t.win.close();
    }
  });
  it("requires active consent, respects runtime disable, DNT/GPC and beforeSend veto", async () => {
    for (const opts of [
      { options: { mode: "pending" } },
      { options: { disable: ["formInteraction", "clipboard"] } },
      { doNotTrack: "1" },
      { options: { beforeSend: () => null } },
    ]) {
      const t = setup(opts);
      try {
        const { form, region } = page(t);
        t.api().beginFormAttempt(form);
        dispatch(t, region, "copy");
        expect(await t.records()).toEqual([]);
      } finally {
        t.win.close();
      }
    }
    const t = setup();
    try {
      const { button } = page(t);
      const done = t.api().beginCopy(button);
      Object.defineProperty(t.win.navigator, "globalPrivacyControl", {
        value: true,
      });
      expect(done("confirmed")).toBe(false);
      expect(await t.records()).toEqual([]);
    } finally {
      t.win.close();
    }
  });
  it("caps eligible operations per view and resets without remembering content", async () => {
    const t = setup();
    try {
      const { region } = page(t);
      for (let i = 0; i < 25; i++) dispatch(t, region, "copy");
      expect((await t.records()).length).toBe(20);
      t.win.history.pushState(null, "", "/second");
      dispatch(t, region, "copy");
      expect((await t.records()).length).toBe(21);
    } finally {
      t.win.close();
    }
  });
  it("prunes sibling-only code and never consumes other plugin rules", () => {
    const form = load(["formInteraction"], { config }),
      copy = load(["clipboard"], { config });
    try {
      expect(form.code).not.toMatch(
        /beginCopy|data-insightflare-copy|contenteditable|snippet/,
      );
      expect(copy.code).not.toMatch(
        /beginFormAttempt|data-insightflare-form|registration|#form_start/,
      );
    } finally {
      form.win.close();
      copy.win.close();
    }
  });
  it("only includes optional fragments and labels when selected", () => {
    const t = load([], { config });
    try {
      expect(t.code).not.toMatch(
        /beginFormAttempt|beginCopy|registration|snippet|data-insightflare-copy/,
      );
      expect(t.listeners.window).not.toContain("copy");
    } finally {
      t.win.close();
    }
  });
});
