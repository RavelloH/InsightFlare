import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { load, type LoadOptions } from "./harness";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
const open: ReturnType<typeof visit>[] = [];
afterEach(() => {
  for (const page of open.splice(0)) page.win.close();
  vi.useRealTimers();
});

const SIGNUP =
  '<form id="signup" action="/register?plan=pro"><input name="company"><select name="size"><option>1</option></select><button>Go</button></form>';

/** A page whose clock only moves when told to. */
function visit(
  features: TrackerFeature[],
  html = SIGNUP,
  options: LoadOptions = {},
) {
  let now = 1000;
  const page = load(features, { monotonicNow: () => now, ...options });
  page.doc.body.innerHTML = html;
  // happy-dom returns a second object for the same form here.
  const { closest } = page.win.Element.prototype;
  page.win.HTMLFormElement.prototype.closest = function (selector: string) {
    const found = closest.call(this, selector);
    return (
      found?.attributes === this.attributes
        ? Array.from(page.doc.forms).find(
            (form) => form.attributes === this.attributes,
          )
        : found
    ) as never;
  };
  const all = {
    ...page,
    wait(ms: number) {
      now += ms;
      vi.advanceTimersByTime(ms);
    },
    fire(
      target: string | object,
      type: string,
      { isTrusted = true, ...props }: Record<string, unknown> = {},
    ) {
      const event = new page.win.Event(type, {
        bubbles: type != "invalid",
        cancelable: true,
        composed: true,
      });
      for (const [key, value] of Object.entries({ isTrusted, ...props }))
        Object.defineProperty(event, key, { value });
      const element =
        typeof target == "string" ? page.doc.querySelector(target)! : target;
      (element as HTMLElement).dispatchEvent(event as never);
      return event;
    },
    route(url: string) {
      page.win.history.pushState({}, "", url);
      vi.advanceTimersByTime(300);
    },
    /** What was recorded, without what tells the form apart. */
    async named(name: string, whole = false) {
      return (await page.records())
        .filter((row) => row.name === name)
        .map(({ properties }) => {
          if (whole) return properties;
          const { form: _, action: __, index: ___, ...rest } = properties;
          return rest;
        });
    },
  };
  open.push(all);
  return all;
}

