import type {
  DashboardCard,
  DashboardConfig,
  DashboardLayout,
} from "@/lib/custom-dashboards/contract/config";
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
