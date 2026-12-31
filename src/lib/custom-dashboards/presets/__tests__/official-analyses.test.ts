import { systemEventRegistry } from "@insightflare/sdk-core/registry";
import { describe, expect, it } from "vitest";

import {
  getOfficialAnalysis,
  instantiateLocalizedOfficialAnalysis,
  instantiateOfficialAnalysis,
  OFFICIAL_ANALYSES,
  officialAnalysisText,
} from "@/lib/custom-dashboards/presets/official-analyses";
import {
  eventMetric,
  eventShare,
  eventSummary,
  payload,
} from "@/lib/custom-dashboards/presets/official-analysis-recipes";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import { getMessages } from "@/lib/i18n/messages";

const siteId = "site-a";
const label = (id: string) => id;

describe("official analysis registry", () => {
  it.each(OFFICIAL_ANALYSES)(
    "$id compiles fixed layouts and independent copies",
    (analysis) => {
      const options = { id: analysis.id, siteId, label };
      const view = instantiateOfficialAnalysis(options);
      const copy = instantiateOfficialAnalysis({ ...options, copy: true });
      const anotherCopy = instantiateOfficialAnalysis({
        ...options,
        copy: true,
      });
      const fixedIds = view.cards.map((card) => card.id);
      const copyIds = copy.cards.map((card) => card.id);
      expect(getOfficialAnalysis(analysis.id)).toBe(analysis);
      expect(analysis.route).toBe("events/official/" + analysis.id);
      expect(view).toEqual(instantiateOfficialAnalysis(options));
      expect(view.cards.length).toBeGreaterThan(5);
      expect(copy.cards.map((card) => card.title)).toEqual(
        view.cards.map((card) => card.title),
      );
      expect(copyIds.some((id) => fixedIds.includes(id))).toBe(false);
      expect(
        copyIds.some((id) => anotherCopy.cards.some((card) => card.id === id)),
      ).toBe(false);
      expect(copy.layout.items.map((item) => item.cardId)).toEqual(copyIds);
      for (const card of [...view.cards, ...copy.cards]) {
        expect(card.queries.length).toBeGreaterThan(0);
        for (const query of card.queries) {
          expect(query.source).toEqual({ type: "site", siteId });
          if (query.kind !== "explore" || query.definition.source !== "event")
            throw new Error(
              "An official card must name its Event observations",
            );
          expect(query.definition.eventTargets?.length).toBeGreaterThan(0);
          for (const target of query.definition.eventTargets ?? []) {
            expect(typeof target).toBe("string");
            expect(analysis.eventKeys).toContain(target);
            const identity = parseEventKey(String(target));
            expect(identity).not.toBeNull();
            if (identity?.system) {
              const registered = systemEventRegistry.get(identity.name);
              expect(registered?.kind).toBe("observation");
              expect(
                registered?.browserProducers?.some((plugin) =>
                  analysis.plugins.some((candidate) => candidate === plugin),
                ),
              ).toBe(true);
            } else {
              expect(analysis.id).toBe("commerce");
            }
          }
        }
      }
    },
  );

  it.each(["en", "ja", "zh", "zh-tw"] as const)(
    "provides complete localized labels and definitions in %s",
    (locale) => {
      const messages = getMessages(locale);
      for (const { id, cards } of OFFICIAL_ANALYSES) {
        const config = instantiateLocalizedOfficialAnalysis(
          { id, siteId },
          messages,
        );
        expect(officialAnalysisText(messages, id).title.trim()).not.toBe("");
        expect(
          config.cards.map((card) => card.title.trim()).every(Boolean),
        ).toBe(true);
        expect(config.cards).toHaveLength(cards.length);
        for (const { visualization, description } of config.cards) {
          expect(description.trim()).not.toBe("");
          if (
            visualization.mode !== "preset" ||
            visualization.presetId !== "table"
          )
            continue;
          const boundColumns = Object.values(visualization.bindings).flat();
          expect(visualization.overrides).toHaveLength(boundColumns.length);
          for (const override of visualization.overrides)
            expect(override.style.label?.trim()).toBeTruthy();
        }
      }
    },
  );
  it("does not resolve unregistered themes or the retired media emitters", () => {
    expect(getOfficialAnalysis("media-pause")).toBeUndefined();
    expect(getOfficialAnalysis("media")?.eventKeys).toEqual([
      "system:#media_start",
      "system:#media_end",
      "system:#media_error",
    ]);
    const views = OFFICIAL_ANALYSES.flatMap(
      ({ id }) =>
        instantiateOfficialAnalysis({
          id,
          siteId,
          label,
        }).cards,
    );
    expect(JSON.stringify(views)).not.toMatch(
      /@purchase|@refund|\/amountMinor|\/items|\/filename|\/parameters/,
    );
  });

  it("keeps a share a percentage when it joins a list of figures", () => {
    const source = { type: "site" as const, siteId };
    const targets = ["system:#site_search"];
    const matching = payload("resultCount") + " eq 0";
    const known = payload("resultCount") + " gte 0";
    const card = eventSummary("searches", [
      eventMetric("all", targets),
      eventShare("empty", targets, matching, known),
    ]).build(source, label, (id) => "Label of " + id);
    // Its history has no room; both sides of the share stay apart.
    expect(card.queries.map(({ id }) => id)).toEqual([
      "all-metric",
      "empty-matching",
      "empty-eligible",
    ]);
    expect(card.transforms).toMatchObject([
      { id: "empty-rate", inputs: ["empty-matching", "empty-eligible"] },
    ]);
    expect(card.bind).toEqual({
      values: [
        ["all-metric", "value"],
        ["empty-rate", "value"],
      ],
    });
    expect(card.styles?.map(({ style }) => style)).toEqual([
      { label: "Label of all" },
      { format: "percent", decimals: 1, label: "Label of empty" },
    ]);
  });
});
