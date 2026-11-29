import { calculatedParamsSchema } from "@/lib/custom-dashboards/calc/formula";
import type {
  DashboardCard,
  DashboardConfig,
  DashboardLayout,
  DataSource,
} from "@/lib/custom-dashboards/contract/config";
import { dataSourceSchema } from "@/lib/custom-dashboards/contract/config";
import {
  BASE_LAYOUT_COLUMNS,
  type CardSize,
  type LayoutColumnCount,
} from "@/lib/custom-dashboards/contract/sizes";
import { VISUALIZATIONS } from "@/lib/custom-dashboards/contract/visualizations";
import { effectiveLayoutItems } from "@/lib/custom-dashboards/layout/solver";

/**
 * Pure edits on a dashboard draft. Every function returns a new config and
 * never touches the original, so undo/cancel is just keeping the old value.
 * Column-specific edits follow the layout rules: the base column count edits
 * the base layout; other counts write an override for that count only.
 */

export function newEditorId(prefix: string): string {
  const random = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  return `${prefix}${random}`;
}

function withLayout(
  config: DashboardConfig,
  layout: DashboardLayout,
): DashboardConfig {
  return { ...config, layout };
}

export function addCard(
  config: DashboardConfig,
  card: DashboardCard,
  size: CardSize = VISUALIZATIONS[card.visualization.type].defaultSize,
): DashboardConfig {
  // Overrides need no change: reconciliation appends unknown cards in base
  // order, which is exactly "new cards go to the end" for custom orders.
  return {
    ...config,
    cards: [...config.cards, card],
    layout: {
      ...config.layout,
      items: [...config.layout.items, { cardId: card.id, size }],
    },
  };
}

export function updateCard(
  config: DashboardConfig,
  card: DashboardCard,
): DashboardConfig {
  const previous = config.cards.find((item) => item.id === card.id);
  if (!previous) return config;
  const next = {
    ...config,
    cards: config.cards.map((item) => (item.id === card.id ? card : item)),
  };
  if (previous.visualization.type === card.visualization.type) return next;
  // A new visualization may not support the old sizes: fall back to its
  // default wherever the stored size became illegal.
  const sizes = VISUALIZATIONS[card.visualization.type].sizes;
  const legal = (size: CardSize) =>
    sizes.includes(size)
      ? size
      : VISUALIZATIONS[card.visualization.type].defaultSize;
  return withLayout(next, {
    ...next.layout,
    items: next.layout.items.map((item) =>
      item.cardId === card.id ? { ...item, size: legal(item.size) } : item,
    ),
    overrides: Object.fromEntries(
      Object.entries(next.layout.overrides).map(([key, override]) => [
        key,
        override && override.sizes[card.id]
          ? {
              ...override,
              sizes: {
                ...override.sizes,
                [card.id]: legal(override.sizes[card.id] as CardSize),
              },
            }
          : override,
      ]),
    ),
  });
}

export function removeCard(
  config: DashboardConfig,
  cardId: string,
): DashboardConfig {
  return {
    ...config,
    cards: config.cards.filter((card) => card.id !== cardId),
    layout: {
      ...config.layout,
      items: config.layout.items.filter((item) => item.cardId !== cardId),
      overrides: Object.fromEntries(
        Object.entries(config.layout.overrides).map(([key, override]) => {
          if (!override) return [key, override];
          const { [cardId]: _removed, ...sizes } = override.sizes;
          return [
            key,
            {
              ...override,
              ...(override.order
                ? { order: override.order.filter((id) => id !== cardId) }
                : {}),
              sizes,
            },
          ];
        }),
      ),
    },
  };
}

/** Duplicates a card next to the original with fresh card and binding ids. */
export function duplicateCard(
  config: DashboardConfig,
  cardId: string,
): DashboardConfig {
  const card = config.cards.find((item) => item.id === cardId);
  const item = config.layout.items.find((entry) => entry.cardId === cardId);
  if (!card || !item) return config;
  const copy: DashboardCard = {
    ...structuredClone(card),
    id: newEditorId("c"),
  };
  for (const slot of Object.values(copy.slots))
    slot.bindings = slot.bindings.map((binding) => ({
      ...binding,
      id: newEditorId("b"),
    }));
  const index = config.layout.items.indexOf(item);
  const items = [...config.layout.items];
  items.splice(index + 1, 0, { cardId: copy.id, size: item.size });
  return {
    ...config,
    cards: [...config.cards, copy],
    layout: { ...config.layout, items },
  };
}

