import type {
  DashboardConfig,
  DataSource,
} from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardCardV2,
  type DashboardConfigV2,
  dashboardConfigV2Schema,
  migrateDashboardCardV1,
  migrateDashboardConfigV1,
  projectLegacyDashboardConfig,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  BASE_LAYOUT_COLUMNS,
  CARD_SIZES,
  type CardSize,
  type LayoutColumnCount,
} from "@/lib/custom-dashboards/contract/sizes";
import { getCanvasPreset } from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  type CopyResource,
  type CopySource,
  copySourceKey,
  dashboardCopySources,
  freshDashboardCopy,
  moveCard,
  newEditorId,
  planDashboardCopy,
  removeCard,
  resetLayoutOverride,
} from "@/lib/custom-dashboards/editor/draft";
import { effectiveLayoutItems } from "@/lib/custom-dashboards/layout/solver";

export function canvasCardSizes(card: DashboardCardV2): readonly CardSize[] {
  return card.visualization.mode === "preset"
    ? (getCanvasPreset(card.visualization.presetId)?.allowedSizes ?? CARD_SIZES)
    : CARD_SIZES;
}

function layoutShell(config: DashboardConfigV2): DashboardConfig {
  return { defaults: config.defaults, layout: config.layout, cards: [] };
}

export function projectLegacyCanvasCard(card: DashboardCardV2) {
  if (!card.legacy) return undefined;
  const config = dashboardConfigV2Schema.safeParse({
    version: 2,
    cards: [card],
    defaults: {
      range: { preset: "7d" },
      filterDsl: "",
      scopePreference: "auto",
      comparison: { mode: "off" },
    },
    layout: {
      baseColumns: BASE_LAYOUT_COLUMNS,
      items: [{ cardId: card.id, size: canvasCardSizes(card)[0] ?? "fat" }],
      overrides: {},
    },
  });
  return config.success
    ? projectLegacyDashboardConfig(config.data)?.cards[0]
    : undefined;
}

export function resizeCanvasCard(
  config: DashboardConfigV2,
  cardId: string,
  size: CardSize,
  columns: LayoutColumnCount,
): DashboardConfigV2 {
  const card = config.cards.find((item) => item.id === cardId);
  if (!card || !canvasCardSizes(card).includes(size)) return config;
  if (columns === BASE_LAYOUT_COLUMNS)
    return {
      ...config,
      layout: {
        ...config.layout,
        items: config.layout.items.map((item) =>
          item.cardId === cardId ? { ...item, size } : item,
        ),
      },
    };
  const key = String(columns);
  const override = config.layout.overrides[key];
  return {
    ...config,
    layout: {
      ...config.layout,
      overrides: {
        ...config.layout.overrides,
        [key]: { ...override, sizes: { ...override?.sizes, [cardId]: size } },
      },
    },
  };
}

export function putCanvasCard(
  config: DashboardConfigV2,
  card: DashboardCardV2,
  size: CardSize,
  columns: LayoutColumnCount,
): DashboardConfigV2 {
  const prior = config.cards.some((item) => item.id === card.id);
  if (!prior)
    return {
      ...config,
      cards: [...config.cards, card],
      layout: {
        ...config.layout,
        items: [...config.layout.items, { cardId: card.id, size }],
      },
    };
  const allowed = canvasCardSizes(card);
  const legal = (current: CardSize) =>
    allowed.includes(current) ? current : size;
  const updated = {
    ...config,
    cards: config.cards.map((item) => (item.id === card.id ? card : item)),
    layout: {
      ...config.layout,
      items: config.layout.items.map((item) =>
        item.cardId === card.id ? { ...item, size: legal(item.size) } : item,
      ),
      overrides: Object.fromEntries(
        Object.entries(config.layout.overrides).map(([column, override]) => {
          const previous = override?.sizes[card.id];
          return [
            column,
            override && previous
              ? {
                  ...override,
                  sizes: { ...override.sizes, [card.id]: legal(previous) },
                }
              : override,
          ];
        }),
      ),
    },
  };
  return effectiveLayoutItems(updated.layout, columns).find(
    (item) => item.cardId === card.id,
  )?.size === size
    ? updated
    : resizeCanvasCard(updated, card.id, size, columns);
}

export function moveCanvasCard(
  config: DashboardConfigV2,
  id: string,
  index: number,
  columns: LayoutColumnCount,
): DashboardConfigV2 {
  const base = layoutShell(config);
  const next = moveCard(base, id, index, columns);
  return base === next ? config : { ...config, layout: next.layout };
}

export function resetCanvasLayout(
  config: DashboardConfigV2,
  columns: LayoutColumnCount,
): DashboardConfigV2 {
  return {
    ...config,
    layout: resetLayoutOverride(layoutShell(config), columns).layout,
  };
}

export function removeCanvasCard(
  config: DashboardConfigV2,
  id: string,
): DashboardConfigV2 {
  return {
    ...config,
    cards: config.cards.filter((card) => card.id !== id),
    layout: removeCard(layoutShell(config), id).layout,
  };
}

function freshCard(card: DashboardCardV2): DashboardCardV2 {
  const legacy = projectLegacyCanvasCard(card);
  if (!legacy) return { ...structuredClone(card), id: newEditorId("c") };
  const copied = freshDashboardCopy({
    cards: [legacy],
    defaults: {
      range: { preset: "7d" },
      filterDsl: "",
      scopePreference: "auto",
      comparison: { mode: "off" },
    },
    layout: {
      baseColumns: BASE_LAYOUT_COLUMNS,
      items: [{ cardId: card.id, size: canvasCardSizes(card)[0] ?? "fat" }],
      overrides: {},
    },
  }).cards[0];
  return copied
    ? migrateDashboardCardV1(copied)
    : { ...structuredClone(card), id: newEditorId("c") };
}