describe("using a form", () => {
  const use = (html?: string, options?: LoadOptions) =>
    visit(["pageview", "spa", "formInteraction"], html, options);

  it("records the start once, and sending it", async () => {
    const page = use();
    page.fire("input", "focusin");
    page.wait(400);
    page.fire("input", "input");
    page.fire("input", "input");
    page.fire("select", "change");
    page.wait(2000);
    page.fire("form", "submit");
    page.pagehide();
    expect(await page.named("#form_start", true)).toEqual([
      { form: "signup", action: "/register", hesitationMs: 400 },
    ]);
    expect(await page.named("#form_submit", true)).toEqual([
      {
        form: "signup",
        action: "/register",
        outcome: "attempt",
        durationMs: 2000,
      },
    ]);
    const [view, start] = await page.records();
    expect(start.identity).toEqual({ kind: "visit", visitId: view.visitId });
    expect(start.context.pathname).toBe("/start");
  });

  it("records a form that was started and left, on its own page", async () => {
    const page = use();
    page.fire("input", "focusin");
    page.route("/other");
    expect(await page.named("#form_submit")).toEqual([]);
    page.fire("input", "input");
    page.fire("select", "change");
    page.wait(500);
    page.hide();
    expect(await page.named("#form_submit")).toEqual([]);
    page.route("/third");
    expect(await page.named("#form_submit")).toEqual([
      { outcome: "abandon", durationMs: 500, lastField: "size" },
    ]);
    const row = (await page.records()).find((r) => r.name == "#form_submit")!;
    expect(row.context.pathname).toBe("/other");
    page.pagehide();
    expect(await page.named("#form_submit")).toHaveLength(1);
  });

  it("closes prior visit form abandonment on a beforeSend-vetoed SPA route without emitting during denied consent", async () => {
    const page = use(SIGNUP, {
      url: "https://example.com/public",
      options: {
        beforeSend(record) {
          if (record.kind === "pageview" && record.context.pathname === "/veto")
            return null;
          if (
            record.kind === "pageview" &&
            record.context.pathname === "/revoke"
          ) {
            page.api().setMode("disabled");
            return null;
          }
          return record;
        },
      },
    });
    const publicVisitId = page.api().getVisitId();
    expect(publicVisitId).toBeTruthy();

    page.fire("input", "input");
    page.wait(1000);
    page.route("/veto");

    const abandons = (await page.records()).filter(
      (row) =>
        row.kind === "event" &&
        row.name === "#form_submit" &&
        row.properties?.outcome === "abandon",
    );
    expect(abandons).toHaveLength(1);
    expect(abandons[0]).toMatchObject({
      identity: { kind: "visit", visitId: publicVisitId },
      context: { pathname: "/public" },
      properties: { outcome: "abandon", durationMs: 1000 },
    });

    // Navigate to an accepted route, start another form, then revoke consent in beforeSend.
    page.route("/after");
    page.fire("input", "input");
    page.wait(500);
    page.route("/revoke");

    const afterRevoke = (await page.records()).filter(
      (row) =>
        row.kind === "event" &&
        row.name === "#form_submit" &&
        row.properties?.outcome === "abandon",
    );
    expect(afterRevoke).toHaveLength(1);
  });

  it("starts again when a sent form is changed", async () => {
    const page = use();
    page.fire("input", "input");
    page.fire("form", "submit");
    page.fire("input", "input");
    page.pagehide();
    expect(await page.named("#form_start")).toHaveLength(2);
    expect((await page.named("#form_submit")).map((p) => p.outcome)).toEqual([
      "attempt",
      "abandon",
    ]);
  });

  it("records a refused form once, and only if somebody tried to send it", async () => {
    const page = use();
    page.fire("input", "invalid");
    page.fire("button", "click");
    page.fire("input", "invalid");
    page.fire("select", "invalid");
    page.wait(1);
    page.fire("input", "invalid");
    expect(await page.named("#form_submit")).toEqual([{ outcome: "invalid" }]);
  });

  it("adds the result the page reports", async () => {
    const page = use();
    const form = page.doc.querySelector("form");
    page.fire("form", "submit");
    const finish = page.api().beginFormAttempt(form);
    expect(finish("maybe")).toBe(false);
    expect(finish("failure", "server")).toBe(true);
    expect(finish("success")).toBe(false);
    // Sent by a script, so nothing was recorded yet.
    expect(page.api().beginFormAttempt(form)("success", "server")).toBe(true);
    expect(page.api().beginFormAttempt(null)).toBeUndefined();
    expect(await page.named("#form_submit")).toEqual([
      { outcome: "attempt" },
      { outcome: "failure", reason: "server" },
      { outcome: "attempt" },
      { outcome: "success" },
    ]);
  });

  it("leaves searches, private forms and scripts alone", async () => {
    const page = use(
      [
        '<form><input type="search"></form>',
        '<form role="search"><input></form>',
        "<form data-insightflare-ignore><input></form>",
        '<form><input type="hidden"><button>Log out</button></form>',
      ].join(""),
    );
    for (const form of page.doc.querySelectorAll("form")) {
      page.fire(form.querySelector("input")!, "input");
      page.fire(form, "submit");
      expect(page.api().beginFormAttempt(form)).toBeUndefined();
    }
    page.doc.body.innerHTML = SIGNUP;
    page.fire("input", "input", { isTrusted: false });
    page.fire("form", "submit", { isTrusted: false });
    expect(await page.records()).toHaveLength(1);
  });

  it("tells forms without a name apart", async () => {
    const page = use(
      [
        '<form action="/a"><input></form>',
        '<form action="/b"><input></form>',
        '<form action="/b"><input></form>',
        "<form><input></form>",
        '<form action="https://forms.example/f/1?key=2"><input></form>',
        '<form action="/user/ann@mail.example"><input name="action"></form>',
      ].join(""),
    );
    for (const input of page.doc.querySelectorAll("input"))
      page.fire(input, "input");
    expect(await page.named("#form_start", true)).toEqual([
      { action: "/a" },
      { action: "/b", index: 2 },
      { action: "/b", index: 3 },
      { index: 4 },
      { action: "https://forms.example/f/1" },
      { action: "/user/:redacted" },
    ]);
  });

  it("lets the page rewrite the address, and forgets it without consent", async () => {
    const page = use(undefined, {
      config: { allowPageUrlHook: true },
      options: {
        transformUrl: (url: URL, { type }: { type: string }) =>
          type == "page" ? url : type == "internal" ? "/form" : null,
      },
    });
    page.fire("input", "input");
    expect(await page.named("#form_start", true)).toEqual([
      { form: "signup", action: "/form" },
    ]);
    page.api().setMode("disabled");
    page.api().setMode("active");
    page.pagehide();
    expect(await page.named("#form_submit")).toEqual([]);
  });

  it("skips repeated form queries on subsequent keystrokes and field switches", async () => {
    const page = use();
    const form = page.doc.querySelector("form")!;
    page.fire("input", "focusin");
    page.fire("input", "input");
    const querySelectorSpy = vi.spyOn(form, "querySelector");
    for (let i = 0; i < 10; i++) page.fire("input", "input");
    page.fire("select", "change");
    page.fire("select", "change");
    expect(querySelectorSpy).not.toHaveBeenCalled();
    page.pagehide();
    expect(await page.named("#form_start")).toHaveLength(1);
    expect(await page.named("#form_submit")).toEqual([
      { outcome: "abandon", durationMs: 0, lastField: "size" },
    ]);
  });

  it("tracks a new start on the same input after consent disable and re-enable", async () => {
    const page = use();
    page.fire("input", "input");
    page.api().setMode("disabled");
    page.api().setMode("active");
    page.fire("input", "input");
    page.pagehide();
    expect(await page.named("#form_start")).toHaveLength(2);
    expect(await page.named("#form_submit")).toEqual([
      { outcome: "abandon", durationMs: 0, lastField: "company" },
    ]);
  });

  it("respects dynamic data-insightflare-ignore before first input and on switched fields", async () => {
    const blocked = use();
    blocked.fire("input", "focusin");
    blocked.doc
      .querySelector("input")!
      .setAttribute("data-insightflare-ignore", "");
    blocked.fire("input", "input");
    blocked.pagehide();
    expect(await blocked.named("#form_start")).toEqual([]);

    const switched = use();
    switched.fire("input", "input");
    switched.doc
      .querySelector("select")!
      .setAttribute("data-insightflare-ignore", "");
    switched.fire("select", "change");
    switched.pagehide();
    expect(await switched.named("#form_submit")).toEqual([
      { outcome: "abandon", durationMs: 0, lastField: "company" },
    ]);
  });

  it("re-evaluates current form privacy for external form-associated controls", async () => {
    const html =
      '<div id="wrap"><form id="signup"><input name="company"></form></div><input name="external_note" form="signup">';

    const tracked = use(html);
    const trackedForm = tracked.doc.querySelector("form")!;
    tracked.fire('input[name="company"]', "input");
    const qsSpy = vi.spyOn(trackedForm, "querySelector");
    tracked.fire('input[name="external_note"]', "input");
    expect(qsSpy).not.toHaveBeenCalled();
    tracked.pagehide();
    expect(await tracked.named("#form_submit")).toEqual([
      { outcome: "abandon", durationMs: 0, lastField: "external_note" },
    ]);

    const privateForm = use(html);
    privateForm.fire('input[name="company"]', "input");
    privateForm.doc
      .querySelector("form")!
      .setAttribute("data-insightflare-private", "");
    privateForm.fire('input[name="external_note"]', "input");
    privateForm.pagehide();
    expect(await privateForm.named("#form_submit")).toEqual([
      { outcome: "abandon", durationMs: 0, lastField: "company" },
    ]);

    const privateAncestor = use(html);
    privateAncestor.fire('input[name="company"]', "input");
    privateAncestor.doc
      .querySelector("#wrap")!
      .setAttribute("data-insightflare-ignore", "");
    privateAncestor.fire('input[name="external_note"]', "input");
    privateAncestor.pagehide();
    expect(await privateAncestor.named("#form_submit")).toEqual([
      { outcome: "abandon", durationMs: 0, lastField: "company" },
    ]);
  });

  it("emits #form_start when the same input is reassociated from form A to form B", async () => {
    // DOM reuse: moving the same <input> from form A into form B.
    const moved = use(
      '<form id="a"><input name="shared"></form><form id="b"></form>',
    );
    const movedInput = moved.doc.querySelector("input")!;
    const formB = moved.doc.querySelector("#b")!;
    moved.fire(movedInput, "input");
    formB.appendChild(movedInput);
    moved.fire(movedInput, "input");
    expect((await moved.named("#form_start", true)).map((p) => p.form)).toEqual(
      ["a", "b"],
    );

    // External form= attribute reassociation from form A to form B.
    const external = use(
      '<form id="a"><input name="a_only"></form><form id="b"><input name="b_only"></form><input name="ext" form="a">',
    );
    const extInput = external.doc.querySelector('input[name="ext"]')!;
    external.fire(extInput, "input");
    extInput.setAttribute("form", "b");
    external.fire(extInput, "input");
    expect(
      (await external.named("#form_start", true)).map((p) => p.form),
    ).toEqual(["a", "b"]);
  });

  it("updates lastField when the same control is renamed within the same form", async () => {
    const page = use('<form id="signup"><input name="first"></form>');
    const form = page.doc.querySelector("form")!;
    const input = page.doc.querySelector("input")!;
    page.fire(input, "input");
    const qsSpy = vi.spyOn(form, "querySelector");
    input.name = "second";
    page.fire(input, "input");
    expect(qsSpy).not.toHaveBeenCalled();
    page.pagehide();
    expect(await page.named("#form_submit")).toEqual([
      { outcome: "abandon", durationMs: 0, lastField: "second" },
    ]);

    // If the control or form is marked private when renamed, lastField stays unchanged.
    const priv = use(
      '<form id="signup"><input name="first"></form><input name="ext_first" form="signup">',
    );
    const ext = priv.doc.querySelector('input[name="ext_first"]')!;
    priv.fire(ext, "input");
    priv.doc
      .querySelector("form")!
      .setAttribute("data-insightflare-private", "");
    ext.name = "ext_second";
    priv.fire(ext, "input");
    priv.pagehide();
    expect(await priv.named("#form_submit")).toEqual([
      { outcome: "abandon", durationMs: 0, lastField: "ext_first" },
    ]);
  });

  it("respects dynamic ordinary-to-search conversion without per-keystroke subtree scans", async () => {
    const html =
      '<div id="wrap"><form id="signup"><input name="company"><input name="search_term"></form></div>';

    // 1. Adding role="search" directly to the form.
    const roleOnForm = use(html);
    roleOnForm.fire('input[name="company"]', "input");
    roleOnForm.doc.querySelector("form")!.setAttribute("role", "search");
    roleOnForm.fire('input[name="search_term"]', "input");
    roleOnForm.pagehide();
    expect(await roleOnForm.named("#form_submit")).toEqual([
      { outcome: "abandon", durationMs: 0, lastField: "company" },
    ]);

    // 2. Adding role="searchbox" to an existing input (same-tick via takeRecords).
    const searchboxAttr = use(html);
    searchboxAttr.fire('input[name="company"]', "input");
    searchboxAttr.doc
      .querySelector('input[name="search_term"]')!
      .setAttribute("role", "searchbox");
    searchboxAttr.fire('input[name="search_term"]', "input");
    searchboxAttr.pagehide();
    expect(await searchboxAttr.named("#form_submit")).toEqual([
      { outcome: "abandon", durationMs: 0, lastField: "company" },
    ]);

    // 3. Dynamically inserting an <input type="search"> across a microtask.
    const insertedSearch = use(
      '<form id="signup"><input name="company"></form>',
    );
    insertedSearch.fire('input[name="company"]', "input");
    const searchInput = insertedSearch.doc.createElement("input");
    searchInput.type = "search";
    searchInput.name = "search_term";
    insertedSearch.doc.querySelector("form")!.appendChild(searchInput);
    await Promise.resolve();
    insertedSearch.fire(searchInput, "input");
    insertedSearch.pagehide();
    expect(await insertedSearch.named("#form_submit")).toEqual([
      { outcome: "abandon", durationMs: 0, lastField: "company" },
    ]);

    // 4. Marking an ancestor wrapper with role="search" (ancestor check without subtree scan).
    const roleOnAncestor = use(html);
    const ancestorForm = roleOnAncestor.doc.querySelector("form")!;
    roleOnAncestor.fire('input[name="company"]', "input");
    const qsSpy = vi.spyOn(ancestorForm, "querySelector");
    roleOnAncestor.doc.querySelector("#wrap")!.setAttribute("role", "search");
    roleOnAncestor.fire('input[name="search_term"]', "input");
    expect(qsSpy).not.toHaveBeenCalled();
    roleOnAncestor.pagehide();
    expect(await roleOnAncestor.named("#form_submit")).toEqual([
      { outcome: "abandon", durationMs: 0, lastField: "company" },
    ]);

    // 5. Observer disconnects cleanly on submit and on SPA leave / mode change.
    const lifecycle = use(html);
    const disconnectSpy = vi.spyOn(
      lifecycle.doc.defaultView!.MutationObserver.prototype,
      "disconnect",
    );
    lifecycle.fire('input[name="company"]', "input");
    lifecycle.fire("form", "submit");
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    lifecycle.fire('input[name="company"]', "input");
    lifecycle.route("/next");
    expect(disconnectSpy).toHaveBeenCalledTimes(2);
  });

  it("caches standalone non-form inputs and revalidates context-dependent search and private rejections", async () => {
    const page = use(
      [
        '<form id="search-role" role="search"><input name="q1"></form>',
        '<form id="search-input"><input type="search" name="q2"></form>',
        '<form id="priv" data-insightflare-private><input name="secret"></form>',
        '<form id="adopted"></form>',
        '<input id="loose" name="standalone">',
        '<div id="editable" contenteditable="true"></div>',
      ].join(""),
    );
    const q1 = page.doc.querySelector('input[name="q1"]') as HTMLInputElement;
    const q2 = page.doc.querySelector('input[name="q2"]') as HTMLInputElement;
    const secret = page.doc.querySelector(
      'input[name="secret"]',
    ) as HTMLInputElement;
    const loose = page.doc.querySelector("#loose") as HTMLInputElement;
    const editable = page.doc.querySelector("#editable")!;

    // Prime standalone negative cache entry and context-dependent rejections.
    for (const el of [q1, q2, secret, loose]) page.fire(el, "input");

    const closestSpy = vi.spyOn(page.win.Element.prototype, "closest");
    const qsSpy = vi.spyOn(page.win.Element.prototype, "querySelector");
    for (let i = 0; i < 20; i++) {
      page.fire(loose, "input");
    }
    expect(closestSpy).not.toHaveBeenCalled();
    expect(qsSpy).not.toHaveBeenCalled();

    // Non-control elements (target.form === undefined) remain uncached.
    page.fire(editable, "input");
    page.fire(editable, "input");
    expect(closestSpy).toHaveBeenCalled();

    closestSpy.mockRestore();
    qsSpy.mockRestore();

    // Dynamic attribute, type, and form reassociation mutations allow tracking.
    page.doc.querySelector("#search-role")!.removeAttribute("role");
    page.fire(q1, "input");

    q2.type = "text";
    page.fire(q2, "input");

    page.doc
      .querySelector("#priv")!
      .removeAttribute("data-insightflare-private");
    page.fire(secret, "input");

    page.doc.querySelector("#adopted")!.appendChild(loose);
    page.fire(loose, "input");

    expect((await page.named("#form_start", true)).map((p) => p.form)).toEqual([
      "search-role",
      "search-input",
      "priv",
      "adopted",
    ]);
  });

  it("prunes detached modal forms and observers without breaking in-flight beginFormAttempt", async () => {
    const page = use("");
    const disconnectSpy = vi.spyOn(
      page.doc.defaultView!.MutationObserver.prototype,
      "disconnect",
    );

    // 50 removed modal forms on a single SPA route must disconnect observers as they are pruned.
    for (let i = 0; i < 50; i++) {
      const form = page.doc.createElement("form");
      form.id = `modal-${i}`;
      const input = page.doc.createElement("input");
      input.name = "company";
      form.appendChild(input);
      page.doc.body.appendChild(form);
      page.fire(input, "input");
      form.remove();
    }
    expect(disconnectSpy.mock.calls.length).toBeGreaterThanOrEqual(49);

    // Submitted detached form pruned by a later form must not emit abandon and must keep beginFormAttempt working.
    const asyncPage = use("");
    const asyncForm = asyncPage.doc.createElement("form");
    asyncForm.id = "async-modal";
    const asyncInput = asyncPage.doc.createElement("input");
    asyncInput.name = "company";
    asyncForm.appendChild(asyncInput);
    asyncPage.doc.body.appendChild(asyncForm);

    asyncPage.fire(asyncInput, "input");
    asyncPage.fire(asyncForm, "submit");
    const finish = asyncPage.api().beginFormAttempt(asyncForm);
    asyncForm.remove();

    const nextForm = asyncPage.doc.createElement("form");
    nextForm.id = "next-modal";
    const nextInput = asyncPage.doc.createElement("input");
    nextInput.name = "company";
    nextForm.appendChild(nextInput);
    asyncPage.doc.body.appendChild(nextForm);
    asyncPage.fire(nextInput, "input");

    expect(finish("success")).toBe(true);
    asyncPage.pagehide();

    expect(
      (await asyncPage.named("#form_submit", true)).map((p) => [
        p.form,
        p.outcome,
      ]),
    ).toEqual([
      ["async-modal", "attempt"],
      ["async-modal", "success"],
      ["next-modal", "abandon"],
    ]);
  });
});