type AtomicCopySource = Extract<DataSource, { type: "site" | "team" }>;
export interface CopySource {
  readonly key: string;
  readonly source: AtomicCopySource;
  readonly uses: number;
}
export interface CopyResource {
  readonly key: string;
  readonly kind: "goal" | "funnel";
  readonly siteId: string | null;
  readonly previousId: string;
  readonly selectedId: string;
  readonly cardTitle: string;
}

export function copySourceKey(source: AtomicCopySource): string {
  return source.type === "site"
    ? `site:${source.siteId}`
    : `team:${source.teamId}`;
}

/** Source sets expand to their members, and fixed formula operands participate. */
export function dashboardCopySources(config: DashboardConfig): CopySource[] {
  const sources = new Map<string, CopySource>();
  const add = (source: DataSource) => {
    const atoms: AtomicCopySource[] =
      source.type === "sites"
        ? source.siteIds.map((siteId) => ({ type: "site", siteId }))
        : [source];
    for (const atom of atoms) {
      const key = copySourceKey(atom);
      sources.set(key, {
        key,
        source: atom,
        uses: (sources.get(key)?.uses ?? 0) + 1,
      });
    }
  };
  for (const card of config.cards)
    for (const slot of Object.values(card.slots)) {
      for (const binding of slot.bindings) add(binding.source);
      if (slot.type?.definitionId !== "calculated") continue;
      const parsed = calculatedParamsSchema.safeParse(slot.type.semanticParams);
      if (parsed.success)
        for (const operand of Object.values(parsed.data.operands))
          if (operand && operand.source !== "inherit") add(operand.source);
    }
  return [...sources.values()];
}

export function planDashboardCopy(
  config: DashboardConfig,
  replacements: Readonly<Record<string, string>>,
  resourceReplacements: Readonly<Record<string, string>>,
) {
  const next = structuredClone(config);
  const resources: CopyResource[] = [];
  let invalidSource = false;
  const replace = (source: DataSource): DataSource => {
    const mapped: DataSource =
      source.type === "site"
        ? {
            type: "site",
            siteId: replacements[copySourceKey(source)] ?? source.siteId,
          }
        : source.type === "team"
          ? {
              type: "team",
              teamId: replacements[copySourceKey(source)] ?? source.teamId,
            }
          : {
              type: "sites",
              siteIds: source.siteIds.map(
                (id) => replacements[`site:${id}`] ?? id,
              ),
            };
    if (!dataSourceSchema.safeParse(mapped).success) invalidSource = true;
    return mapped;
  };
  const changed = (a: DataSource, b: DataSource) =>
    JSON.stringify(a) !== JSON.stringify(b);
  const resource = (
    identity: string[],
    kind: CopyResource["kind"],
    previousId: string,
    siteId: string | null,
    cardTitle: string,
  ) => {
    const key = JSON.stringify([...identity, kind, siteId]);
    const selectedId = siteId ? (resourceReplacements[key] ?? "") : "";
    resources.push({ key, kind, siteId, previousId, selectedId, cardTitle });
    return selectedId;
  };
  for (const card of next.cards)
    for (const [slotId, slot] of Object.entries(card.slots)) {
      const originalSources = slot.bindings.map((binding) => binding.source);
      for (const binding of slot.bindings) {
        const source = replace(binding.source);
        if (changed(binding.source, source)) {
          for (const kind of ["goal", "funnel"] as const) {
            const key = kind === "goal" ? "goalId" : "funnelId";
            const previous = binding.sourceParams[key];
            if (typeof previous === "string" && previous)
              binding.sourceParams[key] = resource(
                ["binding", binding.id],
                kind,
                previous,
                source.type === "site" ? source.siteId : null,
                card.title,
              );
          }
        }
        binding.source = source;
      }
      if (slot.type?.definitionId !== "calculated") continue;
      const parsed = calculatedParamsSchema.safeParse(slot.type.semanticParams);
      if (!parsed.success) continue;
      for (const [key, operand] of Object.entries(parsed.data.operands)) {
        if (!operand) continue;
        let sourceChanged = false;
        let siteId: string | null = null;
        if (operand.source === "inherit") {
          sourceChanged = slot.bindings.some((binding, index) =>
            changed(originalSources[index]!, binding.source),
          );
          const ids = new Set(
            slot.bindings.map((binding) =>
              binding.source.type === "site" ? binding.source.siteId : null,
            ),
          );
          if (ids.size === 1) siteId = [...ids][0] ?? null;
        } else {
          const mapped = replace(operand.source);
          sourceChanged = changed(operand.source, mapped);
          siteId = mapped.type === "site" ? mapped.siteId : null;
          operand.source = mapped;
        }
        if (sourceChanged && operand.goalId)
          operand.goalId = resource(
            ["operand", card.id, slotId, key],
            "goal",
            operand.goalId,
            siteId,
            card.title,
          );
      }
      slot.type.semanticParams = parsed.data;
    }
  return {
    config: next,
    resources,
    invalidSource,
    complete:
      !invalidSource &&
      resources.every((item) => Boolean(item.siteId && item.selectedId)),
  };
}

