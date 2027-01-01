/** The planned analysis with its real figures, as the draft opens with it. */
import { useMemo, useRef, useState } from "react";
import { Button } from "@insightflare/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@insightflare/ui/dropdown-menu";
import {
  RiAddLine,
  RiCheckLine,
  RiDeleteBinLine,
  RiEditLine,
  RiMoreLine,
  RiStarLine,
} from "@remixicon/react";

import { readCustomAnalysisDraft } from "@/lib/custom-dashboards/client/custom-analyses";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/contract/canvas-http";
import type { PlannedCard } from "@/lib/custom-dashboards/generator/plan";
import {
  cutText,
  fieldName,
  metricProblemText,
  plannedTitle,
} from "@/lib/custom-dashboards/presets/metric-text";
import { isShaped } from "@/lib/custom-dashboards/presets/metrics";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { CanvasCard } from "./canvas-card";
import { canvasHeaderIcon } from "./canvas-preset-glyph";
import { type CanvasReadHost, draftCacheScope } from "./canvas-read-host";
import { CardChromeProvider } from "./card-shell";
import { DashboardGrid } from "./dashboard-grid";
import { MetricDialog, type WrittenMetric } from "./metric-dialog";
import type { AnalysisDesign } from "./use-analysis-plan";

interface Shared {
  readonly design: AnalysisDesign;
  readonly messages: AppMessages;
  readonly onEdit: (key?: string, initial?: WrittenMetric) => void;
}

const Mark = ({ on }: { readonly on: boolean }) =>
  on ? <RiCheckLine /> : <span className="size-4" />;