describe("fields", () => {
  const fill = (html: string, excludeFields: string[] = []) =>
    visit(["pageview", "spa", "formField"], `<form id="f">${html}</form>`, {
      config: { formField: { excludeFields } },
    });

  it("adds up the time in a field and the returns to it", async () => {
    const page = fill(
      '<input name="company"><textarea name="note"></textarea>',
    );
    page.fire("input", "focusin");
    page.wait(300);
    page.fire("input", "input");
    page.wait(700);
    page.fire("input", "focusout");
    page.fire("textarea", "focusin");
    page.wait(100);
    page.fire("textarea", "focusout");
    page.wait(5000);
    page.fire("input", "focusin");
    // Another window, then back.
    page.fire("input", "focusout");
    page.wait(5000);
    page.fire("input", "focusin");
    page.wait(50);
    page.hide();
    page.wait(5000);
    page.show();
    page.wait(50);
    page.fire("form", "submit");
    expect(await page.named("#form_field", true)).toEqual([
      {
        form: "f",
        field: "company",
        type: "text",
        changed: true,
        focusMs: 1100,
        hesitationMs: 300,
        refocusCount: 1,
      },
      {
        form: "f",
        field: "note",
        type: "textarea",
        changed: false,
        focusMs: 100,
        refocusCount: 0,
      },
    ]);
    page.pagehide();
    expect(await page.named("#form_field")).toHaveLength(2);
  });

  it("sends what was filled in when the page is left", async () => {
    const page = fill('<input type="date" name="day">');
    page.fire("input", "input");
    page.wait(200);
    page.route("/next");
    expect(await page.named("#form_field")).toEqual([
      {
        field: "day",
        type: "date",
        changed: true,
        focusMs: 200,
        hesitationMs: 0,
        refocusCount: 0,
      },
    ]);
  });

  it("treats the options of one question as one field", async () => {
    const page = fill(
      '<input type="radio" name="plan" id="a"><input type="radio" name="plan" id="b">',
    );
    page.fire("#a", "change");
    page.fire("#b", "change");
    page.pagehide();
    expect((await page.named("#form_field")).map((p) => p.field)).toEqual([
      "plan",
    ]);
  });

  it("never looks at fields that ask for personal data", async () => {
    const page = fill(
      [
        '<input type="password" name="secret_word">',
        '<input type="email" name="contact">',
        '<input type="tel" name="contact2">',
        '<input name="cardNumber">',
        '<input name="field_1" autocomplete="one-time-code">',
        '<input name="field_2" placeholder="Phone number">',
        '<label>Home address <input name="field_3"></label>',
        '<label for="q4">身份证号</label><input id="q4">',
        '<input name="skipped">',
        "<input>",
        '<input name="private" data-insightflare-private>',
        '<input name="hotel">',
      ].join(""),
      ["skipped"],
    );
    for (const input of page.doc.querySelectorAll("input")) {
      page.fire(input, "focusin");
      // Showing what was typed does not make it less secret.
      if (input.type == "password") input.type = "text";
      page.fire(input, "input");
    }
    page.fire("form", "submit");
    expect((await page.named("#form_field")).map((p) => p.field)).toEqual([
      "hotel",
    ]);
  });

  it("skips repeated password scans and DOM queries on subsequent keystrokes", async () => {
    const page = fill(
      '<input name="company"><input type="password" name="secret">',
    );
    const form = page.doc.querySelector("form")!;
    page.fire('input[name="company"]', "focusin");
    page.wait(150);
    page.fire('input[name="company"]', "input");
    const qsaSpy = vi.spyOn(form, "querySelectorAll");
    const qsSpy = vi.spyOn(form, "querySelector");
    for (let i = 0; i < 20; i++) page.fire('input[name="company"]', "input");
    page.wait(250);
    page.fire("form", "submit");
    expect(qsaSpy).not.toHaveBeenCalled();
    expect(qsSpy).not.toHaveBeenCalled();
    expect(await page.named("#form_field")).toEqual([
      {
        field: "company",
        type: "text",
        changed: true,
        focusMs: 400,
        hesitationMs: 150,
        refocusCount: 0,
      },
    ]);
  });

  it("tracks fields again on resubmission after submit and after consent reset", async () => {
    const page = fill('<input name="company">');
    page.fire("input", "focusin");
    page.fire("input", "input");
    page.fire("form", "submit");

    // Second submission on the same element must bypass stale seen cache.
    page.fire("input", "input");
    page.fire("form", "submit");

    // Consent disable/re-enable must clear seen cache before next input.
    page.fire("input", "input");
    page.api().setMode("disabled");
    page.api().setMode("active");
    page.fire("input", "input");
    page.fire("form", "submit");

    const fields = await page.named("#form_field");
    expect(fields).toHaveLength(3);
    expect(fields.every((f) => f.field === "company" && f.changed)).toBe(true);
  });

  it("blocks change tracking when data-insightflare-ignore is added before first input", async () => {
    const page = fill('<input name="company">');
    const input = page.doc.querySelector("input")!;
    page.fire(input, "focusin");
    input.setAttribute("data-insightflare-ignore", "");
    page.fire(input, "input");
    page.fire("form", "submit");
    expect(await page.named("#form_field")).toEqual([
      {
        field: "company",
        type: "text",
        changed: false,
        focusMs: 0,
        refocusCount: 0,
      },
    ]);
  });

  it("never tracks dynamically added or toggled password inputs after initial scan", async () => {
    const page = fill('<input name="company">');
    const form = page.doc.querySelector("form")!;
    page.fire('input[name="company"]', "focusin");
    page.fire('input[name="company"]', "input");

    const dyn1 = page.doc.createElement("input");
    dyn1.type = "password";
    dyn1.name = "pin_one";
    form.appendChild(dyn1);
    page.fire(dyn1, "focusin");
    dyn1.type = "text";
    page.fire(dyn1, "input");
    page.fire(dyn1, "input");

    const dyn2 = page.doc.createElement("input");
    dyn2.type = "password";
    dyn2.name = "pin_two";
    form.appendChild(dyn2);
    page.fire(dyn2, "input");
    dyn2.type = "text";
    page.fire(dyn2, "input");

    // Dynamically inserted password input that changes to text before first
    // interaction (even after another input fires on the fast path).
    const dyn3 = page.doc.createElement("input");
    dyn3.type = "password";
    dyn3.name = "entry_one";
    form.appendChild(dyn3);
    page.fire('input[name="company"]', "input");
    dyn3.type = "text";
    page.fire(dyn3, "focusin");
    page.fire(dyn3, "input");

    // Dynamically inserted inside a wrapper and stripped of type="password"
    // before first interaction.
    const wrapper = page.doc.createElement("div");
    const dyn4 = page.doc.createElement("input");
    dyn4.type = "password";
    dyn4.name = "entry_two";
    wrapper.appendChild(dyn4);
    form.appendChild(wrapper);
    dyn4.removeAttribute("type");
    page.fire(dyn4, "input");

    // Dynamically inserted password input observed across a microtask before
    // toggling to text and interacting.
    const dyn5 = page.doc.createElement("input");
    dyn5.type = "password";
    dyn5.name = "entry_three";
    form.appendChild(dyn5);
    await Promise.resolve();
    dyn5.type = "text";
    page.fire(dyn5, "focusin");
    page.fire(dyn5, "input");

    page.fire("form", "submit");
    expect((await page.named("#form_field")).map((p) => p.field)).toEqual([
      "company",
    ]);
  });

  it("disconnects observers on forms with only excluded or password controls at lifecycle exit while retaining password memory", async () => {
    const page = fill(
      '<input type="password" name="secret"><input name="skipped">',
      ["skipped"],
    );
    const form = page.doc.querySelector("form")!;
    const disconnectSpy = vi.spyOn(
      page.doc.defaultView!.MutationObserver.prototype,
      "disconnect",
    );

    // Interact only with excluded/password controls so the form never enters filled.
    page.fire('input[name="skipped"]', "focusin");
    page.fire('input[name="skipped"]', "input");

    // Dynamically insert a password input and toggle it to text right before SPA leave
    // (same tick, relying on takeRecords() + oldValue before disconnect).
    const dynamicSecret = page.doc.createElement("input");
    dynamicSecret.type = "password";
    dynamicSecret.name = "dynamic_secret";
    form.appendChild(dynamicSecret);
    dynamicSecret.type = "text";

    // SPA route exit must disconnect the observer even though filled is empty.
    page.route("/next");
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    // Password oldValue memory must be retained even after the observer was cleaned up.
    const normal = page.doc.createElement("input");
    normal.name = "company";
    form.appendChild(normal);
    page.fire(dynamicSecret, "focusin");
    page.fire(dynamicSecret, "input");
    page.fire(normal, "focusin");
    page.fire(normal, "input");
    page.fire("form", "submit");
    expect((await page.named("#form_field")).map((p) => p.field)).toEqual([
      "company",
    ]);

    // Also verify pagehide cleans up observers on excluded-only forms.
    const page2 = fill('<input type="password" name="secret_only">');
    const disconnectSpy2 = vi.spyOn(
      page2.doc.defaultView!.MutationObserver.prototype,
      "disconnect",
    );
    page2.fire('input[name="secret_only"]', "focusin");
    page2.pagehide();
    expect(disconnectSpy2).toHaveBeenCalledTimes(1);
  });

  it("tracks fields on both forms when an input is rebound from form A to form B", async () => {
    const external = visit(
      ["pageview", "spa", "formField"],
      '<form id="a"><input name="a_only"></form><form id="b"><input name="b_only"></form><input name="ext" form="a">',
    );
    const ext = external.doc.querySelector('input[name="ext"]')!;
    external.fire(ext, "input");
    ext.setAttribute("form", "b");
    external.fire(ext, "input");
    external.fire("#a", "submit");
    external.fire("#b", "submit");
    expect(
      (await external.named("#form_field", true)).map((p) => [
        p.form,
        p.field,
        p.changed,
      ]),
    ).toEqual([
      ["a", "ext", true],
      ["b", "ext", true],
    ]);

    const moved = visit(
      ["pageview", "spa", "formField"],
      '<form id="a"><input name="shared"></form><form id="b"></form>',
    );
    const shared = moved.doc.querySelector("input")!;
    moved.fire(shared, "input");
    moved.doc.querySelector("#b")!.appendChild(shared);
    moved.fire(shared, "input");
    moved.fire("#a", "submit");
    moved.fire("#b", "submit");
    expect(
      (await moved.named("#form_field", true)).map((p) => [
        p.form,
        p.field,
        p.changed,
      ]),
    ).toEqual([
      ["a", "shared", true],
      ["b", "shared", true],
    ]);
  });

  it("records the new field name when the same control is renamed within the same form", async () => {
    const page = fill('<input name="first">');
    const input = page.doc.querySelector("input")!;
    page.fire(input, "input");
    input.name = "second";
    page.fire(input, "input");
    page.fire("form", "submit");
    expect(
      (await page.named("#form_field")).map((p) => [p.field, p.changed]),
    ).toEqual([
      ["first", true],
      ["second", true],
    ]);
  });

  it("settles pending SPA routes within the 300ms debounce when typing in reused controls", async () => {
    const page = visit(
      ["pageview", "spa", "formInteraction", "formField"],
      '<form id="signup"><input name="company"><select name="size"><option>1</option></select></form>',
    );
    const input = page.doc.querySelector("input")!;
    const select = page.doc.querySelector("select")!;

    // Visit 1 (/start): type in company.
    page.fire(input, "input");
    page.wait(100);

    // Pending SPA route to /step-2: type in the SAME reused control within 300ms.
    page.win.history.pushState({}, "", "/step-2");
    page.wait(100);
    page.fire(input, "input");

    // Pending SPA route to /step-3: switch to a second control on the SAME reused form within 300ms.
    page.win.history.pushState({}, "", "/step-3");
    page.wait(100);
    page.fire(select, "change");

    page.pagehide();

    const records = await page.records();
    const views = records.filter((r) => r.kind === "pageview");
    expect(views.map((v) => v.context.pathname)).toEqual([
      "/start",
      "/step-2",
      "/step-3",
    ]);

    const starts = records.filter((r) => r.name === "#form_start");
    expect(starts.map((r) => [r.context.pathname, r.identity.visitId])).toEqual(
      views.map((v) => [v.context.pathname, v.visitId]),
    );

    const fields = records.filter((r) => r.name === "#form_field");
    expect(
      fields.map((r) => [
        r.context.pathname,
        r.identity.visitId,
        r.properties.field,
        r.properties.changed,
      ]),
    ).toEqual([
      ["/start", views[0].visitId, "company", true],
      ["/step-2", views[1].visitId, "company", true],
      ["/step-3", views[2].visitId, "size", true],
    ]);

    const submits = records.filter((r) => r.name === "#form_submit");
    expect(
      submits.map((r) => [
        r.context.pathname,
        r.properties.outcome,
        r.properties.lastField,
      ]),
    ).toEqual([
      ["/start", "abandon", "company"],
      ["/step-2", "abandon", "company"],
      ["/step-3", "abandon", "size"],
    ]);
  });

  it("caches rejected email, tel, excluded, password, and non-form inputs and respects dynamic mutations", async () => {
    const page = visit(
      ["pageview", "spa", "formField"],
      [
        '<form id="f">',
        '<input type="email" name="contact">',
        '<input type="tel" name="phone">',
        '<input name="skipped">',
        '<input name="hidden_priv" data-insightflare-private>',
        '<input type="password" name="pw">',
        "</form>",
        '<input id="loose" name="standalone">',
      ].join(""),
      { config: { formField: { excludeFields: ["skipped"] } } },
    );
    const email = page.doc.querySelector(
      'input[name="contact"]',
    ) as HTMLInputElement;
    const tel = page.doc.querySelector(
      'input[name="phone"]',
    ) as HTMLInputElement;
    const skipped = page.doc.querySelector(
      'input[name="skipped"]',
    ) as HTMLInputElement;
    const priv = page.doc.querySelector(
      'input[name="hidden_priv"]',
    ) as HTMLInputElement;
    const pw = page.doc.querySelector('input[name="pw"]') as HTMLInputElement;
    const loose = page.doc.querySelector("#loose") as HTMLInputElement;

    const cached = [email, tel, skipped, pw, loose];
    for (const el of [...cached, priv]) page.fire(el, "input");

    const closestSpy = vi.spyOn(page.win.Element.prototype, "closest");
    const qsSpy = vi.spyOn(page.win.Element.prototype, "querySelector");
    const qsaSpy = vi.spyOn(page.win.Element.prototype, "querySelectorAll");
    const matchesSpy = vi.spyOn(page.win.Element.prototype, "matches");
    for (let i = 0; i < 20; i++) {
      for (const el of cached) page.fire(el, "input");
    }
    expect(closestSpy).not.toHaveBeenCalled();
    expect(qsSpy).not.toHaveBeenCalled();
    expect(qsaSpy).not.toHaveBeenCalled();
    expect(matchesSpy).not.toHaveBeenCalled();
    closestSpy.mockRestore();
    qsSpy.mockRestore();
    qsaSpy.mockRestore();
    matchesSpy.mockRestore();

    // Mutating email -> text and removing data-insightflare-private invalidates cache and tracks.
    email.type = "text";
    page.fire(email, "input");
    priv.removeAttribute("data-insightflare-private");
    page.fire(priv, "input");

    // Mutating password -> text invalidates cache key but remains blocked by passwords WeakSet.
    pw.type = "text";
    page.fire(pw, "input");

    page.fire("form", "submit");
    expect((await page.named("#form_field")).map((p) => p.field)).toEqual([
      "contact",
      "hidden_priv",
    ]);
  });

  it("revalidates mutable sensitive descriptions (placeholder, aria-label, autocomplete, external label) in both directions", async () => {
    // Direction 1: initially sensitive -> rejected on first input -> mutated to safe -> resumes tracking.
    const toSafe = visit(
      ["pageview", "spa", "formField"],
      [
        '<label id="ext-safe-lbl" for="ext-safe-in">Credit card number</label>',
        '<form id="to-safe">',
        '<input name="by_placeholder" placeholder="Credit card number">',
        '<input name="by_aria" aria-label="Credit card number">',
        '<input name="by_auto" autocomplete="cc-number">',
        '<input id="ext-safe-in" name="by_label">',
        '<input name="by_refocus" placeholder="Credit card number">',
        "</form>",
      ].join(""),
    );
    const sPlaceholder = toSafe.doc.querySelector(
      'input[name="by_placeholder"]',
    ) as HTMLInputElement;
    const sAria = toSafe.doc.querySelector(
      'input[name="by_aria"]',
    ) as HTMLInputElement;
    const sAuto = toSafe.doc.querySelector(
      'input[name="by_auto"]',
    ) as HTMLInputElement;
    const sLabel = toSafe.doc.querySelector("#ext-safe-in") as HTMLInputElement;
    const sRefocus = toSafe.doc.querySelector(
      'input[name="by_refocus"]',
    ) as HTMLInputElement;

    // Initial input is rejected for all five sensitive fields.
    for (const el of [sPlaceholder, sAria, sAuto, sLabel, sRefocus]) {
      toSafe.fire(el, "input");
    }

    // Mutate only the description attribute or external label text to a safe description.
    sPlaceholder.placeholder = "Project name";
    toSafe.fire(sPlaceholder, "input");

    sAria.setAttribute("aria-label", "Project name");
    toSafe.fire(sAria, "input");

    sAuto.setAttribute("autocomplete", "organization");
    toSafe.fire(sAuto, "input");

    toSafe.doc.querySelector("#ext-safe-lbl")!.textContent = "Project name";
    toSafe.fire(sLabel, "input");

    // Also verify refocusing after becoming safe records changed: true and hesitationMs.
    sRefocus.placeholder = "Project name";
    toSafe.fire(sRefocus, "focusin");
    toSafe.wait(40);
    toSafe.fire(sRefocus, "input");

    toSafe.fire("#to-safe", "submit");
    const safeRecords = await toSafe.named("#form_field", true);
    expect(safeRecords.map((p) => [p.field, p.changed])).toEqual([
      ["by_placeholder", true],
      ["by_aria", true],
      ["by_auto", true],
      ["ext-safe-in", true],
      ["by_refocus", true],
    ]);
    expect(safeRecords[4].hesitationMs).toBe(40);

    // Direction 2: initially safe -> mutated to sensitive before first input -> blocked.
    const toSensitive = visit(
      ["pageview", "spa", "formField"],
      [
        '<label id="ext-sens-lbl" for="ext-sens-in">Project name</label>',
        '<form id="to-sensitive">',
        '<input name="by_placeholder" placeholder="Project name">',
        '<input name="by_aria" aria-label="Project name">',
        '<input name="by_auto" autocomplete="organization">',
        '<input id="ext-sens-in" name="by_label">',
        '<input name="focused_then_sensitive" placeholder="Project name">',
        "</form>",
      ].join(""),
    );
    const pPlaceholder = toSensitive.doc.querySelector(
      'input[name="by_placeholder"]',
    ) as HTMLInputElement;
    const pAria = toSensitive.doc.querySelector(
      'input[name="by_aria"]',
    ) as HTMLInputElement;
    const pAuto = toSensitive.doc.querySelector(
      'input[name="by_auto"]',
    ) as HTMLInputElement;
    const pLabel = toSensitive.doc.querySelector(
      "#ext-sens-in",
    ) as HTMLInputElement;
    const pFocused = toSensitive.doc.querySelector(
      'input[name="focused_then_sensitive"]',
    ) as HTMLInputElement;

    // Focus one field while safe, then mutate all descriptions to sensitive before first input.
    toSensitive.fire(pFocused, "focusin");

    pPlaceholder.placeholder = "Credit card number";
    pAria.setAttribute("aria-label", "Credit card number");
    pAuto.setAttribute("autocomplete", "cc-number");
    toSensitive.doc.querySelector("#ext-sens-lbl")!.textContent =
      "Credit card number";
    pFocused.placeholder = "Credit card number";

    for (const el of [pPlaceholder, pAria, pAuto, pLabel, pFocused]) {
      toSensitive.fire(el, "input");
    }

    toSensitive.fire("#to-sensitive", "submit");
    expect(
      (await toSensitive.named("#form_field", true)).map((p) => [
        p.field,
        p.changed,
      ]),
    ).toEqual([["focused_then_sensitive", false]]);
  });

  it("revalidates ancestor privacy, ancestor search, and sibling search changes during the same visit while preserving privacy when exclusions are added", async () => {
    const page = visit(
      ["pageview", "spa", "formInteraction", "formField"],
      [
        '<div id="priv-wrap" data-insightflare-private><form id="priv-form"><input name="company"><input name="extra"></form></div>',
        '<div id="search-wrap" role="search"><form id="search-form"><input name="company"><input name="extra"></form></div>',
        '<form id="sibling-form"><input id="sib" type="search" name="q"><input name="company"><input name="extra"></form>',
        '<div id="add-priv-wrap"><form id="add-priv-form"><input type="email" name="mail"></form></div>',
      ].join(""),
    );

    const privField = page.doc.querySelector(
      '#priv-form input[name="company"]',
    ) as HTMLInputElement;
    const privExtra = page.doc.querySelector(
      '#priv-form input[name="extra"]',
    ) as HTMLInputElement;
    const searchField = page.doc.querySelector(
      '#search-form input[name="company"]',
    ) as HTMLInputElement;
    const searchExtra = page.doc.querySelector(
      '#search-form input[name="extra"]',
    ) as HTMLInputElement;
    const sibField = page.doc.querySelector(
      '#sibling-form input[name="company"]',
    ) as HTMLInputElement;
    const sibExtra = page.doc.querySelector(
      '#sibling-form input[name="extra"]',
    ) as HTMLInputElement;
    const sibSearch = page.doc.querySelector("#sib") as HTMLInputElement;
    const addPrivMail = page.doc.querySelector(
      '#add-priv-form input[name="mail"]',
    ) as HTMLInputElement;

    // Initially rejected by ancestor privacy, ancestor role=search, and sibling type=search.
    page.fire(privField, "input");
    page.fire(searchField, "input");
    page.fire(sibField, "input");
    expect(await page.named("#form_start", true)).toEqual([]);

    // Remove each DOM condition during the same visit and retype the exact same field.
    page.doc
      .querySelector("#priv-wrap")!
      .removeAttribute("data-insightflare-private");
    page.fire(privField, "input");

    page.doc.querySelector("#search-wrap")!.removeAttribute("role");
    page.fire(searchField, "input");

    sibSearch.type = "text";
    page.fire(sibField, "input");

    // Re-add exclusions and verify privacy is preserved on subsequent fields and mutated cached inputs.
    page.doc
      .querySelector("#priv-wrap")!
      .setAttribute("data-insightflare-private", "");
    page.fire(privExtra, "input");

    page.doc.querySelector("#search-wrap")!.setAttribute("role", "search");
    page.fire(searchExtra, "input");

    sibSearch.type = "search";
    page.fire(sibExtra, "input");

    // Cached email rejection must still honor newly added ancestor privacy after type -> text.
    page.fire(addPrivMail, "input");
    page.doc
      .querySelector("#add-priv-wrap")!
      .setAttribute("data-insightflare-private", "");
    addPrivMail.type = "text";
    page.fire(addPrivMail, "input");

    page.pagehide();

    expect((await page.named("#form_start", true)).map((p) => p.form)).toEqual([
      "priv-form",
      "search-form",
      "sibling-form",
      "add-priv-form",
    ]);
    expect(
      (await page.named("#form_submit", true))
        .filter((p) => p.form !== "add-priv-form")
        .map((p) => [p.form, p.lastField]),
    ).toEqual([
      ["priv-form", "company"],
      ["search-form", "company"],
      ["sibling-form", "company"],
    ]);
    expect(
      (await page.named("#form_field", true)).map((p) => [
        p.form,
        p.field,
        p.changed,
      ]),
    ).toEqual([
      ["priv-form", "company", true],
      ["search-form", "company", true],
      ["sibling-form", "company", true],
    ]);
  });

  it("invalidates input caches when pruning a detached form so reattaching and retyping records a new start and changed field", async () => {
    const page = visit(
      ["pageview", "spa", "formInteraction", "formField"],
      [
        '<form id="form-a"><input name="company"></form>',
        '<form id="form-b"><input name="other"></form>',
        '<form id="form-c"><input name="keep"></form>',
      ].join(""),
    );
    const formA = page.doc.querySelector("#form-a") as HTMLFormElement;
    const inputA = formA.querySelector("input") as HTMLInputElement;
    const inputB = page.doc.querySelector(
      '#form-b input[name="other"]',
    ) as HTMLInputElement;
    const inputC = page.doc.querySelector(
      '#form-c input[name="keep"]',
    ) as HTMLInputElement;

    // Start connected form C so we verify pruning A does not corrupt unrelated forms.
    page.fire(inputC, "focusin");
    page.fire(inputC, "input");

    // Type in form A, detach A, then focus form B (pruning A with empty takeRecords).
    page.fire(inputA, "focusin");
    page.fire(inputA, "input");
    formA.remove();
    page.fire(inputB, "focusin");

    // Reattach original form A and type the exact same field directly (without refocusing).
    page.doc.body.appendChild(formA);
    page.fire(inputA, "input");
    page.fire(formA, "submit");

    // Repeat with refocus before typing to verify hesitationMs is also recorded on reattached form.
    formA.remove();
    page.fire(inputB, "focusin");
    page.doc.body.appendChild(formA);
    page.fire(inputA, "focusin");
    page.wait(50);
    page.fire(inputA, "input");
    page.fire(formA, "submit");

    // Connected form C should still flush cleanly once on submit.
    page.fire("#form-c", "submit");

    const startsA = (await page.named("#form_start", true)).filter(
      (p) => p.form === "form-a",
    );
    expect(startsA).toHaveLength(3);

    const fieldsA = (await page.named("#form_field", true)).filter(
      (p) => p.form === "form-a",
    );
    expect(fieldsA.map((p) => [p.field, p.changed])).toEqual([
      ["company", true],
      ["company", true],
      ["company", true],
    ]);
    expect(fieldsA[2].hesitationMs).toBe(50);

    const startsC = (await page.named("#form_start", true)).filter(
      (p) => p.form === "form-c",
    );
    expect(startsC).toHaveLength(1);
    const fieldsC = (await page.named("#form_field", true)).filter(
      (p) => p.form === "form-c",
    );
    expect(fieldsC.map((p) => [p.field, p.changed])).toEqual([["keep", true]]);
  });

  it("prunes detached modal forms and excluded-only observers without disturbing an active connected form", async () => {
    const page = visit(
      ["pageview", "spa", "formField"],
      '<form id="main"><input name="company"></form>',
    );
    const mainInput = page.doc.querySelector(
      '#main input[name="company"]',
    ) as HTMLInputElement;
    page.fire(mainInput, "focusin");
    page.wait(100);

    const disconnectSpy = vi.spyOn(
      page.doc.defaultView!.MutationObserver.prototype,
      "disconnect",
    );

    // Mount and remove 50 modal forms (mixing tracked and password-only forms).
    for (let i = 0; i < 50; i++) {
      const form = page.doc.createElement("form");
      form.id = `modal-${i}`;
      const input = page.doc.createElement("input");
      if (i % 2 === 0) {
        input.name = "modal_field";
        form.appendChild(input);
        page.doc.body.appendChild(form);
        page.fire(input, "input");
      } else {
        input.type = "password";
        input.name = "secret";
        form.appendChild(input);
        page.doc.body.appendChild(form);
        page.fire(input, "focusin");
      }
      form.remove();
    }
    expect(disconnectSpy.mock.calls.length).toBeGreaterThanOrEqual(49);

    // Connected form remains intact and flushes cleanly on submit.
    page.fire(mainInput, "focusin");
    page.wait(200);
    page.fire("#main", "submit");
    const mainRecords = (await page.named("#form_field", true)).filter(
      (p) => p.form === "main",
    );
    expect(mainRecords).toEqual([
      {
        form: "main",
        field: "company",
        type: "text",
        changed: false,
        focusMs: 300,
        refocusCount: 1,
      },
    ]);
  });
});

