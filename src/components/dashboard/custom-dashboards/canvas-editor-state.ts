import { useCallback, useMemo, useState } from "react";

import type { DatasetColumn, TypedDataset } from "@/lib/analytics/dataset";
import type {
  DashboardCardV2,
  DashboardQueryV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  getCanvasPreset,
  type PresetId,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { canvasCardSizes } from "@/lib/custom-dashboards/editor/canvas-draft";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import {
  canvasSchemaKey,
  canvasSchemaResolvers,
  canvasSchemaTables,
  inferCanvasCardSchema,
} from "@/lib/custom-dashboards/query/canvas-card-schema";
import type { Locale } from "@/lib/i18n/config";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { relabelCanvasDatasets } from "./canvas-column-labels";
import { canvasFieldLabel } from "./canvas-editor-copy";
import type { Copy } from "./canvas-editor-fields";
import {
  autoBindVisual,
  blankCanvasCard,
  changeCanvasPreset,
  makeCanvasQuery,
  queryFact,
  type RecipeFact,
  removeCanvasDataset,
} from "./canvas-editor-model";
import { scaffoldCanvasCard } from "./canvas-editor-scaffold";
import { useEditorHistory } from "./use-editor-history";

type SetCard = (card: DashboardCardV2) => void;
interface EditorDraft {
  readonly card: DashboardCardV2;
  readonly size: CardSize;
}
export type EditorField = {
  readonly datasetId: string;
  readonly column: DatasetColumn;
};

/**
 * The card being edited and its size, with undo for every edit in this
 * session. A new card starts with a working example on the dashboard's
 * site, so the preview shows a real chart from the first frame.
 */
export function useCanvasEditorDraft({
  initialCard,
  initialSize,
  site,
  initialFact,
}: {
  readonly initialCard: DashboardCardV2 | undefined;
  readonly initialSize: CardSize | undefined;
  readonly site: string;
  readonly initialFact: RecipeFact;
}) {
  // The size is part of the history: a chart or a preset may change both,
  // and undoing it has to bring both back.
  const history = useEditorHistory<EditorDraft>(() => {
    const card =
      initialCard ??
      (site
        ? scaffoldCanvasCard(blankCanvasCard(), "line", {
            siteId: site,
            fact: initialFact,
          })
        : null) ??
      blankCanvasCard();
    const sizes = canvasCardSizes(card);
    const preferred =
      initialSize ??
      (card.visualization.mode === "preset"
        ? getCanvasPreset(card.visualization.presetId)?.defaultSize
        : undefined);
    return {
      card,
      size:
        preferred && sizes.includes(preferred)
          ? preferred
          : (sizes[0] ?? "cube"),
    };
  });
  const { set } = history;
  const { card, size } = history.value;
  const setCard = useCallback(
    (next: DashboardCardV2 | ((current: DashboardCardV2) => DashboardCardV2)) =>
      set((draft) => {
        const changed = typeof next === "function" ? next(draft.card) : next;
        return changed === draft.card ? draft : { ...draft, card: changed };
      }),
    [set],
  );
  const setSize = useCallback(
    (next: CardSize) =>
      set((draft) => (next === draft.size ? draft : { ...draft, size: next })),
    [set],
  );
  /** Swaps in a whole card as one step of its own; it stays this card. */
  const replaceCard = useCallback(
    (next: DashboardCardV2, nextSize: CardSize) =>
      set(
        (draft) => ({ card: { ...next, id: draft.card.id }, size: nextSize }),
        { checkpoint: true },
      ),
    [set],
  );
  // What the session started from, to ask before discarding changes.
  const [opened] = useState(() => ({ card: JSON.stringify(card), size }));
  return {
    history,
    card,
    setCard,
    size,
    setSize,
    replaceCard,
    dirty: JSON.stringify(card) !== opened.card || size !== opened.size,
  } as const;
}

/**
 * The card's fields from its static schema (the same column builders the
 * read uses), so they are known before any read and follow every edit at
 * once; a pivot's data-named columns join when its read arrives.
 *
 * When an edit changes what the data provides, the chart's required places
 * that are still empty are filled and fields the data no longer has are
 * dropped. Opening a card or reading its data never rebinds anything, so a
 * card saved without edits stays exactly as it was.
 */
export function useCanvasEditorSchema({
  card,
  setCard,
  read,
  locale,
}: {
  readonly card: DashboardCardV2;
  readonly setCard: SetCard;
  /** The datasets last read for this version of the queries, if any. */
  readonly read: readonly TypedDataset[] | undefined;
  readonly locale: Locale;
}) {
  const schema = useMemo(
    () => inferCanvasCardSchema(card),
    // Only the data definition decides the schema.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [card.queries, card.transforms],
  );
  const schemaKey = useMemo(() => canvasSchemaKey(schema), [schema]);
  // Columns are named in words, from the form's own settings and the query.
  const datasets = useMemo(
    () =>
      relabelCanvasDatasets(
        card,
        canvasSchemaTables(schema, read ?? []),
        locale,
      ),
    [schema, read, card, locale],
  );
  const fields = useMemo<EditorField[]>(
    () =>
      datasets.flatMap((dataset) =>
        dataset.columns.map((column) => ({
          datasetId: dataset.id,
          column: { ...column, label: canvasFieldLabel(column, locale) },
        })),
      ),
    [datasets, locale],
  );
  const [boundSchema, setBoundSchema] = useState(schemaKey);
  if (boundSchema !== schemaKey) {
    setBoundSchema(schemaKey);
    if (card.visualization.mode === "preset") {
      const next = autoBindVisual(
        card.visualization,
        fields,
        "required",
        [...schema.values()]
          .filter((item) => item.status === "known")
          .map((item) => item.id),
      );
      if (next !== card.visualization)
        setCard({ ...card, visualization: next });
    }
  }
  // The same static resolvers the server uses when saving.
  const resolvers = useMemo(() => canvasSchemaResolvers(schema), [schema]);
  return { datasets, fields, resolvers };
}

/** Names a query or step for messages: its label, or its position. */
export function canvasDatasetLabeler(card: DashboardCardV2, copy: Copy) {
  return (id: string) => {
    const query = card.queries.findIndex((item) => item.id === id);
    if (query >= 0)
      return (
        card.queries[query]?.label ||
        formatI18nTemplate(copy("queryLabel"), { index: query + 1 })
      );
    const step = card.transforms.findIndex((item) => item.id === id);
    return step >= 0
      ? formatI18nTemplate(copy("stepLabel"), { index: step + 1 })
      : id;
  };
}

/** The queries apart from where they read, to tell an untouched example. */
const withoutSource = (queries: readonly DashboardQueryV2[]) =>
  JSON.stringify(queries.map((query) => ({ ...query, source: null })));

/**
 * The edits that change more than one place: picking a chart, the example
 * data, and removing data together with what reads it.
 */
export function useCanvasEditorActions({
  card,
  setCard,
  size,
  setSize,
  fields,
  site,
  funnelId,
  initialFact,
  fromExample,
  copy,
}: {
  readonly card: DashboardCardV2;
  readonly setCard: SetCard;
  readonly size: CardSize;
  readonly setSize: (size: CardSize) => void;
  readonly fields: readonly EditorField[];
  readonly site: string;
  readonly funnelId: string | undefined;
  readonly initialFact: RecipeFact;
  /** Whether the card opened with the editor's example data. */
  readonly fromExample: boolean;
  readonly copy: Copy;
}) {
  // The queries of the example the editor filled in, while the user has not
  // changed them: picking another chart then brings that chart's example.
  const [example, setExample] = useState<string | null>(() =>
    fromExample ? JSON.stringify(card.queries) : null,
  );
  const [removal, setRemoval] = useState<string | null>(null);
  const currentPreset =
    card.visualization.mode === "preset"
      ? card.visualization.presetId
      : card.visualization.presetHint;
  // The example follows what the first query reads, once the user has
  // switched between visits and events.
  const currentFact =
    (card.queries[0] ? queryFact(card.queries[0]) : undefined) ?? initialFact;
  const onExample = example === JSON.stringify(card.queries);

  const choosePreset = (id: PresetId) => {
    let next: DashboardCardV2 = {
      ...card,
      visualization: autoBindVisual(
        changeCanvasPreset(card.visualization, id),
        fields,
        "all",
      ),
    };
    // With no data yet, or only the example, the chart brings its own.
    const withExample =
      (!card.queries.length || onExample) && site
        ? scaffoldCanvasCard(next, id, {
            siteId: site,
            fact: currentFact,
            funnelId,
          })
        : null;
    if (withExample) {
      next = withExample;
      setExample(JSON.stringify(withExample.queries));
    }
    const sizes = canvasCardSizes(next);
    if (!sizes.includes(size)) {
      const preferred = getCanvasPreset(id)?.defaultSize;
      setSize(
        preferred && sizes.includes(preferred)
          ? preferred
          : (sizes[0] ?? "fat"),
      );
    }
    setCard(next);
  };
  const applyExample = () => {
    if (!currentPreset || !site) return;
    const next = scaffoldCanvasCard(card, currentPreset, {
      siteId: site,
      fact: currentFact,
      funnelId,
    });
    if (!next) return;
    setExample(JSON.stringify(next.queries));
    setCard(next);
  };
  const changeVisual = (visualization: DashboardCardV2["visualization"]) =>
    setCard({ ...card, visualization });
  const addQuery = () => {
    if (!site) return;
    setCard({
      ...card,
      queries: [
        ...card.queries,
        makeCanvasQuery(site, "explore", newEditorId("q")),
      ],
    });
  };
  /** Removes data and what reads it, saying what went with it. */
  const removeData = (ids: readonly string[], base = card) => {
    let next = base;
    let steps = 0;
    let fieldCount = 0;
    for (const id of ids) {
      const result = removeCanvasDataset(next, id);
      next = result.card;
      steps += result.transforms;
      fieldCount += result.bindings;
    }
    setCard(next);
    setRemoval(
      steps || fieldCount
        ? formatI18nTemplate(copy("removedWith"), {
            steps,
            fields: fieldCount,
          })
        : null,
    );
  };
  const changeTransforms = (transforms: DashboardCardV2["transforms"]) => {
    const kept = new Set(transforms.map((item) => item.id));
    const gone = card.transforms
      .filter((item) => !kept.has(item.id))
      .map((item) => item.id);
    if (gone.length) removeData(gone, { ...card, transforms: card.transforms });
    else setCard({ ...card, transforms });
  };
  const changeQuery = (query: DashboardQueryV2, next: DashboardQueryV2) => {
    // Still on the example: switching what it reads gives the chart's
    // example for that kind of data, if it has one, from the same source.
    const was = queryFact(query);
    const now = queryFact(next);
    const unchanged =
      example !== null &&
      withoutSource(card.queries) === withoutSource(JSON.parse(example));
    const replacement =
      unchanged && now && now !== was && currentPreset
        ? scaffoldCanvasCard(card, currentPreset, {
            siteId: site,
            source: next.source,
            fact: now,
            explore: true,
          })
        : null;
    const first = replacement?.queries[0];
    const swapped = first && queryFact(first) === now ? replacement : null;
    if (swapped) {
      // Another chart's example reads one site, so a wider choice is kept.
      if (next.source.type === "site")
        setExample(JSON.stringify(swapped.queries));
      setCard(swapped);
    } else
      setCard({
        ...card,
        queries: card.queries.map((item) =>
          item.id === next.id ? next : item,
        ),
      });
  };
  return {
    currentPreset,
    currentFact,
    choosePreset,
    applyExample,
    changeVisual,
    addQuery,
    removeData,
    changeTransforms,
    changeQuery,
    removal,
    clearRemoval: () => setRemoval(null),
  } as const;
}
