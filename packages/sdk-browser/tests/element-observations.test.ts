import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { assembleTracker, trackerModules } from "../src/assemble";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";
import { BASE_CONFIG, load } from "./harness";

const markers = [
  { key: "pricing_pro", group: "pricing", selector: ".pro" },
  { key: "enroll" },
];
const click = { markers };
const impression = {
  markers,
  threshold: 50,
  minVisibleMs: 100,
  maxObserved: 2,
};
const config = { elementClick: click, elementImpression: impression };
const pause = (n: number) => new Promise((r) => setTimeout(r, n));
describe("explicit element observations", () => {
  it("selects only the requested fragments and omits unneeded marker configuration", () => {
    expect(trackerModules([])).not.toContain("elementMarkers");
    expect(
      trackerModules(["elementClick", "elementImpression"]).filter(
        (x) => x === "elementMarkers",
      ),
    ).toHaveLength(1);
    expect(trackerModules(["elementImpression"])).not.toContain("elementClick");
    expect(
      assembleTracker(TRACKER_FRAGMENTS, [], { ...BASE_CONFIG, ...config }),
    ).not.toContain("pricing_pro");
  });

  it("counts one nearest approved activation, and never reads arbitrary values or handles disabled regions", async () => {
    const t = load(["elementClick"], {
      config,
      url: "https://example.com/private-person?email=secret#token",
    });
    try {
      t.doc.body.innerHTML =
        '<div data-insightflare-click="enroll"><button class="pro" id="button"><span id="child">PRIVATE EMAIL</span></button></div>';
      const activate = (id: string, detail: number, trusted = true) => {
        const e = new t.win.MouseEvent("click", { bubbles: true, detail });
        if (trusted) Object.defineProperty(e, "isTrusted", { value: true });
        t.doc.getElementById(id)!.dispatchEvent(e);
      };
      activate("child", 1);
      activate("child", 0);
      activate("child", 1, false);
      t.doc.body.setAttribute("data-insightflare-ignore", "");
      activate("child", 1);
      t.doc.body.removeAttribute("data-insightflare-ignore");
      t.api().setMode("pending");
      activate("child", 1);
      const r = await t.records();
      expect(r.map((x) => x.properties)).toEqual(
        ["pointer", "keyboard"].map((method) => ({
          elementKey: "pricing_pro",
          group: "pricing",
          elementType: "button",
          method,
        })),
      );
      expect(r[0].context).toEqual({
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      });
      expect(JSON.stringify(r)).not.toMatch(
        /PRIVATE EMAIL|private-person|email=|#token|class=/,
      );
    } finally {
      t.win.close();
    }
  });

  it.each([false, true])(
    "queues captured clicks across navigation without ignoring live opt-out (%s)",
    async (revoked) => {
      const options = { disable: [] as string[] };
      const t = load(["elementClick", "queue"], { config, options });
      try {
        t.doc.body.innerHTML =
          '<button data-insightflare-click="enroll">Enroll</button>';
        const event = new t.win.MouseEvent("click", { bubbles: true });
        Object.defineProperty(event, "isTrusted", { value: true });
        t.doc.querySelector("button")!.dispatchEvent(event);
        expect(t.sent).toHaveLength(0);
        t.doc.body.replaceChildren();
        t.win.history.pushState(null, "", "/finished");
        if (revoked) options.disable = ["elementClick"];
        t.api().track("ordinary");
        t.api().flush();
        expect((await t.records()).map((r) => r.name)).toEqual(
          revoked ? ["ordinary"] : ["#element_click", "ordinary"],
        );
        expect(t.sent[0].init?.referrerPolicy).toBe("no-referrer");
      } finally {
        t.win.close();
      }
    },
  );

  it("observes explicitly dynamic regions without multiplying the per-view budget or reporting a removed target", async () => {
    let latest:
      { emit: (el: Element) => void; seen: () => Element[] } | undefined;
    const t = load(["elementImpression"], {
      config,
      before(win) {
        win.document.body.innerHTML =
          '<div data-insightflare-impression-root><span data-insightflare-impression="pricing_pro"></span></div>';
        class Observer {
          els = new Set<Element>();
          constructor(cb: (v: unknown[]) => void) {
            latest = {
              seen: () => [...this.els],
              emit: (target) =>
                cb([{ target, intersectionRatio: 1, isIntersecting: true }]),
            };
          }
          observe(e: Element) {
            this.els.add(e);
          }
          unobserve(e: Element) {
            this.els.delete(e);
          }
          disconnect() {
            this.els.clear();
          }
          takeRecords() {
            return [];
          }
        }
        Object.defineProperty(win, "IntersectionObserver", {
          configurable: true,
          value: Observer,
        });
      },
    });
    try {
      await t.settle();
      const root = t.doc.querySelector("[data-insightflare-impression-root]")!,
        first = root.firstElementChild!;
      latest!.emit(first as unknown as Element);
      first.remove();
      root.innerHTML =
        '<b data-insightflare-impression="enroll">do not send me</b><i data-insightflare-impression="pricing_pro"></i>';
      await pause(30);
      expect(latest!.seen()).toHaveLength(1);
      const second = latest!.seen()[0];
      latest!.emit(second);
      await pause(125);
      expect((await t.records()).map((r) => r.properties.elementKey)).toEqual([
        "enroll",
      ]);
      t.win.history.pushState({}, "", "/next");
      t.api().page();
      await t.settle();
      expect(latest!.seen()).toHaveLength(2);
      latest!.emit(latest!.seen()[0]);
      await pause(125);
      expect(
        (await t.records()).filter((r) => r.name === "#element_impression"),
      ).toHaveLength(2);
    } finally {
      t.win.close();
    }
  });

  it("requires uninterrupted area and time, deduplicates key/view and revokes old timers", async () => {
    let latest:
      { emit: (ratio: number) => void; count: () => number } | undefined;
    const t = load(["elementImpression"], {
      config,
      before(win) {
        win.document.body.innerHTML =
          '<span data-insightflare-impression="pricing_pro"></span><span data-insightflare-impression="pricing_pro"></span><span data-insightflare-impression="enroll"></span>';
        class Observer {
          els = new Set<Element>();
          constructor(private receive: (v: unknown[]) => void) {
            latest = {
              count: () => this.els.size,
              emit: (ratio) =>
                this.receive(
                  Array.from(this.els, (target) => ({
                    target,
                    intersectionRatio: ratio,
                    isIntersecting: ratio > 0,
                  })),
                ),
            };
          }
          observe(el: Element) {
            this.els.add(el);
          }
          unobserve(el: Element) {
            this.els.delete(el);
          }
          disconnect() {
            this.els.clear();
          }
          takeRecords() {
            return [];
          }
        }
        Object.defineProperty(win, "IntersectionObserver", {
          configurable: true,
          value: Observer,
        });
      },
    });
    try {
      await t.settle();
      expect(latest!.count()).toBe(2);
      latest!.emit(0.74);
      latest!.emit(0.49);
      await pause(115);
      expect(await t.records()).toHaveLength(0);
      latest!.emit(0.8);
      t.hide();
      await pause(115);
      expect(await t.records()).toHaveLength(0);
      t.show();
      latest!.emit(0.74);
      await pause(130);
      expect((await t.records()).map((r) => r.properties)).toEqual([
        {
          elementKey: "pricing_pro",
          group: "pricing",
          visibleRatio: 74,
          threshold: 50,
          minVisibleMs: 100,
        },
      ]);
      t.api().page();
      await t.settle();
      latest!.emit(0.75);
      t.api().setMode("disabled");
      await pause(120);
      expect(
        (await t.records()).filter((r) => r.name === "#element_impression"),
      ).toHaveLength(1);
    } finally {
      t.win.close();
    }
  });

  it("keeps running impression timers without re-observing on unrelated class and id churn", async () => {
    let latest:
      | {
          emit: (el: Element) => void;
          observeCalls: number;
          unobserveCalls: number;
        }
      | undefined;
    const t = load(["elementImpression"], {
      config,
      before(win) {
        win.document.body.innerHTML =
          '<span id="hero" class="pro" data-insightflare-impression="pricing_pro"></span>';
        class Observer {
          els = new Set<Element>();
          constructor(cb: (v: unknown[]) => void) {
            latest = {
              observeCalls: 0,
              unobserveCalls: 0,
              emit: (target) =>
                cb([{ target, intersectionRatio: 1, isIntersecting: true }]),
            };
          }
          observe(e: Element) {
            latest!.observeCalls++;
            this.els.add(e);
          }
          unobserve(e: Element) {
            latest!.unobserveCalls++;
            this.els.delete(e);
          }
          disconnect() {
            this.els.clear();
          }
          takeRecords() {
            return [];
          }
        }
        Object.defineProperty(win, "IntersectionObserver", {
          configurable: true,
          value: Observer,
        });
      },
    });
    try {
      await t.settle();
      const el = t.doc.getElementById("hero")!;
      expect(latest!.observeCalls).toBe(1);
      expect(latest!.unobserveCalls).toBe(0);

      latest!.emit(el as unknown as Element);
      await pause(45);
      el.classList.add("hovered", "active");
      el.id = "hero-active";
      el.classList.remove("hovered");
      await t.settle();

      expect(latest!.observeCalls).toBe(1);
      expect(latest!.unobserveCalls).toBe(0);

      await pause(80);
      expect((await t.records()).map((r) => r.properties.elementKey)).toEqual([
        "pricing_pro",
      ]);
      expect(latest!.unobserveCalls).toBe(1);
    } finally {
      t.win.close();
    }
  });

  it("unwatches on exclusion toggles and marker key changes, then re-watches without duplicating budget", async () => {
    let latest:
      | {
          emit: (el: Element) => void;
          seen: () => Element[];
        }
      | undefined;
    const t = load(["elementImpression"], {
      config,
      before(win) {
        win.document.body.innerHTML =
          '<span id="target" data-insightflare-impression="pricing_pro"></span>';
        class Observer {
          els = new Set<Element>();
          constructor(cb: (v: unknown[]) => void) {
            latest = {
              seen: () => [...this.els],
              emit: (target) =>
                cb([{ target, intersectionRatio: 1, isIntersecting: true }]),
            };
          }
          observe(e: Element) {
            this.els.add(e);
          }
          unobserve(e: Element) {
            this.els.delete(e);
          }
          disconnect() {
            this.els.clear();
          }
          takeRecords() {
            return [];
          }
        }
        Object.defineProperty(win, "IntersectionObserver", {
          configurable: true,
          value: Observer,
        });
      },
    });
    try {
      await t.settle();
      const el = t.doc.getElementById("target")!;
      expect(latest!.seen()).toHaveLength(1);

      // Adding an exclusion attribute cancels the running timer and unwatches.
      latest!.emit(el as unknown as Element);
      el.setAttribute("data-insightflare-ignore", "");
      await t.settle();
      expect(latest!.seen()).toHaveLength(0);
      await pause(120);
      expect(await t.records()).toHaveLength(0);

      // Removing the exclusion attribute re-watches the element.
      el.removeAttribute("data-insightflare-ignore");
      await t.settle();
      expect(latest!.seen()).toHaveLength(1);

      // Changing the marker key cancels the previous timer and re-observes under the new key.
      latest!.emit(el as unknown as Element);
      el.setAttribute("data-insightflare-impression", "enroll");
      await t.settle();
      expect(latest!.seen()).toHaveLength(1);
      await pause(120);
      expect(await t.records()).toHaveLength(0);

      // Emitting visibility after the key change reports the new key.
      latest!.emit(el as unknown as Element);
      await pause(125);
      expect((await t.records()).map((r) => r.properties.elementKey)).toEqual([
        "enroll",
      ]);
    } finally {
      t.win.close();
    }
  });

  it("unwatches nested DOM removals, respects maxObserved on replacement, and preserves reparented elements", async () => {
    let latest:
      | {
          emit: (el: Element) => void;
          seen: () => Element[];
        }
      | undefined;
    const t = load(["elementImpression"], {
      config: {
        elementImpression: {
          markers: [
            { key: "pricing_pro", group: "pricing", selector: ".pro" },
            { key: "enroll" },
            { key: "extra" },
          ],
          threshold: 50,
          minVisibleMs: 100,
          maxObserved: 2,
        },
      },
      before(win) {
        win.document.body.innerHTML =
          '<div data-insightflare-impression-root><div id="wrap"><span id="nested" data-insightflare-impression="pricing_pro"></span></div><div id="box1"></div><div id="box2"></div></div>';
        class Observer {
          els = new Set<Element>();
          constructor(cb: (v: unknown[]) => void) {
            latest = {
              seen: () => [...this.els],
              emit: (target) =>
                cb([{ target, intersectionRatio: 1, isIntersecting: true }]),
            };
          }
          observe(e: Element) {
            this.els.add(e);
          }
          unobserve(e: Element) {
            this.els.delete(e);
          }
          disconnect() {
            this.els.clear();
          }
          takeRecords() {
            return [];
          }
        }
        Object.defineProperty(win, "IntersectionObserver", {
          configurable: true,
          value: Observer,
        });
      },
    });
    try {
      await t.settle();
      const root = t.doc.querySelector("[data-insightflare-impression-root]")!;
      const wrap = t.doc.getElementById("wrap")!;
      const nested = t.doc.getElementById("nested")!;
      const box1 = t.doc.getElementById("box1")!;
      const box2 = t.doc.getElementById("box2")!;

      // Start timer on nested element, then remove its ancestor and add two replacements in one batch.
      latest!.emit(nested as unknown as Element);
      wrap.remove();
      const firstReplacement = t.doc.createElement("span");
      firstReplacement.setAttribute("data-insightflare-impression", "enroll");
      const secondReplacement = t.doc.createElement("span");
      secondReplacement.setAttribute("data-insightflare-impression", "extra");
      box1.appendChild(firstReplacement);
      root.appendChild(secondReplacement);
      await t.settle();

      // Nested element was unwatched; only one replacement fits within maxObserved = 2.
      expect(latest!.seen()).toEqual([firstReplacement as unknown as Element]);

      // Start timer on firstReplacement, then reparent it into box2 in the same document.
      latest!.emit(firstReplacement as unknown as Element);
      await pause(45);
      box2.appendChild(firstReplacement);
      await t.settle();
      expect(latest!.seen()).toEqual([firstReplacement as unknown as Element]);

      // Only the reparented replacement emits; the removed nested element never emits.
      await pause(80);
      expect((await t.records()).map((r) => r.properties.elementKey)).toEqual([
        "enroll",
      ]);
    } finally {
      t.win.close();
    }
  });

  it.each([
    "data-insightflare-private",
    "data-insightflare-ignore",
    "data-insightflare-mask",
  ])(
    "re-evaluates public -> %s -> public on-screen reparenting without private exposure while preserving plain moves",
    async (privacyAttr) => {
      let latest:
        | {
            seen: () => Element[];
            observeCalls: number;
            unobserveCalls: number;
          }
        | undefined;
      const t = load(["elementImpression"], {
        config: {
          elementImpression: {
            markers,
            threshold: 50,
            minVisibleMs: 100,
            maxObserved: 2,
          },
        },
        before(win) {
          win.document.body.innerHTML = `<div data-insightflare-impression-root><div id="pub1"><span id="card" data-insightflare-impression="pricing_pro"></span><span id="plain" data-insightflare-impression="enroll"></span></div><div id="pub2"></div><div id="priv" ${privacyAttr}></div></div>`;
          class OnScreenObserver {
            els = new Set<Element>();
            constructor(private cb: (v: unknown[]) => void) {
              latest = {
                seen: () => [...this.els],
                observeCalls: 0,
                unobserveCalls: 0,
              };
            }
            observe(e: Element) {
              latest!.observeCalls++;
              this.els.add(e);
              // Simulate a browser IntersectionObserver reporting an on-screen element upon observe().
              queueMicrotask(() => {
                if (this.els.has(e))
                  this.cb([
                    { target: e, intersectionRatio: 1, isIntersecting: true },
                  ]);
              });
            }
            unobserve(e: Element) {
              latest!.unobserveCalls++;
              this.els.delete(e);
            }
            disconnect() {
              this.els.clear();
            }
            takeRecords() {
              return [];
            }
          }
          Object.defineProperty(win, "IntersectionObserver", {
            configurable: true,
            value: OnScreenObserver,
          });
        },
      });
      try {
        await t.settle();
        const card = t.doc.getElementById("card")!;
        const plain = t.doc.getElementById("plain")!;
        const pub2 = t.doc.getElementById("pub2")!;
        const priv = t.doc.getElementById("priv")!;
        expect(latest!.observeCalls).toBe(2);
        expect(latest!.unobserveCalls).toBe(0);

        // Move `plain` between two public containers (no-op reparent optimization)
        // and move `card` into the private/ignored/masked ancestor while both timers run.
        await pause(45);
        pub2.appendChild(plain);
        priv.appendChild(card);
        await t.settle();

        // `plain` stays watched without unobserve/re-observe; `card` is unwatched immediately.
        expect(latest!.observeCalls).toBe(2);
        expect(latest!.unobserveCalls).toBe(1);
        expect(latest!.seen()).toEqual([plain as unknown as Element]);

        // After minVisibleMs elapses, `plain` emits once and `card` never emits while private.
        await pause(120);
        expect((await t.records()).map((r) => r.properties.elementKey)).toEqual(
          ["enroll"],
        );
        expect(latest!.unobserveCalls).toBe(2);

        // Move `card` back to a public container without changing its attributes.
        // Because it was unwatched on privacy entry, re-adding calls observe() and re-arms exposure.
        pub2.appendChild(card);
        await t.settle();
        expect(latest!.observeCalls).toBe(3);
        expect(latest!.seen()).toEqual([card as unknown as Element]);

        await pause(125);
        expect((await t.records()).map((r) => r.properties.elementKey)).toEqual(
          ["enroll", "pricing_pro"],
        );
      } finally {
        t.win.close();
      }
    },
  );

  it("clears excluded fired timers so subsequent public exposure can re-arm", async () => {
    let latest:
      | {
          emit: (el: Element) => void;
          seen: () => Element[];
        }
      | undefined;
    const t = load(["elementImpression"], {
      config,
      before(win) {
        win.document.body.innerHTML =
          '<div id="ancestor"><span id="target" data-insightflare-impression="pricing_pro"></span></div>';
        class Observer {
          els = new Set<Element>();
          constructor(cb: (v: unknown[]) => void) {
            latest = {
              seen: () => [...this.els],
              emit: (target) =>
                cb([{ target, intersectionRatio: 1, isIntersecting: true }]),
            };
          }
          observe(e: Element) {
            this.els.add(e);
          }
          unobserve(e: Element) {
            this.els.delete(e);
          }
          disconnect() {
            this.els.clear();
          }
          takeRecords() {
            return [];
          }
        }
        Object.defineProperty(win, "IntersectionObserver", {
          configurable: true,
          value: Observer,
        });
      },
    });
    try {
      await t.settle();
      const ancestor = t.doc.getElementById("ancestor")!;
      const target = t.doc.getElementById("target")!;

      // Arm timer, then exclude via ancestor attribute (no childList or target attribute mutation).
      latest!.emit(target as unknown as Element);
      ancestor.setAttribute("data-insightflare-private", "");
      await pause(125);
      expect(await t.records()).toHaveLength(0);

      // Remove ancestor exclusion: the fired timer was cleared, so next intersection re-arms.
      ancestor.removeAttribute("data-insightflare-private");
      latest!.emit(target as unknown as Element);
      await pause(125);
      expect((await t.records()).map((r) => r.properties.elementKey)).toEqual([
        "pricing_pro",
      ]);
    } finally {
      t.win.close();
    }
  });

  it("unwatches connected elements reparented into another ownerDocument and re-watches if moved back", async () => {
    let latest:
      | {
          seen: () => Element[];
          observeCalls: number;
          unobserveCalls: number;
        }
      | undefined;
    const t = load(["elementImpression"], {
      config,
      before(win) {
        win.document.body.innerHTML =
          '<div data-insightflare-impression-root><div id="pub"><span id="card" data-insightflare-impression="pricing_pro"></span></div></div>';
        class OnScreenObserver {
          els = new Set<Element>();
          constructor(private cb: (v: unknown[]) => void) {
            latest = {
              seen: () => [...this.els],
              observeCalls: 0,
              unobserveCalls: 0,
            };
          }
          observe(e: Element) {
            latest!.observeCalls++;
            this.els.add(e);
            queueMicrotask(() => {
              if (this.els.has(e))
                this.cb([
                  { target: e, intersectionRatio: 1, isIntersecting: true },
                ]);
            });
          }
          unobserve(e: Element) {
            latest!.unobserveCalls++;
            this.els.delete(e);
          }
          disconnect() {
            this.els.clear();
          }
          takeRecords() {
            return [];
          }
        }
        Object.defineProperty(win, "IntersectionObserver", {
          configurable: true,
          value: OnScreenObserver,
        });
      },
    });
    const otherWin = new Window({ url: "https://example.com/other" });
    try {
      await t.settle();
      const pub = t.doc.getElementById("pub")!;
      const card = t.doc.getElementById("card")!;
      const otherDoc = otherWin.document;
      expect(latest!.observeCalls).toBe(1);
      expect(latest!.unobserveCalls).toBe(0);

      // Move card into another connected document: isConnected stays true, ownerDocument changes.
      await pause(45);
      otherDoc.body.appendChild(card as unknown as Node);
      expect(card.isConnected).toBe(true);
      expect(card.ownerDocument).toBe(otherDoc);
      await t.settle();

      expect(latest!.unobserveCalls).toBe(1);
      expect(latest!.seen()).toHaveLength(0);
      await pause(120);
      expect(await t.records()).toHaveLength(0);

      // Moving card back into the original document re-observes and emits the public impression.
      pub.appendChild(card);
      expect(card.ownerDocument).toBe(t.doc);
      await t.settle();
      expect(latest!.observeCalls).toBe(2);
      expect(latest!.seen()).toEqual([card as unknown as Element]);

      await pause(125);
      expect((await t.records()).map((r) => r.properties.elementKey)).toEqual([
        "pricing_pro",
      ]);
    } finally {
      otherWin.close();
      t.win.close();
    }
  });
});