describe("choosing files", () => {
  const files = (...list: [type: string, size: number][]) =>
    list.map(([type, size]) => ({
      type,
      size,
      get name() {
        throw Error("read a file name");
      },
    }));

  it("describes the files without their names", async () => {
    const page = visit(
      ["fileSelection"],
      '<form id="profile"><input type="file" name="avatar"></form><input type="file"><div id="zone" data-insightflare-private><input type="file"></div>',
    );
    const choose = (input: Element, list: object[], isTrusted = true) => {
      Object.defineProperty(input, "files", {
        configurable: true,
        value: list,
      });
      page.fire(input, "change", { isTrusted });
    };
    const [avatar, loose, secret] = page.doc.querySelectorAll(
      "input",
    ) as unknown as Element[];
    choose(avatar, files(["image/png", 2e6]));
    choose(avatar, files(["image/png", 1], ["application/pdf", 1]));
    choose(loose, files(["application/zip", 2e8]));
    choose(loose, files(["", 5e5]));
    choose(loose, []);
    choose(loose, files(["", 1]), false);
    choose(secret, files(["", 1]));
    expect(await page.named("#file_select", true)).toEqual([
      {
        form: "profile",
        field: "avatar",
        category: "image",
        count: 1,
        size: "1mb_10mb",
      },
      {
        form: "profile",
        field: "avatar",
        category: "mixed",
        count: 2,
        size: "under_100kb",
      },
      { category: "archive", count: 1, size: "over_100mb" },
      { category: "other", count: 1, size: "100kb_1mb" },
    ]);
  });

  it("leaves out the size, and takes files dropped on an element", async () => {
    const page = visit(["fileSelection"], '<div id="zone"><b>Drop</b></div>', {
      config: { fileSelection: { recordSize: false } },
    });
    const zone = page.doc.querySelector("#zone");
    const results: boolean[] = [];
    zone!.addEventListener("drop", (event) =>
      results.push(page.api().reportFileDrop(zone, event)),
    );
    const dataTransfer = { files: files(["video/mp4", 5]) };
    page.fire("b", "drop", { dataTransfer });
    page.fire("b", "drop", { dataTransfer, isTrusted: false });
    page.fire("b", "drop", { dataTransfer: { files: [] } });
    expect(results).toEqual([true, false, false]);
    expect(await page.named("#file_select")).toEqual([
      { field: "zone", category: "video", count: 1 },
    ]);
  });
});
