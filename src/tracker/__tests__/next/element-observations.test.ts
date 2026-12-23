import { describe, expect, it } from "vitest";
import { assembleTracker, trackerModules } from "../../next/assemble";
import { TRACKER_FRAGMENTS } from "../../next/fragments.generated";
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
});
