import { useMemo, useState } from "react";

import {
  type DashboardCardV2,
  dashboardCardV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  compileCanvasVisualization,
  getCanvasPreset,
  type PresetId,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import type { canvasSchemaResolvers } from "@/lib/custom-dashboards/query/canvas-card-schema";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { canvasDefaultTitle } from "./canvas-card-heading";
import { canvasChartLabel, canvasRoleLabel } from "./canvas-editor-copy";
import {
  diagnoseEditor,
  type DiagnosticRead,
} from "./canvas-editor-diagnostics";
import type { Copy } from "./canvas-editor-fields";
import {
  type EditorIssue,
  readIssues,
  schemaIssues,
  visualIssues,
} from "./canvas-editor-issues";
import { suggestedTitle } from "./canvas-editor-parts";
import type { CanvasEditorPreviewState } from "./canvas-editor-preview";
import type { EditorField } from "./canvas-editor-state";

/**
 * What the editor says about the card: hints beside the preview, problems
 * with the read's calculations, and the problems that stop it being saved.
 */
export function useCanvasEditorChecks({
  card,
  size,
  allowed,
  preset,
  hasExample,
  preview,
  fields,
  recommended,
  resolvers,
  datasetLabel,
  initial,
  locale,
  messages,
  copy,
  onSubmit,
}: {
  readonly card: DashboardCardV2;
  readonly size: CardSize;
  readonly allowed: readonly CardSize[];
  readonly preset: PresetId | undefined;
  readonly hasExample: boolean;
  readonly preview: CanvasEditorPreviewState;
  readonly fields: readonly EditorField[];
  readonly recommended: readonly PresetId[];
  readonly resolvers: ReturnType<typeof canvasSchemaResolvers>;
  readonly datasetLabel: (id: string) => string;
  /** The saved card and size being edited, if any. */
  readonly initial: {
    readonly card?: DashboardCardV2;
    readonly size?: CardSize;
  };
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly copy: Copy;
  readonly onSubmit: (card: DashboardCardV2, size: CardSize) => void;
}) {
  const { read } = preview;
  // Problems from the last press of Done. They stay up only while the card
  // and size are the ones that were checked; `attempt` refocuses the list.
  const [submitted, setSubmitted] = useState<{
    card: DashboardCardV2;
    size: CardSize;
    issues: readonly EditorIssue[];
    attempt: number;
  } | null>(null);
  // Failed queries are explained by the hints; only calculations remain here.
  const dataIssues = read.data
    ? readIssues({ ...read.data, queries: [] }, datasetLabel, locale)
    : [];
  const cardIssue = useMemo(
    () => !dashboardCardV2Schema.safeParse(card).success,
    [card],
  );
  const compiledVisual = useMemo(
    () =>
      compileCanvasVisualization(
        card.visualization,
        size,
        resolvers.field,
        resolvers.kind,
      ),
    [card.visualization, size, resolvers],
  );
  const hints = diagnoseEditor({
    card,
    preset: preset ? getCanvasPreset(preset) : undefined,
    read: read.data as DiagnosticRead | undefined,
    readFailed: read.isError,
    pending: preview.pending,
    stale: preview.invalid || cardIssue,
    visual: compiledVisual.ok
      ? []
      : visualIssues(compiledVisual.issues, locale).map((issue, index) => ({
          ...issue,
          code: compiledVisual.issues[index]?.code ?? "",
        })),
    fields,
    size,
    allowedSizes: allowed,
    recommended,
    hasExample,
    copy: messages.customDashboards.canvas.hints,
    labels: {
      chart: (id) => canvasChartLabel(id, locale),
      size: (item) => messages.customDashboards.sizes[item],
      role: (role) => canvasRoleLabel(role, locale),
      query: datasetLabel,
      useExample: copy("useExample"),
    },
  });
  const reject = (issues: readonly EditorIssue[]) =>
    setSubmitted((previous) => ({
      card,
      size,
      issues,
      attempt: (previous?.attempt ?? 0) + 1,
    }));
  const submit = () => {
    // A card whose data names it keeps an empty title, so the name follows
    // the reader's language; one with no such name saves the suggestion.
    const result = dashboardCardV2Schema.safeParse(
      card.title.trim() ||
        canvasDefaultTitle(card, messages, read.data?.datasets)
        ? card
        : { ...card, title: suggestedTitle(card, messages, locale) },
    );
    if (!result.success)
      return reject(schemaIssues(result.error.issues, locale));
    // As on the server, a saved card applied without changes is
    // kept as it is, even when its data has since moved on.
    const unchanged =
      initial.card !== undefined &&
      JSON.stringify(result.data) === JSON.stringify(initial.card) &&
      size === initial.size;
    const compiled = unchanged
      ? ({ ok: true } as const)
      : compileCanvasVisualization(
          result.data.visualization,
          size,
          resolvers.field,
          resolvers.kind,
        );
    if (!compiled.ok) return reject(visualIssues(compiled.issues, locale));
    onSubmit(result.data, size);
  };
  return {
    hints,
    dataIssues,
    submit,
    submitIssues:
      submitted && submitted.card === card && submitted.size === size
        ? submitted.issues
        : [],
    submitAttempt: submitted?.attempt,
  } as const;
}