export function duplicateCanvasCard(
  config: DashboardConfigV2,
  id: string,
): DashboardConfigV2 {
  const card = config.cards.find((item) => item.id === id);
  const index = config.layout.items.findIndex((item) => item.cardId === id);
  const item = config.layout.items[index];
  if (!card || !item) return config;
  const copy = freshCard(card);
  const items = [...config.layout.items];
  items.splice(index + 1, 0, { ...item, cardId: copy.id });
  return {
    ...config,
    cards: [...config.cards, copy],
    layout: { ...config.layout, items },
  };
}

export function dashboardCanvasCopySources(
  config: DashboardConfigV2,
): CopySource[] {
  const legacy = projectLegacyDashboardConfig(config);
  if (legacy) return dashboardCopySources(legacy);
  const sources = new Map<string, CopySource>();
  for (const card of config.cards)
    for (const query of card.queries) {
      const atoms =
        query.source.type === "sites"
          ? query.source.siteIds.map((siteId) => ({
              type: "site" as const,
              siteId,
            }))
          : [query.source];
      for (const source of atoms) {
        const key = copySourceKey(source);
        sources.set(key, {
          key,
          source,
          uses: (sources.get(key)?.uses ?? 0) + 1,
        });
      }
    }
  return [...sources.values()];
}

export function planCanvasCopy(
  config: DashboardConfigV2,
  replacements: Readonly<Record<string, string>>,
  resourceReplacements: Readonly<Record<string, string>>,
) {
  const legacy = projectLegacyDashboardConfig(config);
  if (legacy) {
    const plan = planDashboardCopy(legacy, replacements, resourceReplacements);
    return { ...plan, config: migrateDashboardConfigV1(plan.config) };
  }
  const resources: CopyResource[] = [];
  let invalidSource = false;
  const sourceFor = (source: DataSource): DataSource => {
    if (source.type === "site")
      return {
        ...source,
        siteId: replacements[copySourceKey(source)] ?? source.siteId,
      };
    if (source.type === "team")
      return {
        ...source,
        teamId: replacements[copySourceKey(source)] ?? source.teamId,
      };
    const siteIds = source.siteIds.map(
      (id) => replacements[`site:${id}`] ?? id,
    );
    if (new Set(siteIds).size !== siteIds.length) invalidSource = true;
    return { ...source, siteIds };
  };
  const next = {
    ...config,
    cards: config.cards.map((card) => {
      const projected = projectLegacyCanvasCard(card);
      if (projected) {
        const plan = planDashboardCopy(
          { ...layoutShell(config), cards: [projected] },
          replacements,
          resourceReplacements,
        );
        resources.push(...plan.resources);
        invalidSource ||= plan.invalidSource;
        return plan.config.cards[0]
          ? migrateDashboardCardV1(plan.config.cards[0])
          : card;
      }
      return {
        ...card,
        queries: card.queries.map((query) => {
          const source = sourceFor(query.source);
          if (query.kind === "explore")
            return source.type === "site" ? { ...query, source } : query;
          if (JSON.stringify(source) === JSON.stringify(query.source))
            return query;
          const sourceParams = { ...query.sourceParams };
          for (const kind of ["goal", "funnel"] as const) {
            const parameter = kind === "goal" ? "goalId" : "funnelId";
            const previousId = sourceParams[parameter];
            if (typeof previousId !== "string" || previousId.length === 0)
              continue;
            const siteId = source.type === "site" ? source.siteId : null;
            const key = JSON.stringify([
              "query",
              card.id,
              query.id,
              kind,
              siteId,
            ]);
            const selectedId = siteId ? (resourceReplacements[key] ?? "") : "";
            resources.push({
              key,
              kind,
              siteId,
              previousId,
              selectedId,
              cardTitle: card.title,
            });
            sourceParams[parameter] = selectedId;
          }
          return { ...query, source, sourceParams };
        }),
      };
    }),
  };
  return {
    config: next,
    resources,
    invalidSource,
    complete:
      !invalidSource &&
      resources.every((resource) =>
        Boolean(resource.siteId && resource.selectedId),
      ),
  };
}

export function freshCanvasCopy(config: DashboardConfigV2): DashboardConfigV2 {
  const legacy = projectLegacyDashboardConfig(config);
  if (legacy) return migrateDashboardConfigV1(freshDashboardCopy(legacy));
  const cards = config.cards.map(freshCard);
  const ids = new Map(
    config.cards.map((card, index) => [card.id, cards[index]?.id ?? card.id]),
  );
  return {
    ...config,
    cards,
    layout: {
      ...config.layout,
      items: config.layout.items.map((item) => ({
        ...item,
        cardId: ids.get(item.cardId) ?? item.cardId,
      })),
      overrides: Object.fromEntries(
        Object.entries(config.layout.overrides).map(([columns, override]) => [
          columns,
          override && {
            ...(override.order
              ? { order: override.order.map((id) => ids.get(id) ?? id) }
              : {}),
            sizes: Object.fromEntries(
              Object.entries(override.sizes).map(([id, size]) => [
                ids.get(id) ?? id,
                size,
              ]),
            ),
          },
        ]),
      ),
    },
  };
}