function CardMenu({
  planned,
  design,
  messages,
  onEdit,
}: Shared & { readonly planned: PlannedCard }) {
  const common = messages.customDashboards;
  const copy = messages.customAnalyses.metric.plan;
  const { key, metric, display, displays, size } = planned;
  // A dialog opens once the menu has closed; opened sooner, the menu takes
  // focus back and closes it.
  const afterMenu = useRef<(() => void) | null>(null);
  const charts = common.canvas.charts as Record<string, string>;
  const nameOf = ({ id, recipe }: PlannedCard["display"]) => {
    const chart = charts[recipe.chart] ?? recipe.chart;
    return id.endsWith("-stacked")
      ? formatI18nTemplate(copy.stacked, { chart })
      : chart;
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={`${common.actions.more}: ${planned.title}`}
        >
          <RiMoreLine />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          const next = afterMenu.current;
          if (!next) return;
          afterMenu.current = null;
          event.preventDefault();
          next();
        }}
      >
        {/* The form writes out single numbers, not a whole shape. */}
        {!isShaped(metric) && (
          <DropdownMenuItem
            onSelect={() => {
              afterMenu.current = () =>
                onEdit(key, design.ownOf(key) ?? { metric, typed: [] });
            }}
          >
            <RiEditLine />
            {copy.change}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => design.toggleFirst(key)}>
          <RiStarLine />
          {design.core.includes(key) ? copy.notFirst : copy.first}
        </DropdownMenuItem>
        {displays.length > 1 && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>{copy.showAs}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {displays.map((entry) => (
                <DropdownMenuItem
                  key={entry.id}
                  onSelect={() => design.draw(key, { display: entry.id })}
                >
                  <Mark on={entry.id === display.id} />
                  {nameOf(entry)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {display.sizes.length > 1 && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              {common.cardActions.size}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {display.sizes.map((entry) => (
                <DropdownMenuItem
                  key={entry}
                  onSelect={() => design.draw(key, { size: entry })}
                >
                  <Mark on={entry === size} />
                  {common.sizes[entry]}
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          onSelect={() => design.remove(key)}
        >
          <RiDeleteBinLine />
          {common.cardActions.remove}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** As many of them as do not bury what is below. */
const LEFT_OUT = 5;

/** Figures that are not on the page, each with the reason for it. */
function LeftOut({ design, messages, onEdit }: Shared) {
  const [all, setAll] = useState(false);
  const copy = messages.customAnalyses.metric;
  const plan = design.plan!;
  const reasons = new Map(plan.omitted.map(({ key, reason }) => [key, reason]));
  const rows = plan.candidates.flatMap((candidate) => {
    const { key, metric, reason, problem, subject, unlike } = candidate;
    const own = design.ownOf(key);
    if (reason) {
      // Said only to those who take it for something that stands.
      const asked = design.answers[`role:${subject}`]?.[0] === "stands";
      return asked
        ? {
            key,
            title: undefined,
            own,
            text: formatI18nTemplate(copy.plan[reason], {
              field: fieldName(subject),
            }),
          }
        : [];
    }
    if (unlike)
      return {
        key,
        title: undefined,
        own,
        text: formatI18nTemplate(copy.plan.unlike, {
          field: fieldName(unlike[0]),
          other: fieldName(unlike[1]),
        }),
      };
    if (!metric) return [];
    const title = plannedTitle(metric, copy);
    if (problem)
      return own
        ? { key, title, own, text: metricProblemText(problem, copy) }
        : [];
    const why = design.removed.includes(key) ? "removed" : reasons.get(key);
    // The same figure is there under another name already.
    if (!why || (why === "same" && !own)) return [];
    return {
      key,
      title,
      own,
      text: copy.plan.reasons[why],
      put: why !== "same",
    };
  });
  if (!rows.length) return null;
  // What somebody wrote out and does not see is never kept from them.
  const shown = all
    ? rows
    : rows.filter((row, index) => index < LEFT_OUT || row.own);
  return (
    <section className="space-y-2" aria-label={copy.plan.off}>
      <h3 className="text-sm font-medium">{copy.plan.off}</h3>
      <ul className="divide-y border">
        {shown.map((row) => (
          <li key={row.key} className="flex items-center gap-2 p-3">
            <div className="min-w-0 flex-1 space-y-1">
              {row.title && (
                <p className="text-sm wrap-break-word">{row.title}</p>
              )}
              <p className="text-xs wrap-break-word text-muted-foreground">
                {row.text}
              </p>
            </div>
            {"put" in row && row.put && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`${copy.plan.put}: ${row.title}`}
                onClick={() => design.put(row.key)}
              >
                <RiAddLine data-icon="inline-start" />
                {copy.plan.put}
              </Button>
            )}
            {row.own && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`${copy.plan.change}: ${row.title}`}
                  onClick={() => onEdit(row.key, row.own)}
                >
                  <RiEditLine />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={formatI18nTemplate(copy.remove, {
                    title: row.title ?? "",
                  })}
                  onClick={() => design.remove(row.key)}
                >
                  <RiDeleteBinLine />
                </Button>
              </>
            )}
          </li>
        ))}
      </ul>
      {shown.length < rows.length && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setAll(true)}
        >
          {formatI18nTemplate(copy.plan.rest, {
            count: rows.length - shown.length,
          })}
        </Button>
      )}
    </section>
  );
}

export function PlanPreview({
  design,
  active,
  siteId,
  viewer,
  selection,
  locale,
  messages,
}: {
  readonly design: AnalysisDesign;
  /** Nothing is drawn or read while the draft is open in its place. */
  readonly active: boolean;
  readonly siteId: string;
  readonly viewer: string;
  readonly selection: CanvasCardSelection;
  readonly locale: Locale;
  readonly messages: AppMessages;
}) {
  const copy = messages.customAnalyses;
  const [editing, setEditing] = useState<{
    readonly key?: string;
    readonly initial?: WrittenMetric;
    /** Counts the openings: what was left without saving does not come back. */
    readonly turn: number;
  } | null>(null);
  // Stays mounted with what it last showed while it closes.
  const [open, setOpen] = useState(false);
  const edit = (key?: string, initial?: WrittenMetric) => {
    setEditing((last) => ({ key, initial, turn: (last?.turn ?? 0) + 1 }));
    setOpen(true);
  };
  const host = useMemo<CanvasReadHost>(
    () => ({
      cacheScope: draftCacheScope(viewer, siteId),
      read: (cardId, selected, { draft, signal }) =>
        readCustomAnalysisDraft(siteId, cardId, selected, draft!, signal),
    }),
    [siteId, viewer],
  );
  const { cards, config } = design.plan!;
  const notes = cards.flatMap(({ key, title, cut }) =>
    cut ? { key, text: `${title}: ${cutText(cut, copy.metric)}` } : [],
  );
  return (
    <div className="space-y-6">
      <section className="space-y-3" aria-label={copy.plannedCards}>
        <div className="space-y-1">
          <h2 className="text-sm font-medium">
            {copy.plannedCards} ({cards.length})
          </h2>
          <p className="text-xs text-muted-foreground">
            {config ? copy.metric.plan.previewHint : copy.metric.plan.nothing}
          </p>
        </div>
        {active && config && (
          <DashboardGrid
            layout={config.layout}
            renderCard={({ cardId, size }) => {
              const index = cards.findIndex(({ id }) => id === cardId);
              const card = config.cards[index]!;
              return (
                <CardChromeProvider
                  value={{
                    icon: canvasHeaderIcon(card),
                    actions: (
                      <CardMenu
                        planned={cards[index]!}
                        design={design}
                        messages={messages}
                        onEdit={edit}
                      />
                    ),
                  }}
                >
                  <CanvasCard
                    card={card}
                    draftConfig={config}
                    host={host}
                    selection={selection}
                    size={size}
                    locale={locale}
                    messages={messages}
                  />
                </CardChromeProvider>
              );
            }}
          />
        )}
        {notes.map(({ key, text }) => (
          <p key={key} role="note" className="text-xs text-muted-foreground">
            {text}
          </p>
        ))}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => edit()}
        >
          <RiAddLine data-icon="inline-start" />
          {copy.metric.add}
        </Button>
      </section>
      <LeftOut design={design} messages={messages} onEdit={edit} />
      {editing && (
        <MetricDialog
          key={editing.turn}
          open={open}
          onOpenChange={setOpen}
          viewer={viewer}
          siteId={siteId}
          event={design.eventKey}
          initial={editing.initial}
          selection={selection}
          locale={locale}
          messages={messages}
          onAdd={(written) => design.write(written, editing.key)}
        />
      )}
    </div>
  );
}