/** New dashboard identity must not reuse any card/binding identity or layout reference. */
export function freshDashboardCopy(config: DashboardConfig): DashboardConfig {
  const next = structuredClone(config);
  const ids = new Map<string, string>();
  for (const card of next.cards) {
    const id = newEditorId("c");
    ids.set(card.id, id);
    card.id = id;
    for (const slot of Object.values(card.slots))
      for (const binding of slot.bindings) binding.id = newEditorId("b");
  }
  next.layout.items = next.layout.items.map((item) => ({
    ...item,
    cardId: ids.get(item.cardId)!,
  }));
  for (const override of Object.values(next.layout.overrides)) {
    if (!override) continue;
    if (override.order)
      override.order = override.order.flatMap((id) =>
        ids.has(id) ? [ids.get(id)!] : [],
      );
    override.sizes = Object.fromEntries(
      Object.entries(override.sizes).flatMap(([id, size]) =>
        ids.has(id) ? [[ids.get(id)!, size]] : [],
      ),
    );
  }
  return next;
}

export function setCardSize(
  config: DashboardConfig,
  cardId: string,
  size: CardSize,
  columns: LayoutColumnCount,
): DashboardConfig {
  const card = config.cards.find((item) => item.id === cardId);
  if (!card || !VISUALIZATIONS[card.visualization.type].sizes.includes(size))
    return config;
  if (columns === BASE_LAYOUT_COLUMNS)
    return withLayout(config, {
      ...config.layout,
      items: config.layout.items.map((item) =>
        item.cardId === cardId ? { ...item, size } : item,
      ),
    });
  const key = String(columns);
  const override = config.layout.overrides[key];
  return withLayout(config, {
    ...config.layout,
    overrides: {
      ...config.layout.overrides,
      [key]: {
        ...(override ?? {}),
        sizes: { ...(override?.sizes ?? {}), [cardId]: size },
      },
    },
  });
}

/** Moves a card to `toIndex` in the order used at `columns`. */
export function moveCard(
  config: DashboardConfig,
  cardId: string,
  toIndex: number,
  columns: LayoutColumnCount,
): DashboardConfig {
  const order = effectiveLayoutItems(config.layout, columns).map(
    (item) => item.cardId,
  );
  const from = order.indexOf(cardId);
  if (from < 0) return config;
  const target = Math.max(0, Math.min(order.length - 1, toIndex));
  if (target === from) return config;
  order.splice(from, 1);
  order.splice(target, 0, cardId);
  if (columns === BASE_LAYOUT_COLUMNS) {
    const byId = new Map(
      config.layout.items.map((item) => [item.cardId, item]),
    );
    return withLayout(config, {
      ...config.layout,
      items: order.flatMap((id) => {
        const item = byId.get(id);
        return item ? [item] : [];
      }),
    });
  }
  const key = String(columns);
  const override = config.layout.overrides[key];
  return withLayout(config, {
    ...config.layout,
    overrides: {
      ...config.layout.overrides,
      [key]: { sizes: override?.sizes ?? {}, order },
    },
  });
}

/** Drops the customization for one column count ("restore automatic"). */
export function resetLayoutOverride(
  config: DashboardConfig,
  columns: LayoutColumnCount,
): DashboardConfig {
  const { [String(columns)]: _removed, ...overrides } = config.layout.overrides;
  return withLayout(config, { ...config.layout, overrides });
}
